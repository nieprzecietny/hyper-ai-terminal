import type { NativeVoiceBinding } from '@hat/protocol';

/** Codex 0.172.0 shows the live call controls and both meters just above the composer. */
export const codexVoice: NativeVoiceBinding = {
	key: 'f8',
	mode: 'tap',
	screenState(rows) {
		const bottom = rows.map((line) => line.trim()).filter(Boolean).slice(-10);
		const composer = bottom.findLastIndex((line) => /^›(?:\s|$)/.test(line));
		if (composer < 0 || !bottom.slice(composer + 1).some((line) => line.includes(' · '))) return 'unknown';
		const above = bottom.slice(0, composer);
		const controls = above.findLastIndex((line) => /^voice\b.*\bf9 (?:un)?mute\b.*\/voice stop\s*$/i.test(line));
		if (controls >= 0 && /^mic\s+.+\s+codex\s+/i.test(above[controls + 1] ?? '') &&
			above.slice(controls + 2).every((line) => /^(?:[•◦]\s*)?Working\b/i.test(line))) return 'on';
		if (above.some((line) => /^voice\b|\bf9\b|\/voice stop|^mic\b/i.test(line))) return 'unknown';
		return 'off';
	},
};
