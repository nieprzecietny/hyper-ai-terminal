import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { IngestEnvelope } from '@hat/protocol';
import { MAX_ENVELOPE_BYTES, resolvePipePath } from '@hat/protocol';
import { createClaudeCodeAdapter } from '../src/adapters/claude-code';
import { envelopeLine, makeEnvelope, sendLine } from '../src/dev/envelope';
import { createHubInternal } from '../src/hub';
import { createPipeServer, type PipeServer } from '../src/pipe-server';
import { fakeTerminal } from './helpers';

let n = 0;
function privatePipe(): string {
	return resolvePipePath({ HAT_PIPE: `hat-hub-test-${process.pid}-${Date.now()}-${++n}` });
}

const servers: PipeServer[] = [];
afterEach(async () => {
	await Promise.all(servers.splice(0).map((s) => s.stop()));
});

function server(path: string, extra: Partial<Parameters<typeof createPipeServer>[0]> = {}) {
	const got: IngestEnvelope[] = [];
	const s = createPipeServer({ path, onEnvelope: (e) => void got.push(e), ...extra });
	servers.push(s);
	return { s, got };
}

/** Writes raw bytes in one connection and collects the reply lines. */
function rawClient(path: string, chunks: (string | Buffer)[], delayMs = 0): Promise<string[]> {
	return new Promise((resolve, reject) => {
		const socket = net.connect(path);
		let data = '';
		socket.on('data', (d) => (data += d.toString('utf8')));
		socket.on('error', reject);
		socket.on('close', () => resolve(data.split('\n').filter(Boolean)));
		socket.on('connect', async () => {
			for (const c of chunks) {
				socket.write(c);
				if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
			}
			socket.end();
		});
	});
}

const env = (i: number): IngestEnvelope => makeEnvelope({ payload: { session_id: `s${i}`, hook_event_name: 'UserPromptSubmit', prompt: `p${i}` } });
const settle = () => new Promise((r) => setTimeout(r, 30));

describe('pipe server framing', () => {
	it('accepts one envelope per line, replies once per line, and handles split chunks', async () => {
		const path = privatePipe();
		const { s, got } = server(path);
		await s.start();
		expect(s.state).toBe('listening');
		const line1 = envelopeLine(env(1));
		const line2 = envelopeLine(env(2));
		const both = line1 + line2;
		const replies = await rawClient(path, [both.slice(0, 7), both.slice(7, 100), both.slice(100)], 5);
		expect(got.map((e) => (e.payload as { session_id: string }).session_id)).toEqual(['s1', 's2']);
		expect(replies.map((r) => JSON.parse(r))).toEqual([{ ok: true }, { ok: true }]);
	});

	it('accepts a final line without a newline and CRLF line endings', async () => {
		const path = privatePipe();
		const { s, got } = server(path);
		await s.start();
		await rawClient(path, [JSON.stringify(env(1)) + '\r\n', JSON.stringify(env(2))]);
		await settle();
		expect(got).toHaveLength(2);
	});

	it('drops garbage without crashing and keeps serving', async () => {
		const path = privatePipe();
		const { s, got } = server(path);
		await s.start();
		const replies = await rawClient(path, [
			'not json\n',
			'{"v":2,"agent":"x","kind":"hook","payload":{}}\n',
			'[1,2,3]\n',
			'{"v":1,"agent":"","kind":"hook","payload":{}}\n',
			Buffer.from([0xff, 0xfe, 0x00, 0x0a]),
			'\n\n',
			envelopeLine(env(3)),
		]);
		expect(got).toHaveLength(1);
		expect(replies.at(-1)).toBe('{"ok":true}');
		expect(s.stats.dropped).toBe(5);
		expect(s.state).toBe('listening');
	});

	it('drops lines over the size cap (8 MiB by default) and resynchronises at the next newline', async () => {
		const path = privatePipe();
		const { s, got } = server(path);
		await s.start();
		const big = 'x'.repeat(MAX_ENVELOPE_BYTES + 10);
		const oversized = `{"v":1,"agent":"claude-code","kind":"hook","payload":"${big}"}\n`;
		await rawClient(path, [oversized.slice(0, 3_000_000), oversized.slice(3_000_000), envelopeLine(env(4))]);
		await settle();
		expect(got.map((e) => (e.payload as { session_id: string }).session_id)).toEqual(['s4']);
		expect(s.stats.dropped).toBe(1);
	});

	it('accepts a line just under the cap', async () => {
		const path = privatePipe();
		const { s, got } = server(path, { maxLineBytes: 4096 });
		await s.start();
		const e = makeEnvelope({ payload: { session_id: 'big', pad: 'y'.repeat(3500) } });
		await rawClient(path, [envelopeLine(e), JSON.stringify(makeEnvelope({ payload: { pad: 'z'.repeat(5000) } })) + '\n']);
		await settle();
		expect(got).toHaveLength(1);
		expect(s.stats.dropped).toBe(1);
	});

	it('serves many concurrent short-lived clients', async () => {
		const path = privatePipe();
		const { s, got } = server(path);
		await s.start();
		const results = await Promise.all(Array.from({ length: 80 }, (_, i) => sendLine(path, envelopeLine(env(i)), { waitMs: 2_000, connectTimeoutMs: 2_000 })));
		expect(results.every((r) => r?.ok === true)).toBe(true);
		expect(new Set(got.map((e) => (e.payload as { session_id: string }).session_id)).size).toBe(80);
	});

	it('survives clients that disconnect mid-line or before the reply', async () => {
		const path = privatePipe();
		const { s, got } = server(path);
		await s.start();
		await new Promise<void>((resolve) => {
			const c = net.connect(path, () => {
				c.write('{"v":1,"agent":"claude-code"');
				c.destroy();
				resolve();
			});
		});
		await sendLine(path, envelopeLine(env(9)));
		await settle();
		expect(got).toHaveLength(1);
		expect(s.state).toBe('listening');
	});

	it('a handler exception becomes {"ok":false}', async () => {
		const path = privatePipe();
		const s = createPipeServer({
			path,
			onEnvelope: () => {
				throw new Error('handler');
			},
		});
		servers.push(s);
		await s.start();
		expect(await sendLine(path, envelopeLine(env(1)), { waitMs: 1_000 })).toEqual({ ok: false });
	});

	it('reports an error state when the pipe name is already taken', async () => {
		const path = privatePipe();
		const first = server(path);
		await first.s.start();
		const second = server(path);
		await second.s.start();
		expect(second.s.state).toBe('error');
		expect(second.s.lastError).toContain('in use');
		expect(first.s.state).toBe('listening');
	});

	it('the emitter-style raw payload splice produces a valid envelope', () => {
		const line = envelopeLine(makeEnvelope({ payload: null, at: 5 }), '{"session_id":"a",\r\n"x":1}');
		const parsed = JSON.parse(line) as IngestEnvelope;
		expect(parsed.payload).toEqual({ session_id: 'a', x: 1 });
		expect(line.endsWith('\n')).toBe(true);
		expect(line.slice(0, -1)).not.toContain('\n');
	});
});

describe('hub over the pipe', () => {
	it('health.ingest reflects the pipe state, and envelopes become sessions', async () => {
		const path = privatePipe();
		const adapter = createClaudeCodeAdapter({ discover: false, integration: { claudeHome: '.tmp/hub/no-home' } });
		const hub = createHubInternal({ terminal: fakeTerminal(), adapters: [adapter], pipePath: path, settings: { discoverIntervalMs: 0 } });
		expect(hub.getSnapshot().health.ingest).toBe('stopped');
		await hub.start();
		expect(hub.getSnapshot().health.ingest).toBe('listening');
		const blocker = createHubInternal({ terminal: fakeTerminal(), adapters: [adapter], pipePath: path, settings: { discoverIntervalMs: 0 } });
		await blocker.start();
		expect(blocker.getSnapshot().health.ingest).toBe('error');
		await blocker.stop();

		const reply = await sendLine(path, envelopeLine(makeEnvelope({ payload: { session_id: 'abc', hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: 'C:\\x\\proj' } })), { waitMs: 1_000 });
		expect(reply).toEqual({ ok: true });
		const s = hub.getSnapshot().sessions[0]!;
		expect(s).toMatchObject({ id: 'claude-code:abc', phase: 'working', projectName: 'proj', lastPrompt: 'hi' });
		await hub.stop();
		expect(hub.getSnapshot().health.ingest).toBe('stopped');
	});
});
