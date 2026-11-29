/**
 * Rendering contract. The plugin builds a view (domain data + action settings) and asks the
 * renderer for an SVG. The renderer is pure: same view and same clock produce the same SVG.
 * Implemented by @hat/render.
 */
import type { ActivityEntry, VoiceProviderId } from './hub';
import type { KeyChord } from './keys';
import type { AttentionReason, Session } from './session';
import type { TerminalWindow } from './terminal';

/** Key images are rendered at this size (square). */
export const KEY_SIZE = 144;
/** One touch strip segment (one per dial). */
export const SEGMENT_WIDTH = 200;
export const SEGMENT_HEIGHT = 100;

export const ICON_NAMES = [
	'play',
	'stop',
	'check',
	'cross',
	'mic',
	'bolt',
	'broom',
	'compress',
	'terminal',
	'plus',
	'arrow-left',
	'arrow-right',
	'eye',
	'list',
	'gear',
	'chat',
	'rewind',
	'question',
	'shield',
	'sparkles',
	'keyboard',
] as const;
export type IconName = (typeof ICON_NAMES)[number];

export interface RenderContext {
	/** Epoch ms. The only source of time: animations are a pure function of it. */
	now: number;
	/** "reduced": slow fades only. "off": static frames. */
	motion: 'full' | 'reduced' | 'off';
	/** Strength of attention animations. */
	intensity: 'calm' | 'normal' | 'intense';
}

/** Short-lived visual acknowledgement of a press. The renderer fades it out (about 600 ms). */
export interface PressFeedback {
	kind: 'press' | 'ok' | 'error';
	at: number;
}

export interface ViewBase {
	feedback?: PressFeedback | null;
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

export type KeyView = ViewBase &
	(
		/** One session. `session` null: an empty slot. `slot` is 0-based. */
		| { kind: 'session'; slot: number; session: Session | null; selected: boolean }
		/** Sessions that need the user, most urgent first. */
		| { kind: 'attention'; waiting: Session[] }
		/** `armed`: the target has a dialog this key would answer. */
		| { kind: 'approve'; scope: 'once' | 'session'; target: Session | null; armed: boolean }
		| { kind: 'deny'; target: Session | null; armed: boolean }
		/** `armed`: the target is working and can be interrupted. */
		| { kind: 'interrupt'; target: Session | null; armed: boolean }
		| {
				kind: 'voice';
				target: Session | null;
				state: 'idle' | 'listening' | 'unavailable';
				/** When listening started. */
				since: number | null;
				provider: VoiceProviderId;
		  }
		/** Shows the target's permission mode. */
		| { kind: 'mode'; target: Session | null }
		| { kind: 'prompt'; label: string; icon: IconName | null; target: Session | null }
		| { kind: 'keys'; label: string; keys: KeyChord[]; icon: IconName | null }
		| { kind: 'new-session'; label: string }
		| { kind: 'nav'; direction: 'tab-prev' | 'tab-next' | 'window-prev' | 'window-next' }
		| { kind: 'overview'; sessions: Session[]; selectedId: string | null }
		| { kind: 'usage'; target: Session | null }
	);

// ---------------------------------------------------------------------------
// Touch strip
// ---------------------------------------------------------------------------

/**
 * Strip-wide state, identical for all four segments, so that they can draw one continuous
 * effect (each segment offsets its phase by `column * SEGMENT_WIDTH`).
 */
export interface StripState {
	attention: { reason: AttentionReason; since: number; count: number } | null;
}

export interface SegmentBase extends ViewBase {
	/** 0..3, the dial's column: the segment's position on the strip. */
	column: number;
	strip: StripState;
}

export type SegmentView = SegmentBase &
	(
		| { kind: 'session-dial'; sessions: Session[]; selectedId: string | null }
		/** `window` null: no terminal window found. */
		| { kind: 'terminal-dial'; window: TerminalWindow | null; windowCount: number }
		/** Shows the target's pending dialog (tool, detail, options) or a hint when nothing is pending. */
		| { kind: 'answer-dial'; target: Session | null }
		/** `recent`: newest last. */
		| { kind: 'activity-dial'; target: Session | null; recent: ActivityEntry[] }
	);

// ---------------------------------------------------------------------------
// Renderer
// ---------------------------------------------------------------------------

export interface RenderResult {
	/** A complete SVG document: KEY_SIZE square for keys, SEGMENT_WIDTH x SEGMENT_HEIGHT for segments. */
	svg: string;
	/**
	 * Epoch ms at which the image will next differ, or null when it is static until the view
	 * changes. The plugin schedules its next frame from this and never draws faster than 10 fps.
	 */
	nextFrameAt: number | null;
}

export interface Renderer {
	renderKey(view: KeyView, ctx: RenderContext): RenderResult;
	renderSegment(view: SegmentView, ctx: RenderContext): RenderResult;
}
