/**
 * Key images, 144 x 144.
 *
 * Grid: 10 px margins; an emblem or glyph centred at y 50; a bold primary line at baseline 104;
 * a secondary line at baseline 127. Small corner captions (slot number, mode badge) sit above y 28.
 */
import { KEY_SIZE, parseKeyChord, type KeyView, type Session } from '@hat/protocol';
import type { Frame } from './frame';
import { glyph, isGlyphName, type GlyphName } from './glyphs';
import { armedLook, classify, look, sessionTitle, stateWord, STYLE, type Look, type VState } from './looks';
import { emblem, marker, pill, selectionOutline, surface, twoRuns } from './parts';
import { arcPath, circle, path, rect, text, mix } from './svg';
import { fitShrink, fitText, sanitize, textWidth, wrapText } from './text';
import { C, K, T } from './theme';

const W = KEY_SIZE;
const CX = W / 2;

type Body = string;

interface Ink {
	main: string;
	second: string;
	accent: string;
}

function inkFor(lk: Look, accent: string): Ink {
	if (lk.dark) return { main: C.ink, second: C.ink, accent: C.ink };
	// On a strong wash the state colour loses contrast against itself: switch to white.
	return { main: C.text, second: C.text2, accent: lk.tint >= 0.3 ? C.text : accent };
}

/** Primary line: shrinks from 22 to 17 px before truncating. */
function title(s: string, color: string, y: number = K.line1, sizes: readonly number[] = [T.title, 20, 18, 17]): string {
	const fit = fitShrink(s, sizes, 700, K.textW);
	return text(CX, y, fit.text, { size: fit.size, weight: 700, fill: color, anchor: 'middle' });
}

function second(s: string, color: string, y: number = K.line2): string {
	return text(CX, y, fitText(s, T.body, 600, K.textW), { size: T.body, weight: 600, fill: color, anchor: 'middle' });
}

/** Label of up to two lines under a glyph. */
function label2(s: string, color: string): string {
	const lines = wrapText(s, 19, 700, K.textW, 2);
	if (lines.length <= 1) return title(s, color, 112, [T.label, 19, 18, 17]);
	return (
		text(CX, 103, lines[0] as string, { size: 19, weight: 700, fill: color, anchor: 'middle' }) +
		text(CX, 125, lines[1] as string, { size: 19, weight: 700, fill: color, anchor: 'middle' })
	);
}

// ---------------------------------------------------------------------------
// Permission modes
// ---------------------------------------------------------------------------

export interface ModeInfo {
	label: string;
	badge: string;
	glyph: GlyphName;
	color: string;
}

export function modeInfo(mode: string | undefined): ModeInfo {
	switch (mode) {
		case undefined:
		case '':
		case 'default':
			return { label: 'Default', badge: '', glyph: 'shield', color: C.text };
		case 'acceptEdits':
			return { label: 'Accept edits', badge: 'EDITS', glyph: 'pencil', color: C.text };
		case 'plan':
			return { label: 'Plan', badge: 'PLAN', glyph: 'list', color: C.text };
		case 'auto':
			return { label: 'Auto', badge: 'AUTO', glyph: 'sparkles', color: C.text };
		case 'bypassPermissions':
			return { label: 'Bypass', badge: 'BYPASS', glyph: 'alert', color: C.red };
		case 'dontAsk':
			return { label: "Don't ask", badge: 'NO ASK', glyph: 'bolt', color: C.text };
		default: {
			const raw = sanitize(mode);
			const pretty = raw.replace(/([a-z])([A-Z])/g, '$1 $2');
			const word = (pretty.split(' ')[0] ?? '').toUpperCase();
			return { label: pretty || 'Custom', badge: word.length > 6 ? word.slice(0, 5) + '.' : word, glyph: 'gear', color: C.text };
		}
	}
}

// ---------------------------------------------------------------------------
// Session slot
// ---------------------------------------------------------------------------

function sessionSecondary(f: Frame, s: Session, st: VState, ink: Ink): string {
	const color = ink.accent;
	switch (st) {
		case 'working': {
			const clock = f.elapsed(s.discoveredOnly ? s.phaseSince : (s.turnStartedAt ?? s.phaseSince));
			const a = s.activity;
			let what = stateWord(s, st);
			if (!s.discoveredOnly && a) {
				if (a.kind === 'tool') what = sanitize(a.tool) || 'Tool';
				else if (a.kind === 'thinking') what = 'Thinking';
				else if (a.kind === 'subagent') what = 'Agents';
				else if (a.kind === 'compacting') what = 'Compact';
			}
			return twoRuns(CX, K.line2, K.textW, T.body, { text: what, color }, { text: clock, color: ink.second });
		}
		case 'permission':
			return second(sanitize(s.pending?.tool) || 'Permission', color);
		case 'question':
			return second(stateWord(s, st), color);
		default:
			return second(stateWord(s, st), st === 'idle' || st === 'ended' ? C.text3 : color);
	}
}

function sessionKey(f: Frame, v: Extract<KeyView, { kind: 'session' }>): Body {
	const slotNo = String((Number.isFinite(v.slot) ? Math.max(0, Math.floor(v.slot)) : 0) + 1);
	const s = v.session;
	if (!s) {
		return (
			surface(W, W, C.line, { tint: 0, frame: 0, dark: false }, 0, 0) +
			rect(9, 9, W - 18, W - 18, 18, { stroke: C.line, sw: 2, dash: '7 6' }) +
			text(CX, 76, fitText(slotNo, 44, 700, 100), { size: 44, weight: 700, fill: C.line, anchor: 'middle' }) +
			text(CX, 112, 'Empty', { size: T.small, weight: 600, fill: C.textDim, anchor: 'middle' })
		);
	}
	const st = classify(s);
	const style = STYLE[st];
	const lk = look(f, st);
	const ink = inkFor(lk, style.color);
	const quiet = st === 'idle' || st === 'ended';
	let out = surface(W, W, style.color, lk, 4, 18);
	if (v.selected) out += selectionOutline(W, W, lk.dark);

	// Corner captions: slot number (left), mode badge (right).
	out += text(16, 27, slotNo, { size: T.small, weight: 700, fill: lk.dark ? C.ink : v.selected ? C.white : C.text3 });
	const mode = modeInfo(s.permissionMode);
	if (mode.badge) {
		const badgeColor = lk.dark ? C.ink : mode.color === C.red ? C.red : C.text2;
		out += pill(132, 12, fitText(mode.badge, T.micro, 700, 52), badgeColor, { anchor: 'end' }).svg;
	}
	out += emblem(f, st, s, CX, K.emblemY, 25, lk.dark ? C.ink : undefined);
	if (s.subagents > 0 && st === 'working') {
		out += circle(96, 70, 10, { fill: C.cyan, stroke: C.bg0, sw: 2 });
		out += text(96, 74.5, s.subagents > 9 ? '9+' : String(s.subagents), { size: 12, weight: 700, fill: C.ink, anchor: 'middle' });
	}
	out += title(sessionTitle(s), lk.dark ? C.ink : quiet ? mix(C.text, C.bg0, 0.25) : ink.main);
	out += sessionSecondary(f, s, st, ink);
	return out;
}

// ---------------------------------------------------------------------------
// Attention ("next waiting")
// ---------------------------------------------------------------------------

function attentionKey(f: Frame, v: Extract<KeyView, { kind: 'attention' }>): Body {
	const waiting = Array.isArray(v.waiting) ? v.waiting : [];
	if (waiting.length === 0) {
		return (
			surface(W, W, C.green, { tint: 0, frame: 0, dark: false }, 0, 0) +
			glyph('check-circle', CX, K.emblemY, 46, C.green, 2, 0.55) +
			title('All clear', C.text2) +
			second('Nothing waiting', C.text3)
		);
	}
	const head = waiting[0] as Session;
	const st = classify(head);
	const style = STYLE[st];
	const lk = look(f, st);
	const ink = inkFor(lk, style.color);
	let out = surface(W, W, style.color, lk, 4, 18);
	// Count with the head's state glyph, centred as one unit.
	const count = waiting.length > 99 ? '99+' : String(waiting.length);
	const cw = textWidth(count, T.display, 700);
	const gs = 34;
	const total = gs + 8 + cw;
	const x0 = CX - total / 2;
	out += glyph(style.glyph, x0 + gs / 2, 48, gs, ink.accent, 2.4);
	out += text(x0 + gs + 8, 64, count, { size: T.display, weight: 700, fill: ink.main });
	out += title(sessionTitle(head), ink.main);
	out += second(waiting.length > 1 ? `${stateWord(head, st)} \u00B7 next` : stateWord(head, st), ink.accent);
	return out;
}

// ---------------------------------------------------------------------------
// Approve / deny / interrupt
// ---------------------------------------------------------------------------

function actionKey(
	f: Frame,
	g: GlyphName,
	label: string,
	armed: boolean,
	color: string,
	animated: VState | null,
	target: Session | null,
	detail: string,
	glyphColor?: string,
): Body {
	if (!armed) {
		return (
			surface(W, W, color, { tint: 0, frame: 0, dark: false }, 0, 0) +
			glyph(g, CX, K.emblemY, 50, C.textDim, 2.2) +
			title(label, C.text3) +
			second(target ? sessionTitle(target) : 'No session', C.textDim)
		);
	}
	// Armed keys are lit, never flooded: the session key carries the hard blink.
	let lk: Look = { tint: 0.16, frame: 1, dark: false };
	if (animated) lk = armedLook(f);
	return (
		surface(W, W, color, lk, 4, 18) +
		glyph(g, CX, K.emblemY, 52, glyphColor ?? color, 2.6) +
		title(label, C.text) +
		second(detail, color)
	);
}

function approveKey(f: Frame, v: Extract<KeyView, { kind: 'approve' }>): Body {
	const t = v.target;
	const label = v.scope === 'session' ? 'Always' : 'Approve';
	const g: GlyphName = v.scope === 'session' ? 'check-double' : 'check';
	const st = t ? classify(t) : 'empty';
	// Lit in the colour of what it answers: amber for a permission, violet for a question or plan.
	const color = st === 'question' ? C.violet : C.amber;
	return actionKey(f, g, label, v.armed, color, st === 'question' ? 'question' : 'permission', t, pendingDetail(t), C.green);
}

/** What an answer key acts on: the tool for a permission, the dialog kind otherwise. */
function pendingDetail(t: Session | null): string {
	if (!t) return '';
	const st = classify(t);
	if (st === 'question') return stateWord(t, st);
	return sanitize(t.pending?.tool) || sanitize(t.pending?.summary) || sessionTitle(t);
}

function denyKey(f: Frame, v: Extract<KeyView, { kind: 'deny' }>): Body {
	return actionKey(f, 'cross', 'Deny', v.armed, C.red, null, v.target, pendingDetail(v.target));
}

function interruptKey(f: Frame, v: Extract<KeyView, { kind: 'interrupt' }>): Body {
	const t = v.target;
	if (!v.armed || !t) return actionKey(f, 'stop', 'Stop', false, C.cyan, null, t, '');
	const clock = f.elapsed(t.turnStartedAt ?? t.phaseSince);
	let out = surface(W, W, C.cyan, { tint: 0.12, frame: 0.7, dark: false }, 4, 18);
	out += glyph('stop', CX, K.emblemY, 52, C.text, 2.4);
	out += title('Stop', C.text);
	out += twoRuns(CX, K.line2, K.textW, T.body, { text: sessionTitle(t), color: C.cyan }, { text: clock, color: C.text2 });
	return out;
}

// ---------------------------------------------------------------------------
// Voice
// ---------------------------------------------------------------------------

const PROVIDER_LABEL: Record<string, string> = {
	'agent-native': 'Claude voice',
	'windows-voice-typing': 'Win+H',
	hotkey: 'Hotkey',
};

/** Deterministic pseudo-random level in 0..1 for bar `i` at frame `t`. */
function level(t: number, i: number): number {
	let x = (t * 374761393 + i * 668265263) | 0;
	x = Math.imul(x ^ (x >>> 13), 1274126177);
	x ^= x >>> 16;
	return ((x >>> 0) % 1000) / 1000;
}

function voiceKey(f: Frame, v: Extract<KeyView, { kind: 'voice' }>): Body {
	const t = v.target;
	if (v.state === 'unavailable') {
		return (
			surface(W, W, C.text3, { tint: 0, frame: 0, dark: false }, 0, 0) +
			glyph('mic-off', CX, K.emblemY, 50, C.textDim, 2.2) +
			title('Voice off', C.text3) +
			second(PROVIDER_LABEL[v.provider] ?? 'Unavailable', C.textDim)
		);
	}
	if (v.state === 'listening') {
		let out = surface(W, W, C.pink, { tint: 0.14, frame: 1, dark: false }, 4, 18);
		// Mic on the left, five level bars on the right.
		out += glyph('mic', 50, 50, 44, C.pink, 2.4);
		const tick = f.motion === 'full' ? f.tick(100) : -1;
		const glow = f.motion === 'reduced' ? f.seq([0.35, 0.55, 0.75, 0.55], 250) : 1;
		for (let i = 0; i < 5; i++) {
			const lv = tick >= 0 ? 0.18 + 0.82 * level(tick, i) : [0.35, 0.65, 0.9, 0.6, 0.3][i]!;
			const h = 6 + lv * 40;
			out += rect(80 + i * 9, 50 - h / 2, 5, h, 2.5, { fill: C.pink, fo: glow });
		}
		out += title('Listening', C.text);
		out += twoRuns(CX, K.line2, K.textW, T.body, { text: t ? sessionTitle(t) : 'Selected', color: C.pink }, { text: f.elapsed(v.since), color: C.text2 });
		return out;
	}
	// Idle: invite when the target waits for a prompt.
	const st = t ? classify(t) : 'empty';
	const invite = st === 'turn_complete' || st === 'done' || st === 'idle';
	let lk: Look = { tint: 0, frame: 0, dark: false };
	if (invite && st === 'turn_complete') lk = look(f, 'turn_complete');
	else if (invite) lk = { tint: 0.05, frame: 0.35, dark: false };
	let out = surface(W, W, C.green, lk, 4, 18);
	out += glyph('mic', CX, K.emblemY, 50, invite ? C.text : C.text2, 2.3);
	out += title('Talk', invite ? C.text : C.text2);
	out += second(t ? sessionTitle(t) : (PROVIDER_LABEL[v.provider] ?? ''), invite ? C.green : C.text3);
	return out;
}

// ---------------------------------------------------------------------------
// Mode, prompt, keys, new session, nav
// ---------------------------------------------------------------------------

function header(s: string, color: string = C.text3): string {
	return text(CX, 24, s, { size: T.caption, weight: 700, fill: color, anchor: 'middle' });
}

function modeKey(_f: Frame, v: Extract<KeyView, { kind: 'mode' }>): Body {
	const t = v.target;
	let out = surface(W, W, C.text, { tint: 0, frame: 0, dark: false }, 0, 0);
	out += header('MODE');
	if (!t) {
		out += glyph('shield', CX, 58, 40, C.textDim, 2.2);
		return out + title('No session', C.text3) + second('Select one', C.textDim);
	}
	const m = modeInfo(t.permissionMode);
	out += glyph(m.glyph, CX, 58, 40, m.color, 2.4);
	out += title(m.label, m.color === C.red ? C.red : C.text, 106);
	out += second(sessionTitle(t), C.text3);
	return out;
}

function iconOr(icon: unknown, fallback: GlyphName): GlyphName {
	return isGlyphName(icon) ? icon : fallback;
}

function promptKey(_f: Frame, v: Extract<KeyView, { kind: 'prompt' }>): Body {
	const label = sanitize(v.label) || 'Prompt';
	return surface(W, W, C.text, { tint: 0, frame: 0, dark: false }, 0, 0) + glyph(iconOr(v.icon, 'chat'), CX, 48, 46, C.cyan, 2.2) + label2(label, C.text);
}

const KEY_LABELS: Record<string, string> = {
	ctrl: 'Ctrl',
	alt: 'Alt',
	shift: 'Shift',
	win: 'Win',
	enter: 'Enter',
	esc: 'Esc',
	tab: 'Tab',
	space: 'Space',
	backspace: 'Bksp',
	delete: 'Del',
	insert: 'Ins',
	up: '\u2191',
	down: '\u2193',
	left: '\u2190',
	right: '\u2192',
	home: 'Home',
	end: 'End',
	pageup: 'PgUp',
	pagedown: 'PgDn',
	plus: '+',
};

/** Keycap labels of a chord, e.g. "ctrl+o" -> ["Ctrl", "O"]. Invalid chords are shown as text. */
function chordCaps(chord: string): string[] {
	try {
		const p = parseKeyChord(chord);
		const key = p.key ? (KEY_LABELS[p.key] ?? p.key.toUpperCase()) : (p.char ?? '').length === 1 ? (p.char as string).toUpperCase() : (p.char ?? '');
		return [...p.modifiers.map((m) => KEY_LABELS[m] as string), key];
	} catch {
		return [sanitize(chord)];
	}
}

/** A row of keycaps, centred, shrinking to fit; falls back to plain text. */
function keycaps(chords: string[], cy: number): string {
	const first = chords.slice(0, 2);
	const caps: string[] = [];
	first.forEach((c, i) => {
		if (i > 0) caps.push('');
		caps.push(...chordCaps(c));
	});
	if (chords.length > 2) caps.push('\u2026');
	for (const size of [17, 15, 13]) {
		const h = size + 14;
		const widths = caps.map((c) => (c === '' ? 6 : c === '\u2026' ? textWidth(c, size, 700) : Math.max(h, textWidth(c, size, 700) + 14)));
		const total = widths.reduce((a, b) => a + b, 0) + (caps.length - 1) * 5;
		if (total > K.textW && size > 13) continue;
		if (total > K.textW) break;
		let x = CX - total / 2;
		let out = '';
		caps.forEach((c, i) => {
			const w = widths[i] as number;
			if (c === '') {
				out += circle(x + w / 2, cy, 2, { fill: C.text3 });
			} else if (c === '\u2026') {
				out += text(x + w / 2, cy + size * 0.36, c, { size, weight: 700, fill: C.text2, anchor: 'middle' });
			} else {
				out += rect(x, cy - h / 2, w, h, 6, { fill: C.lineSoft, stroke: C.text3, sw: 1.5 });
				out += rect(x + 2, cy + h / 2 - 4, w - 4, 2, 1, { fill: C.line });
				out += text(x + w / 2, cy + size * 0.35, c, { size, weight: 700, fill: C.text, anchor: 'middle' });
			}
			x += w + 5;
		});
		return out;
	}
	return text(CX, cy + 6, fitText(chords.map(sanitize).join(' '), 15, 700, K.textW), { size: 15, weight: 700, fill: C.text, anchor: 'middle' });
}

function keysKey(_f: Frame, v: Extract<KeyView, { kind: 'keys' }>): Body {
	const chords = (Array.isArray(v.keys) ? v.keys : []).filter((k): k is string => typeof k === 'string' && k.trim() !== '');
	const label = sanitize(v.label);
	let out = surface(W, W, C.text, { tint: 0, frame: 0, dark: false }, 0, 0);
	if (v.icon && isGlyphName(v.icon)) {
		out += glyph(v.icon, CX, 48, 46, C.cyan, 2.2);
		return out + label2(label || chords.join(' ') || 'Keys', C.text);
	}
	if (chords.length === 0) return out + glyph('keyboard', CX, 48, 46, C.text3, 2) + label2(label || 'Keys', C.text2);
	out += keycaps(chords, label ? 52 : 64);
	if (label) out += label2(label, C.text);
	return out;
}

function newSessionKey(_f: Frame, v: Extract<KeyView, { kind: 'new-session' }>): Body {
	const label = sanitize(v.label) || 'New session';
	return (
		surface(W, W, C.text, { tint: 0, frame: 0, dark: false }, 0, 0) +
		circle(CX, 48, 25, { fill: C.cyan, fo: 0.14, stroke: C.cyan, sw: 2.5 }) +
		glyph('plus', CX, 48, 32, C.cyan, 2.8) +
		label2(label, C.text)
	);
}

function navKey(_f: Frame, v: Extract<KeyView, { kind: 'nav' }>): Body {
	const prev = v.direction === 'tab-prev' || v.direction === 'window-prev';
	const isWindow = v.direction === 'window-prev' || v.direction === 'window-next';
	let out = surface(W, W, C.text, { tint: 0, frame: 0, dark: false }, 0, 0);
	if (isWindow) {
		out += glyph('window', CX, 50, 64, C.text3, 1.6);
		out += glyph(prev ? 'arrow-left' : 'arrow-right', CX, 54, 34, C.text, 2.8);
	} else {
		// Tab strip hint above the arrow.
		out += rect(CX - 30, 20, 26, 8, 3, { fill: prev ? C.text : C.line });
		out += rect(CX + 4, 20, 26, 8, 3, { fill: prev ? C.line : C.text });
		out += glyph(prev ? 'arrow-left' : 'arrow-right', CX, 56, 46, C.text, 2.6);
	}
	out += title(isWindow ? 'Window' : 'Tab', C.text);
	out += second(prev ? 'Previous' : 'Next', C.text3);
	return out;
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

function overviewKey(f: Frame, v: Extract<KeyView, { kind: 'overview' }>): Body {
	const sessions = Array.isArray(v.sessions) ? v.sessions : [];
	let out = surface(W, W, C.text, { tint: 0, frame: 0, dark: false }, 0, 0);
	if (sessions.length === 0) {
		out += header('SESSIONS');
		out += circle(CX, 62, 20, { stroke: C.line, sw: 3, dash: '5 5' });
		return out + title('None', C.text3, 112) + second('', C.text3);
	}
	const states = sessions.map((s) => classify(s));
	const waiting = states.filter((s) => STYLE[s].rank >= 2).length;
	out += header(waiting > 0 ? `${waiting} WAITING` : `${sessions.length} SESSION${sessions.length === 1 ? '' : 'S'}`, waiting > 0 ? C.text : C.text3);
	const max = 16;
	const shown = sessions.length > max ? max - 1 : sessions.length;
	const cols = 4;
	const rows = Math.ceil((sessions.length > max ? max : sessions.length) / cols);
	const cell = rows <= 2 ? 30 : rows === 3 ? 27 : 24;
	const r = rows <= 2 ? 9 : rows === 3 ? 8 : 7;
	const gridH = rows * cell;
	const top = 38 + (100 - gridH) / 2;
	// Blinking markers for attention states share the deck's rhythm.
	for (let i = 0; i < shown; i++) {
		const s = sessions[i] as Session;
		const st = states[i] as VState;
		const col = i % cols;
		const row = Math.floor(i / cols);
		const cx = CX - (cols * cell) / 2 + cell / 2 + col * cell;
		const cy = top + cell / 2 + row * cell;
		if (st === 'permission' || st === 'question' || st === 'turn_complete' || st === 'error') {
			// A halo that follows the state's rhythm (blink, pulse, breath, double flash).
			const lk = look(f, st);
			const k = st === 'permission' || st === 'error' ? 0.55 : 1.2;
			out += circle(cx, cy, r + 5, { fill: STYLE[st].color, fo: Math.min(0.55, lk.tint * k) });
		}
		out += marker(st, cx, cy, r, { selected: s.id === v.selectedId });
	}
	if (sessions.length > max) {
		const i = max - 1;
		const cx = CX - (cols * cell) / 2 + cell / 2 + (i % cols) * cell;
		const cy = top + cell / 2 + Math.floor(i / cols) * cell;
		out += text(cx, cy + 4.5, `+${Math.min(99, sessions.length - shown)}`, { size: 12, weight: 700, fill: C.text2, anchor: 'middle' });
	}
	return out;
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

function levelColor(pct: number): string {
	return pct >= 90 ? C.red : pct >= 75 ? C.amber : C.cyan;
}

function clampPct(v: unknown): number | null {
	return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : null;
}

function money(v: number): string {
	if (v >= 1000) return `$${Math.round(v)}`;
	if (v >= 100) return `$${v.toFixed(0)}`;
	return `$${v.toFixed(2)}`;
}

function usageKey(_f: Frame, v: Extract<KeyView, { kind: 'usage' }>): Body {
	const t = v.target;
	let out = surface(W, W, C.text, { tint: 0, frame: 0, dark: false }, 0, 0);
	const u = t?.usage;
	const ctxPct = clampPct(u?.contextUsedPct);
	const cost = typeof u?.costUsd === 'number' && Number.isFinite(u.costUsd) && u.costUsd >= 0 ? u.costUsd : null;
	const five = clampPct(u?.rateLimitFiveHourPct);
	const seven = clampPct(u?.rateLimitSevenDayPct);
	if (!t || (ctxPct === null && cost === null && five === null && seven === null)) {
		out += header('USAGE');
		out += circle(CX, 60, 24, { stroke: C.line, sw: 7 });
		out += text(CX, 66, '\u2014', { size: 18, weight: 700, fill: C.text3, anchor: 'middle' });
		return out + title(t ? 'No data yet' : 'No session', C.text3) + second(t ? sessionTitle(t) : '', C.textDim);
	}
	if (ctxPct !== null) {
		const color = levelColor(ctxPct);
		out += circle(CX, 50, 30, { stroke: C.line, sw: 8 });
		if (ctxPct > 0) {
			const end = Math.max(4, Math.min(359.9, ctxPct * 3.6));
			out += path(arcPath(CX, 50, 30, 0, end), { stroke: color, sw: 8, cap: ctxPct >= 100 ? 'butt' : 'round' });
		}
		out += text(CX, 57, `${Math.round(ctxPct)}%`, { size: 20, weight: 700, fill: C.text, anchor: 'middle' });
		out += text(CX, 104, 'context', { size: T.small, weight: 600, fill: C.text3, anchor: 'middle' });
	} else if (cost !== null) {
		out += header('COST');
		out += text(CX, 72, fitText(money(cost), 34, 700, K.textW), { size: 34, weight: 700, fill: C.text, anchor: 'middle' });
		out += text(CX, 104, sessionTitle(t) ? fitText(sessionTitle(t), T.small, 600, K.textW) : '', { size: T.small, weight: 600, fill: C.text3, anchor: 'middle' });
	} else {
		out += header('LIMITS');
	}
	// Bottom line: cost and the tighter rate limit.
	const parts: Array<{ text: string; color: string }> = [];
	if (cost !== null && ctxPct !== null) parts.push({ text: money(cost), color: C.text2 });
	const limit = five !== null ? { k: '5h', v: five } : seven !== null ? { k: '7d', v: seven } : null;
	if (limit) parts.push({ text: `${limit.k} ${Math.round(limit.v)}%`, color: levelColor(limit.v) === C.cyan ? C.text2 : levelColor(limit.v) });
	if (parts.length === 2) out += twoRuns(CX, K.line2, K.textW, T.body, parts[0]!, parts[1]!);
	else if (parts.length === 1) out += second(parts[0]!.text, parts[0]!.color);
	if (ctxPct === null && cost === null && limit) {
		out += circle(CX, 58, 28, { stroke: C.line, sw: 8 });
		out += path(arcPath(CX, 58, 28, 0, Math.max(4, Math.min(359.9, limit.v * 3.6))), { stroke: levelColor(limit.v), sw: 8, cap: 'round' });
		out += text(CX, 64, limit.k, { size: 16, weight: 700, fill: C.text, anchor: 'middle' });
	}
	return out;
}

// ---------------------------------------------------------------------------

export function keyBody(f: Frame, view: KeyView): { body: string; dark: boolean } {
	switch (view.kind) {
		case 'session':
			return { body: sessionKey(f, view), dark: false };
		case 'attention':
			return { body: attentionKey(f, view), dark: false };
		case 'approve':
			return { body: approveKey(f, view), dark: false };
		case 'deny':
			return { body: denyKey(f, view), dark: false };
		case 'interrupt':
			return { body: interruptKey(f, view), dark: false };
		case 'voice':
			return { body: voiceKey(f, view), dark: false };
		case 'mode':
			return { body: modeKey(f, view), dark: false };
		case 'prompt':
			return { body: promptKey(f, view), dark: false };
		case 'keys':
			return { body: keysKey(f, view), dark: false };
		case 'new-session':
			return { body: newSessionKey(f, view), dark: false };
		case 'nav':
			return { body: navKey(f, view), dark: false };
		case 'overview':
			return { body: overviewKey(f, view), dark: false };
		case 'usage':
			return { body: usageKey(f, view), dark: false };
		default:
			return {
				body: surface(W, W, C.text, { tint: 0, frame: 0, dark: false }, 0, 0) + glyph('question', CX, 60, 40, C.textDim),
				dark: false,
			};
	}
}

export { marker };
