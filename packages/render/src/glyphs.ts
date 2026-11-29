/**
 * Glyph set, drawn on a 24x24 grid with round-capped strokes (2 units) and a few filled parts.
 * Covers every ICON_NAMES entry of the protocol plus internal state glyphs.
 */
import type { IconName } from '@hat/protocol';
import { n } from './svg';

interface Part {
	d: string;
	/** Filled instead of stroked. */
	fill?: boolean;
	/** Stroke width override in grid units. */
	sw?: number;
}

export type GlyphName =
	| IconName
	| 'alert'
	| 'shield-alert'
	| 'check-circle'
	| 'check-double'
	| 'mic-off'
	| 'pencil'
	| 'window'
	| 'search'
	| 'ring'
	| 'gauge'
	| 'grid';

const dot = (cx: number, cy: number, r: number): Part => ({
	d: `M${n(cx - r)} ${n(cy)}a${n(r)} ${n(r)} 0 1 0 ${n(2 * r)} 0a${n(r)} ${n(r)} 0 1 0 ${n(-2 * r)} 0z`,
	fill: true,
});
const ringPath = (cx: number, cy: number, r: number) =>
	`M${n(cx - r)} ${n(cy)}a${n(r)} ${n(r)} 0 1 0 ${n(2 * r)} 0a${n(r)} ${n(r)} 0 1 0 ${n(-2 * r)} 0z`;

function gearPath(): string {
	const teeth = 8;
	const rOut = 10.2;
	const rIn = 7.7;
	const pts: Array<[number, number]> = [];
	for (let i = 0; i < teeth; i++) {
		const a = (i / teeth) * Math.PI * 2;
		const step = (Math.PI * 2) / teeth;
		const ang = [a - step * 0.5, a - step * 0.22, a - step * 0.14, a + step * 0.14, a + step * 0.22];
		const rad = [rIn, rIn, rOut, rOut, rIn];
		for (let k = 0; k < ang.length; k++) {
			pts.push([12 + (rad[k] as number) * Math.cos(ang[k] as number), 12 + (rad[k] as number) * Math.sin(ang[k] as number)]);
		}
	}
	return 'M' + pts.map(([x, y]) => `${n(x)} ${n(y)}`).join('L') + 'z';
}

const GLYPHS: Record<GlyphName, Part[]> = {
	play: [{ d: 'M8 5.2v13.6L19 12z', fill: true }, { d: 'M8 5.2v13.6L19 12z' }],
	stop: [{ d: 'M8 5.5h8a2.5 2.5 0 0 1 2.5 2.5v8a2.5 2.5 0 0 1-2.5 2.5H8A2.5 2.5 0 0 1 5.5 16V8A2.5 2.5 0 0 1 8 5.5z', fill: true }],
	check: [{ d: 'M4.5 12.5l5 5L19.5 7' }],
	cross: [{ d: 'M6.5 6.5l11 11M17.5 6.5l-11 11' }],
	mic: [
		{ d: 'M12 3a3.2 3.2 0 0 0-3.2 3.2v5.6a3.2 3.2 0 0 0 6.4 0V6.2A3.2 3.2 0 0 0 12 3z' },
		{ d: 'M5.5 11.2a6.5 6.5 0 0 0 13 0M12 17.8V21' },
	],
	bolt: [{ d: 'M13.5 2.5L5 13.5h6.5L10.5 21.5 19 10.5h-6.5z' }],
	broom: [
		{ d: 'M20.5 3.5l-7 7' },
		{ d: 'M9.5 9.5l5 5' },
		{ d: 'M11.2 11.2c-3.4.4-5.8 2.6-7.2 8.8 6.2-1.4 8.4-3.8 8.8-7.2' },
		{ d: 'M7.5 15.5l1.8 1.8' },
	],
	compress: [{ d: 'M8 3.5l4 4 4-4M8 20.5l4-4 4 4M4 12h16' }],
	terminal: [
		{ d: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z' },
		{ d: 'M7 9l3 3-3 3M12.5 15.5H17' },
	],
	plus: [{ d: 'M12 5v14M5 12h14' }],
	'arrow-left': [{ d: 'M19.5 12H5M11 5.5L4.5 12l6.5 6.5' }],
	'arrow-right': [{ d: 'M4.5 12H19M13 5.5l6.5 6.5-6.5 6.5' }],
	eye: [{ d: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z' }, { d: ringPath(12, 12, 3) }],
	list: [{ d: 'M9.5 6h11M9.5 12h11M9.5 18h11' }, dot(4.6, 6, 1.5), dot(4.6, 12, 1.5), dot(4.6, 18, 1.5)],
	gear: [{ d: gearPath() }, { d: ringPath(12, 12, 3.2) }],
	chat: [{ d: 'M5 4.5h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-8l-5 4v-4H5a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2z' }],
	rewind: [
		{ d: 'M11.5 6v12L3 12z', fill: true },
		{ d: 'M20.5 6v12L12 12z', fill: true },
		{ d: 'M11.5 6v12L3 12zM20.5 6v12L12 12z' },
	],
	question: [{ d: ringPath(12, 12, 9.5) }, { d: 'M9.2 9.3a2.9 2.9 0 0 1 5.6 1c0 2-2.8 2.6-2.8 4.4' }, dot(12, 17.6, 1.35)],
	shield: [{ d: 'M12 2.8l7.6 2.9v5.8c0 4.8-3.2 8.5-7.6 9.9-4.4-1.4-7.6-5.1-7.6-9.9V5.7z' }],
	sparkles: [
		{ d: 'M10 3l1.9 5.6L17.5 10.5l-5.6 1.9L10 18l-1.9-5.6L2.5 10.5l5.6-1.9z' },
		{ d: 'M18.5 14.5l.9 2.6 2.6.9-2.6.9-.9 2.6-.9-2.6-2.6-.9 2.6-.9z', fill: true },
	],
	keyboard: [
		{ d: 'M4 6h16a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z' },
		{ d: 'M8 14.5h8' },
		dot(6.2, 10, 1.1),
		dot(9.4, 10, 1.1),
		dot(12.6, 10, 1.1),
		dot(15.8, 10, 1.1),
		dot(18, 14.5, 1.1),
		dot(6, 14.5, 1.1),
	],
	alert: [{ d: 'M12 3.2L21.5 20H2.5z' }, { d: 'M12 9.5v4.8' }, dot(12, 17.2, 1.35)],
	'shield-alert': [
		{ d: 'M12 2.8l7.6 2.9v5.8c0 4.8-3.2 8.5-7.6 9.9-4.4-1.4-7.6-5.1-7.6-9.9V5.7z' },
		{ d: 'M12 7.8v5.2' },
		dot(12, 16.2, 1.35),
	],
	'check-circle': [{ d: ringPath(12, 12, 9.5) }, { d: 'M7.5 12.3l3.1 3.1 5.9-6.2' }],
	'check-double': [{ d: 'M2 12.5l4.5 4.5L15 8M10.5 16l1 1L21 7.5' }],
	'mic-off': [
		{ d: 'M12 3a3.2 3.2 0 0 0-3.2 3.2v5.6a3.2 3.2 0 0 0 6.4 0V6.2A3.2 3.2 0 0 0 12 3z' },
		{ d: 'M5.5 11.2a6.5 6.5 0 0 0 13 0M12 17.8V21' },
		{ d: 'M3.5 3.5l17 17' },
	],
	pencil: [{ d: 'M15.5 4.5l4 4L8.5 19.5 3.5 20.5l1-5z' }, { d: 'M13 7l4 4' }],
	window: [{ d: 'M4.5 4h15a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z' }, { d: 'M2.5 8.5h19' }],
	search: [{ d: ringPath(10.5, 10.5, 6.5) }, { d: 'M15.5 15.5l5 5' }],
	ring: [{ d: ringPath(12, 12, 9) }],
	gauge: [{ d: 'M4.2 17.5a8.8 8.8 0 1 1 15.6 0' }, { d: 'M12 14l4.2-4.6' }, dot(12, 14, 1.6)],
	grid: [
		{ d: 'M5 4h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM15 4h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM5 14h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1zM15 14h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1z' },
	],
};

export const GLYPH_NAMES = Object.keys(GLYPHS) as GlyphName[];

const cache = new Map<string, string>();

/**
 * A glyph centred on (cx, cy) with the given box size in px.
 * `weight` is the stroke width in grid units (default 2).
 */
export function glyph(name: GlyphName, cx: number, cy: number, size: number, color: string, weight = 2, opacity = 1): string {
	const key = `${name}|${cx}|${cy}|${size}|${color}|${weight}|${opacity}`;
	const hit = cache.get(key);
	if (hit !== undefined) return hit;
	const parts = GLYPHS[name] ?? GLYPHS.ring;
	const s = size / 24;
	const op = opacity < 1 ? ` opacity="${n(opacity)}"` : '';
	let body = '';
	for (const p of parts) {
		body += p.fill
			? `<path d="${p.d}" fill="${color}"/>`
			: `<path d="${p.d}" fill="none" stroke="${color}" stroke-width="${n(p.sw ?? weight)}" stroke-linecap="round" stroke-linejoin="round"/>`;
	}
	const out = `<g transform="translate(${n(cx - size / 2)} ${n(cy - size / 2)}) scale(${n(s)})"${op}>${body}</g>`;
	if (cache.size > 2000) cache.clear();
	cache.set(key, out);
	return out;
}

export function isGlyphName(name: unknown): name is GlyphName {
	return typeof name === 'string' && Object.prototype.hasOwnProperty.call(GLYPHS, name);
}
