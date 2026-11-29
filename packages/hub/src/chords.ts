import type { KeyChord } from '@hat/protocol';
import { isModifierOnlyChord, parseKeyChord } from '@hat/protocol';

/** A chord that can be typed into a console: valid and not modifiers only ("ctrl+win" is global-only). */
export function isConsoleChord(chord: unknown): chord is KeyChord {
	if (typeof chord !== 'string') return false;
	try {
		return !isModifierOnlyChord(parseKeyChord(chord));
	} catch {
		return false;
	}
}

/** Any valid chord, including modifier-only ones (for global key input). */
export function isGlobalChord(chord: unknown): chord is KeyChord {
	if (typeof chord !== 'string') return false;
	try {
		parseKeyChord(chord);
		return true;
	} catch {
		return false;
	}
}
