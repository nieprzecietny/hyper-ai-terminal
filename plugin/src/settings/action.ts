/**
 * Per-action settings: what the property inspector stores, and its normalized form.
 * Normalization never throws; anything malformed falls back to the default.
 */
import {
	ICON_NAMES,
	isValidKeyChord,
	splitKeyChords,
	type ActionId,
	type IconName,
	type KeyChord,
	type TargetSpec,
} from '@hat/protocol';
import { asRecord, pickBool, pickEnum, pickInt, pickString, type Raw } from './global';

/** Highest fixed slot the property inspector offers. */
export const MAX_SLOTS = 16;

export type TargetSetting = { kind: 'selected' } | { kind: 'attention' } | { kind: 'slot'; index: number };

export interface SlotSettings {
	/** null: automatic by key position. Otherwise a fixed 0-based session index. */
	fixedIndex: number | null;
}

export interface ApproveSettings {
	target: TargetSetting;
	scope: 'once' | 'session';
}

export interface TargetOnlySettings {
	target: TargetSetting;
}

export interface VoiceKeySettings {
	target: TargetSetting;
	/**
	 * hold: talk while the key is held. toggle: press to start, press again to stop.
	 * hold-enter: like hold, and a short press sends Enter (submits the prompt); dictation then
	 * starts only once the press has outlasted a tap.
	 */
	mode: 'hold' | 'hold-enter' | 'toggle';
}

export interface PromptSettings {
	target: TargetSetting;
	label: string;
	text: string;
	submit: boolean;
	icon: IconName | null;
}

export interface KeysSettings {
	target: TargetSetting;
	operation: 'chords' | 'transcript';
	label: string;
	keys: KeyChord[];
	/** Chords the user typed that are not valid. A non-empty list disables the key. */
	invalid: string[];
	icon: IconName | null;
}

export interface NewSessionActionSettings {
	label: string;
	/** Empty: use the global setting. */
	command: string;
	cwd: string;
	placement: 'default' | 'tab' | 'window';
}

export interface NavSettings {
	direction: 'tab-prev' | 'tab-next' | 'window-prev' | 'window-next';
}

export type EmptySettings = Record<string, never>;

export interface ActionSettingsMap {
	'session-slot': SlotSettings;
	'next-attention': EmptySettings;
	approve: ApproveSettings;
	deny: TargetOnlySettings;
	interrupt: TargetOnlySettings;
	'push-to-talk': VoiceKeySettings;
	'cycle-mode': TargetOnlySettings;
	'send-prompt': PromptSettings;
	'send-keys': KeysSettings;
	'new-session': NewSessionActionSettings;
	'terminal-nav': NavSettings;
	overview: EmptySettings;
	usage: TargetOnlySettings;
	'session-dial': EmptySettings;
	'terminal-dial': EmptySettings;
	'answer-dial': TargetOnlySettings;
	'activity-dial': TargetOnlySettings;
}

export type ActionSettings = ActionSettingsMap[ActionId];

export function normalizeTarget(r: Raw): TargetSetting {
	const kind = pickEnum(r.target, ['selected', 'attention', 'slot'] as const, 'selected');
	if (kind !== 'slot') return { kind };
	// The property inspector shows slots 1-based.
	return { kind: 'slot', index: pickInt(r.targetSlot, 1, MAX_SLOTS, 1) - 1 };
}

export function toTargetSpec(t: TargetSetting): TargetSpec {
	return t.kind === 'slot' ? { kind: 'slot', index: t.index } : { kind: t.kind };
}

function pickIcon(value: unknown): IconName | null {
	return typeof value === 'string' && (ICON_NAMES as readonly string[]).includes(value) ? (value as IconName) : null;
}

/** Multi-line text for prompts: normalized line endings, no other control characters. */
function pickText(value: unknown, maxLength = 4000): string {
	if (typeof value !== 'string') return '';
	return value
		.replace(/\r\n?/g, '\n')
		.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
		.slice(0, maxLength);
}

export function parseKeysSetting(text: string): { keys: KeyChord[]; invalid: string[] } {
	const keys: KeyChord[] = [];
	const invalid: string[] = [];
	for (const chord of splitKeyChords(text).slice(0, 32)) (isValidKeyChord(chord) ? keys : invalid).push(chord);
	return { keys, invalid };
}

export function normalizeActionSettings<A extends ActionId>(id: A, raw: unknown): ActionSettingsMap[A];
export function normalizeActionSettings(id: ActionId, raw: unknown): ActionSettings {
	const r = asRecord(raw);
	switch (id) {
		case 'session-slot': {
			const slot = r.slot;
			const auto = slot === undefined || slot === null || slot === '' || slot === 'auto';
			return { fixedIndex: auto ? null : pickInt(slot, 1, MAX_SLOTS, 1) - 1 };
		}
		case 'approve':
			return { target: normalizeTarget(r), scope: pickEnum(r.scope, ['once', 'session'] as const, 'once') };
		case 'deny':
		case 'interrupt':
		case 'cycle-mode':
		case 'usage':
		case 'answer-dial':
		case 'activity-dial':
			return { target: normalizeTarget(r) };
		case 'push-to-talk':
			return { target: normalizeTarget(r), mode: pickEnum(r.mode, ['hold', 'hold-enter', 'toggle'] as const, 'hold') };
		case 'send-prompt': {
			const text = pickText(r.text);
			const fallbackLabel = text.split('\n')[0]?.trim().slice(0, 40) || 'Prompt';
			return {
				target: normalizeTarget(r),
				text,
				label: pickString(r.label, '', 40) || fallbackLabel,
				submit: pickBool(r.submit, true),
				icon: pickIcon(r.icon),
			};
		}
		case 'send-keys': {
			const operation = pickEnum(r.operation, ['chords', 'transcript'] as const, 'chords');
			const { keys, invalid } = parseKeysSetting(operation === 'chords' && typeof r.keys === 'string' ? r.keys : '');
			return {
				target: normalizeTarget(r),
				operation,
				keys,
				invalid,
				label: pickString(r.label, '', 40) || (operation === 'transcript' ? 'Transcript' : keys.join(' ') || 'Keys'),
				icon: pickIcon(r.icon),
			};
		}
		case 'new-session':
			return {
				label: pickString(r.label, '', 40) || 'New session',
				command: pickString(r.command, '', 500),
				cwd: pickString(r.cwd, '', 1000),
				placement: pickEnum(r.placement, ['default', 'tab', 'window'] as const, 'default'),
			};
		case 'terminal-nav':
			return {
				direction: pickEnum(r.direction, ['tab-prev', 'tab-next', 'window-prev', 'window-next'] as const, 'tab-next'),
			};
		case 'next-attention':
		case 'overview':
		case 'session-dial':
		case 'terminal-dial':
			return {};
	}
}
