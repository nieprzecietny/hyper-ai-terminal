/**
 * Dev-only helpers: rasterize SVG with resvg and compose several renderer documents into one
 * sheet (ids are renamed per cell so gradients do not collide).
 */
import { Resvg } from '@resvg/resvg-js';

const OPTIONS = {
	font: { loadSystemFonts: true, defaultFontFamily: 'Segoe UI', sansSerifFamily: 'Segoe UI' },
	logLevel: 'off' as const,
};

export function toPng(svg: string, zoom = 1): Buffer {
	const r = new Resvg(svg, { ...OPTIONS, fitTo: zoom === 1 ? { mode: 'original' } : { mode: 'zoom', value: zoom } });
	return r.render().asPng();
}

export function rasterSize(svg: string): { width: number; height: number } {
	const r = new Resvg(svg, OPTIONS);
	return { width: r.width, height: r.height };
}

let cellSeq = 0;

/** Re-ids a renderer document and places it at (x, y) inside a larger SVG. */
export function place(svg: string, x: number, y: number, w: number, h: number): string {
	const p = `c${++cellSeq}_`;
	const body = svg
		.replace(/^<svg[^>]*>/, '')
		.replace(/<\/svg>$/, '')
		.replace(/id="([^"]+)"/g, `id="${p}$1"`)
		.replace(/url\(#([^)]+)\)/g, `url(#${p}$1)`);
	const vb = /viewBox="([^"]+)"/.exec(svg)?.[1] ?? `0 0 ${w} ${h}`;
	return `<svg x="${x}" y="${y}" width="${w}" height="${h}" viewBox="${vb}">${body}</svg>`;
}

export function esc(s: string): string {
	return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function label(x: number, y: number, s: string, size = 12, fill = '#8A96A3', anchor = 'start', weight = 400): string {
	return `<text x="${x}" y="${y}" font-family="Segoe UI" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${esc(s)}</text>`;
}

export function sheet(width: number, height: number, body: string, bg = '#1E2227'): string {
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="${bg}"/>${body}</svg>`;
}
