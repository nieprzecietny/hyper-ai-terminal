import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { systemClock } from '../src/clock';
import { DisplayEngine, FEEDBACK_MS, type InstanceInfo } from '../src/display/engine';
import { FrameScheduler } from '../src/display/scheduler';
import { normalizeGlobalSettings } from '../src/settings/global';
import { FakeHub, FakeRenderer, makeSession, makeSnapshot, recordingLogger } from './fakes';

beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
afterEach(() => vi.useRealTimers());

describe('frame scheduler', () => {
	it('has no timer when nothing asks for a frame', () => {
		const frame = vi.fn(() => null);
		const s = new FrameScheduler(frame, systemClock);
		expect(s.pending).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
		s.request();
		expect(s.pending).toBe(true);
		vi.advanceTimersByTime(0);
		expect(frame).toHaveBeenCalledTimes(1);
		expect(s.pending).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('coalesces requests into one frame', () => {
		const frame = vi.fn(() => null);
		const s = new FrameScheduler(frame, systemClock);
		for (let i = 0; i < 20; i++) s.request();
		vi.advanceTimersByTime(0);
		expect(frame).toHaveBeenCalledTimes(1);
	});

	it('caps frames at 10 per second even when every frame asks for the next at once', () => {
		const frame = vi.fn((now: number) => now);
		const s = new FrameScheduler(frame, systemClock);
		s.request();
		vi.advanceTimersByTime(1000);
		// first frame at t=0, then every 100 ms: 0,100,...,1000
		expect(frame.mock.calls.length).toBeLessThanOrEqual(11);
		expect(frame.mock.calls.length).toBeGreaterThanOrEqual(10);
		const times = frame.mock.calls.map((c) => c[0]);
		for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(100);
	});

	it('honours nextFrameAt further away than the cap', () => {
		const start = Date.now();
		const frame = vi.fn((now: number) => (now - start < 1000 ? now + 400 : null));
		const s = new FrameScheduler(frame, systemClock);
		s.request();
		vi.advanceTimersByTime(5000);
		expect(frame.mock.calls.map((c) => c[0] - start)).toEqual([0, 400, 800, 1200]);
		expect(s.pending).toBe(false);
	});

	it('an earlier request replaces a later timer', () => {
		const frame = vi.fn(() => null);
		const s = new FrameScheduler(frame, systemClock);
		s.request(Date.now() + 5000);
		s.request(Date.now() + 200);
		vi.advanceTimersByTime(250);
		expect(frame).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(10_000);
		expect(frame).toHaveBeenCalledTimes(1);
	});
});

function setup() {
	const hub = new FakeHub(
		makeSnapshot({
			sessions: [makeSession('a', { phase: 'working' }), makeSession('b')],
			selectedSessionId: 'claude-code:a',
		}),
	);
	const renderer = new FakeRenderer();
	const logger = recordingLogger();
	const globals = normalizeGlobalSettings({});
	const engine = new DisplayEngine({
		renderer,
		clock: systemClock,
		logger,
		getGlobals: () => globals,
		getInput: () => ({ snapshot: hub.getSnapshot(), terminal: { window: null, windowCount: 0 }, activity: () => [] }),
	});
	const sent = new Map<string, string[]>();
	const sinkFor = (id: string) => ({
		show: (svg: string) => {
			const list = sent.get(id) ?? [];
			list.push(svg);
			sent.set(id, list);
		},
	});
	const add = (info: Partial<InstanceInfo> & Pick<InstanceInfo, 'id' | 'actionId'>, sink = sinkFor(info.id)) =>
		engine.add({ deviceId: 'dev', coordinates: { column: 0, row: 0 }, settings: {}, ...info }, sink);
	return { hub, renderer, logger, engine, sent, add };
}

describe('display engine', () => {
	it('renders new instances and sends each image once', () => {
		const { engine, sent, add } = setup();
		add({ id: 'k1', actionId: 'approve' });
		add({ id: 'd1', actionId: 'session-dial' });
		vi.advanceTimersByTime(0);
		expect(sent.get('k1')).toHaveLength(1);
		expect(sent.get('d1')).toHaveLength(1);
		engine.invalidate();
		vi.advanceTimersByTime(200);
		expect(sent.get('k1')).toHaveLength(1); // identical frame not re-sent
		expect(vi.getTimerCount()).toBe(0); // nothing animates: no timer
	});

	it('animates only while the renderer asks for frames, at most 10 per second', () => {
		const { renderer, sent, add } = setup();
		renderer.timeVarying = true;
		renderer.animate = (view, ctx) => (view.kind === 'interrupt' ? ctx.now + 16 : null);
		add({ id: 'anim', actionId: 'interrupt' });
		add({ id: 'still', actionId: 'deny' });
		vi.advanceTimersByTime(1000);
		const frames = sent.get('anim')!.length;
		expect(frames).toBeGreaterThanOrEqual(10);
		expect(frames).toBeLessThanOrEqual(11);
		expect(sent.get('still')).toHaveLength(1);
		renderer.animate = () => null;
		vi.advanceTimersByTime(200);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('press feedback is drawn, then cleared after it fades', () => {
		const { engine, sent, add, renderer } = setup();
		add({ id: 'k', actionId: 'approve' });
		vi.advanceTimersByTime(0);
		engine.feedback('k', 'ok');
		vi.advanceTimersByTime(100);
		expect(renderer.keyCalls.at(-1)?.feedback?.kind).toBe('ok');
		vi.advanceTimersByTime(FEEDBACK_MS + 100);
		expect(renderer.keyCalls.at(-1)?.feedback).toBeUndefined();
		expect(sent.get('k')).toHaveLength(3);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('one failing instance does not affect the others', () => {
		const { renderer, sent, add, logger, engine } = setup();
		renderer.throwFor = (v) => v.kind === 'deny';
		add({ id: 'bad', actionId: 'deny' });
		add({ id: 'good', actionId: 'approve' });
		add({ id: 'badSink', actionId: 'usage' }, { show: () => Promise.reject(new Error('device gone')) });
		add({ id: 'good2', actionId: 'interrupt' });
		vi.advanceTimersByTime(0);
		expect(sent.get('good')).toHaveLength(1);
		expect(sent.get('good2')).toHaveLength(1);
		expect(sent.get('bad')).toBeUndefined();
		engine.invalidate();
		vi.advanceTimersByTime(200);
		const renderErrors = logger.lines.filter((l) => l.includes('deny'));
		expect(renderErrors).toHaveLength(1); // logged once, not every frame
	});

	it('a failed send is retried on the next render', async () => {
		const { add, engine } = setup();
		let fail = true;
		const shown: string[] = [];
		add({ id: 'k', actionId: 'approve' }, {
			show: (svg) => {
				if (fail) return Promise.reject(new Error('x'));
				shown.push(svg);
			},
		});
		await vi.advanceTimersByTimeAsync(0);
		fail = false;
		engine.invalidate();
		await vi.advanceTimersByTimeAsync(200);
		expect(shown).toHaveLength(1);
	});

	it('pages automatic slots and re-pages when the selection moves', () => {
		const { engine, hub, add, renderer } = setup();
		hub.publish({
			sessions: Array.from({ length: 6 }, (_, i) => makeSession(`s${i}`)),
			selectedSessionId: 'claude-code:s0',
		});
		for (let c = 0; c < 4; c++) add({ id: `slot${c}`, actionId: 'session-slot', coordinates: { column: c, row: 0 } });
		vi.advanceTimersByTime(0);
		expect(engine.slotIndexOf('slot0')).toBe(0);
		hub.publish({ selectedSessionId: 'claude-code:s5' });
		engine.invalidate();
		vi.advanceTimersByTime(200);
		expect(engine.slotIndexOf('slot0')).toBe(4);
		expect(engine.slotIndexOf('slot1')).toBe(5);
		const last = renderer.keyCalls.slice(-4);
		expect(last.map((v) => (v.kind === 'session' ? v.session?.id ?? null : 'x'))).toEqual([
			'claude-code:s4',
			'claude-code:s5',
			null,
			null,
		]);
	});

	it('reports visibility changes per action and resends after reappearing', () => {
		const { engine, add, sent } = setup();
		const seen: [string, number][] = [];
		engine.onVisibilityChange((a, n) => seen.push([a, n]));
		add({ id: 't1', actionId: 'terminal-dial' });
		add({ id: 't2', actionId: 'terminal-dial' });
		engine.remove('t1');
		engine.remove('t2');
		expect(seen).toEqual([
			['terminal-dial', 1],
			['terminal-dial', 2],
			['terminal-dial', 1],
			['terminal-dial', 0],
		]);
		add({ id: 'k', actionId: 'approve' });
		vi.advanceTimersByTime(0);
		engine.remove('k');
		add({ id: 'k', actionId: 'approve' });
		vi.advanceTimersByTime(200);
		expect(sent.get('k')).toHaveLength(2);
	});

	it('settings changes re-render only that instance', () => {
		const { engine, add, renderer } = setup();
		add({ id: 'p', actionId: 'send-prompt', settings: { text: 'a' } });
		add({ id: 'q', actionId: 'deny' });
		vi.advanceTimersByTime(0);
		const before = renderer.keyCalls.length;
		engine.updateSettings('p', { text: 'hello', label: 'Hi' });
		vi.advanceTimersByTime(200);
		expect(renderer.keyCalls.length - before).toBe(1);
		expect(renderer.keyCalls.at(-1)).toMatchObject({ kind: 'prompt', label: 'Hi' });
	});
});
