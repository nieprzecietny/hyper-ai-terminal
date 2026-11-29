import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ICON_SIZE, STORE_H, STORE_W, storeImages } from '../scripts/store';

const here = dirname(fileURLToPath(import.meta.url));
const dir = resolve(here, '../../../docs/store/images');
const images = storeImages();

const EXPECTED: Record<string, [number, number]> = {
	'app-icon.png': [288, 288],
	'thumbnail.png': [1920, 960],
	'gallery-1-layout.png': [1920, 960],
	'gallery-2-states.png': [1920, 960],
	'gallery-3-answer.png': [1920, 960],
	'gallery-4-strip.png': [1920, 960],
};

/** Width and height from the PNG IHDR chunk, and whether the file is an animated PNG. */
function pngInfo(buf: Buffer): { width: number; height: number; animated: boolean } {
	expect(buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
	expect(buf.toString('latin1', 12, 16)).toBe('IHDR');
	return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), animated: buf.includes(Buffer.from('acTL', 'latin1')) };
}

/** Every text run in a composed image, including those inside the renderer's key and strip images. */
function texts(svg: string): string[] {
	return [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) =>
		(m[1] as string).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'"),
	);
}

describe('Marketplace listing images', () => {
	it('has exactly the expected files, sizes and composition sizes', () => {
		expect(images.map((i) => i.file).sort()).toEqual(Object.keys(EXPECTED).sort());
		for (const img of images) {
			const [w, h] = EXPECTED[img.file]!;
			expect([img.width, img.height], img.file).toEqual([w, h]);
			expect(img.svg.startsWith(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"`), img.file).toBe(true);
		}
		expect([STORE_W, STORE_H, ICON_SIZE]).toEqual([1920, 960, 288]);
	});

	it('the committed PNGs in docs/store/images have the exact pixel dimensions and are static', () => {
		for (const [file, [w, h]] of Object.entries(EXPECTED)) {
			const path = join(dir, file);
			expect(existsSync(path), `${file} missing: run npm run build:store -w @hat/render`).toBe(true);
			const info = pngInfo(readFileSync(path));
			expect([info.width, info.height], file).toEqual([w, h]);
			expect(info.animated, file).toBe(false);
		}
	});

	it('follows the listing text rules', () => {
		// Brand spelling, no links, no "Official", no third-party names other than "Claude Code".
		const forbidden = [
			/Stream Deck\+/,
			/StreamDeck/i,
			/touch ?screen/i,
			/\bofficial\b/i,
			/https?:|www\.|\.com\b|github/i,
			/elgato|anthropic/i,
			/windows|powershell|microsoft/i,
			/\bnpm\b|\bgit\b|redis|sqlite/i,
		];
		for (const img of images) {
			for (const t of texts(img.svg)) {
				for (const re of forbidden) expect(t, `${img.file}: "${t}"`).not.toMatch(re);
				// "Claude" only as part of "Claude Code".
				if (/claude/i.test(t)) expect(t, img.file).toMatch(/Claude Code/);
				// English only: Latin script and common punctuation.
				expect(t, img.file).toMatch(/^[\x20-\x7E\u2019\u2026\u00B7]*$/);
			}
		}
	});

	it('draws no hardware: no external images and nothing but renderer output plus labels', () => {
		for (const img of images) {
			expect(img.svg, img.file).not.toMatch(/<image\b|href=/);
		}
	});
});
