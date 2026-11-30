/**
 * Installs the Codex side:
 *   - `<codex home>/hyper-ai-terminal/bin/hat-bridge.exe` (the emitter), and
 *   - one entry per hook event in `<codex home>/hooks.json`, Codex's user hooks file.
 *
 * hooks.json may hold the user's own hooks: only entries written by this project are added,
 * replaced or removed (recognised by their command, see hooks-file.ts); everything else, and
 * the file's formatting style, is kept. The file as it was is saved under
 * `<codex home>/hyper-ai-terminal/backups/` before every change. A file that is not valid JSON
 * or has another shape is never edited.
 *
 * Codex does not run a new or changed hook until the user has reviewed it (`/hooks` in Codex).
 * That step cannot and should not be automated; every report says so.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentIntegration, IntegrationReport } from '@hat/protocol';
import {
	asHooksDocument,
	CODEX_HOOK_EVENTS,
	CODEX_HOOKS_VERSION,
	hookCommand,
	inspectHooks,
	isEmptyDocument,
	mergeHooks,
	removeHooks,
	type HooksDocument,
} from './hooks-file';

export const CODEX_FOLDER = 'hyper-ai-terminal';
export const BRIDGE_EXE = 'hat-bridge.exe';
const MANIFEST = '.hat-install.json';
/** Files taken from the bridge folder: the exe and what it may need next to it. */
const BRIDGE_FILE = /^(hat-bridge\.exe|hat-bridge\.exe\.config|[^\\/]+\.dll)$/i;
const KEEP_BACKUPS = 5;
const LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);
export const TRUST_HINT = 'Codex runs new or changed hooks only after you trust them: start Codex and run /hooks once.';

export interface CodexIntegrationOptions {
	/** Codex's home directory. Default: CODEX_HOME, else ~/.codex. */
	codexHome?: string;
	/**
	 * Folder with hat-bridge.exe (the Stream Deck plugin's bin/bridge). Default: the repository's
	 * native/bridge/dist when it exists.
	 */
	bridgeDir?: string;
	now?: () => number;
	/** Retries of a folder swap while files are locked (default 12 x 150 ms). */
	retry?: { attempts: number; delayMs: number };
}

export interface CodexIntegration extends AgentIntegration {
	readonly codexHome: string;
	readonly hooksPath: string;
	readonly exePath: string;
}

export function defaultCodexHome(env: NodeJS.ProcessEnv = process.env): string {
	const fromEnv = env['CODEX_HOME'];
	return fromEnv && fromEnv.trim() !== '' ? fromEnv : join(homedir(), '.codex');
}

function repoPath(...parts: string[]): string | undefined {
	try {
		// packages/hub/src/adapters/codex/integration.ts -> repo root
		return join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..', ...parts);
	} catch {
		return undefined;
	}
}

function sha256File(path: string): string {
	return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

type HooksFile =
	| { ok: true; exists: boolean; doc: HooksDocument; raw: string | null; indent: string }
	| { ok: false; error: string };

export function createCodexIntegration(options: CodexIntegrationOptions = {}): CodexIntegration {
	const codexHome = options.codexHome ?? defaultCodexHome();
	const now = options.now ?? (() => Date.now());
	const retry = options.retry ?? { attempts: 12, delayMs: 150 };
	const bridgeCandidates = options.bridgeDir ? [options.bridgeDir] : [repoPath('native', 'bridge', 'dist')].filter((d): d is string => !!d);

	const ownDir = join(codexHome, CODEX_FOLDER);
	const binDir = join(ownDir, 'bin');
	const exePath = join(binDir, BRIDGE_EXE);
	const manifestPath = join(ownDir, MANIFEST);
	const backupDir = join(ownDir, 'backups');
	const hooksPath = join(codexHome, 'hooks.json');

	function stamp(): string {
		return new Date(now()).toISOString().replace(/[:.]/g, '-');
	}

	function readHooks(): HooksFile {
		if (!existsSync(hooksPath)) return { ok: true, exists: false, doc: { hooks: {} }, raw: null, indent: '  ' };
		const raw = readFileSync(hooksPath, 'utf8');
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw.replace(/^﻿/, ''));
		} catch {
			return { ok: false, error: 'hooks.json is not valid JSON; it is left alone' };
		}
		const doc = asHooksDocument(parsed);
		if (!doc) return { ok: false, error: 'hooks.json does not have the expected shape ({"hooks": {...}}); it is left alone' };
		return { ok: true, exists: true, doc, raw, indent: /^[ \t]+(?=")/m.exec(raw)?.[0] ?? '  ' };
	}

	function serialize(doc: HooksDocument, indent: string): string {
		return JSON.stringify(doc, null, indent) + '\n';
	}

	/** Saves the file as it is now, then replaces it atomically (or deletes it when `next` is null). */
	function writeHooks(file: Extract<HooksFile, { ok: true }>, next: HooksDocument | null, label: string): string | null {
		let saved: string | null = null;
		if (file.raw !== null) {
			saved = join(backupDir, `${stamp()}-${label}-hooks.json`);
			mkdirSync(backupDir, { recursive: true });
			writeFileSync(saved, file.raw);
			pruneBackups();
		}
		if (next === null) {
			rmSync(hooksPath, { force: true });
			return saved;
		}
		const tmp = `${hooksPath}.hat-tmp`;
		writeFileSync(tmp, serialize(next, file.indent));
		renameSync(tmp, hooksPath);
		return saved;
	}

	function pruneBackups(): void {
		try {
			const list = readdirSync(backupDir)
				.filter((n) => n.endsWith('-hooks.json'))
				.sort();
			for (const old of list.slice(0, Math.max(0, list.length - KEEP_BACKUPS))) rmSync(join(backupDir, old), { force: true });
		} catch {
			/* best effort */
		}
	}

	function bridgeSource(): { dir: string; names: string[] } | { problem: string } {
		const dir = bridgeCandidates.find((d) => existsSync(join(d, BRIDGE_EXE)));
		if (!dir) return { problem: `${BRIDGE_EXE} not found in ${bridgeCandidates.join(' or ') || '(no bridge folder given)'}` };
		return { dir, names: readdirSync(dir).filter((n) => BRIDGE_FILE.test(n) && statSync(join(dir, n)).isFile()) };
	}

	/** True when the installed bin folder holds exactly the bundled bridge files. */
	function bridgeUpToDate(src: { dir: string; names: string[] }): boolean {
		if (!existsSync(binDir)) return false;
		const installed = readdirSync(binDir).sort();
		if (JSON.stringify(installed) !== JSON.stringify([...src.names].sort())) return false;
		return src.names.every((n) => sha256File(join(binDir, n)) === sha256File(join(src.dir, n)));
	}

	async function renameWithRetry(from: string, to: string): Promise<void> {
		let last: unknown;
		for (let attempt = 0; attempt < Math.max(1, retry.attempts); attempt++) {
			try {
				renameSync(from, to);
				return;
			} catch (err) {
				last = err;
				if (!LOCK_CODES.has((err as NodeJS.ErrnoException).code ?? '')) break;
				await sleep(retry.delayMs);
			}
		}
		throw last;
	}

	function removeQuietly(path: string): void {
		try {
			rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch {
			/* a running hook may still hold the exe; the folder is ours and harmless */
		}
	}

	/** Replaces bin/ with the bundled bridge. A rename works while a hook runs the exe; overwriting it does not. */
	async function installBridge(src: { dir: string; names: string[] }): Promise<void> {
		const ts = stamp();
		const staging = join(ownDir, `bin.staging-${ts}`);
		removeQuietly(staging);
		mkdirSync(staging, { recursive: true });
		try {
			for (const n of src.names) cpSync(join(src.dir, n), join(staging, n));
		} catch (err) {
			removeQuietly(staging);
			throw err;
		}
		if (!existsSync(binDir)) {
			await renameWithRetry(staging, binDir);
			return;
		}
		const old = join(ownDir, `bin.old-${ts}`);
		try {
			await renameWithRetry(binDir, old);
		} catch (err) {
			removeQuietly(staging);
			throw err;
		}
		try {
			await renameWithRetry(staging, binDir);
		} catch (err) {
			// Put the previous version back so that the installed hooks keep working.
			try {
				await renameWithRetry(old, binDir);
			} catch {
				/* reported by the caller */
			}
			removeQuietly(staging);
			throw err;
		}
		removeQuietly(old);
	}

	function readManifest(): { createdHooksFile?: boolean } {
		try {
			const m: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
			return m && typeof m === 'object' ? (m as { createdHooksFile?: boolean }) : {};
		} catch {
			return {};
		}
	}

	function tomlHooksNote(): string | null {
		try {
			const toml = readFileSync(join(codexHome, 'config.toml'), 'utf8');
			// `[hooks.state...]` is where Codex records which hooks the user trusted: not a declaration.
			return /^\s*\[\[?\s*hooks\s*(\.\s*(?!state\b)[\w'"-]+[^\]]*)?\]/m.test(toml) ? 'config.toml also declares hooks: Codex warns at startup when both files do' : null;
		} catch {
			return null;
		}
	}

	async function status(): Promise<IntegrationReport> {
		const details: string[] = [`hooks file: ${hooksPath}`, `emitter: ${exePath}`];
		if (!existsSync(codexHome)) {
			details.push(`Codex home not found (${codexHome}): is Codex installed?`, 'not installed');
			return { status: 'missing', details };
		}
		const file = readHooks();
		if (!file.ok) return { status: 'unknown', details: [...details, file.error] };
		const found = inspectHooks(file.doc, exePath);
		const hasBridge = existsSync(exePath);
		if (found.ours === 0 && !hasBridge) {
			details.push('not installed');
			return { status: 'missing', details };
		}
		const problems: string[] = [];
		if (!hasBridge) problems.push(`${BRIDGE_EXE} is missing from ${binDir}`);
		else {
			const src = bridgeSource();
			if ('problem' in src) details.push(`cannot compare the emitter: ${src.problem}`);
			else if (!bridgeUpToDate(src)) problems.push(`the installed ${BRIDGE_EXE} differs from the bundled bridge`);
		}
		if (found.missing.length) problems.push(`no hook installed for: ${found.missing.join(', ')}`);
		if (found.different.length) problems.push(`the installed hook differs from this version for: ${found.different.join(', ')}`);
		if (found.stale.length) problems.push(`hooks this version no longer uses: ${found.stale.join(', ')}`);
		if (problems.length > 0) return { status: 'outdated', details: [...details, ...problems, 'run install to update it in place'] };
		details.push(`installed and up to date (version ${CODEX_HOOKS_VERSION}, ${found.current.length} hooks)`, TRUST_HINT);
		const note = tomlHooksNote();
		if (note) details.push(note);
		return { status: 'installed', details };
	}

	async function install(opts: { dryRun?: boolean } = {}): Promise<IntegrationReport> {
		const dry = opts.dryRun === true;
		const details: string[] = [`hooks file: ${hooksPath}`, `emitter: ${exePath}`];
		if (!existsSync(codexHome)) {
			details.push(`cannot install: Codex home not found (${codexHome}); is Codex installed?`);
			return { status: 'missing', details };
		}
		const file = readHooks();
		if (!file.ok) return { status: 'unknown', details: [...details, `refusing: ${file.error}`] };
		const before = inspectHooks(file.doc, exePath);
		const wasInstalled = before.ours > 0 || existsSync(exePath);
		const src = bridgeSource();
		if ('problem' in src) {
			details.push(`cannot install: ${src.problem}`);
			return { status: wasInstalled ? 'outdated' : 'missing', details };
		}
		const hooksCurrent = before.current.length === CODEX_HOOK_EVENTS.length && before.different.length === 0 && before.stale.length === 0;
		const bridgeCurrent = bridgeUpToDate(src);
		if (hooksCurrent && bridgeCurrent) {
			details.push(`already installed and up to date (version ${CODEX_HOOKS_VERSION}); nothing to do`, TRUST_HINT);
			return { status: 'installed', details };
		}
		const prefix = dry ? 'would ' : '';
		if (!bridgeCurrent) details.push(`${prefix}${existsSync(binDir) ? 'update' : 'create'} ${binDir} with ${src.names.length} file(s)`);
		if (!hooksCurrent) {
			details.push(
				file.exists
					? `${prefix}add ${CODEX_HOOK_EVENTS.length} hook entries to ${hooksPath}, keeping what is there (a copy goes to ${backupDir})`
					: `${prefix}create ${hooksPath} with ${CODEX_HOOK_EVENTS.length} hook entries`,
			);
		}
		if (dry) return { status: wasInstalled ? 'outdated' : 'missing', details };

		mkdirSync(ownDir, { recursive: true });
		if (!bridgeCurrent) {
			try {
				await installBridge(src);
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code ?? 'error';
				details.push(`could not update ${binDir}: it is in use (${code}); nothing else was changed. Try again in a moment.`);
				return { status: wasInstalled ? 'outdated' : 'missing', details };
			}
		}
		if (!hooksCurrent) {
			const saved = writeHooks(file, mergeHooks(file.doc, exePath), 'before-install');
			if (saved) details.push(`previous hooks.json kept in ${saved}`);
		}
		const createdHooksFile = readManifest().createdHooksFile === true || !file.exists;
		writeFileSync(
			manifestPath,
			JSON.stringify(
				{ name: CODEX_FOLDER, version: CODEX_HOOKS_VERSION, installedAt: new Date(now()).toISOString(), createdHooksFile, command: hookCommand(exePath) },
				null,
				2,
			) + '\n',
		);
		details.push(`installed version ${CODEX_HOOKS_VERSION}`, TRUST_HINT);
		const note = tomlHooksNote();
		if (note) details.push(note);
		return { status: 'installed', details };
	}

	async function uninstall(opts: { dryRun?: boolean } = {}): Promise<IntegrationReport> {
		const dry = opts.dryRun === true;
		const details: string[] = [`hooks file: ${hooksPath}`, `emitter: ${exePath}`];
		const file = readHooks();
		if (!file.ok) return { status: 'unknown', details: [...details, `refusing: ${file.error}`] };
		const { doc, removed } = removeHooks(file.doc);
		const hasFolder = existsSync(binDir) || existsSync(manifestPath);
		if (removed === 0 && !hasFolder) {
			details.push('not installed; nothing to do');
			return { status: 'missing', details };
		}
		const deleteFile = removed > 0 && isEmptyDocument(doc) && readManifest().createdHooksFile === true;
		const prefix = dry ? 'would ' : '';
		if (removed > 0) {
			details.push(deleteFile ? `${prefix}delete ${hooksPath} (it holds nothing else)` : `${prefix}remove ${removed} hook entries from ${hooksPath}, keeping the rest`);
		}
		if (hasFolder) details.push(`${prefix}remove ${binDir}`);
		if (dry) return { status: 'installed', details };

		if (removed > 0) {
			const saved = writeHooks(file, deleteFile ? null : doc, 'before-uninstall');
			if (saved) details.push(`previous hooks.json kept in ${saved}`);
		}
		if (existsSync(binDir)) {
			const gone = join(ownDir, `bin.removed-${stamp()}`);
			try {
				await renameWithRetry(binDir, gone);
				removeQuietly(gone);
			} catch (err) {
				details.push(`could not remove ${binDir}: it is in use (${(err as NodeJS.ErrnoException).code ?? 'error'}); the hook entries are gone, the folder can be deleted by hand`);
			}
		}
		rmSync(manifestPath, { force: true });
		try {
			if (readdirSync(ownDir).length === 0) rmSync(ownDir, { recursive: true });
		} catch {
			/* backups stay */
		}
		return { status: 'missing', details };
	}

	return { status, install, uninstall, codexHome, hooksPath, exePath };
}
