/**
 * Stream Deck + mock-up: 4 x 2 keys, the touch strip (four 200 x 100 segments) and four dials.
 * Preview only (uses clip paths, which the renderer itself never does).
 */
import { esc, place } from './raster';

export const DEVICE = {
	width: 880,
	height: 700,
	keyGap: 28,
	keyTop: 92,
	stripTop: 452,
	dialY: 618,
} as const;

export function deviceSvg(title: string, keys: string[], segments: string[]): string {
	const { width, height, keyGap, keyTop, stripTop, dialY } = DEVICE;
	const keysW = 4 * 144 + 3 * keyGap;
	const left = (width - keysW) / 2;
	let defs =
		`<linearGradient id="body" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2A2E34"/><stop offset="1" stop-color="#16181C"/></linearGradient>` +
		`<radialGradient id="dial" cx="0.4" cy="0.35" r="0.7"><stop offset="0" stop-color="#4A4F57"/><stop offset="1" stop-color="#1B1D21"/></radialGradient>`;
	let body = `<rect width="${width}" height="${height}" fill="#0E1013"/>`;
	body += `<text x="24" y="30" font-family="Segoe UI" font-size="17" font-weight="700" fill="#E6EAEE">${esc(title)}</text>`;
	body += `<rect x="14" y="48" width="${width - 28}" height="${height - 62}" rx="34" fill="url(#body)" stroke="#3A3F46" stroke-width="2"/>`;
	keys.slice(0, 8).forEach((svg, i) => {
		const x = left + (i % 4) * (144 + keyGap);
		const y = keyTop + Math.floor(i / 4) * (144 + keyGap);
		defs += `<clipPath id="k${i}"><rect x="${x}" y="${y}" width="144" height="144" rx="16"/></clipPath>`;
		body += `<rect x="${x - 5}" y="${y - 5}" width="154" height="154" rx="20" fill="#08090B"/>`;
		body += `<g clip-path="url(#k${i})">${place(svg, x, y, 144, 144)}</g>`;
	});
	const stripLeft = (width - 800) / 2;
	defs += `<clipPath id="strip"><rect x="${stripLeft}" y="${stripTop}" width="800" height="100" rx="10"/></clipPath>`;
	body += `<rect x="${stripLeft - 6}" y="${stripTop - 6}" width="812" height="112" rx="14" fill="#08090B"/>`;
	body += `<g clip-path="url(#strip)">`;
	segments.slice(0, 4).forEach((svg, i) => {
		body += place(svg, stripLeft + i * 200, stripTop, 200, 100);
	});
	body += `</g>`;
	for (let i = 0; i < 4; i++) {
		const cx = stripLeft + 100 + i * 200;
		body += `<circle cx="${cx}" cy="${dialY}" r="40" fill="url(#dial)" stroke="#0B0C0E" stroke-width="3"/>`;
		for (let k = 0; k < 24; k++) {
			const a = (k / 24) * Math.PI * 2;
			body += `<path d="M${cx + 36 * Math.cos(a)} ${dialY + 36 * Math.sin(a)}L${cx + 40 * Math.cos(a)} ${dialY + 40 * Math.sin(a)}" stroke="#2B2E33" stroke-width="2"/>`;
		}
	}
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs>${defs}</defs>${body}</svg>`;
}
