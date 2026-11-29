/**
 * The strip-wide attention effect. All four segments receive the same StripState and draw their
 * 200 px slice of one 800 px wide animation, using the absolute clock and `column * 200` as the
 * offset, so the slices line up into a single band.
 *
 *   permission     amber hazard tape on both edges marching right + a bright sweep crossing the strip
 *   question       violet dotted edges drifting right + a slower sweep
 *   turn_complete  green edges, slow faint sweep
 *   error          red edges, double flash in unison
 */
import type { StripState } from '@hat/protocol';
import type { Frame } from './frame';
import { STYLE } from './looks';
import { circle, linearGradient, n, path, rect } from './svg';
import { S } from './theme';

export const STRIP_WIDTH = 800;
const W = S.w;
const H = S.h;

export interface StripLayers {
	defs: string;
	/** Drawn behind the segment content. */
	under: string;
	/** Drawn over the segment content (edges only). */
	over: string;
}

const EMPTY: StripLayers = { defs: '', under: '', over: '' };

function colorOf(reason: string): string {
	switch (reason) {
		case 'permission':
			return STYLE.permission.color;
		case 'question':
			return STYLE.question.color;
		case 'turn_complete':
			return STYLE.turn_complete.color;
		default:
			return STYLE.error.color;
	}
}

/** Soft vertical glow travelling across the whole strip; this segment draws its part. */
function sweep(f: Frame, column: number, color: string, periodFrames: number, peak: number): { defs: string; under: string } {
	const width = 150;
	const travel = STRIP_WIDTH + width * 2;
	// Left edge of the glow in this segment's coordinates at frame t.
	const at = (t: number) => ((((t % periodFrames) + periodFrames) % periodFrames) / periodFrames) * travel - width - column * W;
	const visible = (x0: number) => Math.min(W, x0 + width) > Math.max(0, x0);
	const t = Math.floor(f.now / 100);
	const x0 = at(t);
	if (!visible(x0)) {
		// Nothing to draw here now: the image next changes when the glow enters this segment.
		for (let k = 1; k <= periodFrames; k++) {
			if (visible(at(t + k))) {
				f.changeAt((t + k) * 100);
				break;
			}
		}
		return { defs: '', under: '' };
	}
	f.changeAt((t + 1) * 100);
	const x1 = x0 + width;
	const left = Math.max(0, x0);
	const right = Math.min(W, x1);
	const defs = linearGradient(
		'sweep',
		[
			[0, color, 0],
			[0.5, color, peak],
			[1, color, 0],
		],
		x0,
		0,
		x1,
		0,
		true,
	);
	return { defs, under: rect(left, 0, right - left, H, 0, { fill: 'url(#sweep)' }) };
}

/** Hazard stripes on one edge band, marching right by `offset` px (global coordinates). */
function hazard(column: number, y: number, h: number, color: string, offset: number, flipped: boolean): string {
	const period = 24;
	const stripe = 12;
	const slant = h;
	let d = '';
	const g0 = column * W;
	const first = Math.floor((g0 - period - offset) / period) * period + offset;
	for (let gx = first; gx < g0 + W + period; gx += period) {
		const x = gx - g0;
		const top = flipped ? y + h : y;
		const bot = flipped ? y : y + h;
		d += `M${n(x)} ${n(top)}L${n(x + stripe)} ${n(top)}L${n(x + stripe - slant)} ${n(bot)}L${n(x - slant)} ${n(bot)}z`;
	}
	return path(d, { fill: color });
}

function dots(column: number, y: number, h: number, color: string, offset: number): string {
	const period = 24;
	const g0 = column * W;
	let s = '';
	const first = Math.floor((g0 - period - offset) / period) * period + offset;
	for (let gx = first; gx < g0 + W + period; gx += period) {
		const x = gx - g0 + period / 2;
		if (x < -4 || x > W + 4) continue;
		s += circle(x, y + h / 2, h * 0.42, { fill: color });
	}
	return s;
}

export function stripLayers(f: Frame, strip: StripState | null | undefined, columnIn: number): StripLayers {
	const att = strip?.attention;
	if (!att) return EMPTY;
	const column = Number.isFinite(columnIn) ? Math.max(0, Math.min(3, Math.floor(columnIn))) : 0;
	const reason = att.reason;
	const color = colorOf(reason);
	const e = f.intensity === 'calm' ? 3 : f.intensity === 'intense' ? 7 : S.edge;
	const edges = (fill: string, fo: number) => rect(0, 0, W, e, 0, { fill, fo }) + rect(0, H - e, W, e, 0, { fill, fo });

	if (f.motion === 'off') return { defs: '', under: '', over: edges(color, reason === 'turn_complete' ? 0.6 : 0.9) };
	if (f.motion === 'reduced') {
		const fo = f.seq([0.35, 0.5, 0.65, 0.8, 0.8, 0.65, 0.5, 0.35], 250);
		return { defs: '', under: '', over: edges(color, reason === 'turn_complete' ? fo * 0.7 : fo) };
	}

	const peakScale = f.intensity === 'calm' ? 0.6 : f.intensity === 'intense' ? 1.4 : 1;
	switch (reason) {
		case 'permission': {
			const t = f.tick(100);
			const speed = f.intensity === 'intense' ? 8 : f.intensity === 'calm' ? 4 : 6;
			const offset = (t * speed) % 24;
			const sw = sweep(f, column, color, f.intensity === 'intense' ? 16 : 24, 0.26 * peakScale);
			const over =
				edges(color, 0.3) + hazard(column, 0, e, color, offset, false) + hazard(column, H - e, e, color, offset, true);
			return { defs: sw.defs, under: sw.under, over };
		}
		case 'question': {
			const t = f.tick(100);
			const offset = (t * 3) % 24;
			const sw = sweep(f, column, color, 36, 0.2 * peakScale);
			const over = edges(color, 0.25) + dots(column, 0, e, color, offset) + dots(column, H - e, e, color, offset);
			return { defs: sw.defs, under: sw.under, over };
		}
		case 'turn_complete': {
			const sw = sweep(f, column, color, 50, 0.12 * peakScale);
			return { defs: sw.defs, under: sw.under, over: edges(color, 0.55) };
		}
		default: {
			const hi = f.intensity === 'calm' ? 0.6 : 1;
			const seq: number[] = [hi, 0.2, hi, 0.2];
			while (seq.length < (f.intensity === 'intense' ? 10 : 16)) seq.push(0.2);
			return { defs: '', under: '', over: edges(color, f.seq(seq, 100)) };
		}
	}
}
