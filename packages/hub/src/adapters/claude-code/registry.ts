/**
 * Claude Code's live-session registry: `<claude home>/sessions/<pid>.json`, one file per running
 * session (internal, undocumented format; observed on 2.1.331 and 2.1.332). Readable by a
 * medium-integrity process even when the sessions run elevated, unlike `claude agents --json`,
 * which then prints []. Status updates are prompt (busy/waiting/idle within about 0.1 s) and the
 * file is deleted on a clean exit.
 *
 * Only `^\d+\.json$` files are read (never the `<pid>.<hash>.key` files next to them). Every file
 * is parsed defensively; anything without the expected shape is ignored. A file whose process
 * is gone, or whose pid now belongs to another process, is ignored too (see `isLive`).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DiscoveredSession } from '@hat/protocol';
import { isRecord, num, str } from '../../text';

export const REGISTRY_FILE = /^(\d{1,10})\.json$/;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_FILES = 256;

export interface RegistryReadOptions {
	/** `<claude home>/sessions`. */
	dir: string;
	/** Process liveness (signal 0; EPERM counts as alive, so it works across integrity levels). */
	isPidAlive?: (pid: number) => boolean;
	/** Names under \\.\pipe\ (null: cannot list, skip the pipe check). */
	listPipes?: () => Set<string> | null;
}

export interface RegistryResult {
	/** False when the directory is missing or unreadable, or no file has the expected shape. */
	usable: boolean;
	sessions: DiscoveredSession[];
	/** Files with a recognised shape (live or not). */
	recognised: number;
	/** Files ignored as malformed or unknown. */
	ignored: number;
	/** Recognised files whose process is gone or was replaced. */
	stale: number;
	/** Recognised files that are not interactive sessions. */
	notInteractive: number;
	/** Why the registry is not usable, when it is not. */
	reason?: string;
}

export function defaultIsPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === 'EPERM';
	}
}

/** Lists named pipes without connecting to any of them. */
export function defaultListPipes(): Set<string> | null {
	try {
		return new Set(readdirSync('\\\\.\\pipe\\').map((n) => n.toLowerCase()));
	} catch {
		return null;
	}
}

const PIPE_PREFIX = '\\\\.\\pipe\\';

/**
 * Liveness with a guard against pid reuse: the pid must be alive and, when the file names the
 * session's messaging pipe (`\\.\pipe\LOCAL\cc-msg-<hex>`), that pipe must still exist. A pipe
 * belongs to its server process, so a reused pid has no such pipe. Files without a pipe path
 * fall back to the pid check alone (residual risk: a crashed session whose pid was reused).
 */
function isLive(pid: number, pipePath: string | undefined, isPidAlive: (pid: number) => boolean, pipes: () => Set<string> | null): boolean {
	if (!isPidAlive(pid)) return false;
	if (!pipePath || !pipePath.toLowerCase().startsWith(PIPE_PREFIX)) return true;
	const listed = pipes();
	if (listed === null) return true;
	return listed.has(pipePath.slice(PIPE_PREFIX.length).toLowerCase());
}

/** Parses one registry file's JSON. Returns null when the shape is not recognised. */
export function parseRegistryEntry(fileName: string, text: string): (DiscoveredSession & { pipe?: string; kind?: string }) | null {
	const m = REGISTRY_FILE.exec(fileName);
	if (!m) return null;
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		return null;
	}
	if (!isRecord(data)) return null;
	const pid = num(data['pid']);
	const id = str(data['sessionId']);
	if (pid === undefined || !Number.isInteger(pid) || pid <= 0 || String(pid) !== m[1]) return null;
	if (!id || id.length > 200) return null;
	const d: DiscoveredSession & { pipe?: string; kind?: string } = { agentSessionId: id, pid };
	const cwd = str(data['cwd']);
	if (cwd && cwd.length <= 4096) d.cwd = cwd;
	const name = str(data['name']);
	if (name) d.title = name;
	const startedAt = num(data['startedAt']);
	if (startedAt !== undefined && startedAt > 0) d.startedAt = startedAt;
	const status = str(data['status']);
	// Unknown status values are not guessed at: the session is listed, its phase left alone.
	if (status === 'busy' || status === 'waiting' || status === 'idle') d.status = status;
	const waitingFor = str(data['waitingFor']);
	if (waitingFor && d.status === 'waiting') d.waitingFor = waitingFor;
	const observedAt = num(data['statusUpdatedAt']) ?? num(data['updatedAt']);
	if (d.status && observedAt !== undefined && observedAt > 0) d.observedAt = observedAt;
	const kind = str(data['kind']);
	if (kind !== undefined) d.kind = kind;
	d.interactive = kind === undefined || kind === 'interactive';
	const pipe = str(data['messagingSocketPath']);
	if (pipe) d.pipe = pipe;
	return d;
}

export function readSessionRegistry(options: RegistryReadOptions): RegistryResult {
	const result: RegistryResult = { usable: false, sessions: [], recognised: 0, ignored: 0, stale: 0, notInteractive: 0 };
	let names: string[];
	try {
		names = readdirSync(options.dir);
	} catch (err) {
		result.reason = `cannot read ${options.dir}: ${(err as NodeJS.ErrnoException).code ?? 'error'}`;
		return result;
	}
	const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
	let pipeCache: Set<string> | null | undefined;
	const pipes = (): Set<string> | null => {
		if (pipeCache === undefined) pipeCache = (options.listPipes ?? defaultListPipes)();
		return pipeCache;
	};
	const candidates = names.filter((n) => REGISTRY_FILE.test(n)).slice(0, MAX_FILES);
	for (const name of candidates) {
		const full = join(options.dir, name);
		let text: string;
		try {
			const st = statSync(full);
			if (!st.isFile() || st.size > MAX_FILE_BYTES) {
				result.ignored++;
				continue;
			}
			text = readFileSync(full, 'utf8');
		} catch {
			result.ignored++; // vanished or locked while being rewritten
			continue;
		}
		const entry = parseRegistryEntry(name, text);
		if (!entry) {
			result.ignored++;
			continue;
		}
		result.recognised++;
		if (!entry.interactive) {
			result.notInteractive++;
			continue;
		}
		if (!isLive(entry.pid!, entry.pipe, isPidAlive, pipes)) {
			result.stale++;
			continue;
		}
		const { pipe: _pipe, kind: _kind, ...session } = entry;
		result.sessions.push(session);
	}
	// An empty directory is a valid answer (no sessions). Files that are all unrecognisable mean
	// the format changed: not usable, so the caller falls back to the CLI.
	if (candidates.length > 0 && result.recognised === 0) {
		result.reason = `none of ${candidates.length} registry file(s) has the expected shape`;
		return result;
	}
	result.usable = true;
	return result;
}
