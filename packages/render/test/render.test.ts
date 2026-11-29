import { Resvg } from '@resvg/resvg-js';
import { describe, expect, it } from 'vitest';
import type { KeyView, RenderContext, RenderResult, SegmentView, Session } from '@hat/protocol';
import { createRenderer } from '../src/index';
import { fitText, sanitize, textWidth, wrapText } from '../src/text';
import { buildFixtures, HOSTILE_STRINGS, makeSession, sessionStates, STRIPS } from './fixtures';

const T = 1_800_000_000_000;
const r = createRenderer();
const fx = buildFixtures(T);
const MOTIONS: RenderContext['motion'][] = ['full', 'reduced', 'off'];
const INTENSITIES: RenderContext['intensity'][] = ['calm', 'normal', 'intense'];

const FORBIDDEN = /<(style|script|filter|mask|foreignObject|clipPath|image|use|a|iframe)\b|\bclass=|\bhref|dominant-baseline|\bon[a-z]+=|url\((?!#)/i;
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/** Minimal well-formedness check: balanced tags, quoted attributes, escaped text. */
function wellFormed(svg: string): void {
	expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
	expect(svg.endsWith('</svg>')).toBe(true);
	// Markup only: escaped text content may legitimately contain words like "onload=".
	expect(svg.replace(/>[^<]*</g, '><')).not.toMatch(FORBIDDEN);
	expect(svg).not.toMatch(CONTROL);
	const stack: string[] = [];
	const re = /<(\/?)([a-zA-Z]+)((?:\s+[a-zA-Z_:][-a-zA-Z0-9_:]*="[^"<]*")*)\s*(\/?)>|([^<]+)/g;
	let consumed = 0;
	let m: RegExpExecArray | null;
	while ((m = re.exec(svg))) {
		if (m.index !== consumed) throw new Error(`unparsable markup at ${consumed}: ${svg.slice(consumed, consumed + 60)}`);
		consumed = re.lastIndex;
		if (m[5] !== undefined) {
			// Text: only entity-escaped ampersands, no stray >.
			expect(m[5]).not.toMatch(/&(?!(amp|lt|gt|quot|#39);)/);
			expect(m[5]).not.toContain('>');
			continue;
		}
		const [, close, name, , self] = m;
		if (close) expect(stack.pop()).toBe(name);
		else if (!self) stack.push(name as string);
	}
	expect(consumed).toBe(svg.length);
	expect(stack).toEqual([]);
}

function rasterizes(svg: string, w: number, h: number): void {
	const rv = new Resvg(svg, { font: { loadSystemFonts: false }, logLevel: 'off' });
	expect(rv.width).toBe(w);
	expect(rv.height).toBe(h);
}

const ctx = (now: number, motion: RenderContext['motion'] = 'full', intensity: RenderContext['intensity'] = 'normal'): RenderContext => ({ now, motion, intensity });

type Any = { kind: 'key'; view: KeyView; name: string } | { kind: 'seg'; view: SegmentView; name: string };
const ALL: Any[] = [
	...fx.keys.map((c) => ({ kind: 'key' as const, view: c.view, name: `${c.group}/${c.name}` })),
	...fx.segments.map((c) => ({ kind: 'seg' as const, view: c.view, name: `${c.group}/${c.name}` })),
	...fx.scenarios.flatMap((sc) => [
		...sc.keys.map((view, i) => ({ kind: 'key' as const, view, name: `${sc.name}/key${i}` })),
		...sc.segments.map((view, i) => ({ kind: 'seg' as const, view, name: `${sc.name}/seg${i}` })),
	]),
];
// Every segment kind under every strip state, in every column.
for (const [reason, strip] of Object.entries(STRIPS)) {
	for (const c of fx.segments) ALL.push({ kind: 'seg', view: { ...c.view, strip, column: (c.view.column + 1) % 4 }, name: `${c.group}/${c.name}/strip-${reason}` });
}

function render(a: Any, c: RenderContext): RenderResult {
	return a.kind === 'key' ? r.renderKey(a.view, c) : r.renderSegment(a.view, c);
}

describe('well-formed output', () => {
	it('every view kind and state, every motion and intensity, yields well-formed SVG that resvg accepts', () => {
		for (const a of ALL) {
			for (const motion of MOTIONS) {
				for (const intensity of INTENSITIES) {
					for (const dt of [0, 300, 700]) {
						const res = render(a, ctx(T + dt, motion, intensity));
						try {
							wellFormed(res.svg);
						} catch (e) {
							throw new Error(`${a.name} (${motion}/${intensity}/${dt}): ${(e as Error).message}`);
						}
					}
				}
			}
			const svg = render(a, ctx(T)).svg;
			if (a.kind === 'key') rasterizes(svg, 144, 144);
			else rasterizes(svg, 200, 100);
		}
	});

	it('covers every key kind and every segment kind', () => {
		const keyKinds = new Set(fx.keys.map((c) => c.view.kind));
		for (const k of ['session', 'attention', 'approve', 'deny', 'interrupt', 'voice', 'mode', 'prompt', 'keys', 'new-session', 'nav', 'overview', 'usage']) {
			expect(keyKinds.has(k as KeyView['kind'])).toBe(true);
		}
		const segKinds = new Set(fx.segments.map((c) => c.view.kind));
		for (const k of ['session-dial', 'terminal-dial', 'answer-dial', 'activity-dial']) expect(segKinds.has(k as SegmentView['kind'])).toBe(true);
	});

	it('survives malformed views without throwing', () => {
		const junk = [
			{ kind: 'session', slot: NaN, session: null, selected: false },
			{ kind: 'overview', sessions: undefined, selectedId: null },
			{ kind: 'keys', label: undefined, keys: [42, null, ''], icon: 'nope' },
			{ kind: 'unknown-kind' },
		] as unknown as KeyView[];
		for (const v of junk) {
			const res = r.renderKey(v, ctx(T));
			wellFormed(res.svg);
		}
		const seg = r.renderSegment({ kind: 'terminal-dial', column: 99, strip: { attention: null }, window: { id: 'x', title: '', isForeground: true, tabs: undefined }, windowCount: NaN } as unknown as SegmentView, ctx(NaN));
		wellFormed(seg.svg);
	});
});

describe('untrusted text', () => {
	function hostileViews(s: string): Any[] {
		const base = makeSession(T, {
			title: s,
			projectName: s,
			permissionMode: s,
			lastError: s,
			lastMessage: s,
			phase: 'awaiting_permission',
			attention: { reason: 'permission', since: T, blocking: true, acknowledged: false },
			activity: { kind: 'tool', tool: s, summary: s, since: T },
			pending: { kind: 'question', tool: s, summary: s, detail: s, options: [s, s, s], since: T },
		});
		const working = { ...base, phase: 'working' as const, attention: null };
		const strip = { attention: null };
		return [
			{ kind: 'key', name: 'session', view: { kind: 'session', slot: 0, session: base, selected: true } },
			{ kind: 'key', name: 'session working', view: { kind: 'session', slot: 0, session: working, selected: false } },
			{ kind: 'key', name: 'attention', view: { kind: 'attention', waiting: [base, base] } },
			{ kind: 'key', name: 'approve', view: { kind: 'approve', scope: 'once', target: base, armed: true } },
			{ kind: 'key', name: 'deny', view: { kind: 'deny', target: base, armed: true } },
			{ kind: 'key', name: 'interrupt', view: { kind: 'interrupt', target: working, armed: true } },
			{ kind: 'key', name: 'voice', view: { kind: 'voice', target: base, state: 'listening', since: T, provider: 'agent-native' } },
			{ kind: 'key', name: 'mode', view: { kind: 'mode', target: base } },
			{ kind: 'key', name: 'prompt', view: { kind: 'prompt', label: s, icon: null, target: base } },
			{ kind: 'key', name: 'keys', view: { kind: 'keys', label: s, keys: [s, 'ctrl+o'], icon: null } },
			{ kind: 'key', name: 'new', view: { kind: 'new-session', label: s } },
			{ kind: 'key', name: 'usage', view: { kind: 'usage', target: { ...base, usage: { contextUsedPct: 50, at: T } } } },
			{ kind: 'seg', name: 'session-dial', view: { kind: 'session-dial', column: 0, strip, sessions: [base, working], selectedId: base.id } },
			{ kind: 'seg', name: 'session-dial working', view: { kind: 'session-dial', column: 0, strip, sessions: [working], selectedId: working.id } },
			{
				kind: 'seg',
				name: 'terminal-dial',
				view: { kind: 'terminal-dial', column: 1, strip, window: { id: s, title: s, isForeground: true, tabs: [{ index: 0, title: s, isSelected: true }] }, windowCount: 1 },
			},
			{ kind: 'seg', name: 'answer-dial', view: { kind: 'answer-dial', column: 2, strip, target: base } },
			{ kind: 'seg', name: 'activity-dial', view: { kind: 'activity-dial', column: 3, strip, target: working, recent: [{ id: 1, sessionId: base.id, at: T, tone: 'tool', text: s }] } },
		];
	}

	it('cannot break or inject markup', () => {
		for (const s of HOSTILE_STRINGS) {
			for (const a of hostileViews(s)) {
				const res = render(a, ctx(T));
				try {
					wellFormed(res.svg);
				} catch (e) {
					throw new Error(`${a.name} with ${JSON.stringify(s.slice(0, 40))}: ${(e as Error).message}`);
				}
				expect(res.svg).not.toContain('<script');
				expect(res.svg).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
				expect(res.svg).not.toMatch(/\u202E/);
				expect(res.svg.length).toBeLessThan(40_000);
			}
		}
	});

	it('sanitize strips controls, bidi overrides and lone surrogates and collapses whitespace', () => {
		expect(sanitize('a\tb\nc\r\u0000d\u001b[0m')).toBe('a b c d[0m');
		expect(sanitize('\u202Eabc\u202C')).toBe('abc');
		expect(sanitize('x\uD800y')).toBe('xy');
		expect(sanitize('   ')).toBe('');
		expect(sanitize(undefined)).toBe('');
		expect(sanitize('z'.repeat(10_000)).length).toBeLessThanOrEqual(400);
	});

	it('fits text into the available width with an ellipsis, without splitting clusters', () => {
		const long = 'an-extremely-long-project-name-that-never-ends';
		const fitted = fitText(long, 22, 700, 124);
		expect(fitted.endsWith('\u2026')).toBe(true);
		expect(textWidth(fitted, 22, 700)).toBeLessThanOrEqual(124);
		expect(fitText('short', 22, 700, 124)).toBe('short');
		const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';
		const e = fitText(`ab ${family}${family}${family}${family}`, 22, 700, 80);
		// The cut never leaves a dangling zero-width joiner.
		expect(e).not.toMatch(/\u200D\u2026$/);
		const cjk = fitText('\u65E5\u672C\u8A9E'.repeat(20), 16, 600, 124);
		expect(textWidth(cjk, 16, 600)).toBeLessThanOrEqual(124);
		const lines = wrapText('Review the diff and write a commit message please', 19, 700, 124, 2);
		expect(lines).toHaveLength(2);
		for (const l of lines) expect(textWidth(l, 19, 700)).toBeLessThanOrEqual(124);
	});
});

describe('time', () => {
	it('is deterministic and constant within a frame step', () => {
		for (const a of ALL) {
			for (const motion of MOTIONS) {
				const base = Math.floor((T + 333) / 100) * 100;
				const first = render(a, ctx(base, motion));
				expect(render(a, ctx(base, motion))).toEqual(first);
				expect(render(a, ctx(base + 99, motion)).svg).toBe(first.svg);
			}
		}
	});

	it('nextFrameAt is exact: same image until then, a different image at that instant', () => {
		for (const a of ALL) {
			for (const motion of MOTIONS) {
				for (const intensity of INTENSITIES) {
					for (const t0 of [T, T + 250, T + 777, T + 1999]) {
						const res = render(a, ctx(t0, motion, intensity));
						const label = `${a.name} ${motion}/${intensity} @${t0 - T}`;
						if (res.nextFrameAt === null) {
							expect(render(a, ctx(t0 + 60_000, motion, intensity)).svg, label).toBe(res.svg);
							continue;
						}
						const n = res.nextFrameAt;
						expect(n, label).toBeGreaterThan(t0);
						if (n - t0 > 1) expect(render(a, ctx(n - 1, motion, intensity)).svg, label).toBe(res.svg);
						expect(render(a, ctx(Math.floor((t0 + n) / 2), motion, intensity)).svg, label).toBe(res.svg);
						expect(render(a, ctx(n, motion, intensity)).svg, label).not.toBe(res.svg);
					}
				}
			}
		}
	});

	it('animates at 10 fps at most (plus clock ticks)', () => {
		for (const a of ALL) {
			for (const motion of MOTIONS) {
				// Follow the nextFrameAt chain for 3 seconds and count the frames.
				let t = T + 420;
				let frames = 0;
				while (frames < 1000) {
					const next = render(a, ctx(t, motion)).nextFrameAt;
					if (next === null || next > T + 3420) break;
					t = next;
					frames++;
				}
				expect(frames, `${a.name} ${motion}`).toBeLessThanOrEqual(30 + 3);
				if (motion === 'reduced') expect(frames, `${a.name} reduced`).toBeLessThanOrEqual(12 + 3);
			}
		}
	});

	it('static views are static, clocks tick per second, animations per frame', () => {
		const s = sessionStates(T);
		expect(r.renderKey({ kind: 'session', slot: 0, session: s.idle!, selected: false }, ctx(T)).nextFrameAt).toBeNull();
		expect(r.renderKey({ kind: 'nav', direction: 'tab-next' }, ctx(T)).nextFrameAt).toBeNull();
		expect(r.renderKey({ kind: 'session', slot: 0, session: s.done!, selected: false }, ctx(T)).nextFrameAt).toBeNull();
		// Working session: the spinner drives frames at 100 ms.
		expect(r.renderKey({ kind: 'session', slot: 0, session: s.working!, selected: false }, ctx(T + 30)).nextFrameAt).toBe(T + 100);
		// Interrupt key only shows a running clock: next change on the clock's second boundary.
		const since = s.working!.turnStartedAt as number;
		const it = r.renderKey({ kind: 'interrupt', target: s.working!, armed: true }, ctx(T + 30));
		expect(it.nextFrameAt).toBe(since + Math.floor((T + 30 - since) / 1000 + 1) * 1000);
		// Over an hour: the clock shows minutes, so the next change is the next minute.
		const longRes = r.renderKey({ kind: 'interrupt', target: s.editing!, armed: true }, ctx(T));
		const st = s.editing!.turnStartedAt as number;
		expect(longRes.nextFrameAt).toBe(st + (Math.floor((T - st) / 60_000) + 1) * 60_000);
	});

	it('motion off yields static attention, strip and spinner frames', () => {
		const s = sessionStates(T);
		for (const key of ['permission', 'question', 'turnComplete', 'error', 'plan'] as const) {
			const v: KeyView = { kind: 'session', slot: 0, session: s[key]!, selected: false };
			const a = r.renderKey(v, ctx(T, 'off'));
			expect(a.nextFrameAt, key).toBeNull();
			for (const dt of [100, 350, 5000]) expect(r.renderKey(v, ctx(T + dt, 'off')).svg).toBe(a.svg);
		}
		for (const strip of Object.values(STRIPS)) {
			for (let column = 0; column < 4; column++) {
				const v: SegmentView = { kind: 'terminal-dial', column, strip, window: null, windowCount: 0 };
				expect(r.renderSegment(v, ctx(T, 'off')).nextFrameAt).toBeNull();
			}
		}
		// A working session under motion off only changes with its clock (once per second).
		const w = r.renderKey({ kind: 'session', slot: 0, session: s.working!, selected: false }, ctx(T + 30, 'off'));
		expect(w.nextFrameAt! - (T + 30)).toBeGreaterThan(100);
		// Listening without motion: static bars, only the clock ticks.
		const lv = r.renderKey({ kind: 'voice', target: null, state: 'listening', since: T - 500, provider: 'agent-native' }, ctx(T, 'off'));
		expect(lv.nextFrameAt).toBe(T + 500);
	});

	it('press feedback fades out within about 600 ms', () => {
		const v: KeyView = { kind: 'nav', direction: 'tab-next', feedback: { kind: 'press', at: T } };
		const plain = r.renderKey({ kind: 'nav', direction: 'tab-next' }, ctx(T)).svg;
		const f0 = r.renderKey(v, ctx(T));
		expect(f0.svg).not.toBe(plain);
		expect(f0.nextFrameAt).toBe(T + 100);
		expect(r.renderKey(v, ctx(T + 599)).nextFrameAt).toBe(T + 600);
		const done = r.renderKey(v, ctx(T + 600));
		expect(done.svg).toBe(plain);
		expect(done.nextFrameAt).toBeNull();
		const off = r.renderKey(v, ctx(T + 10, 'off'));
		expect(off.nextFrameAt).toBe(T + 600);
	});
});

describe('strip band', () => {
	/**
	 * Global x positions of the band's repeating elements in the top edge, collected from all
	 * segments (hazard stripe starts for permission, dot centres for question).
	 */
	function bandPositions(reason: 'permission' | 'question', now: number, columns: number[]): number[] {
		const xs = new Set<number>();
		columns.forEach((column, i) => {
			const svg = r.renderSegment({ kind: 'terminal-dial', column, strip: STRIPS[reason]!, window: null, windowCount: 0 }, ctx(now)).svg;
			const local: number[] = [];
			if (reason === 'permission') {
				const d = /<path d="([^"]+)" fill="#FFB21E"\/>/.exec(svg)?.[1] ?? '';
				for (const m of d.matchAll(/M(-?[\d.]+) 0L/g)) local.push(Number(m[1]));
			} else {
				for (const m of svg.matchAll(/<circle cx="(-?[\d.]+)" cy="2.5"/g)) local.push(Number(m[1]));
			}
			for (const x of local) if (x >= 0 && x < 200) xs.add(Math.round((x + i * 200) * 100) / 100);
		});
		return [...xs].sort((a, b) => a - b);
	}

	it('the four segments draw one continuous band (phase offset by column)', () => {
		for (const reason of ['permission', 'question'] as const) {
			for (let k = 0; k < 8; k++) {
				const xs = bandPositions(reason, T + k * 100, [0, 1, 2, 3]);
				expect(xs.length, reason).toBeGreaterThan(25);
				const gaps = new Set(xs.slice(1).map((x, i) => Math.round((x - (xs[i] as number)) * 100) / 100));
				// One unbroken progression across all three seams.
				expect([...gaps], `${reason} @${k}`).toEqual([24]);
				// Negative control: without the column offset the pattern breaks at the seams.
				const broken = bandPositions(reason, T + k * 100, [0, 0, 0, 0]);
				const brokenGaps = new Set(broken.slice(1).map((x, i) => Math.round((x - (broken[i] as number)) * 100) / 100));
				expect(brokenGaps.size, `${reason} control`).toBeGreaterThan(1);
			}
		}
	});

	it('the band moves: consecutive frames shift the pattern to the right', () => {
		const a = bandPositions('permission', T, [0, 1, 2, 3])[0]!;
		const b = bandPositions('permission', T + 100, [0, 1, 2, 3])[0]!;
		expect((b - a + 24) % 24).toBe(6);
	});

	it('all four segments share one clock: the sweep crosses the strip from column 0 to 3', () => {
		const strip = STRIPS.permission!;
		const visibleAt = (column: number, now: number) =>
			r.renderSegment({ kind: 'terminal-dial', column, strip, window: null, windowCount: 0 }, ctx(now)).svg.includes('url(#sweep)');
		const firstSeen = [0, 1, 2, 3].map((col) => {
			const start = Math.floor(T / 2400) * 2400;
			for (let t = start; t < start + 2400; t += 100) if (visibleAt(col, t)) return t;
			return Infinity;
		});
		expect(firstSeen[0]).toBeLessThan(firstSeen[1]!);
		expect(firstSeen[1]).toBeLessThan(firstSeen[2]!);
		expect(firstSeen[2]).toBeLessThan(firstSeen[3]!);
	});
});

describe('performance', () => {
	it('renders thousands of images per second', () => {
		const views = ALL.slice(0, 120);
		// Warm up caches.
		for (const a of views) render(a, ctx(T));
		const start = performance.now();
		let n = 0;
		let t = T;
		while (performance.now() - start < 400) {
			for (const a of views) {
				render(a, ctx(t));
				n++;
			}
			t += 100;
		}
		const perSecond = (n / (performance.now() - start)) * 1000;
		expect(perSecond).toBeGreaterThan(3000);
	});
});

// Keep the type import used.
export type { Session };
