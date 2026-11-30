import { describe, expect, it } from 'vitest';
import { KEY_ACTION_IDS, type ActivityEntry, type KeyActionId, type Session } from '@hat/protocol';
import {
	ACTIVITY_LINES,
	assignSlots,
	buildKeyView,
	buildSegmentView,
	resolveTargetIn,
	slotPageOffset,
	stripStateOf,
	waitingSessions,
	type ViewInput,
} from '../src/display/views';
import { normalizeActionSettings } from '../src/settings/action';
import { makeSession, makeSnapshot } from './fakes';

const a = makeSession('a', { phase: 'working', startedAt: 1 });
const b = makeSession('b', {
	phase: 'awaiting_permission',
	startedAt: 2,
	attention: { reason: 'permission', since: 50, blocking: true, acknowledged: false },
	pending: { kind: 'permission', tool: 'Bash', since: 50 },
});
const c = makeSession('c', {
	phase: 'idle',
	startedAt: 3,
	attention: { reason: 'turn_complete', since: 60, blocking: false, acknowledged: true },
});
const d = makeSession('d', {
	phase: 'idle',
	startedAt: 4,
	attention: { reason: 'turn_complete', since: 70, blocking: false, acknowledged: false },
});

const snapshot = makeSnapshot({
	sessions: [a, b, c, d],
	selectedSessionId: a.id,
	attentionQueue: [b.id, c.id, d.id],
});

function input(patch: Partial<ViewInput> = {}): ViewInput {
	return { snapshot, terminal: { window: null, windowCount: 0 }, activity: () => [], ...patch };
}

function key(id: KeyActionId, settings: Record<string, unknown> = {}, placement = {}) {
	return buildKeyView(id, normalizeActionSettings(id, settings), input(), placement);
}

describe('targets', () => {
	it('resolves selected, attention, slot and session', () => {
		expect(resolveTargetIn(snapshot, { kind: 'selected' })?.id).toBe(a.id);
		expect(resolveTargetIn(snapshot, { kind: 'attention' })?.id).toBe(b.id);
		expect(resolveTargetIn(snapshot, { kind: 'slot', index: 2 })?.id).toBe(c.id);
		expect(resolveTargetIn(snapshot, { kind: 'slot', index: 9 })).toBeNull();
		expect(resolveTargetIn(snapshot, { kind: 'session', id: d.id })?.id).toBe(d.id);
	});

	it('attention falls back to the selected session', () => {
		const s = makeSnapshot({ sessions: [a], selectedSessionId: a.id, attentionQueue: ['gone'] });
		expect(resolveTargetIn(s, { kind: 'attention' })?.id).toBe(a.id);
	});

	it('waiting sessions skip acknowledged non-blocking attention', () => {
		expect(waitingSessions(snapshot).map((s) => s.id)).toEqual([b.id, d.id]);
	});

	it('strip state reflects the most urgent waiting session', () => {
		expect(stripStateOf(snapshot)).toEqual({ attention: { reason: 'permission', since: 50, count: 2 } });
		expect(stripStateOf(makeSnapshot({ sessions: [a] }))).toEqual({ attention: null });
	});
});

describe('key views', () => {
	it('maps every key action to its view kind', () => {
		const kinds: Record<KeyActionId, string> = {
			'session-slot': 'session',
			'next-attention': 'attention',
			approve: 'approve',
			deny: 'deny',
			interrupt: 'interrupt',
			'push-to-talk': 'voice',
			'cycle-mode': 'mode',
			'send-prompt': 'prompt',
			'send-keys': 'keys',
			'new-session': 'new-session',
			'terminal-nav': 'nav',
			overview: 'overview',
			usage: 'usage',
		};
		for (const id of KEY_ACTION_IDS) expect(key(id).kind).toBe(kinds[id]);
	});

	it('session slot shows its assigned session and the selected marker', () => {
		expect(key('session-slot', {}, { sessionIndex: 0 })).toMatchObject({ kind: 'session', slot: 0, session: a, selected: true });
		expect(key('session-slot', {}, { sessionIndex: 1 })).toMatchObject({ slot: 1, session: b, selected: false });
		expect(key('session-slot', {}, { sessionIndex: 7 })).toMatchObject({ slot: 7, session: null, selected: false });
		expect(key('session-slot', { slot: '3' })).toMatchObject({ slot: 2, session: c });
	});

	it('next attention lists waiting sessions', () => {
		expect(key('next-attention')).toEqual({ kind: 'attention', waiting: [b, d] });
	});

	it('approve and deny are armed only while the target has a dialog', () => {
		expect(key('approve')).toMatchObject({ scope: 'once', target: a, armed: false });
		expect(key('approve', { target: 'attention', scope: 'session' })).toMatchObject({ scope: 'session', target: b, armed: true });
		expect(key('deny', { target: 'slot', targetSlot: 2 })).toMatchObject({ target: b, armed: true });
		expect(key('deny', { target: 'slot', targetSlot: 3 })).toMatchObject({ target: c, armed: false });
	});

	it('interrupt is armed only while the target works', () => {
		expect(key('interrupt')).toMatchObject({ target: a, armed: true });
		expect(key('interrupt', { target: 'attention' })).toMatchObject({ target: b, armed: false });
	});

	it('push to talk reflects voice state and availability', () => {
		expect(key('push-to-talk')).toMatchObject({ kind: 'voice', target: a, state: 'idle', since: null, provider: 'agent-native' });
		const listening = makeSnapshot({ ...snapshot, voice: { active: true, sessionId: a.id, since: 42, provider: 'hotkey' } });
		expect(buildKeyView('push-to-talk', normalizeActionSettings('push-to-talk', {}), input({ snapshot: listening }))).toMatchObject({
			state: 'listening',
			since: 42,
			provider: 'hotkey',
		});
		const noTerminal = makeSnapshot({ ...snapshot, health: { ...snapshot.health, terminal: 'unavailable' } });
		expect(buildKeyView('push-to-talk', normalizeActionSettings('push-to-talk', {}), input({ snapshot: noTerminal })).kind).toBe('voice');
		expect(buildKeyView('push-to-talk', normalizeActionSettings('push-to-talk', {}), input({ snapshot: noTerminal }))).toMatchObject({
			state: 'unavailable',
		});
		expect(key('push-to-talk', { target: 'slot', targetSlot: 9 })).toMatchObject({ target: null, state: 'unavailable' });
	});

	it('mode, prompt, keys, new session, nav, overview and usage carry their settings', () => {
		expect(key('cycle-mode', { target: 'attention' })).toEqual({ kind: 'mode', target: b });
		expect(key('send-prompt', { text: 'continue', icon: 'play' })).toEqual({ kind: 'prompt', label: 'continue', icon: 'play', target: a });
		expect(key('send-prompt', { text: 'x', label: 'Go', icon: 'nope' })).toEqual({ kind: 'prompt', label: 'Go', icon: null, target: a });
		expect(key('send-keys', { keys: 'esc, shift+tab' })).toEqual({ kind: 'keys', label: 'esc shift+tab', keys: ['esc', 'shift+tab'], icon: null });
		expect(key('new-session')).toEqual({ kind: 'new-session', label: 'New session' });
		expect(key('terminal-nav', { direction: 'window-prev' })).toEqual({ kind: 'nav', direction: 'window-prev' });
		expect(key('terminal-nav', { direction: 'sideways' })).toEqual({ kind: 'nav', direction: 'tab-next' });
		expect(key('overview')).toEqual({ kind: 'overview', sessions: snapshot.sessions, selectedId: a.id });
		expect(key('usage', { target: 'slot', targetSlot: 4 })).toEqual({ kind: 'usage', target: d });
	});

	it('handles an empty snapshot', () => {
		const empty = makeSnapshot();
		const i = input({ snapshot: empty });
		for (const id of KEY_ACTION_IDS) expect(() => buildKeyView(id, normalizeActionSettings(id, {}), i)).not.toThrow();
		expect(buildKeyView('approve', normalizeActionSettings('approve', {}), i)).toMatchObject({ target: null, armed: false });
	});
});

describe('segment views', () => {
	const strip = { attention: { reason: 'permission' as const, since: 50, count: 2 } };

	it('session dial shows all sessions and the selection', () => {
		expect(buildSegmentView('session-dial', {}, input(), 0)).toEqual({
			kind: 'session-dial',
			column: 0,
			strip,
			sessions: snapshot.sessions,
			selectedId: a.id,
		});
	});

	it('terminal dial shows the tracked window', () => {
		const window = { id: 'w1', title: 'Terminal', isForeground: true, tabs: [] };
		expect(buildSegmentView('terminal-dial', {}, input({ terminal: { window, windowCount: 3 } }), 1)).toEqual({
			kind: 'terminal-dial',
			column: 1,
			strip,
			window,
			windowCount: 3,
		});
	});

	it('answer dial resolves its target', () => {
		const v = buildSegmentView('answer-dial', normalizeActionSettings('answer-dial', { target: 'attention' }), input(), 2);
		expect(v).toMatchObject({ kind: 'answer-dial', column: 2, target: b });
	});

	it('shows an available follow-up while preserving a fixed slot and selected blocking dialog', () => {
		const question = { kind: 'question' as const, id: 'item', since: 50, summary: 'Choose a colour', selectedOption: 'Blue' };
		const follow = makeSession('codex', { phase: 'awaiting_answer', pending: question, followUpQuestions: [question],
			attention: { reason: 'question', since: 50, acknowledged: false, blocking: false } });
		const state = makeSnapshot({ sessions: [a, b, follow], attentionQueue: [b.id, follow.id], selectedSessionId: a.id });
		const view = (settings: Record<string, unknown>, id = a.id) => buildSegmentView('answer-dial', normalizeActionSettings('answer-dial', settings),
			input({ snapshot: { ...state, selectedSessionId: id } }), 2);
		expect(view({})).toMatchObject({ target: b, column: 2 });
		state.attentionQueue = [follow.id];
		expect(view({})).toMatchObject({ target: follow, column: 2 });
		expect(view({ target: 'slot', targetSlot: 1 })).toMatchObject({ target: a });
		expect(view({}, b.id)).toMatchObject({ target: b });
		const selected = input({ snapshot: { ...state, selectedSessionId: follow.id } });
		expect(buildKeyView('deny', normalizeActionSettings('deny', {}), selected)).toMatchObject({ armed: false });
		expect(buildKeyView('approve', normalizeActionSettings('approve', { scope: 'session' }), selected)).toMatchObject({ armed: false });
	});

	it('activity dial gets the newest lines of its target', () => {
		const entries: ActivityEntry[] = Array.from({ length: 12 }, (_, i) => ({
			id: i,
			sessionId: a.id,
			at: i,
			tone: 'info',
			text: `line ${i}`,
		}));
		const v = buildSegmentView('activity-dial', normalizeActionSettings('activity-dial', {}), input({ activity: () => entries }), 3);
		expect(v.kind).toBe('activity-dial');
		if (v.kind !== 'activity-dial') return;
		expect(v.target).toBe(a);
		expect(v.recent).toHaveLength(ACTIVITY_LINES);
		expect(v.recent.at(-1)?.text).toBe('line 11');
		const none = buildSegmentView('activity-dial', normalizeActionSettings('activity-dial', { target: 'slot', targetSlot: 9 }), input(), 3);
		expect(none).toMatchObject({ target: null, recent: [] });
	});

	it('clamps the column to the strip', () => {
		expect(buildSegmentView('session-dial', {}, input(), 7).column).toBe(3);
		expect(buildSegmentView('session-dial', {}, input(), -1).column).toBe(0);
	});
});

describe('slot paging', () => {
	it('stays on the first page while everything fits or nothing is selected', () => {
		expect(slotPageOffset(4, 3, 2)).toBe(0);
		expect(slotPageOffset(4, 4, 3)).toBe(0);
		expect(slotPageOffset(4, 9, -1)).toBe(0);
		expect(slotPageOffset(0, 9, 5)).toBe(0);
	});

	it('pages so that the selected session is visible', () => {
		expect(slotPageOffset(4, 9, 3)).toBe(0);
		expect(slotPageOffset(4, 9, 4)).toBe(4);
		expect(slotPageOffset(4, 9, 8)).toBe(8);
		expect(slotPageOffset(3, 7, 5)).toBe(3);
		for (let sel = 0; sel < 9; sel++) {
			const off = slotPageOffset(4, 9, sel);
			expect(sel >= off && sel < off + 4).toBe(true);
		}
	});

	const sessions: Session[] = Array.from({ length: 6 }, (_, i) => makeSession(`s${i}`, { startedAt: i }));
	const place = (id: string, column: number, row: number, deviceId = 'dev1', fixedIndex: number | null = null) => ({
		id,
		deviceId,
		coordinates: { column, row },
		fixedIndex,
	});

	it('numbers automatic slots by key position, per device', () => {
		const snap = makeSnapshot({ sessions, selectedSessionId: sessions[0]!.id });
		const result = assignSlots(
			[place('k3', 3, 0), place('k1', 1, 0), place('k0', 0, 0), place('k2', 2, 0), place('r1', 0, 1), place('x0', 2, 0, 'dev2')],
			snap,
		);
		expect(Object.fromEntries(result)).toEqual({ k0: 0, k1: 1, k2: 2, k3: 3, r1: 4, x0: 0 });
	});

	it('pages automatic slots with the selection; fixed slots never page', () => {
		const snap = makeSnapshot({ sessions, selectedSessionId: sessions[5]!.id });
		const result = assignSlots([place('k0', 0, 0), place('k1', 1, 0), place('k2', 2, 0), place('k3', 3, 0), place('f', 0, 1, 'dev1', 1)], snap);
		expect(Object.fromEntries(result)).toEqual({ k0: 4, k1: 5, k2: 6, k3: 7, f: 1 });
	});
});
