/**
 * Installs the Claude Code side: a Claude Code plugin folder at
 * `<claude home>/skills/hyper-ai-terminal/`, where Claude Code loads it for every session as
 * `hyper-ai-terminal@skills-dir` (verified with `claude plugin list` against a temporary home).
 *
 * Source of the files: the definitions embedded in plugin-files.ts (manifest and hooks), plus
 * hat-bridge.exe from the bridge folder. So a packaged Stream Deck plugin, which has only its
 * bundle and bin/bridge/hat-bridge.exe, can install it. An explicit `pluginSourceDir` (CLI, tests)
 * installs a folder from disk instead.
 *
 * Why this mechanism: it touches no user file (no settings.json merge), it is removed by deleting
 * one folder, the user can disable it with `claude plugin disable hyper-ai-terminal@skills-dir`,
 * and `${CLAUDE_PLUGIN_ROOT}` keeps the hook commands free of absolute paths.
 *
 * Every operation is idempotent, hash-verified, refuses to touch a folder it does not own, and
 * keeps what it replaces or removes in `<claude home>/backups/hyper-ai-terminal/<timestamp>-*`.
 * Updates never leave a half-written folder: a complete new folder is staged first, then the
 * installed folder is moved into the backups (a rename works even while a hook is running
 * hat-bridge.exe; deleting or overwriting the running exe does not) and the staged one moved in.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentIntegration, IntegrationReport } from '@hat/protocol';
import { embeddedPluginFiles, PLUGIN_MANIFEST } from './plugin-files';

export const PLUGIN_NAME = 'hyper-ai-terminal';
export const BRIDGE_EXE = 'hat-bridge.exe';
const MANIFEST = '.hat-install.json';
/** Files taken from the bridge folder: the exe and what it may need next to it. */
const BRIDGE_FILE = /^(hat-bridge\.exe|hat-bridge\.exe\.config|[^\\/]+\.dll)$/i;
/** Backups kept per kind (before-install / before-uninstall). */
const KEEP_BACKUPS = 5;

export interface ClaudeIntegrationOptions {
	/** Claude's config directory. Default: CLAUDE_CONFIG_DIR, else ~/.claude. */
	claudeHome?: string;
	/** Install this folder from disk instead of the embedded definitions (CLI, tests). */
	pluginSourceDir?: string;
	/**
	 * Folder with hat-bridge.exe (the Stream Deck plugin's bin/bridge). Default: the repository's
	 * native/bridge/dist, else integrations/claude-code/plugin/bin, when they exist.
	 */
	bridgeDir?: string;
	now?: () => number;
	/** Retries of the folder swap while files are locked (default 12 x 150 ms). */
	retry?: { attempts: number; delayMs: number };
	/** File system operations that may hit a lock, injectable for tests. */
	fsOps?: { renameSync: (from: string, to: string) => void };
}

function repoPath(...parts: string[]): string | undefined {
	try {
		const here = fileURLToPath(import.meta.url);
		// packages/hub/src/adapters/claude-code/integration.ts -> repo root
		return join(dirname(here), '..', '..', '..', '..', '..', ...parts);
	} catch {
		return undefined;
	}
}

export function defaultClaudeHome(env: NodeJS.ProcessEnv = process.env): string {
	const fromEnv = env['CLAUDE_CONFIG_DIR'];
	return fromEnv && fromEnv.trim() !== '' ? fromEnv : join(homedir(), '.claude');
}

interface PlannedFile {
	rel: string;
	hash: string;
	/** Copied from disk... */
	src?: string;
	/** ...or written from memory. */
	data?: Buffer;
}

function sha256(data: Buffer): string {
	return createHash('sha256').update(data).digest('hex');
}

function sha256File(path: string): string {
	return sha256(readFileSync(path));
}

function walk(dir: string, base = dir, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		if (name === MANIFEST || name === '.gitkeep' || name === '.gitignore') continue;
		const full = join(dir, name);
		const st = statSync(full);
		if (st.isDirectory()) walk(full, base, out);
		else if (st.isFile()) out.push(relative(base, full).split(sep).join('/'));
	}
	return out;
}

function readJson(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		return undefined;
	}
}

const LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

export interface ClaudeIntegration extends AgentIntegration {
	readonly targetDir: string;
	readonly claudeHome: string;
	/** Optional status line wiring (opt-in). */
	statusLineStatus(): Promise<IntegrationReport>;
	installStatusLine(options?: { dryRun?: boolean }): Promise<IntegrationReport>;
	uninstallStatusLine(options?: { dryRun?: boolean }): Promise<IntegrationReport>;
}

export function createClaudeIntegration(options: ClaudeIntegrationOptions = {}): ClaudeIntegration {
	const claudeHome = options.claudeHome ?? defaultClaudeHome();
	const sourceDir = options.pluginSourceDir;
	const bridgeCandidates = options.bridgeDir
		? [options.bridgeDir]
		: [repoPath('native', 'bridge', 'dist'), repoPath('integrations', 'claude-code', 'plugin', 'bin')].filter((d): d is string => !!d);
	const now = options.now ?? (() => Date.now());
	const targetDir = join(claudeHome, 'skills', PLUGIN_NAME);
	const backupRoot = join(claudeHome, 'backups', PLUGIN_NAME);
	const retry = options.retry ?? { attempts: 12, delayMs: 150 };
	const rename = options.fsOps?.renameSync ?? renameSync;

	function stamp(): string {
		return new Date(now()).toISOString().replace(/[:.]/g, '-');
	}

	function bridgeFiles(): { files: PlannedFile[]; problem?: string } {
		const dir = bridgeCandidates.find((d) => existsSync(join(d, BRIDGE_EXE)));
		if (!dir) {
			return { files: [], problem: `${BRIDGE_EXE} not found in ${bridgeCandidates.join(' or ') || '(no bridge folder given)'}` };
		}
		const names = readdirSync(dir).filter((n) => BRIDGE_FILE.test(n) && statSync(join(dir, n)).isFile());
		return { files: names.map((n) => ({ rel: `bin/${n}`, src: join(dir, n), hash: sha256File(join(dir, n)) })) };
	}

	/** The files an install would produce, with their sources. */
	function plan(): { files: PlannedFile[]; problems: string[]; version: string | undefined } {
		const problems: string[] = [];
		let files: PlannedFile[];
		let version: string | undefined;
		if (sourceDir !== undefined) {
			if (!existsSync(join(sourceDir, '.claude-plugin', 'plugin.json'))) {
				problems.push(`plugin source not found: ${sourceDir}`);
				return { files: [], problems, version };
			}
			files = walk(sourceDir).map((rel) => ({ rel, src: join(sourceDir, rel), hash: sha256File(join(sourceDir, rel)) }));
			version = (readJson(join(sourceDir, '.claude-plugin', 'plugin.json')) as { version?: string } | undefined)?.version;
		} else {
			files = embeddedPluginFiles().map((f) => ({ rel: f.rel, data: f.data, hash: sha256(f.data) }));
			version = PLUGIN_MANIFEST.version;
		}
		if (!files.some((f) => f.rel === `bin/${BRIDGE_EXE}`)) {
			const bridge = bridgeFiles();
			if (bridge.problem) problems.push(bridge.problem);
			files.push(...bridge.files);
		}
		return { files, problems, version };
	}

	function ownsTarget(): boolean {
		const manifest = readJson(join(targetDir, '.claude-plugin', 'plugin.json')) as { name?: unknown } | undefined;
		return manifest?.name === PLUGIN_NAME;
	}

	function installedVersion(): string | undefined {
		const v = (readJson(join(targetDir, '.claude-plugin', 'plugin.json')) as { version?: unknown } | undefined)?.version;
		return typeof v === 'string' ? v : undefined;
	}

	function compare(files: PlannedFile[]): { changed: string[]; missing: string[]; extra: string[] } {
		const changed: string[] = [];
		const missing: string[] = [];
		const expected = new Set(files.map((f) => f.rel));
		for (const f of files) {
			const dest = join(targetDir, f.rel);
			if (!existsSync(dest)) missing.push(f.rel);
			else if (sha256File(dest) !== f.hash) changed.push(f.rel);
		}
		const extra = existsSync(targetDir) ? walk(targetDir).filter((rel) => !expected.has(rel)) : [];
		return { changed, missing, extra };
	}

	/** Human-readable reasons why the installed folder differs from what this version installs. */
	function describeDiff(diff: { changed: string[]; missing: string[]; extra: string[] }, version: string | undefined): string[] {
		const out: string[] = [];
		const installed = installedVersion();
		if (version && installed !== version) out.push(`installed plugin version ${installed ?? '?'}, this version installs ${version}`);
		for (const rel of diff.changed) {
			if (rel === 'hooks/hooks.json') out.push('the installed hooks (hooks/hooks.json) differ from this version');
			else if (rel === `bin/${BRIDGE_EXE}`) out.push(`the installed ${BRIDGE_EXE} differs from the bundled bridge`);
			else out.push(`changed: ${rel}`);
		}
		if (diff.missing.length) out.push(`missing: ${diff.missing.join(', ')}`);
		if (diff.extra.length) out.push(`not part of this version: ${diff.extra.join(', ')}`);
		if (out.length) out.push('run install to update it in place');
		return out;
	}

	function enabledState(): string | null {
		const settings = readJson(join(claudeHome, 'settings.json')) as { enabledPlugins?: Record<string, unknown> } | undefined;
		const v = settings?.enabledPlugins?.[`${PLUGIN_NAME}@skills-dir`];
		if (v === false) return `disabled in ${join(claudeHome, 'settings.json')} (enabledPlugins); enable with: claude plugin enable ${PLUGIN_NAME}@skills-dir`;
		return null;
	}

	/** Renames with brief retries while something holds a file in the folder. */
	async function renameWithRetry(from: string, to: string): Promise<void> {
		let last: unknown;
		for (let attempt = 0; attempt < Math.max(1, retry.attempts); attempt++) {
			try {
				rename(from, to);
				return;
			} catch (err) {
				last = err;
				if (!LOCK_CODES.has((err as NodeJS.ErrnoException).code ?? '')) break;
				await sleep(retry.delayMs);
			}
		}
		throw last;
	}

	/** Keeps the newest KEEP_BACKUPS backups of each kind; best effort. */
	function pruneBackups(): void {
		try {
			for (const kind of ['before-install', 'before-uninstall']) {
				const list = readdirSync(backupRoot)
					.filter((n) => n.endsWith(`-${kind}`))
					.sort();
				for (const old of list.slice(0, Math.max(0, list.length - KEEP_BACKUPS))) {
					try {
						rmSync(join(backupRoot, old), { recursive: true, force: true });
					} catch {
						/* a file may still be in use; try again next time */
					}
				}
			}
		} catch {
			/* ignore */
		}
	}

	async function status(): Promise<IntegrationReport> {
		const details: string[] = [`target: ${targetDir}`];
		if (!existsSync(targetDir)) {
			details.push('not installed');
			return { status: 'missing', details };
		}
		if (!ownsTarget()) {
			details.push('the folder exists but is not the Hyper AI Terminal plugin; it is left alone');
			return { status: 'unknown', details };
		}
		const disabled = enabledState();
		if (disabled) details.push(disabled);
		const { files, problems, version } = plan();
		if (!existsSync(join(targetDir, 'bin', BRIDGE_EXE))) {
			details.push(`${BRIDGE_EXE} missing from the installed plugin`, 'run install to repair it');
			return { status: 'outdated', details };
		}
		if (files.length === 0 || problems.length > 0) {
			// Without the bundled bridge to compare with, only the definitions can be checked.
			const comparable = files.filter((f) => !f.rel.startsWith('bin/'));
			const diff = compare(comparable);
			diff.extra = diff.extra.filter((rel) => !rel.startsWith('bin/'));
			const lines = describeDiff(diff, version);
			details.push(...problems.map((p) => `cannot compare the bridge: ${p}`));
			if (lines.length) return { status: 'outdated', details: [...details, ...lines] };
			details.push('installed (hooks up to date; bridge not compared)');
			return { status: 'installed', details };
		}
		const diff = compare(files);
		const lines = describeDiff(diff, version);
		if (lines.length === 0) {
			details.push(`installed and up to date (version ${version ?? '?'}, ${files.length} files)`);
			return { status: 'installed', details };
		}
		return { status: 'outdated', details: [...details, ...lines] };
	}

	async function install(opts: { dryRun?: boolean } = {}): Promise<IntegrationReport> {
		const dry = opts.dryRun === true;
		const details: string[] = [`target: ${targetDir}`];
		const exists = existsSync(targetDir);
		if (exists && !ownsTarget()) {
			details.push('refusing: the folder exists and is not the Hyper AI Terminal plugin');
			return { status: 'unknown', details };
		}
		const { files, problems, version } = plan();
		if (problems.length > 0) {
			details.push(...problems.map((p) => `cannot install: ${p}`));
			return { status: exists ? 'outdated' : 'missing', details };
		}
		if (exists) {
			const diff = compare(files);
			const lines = describeDiff(diff, version);
			if (lines.length === 0) {
				details.push(`already installed and up to date (version ${version ?? '?'}, ${files.length} files); nothing to do`);
				const disabled = enabledState();
				if (disabled) details.push(disabled);
				return { status: 'installed', details };
			}
			details.push(...lines.filter((l) => l !== 'run install to update it in place'));
		}
		const prefix = dry ? 'would ' : '';
		if (exists) details.push(`${prefix}keep the installed version in ${join(backupRoot, '<timestamp>-before-install')}`);
		details.push(`${prefix}${exists ? 'update' : 'create'} ${targetDir} with ${files.length} files`);
		if (dry) return { status: exists ? 'outdated' : 'missing', details };

		const backupsDir = dirname(backupRoot);
		const createdDirs = [backupsDir, backupRoot].filter((d) => !existsSync(d));
		const ts = stamp();
		const staging = join(backupRoot, `staging-${ts}`);
		rmSync(staging, { recursive: true, force: true });
		try {
			for (const f of files) {
				const dest = join(staging, ...f.rel.split('/'));
				mkdirSync(dirname(dest), { recursive: true });
				if (f.data) writeFileSync(dest, f.data);
				else cpSync(f.src!, dest);
			}
			writeFileSync(
				join(staging, MANIFEST),
				JSON.stringify(
					{ name: PLUGIN_NAME, version, installedAt: new Date(now()).toISOString(), files: Object.fromEntries(files.map((f) => [f.rel, f.hash])) },
					null,
					2,
				),
			);
		} catch (err) {
			rmSync(staging, { recursive: true, force: true });
			throw err;
		}

		let saved: string | null = null;
		if (exists) {
			saved = join(backupRoot, `${ts}-before-install`);
			try {
				// Moving the folder works while a hook runs the exe; deleting it would not.
				await renameWithRetry(targetDir, saved);
			} catch (err) {
				rmSync(staging, { recursive: true, force: true });
				const code = (err as NodeJS.ErrnoException).code ?? 'error';
				details.push(
					`could not update: the installed folder is in use (${code}); nothing was changed, the previous version is still installed. ` +
						'Close Explorer windows showing that folder and try again.',
				);
				return { status: 'outdated', details };
			}
			details.push(`previous version kept in ${saved}`);
		}
		mkdirSync(dirname(targetDir), { recursive: true });
		try {
			await renameWithRetry(staging, targetDir);
		} catch (err) {
			// Put the previous version back so that hooks keep working.
			if (saved) {
				try {
					await renameWithRetry(saved, targetDir);
				} catch {
					/* reported below */
				}
			}
			rmSync(staging, { recursive: true, force: true });
			const code = (err as NodeJS.ErrnoException).code ?? 'error';
			details.push(`could not move the new version into place (${code}); ${existsSync(targetDir) ? 'the previous version was restored' : `the previous version is in ${saved}`}`);
			return { status: existsSync(targetDir) ? 'outdated' : 'missing', details };
		}
		for (const d of createdDirs.reverse()) {
			try {
				if (readdirSync(d).length === 0) rmSync(d, { recursive: true });
			} catch {
				/* ignore */
			}
		}
		pruneBackups();
		details.push(`installed version ${version ?? '?'}; new Claude Code sessions load it as ${PLUGIN_NAME}@skills-dir (running sessions: /reload-plugins)`);
		const disabled = enabledState();
		if (disabled) details.push(disabled);
		return { status: 'installed', details };
	}

	async function uninstall(opts: { dryRun?: boolean } = {}): Promise<IntegrationReport> {
		const dry = opts.dryRun === true;
		const details: string[] = [`target: ${targetDir}`];
		if (!existsSync(targetDir)) {
			details.push('not installed; nothing to do');
			return { status: 'missing', details };
		}
		if (!ownsTarget()) {
			details.push('refusing: the folder is not the Hyper AI Terminal plugin');
			return { status: 'unknown', details };
		}
		// The status line must not keep pointing at an executable that is about to disappear.
		if (existsSync(statusMarker)) details.push(...(await uninstallStatusLine({ dryRun: dry })).details);
		if (dry) {
			details.push(`would move ${targetDir} to ${join(backupRoot, '<timestamp>-before-uninstall')}`);
			return { status: 'installed', details };
		}
		const saved = join(backupRoot, `${stamp()}-before-uninstall`);
		mkdirSync(backupRoot, { recursive: true });
		try {
			await renameWithRetry(targetDir, saved);
		} catch (err) {
			details.push(`could not remove: the folder is in use (${(err as NodeJS.ErrnoException).code ?? 'error'}); nothing was changed`);
			return { status: 'installed', details };
		}
		pruneBackups();
		details.push(`removed ${targetDir}`, `kept in ${saved}`);
		return { status: 'missing', details };
	}

	// -------------------------------------------------------------------------
	// Optional: status line (opt-in). Feeds usage data (context, cost, rate limits) to the hub.
	// The user's own status line keeps working: its command still runs and prints the line.
	// -------------------------------------------------------------------------

	const settingsPath = join(claudeHome, 'settings.json');
	const statusMarker = join(backupRoot, 'statusline.json');

	function bashQuote(s: string): string {
		return `'${s.replace(/'/g, `'\\''`)}'`;
	}

	/**
	 * Claude Code runs status line commands through its shell (Git Bash on this machine, verified:
	 * the status line process tree is bash > bash > claude). The wrapper forwards stdin to
	 * `hat-bridge.exe statusline` (which prints nothing without `--`) and then to the original.
	 */
	function statusLineCommand(original: string | undefined): string {
		const exe = join(targetDir, 'bin', BRIDGE_EXE).replace(/\\/g, '/');
		const bridge = `${bashQuote(exe)} statusline --agent claude-code`;
		if (!original || original.trim() === '') return `${bridge} >/dev/null 2>&1`;
		return `input=$(cat); printf '%s' "$input" | ${bridge} >/dev/null 2>&1; printf '%s' "$input" | ( ${original} )`;
	}

	function readSettings(): { ok: true; data: Record<string, unknown>; raw: string | null; indent: string } | { ok: false; error: string } {
		if (!existsSync(settingsPath)) return { ok: true, data: {}, raw: null, indent: '  ' };
		const raw = readFileSync(settingsPath, 'utf8');
		try {
			const data: unknown = JSON.parse(raw.replace(/^﻿/, ''));
			if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: 'settings.json is not a JSON object' };
			const indent = /^[ \t]+(?=")/m.exec(raw)?.[0] ?? '  ';
			return { ok: true, data: data as Record<string, unknown>, raw, indent };
		} catch {
			return { ok: false, error: 'settings.json is not valid JSON; refusing to edit it' };
		}
	}

	function writeSettings(data: Record<string, unknown>, raw: string | null, indent: string, label: string): string | null {
		let saved: string | null = null;
		if (raw !== null) {
			saved = join(backupRoot, `${stamp()}-${label}-settings.json`);
			mkdirSync(backupRoot, { recursive: true });
			writeFileSync(saved, raw);
		}
		const tmp = `${settingsPath}.hat-tmp`;
		writeFileSync(tmp, JSON.stringify(data, null, indent) + '\n');
		renameSync(tmp, settingsPath);
		return saved;
	}

	interface StatusMarker {
		original: Record<string, unknown> | null;
		installed: Record<string, unknown>;
	}

	async function statusLineStatus(): Promise<IntegrationReport> {
		const details: string[] = [`settings: ${settingsPath}`];
		const s = readSettings();
		if (!s.ok) return { status: 'unknown', details: [...details, s.error] };
		const marker = readJson(statusMarker) as StatusMarker | undefined;
		const current = s.data['statusLine'];
		if (marker && JSON.stringify(current) === JSON.stringify(marker.installed)) {
			details.push('status line wired through hat-bridge.exe', marker.original ? 'original status line preserved and still shown' : 'no original status line');
			return { status: 'installed', details };
		}
		if (marker) details.push('status line was changed after it was wired; it is left as is');
		details.push('status line not wired (optional)');
		return { status: 'missing', details };
	}

	async function installStatusLine(opts: { dryRun?: boolean } = {}): Promise<IntegrationReport> {
		const dry = opts.dryRun === true;
		const details: string[] = [`settings: ${settingsPath}`];
		if (!existsSync(join(targetDir, 'bin', BRIDGE_EXE))) {
			return { status: 'missing', details: [...details, 'install the plugin first (the status line runs its bin/hat-bridge.exe)'] };
		}
		const st = await statusLineStatus();
		if (st.status === 'installed') return { status: 'installed', details: [...details, 'already wired; nothing to do'] };
		const s = readSettings();
		if (!s.ok) return { status: 'unknown', details: [...details, s.error] };
		const current = s.data['statusLine'];
		const original = current && typeof current === 'object' && !Array.isArray(current) ? (current as Record<string, unknown>) : null;
		if (current !== undefined && !original) return { status: 'unknown', details: [...details, 'statusLine has an unexpected shape; refusing to change it'] };
		if (original && original['type'] !== undefined && original['type'] !== 'command') {
			return { status: 'unknown', details: [...details, `statusLine type "${String(original['type'])}" is not supported; left alone`] };
		}
		const command = statusLineCommand(typeof original?.['command'] === 'string' ? (original['command'] as string) : undefined);
		const installed: Record<string, unknown> = { ...(original ?? {}), type: 'command', command };
		details.push(`${dry ? 'would set' : 'set'} statusLine.command to wrap ${original ? 'the existing command' : 'nothing (no status line before)'}`);
		if (dry) return { status: 'missing', details };
		const saved = writeSettings({ ...s.data, statusLine: installed }, s.raw, s.indent, 'before-statusline');
		mkdirSync(backupRoot, { recursive: true });
		writeFileSync(statusMarker, JSON.stringify({ original, installed } satisfies StatusMarker, null, 2));
		if (saved) details.push(`backed up settings.json to ${saved}`);
		return { status: 'installed', details };
	}

	async function uninstallStatusLine(opts: { dryRun?: boolean } = {}): Promise<IntegrationReport> {
		const dry = opts.dryRun === true;
		const details: string[] = [];
		const marker = readJson(statusMarker) as StatusMarker | undefined;
		if (!marker) return { status: 'missing', details: ['status line not wired; nothing to restore'] };
		const s = readSettings();
		if (!s.ok) return { status: 'unknown', details: [s.error] };
		if (JSON.stringify(s.data['statusLine']) !== JSON.stringify(marker.installed)) {
			details.push('statusLine was changed since it was wired; not restoring it');
			if (!dry) rmSync(statusMarker, { force: true });
			return { status: 'unknown', details };
		}
		details.push(`${dry ? 'would restore' : 'restored'} the ${marker.original ? 'original status line' : 'absence of a status line'}`);
		if (dry) return { status: 'installed', details };
		const next = { ...s.data };
		if (marker.original) next['statusLine'] = marker.original;
		else delete next['statusLine'];
		const saved = writeSettings(next, s.raw, s.indent, 'before-statusline-restore');
		rmSync(statusMarker, { force: true });
		if (saved) details.push(`backed up settings.json to ${saved}`);
		return { status: 'missing', details };
	}

	return { status, install, uninstall, statusLineStatus, installStatusLine, uninstallStatusLine, targetDir, claudeHome };
}
