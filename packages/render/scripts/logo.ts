/**
 * The product logo: the "working" ring around a terminal prompt, with the four attention
 * markers below it. Drawn on a 512 x 512 canvas. Shared by build-assets and build-store.
 */
import { marker } from '../src/parts';
import { arcPath, circle, doc, linearGradient, path, rect } from '../src/svg';
import { C } from '../src/theme';

export interface LogoOptions {
	/** Fill the whole square (store app icon) instead of a rounded tile on transparent. */
	fullBleed?: boolean;
}

/** Logo body in 512-unit coordinates, plus the defs it needs (ids prefixed with `p`). */
export function logoParts(p = 'logo', opts: LogoOptions = {}): { defs: string; body: string } {
	const defs =
		linearGradient(`${p}face`, [
			[0, '#1B2430'],
			[1, '#090C10'],
		]) +
		linearGradient(`${p}arc`, [
			[0, C.cyan],
			[1, '#7AE8FF'],
		], 0, 0, 1, 1);
	let body = opts.fullBleed
		? rect(0, 0, 512, 512, 0, { fill: `url(#${p}face)` })
		: rect(16, 16, 480, 480, 112, { fill: `url(#${p}face)`, stroke: '#2C3846', sw: 4 });
	const cx = 256;
	const cy = 218;
	body += circle(cx, cy, 128, { stroke: C.cyan, sw: 26, so: 0.16 });
	body += path(arcPath(cx, cy, 128, -40, 120), { stroke: `url(#${p}arc)`, sw: 26, cap: 'round' });
	body += path('M196 168l64 50-64 50', { stroke: C.white, sw: 30, cap: 'round', join: 'round' });
	body += path('M284 280h56', { stroke: C.white, sw: 30, cap: 'round' });
	const y = 418;
	body += marker('working', 166, y, 16);
	body += marker('permission', 226, y, 16);
	body += marker('question', 286, y, 16);
	body += marker('turn_complete', 346, y, 16);
	return { defs, body };
}

export function logoSvg(opts: LogoOptions = {}): string {
	const { defs, body } = logoParts('logo', opts);
	return doc(512, 512, defs, body);
}
