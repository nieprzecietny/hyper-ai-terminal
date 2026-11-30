/**
 * Touch strip segments, 200 x 100. Content lives between y 8 and y 92; the strip band owns the
 * top and bottom edges. Grid: header captions at baseline 22, a bold line around baseline 48,
 * a body line around 68, a row of small indicators near y 85.
 */
import { displayedFollowUp, SEGMENT_HEIGHT, SEGMENT_WIDTH, type ActivityEntry, type Session, type SegmentView } from '@hat/protocol';
import type { Frame } from './frame';
import { glyph } from './glyphs';
import { classify, look, sessionTitle, stateWord, STYLE, type VState } from './looks';
import { activityGlyph, emblem, marker, pill, twoRuns } from './parts';
import { arcPath, circle, path, rect, text } from './svg';
import { fitShrink, fitText, sanitize, textWidth, wrapText } from './text';
import { C } from './theme';

const W = SEGMENT_WIDTH;
const H = SEGMENT_HEIGHT;
const L = 10;
const R = W - 10;
const CW = R - L;
const CX = W / 2;

export interface SegmentBody {
	/** Content tint: colour and opacity washed over the background. */
	tint: { color: string; opacity: number } | null;
	body: string;
}

function caption(x: number, y: number, s: string, color: string, anchor: 'start' | 'end' | 'middle' = 'start', maxW = CW): string {
	return text(x, y, fitText(s, 12, 700, maxW), { size: 12, weight: 700, fill: color, anchor });
}

function shrunk(x: number, y: number, s: string, color: string): string {
	const fit = fitShrink(s, [17, 15, 14], 700, R - x);
	return text(x, y, fit.text, { size: fit.size, weight: 700, fill: color });
}

function emptyState(g: Parameters<typeof glyph>[0], line1: string, line2: string): SegmentBody {
	return {
		tint: null,
		body:
			glyph(g, 34, 50, 34, C.textDim, 2) +
			shrunk(62, 47, line1, C.text3) +
			text(62, 66, fitText(line2, 13, 600, R - 62), { size: 13, weight: 600, fill: C.textDim }),
	};
}

/**
 * Strip text cosmetics that terminals and agents put in titles: leading spinner, braille and
 * dingbat symbols (e.g. Claude Code's eight-spoked asterisk tab prefix, U+2733), which also
 * force a fallback font. Covers U+2000..U+2BFF and U+2E00..U+2E7F.
 */
function isTitleJunk(cp: number): boolean {
	return (cp >= 0x2000 && cp <= 0x2bff) || (cp >= 0x2e00 && cp <= 0x2e7f) || cp === 0x20;
}

function cleanTitle(s: string): string {
	let i = 0;
	while (i < s.length && isTitleJunk(s.charCodeAt(i))) i++;
	return s.slice(i).trim();
}

// ---------------------------------------------------------------------------
// Session dial
// ---------------------------------------------------------------------------

function sessionRow(sessions: Session[], selectedId: string | null, y: number): string {
	const count = sessions.length;
	const maxDots = 28;
	const shown = Math.min(count, maxDots);
	const spacing = Math.max(6, Math.min(14, (CW - 20) / Math.max(1, shown)));
	const r = Math.max(2, Math.min(3.6, spacing * 0.27));
	const total = spacing * (shown - 1);
	const x0 = CX - total / 2 - (count > maxDots ? 10 : 0);
	let s = '';
	for (let i = 0; i < shown; i++) {
		const se = sessions[i] as Session;
		s += marker(classify(se), x0 + i * spacing, y, r, { selected: se.id === selectedId });
	}
	if (count > maxDots) s += text(x0 + total + 8, y + 4, `+${Math.min(999, count - maxDots)}`, { size: 11, weight: 700, fill: C.text3 });
	return s;
}

function sessionDial(f: Frame, v: Extract<SegmentView, { kind: 'session-dial' }>): SegmentBody {
	const sessions = Array.isArray(v.sessions) ? v.sessions : [];
	if (sessions.length === 0) return emptyState('terminal', 'No sessions', 'Run claude in a tab');
	const idx = sessions.findIndex((s) => s.id === v.selectedId);
	const sel = idx >= 0 ? (sessions[idx] as Session) : null;
	let body = '';
	if (!sel) {
		body += caption(L, 22, `${sessions.length} SESSION${sessions.length === 1 ? '' : 'S'}`, C.text3, 'start', 120);
		body += text(L, 54, 'Turn to select', { size: 17, weight: 700, fill: C.text2 });
		body += sessionRow(sessions, v.selectedId, 84);
		return { tint: null, body };
	}
	const st = classify(sel);
	const style = STYLE[st];
	body += caption(R, 22, `${idx + 1}/${sessions.length}`, C.text3, 'end');
	const word = stateWord(sel, st).toUpperCase();
	body += caption(L, 22, word, st === 'idle' || st === 'ended' ? C.text3 : style.color, 'start', 120);
	body += emblem(f, st, sel, 27, 50, 15);
	const tx = 52;
	const tw = R - tx;
	const fit = fitShrink(sessionTitle(sel), [20, 18, 16], 700, tw);
	body += text(tx, 52, fit.text, { size: fit.size, weight: 700, fill: st === 'idle' || st === 'ended' ? C.text2 : C.text });
	// Secondary: what it is doing, or what it waits for.
	let a = '';
	let clock = '';
	if (st === 'working') {
		const act = sel.activity;
		a = (!sel.discoveredOnly && act && (act.kind === 'tool' ? sanitize(act.tool) || 'Tool' : act.kind === 'thinking' ? 'Thinking' : act.kind === 'subagent' ? 'Agents' : 'Compacting')) || 'Working';
		const sum = !sel.discoveredOnly && act?.summary ? sanitize(act.summary) : '';
		if (sum) a = `${a} \u00B7 ${sum}`;
		clock = f.elapsed(sel.discoveredOnly ? sel.phaseSince : (sel.turnStartedAt ?? sel.phaseSince));
	} else if (st === 'permission') {
		a = sanitize(sel.pending?.tool) || sanitize(sel.pending?.summary) || stateWord(sel, st);
	} else if (st === 'question') {
		a = sanitize(sel.pending?.summary) || sanitize(sel.pending?.detail) || stateWord(sel, st);
	} else if (st === 'error' || st === 'error_ack') {
		a = sanitize(sel.lastError) || 'Turn failed';
	} else if (st === 'turn_complete' || st === 'done') {
		a = sanitize(sel.lastMessage) || 'Waiting for your prompt';
	} else {
		const proj = sanitize(sel.projectName);
		a = proj && proj !== sessionTitle(sel) ? proj : sanitize(sel.lastMessage) || stateWord(sel, st);
	}
	body += twoRuns(tx, 70, tw, 13, { text: a, color: C.text2 }, clock ? { text: clock, color: style.color } : null, 'start');
	body += sessionRow(sessions, v.selectedId, 85);
	// No state wash on segments: the strip band carries the strip-wide signal, and per-segment
	// washes made the strip look patchy.
	return { tint: null, body };
}

// ---------------------------------------------------------------------------
// Terminal dial
// ---------------------------------------------------------------------------

function terminalDial(_f: Frame, v: Extract<SegmentView, { kind: 'terminal-dial' }>): SegmentBody {
	const w = v.window;
	if (!w) return emptyState('terminal', 'No terminal', 'Open a terminal');
	const tabs = Array.isArray(w.tabs) ? w.tabs : [];
	const selIdx = tabs.findIndex((t) => t.isSelected);
	const sel = selIdx >= 0 ? tabs[selIdx] : undefined;
	const windows = Number.isFinite(v.windowCount) ? Math.max(1, Math.floor(v.windowCount)) : 1;
	let body = glyph('terminal', L + 8, 17, 16, C.cyan, 2.2);
	body += caption(L + 21, 22, tabs.length ? (selIdx >= 0 ? `TAB ${selIdx + 1}/${tabs.length}` : `${tabs.length} TABS`) : 'NO TABS', C.text2, 'start', 84);
	body += caption(R, 22, windows === 1 ? '1 WINDOW' : `${Math.min(windows, 99)} WINDOWS`, w.isForeground ? C.text3 : C.textDim, 'end', 84);
	const t1 = cleanTitle(sanitize(sel?.title)) || cleanTitle(sanitize(w.title)) || 'Terminal';
	const fit = fitShrink(t1, [19, 17, 15], 700, CW);
	body += text(L, 50, fit.text, { size: fit.size, weight: 700, fill: C.text });
	const wt = cleanTitle(sanitize(w.title));
	if (wt && wt !== t1) body += text(L, 68, fitText(wt, 13, 600, CW), { size: 13, weight: 600, fill: C.text3 });
	// Tab bar.
	const n = Math.min(tabs.length, 40);
	if (n > 0) {
		const gap = n > 20 ? 2 : 4;
		const pw = Math.min(26, (CW - gap * (n - 1)) / n);
		const total = pw * n + gap * (n - 1);
		const x0 = L + (CW - total) / 2;
		for (let i = 0; i < n; i++) {
			const on = i === selIdx;
			body += rect(x0 + i * (pw + gap), on ? 80 : 81.5, pw, on ? 7 : 4, 2, { fill: on ? C.cyan : C.line });
		}
	}
	return { tint: null, body };
}

// ---------------------------------------------------------------------------
// Answer dial
// ---------------------------------------------------------------------------

const KIND_LABEL: Record<string, string> = {
	permission: 'PERMISSION',
	question: 'QUESTION',
	plan: 'PLAN',
	elicitation: 'INPUT',
	other: 'DIALOG',
};

function answerDial(f: Frame, v: Extract<SegmentView, { kind: 'answer-dial' }>): SegmentBody {
	const t = v.target;
	if (!t) return emptyState('chat', 'No session', 'Select a session');
	const p = t.pending;
	const st = classify(t);
	if (!p) {
		const busy = st === 'working';
		return {
			tint: null,
			body:
				glyph(busy ? 'sparkles' : 'chat', 34, 50, 34, C.textDim, 2) +
				shrunk(62, 47, busy ? 'Working\u2026' : 'Nothing pending', C.text3) +
				text(62, 66, fitText(sessionTitle(t), 13, 600, R - 62), { size: 13, weight: 600, fill: C.textDim }),
		};
	}
	const isPerm = p.kind === 'permission';
	const vs: VState = isPerm ? 'permission' : 'question';
	const color = STYLE[vs].color;
	const lk = look(f, vs);
	const follow = displayedFollowUp(t);
	if (follow) {
		const questions = t.followUpQuestions!;
		const index = questions.findIndex((q) => q.id === follow.id);
		const count = questions.length > 1 ? ` ${index + 1}/${questions.length}` : '';
		const tag = pill(L, 9, `FOLLOW-UP${count}`, C.violet, { level: 1, size: 10, h: 16 });
		let body = tag.svg + caption(R, 21, sessionTitle(t), C.text2, 'end', CW - tag.width - 6);
		const lines = wrapText(sanitize(follow.summary) || 'Question', 14, 700, CW, 2);
		lines.forEach((line, i) => { body += text(L, 43 + 16 * i, line, { size: 14, weight: 700, fill: C.text }); });
		const choice = sanitize(follow.selectedOption ?? follow.options?.[0]) || 'Type in terminal';
		body += rect(L, 67, CW, 24, 5, { fill: C.violet, fo: 0.18 + lk.tint * 0.45, stroke: C.violet, sw: 1.4 });
		body += text(L + 7, 84, '›', { size: 17, weight: 700, fill: C.violet });
		body += text(L + 19, 83, fitText(choice, 13, 700, CW - 25), { size: 13, weight: 700, fill: C.text });
		return { tint: { color: C.violet, opacity: 0.08 + lk.tint * 0.25 }, body };
	}
	// The pill follows the state's rhythm: hard blink for permission, pulse for questions.
	const level = f.motion === 'off' ? 1 : lk.dark ? 1 : Math.min(1, 0.06 + lk.tint * 2);
	const pl = pill(L, 10, KIND_LABEL[p.kind] ?? 'DIALOG', color, { level, size: 11, h: 17 });
	let body = pl.svg;
	body += caption(R, 23, sessionTitle(t), C.text3, 'end', CW - pl.width - 8);

	const tool = sanitize(p.tool);
	const summary = sanitize(p.summary);
	const detail = sanitize(p.detail);
	const options = (Array.isArray(p.options) ? p.options : []).map((o) => sanitize(o)).filter((o) => o !== '');
	const head = isPerm ? tool || summary || 'Permission' : summary || detail || tool || 'Question';
	let sub = isPerm ? (tool ? summary || detail : detail) : summary ? detail : '';
	if (sub === head) sub = '';

	if (!isPerm) {
		// Questions: the question itself matters most; give it two lines when there is no detail.
		const lines = wrapText(head, 16, 700, CW, sub ? 1 : 2);
		lines.forEach((ln, i) => (body += text(L, 48 + i * 18, ln, { size: 16, weight: 700, fill: C.text })));
		if (sub && lines.length === 1) body += text(L, 66, fitText(sub, 13, 600, CW), { size: 13, weight: 600, fill: C.text2 });
	} else {
		const fit = fitShrink(head, isPerm ? [19, 17, 15] : [17, 15], 700, CW);
		body += text(L, 49, fit.text, { size: fit.size, weight: 700, fill: C.text });
		if (sub) body += text(L, 67, fitText(sub, 13, 600, CW), { size: 13, weight: 600, fill: C.text2 });
	}

	// Options as numbered chips, or the dial gestures when the options are unknown.
	if (options.length > 0) {
		let x = L;
		const y = 75;
		for (let i = 0; i < options.length; i++) {
			const num = `${i + 1}`;
			const room = R - x;
			if (room < 34) {
				body += text(R, y + 12, '\u2026', { size: 12, weight: 700, fill: C.text3, anchor: 'end' });
				break;
			}
			const lab = fitText(options[i] as string, 11, 600, Math.min(84, room - 22));
			const w = 20 + textWidth(lab, 11, 600) + 6;
			body += rect(x, y, w, 16, 8, { fill: C.lineSoft, stroke: C.line, sw: 1 });
			body += text(x + 9, y + 12, num, { size: 11, weight: 700, fill: color, anchor: 'middle' });
			body += text(x + 17, y + 12, lab, { size: 11, weight: 600, fill: C.text2 });
			x += w + 4;
		}
	} else {
		body += text(L, 87, 'Push: yes \u00B7 Turn: choose \u00B7 Hold: esc', { size: 11, weight: 600, fill: C.text3 });
	}
	return { tint: null, body };
}

// ---------------------------------------------------------------------------
// Activity dial
// ---------------------------------------------------------------------------

const TONE_STATE: Record<ActivityEntry['tone'], VState> = {
	info: 'idle',
	tool: 'working',
	attention: 'permission',
	success: 'turn_complete',
	error: 'error',
};

function activityDial(f: Frame, v: Extract<SegmentView, { kind: 'activity-dial' }>): SegmentBody {
	const t = v.target;
	if (!t) return emptyState('list', 'No session', 'Select a session');
	const st = classify(t);
	const style = STYLE[st];
	let body = '';
	// Header: session name, then state at the right (spinner and clock while working).
	let right = '';
	let rightW = 0;
	if (st === 'working') {
		const clock = f.elapsed(t.turnStartedAt ?? t.phaseSince);
		rightW = textWidth(clock, 12, 700) + 18;
		right += text(R, 22, clock, { size: 12, weight: 700, fill: C.cyan, anchor: 'end' });
		const cx = R - rightW + 6;
		const sp = f.motion === 'full' ? f.tick(100) % 8 : 2;
		right += circle(cx, 18, 5, { stroke: C.cyan, sw: 2, so: 0.25 });
		right += path(arcPath(cx, 18, 5, sp * 45, sp * 45 + 120), { stroke: C.cyan, sw: 2, cap: 'round' });
	} else {
		const word = stateWord(t, st).toUpperCase();
		rightW = textWidth(word, 12, 700) + 4;
		right += text(R, 22, word, { size: 12, weight: 700, fill: st === 'idle' || st === 'ended' ? C.text3 : style.color, anchor: 'end' });
	}
	body += caption(L, 22, sessionTitle(t), C.text2, 'start', CW - rightW - 8);
	body += right;

	// Entries for this session, newest last; show the last three.
	const all = (Array.isArray(v.recent) ? v.recent : []).filter((e) => e && typeof e.text === 'string');
	const entries = all.slice(-3);
	const lines: Array<{ st: VState; text: string }> = entries.map((e) => ({ st: TONE_STATE[e.tone] ?? 'idle', text: sanitize(e.text) || '\u2026' }));
	if (lines.length === 0) {
		const a = t.activity;
		if (a && !t.discoveredOnly) lines.push({ st: 'working', text: [sanitize(a.tool), sanitize(a.summary)].filter(Boolean).join(' \u00B7 ') || 'Thinking' });
		else lines.push({ st: 'idle', text: 'No activity yet' });
	}
	const base = [42, 59, 76];
	const offset = 3 - lines.length;
	lines.forEach((ln, i) => {
		const y = base[i + offset] as number;
		const newest = i === lines.length - 1;
		body += marker(ln.st, L + 4, y - 4.5, 3.6, { dim: !newest });
		body += text(L + 14, y, fitText(ln.text, 13, newest ? 600 : 400, CW - 14), {
			size: 13,
			weight: newest ? 600 : 400,
			fill: newest ? C.text : i === lines.length - 2 ? C.text2 : C.text3,
		});
	});

	// Context bar.
	const pct = t.usage?.contextUsedPct;
	if (typeof pct === 'number' && Number.isFinite(pct)) {
		const p = Math.max(0, Math.min(100, pct));
		const color = p >= 90 ? C.red : p >= 75 ? C.amber : C.cyan;
		const bw = CW - 40;
		body += rect(L, 83, bw, 4, 2, { fill: C.line });
		if (p > 0) body += rect(L, 83, Math.max(4, (bw * p) / 100), 4, 2, { fill: color });
		body += text(R, 88, `${Math.round(p)}%`, { size: 11, weight: 700, fill: p >= 75 ? color : C.text3, anchor: 'end' });
	}
	return { tint: null, body };
}

export function segmentBody(f: Frame, view: SegmentView): SegmentBody {
	switch (view.kind) {
		case 'session-dial':
			return sessionDial(f, view);
		case 'terminal-dial':
			return terminalDial(f, view);
		case 'answer-dial':
			return answerDial(f, view);
		case 'activity-dial':
			return activityDial(f, view);
		default:
			return { tint: null, body: glyph('question', CX, H / 2, 34, C.textDim) };
	}
}

export { activityGlyph };
