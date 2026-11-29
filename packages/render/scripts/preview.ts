/**
 * npm run preview -w @hat/render
 *
 * Writes into dist/preview/:
 *   sheet-keys.png, sheet-segments.png     every view kind and state (one frame)
 *   sheet-motion.png                       attention states across motion and intensity settings
 *   frames-keys.png                        frame strips (100 ms apart) of every animated key
 *   frames-segments.png                    frame strips of animated segments
 *   strip-<reason>.png                     the whole strip (four segments) over time, per attention reason
 *   device-<scenario>.png                  whole Stream Deck + mock-ups
 *   index.html                             live gallery (self-contained, open from the file system)
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { KeyView, RenderContext, SegmentView } from '@hat/protocol';
import { createRenderer } from '../src/index';
import { buildFixtures, STRIPS, sessionStates, type Case } from '../test/fixtures';
import { deviceSvg } from './device';
import { label, place, sheet, toPng } from './raster';

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(here, '../dist/preview');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const r = createRenderer();
/** A fixed instant on a 1 s boundary, so previews are reproducible. Frame 0 of every cycle. */
const T = 1_800_000_000_000;
const fx = buildFixtures(T);
const CTX: RenderContext = { now: T, motion: 'full', intensity: 'normal' };

function write(name: string, svg: string, zoom = 1): void {
	writeFileSync(join(out, name), toPng(svg, zoom));
	console.log('wrote', name);
}

// ---------------------------------------------------------------------------
// Contact sheets
// ---------------------------------------------------------------------------

function contact<V>(cases: Case<V>[], w: number, h: number, cols: number, render: (v: V) => string, title: string): string {
	const gx = 18;
	const gy = 44;
	const cw = w + gx;
	const ch = h + gy;
	const rows = Math.ceil(cases.length / cols);
	const width = cols * cw + gx;
	const height = rows * ch + 56;
	let body = label(gx, 32, title, 18, '#E6EAEE', 'start', 700);
	cases.forEach((c, i) => {
		const x = gx + (i % cols) * cw;
		const y = 50 + Math.floor(i / cols) * ch;
		body += place(render(c.view), x, y, w, h);
		body += label(x, y + h + 15, c.group, 11, '#6F7B88');
		body += label(x, y + h + 29, c.name, 12, '#C9D1D9');
	});
	return sheet(width, height, body);
}

write('sheet-keys.png', contact(fx.keys, 144, 144, 8, (v) => r.renderKey(v, CTX).svg, 'Keys: every kind and state (t = frame 0, motion full, intensity normal)'));
write('sheet-segments.png', contact(fx.segments, 200, 100, 5, (v) => r.renderSegment(v, CTX).svg, 'Touch strip segments: every kind and state'));

// Motion / intensity matrix for the attention states.
{
	const s = sessionStates(T);
	const states: Array<[string, KeyView]> = [
		['permission', { kind: 'session', slot: 0, session: s.permission!, selected: false }],
		['question', { kind: 'session', slot: 0, session: s.question!, selected: false }],
		['turn complete', { kind: 'session', slot: 0, session: s.turnComplete!, selected: false }],
		['error', { kind: 'session', slot: 0, session: s.error!, selected: false }],
		['working', { kind: 'session', slot: 0, session: s.working!, selected: false }],
	];
	const settings: Array<[string, RenderContext['motion'], RenderContext['intensity']]> = [
		['off', 'off', 'normal'],
		['reduced', 'reduced', 'normal'],
		['full calm', 'full', 'calm'],
		['full normal', 'full', 'normal'],
		['full intense', 'full', 'intense'],
	];
	// Each cell: two frames (on/off phase) side by side.
	const cw = 144 * 2 + 8 + 24;
	const ch = 144 + 40;
	let body = label(18, 32, 'Motion and intensity: two frames per cell (t = 0 ms and t = 700 ms)', 18, '#E6EAEE', 'start', 700);
	settings.forEach(([name], j) => (body += label(130 + j * cw, 64, name, 13, '#C9D1D9', 'start', 700)));
	states.forEach(([name, view], i) => {
		const y = 76 + i * ch;
		body += label(18, y + 76, name, 13, '#C9D1D9', 'start', 700);
		settings.forEach(([, motion, intensity], j) => {
			const x = 130 + j * cw;
			body += place(r.renderKey(view, { now: T, motion, intensity }).svg, x, y, 144, 144);
			body += place(r.renderKey(view, { now: T + 700, motion, intensity }).svg, x + 152, y, 144, 144);
		});
	});
	write('sheet-motion.png', sheet(130 + settings.length * cw, 90 + states.length * ch, body));
}

// ---------------------------------------------------------------------------
// Frame strips
// ---------------------------------------------------------------------------

function frames<V>(cases: Case<V>[], w: number, h: number, count: number, scale: number, render: (v: V, now: number) => { svg: string; nextFrameAt: number | null }, title: string): string {
	const animated = cases.filter((c) => render(c.view, T).nextFrameAt !== null);
	const cw = w * scale + 6;
	const ch = h * scale + 30;
	const left = 170;
	let body = label(18, 32, title, 18, '#E6EAEE', 'start', 700);
	for (let k = 0; k < count; k++) body += label(left + k * cw, 58, `${k * 100} ms`, 11, '#6F7B88');
	animated.forEach((c, i) => {
		const y = 66 + i * ch;
		body += label(18, y + (h * scale) / 2, `${c.group}`, 11, '#6F7B88');
		body += label(18, y + (h * scale) / 2 + 15, c.name, 12, '#C9D1D9');
		for (let k = 0; k < count; k++) {
			body += place(render(c.view, T + k * 100).svg, left + k * cw, y, w * scale, h * scale);
		}
	});
	return sheet(left + count * cw + 12, 80 + animated.length * ch, body);
}

write(
	'frames-keys.png',
	frames(fx.keys.filter((c) => c.group !== 'feedback'), 144, 144, 16, 0.5, (v, now) => r.renderKey(v, { ...CTX, now }), 'Animated keys, 16 frames at 100 ms (half size)'),
);
write(
	'frames-feedback.png',
	frames(fx.keys.filter((c) => c.group === 'feedback'), 144, 144, 8, 0.75, (v, now) => r.renderKey(v, { ...CTX, now }), 'Press feedback fading out over 600 ms'),
);
write(
	'frames-segments.png',
	frames(fx.segments, 200, 100, 12, 0.75, (v, now) => r.renderSegment(v, { ...CTX, now }), 'Animated segments, 12 frames at 100 ms'),
);

// The whole strip over time, per reason: rows are frames, each row shows the four segments.
{
	const s = sessionStates(T);
	const all = [s.working!, s.idle!, s.permission!, s.turnComplete!];
	for (const reason of ['permission', 'question', 'turn_complete', 'error'] as const) {
		const strip = STRIPS[reason]!;
		const segs = (): SegmentView[] => [
			{ kind: 'session-dial', column: 0, strip, sessions: all, selectedId: s.permission!.id },
			{ kind: 'terminal-dial', column: 1, strip, window: null, windowCount: 0 },
			{ kind: 'answer-dial', column: 2, strip, target: reason === 'question' ? s.question! : s.permission! },
			{ kind: 'activity-dial', column: 3, strip, target: s.working!, recent: [] },
		];
		const count = reason === 'turn_complete' ? 26 : 20;
		const stepMs = reason === 'turn_complete' ? 200 : 100;
		let body = label(18, 32, `Strip band, ${reason}: one row per frame (${stepMs} ms), the four segments side by side`, 18, '#E6EAEE', 'start', 700);
		for (let k = 0; k < count; k++) {
			const y = 50 + k * 108;
			body += label(18, y + 54, `${k * stepMs} ms`, 12, '#8A96A3');
			segs().forEach((v, i) => {
				body += place(r.renderSegment(v, { ...CTX, now: T + k * stepMs }).svg, 100 + i * 200, y, 200, 100);
			});
		}
		write(`strip-${reason}.png`, sheet(920, 60 + count * 108, body));
	}
}

// ---------------------------------------------------------------------------
// Device mock-ups
// ---------------------------------------------------------------------------

for (const sc of fx.scenarios) {
	// 300 ms into the cycle: blinking keys are in their "on" phase, spinners mid-turn.
	const ctx = { ...CTX, now: T + 300 };
	const keys = sc.keys.map((k) => r.renderKey(k, ctx).svg);
	const segs = sc.segments.map((sg) => r.renderSegment(sg, ctx).svg);
	write(`device-${sc.name}.png`, deviceSvg(sc.title, keys, segs));
}
// The permission scenario in its "off" blink phase too, to judge both halves of the blink.
{
	const sc = fx.scenarios.find((x) => x.name === 'permission')!;
	const ctx = { ...CTX, now: T + 800 };
	write('device-permission-offphase.png', deviceSvg(`${sc.title} (blink off phase)`, sc.keys.map((k) => r.renderKey(k, ctx).svg), sc.segments.map((sg) => r.renderSegment(sg, ctx).svg)));
}

// ---------------------------------------------------------------------------
// Gallery
// ---------------------------------------------------------------------------

const bundle = await build({
	entryPoints: [resolve(here, 'gallery-entry.ts')],
	bundle: true,
	write: false,
	format: 'iife',
	platform: 'browser',
	target: 'es2022',
	minify: true,
	logLevel: 'warning',
});
const js = bundle.outputFiles[0]!.text.replace(/<\/script/gi, '<\\/script');
const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Hyper AI Terminal - render gallery</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
body{margin:0;background:#15181c;color:#d5dbe1;font:14px "Segoe UI",Arial,sans-serif}
header{position:sticky;top:0;z-index:2;background:#0e1013;padding:12px 20px;display:flex;gap:18px;align-items:center;border-bottom:1px solid #2a3038}
header h1{font-size:16px;margin:0 12px 0 0}
select,button{background:#22272e;color:#d5dbe1;border:1px solid #3a4048;border-radius:6px;padding:4px 8px;font:inherit}
main{padding:12px 20px 40px}
h2{font-size:15px;margin:28px 0 10px;color:#f0f3f6}
.grid{display:flex;flex-wrap:wrap;gap:14px}
.cell{display:flex;flex-direction:column;gap:4px;width:144px}
.cell.seg{width:200px}
.cell img{border-radius:12px;background:#000;cursor:pointer}
.cell .g{color:#6f7b88;font-size:11px}
.cell .n{color:#c9d1d9;font-size:12px}
.device{display:inline-block;background:linear-gradient(#2a2e34,#16181c);border:2px solid #3a3f46;border-radius:30px;padding:26px 30px 22px;margin:0 22px 22px 0}
.device .t{font-weight:700;margin-bottom:12px}
.keys{display:grid;grid-template-columns:repeat(4,144px);gap:24px;justify-content:center}
.keys img{border-radius:16px;outline:5px solid #08090b}
.strip{display:flex;margin-top:30px;border-radius:10px;overflow:hidden;outline:6px solid #08090b;width:800px}
.dials{display:flex;width:800px}
.dials span{flex:1;display:flex;justify-content:center;padding-top:20px}
.dials span::before{content:"";width:70px;height:70px;border-radius:50%;background:radial-gradient(circle at 40% 35%,#4a4f57,#1b1d21);border:3px solid #0b0c0e}
.stat{color:#6f7b88;font-size:12px}
</style></head><body>
<header><h1>Hyper AI Terminal &middot; render gallery</h1>
<label>Motion <select id="motion"><option>full</option><option>reduced</option><option>off</option></select></label>
<label>Intensity <select id="intensity"><option>normal</option><option>calm</option><option>intense</option></select></label>
<button id="pause">Pause</button><span class="stat" id="stat"></span><span class="stat">Click any image to see press feedback.</span></header>
<main id="root"></main>
<script>${js}</script>
</body></html>`;
writeFileSync(join(out, 'index.html'), html);
console.log('wrote index.html');
