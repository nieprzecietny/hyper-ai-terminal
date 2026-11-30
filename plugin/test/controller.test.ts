import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionId } from '@hat/protocol';
import { ActionController, type InstanceRef } from '../src/actions/controller';
import { systemClock } from '../src/clock';
import { DisplayEngine } from '../src/display/engine';
import { LONG_PRESS_MS, TALK_HOLD_MS } from '../src/input/press';
import { normalizeGlobalSettings, type GlobalSettings } from '../src/settings/global';
import { TerminalWindowTracker } from '../src/terminal-windows';
import { FakeHub, FakeRenderer, FakeTerminal, makeSession, makeSnapshot, recordingLogger } from './fakes';

beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
afterEach(() => vi.useRealTimers());

function setup(globalsRaw: Record<string, unknown> = {}) {
	const a = makeSession('a', { phase: 'working' });
	const b = makeSession('b', {
		phase: 'awaiting_permission',
		attention: { reason: 'permission', since: 1, blocking: true, acknowledged: false },
	});
	const hub = new FakeHub(makeSnapshot({ sessions: [a, b], selectedSessionId: a.id, attentionQueue: [b.id] }));
	const terminal = new FakeTerminal();
	terminal.windows = [{ id: 'w1', title: 'WT', isForeground: true, tabs: [] }];
	const logger = recordingLogger();
	const globals: GlobalSettings = normalizeGlobalSettings(globalsRaw);
	const engine = new DisplayEngine({
		renderer: new FakeRenderer(),
		clock: systemClock,
		logger,
		getGlobals: () => globals,
		getInput: () => ({ snapshot: hub.getSnapshot(), terminal: windows.state, activity: () => [] }),
	});
	const windows = new TerminalWindowTracker(terminal, systemClock, logger);
	const controller = new ActionController({ hub, terminal, engine, windows, clock: systemClock, logger, globals: () => globals });
	const alerts: string[] = [];
	const ref = (id: string, actionId: ActionId, settings: Record<string, unknown> = {}): InstanceRef => ({
		id,
		actionId,
		settings,
		showAlert: () => void alerts.push(id),
	});
	return { a, b, hub, terminal, engine, controller, alerts, ref, logger };
}

describe('action behaviour', () => {
	it('slot: short press selects and focuses, long press focuses without selecting', async () => {
		const { hub, engine, controller, ref, b } = setup();
		engine.add({ id: 's1', actionId: 'session-slot', deviceId: 'd', coordinates: { column: 1, row: 0 }, settings: {} }, { show() {} });
		engine.add({ id: 's0', actionId: 'session-slot', deviceId: 'd', coordinates: { column: 0, row: 0 }, settings: {} }, { show() {} });
		controller.keyDown(ref('s1', 'session-slot'));
		controller.keyUp(ref('s1', 'session-slot'));
		await vi.advanceTimersByTimeAsync(0);
		expect(hub.selected).toEqual([b.id]);
		expect(hub.performed.at(-1)).toEqual({ target: { kind: 'session', id: b.id }, command: { type: 'focus' } });

		hub.performed.length = 0;
		controller.keyDown(ref('s0', 'session-slot'));
		await vi.advanceTimersByTimeAsync(LONG_PRESS_MS);
		controller.keyUp(ref('s0', 'session-slot'));
		await vi.advanceTimersByTimeAsync(0);
		expect(hub.selected).toEqual([b.id]); // unchanged
		expect(hub.performed).toHaveLength(1);
		expect(hub.performed[0]!.command).toEqual({ type: 'focus' });
	});

	it('slot: selecting does not focus when the global setting is off; empty slot alerts', async () => {
		const { hub, engine, controller, ref, alerts } = setup({ focusOnSelect: false });
		engine.add({ id: 's', actionId: 'session-slot', deviceId: 'd', coordinates: { column: 0, row: 0 }, settings: { slot: '1' } }, { show() {} });
		controller.keyDown(ref('s', 'session-slot', { slot: '1' }));
		controller.keyUp(ref('s', 'session-slot', { slot: '1' }));
		await vi.advanceTimersByTimeAsync(0);
		expect(hub.performed).toEqual([]);
		engine.add({ id: 'e', actionId: 'session-slot', deviceId: 'd', coordinates: { column: 1, row: 0 }, settings: { slot: '9' } }, { show() {} });
		controller.keyDown(ref('e', 'session-slot', { slot: '9' }));
		controller.keyUp(ref('e', 'session-slot', { slot: '9' }));
		await vi.advanceTimersByTimeAsync(0);
		expect(alerts).toEqual(['e']);
	});

	it('approve sends the scope to the target; a refused command alerts', async () => {
		const { hub, controller, ref, alerts } = setup();
		controller.keyDown(ref('k', 'approve', { scope: 'session', target: 'attention' }));
		await vi.advanceTimersByTimeAsync(0);
		expect(hub.performed[0]).toEqual({ target: { kind: 'attention' }, command: { type: 'approve', scope: 'session' } });
		expect(alerts).toEqual([]);
		hub.result = () => ({ ok: false, reason: 'wrong-phase' });
		controller.keyDown(ref('k', 'deny'));
		await vi.advanceTimersByTimeAsync(0);
		expect(alerts).toEqual(['k']);
	});

	it('routes Transcript through the target adapter and keeps existing custom chords literal', async () => {
		const { hub, controller, ref } = setup();
		controller.keyDown(ref('t', 'send-keys', { operation: 'transcript', target: 'attention', keys: 'bad+key' }));
		controller.keyDown(ref('k', 'send-keys', { label: 'Transcript', keys: 'ctrl+o' }));
		await vi.advanceTimersByTimeAsync(0);
		expect(hub.performed).toEqual([
			{ target: { kind: 'attention' }, command: { type: 'toggleTranscript' } },
			{ target: { kind: 'selected' }, command: { type: 'sendKeys', keys: ['ctrl+o'] } },
		]);
	});

	it('send keys with an invalid chord alerts and sends nothing', async () => {
		const { hub, controller, ref, alerts } = setup();
		controller.keyDown(ref('k', 'send-keys', { keys: 'esc warp+9' }));
		await vi.advanceTimersByTimeAsync(0);
		expect(hub.performed).toEqual([]);
		expect(alerts).toEqual(['k']);
	});

	it('push to talk (hold) starts on press and stops the same session on release', async () => {
		const { hub, controller, ref, a, b } = setup();
		controller.keyDown(ref('m', 'push-to-talk'));
		hub.select(b.id); // selection changes while talking
		controller.keyUp(ref('m', 'push-to-talk'));
		await vi.advanceTimersByTimeAsync(0);
		expect(hub.performed.map((p) => p.command)).toEqual([
			{ type: 'voice', action: 'start' },
			{ type: 'voice', action: 'stop' },
		]);
		expect(hub.performed[1]!.target).toEqual({ kind: 'session', id: a.id });
	});

	it('push to talk: a failed start sends no stop', async () => {
		const { hub, controller, ref, alerts } = setup();
		hub.result = () => ({ ok: false, reason: 'unavailable' });
		controller.keyDown(ref('m', 'push-to-talk'));
		controller.keyUp(ref('m', 'push-to-talk'));
		await vi.advanceTimersByTimeAsync(0);
		expect(hub.performed).toHaveLength(1);
		expect(alerts).toEqual(['m']);
	});

	it('push to talk (hold-enter): a tap sends Enter and starts no dictation', async () => {
		const { hub, controller, ref } = setup();
		const r = ref('m', 'push-to-talk', { mode: 'hold-enter' });
		controller.keyDown(r);
		await vi.advanceTimersByTimeAsync(TALK_HOLD_MS - 1);
		expect(hub.performed).toEqual([]); // nothing is typed while it could still be a tap
		controller.keyUp(r);
		await vi.advanceTimersByTimeAsync(TALK_HOLD_MS * 2);
		expect(hub.performed).toEqual([{ target: { kind: 'selected' }, command: { type: 'sendText', text: '', submit: true } }]);
	});

	it('push to talk (hold-enter): a hold dictates and its release sends no Enter', async () => {
		const { hub, controller, ref, a, b } = setup();
		const r = ref('m', 'push-to-talk', { mode: 'hold-enter' });
		controller.keyDown(r);
		await vi.advanceTimersByTimeAsync(TALK_HOLD_MS);
		expect(hub.performed.map((p) => p.command)).toEqual([{ type: 'voice', action: 'start' }]);
		hub.select(b.id); // selection changes while talking
		controller.keyUp(r);
		await vi.advanceTimersByTimeAsync(0);
		expect(hub.performed.map((p) => p.command)).toEqual([
			{ type: 'voice', action: 'start' },
			{ type: 'voice', action: 'stop' },
		]);
		expect(hub.performed[1]!.target).toEqual({ kind: 'session', id: a.id });
	});

	it('push to talk (hold-enter): a refused Enter alerts, and the key mode changing mid-press leaves no timer behind', async () => {
		const { hub, controller, ref, alerts } = setup();
		hub.result = () => ({ ok: false, reason: 'wrong-phase' });
		controller.keyDown(ref('m', 'push-to-talk', { mode: 'hold-enter' }));
		controller.keyUp(ref('m', 'push-to-talk', { mode: 'hold' })); // settings saved while the key was down
		await vi.advanceTimersByTimeAsync(TALK_HOLD_MS * 2);
		expect(hub.performed.map((p) => p.command)).toEqual([{ type: 'sendText', text: '', submit: true }]);
		expect(alerts).toEqual(['m']);
	});

	it('push to talk (hold-enter): the log tells a tap from a dictation, with timings and no session text', async () => {
		const { controller, ref, logger } = setup();
		const r = ref('m', 'push-to-talk', { mode: 'hold-enter' });
		controller.keyDown(r);
		await vi.advanceTimersByTimeAsync(TALK_HOLD_MS + 700);
		controller.keyUp(r);
		await vi.advanceTimersByTimeAsync(400);
		controller.keyDown(r);
		await vi.advanceTimersByTimeAsync(120);
		controller.keyUp(r);
		await vi.advanceTimersByTimeAsync(0);
		expect(logger.lines.filter((l) => l.startsWith('push-to-talk:'))).toEqual([
			expect.stringMatching(new RegExp(`^push-to-talk: held ${TALK_HOLD_MS} ms, starting dictation in session \\S+ \\(working\\)$`)),
			'push-to-talk: ok',
			`push-to-talk: released after ${TALK_HOLD_MS + 700} ms, stopping dictation`,
			expect.stringMatching(/^push-to-talk: tap \(120 ms\), sending Enter to session \S+ \(working\), 520 ms after the last dictation ended$/),
			'push-to-talk: ok',
		]);
	});

	it('push to talk (hold-enter): a key that disappears before the hold threshold starts nothing', async () => {
		const { hub, controller, ref } = setup();
		controller.keyDown(ref('m', 'push-to-talk', { mode: 'hold-enter' }));
		controller.forget('m');
		await vi.advanceTimersByTimeAsync(TALK_HOLD_MS * 2);
		expect(hub.performed).toEqual([]);
	});

	it('shows and controls another session’s follow-up from the third segment without switching the selected session', async () => {
		const { hub, a, b, controller, ref } = setup();
		const question = { kind: 'question' as const, id: 'item', since: 1, summary: 'Choose a colour', options: ['Blue'] };
		const waiting = { ...b, phase: 'awaiting_answer' as const, pending: question, followUpQuestions: [question],
			attention: { reason: 'question' as const, blocking: false, acknowledged: false, since: 1 } };
		hub.publish({ sessions: [a, waiting] });
		const dial = ref('third', 'answer-dial');
		controller.touchTap(dial, false);
		controller.dialDown(dial);
		controller.dialRotate(dial, 1, true);
		controller.dialUp(dial);
		controller.dialRotate(dial, -1, false);
		controller.dialDown(dial);
		controller.dialUp(dial);
		await vi.advanceTimersByTimeAsync(0);
		expect(hub.performed.map((x) => x.command)).toEqual([
			{ type: 'openFollowUp' }, { type: 'navigate', direction: 'right', count: 1 },
			{ type: 'navigate', direction: 'up', count: 1 }, { type: 'confirm' },
		]);
		expect(hub.performed.every((x) => x.target.kind === 'session' && x.target.id === b.id)).toBe(true);
		expect(hub.snapshot.selectedSessionId).toBe(a.id);
	});

	it('shows a permission from another session and never confirms a replacement that appeared during the press', async () => {
		const { hub, a, b, controller, ref, alerts } = setup();
		const request = { ...b, pending: { kind: 'permission' as const, since: 1 } };
		hub.publish({ sessions: [a, request] });
		const dial = ref('third', 'answer-dial');
		controller.dialDown(dial);
		controller.dialUp(dial);
		expect(hub.performed).toEqual([{ target: { kind: 'session', id: b.id }, command: { type: 'confirm' } }]);
		controller.dialDown(dial);
		hub.publish({ sessions: [a, { ...request, pending: { ...request.pending, since: 2 } }] });
		controller.dialUp(dial);
		expect(alerts).toEqual(['third']);
		expect(hub.performed).toHaveLength(1);
	});

	it('answer dial: rotation navigates, pressed rotation goes left/right and suppresses Enter', async () => {
		const { hub, controller, ref } = setup();
		const r = ref('d', 'answer-dial');
		controller.dialRotate(r, 1, false);
		controller.dialRotate(r, 1, false);
		controller.dialRotate(r, 1, false);
		await vi.advanceTimersByTimeAsync(200);
		expect(hub.performed.map((p) => p.command)).toEqual([
			{ type: 'navigate', direction: 'down', count: 1 },
			{ type: 'navigate', direction: 'down', count: 2 },
		]);
		hub.performed.length = 0;
		controller.dialDown(r);
		controller.dialRotate(r, -1, true);
		controller.dialUp(r);
		await vi.advanceTimersByTimeAsync(200);
		expect(hub.performed.map((p) => p.command)).toEqual([{ type: 'navigate', direction: 'left', count: 1 }]);
		hub.performed.length = 0;
		controller.dialDown(r);
		controller.dialUp(r);
		await vi.advanceTimersByTimeAsync(0);
		expect(hub.performed.map((p) => p.command)).toEqual([{ type: 'confirm' }]);
		controller.touchTap(r, true);
		await vi.advanceTimersByTimeAsync(0);
		expect(hub.performed.at(-1)!.command).toEqual({ type: 'cancel' });
	});

	it('terminal dial: a fast spin becomes few tab switches; push cycles windows', async () => {
		const { terminal, controller, ref } = setup();
		const r = ref('t', 'terminal-dial');
		for (let i = 0; i < 30; i++) controller.dialRotate(r, 1, false);
		await vi.advanceTimersByTimeAsync(1000);
		expect(terminal.calls).toEqual(['cycleTab 1', 'cycleTab 5']);
		controller.dialDown(r);
		controller.dialUp(r);
		controller.touchTap(r, false);
		await vi.advanceTimersByTimeAsync(0);
		expect(terminal.calls.slice(2)).toEqual(['cycleWindow 1', 'focusWindow w1']);
	});

	it('activity dial: small turns scroll lines, big ones a page; push toggles the transcript', async () => {
		const { hub, controller, ref } = setup();
		const r = ref('x', 'activity-dial');
		controller.dialRotate(r, -1, false);
		await vi.advanceTimersByTimeAsync(200);
		expect(hub.performed.map((p) => p.command)).toEqual([{ type: 'scroll', direction: 'up', amount: 'line' }]);
		hub.performed.length = 0;
		controller.dialRotate(r, 1, false);
		for (let i = 0; i < 6; i++) controller.dialRotate(r, 1, false);
		await vi.advanceTimersByTimeAsync(500);
		expect(hub.performed.map((p) => p.command).at(-1)).toEqual({ type: 'scroll', direction: 'down', amount: 'page' });
		hub.performed.length = 0;
		controller.dialDown(r);
		controller.dialUp(r);
		await vi.advanceTimersByTimeAsync(0);
		expect(hub.performed.map((p) => p.command)).toEqual([{ type: 'toggleTranscript' }]);
	});

	it('session dial: rotate selects, long touch jumps to the next waiting session', async () => {
		const { hub, controller, ref, b } = setup();
		const r = ref('s', 'session-dial');
		controller.dialRotate(r, 1, false);
		expect(hub.snapshot.selectedSessionId).toBe(b.id);
		hub.select('claude-code:a');
		controller.touchTap(r, true);
		await vi.advanceTimersByTimeAsync(0);
		expect(hub.snapshot.selectedSessionId).toBe(b.id);
		expect(hub.performed.at(-1)).toEqual({ target: { kind: 'session', id: b.id }, command: { type: 'focus' } });
	});

	it('status for the property inspector carries session text as data', () => {
		const { controller, hub } = setup();
		hub.publish({ sessions: [makeSession('x', { title: '<img src=x onerror=alert(1)>' })], selectedSessionId: null });
		const s = controller.status('approve', { target: 'slot', targetSlot: 1 });
		expect(s.target?.title).toBe('<img src=x onerror=alert(1)>');
		expect(s.sessions[0]).toMatchObject({ slot: 1, selected: false });
	});
});
