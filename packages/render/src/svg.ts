/**
 * Minimal SVG string builders. Only a conservative subset: rect, circle, path, text, g with
 * transform, linear/radial gradients, fill/stroke opacity. No CSS, filters, masks or clip paths.
 */
import { escapeXml, type Weight } from './text';
import { FONT } from './theme';

/** Formats a number compactly and deterministically (2 decimals max). */
export function n(v: number): string {
	const r = Math.round(v * 100) / 100;
	return Object.is(r, -0) ? '0' : String(r);
}

export function doc(width: number, height: number, defs: string, body: string): string {
	return (
		`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
		(defs ? `<defs>${defs}</defs>` : '') +
		body +
		`</svg>`
	);
}

export interface Paint {
	fill?: string;
	/** fill-opacity, 0..1 */
	fo?: number;
	stroke?: string;
	sw?: number;
	/** stroke-opacity, 0..1 */
	so?: number;
	dash?: string;
	cap?: 'round' | 'butt' | 'square';
	join?: 'round' | 'miter' | 'bevel';
}

function paint(p: Paint): string {
	let s = ` fill="${p.fill ?? 'none'}"`;
	if (p.fo !== undefined && p.fo < 1) s += ` fill-opacity="${n(p.fo)}"`;
	if (p.stroke) {
		s += ` stroke="${p.stroke}" stroke-width="${n(p.sw ?? 1)}"`;
		if (p.so !== undefined && p.so < 1) s += ` stroke-opacity="${n(p.so)}"`;
		if (p.dash) s += ` stroke-dasharray="${p.dash}"`;
		if (p.cap) s += ` stroke-linecap="${p.cap}"`;
		if (p.join) s += ` stroke-linejoin="${p.join}"`;
	}
	return s;
}

export function rect(x: number, y: number, w: number, h: number, rx: number, p: Paint): string {
	if (w <= 0 || h <= 0) return '';
	return `<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}"${rx > 0 ? ` rx="${n(rx)}"` : ''}${paint(p)}/>`;
}

export function circle(cx: number, cy: number, r: number, p: Paint): string {
	return `<circle cx="${n(cx)}" cy="${n(cy)}" r="${n(r)}"${paint(p)}/>`;
}

export function path(d: string, p: Paint): string {
	return `<path d="${d}"${paint(p)}/>`;
}

export function line(x1: number, y1: number, x2: number, y2: number, p: Paint): string {
	return `<path d="M${n(x1)} ${n(y1)}L${n(x2)} ${n(y2)}"${paint(p)}/>`;
}

/** Arc path along a circle from angle a0 to a1 (degrees, 0 = 12 o'clock, clockwise). */
export function arcPath(cx: number, cy: number, r: number, a0: number, a1: number): string {
	const rad = (a: number) => ((a - 90) * Math.PI) / 180;
	const x0 = cx + r * Math.cos(rad(a0));
	const y0 = cy + r * Math.sin(rad(a0));
	const x1 = cx + r * Math.cos(rad(a1));
	const y1 = cy + r * Math.sin(rad(a1));
	const large = a1 - a0 > 180 ? 1 : 0;
	return `M${n(x0)} ${n(y0)}A${n(r)} ${n(r)} 0 ${large} 1 ${n(x1)} ${n(y1)}`;
}

export interface TextStyle {
	size: number;
	weight?: Weight;
	fill: string;
	anchor?: 'start' | 'middle' | 'end';
	opacity?: number;
}

/** `content` is raw (unescaped) text that has already been sanitized and fitted. */
export function text(x: number, y: number, content: string, st: TextStyle): string {
	if (content === '') return '';
	const anchor = st.anchor && st.anchor !== 'start' ? ` text-anchor="${st.anchor}"` : '';
	const op = st.opacity !== undefined && st.opacity < 1 ? ` fill-opacity="${n(st.opacity)}"` : '';
	return (
		`<text x="${n(x)}" y="${n(y)}" font-family="${FONT}" font-size="${n(st.size)}" font-weight="${st.weight ?? 400}"` +
		` fill="${st.fill}"${op}${anchor}>${escapeXml(content)}</text>`
	);
}

export function group(body: string, transform?: string, opacity?: number): string {
	if (body === '') return '';
	const t = transform ? ` transform="${transform}"` : '';
	const o = opacity !== undefined && opacity < 1 ? ` opacity="${n(opacity)}"` : '';
	return t || o ? `<g${t}${o}>${body}</g>` : body;
}

export function linearGradient(id: string, stops: Array<[number, string, number?]>, x1 = 0, y1 = 0, x2 = 0, y2 = 1, userSpace = false): string {
	const units = userSpace ? ' gradientUnits="userSpaceOnUse"' : '';
	return (
		`<linearGradient id="${id}" x1="${n(x1)}" y1="${n(y1)}" x2="${n(x2)}" y2="${n(y2)}"${units}>` +
		stops
			.map(([o, c, a]) => `<stop offset="${n(o)}" stop-color="${c}"${a !== undefined && a < 1 ? ` stop-opacity="${n(a)}"` : ''}/>`)
			.join('') +
		`</linearGradient>`
	);
}

export function radialGradient(id: string, stops: Array<[number, string, number?]>, cx = 0.5, cy = 0.5, r = 0.5): string {
	return (
		`<radialGradient id="${id}" cx="${n(cx)}" cy="${n(cy)}" r="${n(r)}">` +
		stops
			.map(([o, c, a]) => `<stop offset="${n(o)}" stop-color="${c}"${a !== undefined && a < 1 ? ` stop-opacity="${n(a)}"` : ''}/>`)
			.join('') +
		`</radialGradient>`
	);
}

/** Mixes two hex colours: t = 0 gives a, t = 1 gives b. */
export function mix(a: string, b: string, t: number): string {
	const pa = parseInt(a.slice(1), 16);
	const pb = parseInt(b.slice(1), 16);
	const ch = (p: number, s: number) => (p >> s) & 255;
	const m = (s: number) => Math.round(ch(pa, s) + (ch(pb, s) - ch(pa, s)) * t);
	return '#' + ((1 << 24) | (m(16) << 16) | (m(8) << 8) | m(0)).toString(16).slice(1).toUpperCase();
}
