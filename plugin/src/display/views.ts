/**
 * Pure mapping from the hub snapshot plus an instance's settings to the view the renderer draws.
 * No SDK, no clock, no side effects: everything here is unit tested.
 */
import {
	displayedFollowUp,
	needsAttention,
	type ActionId,
	type ActivityEntry,
	type DialActionId,
	type HubSnapshot,
	type KeyActionId,
	type KeyView,
	type SegmentView,
	type Session,
	type StripState,
	type TargetSpec,
	type TerminalWindow,
} from '@hat/protocol';
import { toTargetSpec, type ActionSettingsMap } from '../settings/action';

export interface TerminalDialState {
	window: TerminalWindow | null;
	windowCount: number;
}

export interface ViewInput {
	snapshot: HubSnapshot;
	terminal: TerminalDialState;
	/** Most recent activity of a session, oldest first. */
	activity(sessionId: string): ActivityEntry[];
}

/** How many activity lines the activity dial receives. */
export const ACTIVITY_LINES = 8;

// ---------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------

/** Same semantics as Hub.resolveTarget, computed from a snapshot. */
export function resolveTargetIn(snapshot: HubSnapshot, spec: TargetSpec): Session | null {
	const byId = (id: string | null | undefined): Session | null =>
		id ? (snapshot.sessions.find((s) => s.id === id) ?? null) : null;
	switch (spec.kind) {
		case 'selected':
			return byId(snapshot.selectedSessionId);
		case 'attention': {
			for (const id of snapshot.attentionQueue) {
				const s = byId(id);
				if (s) return s;
			}
			return byId(snapshot.selectedSessionId);
		}
		case 'slot':
			return snapshot.sessions[spec.index] ?? null;
		case 'session':
			return byId(spec.id);
	}
}

/** Sessions of the attention queue that currently demand the user, most urgent first. */
export function waitingSessions(snapshot: HubSnapshot): Session[] {
	const out: Session[] = [];
	for (const id of snapshot.attentionQueue) {
		const s = snapshot.sessions.find((x) => x.id === id);
		if (s && needsAttention(s)) out.push(s);
	}
	return out;
}

/** Keep the selected dialog when possible, otherwise show the highest-priority waiting dialog. */
export function answerTarget(snapshot: HubSnapshot, spec: TargetSpec): TargetSpec {
	if (spec.kind !== 'selected' || resolveTargetIn(snapshot, spec)?.pending) return spec;
	const waiting = waitingSessions(snapshot).find((s) => s.pending && isArmedForDialog(s));
	return waiting ? { kind: 'session', id: waiting.id } : spec;
}

export function stripStateOf(snapshot: HubSnapshot): StripState {
	const waiting = waitingSessions(snapshot);
	const head = waiting[0];
	if (!head || !head.attention) return { attention: null };
	return { attention: { reason: head.attention.reason, since: head.attention.since, count: waiting.length } };
}

// ---------------------------------------------------------------------------
// Slot paging
// ---------------------------------------------------------------------------

/**
 * First session index shown by a group of `slotCount` automatic slots. Pages are whole groups,
 * chosen so that the selected session is always visible.
 */
export function slotPageOffset(slotCount: number, sessionCount: number, selectedIndex: number): number {
	if (slotCount <= 0 || sessionCount <= slotCount || selectedIndex < 0) return 0;
	const index = Math.min(selectedIndex, sessionCount - 1);
	return Math.floor(index / slotCount) * slotCount;
}

export interface SlotPlacement {
	id: string;
	deviceId: string;
	/** Undefined inside multi-actions. */
	coordinates: { column: number; row: number } | undefined;
	/** null: automatic by key position. */
	fixedIndex: number | null;
}

/**
 * Session index for every slot instance. Automatic slots are numbered per device in reading
 * order (row, then column) and paged together; fixed slots never page.
 */
export function assignSlots(slots: SlotPlacement[], snapshot: HubSnapshot): Map<string, number> {
	const result = new Map<string, number>();
	const autoByDevice = new Map<string, SlotPlacement[]>();
	for (const slot of slots) {
		if (slot.fixedIndex !== null) {
			result.set(slot.id, slot.fixedIndex);
			continue;
		}
		const list = autoByDevice.get(slot.deviceId) ?? [];
		list.push(slot);
		autoByDevice.set(slot.deviceId, list);
	}
	const selectedIndex = snapshot.sessions.findIndex((s) => s.id === snapshot.selectedSessionId);
	for (const list of autoByDevice.values()) {
		list.sort((a, b) => {
			const ca = a.coordinates ?? { row: Number.MAX_SAFE_INTEGER, column: 0 };
			const cb = b.coordinates ?? { row: Number.MAX_SAFE_INTEGER, column: 0 };
			return ca.row - cb.row || ca.column - cb.column || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
		});
		const offset = slotPageOffset(list.length, snapshot.sessions.length, selectedIndex);
		list.forEach((slot, ordinal) => result.set(slot.id, offset + ordinal));
	}
	return result;
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export interface KeyPlacement {
	/** session-slot only: the session index assigned by assignSlots. */
	sessionIndex?: number;
}

export function buildKeyView<A extends KeyActionId>(
	id: A,
	settings: ActionSettingsMap[A],
	input: ViewInput,
	placement?: KeyPlacement,
): KeyView;
export function buildKeyView(
	id: KeyActionId,
	settings: ActionSettingsMap[KeyActionId],
	input: ViewInput,
	placement: KeyPlacement = {},
): KeyView {
	const { snapshot } = input;
	const target = (s: { target: Parameters<typeof toTargetSpec>[0] }): Session | null =>
		resolveTargetIn(snapshot, toTargetSpec(s.target));
	switch (id) {
		case 'session-slot': {
			const slot = placement.sessionIndex ?? (settings as ActionSettingsMap['session-slot']).fixedIndex ?? 0;
			const session = snapshot.sessions[slot] ?? null;
			return { kind: 'session', slot, session, selected: session !== null && session.id === snapshot.selectedSessionId };
		}
		case 'next-attention':
			return { kind: 'attention', waiting: waitingSessions(snapshot) };
		case 'approve': {
			const s = settings as ActionSettingsMap['approve'];
			const t = target(s);
			return { kind: 'approve', scope: s.scope, target: t, armed: isArmedForDialog(t) && !(s.scope === 'session' && displayedFollowUp(t)) };
		}
		case 'deny': {
			const t = target(settings as ActionSettingsMap['deny']);
			return { kind: 'deny', target: t, armed: isArmedForDialog(t) && !displayedFollowUp(t) };
		}
		case 'interrupt': {
			const t = target(settings as ActionSettingsMap['interrupt']);
			return { kind: 'interrupt', target: t, armed: t !== null && t.phase === 'working' };
		}
		case 'push-to-talk': {
			const t = target(settings as ActionSettingsMap['push-to-talk']);
			const voice = snapshot.voice;
			const listening = voice.active && (voice.sessionId === null || t === null || voice.sessionId === t.id);
			const unavailable = snapshot.health.terminal === 'unavailable' || t === null;
			return {
				kind: 'voice',
				target: t,
				state: listening ? 'listening' : unavailable ? 'unavailable' : 'idle',
				since: listening ? voice.since : null,
				provider: voice.provider,
			};
		}
		case 'cycle-mode':
			return { kind: 'mode', target: target(settings as ActionSettingsMap['cycle-mode']) };
		case 'send-prompt': {
			const s = settings as ActionSettingsMap['send-prompt'];
			return { kind: 'prompt', label: s.label, icon: s.icon, target: target(s) };
		}
		case 'send-keys': {
			const s = settings as ActionSettingsMap['send-keys'];
			return { kind: 'keys', label: s.label, keys: s.keys, icon: s.icon };
		}
		case 'new-session':
			return { kind: 'new-session', label: (settings as ActionSettingsMap['new-session']).label };
		case 'terminal-nav':
			return { kind: 'nav', direction: (settings as ActionSettingsMap['terminal-nav']).direction };
		case 'overview':
			return { kind: 'overview', sessions: snapshot.sessions, selectedId: snapshot.selectedSessionId };
		case 'usage':
			return { kind: 'usage', target: target(settings as ActionSettingsMap['usage']) };
	}
}

function isArmedForDialog(t: Session | null): boolean {
	return t !== null && (t.phase === 'awaiting_permission' || t.phase === 'awaiting_answer');
}

export function buildSegmentView<A extends DialActionId>(
	id: A,
	settings: ActionSettingsMap[A],
	input: ViewInput,
	column: number,
): SegmentView;
export function buildSegmentView(
	id: DialActionId,
	settings: ActionSettingsMap[DialActionId],
	input: ViewInput,
	column: number,
): SegmentView {
	const { snapshot } = input;
	const base = { column: Math.max(0, Math.min(3, column)), strip: stripStateOf(snapshot) };
	switch (id) {
		case 'session-dial':
			return { ...base, kind: 'session-dial', sessions: snapshot.sessions, selectedId: snapshot.selectedSessionId };
		case 'terminal-dial':
			return { ...base, kind: 'terminal-dial', window: input.terminal.window, windowCount: input.terminal.windowCount };
		case 'answer-dial': {
			const s = settings as ActionSettingsMap['answer-dial'];
			return { ...base, kind: 'answer-dial', target: resolveTargetIn(snapshot, answerTarget(snapshot, toTargetSpec(s.target))) };
		}
		case 'activity-dial': {
			const s = settings as ActionSettingsMap['activity-dial'];
			const t = resolveTargetIn(snapshot, toTargetSpec(s.target));
			const recent = t ? input.activity(t.id).slice(-ACTIVITY_LINES) : [];
			return { ...base, kind: 'activity-dial', target: t, recent };
		}
	}
}

export function isDialAction(id: ActionId): id is DialActionId {
	return id === 'session-dial' || id === 'terminal-dial' || id === 'answer-dial' || id === 'activity-dial';
}
