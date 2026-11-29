/**
 * Live tests of `hat-bridge.exe emit` and `statusline` against a private pipe (HAT_PIPE).
 * Skipped unless HAT_LIVE=1. They start no terminal windows.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolvePipePath, pipeNameFor, type IngestEnvelope } from '@hat/protocol';
import { distExe } from './live-helpers';

const LIVE = process.env['HAT_LIVE'] === '1';

function run(args: string[], input: string, env: Record<string, string> = {}) {
	const started = process.hrtime.bigint();
	const r = spawnSync(distExe, args, { input, env: { ...process.env, ...env }, windowsHide: true, timeout: 10_000 });
	const ms = Number(process.hrtime.bigint() - started) / 1e6;
	return { status: r.status, stdout: r.stdout.toString('utf8'), stderr: r.stderr.toString('utf8'), ms };
}

function runAsync(args: string[], input: string, env: Record<string, string> = {}): Promise<{ status: number | null; stdout: string; ms: number }> {
	const started = Date.now();
	return new Promise((res) => {
		const child = spawn(distExe, args, { env: { ...process.env, ...env }, windowsHide: true });
		let stdout = '';
		child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
		child.once('exit', (status) => res({ status, stdout, ms: Date.now() - started }));
		child.stdin.end(input);
	});
}

function median(values: number[]): number {
	const s = [...values].sort((a, b) => a - b);
	return s[Math.floor(s.length / 2)]!;
}

describe.skipIf(!LIVE)('live: emit and statusline', () => {
	const pipeName = `hat-test-${process.pid}-${Date.now()}`;
	const env = { HAT_PIPE: pipeName };
	let server: Server;
	const lines: string[] = [];
	let replyWith: string | null = null;
	let silentHub = false;

	beforeAll(async () => {
		server = createServer((sock: Socket) => {
			let buf = '';
			sock.on('error', () => undefined);
			sock.on('data', (d) => {
				buf += d.toString('utf8');
				let i;
				while ((i = buf.indexOf('\n')) >= 0) {
					lines.push(buf.slice(0, i));
					buf = buf.slice(i + 1);
					if (replyWith && !silentHub) sock.write(replyWith + '\n');
				}
			});
		});
		await new Promise<void>((r) => server.listen(resolvePipePath(env), r));
	});

	afterAll(async () => {
		await new Promise<void>((r) => server.close(() => r()));
	});

	it('resolves the pipe name like the protocol does', () => {
		expect(run(['pipe-name'], '', env).stdout.trim()).toBe(resolvePipePath(env));
		const user = process.env['USERNAME'] ?? '';
		const viaUser = run(['pipe-name'], '', { HAT_PIPE: '' }).stdout.trim();
		expect(viaUser).toBe(`\\\\.\\pipe\\${pipeNameFor(user)}`);
		expect(run(['pipe-name', '--pipe', 'x.y'], '', env).stdout.trim()).toBe('\\\\.\\pipe\\x.y');
		expect(run(['pipe-name'], '', { HAT_PIPE: '\\\\.\\pipe\\full' }).stdout.trim()).toBe('\\\\.\\pipe\\full');
	});

	it('forwards the hook payload verbatim in an envelope, silently', async () => {
		const payload = '{"session_id":"s1","hook_event_name":"PreToolUse","tool_input":{"command":"echo \\"hi\\""},"x":"é😀"}';
		const r = run(['emit', '--agent', 'claude-code', '--kind', 'hook'], payload + '\r\n', { ...env, WT_SESSION: 'wt-guid', WT_PROFILE_ID: '', TERM_PROGRAM: 'test' });
		expect(r.status).toBe(0);
		expect(r.stdout).toBe('');
		expect(r.stderr).toBe('');
		await new Promise((res) => setTimeout(res, 100));
		const env1 = JSON.parse(lines.at(-1)!) as IngestEnvelope;
		expect(env1.v).toBe(1);
		expect(env1.agent).toBe('claude-code');
		expect(env1.kind).toBe('hook');
		expect(env1.payload).toEqual(JSON.parse(payload));
		expect(env1.env).toEqual({ wtSession: 'wt-guid', termProgram: 'test' });
		expect(env1.process.ancestors[0]).toEqual({ pid: process.pid, name: 'node.exe' });
		expect(env1.process.ancestors.length).toBeLessThanOrEqual(8);
		expect(Math.abs(env1.at - Date.now())).toBeLessThan(10_000);
	});

	it('replaces line breaks inside the payload and keeps non-JSON as a string', async () => {
		run(['emit', '--agent', 'a', '--kind', 'k'], '{\r\n "a": 1,\n "b": [2]\n}', env);
		run(['emit', '--agent', 'a', '--kind', 'k'], 'not json\nsecond', env);
		run(['emit', '--agent', 'a', '--kind', 'k', '--payload-arg', '{"type":"agent-turn-complete"}'], '', env);
		run(['emit', '--agent', 'a', '--kind', 'k'], '', env);
		await new Promise((res) => setTimeout(res, 100));
		const [a, b, c, d] = lines.slice(-4).map((l) => JSON.parse(l) as IngestEnvelope);
		expect(a!.payload).toEqual({ a: 1, b: [2] });
		expect(b!.payload).toBe('not json second');
		expect(c!.payload).toEqual({ type: 'agent-turn-complete' });
		expect(d!.payload).toBeNull();
		expect(lines.slice(-4).every((l) => !l.includes('\r'))).toBe(true);
	});

	it('prints the reply stdout only with --wait', async () => {
		replyWith = JSON.stringify({ ok: true, stdout: 'from the hub ✓' });
		try {
			expect((await runAsync(['emit', '--agent', 'a', '--kind', 'k', '--wait', '2000'], '{}', env)).stdout).toBe('from the hub ✓');
			expect(run(['emit', '--agent', 'a', '--kind', 'k'], '{}', env).stdout).toBe('');
			silentHub = true;
			const r = await runAsync(['emit', '--agent', 'a', '--kind', 'k', '--wait', '300'], '{}', env);
			expect(r.status).toBe(0);
			expect(r.stdout).toBe('');
			expect(r.ms).toBeLessThan(2500);
		} finally {
			replyWith = null;
			silentHub = false;
		}
	});

	it('is fast and silent with the hub absent and present', async () => {
		const payload = JSON.stringify({ session_id: 's', hook_event_name: 'PostToolUse', tool_input: { file_path: 'x'.repeat(2000) } });
		const absent = { HAT_PIPE: `hat-absent-${Date.now()}` };
		const presentEnv = { HAT_PIPE: `hat-present-${Date.now()}` };
		const hub = spawn(process.execPath, [join(import.meta.dirname, 'fake-hub.mjs'), resolvePipePath(presentEnv)], { stdio: ['pipe', 'pipe', 'inherit'] });
		let received = 0;
		let hubOut = '';
		hub.stdout.on('data', (d) => {
			hubOut += d.toString();
			received = (hubOut.match(/^line /gm) ?? []).length;
		});
		try {
			await new Promise<void>((res) => hub.stdout.once('data', () => res()));
			for (let i = 0; i < 3; i++) run(['emit', '--agent', 'a', '--kind', 'hook'], payload, absent);
			const tBase: number[] = [];
			const tAbsent: number[] = [];
			const tPresent: number[] = [];
			for (let i = 0; i < 15; i++) {
				const s = process.hrtime.bigint();
				spawnSync('cmd.exe', ['/d', '/c', 'exit 0'], { windowsHide: true });
				tBase.push(Number(process.hrtime.bigint() - s) / 1e6);
				const r1 = run(['emit', '--agent', 'a', '--kind', 'hook'], payload, absent);
				expect([r1.status, r1.stdout, r1.stderr]).toEqual([0, '', '']);
				tAbsent.push(r1.ms);
				const r2 = run(['emit', '--agent', 'a', '--kind', 'hook'], payload, presentEnv);
				expect([r2.status, r2.stdout, r2.stderr]).toEqual([0, '', '']);
				tPresent.push(r2.ms);
			}
			const f = (v: number[]) => `median ${median(v).toFixed(1)} max ${Math.max(...v).toFixed(1)}`;
			console.log(`emit wall time via spawnSync (ms): baseline cmd.exe ${f(tBase)}; hub absent ${f(tAbsent)}; hub present ${f(tPresent)}`);
			const start = Date.now();
			while (received < 15 && Date.now() - start < 2000) await new Promise((r) => setTimeout(r, 20));
			expect(received).toBe(15);
			expect(median(tAbsent)).toBeLessThan(250);
			expect(median(tPresent)).toBeLessThan(250);
		} finally {
			hub.stdin.end();
			hub.kill();
		}
	});

	it('never hangs: a large payload, and a stdin that never closes', async () => {
		const r = run(['emit', '--agent', 'a', '--kind', 'k'], 'x'.repeat(4 * 1024 * 1024), env);
		expect(r.status).toBe(0);
		expect(r.ms).toBeLessThan(5000);
		// stdin that never closes.
		const started = Date.now();
		const child = spawn(distExe, ['emit', '--agent', 'a', '--kind', 'k'], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
		const code = await new Promise<number | null>((res) => child.once('exit', res));
		expect(code).toBe(0);
		expect(Date.now() - started).toBeLessThan(4000);
	});

	it('statusline forwards stdin and relays the original command', async () => {
		const input = JSON.stringify({ session_id: 's', model: { display_name: 'M' } });
		const echo = run(['statusline', '--agent', 'claude-code', '--', process.execPath, '-e', 'process.stdin.pipe(process.stdout)'], input, env);
		expect(echo.status).toBe(0);
		expect(echo.stdout).toBe(input);
		const code = run(['statusline', '--agent', 'claude-code', '--', process.execPath, '-e', 'process.stdout.write("x");process.exit(3)'], input, env);
		expect(code.status).toBe(3);
		expect(code.stdout).toBe('x');
		const none = run(['statusline', '--agent', 'claude-code'], input, env);
		expect([none.status, none.stdout]).toEqual([0, '']);
		await new Promise((res) => setTimeout(res, 100));
		const sl = lines.map((l) => JSON.parse(l) as IngestEnvelope).filter((e) => e.kind === 'statusline');
		expect(sl.length).toBeGreaterThanOrEqual(3);
		expect(sl.at(-1)!.payload).toEqual(JSON.parse(input));
	});
});
