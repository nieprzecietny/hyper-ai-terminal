/**
 * State classification and the motion vocabulary.
 *
 *   permission     amber   shield!    hard blink: the key floods solid amber (dark ink) and back
 *   question       violet  ?          smooth stepped pulse of a violet wash, never solid
 *   turn complete  green   check      slow breathing frame; steady glow once acknowledged
 *   error          red     triangle!  double flash, then rest; steady once acknowledged
 *   working        cyan    ring       arc rotating in 30 degree steps
 *   idle           grey    hollow     static, dim
 */
import type { Session } from '@hat/protocol';
import type { Frame } from './frame';
import type { GlyphName } from './glyphs';
import { sanitize } from './text';
import { C } from './theme';

export type VState =
	| 'empty'
	| 'idle'
	| 'starting'
	| 'working'
	| 'permission'
	| 'question'
	| 'turn_complete'
	| 'done'
	| 'error'
	| 'error_ack'
	| 'ended';

export interface StateStyle {
	color: string;
	glyph: GlyphName;
	/** Short word for captions. */
	word: string;
	/** Attention level for sorting: 3 blocking, 2 unacknowledged, 1 working, 0 quiet. */
	rank: number;
}

export const STYLE: Record<VState, StateStyle> = {
	empty: { color: C.textDim, glyph: 'ring', word: 'Empty', rank: 0 },
	idle: { color: C.text3, glyph: 'ring', word: 'Idle', rank: 0 },
	starting: { color: C.cyan, glyph: 'ring', word: 'Starting', rank: 0 },
	working: { color: C.cyan, glyph: 'ring', word: 'Working', rank: 1 },
	permission: { color: C.amber, glyph: 'shield-alert', word: 'Permission', rank: 3 },
	question: { color: C.violet, glyph: 'question', word: 'Question', rank: 3 },
	turn_complete: { color: C.green, glyph: 'check-circle', word: 'Your turn', rank: 2 },
	done: { color: C.green, glyph: 'check-circle', word: 'Ready', rank: 0 },
	error: { color: C.red, glyph: 'alert', word: 'Error', rank: 2 },
	error_ack: { color: C.red, glyph: 'alert', word: 'Error', rank: 0 },
	ended: { color: C.textDim, glyph: 'stop', word: 'Ended', rank: 0 },
};

export function classify(s: Session | null | undefined): VState {
	if (!s) return 'empty';
	if (s.phase === 'ended') return 'ended';
	const a = s.attention;
	if (a?.reason === 'permission' || s.phase === 'awaiting_permission') return 'permission';
	if (a?.reason === 'question' || s.phase === 'awaiting_answer') return 'question';
	if (s.phase === 'working') return 'working';
	if (a?.reason === 'error' || s.phase === 'error') return a && !a.acknowledged ? 'error' : 'error_ack';
	if (a?.reason === 'turn_complete') return a.acknowledged ? 'done' : 'turn_complete';
	if (s.phase === 'starting') return 'starting';
	return 'idle';
}

/** Word for a session's state, refined by what is pending. */
export function stateWord(s: Session | null | undefined, st: VState): string {
	if (s && st === 'question') {
		if (s.pending && 'id' in s.pending && s.followUpQuestions?.length) return 'Follow-up';
		const k = s.pending?.kind;
		if (k === 'plan') return 'Plan';
		if (k === 'elicitation' || k === 'other') return 'Input';
	}
	if (s?.discoveredOnly && st === 'working') return 'Busy';
	return STYLE[st].word;
}

export function sessionTitle(s: Session): string {
	return sanitize(s.title) || sanitize(s.projectName) || 'Session';
}

// ---------------------------------------------------------------------------
// Looks: how strongly a state is drawn at this instant
// ---------------------------------------------------------------------------

export interface Look {
	/** Opacity of the state colour washed over the background. 1 = solid flood. */
	tint: number;
	/** Opacity of the state frame, 0 = no frame. */
	frame: number;
	/** Content must be drawn in dark ink (the background is a bright flood). */
	dark: boolean;
}

const NONE: Look = { tint: 0, frame: 0, dark: false };

function wash(tint: number, frame = 1): Look {
	return { tint, frame, dark: tint >= 0.6 };
}

const scale = (vals: readonly number[], k: number) => vals.map((v) => Math.round(v * k * 100) / 100);

const BREATH = [0.04, 0.06, 0.09, 0.12, 0.15, 0.17, 0.17, 0.15, 0.12, 0.09, 0.06, 0.04];
const PULSE = [0.08, 0.16, 0.26, 0.38, 0.48, 0.48, 0.38, 0.26, 0.16, 0.08];
const FADE = [0.1, 0.16, 0.22, 0.28, 0.28, 0.22, 0.16, 0.1];

/** Attention look of a state. Blocking states animate; quiet states return a static look. */
export function look(f: Frame, st: VState): Look {
	switch (st) {
		case 'permission': {
			// Without motion, a solid flood keeps "needs you now" unmistakable.
			if (f.motion === 'off') return wash(1);
			if (f.motion === 'reduced') return wash(f.seq(FADE, 250) * 1.2);
			if (f.intensity === 'calm') return wash(f.seq([0.3, 0.3, 0.3, 0.3, 0.3, 0.3, 0.08, 0.08, 0.08, 0.08], 100));
			if (f.intensity === 'intense') return wash(f.seq([1, 1, 1, 0.18, 0.18, 0.18], 100));
			return wash(f.seq([1, 1, 1, 1, 1, 1, 0.1, 0.1, 0.1, 0.1], 100));
		}
		case 'question': {
			if (f.motion === 'off') return wash(0.22);
			if (f.motion === 'reduced') return wash(f.seq(FADE, 250));
			if (f.intensity === 'calm') return wash(f.seq(scale(PULSE, 0.55), 150));
			if (f.intensity === 'intense') return wash(f.seq([0.1, 0.24, 0.4, 0.55, 0.55, 0.4, 0.24, 0.1], 100));
			return wash(f.seq(PULSE, 100));
		}
		case 'turn_complete': {
			if (f.motion === 'off') return { tint: 0.12, frame: 0.85, dark: false };
			const k = f.intensity === 'calm' ? 0.7 : f.intensity === 'intense' ? 1.5 : 1;
			const step = f.motion === 'reduced' ? 250 : f.intensity === 'intense' ? 100 : 200;
			const t = f.seq(scale(BREATH, k), step);
			return { tint: t, frame: Math.min(1, 0.3 + (t / 0.17 / k) * 0.7), dark: false };
		}
		case 'error': {
			if (f.motion === 'off') return wash(0.2);
			if (f.motion === 'reduced') return wash(f.seq([0.1, 0.18, 0.26, 0.18], 250));
			const hi = f.intensity === 'calm' ? 0.4 : 0.9;
			const len = f.intensity === 'intense' ? 10 : 16;
			const seq: number[] = [hi, 0.08, hi, 0.08];
			while (seq.length < len) seq.push(0.08);
			return wash(f.seq(seq, 100));
		}
		case 'done':
			return { tint: 0.07, frame: 0.5, dark: false };
		case 'error_ack':
			return { tint: 0.05, frame: 0.45, dark: false };
		default:
			return NONE;
	}
}

/**
 * Spinner for "working": index of the rotating arc (0..11, 30 degree steps) and its opacity.
 * Reduced motion: the arc stays put and slowly fades. Off: static.
 */
export function spinner(f: Frame): { index: number; opacity: number } {
	if (f.motion === 'off') return { index: 10, opacity: 1 };
	if (f.motion === 'reduced') return { index: 10, opacity: f.seq([1, 0.85, 0.7, 0.55, 0.7, 0.85], 250) };
	return { index: f.tick(100) % 12, opacity: 1 };
}

/**
 * Look of an armed action key (approve): lit and stepping in time with the permission blink
 * of the session key, but never flooded, so the label stays crisp.
 */
export function armedLook(f: Frame): Look {
	if (f.motion === 'off') return { tint: 0.13, frame: 1, dark: false };
	if (f.motion === 'reduced') return { tint: f.seq([0.04, 0.07, 0.1, 0.13, 0.13, 0.1, 0.07, 0.04], 250), frame: 1, dark: false };
	const on =
		f.intensity === 'intense' ? f.seq([1, 1, 1, 0, 0, 0], 100) : f.seq([1, 1, 1, 1, 1, 1, 0, 0, 0, 0], 100);
	return on ? { tint: 0.13, frame: 1, dark: false } : { tint: 0.04, frame: 0.45, dark: false };
}

/** Rank used to order sessions by urgency. */
export function urgency(s: Session): number {
	return STYLE[classify(s)].rank;
}
