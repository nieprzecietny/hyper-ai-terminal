/**
 * Key chord notation used everywhere a key press is described.
 *
 * Grammar: zero or more modifiers, then exactly one key, joined by "+".
 *   "enter"  "esc"  "shift+tab"  "ctrl+o"  "alt+m"  "win+h"  "pageup"  "f13"  "a"  "?"  "plus"
 *
 * - Modifiers: ctrl, alt, shift, win. (`win` is only meaningful for global key input.)
 * - Key: a named key (NAMED_KEYS) or a single printable character, taken literally and
 *   case-sensitively ("A" types a capital A). The "+" character is written "plus".
 * - A chord made of modifiers only ("ctrl+win", "alt") is valid for global key input, where
 *   dictation tools use such chords as hold-to-talk hotkeys. It has no meaning for console
 *   input: `TerminalController.sendInput` rejects it.
 */
export type KeyChord = string;

export const KEY_MODIFIERS = ['ctrl', 'alt', 'shift', 'win'] as const;
export type KeyModifier = (typeof KEY_MODIFIERS)[number];

export const NAMED_KEYS = [
	'enter',
	'esc',
	'tab',
	'space',
	'backspace',
	'delete',
	'insert',
	'up',
	'down',
	'left',
	'right',
	'home',
	'end',
	'pageup',
	'pagedown',
	'plus',
	'f1',
	'f2',
	'f3',
	'f4',
	'f5',
	'f6',
	'f7',
	'f8',
	'f9',
	'f10',
	'f11',
	'f12',
	'f13',
	'f14',
	'f15',
	'f16',
	'f17',
	'f18',
	'f19',
	'f20',
	'f21',
	'f22',
	'f23',
	'f24',
] as const;
export type NamedKey = (typeof NAMED_KEYS)[number];

const KEY_ALIASES: Record<string, NamedKey> = {
	escape: 'esc',
	return: 'enter',
	del: 'delete',
	ins: 'insert',
	pgup: 'pageup',
	pgdn: 'pagedown',
	pgdown: 'pagedown',
	spacebar: 'space',
};

const MODIFIER_ALIASES: Record<string, KeyModifier> = {
	control: 'ctrl',
	option: 'alt',
	meta: 'alt',
	windows: 'win',
	super: 'win',
};

export interface ParsedKeyChord {
	/** Modifiers in canonical order (ctrl, alt, shift, win), without duplicates. */
	modifiers: KeyModifier[];
	/** Set when the key is a named key. */
	key: NamedKey | null;
	/** Set when the key is a literal character (exactly one code point). */
	char: string | null;
}

/** True for a chord that consists of modifiers only (valid for global key input only). */
export function isModifierOnlyChord(parsed: ParsedKeyChord): boolean {
	return parsed.key === null && parsed.char === null;
}

/** Parses a chord. Throws an Error with a readable message when the chord is invalid. */
export function parseKeyChord(chord: KeyChord): ParsedKeyChord {
	const raw = chord.trim();
	if (raw === '') throw new Error('Empty key chord');

	// A single character is always a literal, including "+".
	if ([...raw].length === 1) return { modifiers: [], key: null, char: raw };

	const parts = raw.split('+').map((p) => p.trim());
	if (parts.some((p) => p === '')) throw new Error(`Invalid key chord "${chord}": use "plus" for the + key`);

	const asModifier = (part: string): KeyModifier | undefined => {
		const lower = part.toLowerCase();
		return (KEY_MODIFIERS as readonly string[]).includes(lower) ? (lower as KeyModifier) : MODIFIER_ALIASES[lower];
	};

	const keyPart = parts[parts.length - 1] as string;
	const found = new Set<KeyModifier>();
	for (const part of parts.slice(0, -1)) {
		const modifier = asModifier(part);
		if (!modifier) throw new Error(`Invalid key chord "${chord}": unknown modifier "${part}"`);
		found.add(modifier);
	}

	// Modifiers only, e.g. "ctrl+win".
	const lastAsModifier = asModifier(keyPart);
	if (lastAsModifier) {
		found.add(lastAsModifier);
		return { modifiers: KEY_MODIFIERS.filter((m) => found.has(m)), key: null, char: null };
	}

	const modifiers = KEY_MODIFIERS.filter((m) => found.has(m));

	const lowerKey = keyPart.toLowerCase();
	const named = (NAMED_KEYS as readonly string[]).includes(lowerKey) ? (lowerKey as NamedKey) : KEY_ALIASES[lowerKey];
	if (named) return { modifiers, key: named, char: null };
	if ([...keyPart].length === 1) return { modifiers, key: null, char: keyPart };
	throw new Error(`Invalid key chord "${chord}": unknown key "${keyPart}"`);
}

/** Canonical text form of a parsed chord. */
export function formatKeyChord(parsed: ParsedKeyChord): KeyChord {
	if (isModifierOnlyChord(parsed)) return parsed.modifiers.join('+');
	const key = parsed.key ?? (parsed.char === '+' ? 'plus' : (parsed.char ?? ''));
	return [...parsed.modifiers, key].join('+');
}

export function isValidKeyChord(chord: string): boolean {
	try {
		parseKeyChord(chord);
		return true;
	} catch {
		return false;
	}
}

/** Splits user text such as "esc esc" or "shift+tab, enter" into chords (separators: whitespace, commas). */
export function splitKeyChords(text: string): KeyChord[] {
	return text
		.split(/[\s,]+/)
		.map((p) => p.trim())
		.filter((p) => p !== '');
}
