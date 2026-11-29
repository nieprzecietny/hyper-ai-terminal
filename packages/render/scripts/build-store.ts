/**
 * npm run build:store -w @hat/render
 *
 * Writes the Elgato Marketplace listing images into docs/store/images/ at the repository root
 * (committed, unlike dist/): app-icon.png, thumbnail.png and gallery-*.png. Every key and strip
 * segment in them is drawn by the real renderer; see scripts/store.ts.
 *
 * Also writes small copies into packages/render/dist/store-small/ to judge how the images
 * read at store-grid size (not committed).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toPng } from './raster';
import { storeImages } from './store';

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(here, '../../../docs/store/images');
const small = resolve(here, '../dist/store-small');
mkdirSync(out, { recursive: true });
mkdirSync(small, { recursive: true });

for (const img of storeImages()) {
	const png = toPng(img.svg);
	writeFileSync(join(out, img.file), png);
	// Store grids show thumbnails at roughly 400 px wide.
	writeFileSync(join(small, img.file), toPng(img.svg, img.width > 400 ? 400 / img.width : 96 / img.width));
	console.log(`wrote ${img.file} (${img.width} x ${img.height}, ${png.length} bytes)`);
}
