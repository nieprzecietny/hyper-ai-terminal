/// <reference lib="dom" />
/**
 * Browser side of dist/preview/index.html: runs the real renderer live, scheduling each tile by
 * its own nextFrameAt (as the plugin does) and skipping identical frames.
 */
import type { KeyView, RenderContext, RenderResult, SegmentView } from '@hat/protocol';
import { createRenderer } from '../src/index';
import { buildFixtures } from '../test/fixtures';

const renderer = createRenderer();
const T0 = Math.floor(Date.now() / 1000) * 1000;
const fx = buildFixtures(T0);

interface Tile {
	img: HTMLImageElement;
	render: (ctx: RenderContext) => RenderResult;
	setFeedback: (at: number) => void;
	last: string;
	nextAt: number | null;
}

const tiles: Tile[] = [];
let frames = 0;
let paused = false;
let pausedAt = 0;

const motionSel = document.getElementById('motion') as HTMLSelectElement;
const intensitySel = document.getElementById('intensity') as HTMLSelectElement;
const pauseBtn = document.getElementById('pause') as HTMLButtonElement;
const stat = document.getElementById('stat') as HTMLSpanElement;
const root = document.getElementById('root') as HTMLElement;

function ctx(): RenderContext {
	return {
		now: paused ? pausedAt : Date.now(),
		motion: motionSel.value as RenderContext['motion'],
		intensity: intensitySel.value as RenderContext['intensity'],
	};
}

function draw(t: Tile, force: boolean): void {
	const c = ctx();
	if (!force && (t.nextAt === null || t.nextAt > c.now)) return;
	const res = t.render(c);
	t.nextAt = res.nextFrameAt;
	if (res.svg !== t.last) {
		t.last = res.svg;
		t.img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(res.svg);
		frames++;
	}
}

function keyTile(view: KeyView): HTMLImageElement {
	let v = view;
	const img = document.createElement('img');
	img.width = 144;
	img.height = 144;
	const t: Tile = {
		img,
		render: (c) => renderer.renderKey(v, c),
		setFeedback: (at) => (v = { ...v, feedback: { kind: 'press', at } }),
		last: '',
		nextAt: null,
	};
	img.onclick = () => {
		t.setFeedback(Date.now());
		draw(t, true);
	};
	tiles.push(t);
	draw(t, true);
	return img;
}

function segTile(view: SegmentView): HTMLImageElement {
	let v = view;
	const img = document.createElement('img');
	img.width = 200;
	img.height = 100;
	const t: Tile = {
		img,
		render: (c) => renderer.renderSegment(v, c),
		setFeedback: (at) => (v = { ...v, feedback: { kind: 'press', at } }),
		last: '',
		nextAt: null,
	};
	img.onclick = () => {
		t.setFeedback(Date.now());
		draw(t, true);
	};
	tiles.push(t);
	draw(t, true);
	return img;
}

function el(tag: string, cls?: string, text?: string): HTMLElement {
	const e = document.createElement(tag);
	if (cls) e.className = cls;
	if (text) e.textContent = text;
	return e;
}

// Devices.
root.appendChild(el('h2', undefined, 'Device scenarios'));
const devWrap = el('div');
for (const sc of fx.scenarios) {
	const d = el('div', 'device');
	d.appendChild(el('div', 't', sc.title));
	const keys = el('div', 'keys');
	sc.keys.forEach((k) => keys.appendChild(keyTile(k)));
	d.appendChild(keys);
	const strip = el('div', 'strip');
	sc.segments.forEach((s) => strip.appendChild(segTile(s)));
	d.appendChild(strip);
	const dials = el('div', 'dials');
	for (let i = 0; i < 4; i++) dials.appendChild(el('span'));
	d.appendChild(dials);
	devWrap.appendChild(d);
}
root.appendChild(devWrap);

// Every key and segment case, grouped.
function section<V>(title: string, cases: Array<{ group: string; name: string; view: V }>, make: (v: V) => HTMLImageElement, seg: boolean): void {
	root.appendChild(el('h2', undefined, title));
	const grid = el('div', 'grid');
	for (const c of cases) {
		const cell = el('div', seg ? 'cell seg' : 'cell');
		cell.appendChild(make(c.view));
		cell.appendChild(el('span', 'g', c.group));
		cell.appendChild(el('span', 'n', c.name));
		grid.appendChild(cell);
	}
	root.appendChild(grid);
}
section('Keys', fx.keys, keyTile, false);
section('Touch strip segments', fx.segments, segTile, true);

function redrawAll(): void {
	for (const t of tiles) draw(t, true);
}
motionSel.onchange = redrawAll;
intensitySel.onchange = redrawAll;
pauseBtn.onclick = () => {
	paused = !paused;
	pausedAt = Date.now();
	pauseBtn.textContent = paused ? 'Resume' : 'Pause';
	redrawAll();
};

let lastStat = Date.now();
function loop(): void {
	for (const t of tiles) draw(t, false);
	const now = Date.now();
	if (now - lastStat >= 1000) {
		const animating = tiles.filter((t) => t.nextAt !== null).length;
		stat.textContent = `${tiles.length} images, ${animating} scheduled, ${frames} image updates in the last second`;
		frames = 0;
		lastStat = now;
	}
	requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
