/**
 * npm run build:assets -w @hat/render
 *
 * Writes the static assets of docs/ARCHITECTURE.md section 5.3 into dist/assets/:
 *   plugin/marketplace.png (256), plugin/marketplace@2x.png (512), plugin/category.svg (28, white)
 *   actions/<id>/icon.svg     20 x 20, white on transparent, every action
 *   actions/<id>/key.svg      144 x 144 default key image, key actions
 *   actions/<id>/encoder.svg  72 x 72 dial icon, dial actions
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTION_IDS, DIAL_ACTION_IDS, KEY_ACTION_IDS, type ActionId, type KeyView, type RenderContext } from '@hat/protocol';
import { glyph, type GlyphName } from '../src/glyphs';
import { renderKey } from '../src/index';
import { marker } from '../src/parts';
import { arcPath, circle, doc, linearGradient, path, rect } from '../src/svg';
import { C } from '../src/theme';
import { toPng } from './raster';

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(here, '../dist/assets');
rmSync(out, { recursive: true, force: true });

function put(rel: string, data: string | Buffer): void {
	const file = join(out, rel);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, data);
	console.log('wrote', rel);
}

const GLYPH: Record<ActionId, GlyphName> = {
	'session-slot': 'terminal',
	'next-attention': 'shield-alert',
	approve: 'check',
	deny: 'cross',
	interrupt: 'stop',
	'push-to-talk': 'mic',
	'cycle-mode': 'shield',
	'send-prompt': 'chat',
	'send-keys': 'keyboard',
	'new-session': 'plus',
	'terminal-nav': 'arrow-right',
	overview: 'grid',
	usage: 'gauge',
	'session-dial': 'terminal',
	'terminal-dial': 'window',
	'answer-dial': 'question',
	'activity-dial': 'list',
};

/** Default key images: the idle look of each action, drawn by the renderer itself. */
const DEFAULT_KEY: Record<(typeof KEY_ACTION_IDS)[number], KeyView> = {
	'session-slot': { kind: 'session', slot: 0, session: null, selected: false },
	'next-attention': { kind: 'attention', waiting: [] },
	approve: { kind: 'approve', scope: 'once', target: null, armed: false },
	deny: { kind: 'deny', target: null, armed: false },
	interrupt: { kind: 'interrupt', target: null, armed: false },
	'push-to-talk': { kind: 'voice', target: null, state: 'idle', since: null, provider: 'agent-native' },
	'cycle-mode': { kind: 'mode', target: null },
	'send-prompt': { kind: 'prompt', label: 'Prompt', icon: 'chat', target: null },
	'send-keys': { kind: 'keys', label: 'Keys', keys: ['ctrl+o'], icon: null },
	'new-session': { kind: 'new-session', label: 'New session' },
	'terminal-nav': { kind: 'nav', direction: 'tab-next' },
	overview: { kind: 'overview', sessions: [], selectedId: null },
	usage: { kind: 'usage', target: null },
};

const STATIC: RenderContext = { now: 0, motion: 'off', intensity: 'normal' };

/** White glyph on transparent, square. */
function whiteIcon(size: number, g: GlyphName, weight: number): string {
	return doc(size, size, '', glyph(g, size / 2, size / 2, size * 0.9, C.white, weight));
}

/** Plugin logo at 512 x 512: the working ring around a terminal prompt, with the four state markers. */
function logo(): string {
	const s = 512;
	const defs =
		linearGradient('face', [
			[0, '#1B2430'],
			[1, '#090C10'],
		]) +
		linearGradient('arc', [
			[0, C.cyan],
			[1, '#7AE8FF'],
		], 0, 0, 1, 1);
	let body = rect(16, 16, s - 32, s - 32, 112, { fill: 'url(#face)', stroke: '#2C3846', sw: 4 });
	const cx = 256;
	const cy = 218;
	body += circle(cx, cy, 128, { stroke: C.cyan, sw: 26, so: 0.16 });
	body += path(arcPath(cx, cy, 128, -40, 120), { stroke: 'url(#arc)', sw: 26, cap: 'round' });
	// Terminal prompt ">_".
	body += path('M196 168l64 50-64 50', { stroke: C.white, sw: 30, cap: 'round', join: 'round' });
	body += path('M284 280h56', { stroke: C.white, sw: 30, cap: 'round' });
	// State markers: working, permission, question, your turn.
	const y = 418;
	const xs = [166, 226, 286, 346];
	body += marker('working', xs[0]!, y, 16);
	body += marker('permission', xs[1]!, y, 16);
	body += marker('question', xs[2]!, y, 16);
	body += marker('turn_complete', xs[3]!, y, 16);
	return doc(s, s, defs, body);
}

// Plugin.
const logoSvg = logo();
put('plugin/marketplace.png', toPng(logoSvg, 0.5));
put('plugin/marketplace@2x.png', toPng(logoSvg, 1));
put(
	'plugin/category.svg',
	doc(
		28,
		28,
		'',
		circle(14, 14, 11.5, { stroke: C.white, sw: 2.4, so: 0.45 }) +
			path(arcPath(14, 14, 11.5, -40, 120), { stroke: C.white, sw: 2.4, cap: 'round' }) +
			path('M10.5 10l4.5 4-4.5 4', { stroke: C.white, sw: 2.4, cap: 'round', join: 'round' }),
	),
);

// Actions.
for (const id of ACTION_IDS) {
	put(`actions/${id}/icon.svg`, whiteIcon(20, GLYPH[id], 2));
}
for (const id of KEY_ACTION_IDS) {
	put(`actions/${id}/key.svg`, renderKey(DEFAULT_KEY[id], STATIC).svg);
}
for (const id of DIAL_ACTION_IDS) {
	put(`actions/${id}/encoder.svg`, whiteIcon(72, GLYPH[id], 1.8));
}
console.log(`assets in ${out}`);
