/**
 * Named-pipe ingest server (docs/ARCHITECTURE.md section 5.1).
 * UTF-8 JSON lines, one IngestEnvelope per line, optional one-line IngestReply per line.
 * Lines longer than MAX_ENVELOPE_BYTES and anything that is not a valid envelope are dropped.
 * The pipe carries data only: nothing received here can type into a terminal.
 */
import net from 'node:net';
import type { IngestEnvelope, IngestReply, Logger } from '@hat/protocol';
import { MAX_ENVELOPE_BYTES, NULL_LOGGER } from '@hat/protocol';
import { isRecord } from './text';

export interface PipeServerOptions {
	path: string;
	/** Handles one envelope. May return a reply; exceptions are caught. */
	onEnvelope(envelope: IngestEnvelope): IngestReply | void;
	logger?: Logger;
	maxLineBytes?: number;
	/** A client that sends nothing for this long is disconnected. */
	idleTimeoutMs?: number;
	maxConnections?: number;
}

export interface PipeServerStats {
	accepted: number;
	dropped: number;
	connections: number;
}

export interface PipeServer {
	start(): Promise<void>;
	stop(): Promise<void>;
	readonly state: 'listening' | 'stopped' | 'error';
	readonly lastError: string | null;
	readonly stats: PipeServerStats;
	/** Called when the state changes. */
	onStateChange?: (state: 'listening' | 'stopped' | 'error') => void;
}

/** Validates the envelope shape without trusting anything inside the payload. */
export function asEnvelope(value: unknown): IngestEnvelope | null {
	if (!isRecord(value)) return null;
	if (value['v'] !== 1) return null;
	if (typeof value['agent'] !== 'string' || value['agent'] === '' || value['agent'].length > 64) return null;
	if (typeof value['kind'] !== 'string' || value['kind'] === '' || value['kind'].length > 64) return null;
	if (!('payload' in value)) return null;
	const at = typeof value['at'] === 'number' && Number.isFinite(value['at']) ? value['at'] : Date.now();
	const env = isRecord(value['env']) ? value['env'] : {};
	const proc = isRecord(value['process']) ? value['process'] : {};
	const ancestors = Array.isArray(proc['ancestors'])
		? proc['ancestors']
				.filter((a): a is Record<string, unknown> => isRecord(a) && typeof a['pid'] === 'number')
				.slice(0, 16)
				.map((a) => ({ pid: a['pid'] as number, name: typeof a['name'] === 'string' ? (a['name'] as string).toLowerCase() : '' }))
		: [];
	const envelope: IngestEnvelope = {
		v: 1,
		agent: value['agent'],
		kind: value['kind'],
		at,
		payload: value['payload'],
		env: {},
		process: { emitterPid: typeof proc['emitterPid'] === 'number' ? proc['emitterPid'] : 0, ancestors },
	};
	if (typeof env['wtSession'] === 'string') envelope.env.wtSession = env['wtSession'];
	if (typeof env['wtProfileId'] === 'string') envelope.env.wtProfileId = env['wtProfileId'];
	if (typeof env['termProgram'] === 'string') envelope.env.termProgram = env['termProgram'];
	return envelope;
}

export function createPipeServer(options: PipeServerOptions): PipeServer {
	const logger = options.logger ?? NULL_LOGGER;
	const maxLine = options.maxLineBytes ?? MAX_ENVELOPE_BYTES;
	const idleTimeoutMs = options.idleTimeoutMs ?? 10_000;
	const sockets = new Set<net.Socket>();
	const stats: PipeServerStats = { accepted: 0, dropped: 0, connections: 0 };
	let server: net.Server | null = null;
	let state: 'listening' | 'stopped' | 'error' = 'stopped';
	let lastError: string | null = null;

	const api: PipeServer = {
		get state() {
			return state;
		},
		get lastError() {
			return lastError;
		},
		stats,
		start,
		stop,
	};

	function setState(next: typeof state): void {
		if (state === next) return;
		state = next;
		api.onStateChange?.(next);
	}

	function handleLine(socket: net.Socket, buf: Buffer): void {
		let reply: IngestReply = { ok: false };
		try {
			const text = buf.toString('utf8').replace(/\r$/, '').trim();
			if (text === '') return;
			const parsed: unknown = JSON.parse(text);
			const envelope = asEnvelope(parsed);
			if (!envelope) {
				stats.dropped++;
				logger.debug('ingest: dropped a line that is not an envelope');
			} else {
				stats.accepted++;
				try {
					reply = options.onEnvelope(envelope) ?? { ok: true };
				} catch (err) {
					logger.warn('ingest: handler failed', err instanceof Error ? err.message : String(err));
					reply = { ok: false };
				}
			}
		} catch {
			stats.dropped++;
			logger.debug('ingest: dropped a line that is not JSON');
		}
		if (!socket.destroyed && socket.writable) {
			try {
				socket.write(JSON.stringify(reply) + '\n');
			} catch {
				// The client may already be gone.
			}
		}
	}

	function onConnection(socket: net.Socket): void {
		sockets.add(socket);
		stats.connections++;
		let chunks: Buffer[] = [];
		let size = 0;
		let discarding = false;
		socket.setTimeout(idleTimeoutMs, () => socket.destroy());
		socket.on('error', () => {
			/* client went away; nothing to do */
		});
		socket.on('close', () => sockets.delete(socket));
		socket.on('data', (data: Buffer) => {
			let start = 0;
			while (start < data.length) {
				const nl = data.indexOf(0x0a, start);
				const end = nl === -1 ? data.length : nl;
				const piece = data.subarray(start, end);
				if (!discarding) {
					if (size + piece.length > maxLine) {
						discarding = true;
						chunks = [];
						size = 0;
						stats.dropped++;
						logger.debug('ingest: dropped an oversized line');
					} else if (piece.length > 0) {
						chunks.push(piece);
						size += piece.length;
					}
				}
				if (nl === -1) break;
				if (!discarding && size > 0) handleLine(socket, chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, size));
				chunks = [];
				size = 0;
				discarding = false;
				start = nl + 1;
			}
		});
		socket.on('end', () => {
			if (!discarding && size > 0) handleLine(socket, Buffer.concat(chunks, size));
			chunks = [];
			size = 0;
			socket.end();
		});
	}

	function start(): Promise<void> {
		if (server) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const srv = net.createServer({ allowHalfOpen: true }, onConnection);
			srv.maxConnections = options.maxConnections ?? 256;
			let settled = false;
			srv.on('error', (err: NodeJS.ErrnoException) => {
				lastError = err.code === 'EADDRINUSE' ? `pipe already in use: ${options.path}` : err.message;
				logger.warn('ingest: pipe server error', lastError);
				setState('error');
				if (!settled) {
					settled = true;
					server = null;
					try {
						srv.close();
					} catch {
						/* ignore */
					}
					resolve();
				}
			});
			srv.listen(options.path, () => {
				settled = true;
				server = srv;
				lastError = null;
				setState('listening');
				logger.info('ingest: listening');
				resolve();
			});
		});
	}

	function stop(): Promise<void> {
		const srv = server;
		server = null;
		for (const s of sockets) s.destroy();
		sockets.clear();
		if (!srv) {
			setState('stopped');
			return Promise.resolve();
		}
		return new Promise<void>((resolve) => {
			srv.close(() => {
				setState('stopped');
				resolve();
			});
		});
	}

	return api;
}
