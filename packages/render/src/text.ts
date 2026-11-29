/**
 * Untrusted text handling: sanitize, escape, estimate width, fit with an ellipsis.
 *
 * There is no text measuring API where the SVG is consumed, so widths are estimated from
 * Segoe UI advance tables (ASCII, measured) and coarse classes for everything else.
 */
import { ASCII_ADVANCE, ELLIPSIS_ADVANCE } from './metrics';

export type Weight = 400 | 600 | 700;

const ELLIPSIS = '\u2026';

// C0/C1 controls, DEL, bidi embedding/override/isolate controls, line/paragraph separators,
// BOM, non-characters, and anything XML 1.0 does not allow. Lone surrogates are handled separately.
const STRIP_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF\uFFF9-\uFFFB\uFFFE\uFFFF]/g;
const SPACE_RE = /[\t\n\r\u2028\u2029\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]+/g;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Hard cap on what is ever looked at: a key or segment never shows more than this. */
const MAX_INPUT = 400;

/** Removes control and formatting characters, collapses whitespace, trims. Never returns markup-unsafe text unescaped: escape separately. */
export function sanitize(input: unknown): string {
	if (input === null || input === undefined) return '';
	let s = typeof input === 'string' ? input : String(input);
	if (s.length > MAX_INPUT * 2) s = s.slice(0, MAX_INPUT * 2);
	s = s.replace(LONE_SURROGATE_RE, '').replace(SPACE_RE, ' ').replace(STRIP_RE, '').replace(/ {2,}/g, ' ').trim();
	if (s.length > MAX_INPUT) {
		// Do not split a surrogate pair.
		let end = MAX_INPUT;
		const c = s.charCodeAt(end - 1);
		if (c >= 0xd800 && c <= 0xdbff) end -= 1;
		s = s.slice(0, end);
	}
	return s;
}

const ESC_RE = /[&<>"']/g;
const ESC_MAP: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** XML-escapes text for element content and attribute values. */
export function escapeXml(s: string): string {
	return s.replace(ESC_RE, (c) => ESC_MAP[c] as string);
}

// ---------------------------------------------------------------------------
// Width estimation
// ---------------------------------------------------------------------------

const EXT_PICT_RE = /\p{Extended_Pictographic}/u;
const MARK_RE = /^[\p{M}\u200B-\u200D\uFE00-\uFE0F]$/u;

/** Advance of one code point in em, for non-ASCII. */
function advanceOf(cp: number, weight: Weight): number {
	if (cp < 127) return cp >= 32 ? (ASCII_ADVANCE[weight][cp - 32] as number) / 1000 : 0;
	if (cp === 0x2026) return ELLIPSIS_ADVANCE[weight] / 1000;
	// Wide: CJK, Hangul, kana, fullwidth forms.
	if (
		(cp >= 0x1100 && cp <= 0x115f) ||
		(cp >= 0x2e80 && cp <= 0xa4cf) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe30 && cp <= 0xfe4f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		cp >= 0x20000
	)
		return 1.0;
	if (cp >= 0x1f000) return 1.3; // emoji and symbols planes
	if (cp >= 0x2190 && cp <= 0x2bff) return 0.85; // arrows, symbols, dingbats
	if (cp >= 0x0400 && cp <= 0x04ff) return weight === 700 ? 0.68 : 0.64; // Cyrillic
	if (cp >= 0x0590 && cp <= 0x06ff) return 0.62; // Hebrew, Arabic
	if (cp >= 0x0e00 && cp <= 0x0e7f) return 0.6; // Thai
	return weight === 700 ? 0.62 : 0.58; // Latin extended, Greek and other scripts: a little wide on purpose
}

const segmenter: Intl.Segmenter | null =
	typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

const ASCII_ONLY_RE = /^[\x20-\x7e]*$/;

/** Splits into grapheme clusters (falls back to code points). */
export function graphemes(s: string): string[] {
	if (ASCII_ONLY_RE.test(s)) return s.split('');
	if (segmenter) {
		const out: string[] = [];
		for (const g of segmenter.segment(s)) out.push(g.segment);
		return out;
	}
	return Array.from(s);
}

/** Width of one grapheme cluster in em. */
function graphemeWidth(g: string, weight: Weight): number {
	if (g.length === 1) return advanceOf(g.charCodeAt(0), weight);
	if (EXT_PICT_RE.test(g)) return 1.3;
	let w = 0;
	for (const ch of g) {
		if (MARK_RE.test(ch)) continue;
		w += advanceOf(ch.codePointAt(0) as number, weight);
	}
	return w;
}

/** Estimated rendered width in px. */
export function textWidth(s: string, size: number, weight: Weight): number {
	let em = 0;
	if (ASCII_ONLY_RE.test(s)) {
		const table = ASCII_ADVANCE[weight];
		for (let i = 0; i < s.length; i++) em += (table[s.charCodeAt(i) - 32] as number) / 1000;
	} else {
		for (const g of graphemes(s)) em += graphemeWidth(g, weight);
	}
	return em * size;
}

// ---------------------------------------------------------------------------
// Fitting
// ---------------------------------------------------------------------------

/** Estimation error margin: fit to slightly less than the available width. */
const SAFETY = 0.96;

const fitCache = new Map<string, string>();
const FIT_CACHE_MAX = 4000;

/** Truncates already-sanitized text to `maxWidth` px with a trailing ellipsis. Returns unescaped text. */
export function fitText(s: string, size: number, weight: Weight, maxWidth: number): string {
	if (s === '') return s;
	const key = `${size}|${weight}|${maxWidth}|${s}`;
	const hit = fitCache.get(key);
	if (hit !== undefined) return hit;
	const limit = maxWidth * SAFETY;
	let result: string;
	if (textWidth(s, size, weight) <= limit) {
		result = s;
	} else {
		const ell = (ELLIPSIS_ADVANCE[weight] / 1000) * size;
		const parts = graphemes(s);
		let w = 0;
		let n = 0;
		for (; n < parts.length; n++) {
			const gw = graphemeWidth(parts[n] as string, weight) * size;
			if (w + gw + ell > limit) break;
			w += gw;
		}
		result = n === 0 ? ELLIPSIS : parts.slice(0, n).join('').trimEnd() + ELLIPSIS;
	}
	if (fitCache.size >= FIT_CACHE_MAX) fitCache.clear();
	fitCache.set(key, result);
	return result;
}

/**
 * Picks the largest size in `sizes` at which the text fits, else truncates at the smallest.
 * Returns unescaped text and the chosen size.
 */
export function fitShrink(s: string, sizes: readonly number[], weight: Weight, maxWidth: number): { text: string; size: number } {
	for (const size of sizes) {
		if (textWidth(s, size, weight) <= maxWidth * SAFETY) return { text: s, size };
	}
	const size = sizes[sizes.length - 1] as number;
	return { text: fitText(s, size, weight, maxWidth), size };
}

/**
 * Word-wraps into at most `maxLines` lines; the last line is truncated with an ellipsis.
 * Words longer than a line are broken between graphemes.
 */
export function wrapText(s: string, size: number, weight: Weight, maxWidth: number, maxLines: number): string[] {
	if (s === '') return [];
	const limit = maxWidth * SAFETY;
	if (textWidth(s, size, weight) <= limit) return [s];
	const words = s.split(' ');
	const lines: string[] = [];
	let line = '';
	let i = 0;
	while (i < words.length && lines.length < maxLines - 1) {
		const word = words[i] as string;
		const candidate = line === '' ? word : `${line} ${word}`;
		if (textWidth(candidate, size, weight) <= limit) {
			line = candidate;
			i++;
			continue;
		}
		if (line !== '') {
			lines.push(line);
			line = '';
			continue;
		}
		// A single word wider than the line: break it.
		const parts = graphemes(word);
		let w = 0;
		let n = 0;
		for (; n < parts.length; n++) {
			const gw = graphemeWidth(parts[n] as string, weight) * size;
			if (w + gw > limit) break;
			w += gw;
		}
		n = Math.max(1, n);
		lines.push(parts.slice(0, n).join(''));
		words[i] = parts.slice(n).join('');
	}
	const rest = [line, ...words.slice(i)].filter((p) => p !== '').join(' ');
	if (rest !== '') lines.push(fitText(rest, size, weight, maxWidth));
	return lines.slice(0, maxLines);
}
