/**
 * Shared drawing parts: backgrounds, frames, emblems, state markers, pills, feedback.
 */
import type { Session } from '@hat/protocol';
import type { Frame } from './frame';
import { glyph, type GlyphName } from './glyphs';
import { spinner, STYLE, type Look, type VState } from './looks';
import { arcPath, circle, linearGradient, n, path, rect, text } from './svg';
import { fitText, textWidth, type Weight } from './text';
import { C } from './theme';

export const BG_DEF = linearGradient('bg', [
	[0, C.bgTop],
	[1, C.bgBottom],
]);

/** Background, state wash and state frame for a w x h canvas. */
export function surface(w: number, h: number, color: string, lk: Look, frameInset: number, frameRadius: number, frameWidth = 3): string {
	let s = rect(0, 0, w, h, 0, { fill: 'url(#bg)' });
	if (lk.tint > 0) s += rect(0, 0, w, h, 0, { fill: color, fo: Math.min(1, lk.tint) });
	if (lk.frame > 0 && !lk.dark) {
		const i = frameInset + frameWidth / 2;
		s += rect(i, i, w - 2 * i, h - 2 * i, frameRadius, { stroke: color, sw: frameWidth, so: lk.frame });
	}
	return s;
}

/** Bright outline marking the selected session. */
export function selectionOutline(w: number, h: number, dark: boolean): string {
	return rect(1.5, 1.5, w - 3, h - 3, 21, { stroke: dark ? C.ink : C.white, sw: 3 });
}

/** Glyph to show inside the working spinner, from the current activity. */
export function activityGlyph(s: Session | null | undefined): GlyphName {
	const a = s?.activity;
	if (!a) return 'sparkles';
	if (a.kind === 'thinking') return 'sparkles';
	if (a.kind === 'compacting') return 'compress';
	if (a.kind === 'subagent') return 'list';
	const t = (a.tool ?? '').toLowerCase();
	if (t === 'bash' || t.includes('shell') || t.includes('powershell')) return 'terminal';
	if (t.includes('edit') || t.includes('write') || t.includes('notebook')) return 'pencil';
	if (t.includes('read') || t.includes('grep') || t.includes('glob') || t.includes('search') || t.includes('fetch') || t === 'ls') return 'search';
	if (t === 'task' || t === 'agent' || t.includes('todo')) return 'list';
	return 'bolt';
}

/**
 * The state emblem: a ring with a rotating arc for working, otherwise the state glyph.
 * `r` is the emblem radius; `ink` overrides the colour on a bright flood.
 */
export function emblem(f: Frame, st: VState, s: Session | null | undefined, cx: number, cy: number, r: number, ink?: string): string {
	const style = STYLE[st];
	const color = ink ?? style.color;
	const sw = Math.max(2.5, r * 0.2);
	switch (st) {
		case 'working': {
			const sp = spinner(f);
			const dashed = s?.discoveredOnly === true;
			let out = circle(cx, cy, r, { stroke: color, sw, so: 0.2, dash: dashed ? `${n(r * 0.35)} ${n(r * 0.35)}` : undefined });
			const a0 = sp.index * 30;
			out += path(arcPath(cx, cy, r, a0, a0 + 110), { stroke: color, sw, so: sp.opacity, cap: 'round' });
			out += glyph(dashed ? 'sparkles' : activityGlyph(s), cx, cy, r * 1.05, color, 2.2);
			return out;
		}
		case 'idle':
			return (
				circle(cx, cy, r * 0.82, { stroke: color, sw: sw * 0.8, dash: s?.discoveredOnly ? `${n(r * 0.3)} ${n(r * 0.3)}` : undefined }) +
				circle(cx, cy, r * 0.22, { fill: color })
			);
		case 'starting':
			return circle(cx, cy, r * 0.82, { stroke: color, sw: sw * 0.8, dash: `${n(r * 0.26)} ${n(r * 0.26)}`, so: 0.8 });
		case 'empty':
			return circle(cx, cy, r * 0.82, { stroke: color, sw: sw * 0.7, dash: `${n(r * 0.2)} ${n(r * 0.3)}` });
		case 'ended':
			return glyph('stop', cx, cy, r * 1.5, color, 2);
		case 'turn_complete':
			// Solid disc: "your turn" reads as a filled badge, "ready" (acknowledged) as an outline.
			return circle(cx, cy, r * 0.98, { fill: color }) + glyph('check', cx, cy + r * 0.04, r * 1.3, ink ? color : C.ink, 3.2);
		default:
			return glyph(style.glyph, cx, cy, r * 2, color, st === 'done' || st === 'error_ack' ? 2 : 2.3);
	}
}

/**
 * Small state marker (overview, session row, strip): shape carries the state as well as colour.
 * idle: hollow circle, working: solid circle, permission: diamond, question: rounded square,
 * turn complete: thick ring with centre, error: triangle, ended: dash.
 */
export function marker(st: VState, cx: number, cy: number, r: number, opts: { dim?: boolean; selected?: boolean } = {}): string {
	const color = STYLE[st].color;
	const o = opts.dim ? 0.35 : 1;
	let s = '';
	if (opts.selected) s += circle(cx, cy, r + Math.max(2.5, r * 0.45), { stroke: C.white, sw: Math.max(1.5, r * 0.25) });
	switch (st) {
		case 'working':
		case 'starting':
			s += circle(cx, cy, r, { fill: color, fo: o * (st === 'starting' ? 0.5 : 1) });
			break;
		case 'permission':
			s += path(`M${n(cx)} ${n(cy - r * 1.25)}L${n(cx + r * 1.25)} ${n(cy)}L${n(cx)} ${n(cy + r * 1.25)}L${n(cx - r * 1.25)} ${n(cy)}z`, { fill: color, fo: o });
			break;
		case 'question':
			s += rect(cx - r * 0.95, cy - r * 0.95, r * 1.9, r * 1.9, r * 0.45, { fill: color, fo: o });
			break;
		case 'turn_complete':
		case 'done':
			s += circle(cx, cy, r * 0.8, { stroke: color, sw: r * 0.45, so: o * (st === 'done' ? 0.7 : 1) });
			if (st === 'turn_complete') s += circle(cx, cy, r * 0.25, { fill: color, fo: o });
			break;
		case 'error':
		case 'error_ack':
			s += path(`M${n(cx)} ${n(cy - r * 1.2)}L${n(cx + r * 1.2)} ${n(cy + r * 0.9)}L${n(cx - r * 1.2)} ${n(cy + r * 0.9)}z`, {
				fill: color,
				fo: o * (st === 'error_ack' ? 0.7 : 1),
			});
			break;
		case 'ended':
			s += rect(cx - r, cy - r * 0.25, r * 2, r * 0.5, r * 0.25, { fill: color, fo: o });
			break;
		default:
			s += circle(cx, cy, r * 0.78, { stroke: color, sw: Math.max(1.5, r * 0.35), so: o });
	}
	return s;
}

/** A small pill with uppercase caption. Anchored at its left (x) or right edge (anchor end). */
export function pill(
	x: number,
	y: number,
	label: string,
	color: string,
	/** `level`: fill strength 0..1 (default 0.14, an outlined pill); at 0.5 and above the text turns dark. */
	opts: { anchor?: 'start' | 'end'; level?: number; size?: number; h?: number } = {},
): { svg: string; width: number } {
	const size = opts.size ?? 11;
	const h = opts.h ?? size + 7;
	const w = Math.ceil(textWidth(label, size, 700) + size * 0.9);
	const left = opts.anchor === 'end' ? x - w : x;
	const level = Math.max(0, Math.min(1, opts.level ?? 0.14));
	const darkText = level >= 0.5;
	let s = rect(left, y, w, h, h / 2, { fill: color, fo: level, stroke: color, sw: 1.5, so: 0.8 });
	s += text(left + w / 2, y + h / 2 + size * 0.36, label, { size, weight: 700, fill: darkText ? C.ink : color, anchor: 'middle' });
	return { svg: s, width: w };
}

export interface Run {
	text: string;
	color: string;
	weight?: Weight;
}

/**
 * Two runs on one line, centred (or left-aligned) as a unit, e.g. tool name + clock.
 * The first run is truncated to make room for the second.
 */
export function twoRuns(x: number, y: number, maxW: number, size: number, a: Run, b: Run | null, anchor: 'middle' | 'start' = 'middle'): string {
	const gap = size * 0.45;
	const wb = b && b.text ? textWidth(b.text, size, b.weight ?? 600) : 0;
	const roomA = b && b.text ? maxW - wb - gap : maxW;
	const ta = a.text ? fitText(a.text, size, a.weight ?? 600, Math.max(0, roomA)) : '';
	const wa = ta ? textWidth(ta, size, a.weight ?? 600) : 0;
	const total = wa + (ta && wb ? gap : 0) + wb;
	const start = anchor === 'middle' ? x - total / 2 : x;
	let s = '';
	if (ta) s += text(start, y, ta, { size, weight: a.weight ?? 600, fill: a.color });
	if (b && b.text) s += text(start + total, y, b.text, { size, weight: b.weight ?? 600, fill: b.color, anchor: 'end' });
	return s;
}

/** Press acknowledgement overlay, fading out. */
export function feedbackOverlay(f: Frame, fb: Parameters<Frame['feedback']>[0], w: number, h: number, radius: number): string {
	const v = f.feedback(fb);
	if (!v) return '';
	const a = v.alpha;
	if (v.kind === 'press') {
		return rect(0, 0, w, h, 0, { fill: C.white, fo: 0.22 * a }) + rect(3, 3, w - 6, h - 6, radius, { stroke: C.white, sw: 6, so: a });
	}
	const color = v.kind === 'ok' ? C.green : C.red;
	const bx = w - 24;
	const by = 24;
	return (
		rect(0, 0, w, h, 0, { fill: color, fo: 0.25 * a }) +
		rect(3, 3, w - 6, h - 6, radius, { stroke: color, sw: 6, so: a }) +
		circle(bx, by, 15, { fill: color, fo: a, stroke: C.ink, sw: 2, so: a }) +
		glyph(v.kind === 'ok' ? 'check' : 'cross', bx, by, 20, C.ink, 3.2, a)
	);
}
