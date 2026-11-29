/**
 * Builds and sends envelopes exactly like `hat-bridge.exe emit` (docs/ARCHITECTURE.md 5.2), for
 * the simulator, the dev emitter and tests.
 */
import net from 'node:net';
import type { IngestEnvelope, IngestReply, ProcessRef } from '@hat/protocol';

export interface EnvelopeInput {
	agent?: string;
	kind?: string;
	payload: unknown;
	at?: number;
	wtSession?: string;
	wtProfileId?: string;
	termProgram?: string;
	emitterPid?: number;
	ancestors?: ProcessRef[];
}

export function makeEnvelope(input: EnvelopeInput): IngestEnvelope {
	const env: IngestEnvelope['env'] = {};
	if (input.wtSession) env.wtSession = input.wtSession;
	if (input.wtProfileId) env.wtProfileId = input.wtProfileId;
	if (input.termProgram) env.termProgram = input.termProgram;
	return {
		v: 1,
		agent: input.agent ?? 'claude-code',
		kind: input.kind ?? 'hook',
		at: input.at ?? Date.now(),
		payload: input.payload,
		env,
		process: { emitterPid: input.emitterPid ?? process.pid, ancestors: input.ancestors ?? [] },
	};
}

/** The emitter splices the agent's raw JSON into the line with CR/LF replaced by spaces. */
export function envelopeLine(envelope: IngestEnvelope, rawPayload?: string): string {
	if (rawPayload === undefined) return JSON.stringify(envelope) + '\n';
	const { payload: _payload, ...rest } = envelope;
	const head = JSON.stringify({ ...rest, payload: null });
	const raw = rawPayload.replace(/[\r\n]/g, ' ').trim() || 'null';
	return head.replace(/"payload":null/, `"payload":${raw}`) + '\n';
}

/**
 * Connects, writes one line, optionally waits for the reply, disconnects. Resolves to the reply
 * or null; never rejects (like the emitter, a missing hub is not an error).
 */
export function sendLine(pipePath: string, line: string, options: { waitMs?: number; connectTimeoutMs?: number } = {}): Promise<IngestReply | null> {
	return new Promise((resolve) => {
		let done = false;
		let buf = '';
		const finish = (r: IngestReply | null): void => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(r);
		};
		const socket = net.connect(pipePath);
		const timer = setTimeout(() => finish(null), (options.connectTimeoutMs ?? 150) + (options.waitMs ?? 0));
		socket.on('error', () => finish(null));
		socket.on('connect', () => {
			socket.write(line, () => {
				if (!options.waitMs) {
					socket.end();
					finish({ ok: true });
				}
			});
		});
		socket.on('data', (d) => {
			buf += d.toString('utf8');
			const nl = buf.indexOf('\n');
			if (nl !== -1) {
				try {
					finish(JSON.parse(buf.slice(0, nl)) as IngestReply);
				} catch {
					finish(null);
				}
			}
		});
		socket.on('close', () => finish(null));
	});
}

export function sendEnvelope(pipePath: string, envelope: IngestEnvelope, options?: { waitMs?: number }): Promise<IngestReply | null> {
	return sendLine(pipePath, envelopeLine(envelope), options);
}
