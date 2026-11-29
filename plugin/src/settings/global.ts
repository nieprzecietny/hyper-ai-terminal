/**
 * Plugin-wide settings, stored as Stream Deck global settings and edited from the property
 * inspectors. Keys are flat so that sdpi-components can bind each one with `setting="..." global`.
 */
import {
	DEFAULT_HUB_SETTINGS,
	isValidKeyChord,
	type HubSettings,
	type KeyChord,
	type RenderContext,
	type VoiceProviderId,
} from '@hat/protocol';

export interface GlobalSettings {
	motion: RenderContext['motion'];
	intensity: RenderContext['intensity'];
	/** Selecting a session from the deck also brings its terminal to the foreground. */
	focusOnSelect: boolean;

	voiceProvider: VoiceProviderId;
	voiceNativeKey: KeyChord;
	voiceNativeMode: 'hold' | 'tap';
	voiceHotkey: KeyChord;
	voiceHotkeyMode: 'hold' | 'tap';

	newSessionCommand: string;
	/** Empty: the terminal's default folder. */
	newSessionCwd: string;
	newSessionPlacement: 'tab' | 'window';
	/** Empty: the default Windows Terminal profile. */
	newSessionProfile: string;

	/** Seconds a finished turn keeps demanding attention. 0: until acknowledged. */
	attentionTimeoutSec: number;
	selectFollowsAttention: boolean;
}

export const MAX_ATTENTION_TIMEOUT_SEC = 3600;

export const DEFAULT_GLOBAL_SETTINGS: GlobalSettings = {
	motion: 'full',
	intensity: 'normal',
	focusOnSelect: true,
	voiceProvider: DEFAULT_HUB_SETTINGS.voice.provider,
	voiceNativeKey: DEFAULT_HUB_SETTINGS.voice.nativeKey,
	voiceNativeMode: DEFAULT_HUB_SETTINGS.voice.nativeMode,
	voiceHotkey: DEFAULT_HUB_SETTINGS.voice.hotkey,
	voiceHotkeyMode: DEFAULT_HUB_SETTINGS.voice.hotkeyMode,
	newSessionCommand: DEFAULT_HUB_SETTINGS.newSession.command,
	newSessionCwd: DEFAULT_HUB_SETTINGS.newSession.cwd ?? '',
	newSessionPlacement: DEFAULT_HUB_SETTINGS.newSession.placement,
	newSessionProfile: DEFAULT_HUB_SETTINGS.newSession.profile ?? '',
	attentionTimeoutSec: Math.round(DEFAULT_HUB_SETTINGS.turnCompleteAttentionMs / 1000),
	selectFollowsAttention: DEFAULT_HUB_SETTINGS.selectFollowsAttention,
};

// ---------------------------------------------------------------------------
// Small coercion helpers shared with the action settings. Settings come from HTML forms
// (strings), from older versions, or from hand-edited profiles: never trust their types.
// ---------------------------------------------------------------------------

export type Raw = Record<string, unknown>;

export function asRecord(value: unknown): Raw {
	return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : {};
}

export function pickEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
	return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

export function pickBool(value: unknown, fallback: boolean): boolean {
	if (typeof value === 'boolean') return value;
	if (value === 'true' || value === 1 || value === '1' || value === 'on') return true;
	if (value === 'false' || value === 0 || value === '0' || value === 'off') return false;
	return fallback;
}

export function pickInt(value: unknown, min: number, max: number, fallback: number): number {
	const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, Math.round(n)));
}

/** Trimmed single-line string with a length cap. */
export function pickString(value: unknown, fallback: string, maxLength = 200): string {
	if (typeof value !== 'string') return fallback;
	return value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLength);
}

export function pickChord(value: unknown, fallback: KeyChord): KeyChord {
	if (typeof value !== 'string') return fallback;
	const chord = value.trim();
	return chord !== '' && isValidKeyChord(chord) ? chord : fallback;
}

const VOICE_PROVIDERS: readonly VoiceProviderId[] = ['agent-native', 'windows-voice-typing', 'hotkey'];
const MODES = ['hold', 'tap'] as const;

export function normalizeGlobalSettings(raw: unknown): GlobalSettings {
	const r = asRecord(raw);
	const d = DEFAULT_GLOBAL_SETTINGS;
	return {
		motion: pickEnum(r.motion, ['full', 'reduced', 'off'] as const, d.motion),
		intensity: pickEnum(r.intensity, ['calm', 'normal', 'intense'] as const, d.intensity),
		focusOnSelect: pickBool(r.focusOnSelect, d.focusOnSelect),
		voiceProvider: pickEnum(r.voiceProvider, VOICE_PROVIDERS, d.voiceProvider),
		voiceNativeKey: pickChord(r.voiceNativeKey, d.voiceNativeKey),
		voiceNativeMode: pickEnum(r.voiceNativeMode, MODES, d.voiceNativeMode),
		voiceHotkey: pickChord(r.voiceHotkey, d.voiceHotkey),
		voiceHotkeyMode: pickEnum(r.voiceHotkeyMode, MODES, d.voiceHotkeyMode),
		newSessionCommand: pickString(r.newSessionCommand, d.newSessionCommand, 500) || d.newSessionCommand,
		newSessionCwd: pickString(r.newSessionCwd, d.newSessionCwd, 1000),
		newSessionPlacement: pickEnum(r.newSessionPlacement, ['tab', 'window'] as const, d.newSessionPlacement),
		newSessionProfile: pickString(r.newSessionProfile, d.newSessionProfile, 200),
		attentionTimeoutSec: pickInt(r.attentionTimeoutSec, 0, MAX_ATTENTION_TIMEOUT_SEC, d.attentionTimeoutSec),
		selectFollowsAttention: pickBool(r.selectFollowsAttention, d.selectFollowsAttention),
	};
}

/** The part of the hub's settings the user controls. */
export function toHubSettings(g: GlobalSettings): Partial<HubSettings> {
	return {
		voice: {
			provider: g.voiceProvider,
			nativeKey: g.voiceNativeKey,
			nativeMode: g.voiceNativeMode,
			hotkey: g.voiceHotkey,
			hotkeyMode: g.voiceHotkeyMode,
		},
		newSession: {
			command: g.newSessionCommand,
			cwd: g.newSessionCwd === '' ? null : g.newSessionCwd,
			placement: g.newSessionPlacement,
			profile: g.newSessionProfile === '' ? null : g.newSessionProfile,
		},
		turnCompleteAttentionMs: g.attentionTimeoutSec * 1000,
		selectFollowsAttention: g.selectFollowsAttention,
	};
}

export function renderContextOf(g: GlobalSettings, now: number): RenderContext {
	return { now, motion: g.motion, intensity: g.intensity };
}
