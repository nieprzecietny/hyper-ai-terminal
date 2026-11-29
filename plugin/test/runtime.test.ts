import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Hub, Renderer, TerminalController } from '@hat/protocol';
import { systemClock } from '../src/clock';
import { composeRuntime, type RuntimeFactories } from '../src/runtime/compose';
import { TerminalWindowTracker } from '../src/terminal-windows';
import { FakeHub, FakeRenderer, FakeTerminal, recordingLogger } from './fakes';

function factories(patch: Partial<RuntimeFactories> = {}): RuntimeFactories {
	return {
		createTerminal: () => new FakeTerminal(),
		createHub: () => new FakeHub(),
		createAdapters: () => [],
		createRenderer: () => new FakeRenderer(),
		fileExists: () => true,
		...patch,
	};
}

describe('composition', () => {
	it('uses the real components when everything works', async () => {
		const logger = recordingLogger();
		const rt = composeRuntime(factories(), { bridgePath: 'x', logger });
		await rt.start();
		expect(rt.problems).toEqual([]);
		expect(rt.terminal.available).toBe(true);
	});

	it('degrades when the bridge exe is missing', async () => {
		const createTerminal = vi.fn();
		const rt = composeRuntime(factories({ fileExists: () => false, createTerminal }), { bridgePath: 'C:\\nope.exe', logger: recordingLogger() });
		expect(createTerminal).not.toHaveBeenCalled();
		expect(rt.terminal.available).toBe(false);
		await expect(rt.terminal.listWindows()).rejects.toMatchObject({ code: 'unavailable' });
		expect(rt.problems[0]).toContain('C:\\nope.exe');
	});

	it('degrades when factories throw, and start never rejects', async () => {
		const boom = () => {
			throw new Error('not implemented');
		};
		const rt = composeRuntime(
			factories({
				createTerminal: boom as unknown as RuntimeFactories['createTerminal'],
				createHub: boom as unknown as RuntimeFactories['createHub'],
				createAdapters: boom,
				createRenderer: boom as unknown as RuntimeFactories['createRenderer'],
			}),
			{ bridgePath: 'x', logger: recordingLogger() },
		);
		await expect(rt.start()).resolves.toBeUndefined();
		expect(rt.problems).toHaveLength(4);
		expect(rt.hub.getSnapshot().sessions).toEqual([]);
		expect(await rt.hub.perform({ kind: 'selected' }, { type: 'deny' })).toMatchObject({ ok: false, reason: 'unavailable' });
		const r = rt.renderer.renderKey({ kind: 'usage', target: null }, { now: 0, motion: 'full', intensity: 'normal' });
		expect(r.svg).toContain('<svg');
	});

	it('survives failing starts and a renderer that throws per call', async () => {
		const hub = new FakeHub();
		hub.start = () => Promise.reject(new Error('pipe busy'));
		const terminal = new FakeTerminal();
		terminal.start = () => Promise.reject(new Error('bridge crashed'));
		const bad: Renderer = {
			renderKey: () => {
				throw new Error('x');
			},
			renderSegment: () => {
				throw new Error('y');
			},
		};
		const rt = composeRuntime(
			factories({
				createHub: () => hub as Hub,
				createTerminal: () => terminal as TerminalController,
				createRenderer: () => bad,
			}),
			{ bridgePath: 'x', logger: recordingLogger() },
		);
		await rt.start();
		expect(rt.problems.join(' ')).toContain('pipe busy');
		// A real hub owns starting the terminal; the plugin does not start it twice.
		expect(rt.problems.join(' ')).not.toContain('bridge crashed');
		expect(rt.renderer.renderKey({ kind: 'usage', target: null }, { now: 0, motion: 'off', intensity: 'calm' }).svg).toContain('<svg');
	});

	it('starts the terminal itself when the hub is degraded', async () => {
		const terminal = new FakeTerminal();
		const start = vi.fn(() => Promise.reject(new Error('bridge crashed')));
		terminal.start = start;
		const rt = composeRuntime(
			factories({
				createTerminal: () => terminal,
				createHub: () => {
					throw new Error('no hub');
				},
			}),
			{ bridgePath: 'x', logger: recordingLogger() },
		);
		await expect(rt.start()).resolves.toBeUndefined();
		expect(start).toHaveBeenCalledTimes(1);
		expect(rt.problems.join(' ')).toContain('bridge crashed');
	});
});

describe('terminal window tracker', () => {
	beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
	afterEach(() => vi.useRealTimers());

	it('polls only while active', async () => {
		const t = new FakeTerminal();
		t.windows = [{ id: 'w1', title: 'A', isForeground: false, tabs: [] }];
		const tracker = new TerminalWindowTracker(t, systemClock, recordingLogger(), 1000);
		await vi.advanceTimersByTimeAsync(5000);
		expect(t.listCalls).toBe(0);
		tracker.setActive(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(t.listCalls).toBe(1);
		expect(tracker.state).toEqual({ window: t.windows[0], windowCount: 1 });
		await vi.advanceTimersByTimeAsync(3000);
		expect(t.listCalls).toBe(4);
		tracker.setActive(false);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(t.listCalls).toBe(4);
		expect(tracker.polling).toBe(false);
	});

	it('prefers the foreground window, then the one last acted on; logs a failing list once', async () => {
		const t = new FakeTerminal();
		const w1 = { id: 'w1', title: 'A', isForeground: false, tabs: [] };
		const w2 = { id: 'w2', title: 'B', isForeground: false, tabs: [] };
		t.windows = [w1, w2];
		const logger = recordingLogger();
		const tracker = new TerminalWindowTracker(t, systemClock, logger, 1000);
		const changes = vi.fn();
		tracker.onChange(changes);
		tracker.setActive(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(tracker.currentWindow()?.id).toBe('w1');
		tracker.adopt(w2);
		await vi.advanceTimersByTimeAsync(0);
		expect(tracker.currentWindow()?.id).toBe('w2');
		t.windows = [w1, { ...w2, isForeground: true }];
		await vi.advanceTimersByTimeAsync(1000);
		expect(tracker.currentWindow()?.id).toBe('w2');
		t.failList = true;
		await vi.advanceTimersByTimeAsync(5000);
		expect(tracker.state).toEqual({ window: null, windowCount: 0 });
		expect(logger.lines.filter((l) => l.includes('window list'))).toHaveLength(1);
		expect(changes).toHaveBeenCalled();
		tracker.dispose();
	});
});
