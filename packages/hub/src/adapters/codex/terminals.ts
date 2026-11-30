/**
 * Which terminal process shows a Codex session.
 *
 * Codex runs its agent either inside the terminal UI process (`codex --no-daemon`, or when no
 * background server exists) or in a shared background server (`codex.exe app-server ...`), which
 * a plain `codex` uses once that server is installed. Hooks are run by whichever process runs
 * the agent. In the second case the emitter's process chain leads to the server, which has no
 * console to type into and whose environment says nothing about the user's terminal tab.
 *
 * So the adapter looks at the Codex processes themselves (image name, command line, current
 * directory, supplied by the terminal bridge) and reports a terminal only when it is sure:
 *   - the hook came from a terminal UI process: that process;
 *   - the hook came from a server: the one terminal UI process whose current directory (or
 *     `--cd` argument) is the session's working directory. None or several: no terminal.
 * A wrong guess would type "y" into somebody else's approval dialog, so there is no guessing.
 */
import type { TerminalRef } from '@hat/protocol';

export interface CodexProcess {
	pid: number;
	/** Current directory; null when the process cannot be read (elevated). */
	cwd: string | null;
	/** Full command line; null when the process cannot be read. */
	commandLine: string | null;
	/** Whether the process is attached to a console; null or absent when not known. */
	hasConsole?: boolean | null;
	/** Creation time as a Windows FILETIME (100 ns since 1601-01-01 UTC), decimal string. */
	startedAtFileTime?: string | null;
}

export type CodexProcessKind =
	/** `codex app-server ...`: the background server, or one started for a remote client. */
	| 'server'
	/** The interactive terminal UI (no subcommand, `resume`, `fork`, `agents`, or a prompt). */
	| 'terminal'
	/**
	 * `codex exec`, `codex mcp-server` and other non-interactive subcommands; also any process
	 * called codex.exe that has no console (a windowed program such as the desktop app).
	 */
	| 'other'
	/** The command line could not be read. */
	| 'unknown';

const NOT_INTERACTIVE: ReadonlySet<string> = new Set([
	'exec',
	'e',
	'review',
	'login',
	'logout',
	'mcp',
	'mcp-server',
	'plugin',
	'remote-control',
	'app',
	'completion',
	'update',
	'doctor',
	'sandbox',
	'debug',
	'apply',
	'a',
	'queue',
	'archive',
	'delete',
	'unarchive',
	'migrate-rollouts',
	'migrate-nfs-db',
	'cloud',
	'exec-server',
	'features',
	'help',
]);

/** Options of the interactive command that take a value in the next argument. */
const VALUE_OPTIONS: ReadonlySet<string> = new Set([
	'-c',
	'--config',
	'--enable',
	'--disable',
	'--remote',
	'--remote-auth-token-env',
	'-i',
	'--image',
	'-m',
	'--model',
	'--local-provider',
	'-p',
	'--profile',
	'-s',
	'--sandbox',
	'-C',
	'--cd',
	'--add-dir',
	'-a',
	'--ask-for-approval',
]);

/** Splits a Windows command line into arguments (quotes group, a doubled quote inside quotes is literal). */
export function splitCommandLine(commandLine: string): string[] {
	const out: string[] = [];
	let cur = '';
	let quoted = false;
	let started = false;
	for (let i = 0; i < commandLine.length; i++) {
		const ch = commandLine[i]!;
		if (ch === '"') {
			if (quoted && commandLine[i + 1] === '"') {
				cur += '"';
				i++;
			} else quoted = !quoted;
			started = true;
		} else if (!quoted && (ch === ' ' || ch === '\t')) {
			if (started) out.push(cur);
			cur = '';
			started = false;
		} else {
			cur += ch;
			started = true;
		}
	}
	if (started) out.push(cur);
	return out;
}

/** The first positional argument (the subcommand or a prompt) and the value of `-C` / `--cd`. */
function parseArgs(commandLine: string): { exe: string; first: string | undefined; cd: string | undefined } {
	const [exe = '', ...args] = splitCommandLine(commandLine);
	let first: string | undefined;
	let cd: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (a === '--') {
			first ??= args[i + 1];
			break;
		}
		if (a.startsWith('-')) {
			const eq = a.indexOf('=');
			const name = eq > 0 ? a.slice(0, eq) : a;
			if (name === '-C' || name === '--cd') cd ??= eq > 0 ? a.slice(eq + 1) : args[i + 1];
			if (eq < 0 && VALUE_OPTIONS.has(name)) i++;
			continue;
		}
		first ??= a;
	}
	return { exe, first, cd };
}

export function kindOf(process: CodexProcess): CodexProcessKind {
	if (typeof process.commandLine !== 'string' || process.commandLine.trim() === '') return 'unknown';
	const { exe, first } = parseArgs(process.commandLine);
	if (first === 'app-server' || /[\\/]app-server-daemon[\\/]/i.test(exe)) return 'server';
	// A terminal UI lives in a console. Without one this is something else with the same name.
	if (process.hasConsole === false) return 'other';
	if (first !== undefined && NOT_INTERACTIVE.has(first)) return 'other';
	return 'terminal';
}

/** Canonical form for comparing Windows paths: backslashes, no `\\?\` prefix, no trailing slash, lower case. */
export function pathKey(path: string): string {
	let p = path.trim().replace(/\//g, '\\');
	if (p.startsWith('\\\\?\\')) p = p.slice(4);
	if (p.length > 3) p = p.replace(/\\+$/, '');
	return p.toLowerCase();
}

function isAbsolute(path: string): boolean {
	return /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith('\\\\');
}

/**
 * The directory a terminal UI process works in, as written: its `--cd` argument when given, else
 * its current directory. Undefined when it cannot be told.
 */
export function directoryOf(process: CodexProcess): string | undefined {
	const { cd } = parseArgs(process.commandLine ?? '');
	if (cd && cd.trim() !== '') {
		if (isAbsolute(cd)) return cd.trim();
		if (!process.cwd) return undefined;
		// A relative --cd: only the plain "sub\dir" form is resolved; anything with ".." stays unknown.
		if (/(^|[\\/])\.\.([\\/]|$)/.test(cd)) return undefined;
		return `${process.cwd.replace(/[\\/]+$/, '')}\\${cd.trim().replace(/^\.[\\/]/, '')}`;
	}
	return process.cwd || undefined;
}

/** directoryOf as a pathKey, for comparing. */
export function workingDirectory(process: CodexProcess): string | undefined {
	const dir = directoryOf(process);
	return dir === undefined ? undefined : pathKey(dir);
}

/** The pid of the one terminal UI process that works in `sessionCwd`; undefined for none or several. */
export function findTerminal(sessionCwd: string | undefined, processes: Iterable<CodexProcess>): number | undefined {
	if (!sessionCwd || sessionCwd.trim() === '') return undefined;
	const wanted = pathKey(sessionCwd);
	let found: number | undefined;
	for (const p of processes) {
		if (kindOf(p) !== 'terminal' || workingDirectory(p) !== wanted) continue;
		if (found !== undefined) return undefined; // two candidates: not sure, so no terminal
		found = p.pid;
	}
	return found;
}

export interface CodexTerminalsOptions {
	/** Lists the running codex.exe processes. Rejects when the terminal bridge is not available. */
	listProcesses: () => Promise<CodexProcess[]>;
	now?: () => number;
	/** Shortest gap between two listings requested by events (default 1 s). */
	minRefreshGapMs?: number;
}

export class CodexTerminals {
	private processes = new Map<number, CodexProcess>();
	/** False until a listing succeeded, and again after one failed: then the hook's own chain is used. */
	private usable = false;
	private inFlight: Promise<void> | null = null;
	private lastRefresh = -Infinity;
	private readonly now: () => number;
	private readonly minGap: number;

	constructor(private readonly options: CodexTerminalsOptions) {
		this.now = options.now ?? (() => Date.now());
		this.minGap = options.minRefreshGapMs ?? 1_000;
	}

	/**
	 * The terminal to report for an event of a session working in `cwd`, whose hook ran under the
	 * codex.exe process `origin`. `fromHook` is what the hook's own process chain says. Returns
	 * undefined when the terminal is not known (yet): the hub then keeps what it had.
	 */
	resolve(cwd: string | undefined, origin: number | undefined, fromHook: Partial<TerminalRef> | undefined): Partial<TerminalRef> | undefined {
		if (!this.usable) {
			this.refreshSoon();
			return fromHook;
		}
		const process = origin === undefined ? undefined : this.processes.get(origin);
		if (!process) {
			// A process started after the last listing: look again, and say nothing meanwhile.
			this.refreshSoon();
			return undefined;
		}
		if (kindOf(process) !== 'server') return fromHook;
		const pid = findTerminal(cwd, this.processes.values());
		if (pid === undefined) {
			this.refreshSoon(); // the terminal UI may have started since
			return undefined;
		}
		// Only the pid: the pane id in the hook's environment is the server's, not this terminal's.
		return { pid };
	}

	/** The processes of the last listing; null when there is none to rely on (the last one failed). */
	list(): CodexProcess[] | null {
		return this.usable ? [...this.processes.values()] : null;
	}

	/** True when the last listing shows `pid` as a terminal UI process. */
	isTerminalUi(pid: number): boolean {
		const process = this.usable ? this.processes.get(pid) : undefined;
		return process !== undefined && kindOf(process) === 'terminal';
	}

	/** Lists the processes now (one listing at a time). Never rejects. */
	refresh(): Promise<void> {
		if (this.inFlight) return this.inFlight;
		this.lastRefresh = this.now();
		this.inFlight = this.options
			.listProcesses()
			.then((list) => {
				const next = new Map<number, CodexProcess>();
				for (const p of Array.isArray(list) ? list : []) {
					if (!p || typeof p.pid !== 'number' || p.pid <= 0) continue;
					next.set(p.pid, {
						pid: p.pid,
						cwd: p.cwd ?? null,
						commandLine: p.commandLine ?? null,
						hasConsole: typeof p.hasConsole === 'boolean' ? p.hasConsole : null,
						startedAtFileTime: typeof p.startedAtFileTime === 'string' ? p.startedAtFileTime : null,
					});
				}
				this.processes = next;
				this.usable = true;
			})
			.catch(() => {
				this.usable = false;
			})
			.finally(() => {
				this.inFlight = null;
			});
		return this.inFlight;
	}

	private refreshSoon(): void {
		if (this.inFlight || this.now() - this.lastRefresh < this.minGap) return;
		void this.refresh();
	}
}
