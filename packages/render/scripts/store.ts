/**
 * Elgato Marketplace listing images, composed from the real renderer output.
 *
 * Every key face and touch strip segment below is produced by renderKey / renderSegment, the
 * same code that draws on the device. No hardware is drawn: only what the plugin itself shows,
 * laid out like a Stream Deck +, in "strip units" (the touch strip is 800 x 100 units,
 * 108 x 14 mm on the device):
 *   - each key column sits above its strip segment and dial: column pitch = 200 units;
 *   - KEY_UNITS and GAP_UNITS (key window size, gap between rows and above the strip) are
 *     estimates from product photos (key window about 72 % of the pitch). Elgato publishes no
 *     dimensions for them; adjust here if the device says otherwise.
 */
import type { ActivityEntry, KeyView, RenderContext, SegmentView, Session, StripState, TerminalWindow } from '@hat/protocol';
import { renderKey, renderSegment } from '../src/index';
import { escapeXml } from '../src/text';
import { makeSession } from '../test/fixtures';
import { logoParts } from './logo';
import { place } from './raster';

export const STORE_W = 1920;
export const STORE_H = 960;
export const ICON_SIZE = 288;

/** A fixed instant on a 1 s boundary; frame offsets below pick legible animation phases. */
const T = 1_800_000_000_000;
const ctx = (dt: number): RenderContext => ({ now: T + dt, motion: 'full', intensity: 'normal' });

/** Stream Deck + face geometry in strip units (see the header). */
export const PITCH_UNITS = 200;
export const KEY_UNITS = 144;
export const GAP_UNITS = 56;
export const FACE_W_UNITS = 800;
export const FACE_H_UNITS = 2 * KEY_UNITS + 2 * GAP_UNITS + 100;

const FONT = 'Segoe UI, Arial, sans-serif';
const INK = {
	bg: '#14181D',
	title: '#F3F6F9',
	body: '#AAB5C0',
	dim: '#6E7985',
	line: '#3A4552',
} as const;

// ---------------------------------------------------------------------------
// Generic, made-up sessions (no real user data, no third-party names)
// ---------------------------------------------------------------------------

function sessions() {
	const s = (over: Partial<Session>) => makeSession(T, over);
	const working = s({
		id: 'store:api',
		title: 'api-server',
		projectName: 'api-server',
		phase: 'working',
		phaseSince: T - 83_000,
		turnStartedAt: T - 83_000,
		activity: { kind: 'tool', tool: 'Bash', summary: './run-tests.sh', since: T - 4000 },
		permissionMode: 'acceptEdits',
		subagents: 2,
	});
	const thinking = s({
		id: 'store:mobile',
		title: 'mobile-app',
		projectName: 'mobile-app',
		phase: 'working',
		phaseSince: T - 12_000,
		turnStartedAt: T - 12_000,
		activity: { kind: 'thinking', since: T - 12_000 },
		permissionMode: 'plan',
	});
	const permission = s({
		id: 'store:payments',
		title: 'payments',
		projectName: 'payments',
		phase: 'awaiting_permission',
		phaseSince: T - 5000,
		attention: { reason: 'permission', since: T - 5000, blocking: true, acknowledged: false },
		pending: {
			kind: 'permission',
			tool: 'Bash',
			summary: './deploy.sh production',
			detail: './deploy.sh production',
			options: ['Yes', "Yes, don't ask again", 'No'],
			since: T - 5000,
		},
	});
	const question = s({
		id: 'store:reports',
		title: 'reports',
		projectName: 'reports',
		phase: 'awaiting_answer',
		phaseSince: T - 9000,
		attention: { reason: 'question', since: T - 9000, blocking: true, acknowledged: false },
		pending: {
			kind: 'question',
			summary: 'How should the report load its data?',
			detail: 'How should the report load its data?',
			options: ['Cache it', 'Query live', 'Ask later'],
			since: T - 9000,
		},
	});
	const yourTurn = s({
		id: 'store:website',
		title: 'website',
		projectName: 'website',
		phase: 'idle',
		attention: { reason: 'turn_complete', since: T - 3000, blocking: false, acknowledged: false },
		lastMessage: 'Done. 128 tests pass.',
	});
	const idle = s({ id: 'store:docs', title: 'docs-site', projectName: 'docs-site', phase: 'idle' });
	const idle2 = s({ id: 'store:infra', title: 'infra', projectName: 'infra', phase: 'idle' });
	const error = s({
		id: 'store:scraper',
		title: 'scraper',
		projectName: 'scraper',
		phase: 'error',
		attention: { reason: 'error', since: T - 2000, blocking: false, acknowledged: false },
		lastError: 'Request failed',
	});
	return { working, thinking, permission, question, yourTurn, idle, idle2, error };
}

function terminalWindow(titles: string[], selected: number): TerminalWindow {
	return {
		id: 'w1',
		title: 'Terminal',
		isForeground: true,
		tabs: titles.map((title, index) => ({ index, title, isSelected: index === selected })),
	};
}

function recent(sessionId: string): ActivityEntry[] {
	return [
		{ id: 1, sessionId, at: T - 9000, tone: 'tool', text: 'Read src/server.ts' },
		{ id: 2, sessionId, at: T - 6000, tone: 'tool', text: 'Edit src/routes.ts' },
		{ id: 3, sessionId, at: T - 1000, tone: 'tool', text: 'Bash ./run-tests.sh' },
	];
}

/** The "Agent Deck" Monitor page: four session slots, Approve, Deny, Stop, Talk, and the four dials. */
function agentDeck(slots: Session[], selectedId: string, strip: StripState, tabs: string[], extra: { recent?: ActivityEntry[] } = {}): { keys: KeyView[]; segments: SegmentView[] } {
	const selected = slots.find((s) => s.id === selectedId) ?? null;
	const awaiting = !!selected && (selected.phase === 'awaiting_permission' || selected.phase === 'awaiting_answer');
	const keys: KeyView[] = [
		...slots.map((session, slot): KeyView => ({ kind: 'session', slot, session, selected: session.id === selectedId })),
		{ kind: 'approve', scope: 'once', target: selected, armed: awaiting },
		{ kind: 'deny', target: selected, armed: awaiting },
		{ kind: 'interrupt', target: selected, armed: selected?.phase === 'working' },
		{ kind: 'voice', target: selected, state: 'idle', since: null, provider: 'agent-native' },
	];
	const segments: SegmentView[] = [
		{ kind: 'session-dial', column: 0, strip, sessions: slots, selectedId },
		{ kind: 'terminal-dial', column: 1, strip, window: terminalWindow(tabs, Math.max(0, slots.findIndex((s) => s.id === selectedId))), windowCount: 1 },
		{ kind: 'answer-dial', column: 2, strip, target: selected },
		{ kind: 'activity-dial', column: 3, strip, target: selected, recent: extra.recent ?? (selected ? recent(selected.id) : []) },
	];
	return { keys, segments };
}

// ---------------------------------------------------------------------------
// Composition helpers
// ---------------------------------------------------------------------------

let clipSeq = 0;

/** Soft shadow under a lit area, so dark faces separate from the stage (not a drawing of hardware). */
function shadow(x: number, y: number, w: number, h: number, rx: number): string {
	return (
		`<rect x="${x - 2}" y="${y + 4}" width="${w + 4}" height="${h + 6}" rx="${rx + 2}" fill="#000000" fill-opacity="0.28"/>` +
		`<rect x="${x - 1}" y="${y - 1}" width="${w + 2}" height="${h + 2}" rx="${rx + 1}" fill="#000000" fill-opacity="0.55"/>`
	);
}

/**
 * The key faces and the strip with the Stream Deck + layout, scaled by `s` (1 = strip units).
 * Returns the SVG fragment, its clip defs and the anchor points.
 */
function face(keys: string[], segments: string[], x: number, y: number, s: number) {
	const key = KEY_UNITS * s;
	const pitch = PITCH_UNITS * s;
	const rowPitch = (KEY_UNITS + GAP_UNITS) * s;
	const stripTop = y + (2 * KEY_UNITS + 2 * GAP_UNITS) * s;
	const keyRx = (key * 18) / 144;
	let defs = '';
	let body = '';
	const keyRects: Array<{ x: number; y: number; size: number }> = [];
	keys.slice(0, 8).forEach((svg, i) => {
		const kx = x + (PITCH_UNITS / 2 + (i % 4) * PITCH_UNITS) * s - key / 2;
		const ky = y + Math.floor(i / 4) * rowPitch;
		const id = `kc${++clipSeq}`;
		defs += `<clipPath id="${id}"><rect x="${kx}" y="${ky}" width="${key}" height="${key}" rx="${keyRx}"/></clipPath>`;
		body += shadow(kx, ky, key, key, keyRx);
		body += `<g clip-path="url(#${id})">${place(svg, kx, ky, key, key)}</g>`;
		keyRects.push({ x: kx, y: ky, size: key });
	});
	const sid = `sc${++clipSeq}`;
	const w = FACE_W_UNITS * s;
	const h = 100 * s;
	defs += `<clipPath id="${sid}"><rect x="${x}" y="${stripTop}" width="${w}" height="${h}" rx="${8 * s}"/></clipPath>`;
	body += shadow(x, stripTop, w, h, 8 * s);
	body += `<g clip-path="url(#${sid})">`;
	segments.slice(0, 4).forEach((svg, i) => (body += place(svg, x + i * pitch, stripTop, pitch, h)));
	body += `</g>`;
	return { defs, body, keyRects, strip: { x, y: stripTop, w, h, segW: pitch }, width: w, height: FACE_H_UNITS * s };
}

function text(x: number, y: number, s: string, size: number, fill: string, weight = 400, anchor: 'start' | 'middle' | 'end' = 'start'): string {
	return `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" font-weight="${weight}" fill="${fill}"${anchor === 'start' ? '' : ` text-anchor="${anchor}"`}>${escapeXml(s)}</text>`;
}

function canvas(defs: string, body: string, w = STORE_W, h = STORE_H): string {
	const bgDefs =
		`<radialGradient id="stage" cx="0.55" cy="0.45" r="0.8"><stop offset="0" stop-color="#262D37"/><stop offset="1" stop-color="${INK.bg}"/></radialGradient>`;
	return (
		`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
		`<defs>${bgDefs}${defs}</defs><rect width="${w}" height="${h}" fill="url(#stage)"/>${body}</svg>`
	);
}

/** A label with a thin leader line ending in a dot at (tx, ty). */
function callout(lx: number, ly: number, label: string, tx: number, ty: number, anchor: 'start' | 'end'): string {
	const lineStart = anchor === 'start' ? lx - 18 : lx + 18;
	return (
		`<path d="M${lineStart} ${ly - 10}L${tx} ${ty}" stroke="${INK.line}" stroke-width="2" fill="none"/>` +
		`<circle cx="${tx}" cy="${ty}" r="5" fill="${INK.body}"/>` +
		text(lx, ly, label, 30, INK.title, 600, anchor)
	);
}

function title(s: string): string {
	return text(STORE_W / 2, 96, s, 52, INK.title, 700, 'middle');
}

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

export interface StoreImage {
	file: string;
	width: number;
	height: number;
	svg: string;
}

export function appIcon(): StoreImage {
	const { defs, body } = logoParts('icon', { fullBleed: true });
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}" viewBox="0 0 512 512"><defs>${defs}</defs>${body}</svg>`;
	return { file: 'app-icon.png', width: ICON_SIZE, height: ICON_SIZE, svg };
}

const keysOf = (views: KeyView[], dt: number) => views.map((v) => renderKey(v, ctx(dt)).svg);
const segsOf = (views: SegmentView[], dt: number) => views.map((v) => renderSegment(v, ctx(dt)).svg);

/** The permission situation; `waitingSlot` is where the waiting session sits (0..3). */
function permissionDeck(waitingSlot = 1) {
	const s = sessions();
	const others = [s.working, s.idle, s.idle2];
	const slots = [...others.slice(0, waitingSlot), s.permission, ...others.slice(waitingSlot)];
	const strip: StripState = { attention: { reason: 'permission', since: T - 5000, count: 1 } };
	return agentDeck(slots, s.permission.id, strip, slots.map((x) => x.title), { recent: [
		{ id: 1, sessionId: s.permission.id, at: T - 9000, tone: 'tool', text: 'Read deploy/config.yml' },
		{ id: 2, sessionId: s.permission.id, at: T - 6000, tone: 'tool', text: 'Bash ./build.sh' },
		{ id: 3, sessionId: s.permission.id, at: T - 5000, tone: 'attention', text: 'Wants to run ./deploy.sh' },
	] });
}

/** Frame offset at which the permission blink is "on" and the strip glow sits in the first segment. */
const ON_PHASE = 300;

export function thumbnail(): StoreImage {
	const deck = permissionDeck();
	const s = 1.3;
	const f = face(keysOf(deck.keys, ON_PHASE), segsOf(deck.segments, ON_PHASE), 800, (STORE_H - FACE_H_UNITS * s) / 2, s);
	const logo = logoParts('thumb');
	let body = `<g transform="translate(112 236) scale(${132 / 512})">${logo.body}</g>`;
	body += text(108, 474, 'Hyper AI', 104, INK.title, 700);
	body += text(108, 592, 'Terminal', 104, INK.title, 700);
	body += text(112, 670, 'Claude Code on your Stream Deck +', 36, INK.body, 600);
	body += f.body;
	return { file: 'thumbnail.png', width: STORE_W, height: STORE_H, svg: canvas(logo.defs + f.defs, body) };
}

export function galleryLayout(): StoreImage {
	const s = sessions();
	const slots = [s.working, s.yourTurn, s.thinking, s.idle];
	const strip: StripState = { attention: { reason: 'turn_complete', since: T - 3000, count: 1 } };
	const deck = agentDeck(slots, s.working.id, strip, ['api-server', 'website', 'mobile-app', 'docs-site']);
	const sc = 1.3;
	const fx = 560;
	const fy = 190;
	const f = face(keysOf(deck.keys, 900), segsOf(deck.segments, 900), fx, fy, sc);
	let body = title('Every session at a glance');
	body += f.body;
	const k0 = f.keyRects[0]!;
	const k4 = f.keyRects[4]!;
	const lx = fx - 70;
	body += callout(lx, k0.y + k0.size / 2 + 10, 'Sessions', k0.x - 14, k0.y + k0.size / 2, 'end');
	body += callout(lx, k4.y + k4.size / 2 + 10, 'Actions', k4.x - 14, k4.y + k4.size / 2, 'end');
	body += callout(lx, f.strip.y + f.strip.h / 2 + 10, 'Touch strip', f.strip.x - 14, f.strip.y + f.strip.h / 2, 'end');
	return { file: 'gallery-1-layout.png', width: STORE_W, height: STORE_H, svg: canvas(f.defs, body) };
}

export function galleryStates(): StoreImage {
	const s = sessions();
	const items: Array<{ label: string; view: KeyView; dt: number }> = [
		{ label: 'Idle', view: { kind: 'session', slot: 0, session: s.idle, selected: false }, dt: 0 },
		{ label: 'Working', view: { kind: 'session', slot: 0, session: s.working, selected: false }, dt: 300 },
		{ label: 'Permission', view: { kind: 'session', slot: 0, session: s.permission, selected: false }, dt: ON_PHASE },
		{ label: 'Question', view: { kind: 'session', slot: 0, session: s.question, selected: false }, dt: 400 },
		{ label: 'Your turn', view: { kind: 'session', slot: 0, session: s.yourTurn, selected: false }, dt: 1000 },
		{ label: 'Error', view: { kind: 'session', slot: 0, session: s.error, selected: false }, dt: 0 },
		{ label: 'Selected', view: { kind: 'session', slot: 0, session: s.idle2, selected: true }, dt: 0 },
	];
	const size = 204;
	const gap = 44;
	const total = items.length * size + (items.length - 1) * gap;
	const x0 = (STORE_W - total) / 2;
	const y = 380;
	let defs = '';
	let body = title('Every state, readable at arm\u2019s length');
	items.forEach((it, i) => {
		const x = x0 + i * (size + gap);
		const id = `st${i}`;
		const rx = (size * 18) / 144;
		defs += `<clipPath id="${id}"><rect x="${x}" y="${y}" width="${size}" height="${size}" rx="${rx}"/></clipPath>`;
		body += shadow(x, y, size, size, rx);
		body += `<g clip-path="url(#${id})">${place(renderKey(it.view, ctx(it.dt)).svg, x, y, size, size)}</g>`;
		body += text(x + size / 2, y + size + 62, it.label, 34, INK.title, 600, 'middle');
	});
	return { file: 'gallery-2-states.png', width: STORE_W, height: STORE_H, svg: canvas(defs, body) };
}

export function galleryAnswer(): StoreImage {
	// The waiting session in the last slot, so both leader lines point straight at their keys.
	const deck = permissionDeck(3);
	const sc = 1.3;
	const fx = (STORE_W - FACE_W_UNITS * sc) / 2;
	const fy = 170;
	const f = face(keysOf(deck.keys, ON_PHASE), segsOf(deck.segments, ON_PHASE), fx, fy, sc);
	let body = title('Answer without leaving your work');
	body += f.body;
	const k3 = f.keyRects[3]!;
	const k4 = f.keyRects[4]!;
	body += callout(k3.x + k3.size + 84, k3.y + k3.size / 2 + 10, 'Waiting for you', k3.x + k3.size + 14, k3.y + k3.size / 2, 'start');
	body += callout(k4.x - 84, k4.y + k4.size / 2 + 10, 'Answer from the deck', k4.x - 14, k4.y + k4.size / 2, 'end');
	// The answer segment is third on the strip: label it from below so the line crosses nothing.
	const ax = f.strip.x + 2.5 * f.strip.segW;
	const by = f.strip.y + f.strip.h;
	body += `<path d="M${ax} ${by + 12}V${by + 36}" stroke="${INK.line}" stroke-width="2"/>`;
	body += text(ax, by + 76, 'Turn to choose, press to answer', 30, INK.title, 600, 'middle');
	return { file: 'gallery-3-answer.png', width: STORE_W, height: STORE_H, svg: canvas(f.defs, body) };
}

export function galleryStrip(): StoreImage {
	const s = sessions();
	const slots = [s.working, s.question, s.idle, s.idle2];
	const strip: StripState = { attention: { reason: 'question', since: T - 9000, count: 1 } };
	const deck = agentDeck(slots, s.question.id, strip, ['api-server', 'reports', 'docs-site', 'infra'], {
		recent: [
			{ id: 1, sessionId: s.question.id, at: T - 9000, tone: 'tool', text: 'Read reports/query.sql' },
			{ id: 2, sessionId: s.question.id, at: T - 7000, tone: 'tool', text: 'Bash ./profile.sh' },
			{ id: 3, sessionId: s.question.id, at: T - 6000, tone: 'attention', text: 'Asked a question' },
		],
	});
	const sc = 2.0;
	const w = 800 * sc;
	const x = (STORE_W - w) / 2;
	const y = 320;
	const segs = segsOf(deck.segments, 1300);
	const id = 'stripclip';
	const defs = `<clipPath id="${id}"><rect x="${x}" y="${y}" width="${w}" height="${100 * sc}" rx="${8 * sc}"/></clipPath>`;
	let body = title('Four dials, one touch strip');
	body += shadow(x, y, w, 100 * sc, 8 * sc);
	body += `<g clip-path="url(#${id})">`;
	segs.forEach((svg, i) => (body += place(svg, x + i * 200 * sc, y, 200 * sc, 100 * sc)));
	body += `</g>`;
	const dials: Array<[string, string]> = [
		['Session', 'Pick a session'],
		['Tabs', 'Switch tabs'],
		['Answer', 'Choose and confirm'],
		['Activity', 'Follow the work'],
	];
	dials.forEach(([name, what], i) => {
		const cx = x + (100 + i * 200) * sc;
		// A plain marker under each segment where its dial sits (not a drawing of the hardware).
		body += `<path d="M${cx} ${y + 100 * sc + 34}v40" stroke="${INK.line}" stroke-width="2"/>`;
		body += text(cx, y + 100 * sc + 140, name, 44, INK.title, 700, 'middle');
		body += text(cx, y + 100 * sc + 192, what, 30, INK.body, 400, 'middle');
	});
	return { file: 'gallery-4-strip.png', width: STORE_W, height: STORE_H, svg: canvas(defs, body) };
}

export function storeImages(): StoreImage[] {
	return [appIcon(), thumbnail(), galleryLayout(), galleryStates(), galleryAnswer(), galleryStrip()];
}
