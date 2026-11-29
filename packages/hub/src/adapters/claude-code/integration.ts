/**
 * Installs the Claude Code side: the plugin folder from integrations/claude-code/plugin, copied
 * to `<claude home>/skills/hyper-ai-terminal/`, where Claude Code loads it for every session as
 * `hyper-ai-terminal@skills-dir` (verified with `claude plugin list` against a temporary home).
 *
 * Why this mechanism: it touches no user file (no settings.json merge), it is removed by deleting
 * one folder, the user can disable it with `claude plugin disable hyper-ai-terminal@skills-dir`,
 * and `${CLAUDE_PLUGIN_ROOT}` keeps the hook commands free of absolute paths.
 *
 * Every operation is idempotent, refuses to touch a folder it does not own, and backs up what it
 * replaces or removes to `<claude home>/backups/hyper-ai-terminal/<timestamp>/`.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentIntegration, IntegrationReport } from '@hat/protocol';

export const PLUGIN_NAME = 'hyper-ai-terminal';
export const BRIDGE_EXE = 'hat-bridge.exe';
const MANIFEST = '.hat-install.json';

export interface ClaudeIntegrationOptions {
	/** Claude's config directory. Default: CLAUDE_CONFIG_DIR, else ~/.claude. */
	claudeHome?: string;
	/** The plugin folder to install. Default: <repo>/integrations/claude-code/plugin. */
	pluginSourceDir?: string;
	/** Where hat-bridge.exe and its files come from when the plugin's bin/ is empty. Default: <repo>/native/bridge/dist. */
	bridgeDir?: string;
	now?: () => number;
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
	src: string;
	hash: string;
}

function sha256(path: string): string {
	return createHash('sha256').update(readFileSync(path)).digest('hex');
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
	const sourceDir = options.pluginSourceDir ?? repoPath('integrations', 'claude-code', 'plugin') ?? '';
	const bridgeDir = options.bridgeDir ?? repoPath('native', 'bridge', 'dist') ?? '';
	const now = options.now ?? (() => Date.now());
	const targetDir = join(claudeHome, 'skills', PLUGIN_NAME);
	const backupRoot = join(claudeHome, 'backups', PLUGIN_NAME);

	function stamp(): string {
		return new Date(now()).toISOString().replace(/[:.]/g, '-');
	}

	/** The files an install would produce, with their sources. */
	function plan(): { files: PlannedFile[]; problems: string[] } {
		const problems: string[] = [];
		if (!sourceDir || !existsSync(join(sourceDir, '.claude-plugin', 'plugin.json'))) {
			problems.push(`plugin source not found: ${sourceDir || '(unknown)'}`);
			return { files: [], problems };
		}
		const files: PlannedFile[] = walk(sourceDir).map((rel) => ({ rel, src: join(sourceDir, rel), hash: sha256(join(sourceDir, rel)) }));
		const hasBridge = files.some((f) => f.rel === `bin/${BRIDGE_EXE}`);
		if (!hasBridge) {
			if (bridgeDir && existsSync(join(bridgeDir, BRIDGE_EXE))) {
				for (const rel of walk(bridgeDir)) {
					files.push({ rel: `bin/${rel}`, src: join(bridgeDir, rel), hash: sha256(join(bridgeDir, rel)) });
				}
			} else {
				problems.push(`${BRIDGE_EXE} not found in ${join(sourceDir, 'bin')} or ${bridgeDir || '(no bridge dir)'}; build native/bridge first`);
			}
		}
		return { files, problems };
	}

	function ownsTarget(): boolean {
		const manifest = readJson(join(targetDir, '.claude-plugin', 'plugin.json')) as { name?: unknown } | undefined;
		return manifest?.name === PLUGIN_NAME;
	}

	function compare(files: PlannedFile[]): { changed: string[]; missing: string[]; extra: string[] } {
		const changed: string[] = [];
		const missing: string[] = [];
		const expected = new Set(files.map((f) => f.rel));
		for (const f of files) {
			const dest = join(targetDir, f.rel);
			if (!existsSync(dest)) missing.push(f.rel);
			else if (sha256(dest) !== f.hash) changed.push(f.rel);
		}
		const extra = existsSync(targetDir) ? walk(targetDir).filter((rel) => !expected.has(rel)) : [];
		return { changed, missing, extra };
	}

	function enabledState(): string | null {
		const settings = readJson(join(claudeHome, 'settings.json')) as { enabledPlugins?: Record<string, unknown> } | undefined;
		const v = settings?.enabledPlugins?.[`${PLUGIN_NAME}@skills-dir`];
		if (v === false) return `disabled in ${join(claudeHome, 'settings.json')} (enabledPlugins); enable with: claude plugin enable ${PLUGIN_NAME}@skills-dir`;
		return null;
	}

	function backup(label: string): string {
		const dest = join(backupRoot, `${stamp()}-${label}`);
		mkdirSync(dirname(dest), { recursive: true });
		cpSync(targetDir, dest, { recursive: true });
		return dest;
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
		const { files, problems } = plan();
		if (files.length === 0) {
			details.push(...problems, 'installed, but the source to compare with is unavailable');
			return { status: existsSync(join(targetDir, 'bin', BRIDGE_EXE)) ? 'installed' : 'outdated', details };
		}
		const diff = compare(files);
		if (!existsSync(join(targetDir, 'bin', BRIDGE_EXE))) details.push(`${BRIDGE_EXE} missing from the installed plugin`);
		if (diff.changed.length + diff.missing.length + diff.extra.length === 0 && problems.length === 0) {
			details.push(`installed and up to date (${files.length} files)`);
			return { status: 'installed', details };
		}
		if (diff.changed.length) details.push(`changed: ${diff.changed.join(', ')}`);
		if (diff.missing.length) details.push(`missing: ${diff.missing.join(', ')}`);
		if (diff.extra.length) details.push(`not part of this version: ${diff.extra.join(', ')}`);
		details.push(...problems);
		return { status: 'outdated', details };
	}

	async function install(opts: { dryRun?: boolean } = {}): Promise<IntegrationReport> {
		const dry = opts.dryRun === true;
		const details: string[] = [`target: ${targetDir}`];
		const exists = existsSync(targetDir);
		if (exists && !ownsTarget()) {
			details.push('refusing: the folder exists and is not the Hyper AI Terminal plugin');
			return { status: 'unknown', details };
		}
		const { files, problems } = plan();
		if (problems.length > 0) {
			details.push(...problems.map((p) => `cannot install: ${p}`));
			return { status: exists ? 'outdated' : 'missing', details };
		}
		if (exists) {
			const diff = compare(files);
			if (diff.changed.length + diff.missing.length + diff.extra.length === 0) {
				details.push(`already installed and up to date (${files.length} files); nothing to do`);
				const disabled = enabledState();
				if (disabled) details.push(disabled);
				return { status: 'installed', details };
			}
		}
		const prefix = dry ? 'would ' : '';
		if (exists) details.push(`${prefix}back up the installed version to ${join(backupRoot, '<timestamp>-before-install')}`);
		details.push(`${prefix}${exists ? 'replace' : 'create'} ${targetDir} with ${files.length} files`);
		if (dry) return { status: exists ? 'outdated' : 'missing', details };

		const backupsDir = dirname(backupRoot);
		const createdDirs = [backupsDir, backupRoot].filter((d) => !existsSync(d));
		const staging = join(backupRoot, `staging-${stamp()}`);
		rmSync(staging, { recursive: true, force: true });
		for (const f of files) {
			const dest = join(staging, ...f.rel.split('/'));
			mkdirSync(dirname(dest), { recursive: true });
			cpSync(f.src, dest);
		}
		writeFileSync(
			join(staging, MANIFEST),
			JSON.stringify({ name: PLUGIN_NAME, installedAt: new Date(now()).toISOString(), files: Object.fromEntries(files.map((f) => [f.rel, f.hash])) }, null, 2),
		);
		if (exists) {
			const saved = backup('before-install');
			details.push(`backed up to ${saved}`);
			rmSync(targetDir, { recursive: true, force: true });
		}
		mkdirSync(dirname(targetDir), { recursive: true });
		renameSync(staging, targetDir);
		// Leave no empty folders behind that did not exist before.
		for (const d of createdDirs.reverse()) {
			try {
				if (readdirSync(d).length === 0) rmSync(d, { recursive: true });
			} catch {
				/* ignore */
			}
		}
		details.push(`installed; new Claude Code sessions load it as ${PLUGIN_NAME}@skills-dir (running sessions: /reload-plugins)`);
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
			details.push(`would back up ${targetDir} to ${join(backupRoot, '<timestamp>-before-uninstall')}`, `would remove ${targetDir}`);
			return { status: 'installed', details };
		}
		const saved = backup('before-uninstall');
		rmSync(targetDir, { recursive: true, force: true });
		details.push(`backed up to ${saved}`, `removed ${targetDir}`);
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
