/**
 * Owns one `hat-bridge.exe serve` child process: JSON lines on stdin/stdout, request/response
 * correlation by id, per-request timeouts, restart with exponential backoff when the child dies.
 * Protocol: native/bridge/README.md.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { NULL_LOGGER, TerminalError, type Logger, type TerminalErrorCode } from '@hat/protocol';

export interface BridgeProcessOptions {
	/** Executable to start (normally hat-bridge.exe). */
	command: string;
	/** Arguments; default ["serve"]. */
	args?: string[];
	logger?: Logger;
	/** How long to wait for the "ready" event. Default 10 s. */
	startupTimeoutMs?: number;
	/** First restart delay; doubles up to maxBackoffMs. Default 250 ms. */
	initialBackoffMs?: number;
	/** Default 30 s. */
	maxBackoffMs?: number;
	/** A child that lived at least this long resets the backoff. Default 30 s. */
	stableAfterMs?: number;
	/** Extra time the controller waits beyond the bridge's own timeout before giving up. Default 1500 ms. */
	timeoutGraceMs?: number;
	/** Grace period for a clean exit in stop() before the child is killed. Default 1500 ms. */
	stopTimeoutMs?: number;
	/** Called after every (re)start once the bridge is ready. */
	onReady?: (info: ReadyInfo) => void;
}

export interface ReadyInfo {
	version: string;
	protocol: number;
	pid: number;
}

interface Pending {
	op: string;
	resolve: (value: unknown) => void;
	reject: (error: TerminalError) => void;
	timer: NodeJS.Timeout;
}

const KNOWN_CODES: readonly TerminalErrorCode[] = ['unavailable', 'target-not-found', 'access-denied', 'not-supported', 'timeout', 'failed'];

export function toTerminalErrorCode(code: unknown): TerminalErrorCode {
	return typeof code === 'string' && (KNOWN_CODES as readonly string[]).includes(code) ? (code as TerminalErrorCode) : 'failed';
}

export class BridgeProcess {
	private readonly options: Required<Omit<BridgeProcessOptions, 'onReady' | 'logger'>> & Pick<BridgeProcessOptions, 'onReady'>;
	private readonly logger: Logger;
	private child: ChildProcessWithoutNullStreams | null = null;
	private ready = false;
	private stopping = false;
	private started = false;
	private nextId = 1;
	private readonly pending = new Map<number, Pending>();
	private restartTimer: NodeJS.Timeout | null = null;
	private backoffMs: number;
	private startedAt = 0;
	private readyWaiters: Array<{ resolve: () => void; reject: (e: TerminalError) => void }> = [];
	private fatal: TerminalError | null = null;
	/** Number of processes started so far (for tests and diagnostics). */
	launches = 0;

	constructor(options: BridgeProcessOptions) {
		this.logger = options.logger ?? NULL_LOGGER;
		this.options = {
			command: options.command,
			args: options.args ?? ['serve'],
			startupTimeoutMs: options.startupTimeoutMs ?? 10_000,
			initialBackoffMs: options.initialBackoffMs ?? 250,
			maxBackoffMs: options.maxBackoffMs ?? 30_000,
			stableAfterMs: options.stableAfterMs ?? 30_000,
			timeoutGraceMs: options.timeoutGraceMs ?? 1500,
			stopTimeoutMs: options.stopTimeoutMs ?? 1500,
			onReady: options.onReady,
		};
		this.backoffMs = this.options.initialBackoffMs;
	}

	get available(): boolean {
		return this.ready && this.child !== null && !this.stopping;
	}

	/** Starts the bridge and waits for it to be ready. Rejects with "unavailable" when it cannot start. */
	async start(): Promise<void> {
		if (this.started && this.available) return;
		this.started = true;
		this.stopping = false;
		this.fatal = null;
		if (!this.child) this.launch();
		await this.waitReady(this.options.startupTimeoutMs);
	}

	/** Sends one request. Rejects with TerminalError. */
	request<T = unknown>(op: string, params: Record<string, unknown> = {}, timeoutMs = 5000): Promise<T> {
		if (!this.available || !this.child) {
			return Promise.reject(new TerminalError('unavailable', this.fatal?.message ?? 'The native bridge is not running'));
		}
		const id = this.nextId++;
		const child = this.child;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				if (this.pending.delete(id)) reject(new TerminalError('timeout', `${op} timed out after ${timeoutMs} ms`));
			}, timeoutMs + this.options.timeoutGraceMs);
			timer.unref?.();
			this.pending.set(id, { op, resolve: resolve as (v: unknown) => void, reject, timer });
			const line = JSON.stringify({ ...params, id, op, timeoutMs }) + '\n';
			try {
				child.stdin.write(line, (err) => {
					if (err) this.failPending(id, new TerminalError('unavailable', `Writing to the bridge failed: ${err.message}`));
				});
			} catch (err) {
				this.failPending(id, new TerminalError('unavailable', `Writing to the bridge failed: ${(err as Error).message}`));
			}
		});
	}

	/** Stops the bridge (no restart). Pending requests reject with "unavailable". */
	async stop(): Promise<void> {
		this.stopping = true;
		this.started = false;
		if (this.restartTimer) {
			clearTimeout(this.restartTimer);
			this.restartTimer = null;
		}
		this.rejectReadyWaiters(new TerminalError('unavailable', 'The terminal controller was stopped'));
		const child = this.child;
		if (!child) return;
		const exited = new Promise<void>((resolve) => {
			if (child.exitCode !== null || child.signalCode !== null) resolve();
			else child.once('exit', () => resolve());
		});
		// Closing stdin is the shutdown signal: the bridge releases held keys and exits.
		try {
			child.stdin.end();
		} catch {
			// already closed
		}
		const timer = setTimeout(() => {
			try {
				child.kill();
			} catch {
				// already gone
			}
		}, this.options.stopTimeoutMs);
		await exited;
		clearTimeout(timer);
	}

	// ------------------------------------------------------------------ internals

	private launch(): void {
		if (this.stopping) return;
		const { command, args } = this.options;
		if (!existsSync(command)) {
			this.fatal = new TerminalError('unavailable', `The native bridge was not found at ${command}`);
			this.logger.warn(`[terminal] ${this.fatal.message}`);
			this.rejectReadyWaiters(this.fatal);
			return;
		}
		this.launches++;
		this.ready = false;
		this.startedAt = Date.now();
		let child: ChildProcessWithoutNullStreams;
		try {
			child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
		} catch (err) {
			this.fatal = new TerminalError('unavailable', `Could not start the native bridge: ${(err as Error).message}`);
			this.rejectReadyWaiters(this.fatal);
			this.scheduleRestart();
			return;
		}
		this.child = child;
		child.stdin.on('error', () => {
			// EPIPE when the child died; handled by the exit path.
		});
		const out = createInterface({ input: child.stdout, crlfDelay: Infinity });
		out.on('line', (line) => this.onLine(child, line));
		const err = createInterface({ input: child.stderr, crlfDelay: Infinity });
		err.on('line', (line) => this.logger.debug(`[terminal] ${line}`));
		child.once('error', (e: NodeJS.ErrnoException) => {
			this.logger.warn(`[terminal] bridge process error: ${e.message}`);
			if (e.code === 'ENOENT' || e.code === 'EACCES') {
				this.fatal = new TerminalError('unavailable', `Could not start the native bridge: ${e.message}`);
			}
			this.onExit(child, null);
		});
		child.once('exit', (code) => this.onExit(child, code));
	}

	private onLine(child: ChildProcessWithoutNullStreams, line: string): void {
		if (child !== this.child || line.trim() === '') return;
		let msg: Record<string, unknown>;
		try {
			msg = JSON.parse(line) as Record<string, unknown>;
		} catch {
			this.logger.warn(`[terminal] unparseable line from the bridge: ${line.slice(0, 200)}`);
			return;
		}
		if (typeof msg['event'] === 'string') {
			if (msg['event'] === 'ready') {
				this.ready = true;
				this.fatal = null;
				const info: ReadyInfo = {
					version: String(msg['version'] ?? ''),
					protocol: Number(msg['protocol'] ?? 0),
					pid: Number(msg['pid'] ?? child.pid ?? 0),
				};
				this.logger.info(`[terminal] bridge ready (pid ${info.pid}, version ${info.version})`);
				const waiters = this.readyWaiters;
				this.readyWaiters = [];
				for (const w of waiters) w.resolve();
				try {
					this.options.onReady?.(info);
				} catch (e) {
					this.logger.warn(`[terminal] onReady failed: ${(e as Error).message}`);
				}
			} else {
				this.logger.warn(`[terminal] bridge event: ${line.slice(0, 300)}`);
			}
			return;
		}
		const id = typeof msg['id'] === 'number' ? msg['id'] : NaN;
		const p = this.pending.get(id);
		if (!p) return; // answered after our own timeout
		this.pending.delete(id);
		clearTimeout(p.timer);
		if (msg['ok'] === true) {
			p.resolve(msg['result']);
		} else {
			const e = (msg['error'] ?? {}) as Record<string, unknown>;
			p.reject(new TerminalError(toTerminalErrorCode(e['code']), String(e['message'] ?? `${p.op} failed`)));
		}
	}

	private onExit(child: ChildProcessWithoutNullStreams, code: number | null): void {
		if (child !== this.child) return;
		this.child = null;
		this.ready = false;
		const lived = Date.now() - this.startedAt;
		if (!this.stopping) this.logger.warn(`[terminal] bridge exited (code ${code ?? 'none'}) after ${lived} ms`);
		const error = new TerminalError('unavailable', 'The native bridge exited');
		for (const [id] of this.pending) this.failPending(id, error);
		if (this.stopping) return;
		if (lived >= this.options.stableAfterMs) this.backoffMs = this.options.initialBackoffMs;
		if (this.fatal) {
			this.rejectReadyWaiters(this.fatal);
			return; // missing executable: restarting would not help
		}
		this.scheduleRestart();
	}

	private scheduleRestart(): void {
		if (this.stopping || this.restartTimer) return;
		const delay = this.backoffMs;
		this.backoffMs = Math.min(this.backoffMs * 2, this.options.maxBackoffMs);
		this.logger.info(`[terminal] restarting the bridge in ${delay} ms`);
		this.restartTimer = setTimeout(() => {
			this.restartTimer = null;
			this.launch();
		}, delay);
		this.restartTimer.unref?.();
	}

	private failPending(id: number, error: TerminalError): void {
		const p = this.pending.get(id);
		if (!p) return;
		this.pending.delete(id);
		clearTimeout(p.timer);
		p.reject(error);
	}

	private waitReady(timeoutMs: number): Promise<void> {
		if (this.available) return Promise.resolve();
		if (this.fatal && !this.child) return Promise.reject(this.fatal);
		return new Promise<void>((resolve, reject) => {
			const waiter = {
				resolve: () => {
					clearTimeout(timer);
					resolve();
				},
				reject: (e: TerminalError) => {
					clearTimeout(timer);
					reject(e);
				},
			};
			const timer = setTimeout(() => {
				this.readyWaiters = this.readyWaiters.filter((w) => w !== waiter);
				reject(new TerminalError('unavailable', `The native bridge did not become ready within ${timeoutMs} ms`));
			}, timeoutMs);
			timer.unref?.();
			this.readyWaiters.push(waiter);
		});
	}

	private rejectReadyWaiters(error: TerminalError): void {
		const waiters = this.readyWaiters;
		this.readyWaiters = [];
		for (const w of waiters) w.reject(error);
	}
}
