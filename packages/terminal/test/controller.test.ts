import { mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TerminalError, type TerminalController } from '@hat/protocol';
import { BridgeProcess, canonicalChords, createWindowsTerminalController, encodeInput } from '../src/index';

const here = resolve(import.meta.dirname);
const fake = join(here, 'fake-bridge.mjs');
const scratch = resolve(here, '../../../.tmp/bridge/unit');
mkdirSync(scratch, { recursive: true });

let counter = 0;
function logPath(): string {
	const p = join(scratch, `fake-${process.pid}-${Date.now()}-${counter++}.jsonl`);
	if (existsSync(p)) rmSync(p);
	return p;
}

function readLog(p: string): Array<Record<string, unknown>> {
	if (!existsSync(p)) return [];
	return readFileSync(p, 'utf8')
		.split('\n')
		.filter((l) => l.trim() !== '')
		.map((l) => JSON.parse(l) as Record<string, unknown>);
}

const requests = (p: string) => readLog(p).filter((e) => typeof e['op'] === 'string');

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
	const start = Date.now();
	while (!cond()) {
		if (Date.now() - start > ms) throw new Error('condition not met in time');
		await new Promise((r) => setTimeout(r, 10));
	}
}

const controllers: TerminalController[] = [];
function make(log: string, extraFlags: string[] = [], tuning: Record<string, unknown> = {}): TerminalController {
	const c = createWindowsTerminalController({
		bridgePath: 'unused.exe',
		command: process.execPath,
		args: [fake, log, ...extraFlags],
		initialBackoffMs: 20,
		maxBackoffMs: 100,
		startupTimeoutMs: 3000,
		timeoutGraceMs: 200,
		stopTimeoutMs: 500,
		...tuning,
	});
	controllers.push(c);
	return c;
}

async function expectCode(p: Promise<unknown>, code: string): Promise<TerminalError> {
	try {
		await p;
	} catch (err) {
		expect(err).toBeInstanceOf(TerminalError);
		expect((err as TerminalError).code).toBe(code);
		return err as TerminalError;
	}
	throw new Error(`expected rejection with ${code}`);
}

afterEach(async () => {
	await Promise.all(controllers.splice(0).map((c) => c.stop()));
});

describe('input encoding', () => {
	it('canonicalizes chords with the protocol parser', () => {
		expect(canonicalChords(['Escape', 'Shift+Tab', 'control+O', 'PgDn', '+', 'a', 'A', 'ctrl+plus'], false)).toEqual([
			'esc',
			'shift+tab',
			'ctrl+O',
			'pagedown',
			'plus',
			'a',
			'A',
			'ctrl+plus',
		]);
	});

	it('rejects invalid chords and win for console input', () => {
		expect(() => canonicalChords(['ctrl+nope'], false)).toThrow(TerminalError);
		expect(() => canonicalChords(['hyper+a'], false)).toThrow(/unknown modifier/);
		try {
			canonicalChords(['win+h'], false);
			throw new Error('no throw');
		} catch (err) {
			expect((err as TerminalError).code).toBe('not-supported');
		}
		expect(canonicalChords(['win+h'], true)).toEqual(['win+h']);
	});

	it('accepts modifier-only chords for global input and rejects them for console input', () => {
		expect(canonicalChords(['ctrl+win', 'alt', 'Win+Control', 'shift+alt'], true)).toEqual(['ctrl+win', 'alt', 'ctrl+win', 'alt+shift']);
		for (const chord of ['ctrl', 'alt+shift', 'ctrl+win']) {
			try {
				canonicalChords([chord], false);
				throw new Error('no throw');
			} catch (err) {
				expect(err).toBeInstanceOf(TerminalError);
				expect((err as TerminalError).code).toBe('not-supported');
				expect((err as TerminalError).message).toMatch(/modifier-only/);
			}
		}
	});

	it('validates text, paste and delays', () => {
		expect(() => encodeInput([{ kind: 'text', text: 'a\nb' }])).toThrow(/line breaks/);
		expect(() => encodeInput([{ kind: 'delay', ms: -1 }])).toThrow(TerminalError);
		const e = encodeInput([
			{ kind: 'paste', text: 'a\nb' },
			{ kind: 'delay', ms: 50_000 },
			{ kind: 'keys', keys: ['enter'] },
		]);
		expect(e.items).toEqual([
			{ kind: 'paste', text: 'a\nb' },
			{ kind: 'delay', ms: 10_000 },
			{ kind: 'keys', keys: ['enter'] },
		]);
		expect(e.delayMs).toBe(10_000);
	});
});

describe('controller against a fake bridge', () => {
	it('starts, reports available, and stops by closing stdin', async () => {
		const log = logPath();
		const c = make(log);
		expect(c.available).toBe(false);
		await c.start();
		expect(c.available).toBe(true);
		await c.stop();
		expect(c.available).toBe(false);
		expect(readLog(log).some((e) => e['event'] === 'stdin-closed')).toBe(true);
	});

	it('sends canonical input and serializes concurrent sendInput calls', async () => {
		const log = logPath();
		const c = make(log);
		await c.start();
		const target = { pid: 1234 };
		await Promise.all([
			c.sendInput({ pid: 995 }, [{ kind: 'text', text: 'slow' }]),
			c.sendInput(target, [{ kind: 'keys', keys: ['Escape', 'shift+Tab'] }, { kind: 'text', text: 'hi 😀' }]),
			c.sendInput(target, [{ kind: 'paste', text: 'x\ny' }]),
		]);
		const sent = requests(log).filter((r) => r['op'] === 'sendInput');
		expect(sent.map((r) => r['pid'])).toEqual([995, 1234, 1234]);
		expect(sent[1]!['input']).toEqual([
			{ kind: 'keys', keys: ['esc', 'shift+tab'] },
			{ kind: 'text', text: 'hi 😀' },
		]);
		expect(sent[2]!['input']).toEqual([{ kind: 'paste', text: 'x\ny' }]);
		expect(typeof sent[1]!['timeoutMs']).toBe('number');
	});

	it('rejects invalid input before it reaches the bridge', async () => {
		const log = logPath();
		const c = make(log);
		await c.start();
		await expectCode(c.sendInput({ pid: 1 }, [{ kind: 'keys', keys: ['ctrl+'] }]), 'failed');
		await expectCode(c.sendInput({ pid: 1 }, [{ kind: 'keys', keys: ['win+h'] }]), 'not-supported');
		await expectCode(c.sendInput({ pid: 1 }, [{ kind: 'keys', keys: ['ctrl'] }]), 'not-supported');
		await expectCode(c.sendInput({ pid: -5 }, [{ kind: 'keys', keys: ['enter'] }]), 'failed');
		await c.sendInput({ pid: 1 }, []);
		expect(requests(log).filter((r) => r['op'] === 'sendInput')).toHaveLength(0);
	});

	it('maps bridge error codes to TerminalError codes', async () => {
		const c = make(logPath());
		await c.start();
		const e = await expectCode(c.focus({ pid: 997 }), 'access-denied');
		expect(e.message).toBe('elevated');
		await expectCode(c.focus({ pid: 996 }), 'failed');
	});

	it('maps focus, window and tab results to the contract shapes', async () => {
		const log = logPath();
		const c = make(log);
		await c.start();
		expect(await c.focus({ pid: 10 })).toEqual({ windowFocused: true, tabSelected: true, windowId: '0x10', tabIndex: 1 });
		const windows = await c.listWindows();
		expect(windows).toEqual([
			{ id: '0x10', title: 'one', isForeground: true, tabs: [
				{ index: 0, title: 'a', isSelected: false },
				{ index: 1, title: 'b', isSelected: true },
			] },
		]);
		expect(await c.cycleTab(0)).toBeNull();
		expect((await c.cycleTab(1))?.id).toBe('0x10');
		expect((await c.cycleWindow(-1))?.id).toBe('0x10');
		await c.selectTab('0x10', 1);
		await c.focusWindow('0x10');
		await c.open({ command: 'claude', cwd: 'C:\\x', placement: 'window', title: 't' });
		await c.scroll(null, 'up', 'page');
		await c.scroll({ pid: 7 }, 'down', 'end');
		const ops = requests(log).map((r) => r['op']);
		expect(ops).toEqual(['focus', 'listWindows', 'cycleTab', 'cycleTab', 'cycleWindow', 'selectTab', 'focusWindow', 'open', 'scroll', 'scroll']);
		const scrolls = requests(log).filter((r) => r['op'] === 'scroll');
		expect(scrolls[0]).not.toHaveProperty('pid');
		expect(scrolls[1]!['pid']).toBe(7);
		await expectCode(c.selectTab('0x10', -1), 'failed');
		await expectCode(c.open({ command: 'x', placement: 'pane' as never }), 'failed');
	});

	it('times out a request the bridge never answers', async () => {
		const log = logPath();
		const bridge = new BridgeProcess({ command: process.execPath, args: [fake, log], timeoutGraceMs: 0 });
		await bridge.start();
		const started = Date.now();
		await expectCode(bridge.request('sendInput', { pid: 998 }, 100), 'timeout');
		expect(Date.now() - started).toBeLessThan(1000);
		// The bridge is still usable afterwards.
		expect(await bridge.request('isAlive', { pid: 4242 }, 1000)).toMatchObject({ alive: true });
		await bridge.stop();
	});

	it('fails pending requests when the bridge dies and restarts it with backoff', async () => {
		const log = logPath();
		const c = make(log);
		await c.start();
		const pending = c.focus({ pid: 1 });
		await expectCode(c.sendInput({ pid: 999 }, [{ kind: 'keys', keys: ['enter'] }]), 'unavailable');
		await pending; // answered before the crash
		await waitFor(() => !c.available || readLog(log).filter((e) => e['event'] === 'start').length >= 2);
		await waitFor(() => c.available);
		expect(readLog(log).filter((e) => e['event'] === 'start').length).toBe(2);
		expect(await c.isAlive(4242)).toBe(true);
	});

	it('rejects with unavailable while the bridge is down', async () => {
		const c = make(logPath(), [], { initialBackoffMs: 400 });
		await c.start();
		await expectCode(c.sendInput({ pid: 999 }, [{ kind: 'keys', keys: ['enter'] }]), 'unavailable');
		expect(c.available).toBe(false);
		await expectCode(c.listWindows(), 'unavailable');
		await waitFor(() => c.available, 3000);
	});

	it('releases held global keys after a bridge crash', async () => {
		const log = logPath();
		const c = make(log);
		await c.start();
		await c.sendGlobalKeys(['Win+H'], 'down');
		await c.sendGlobalKeys(['shift'], 'down');
		await c.sendGlobalKeys(['shift'], 'up');
		await c.sendGlobalKeys(['Control+Windows'], 'down');
		await expectCode(c.sendInput({ pid: 999 }, [{ kind: 'keys', keys: ['enter'] }]), 'unavailable');
		await waitFor(() => requests(log).filter((r) => r['op'] === 'globalKeys').length >= 5);
		const last = requests(log).filter((r) => r['op'] === 'globalKeys').at(-1)!;
		expect(last['phase']).toBe('up');
		expect(last['keys']).toEqual(['win+H', 'ctrl+win']);
	});

	it('rejects start when the executable is missing, without retrying', async () => {
		const c = createWindowsTerminalController({ bridgePath: join(scratch, 'does-not-exist.exe') });
		controllers.push(c);
		await expectCode(c.start(), 'unavailable');
		expect(c.available).toBe(false);
		await expectCode(c.focus({ pid: 1 }), 'unavailable');
	});

	it('rejects start when the bridge never becomes ready', async () => {
		const c = make(logPath(), ['--no-ready'], { startupTimeoutMs: 300 });
		await expectCode(c.start(), 'unavailable');
	});

	it('ignores garbage lines and logs stderr', async () => {
		const lines: string[] = [];
		const logger = { debug: (m: string) => lines.push(m), info() {}, warn: (m: string) => lines.push(m), error() {} };
		const c = createWindowsTerminalController({
			bridgePath: 'unused.exe',
			command: process.execPath,
			args: [fake, logPath(), '--garbage'],
			logger,
		});
		controllers.push(c);
		await c.start();
		expect(await c.isAlive(4242)).toBe(true);
		await waitFor(() => lines.some((l) => l.includes('fake bridge diagnostics line')));
		expect(lines.some((l) => l.includes('unparseable'))).toBe(true);
	});

	it('kills a bridge that does not exit after stdin closes', async () => {
		const log = logPath();
		const c = make(log, ['--ignore-stdin-close'], { stopTimeoutMs: 200 });
		await c.start();
		const started = Date.now();
		await c.stop();
		expect(Date.now() - started).toBeLessThan(2000);
		expect(readLog(log).some((e) => e['event'] === 'stdin-closed')).toBe(true);
	});

	it('reports process facts for stale-pid detection, and isAlive from them', async () => {
		const c = createWindowsTerminalController({
			bridgePath: 'unused.exe',
			command: process.execPath,
			args: [fake, logPath()],
		});
		controllers.push(c);
		await c.start();
		expect(await c.processInfo(4242)).toEqual({ alive: true, name: 'claude.exe', startedAtFileTime: '134088000000000000' });
		expect(await c.processInfo(77)).toEqual({ alive: false, name: null, startedAtFileTime: null });
		expect(await c.processInfo(4243)).toEqual({ alive: true, name: null, startedAtFileTime: null });
		expect(await c.isAlive(4242)).toBe(true);
		expect(await c.isAlive(77)).toBe(false);
		await expectCode(c.processInfo(0), 'failed');
	});

	it('finds processes by image name, with unreadable ones reported as unknown', async () => {
		const c = createWindowsTerminalController({ bridgePath: 'unused.exe', command: process.execPath, args: [fake, logPath()] });
		controllers.push(c);
		await c.start();
		expect(await c.findProcesses('codex.exe')).toEqual([
			{ pid: 500, parentPid: 400, startedAtFileTime: '134088000000000000', cwd: 'C:\\work\\shop', commandLine: 'codex.exe', hasConsole: true },
			{ pid: 501, parentPid: 1, startedAtFileTime: null, cwd: null, commandLine: null, hasConsole: null },
		]);
		// An older bridge answers anything: no processes rather than a crash.
		expect(await c.findProcesses('old-bridge.exe')).toEqual([]);
		// Only an image file name is accepted: never a path or a pattern.
		await expectCode(c.findProcesses('C:\\x\\codex.exe'), 'failed');
		await expectCode(c.findProcesses(''), 'failed');
	});

	it('falls back to process.kill for isAlive when the bridge is not running', async () => {
		const c = createWindowsTerminalController({ bridgePath: join(scratch, 'missing.exe') });
		controllers.push(c);
		expect(await c.isAlive(process.pid)).toBe(true);
		expect(await c.isAlive(2 ** 30)).toBe(false);
		expect(await c.processInfo(process.pid)).toEqual({ alive: true, name: null, startedAtFileTime: null });
	});
});
