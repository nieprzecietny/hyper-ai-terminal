/**
 * Session discovery for Claude Code: the session registry (see registry.ts) first, and
 * `claude agents --json`, the documented way (about 1.3 s per call here), as fallback and
 * cross-check. The CLI is spawned without a shell, with a timeout; output parsed defensively.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DiscoveredSession } from '@hat/protocol';
import { isRecord, num, str } from '../../text';
import { readSessionRegistry, type RegistryResult } from './registry';

export interface DiscoverOptions {
	/** Path to claude.exe. Default: found on PATH, else %USERPROFILE%\.local\bin\claude.exe. */
	claudePath?: string;
	timeoutMs?: number;
	/** Replaces the process call (tests). */
	run?: () => Promise<string>;
}

export function parseAgentsJson(text: string): DiscoveredSession[] {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		// Tolerate noise before the array (warnings on stdout).
		const start = text.indexOf('[');
		const end = text.lastIndexOf(']');
		if (start === -1 || end <= start) return [];
		try {
			data = JSON.parse(text.slice(start, end + 1));
		} catch {
			return [];
		}
	}
	const list = Array.isArray(data) ? data : isRecord(data) && Array.isArray(data['agents']) ? data['agents'] : [];
	const out: DiscoveredSession[] = [];
	for (const item of list) {
		if (!isRecord(item)) continue;
		const id = str(item['sessionId']) ?? str(item['session_id']) ?? str(item['id']);
		if (!id || id.length > 200) continue;
		const d: DiscoveredSession = { agentSessionId: id };
		const pid = num(item['pid']);
		if (pid !== undefined && pid > 0) d.pid = pid;
		const cwd = str(item['cwd']);
		if (cwd) d.cwd = cwd;
		const name = str(item['name']);
		if (name) d.title = name;
		const status = str(item['status']);
		if (status === 'busy' || status === 'waiting' || status === 'idle') d.status = status;
		const waitingFor = str(item['waitingFor']);
		if (waitingFor && d.status === 'waiting') d.waitingFor = waitingFor;
		const startedAt = num(item['startedAt']);
		if (startedAt !== undefined) d.startedAt = startedAt;
		const kind = str(item['kind']);
		d.interactive = kind === undefined ? true : kind === 'interactive';
		out.push(d);
	}
	return out;
}

let resolvedClaude: string | null = null;

/** Finds claude.exe: PATH first (exec without a shell needs a real .exe), then the native installer location. */
export function findClaudeExecutable(env: NodeJS.ProcessEnv = process.env): string {
	if (resolvedClaude) return resolvedClaude;
	const dirs = (env['PATH'] ?? env['Path'] ?? '').split(';').filter(Boolean);
	for (const dir of dirs) {
		const candidate = join(dir, 'claude.exe');
		if (existsSync(candidate)) return (resolvedClaude = candidate);
	}
	const local = join(env['USERPROFILE'] ?? homedir(), '.local', 'bin', 'claude.exe');
	if (existsSync(local)) return (resolvedClaude = local);
	return 'claude.exe';
}

export function runClaudeAgents(options: DiscoverOptions = {}): Promise<string> {
	const exe = options.claudePath ?? findClaudeExecutable();
	const timeout = options.timeoutMs ?? 10_000;
	return new Promise((resolve, reject) => {
		execFile(
			exe,
			['agents', '--json'],
			{ timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024, shell: false, encoding: 'utf8' },
			(err, stdout) => {
				if (err) reject(err);
				else resolve(stdout);
			},
		);
	});
}

export interface ClaudeDiscovererOptions extends DiscoverOptions {
	/** `<claude home>/sessions`; false disables the registry (CLI only). */
	registryDir?: string | false;
	isPidAlive?: (pid: number) => boolean;
	listPipes?: () => Set<string> | null;
	/** While the registry is usable, `claude agents --json` runs at most this often as a cross-check. Default 60 s. */
	cliCrossCheckMs?: number;
	now?: () => number;
	/** Called after each discovery with what was used (for logs and tests). */
	onReport?: (report: DiscoverReport) => void;
}

export interface DiscoverReport {
	source: 'registry' | 'registry+cli' | 'cli';
	registry: Omit<RegistryResult, 'sessions'> & { sessions: number };
	cli?: { sessions: number } | { error: string };
}

/**
 * Discovery for Claude Code. Primary source: the session registry (a directory read, a few
 * microseconds per file, works across integrity levels). `claude agents --json` (about 1.3 s, and
 * blind to elevated sessions from a medium-integrity process) is used when the registry is not
 * usable or lists no live interactive session, and otherwise at most every `cliCrossCheckMs` to
 * pick up anything the registry missed. claude.exe is therefore never spawned more often than
 * once per discover() call, as before, and usually far less.
 */
export function createClaudeDiscoverer(options: ClaudeDiscovererOptions = {}): () => Promise<DiscoveredSession[]> {
	const now = options.now ?? (() => Date.now());
	const crossCheckMs = options.cliCrossCheckMs ?? 60_000;
	let lastCli = -Infinity;
	return async () => {
		const reg: RegistryResult =
			options.registryDir === false || options.registryDir === undefined
				? { usable: false, sessions: [], recognised: 0, ignored: 0, stale: 0, notInteractive: 0, reason: 'registry disabled' }
				: readSessionRegistry({
						dir: options.registryDir,
						...(options.isPidAlive ? { isPidAlive: options.isPidAlive } : {}),
						...(options.listPipes ? { listPipes: options.listPipes } : {}),
					});
		const { sessions: regSessions, ...regInfo } = reg;
		const report: DiscoverReport = { source: 'registry', registry: { ...regInfo, sessions: regSessions.length } };
		const t = now();
		const needCli = !reg.usable || regSessions.length === 0 || t - lastCli >= crossCheckMs;
		if (!needCli) {
			options.onReport?.(report);
			return regSessions;
		}
		lastCli = t;
		let cli: DiscoveredSession[];
		try {
			cli = await discoverClaudeSessions(options);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			report.cli = { error: message };
			options.onReport?.(report);
			if (reg.usable) return regSessions;
			throw new Error(`${message}${reg.reason ? `; session registry: ${reg.reason}` : ''}`);
		}
		report.cli = { sessions: cli.length };
		report.source = reg.usable ? 'registry+cli' : 'cli';
		options.onReport?.(report);
		if (!reg.usable) return cli;
		// The registry is fresher (it is what Claude Code writes on every status change); the CLI
		// only adds sessions the registry did not list.
		const seen = new Set(regSessions.map((d) => d.agentSessionId));
		return [...regSessions, ...cli.filter((d) => !seen.has(d.agentSessionId))];
	};
}

export async function discoverClaudeSessions(options: DiscoverOptions = {}): Promise<DiscoveredSession[]> {
	const text = await (options.run ? options.run() : runClaudeAgents(options));
	// An empty list is a valid answer ("[]"); no output or non-JSON output is a failure the hub
	// must be able to report, not silently treat as "no sessions".
	if (text.trim() === '') throw new Error('claude agents --json printed nothing');
	if (!text.includes('[')) throw new Error(`claude agents --json printed unexpected output: ${text.trim().slice(0, 120)}`);
	return parseAgentsJson(text).filter((d) => d.interactive !== false);
}
