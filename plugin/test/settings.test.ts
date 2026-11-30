import { describe, expect, it } from 'vitest';
import { ACTION_IDS, DEFAULT_HUB_SETTINGS } from '@hat/protocol';
import { MAX_SLOTS, normalizeActionSettings, parseKeysSetting, toTargetSpec } from '../src/settings/action';
import { DEFAULT_GLOBAL_SETTINGS, normalizeGlobalSettings, toHubSettings } from '../src/settings/global';

describe('global settings', () => {
	it('defaults for missing or malformed input', () => {
		expect(normalizeGlobalSettings(undefined)).toEqual(DEFAULT_GLOBAL_SETTINGS);
		expect(normalizeGlobalSettings(null)).toEqual(DEFAULT_GLOBAL_SETTINGS);
		expect(normalizeGlobalSettings([1, 2])).toEqual(DEFAULT_GLOBAL_SETTINGS);
		expect(normalizeGlobalSettings({ motion: 'wild', intensity: 3, voiceProvider: 'siri' })).toEqual(DEFAULT_GLOBAL_SETTINGS);
	});

	it('accepts form values (strings) and clamps numbers', () => {
		const g = normalizeGlobalSettings({
			motion: 'reduced',
			intensity: 'intense',
			focusOnSelect: 'false',
			selectFollowsAttention: true,
			attentionTimeoutSec: '300',
			voiceProvider: 'hotkey',
			voiceHotkey: ' ctrl+alt+d ',
			voiceHotkeyMode: 'hold',
			voiceNativeKey: 'not a key',
			newSessionCommand: '  claude --resume\n',
			newSessionCwd: 'C:\\work',
			newSessionPlacement: 'window',
		});
		expect(g).toMatchObject({
			motion: 'reduced',
			intensity: 'intense',
			focusOnSelect: false,
			selectFollowsAttention: true,
			attentionTimeoutSec: 300,
			voiceProvider: 'hotkey',
			voiceHotkey: 'ctrl+alt+d',
			voiceHotkeyMode: 'hold',
			voiceNativeKey: 'space',
			newSessionCommand: 'claude --resume',
			newSessionCwd: 'C:\\work',
			newSessionPlacement: 'window',
		});
		expect(normalizeGlobalSettings({ attentionTimeoutSec: 99999 }).attentionTimeoutSec).toBe(3600);
		expect(normalizeGlobalSettings({ attentionTimeoutSec: -5 }).attentionTimeoutSec).toBe(0);
		expect(normalizeGlobalSettings({ newSessionCommand: '   ' }).newSessionCommand).toBe('claude');
	});

	it('maps to hub settings', () => {
		expect(toHubSettings(DEFAULT_GLOBAL_SETTINGS)).toEqual({
			voice: DEFAULT_HUB_SETTINGS.voice,
			newSession: DEFAULT_HUB_SETTINGS.newSession,
			turnCompleteAttentionMs: DEFAULT_HUB_SETTINGS.turnCompleteAttentionMs,
			selectFollowsAttention: DEFAULT_HUB_SETTINGS.selectFollowsAttention,
		});
		const h = toHubSettings(normalizeGlobalSettings({ newSessionCwd: 'D:\\x', newSessionProfile: 'PowerShell', attentionTimeoutSec: 0 }));
		expect(h.newSession).toMatchObject({ cwd: 'D:\\x', profile: 'PowerShell' });
		expect(h.turnCompleteAttentionMs).toBe(0);
	});
});

describe('action settings', () => {
	it('never throws, whatever the input', () => {
		for (const id of ACTION_IDS) for (const raw of [undefined, null, 'x', 7, [], {}, { target: 5, slot: {}, keys: 3 }]) {
			expect(() => normalizeActionSettings(id, raw)).not.toThrow();
		}
	});

	it('targets: selected by default, 1-based slots in, 0-based out', () => {
		expect(normalizeActionSettings('deny', {}).target).toEqual({ kind: 'selected' });
		expect(normalizeActionSettings('deny', { target: 'attention' }).target).toEqual({ kind: 'attention' });
		expect(normalizeActionSettings('deny', { target: 'slot', targetSlot: '3' }).target).toEqual({ kind: 'slot', index: 2 });
		expect(normalizeActionSettings('deny', { target: 'slot', targetSlot: 99 }).target).toEqual({ kind: 'slot', index: MAX_SLOTS - 1 });
		expect(normalizeActionSettings('deny', { target: 'slot' }).target).toEqual({ kind: 'slot', index: 0 });
		expect(toTargetSpec({ kind: 'slot', index: 2 })).toEqual({ kind: 'slot', index: 2 });
	});

	it('session slot: automatic unless a slot number is set', () => {
		expect(normalizeActionSettings('session-slot', {})).toEqual({ fixedIndex: null });
		expect(normalizeActionSettings('session-slot', { slot: 'auto' })).toEqual({ fixedIndex: null });
		expect(normalizeActionSettings('session-slot', { slot: '4' })).toEqual({ fixedIndex: 3 });
		expect(normalizeActionSettings('session-slot', { slot: 0 })).toEqual({ fixedIndex: 0 });
	});

	it('prompt keeps line breaks, strips control characters, derives a label', () => {
		const s = normalizeActionSettings('send-prompt', { text: 'line one\r\nline two\u0007', submit: 'false' });
		expect(s).toMatchObject({ text: 'line one\nline two', label: 'line one', submit: false, icon: null });
		expect(normalizeActionSettings('send-prompt', {})).toMatchObject({ text: '', label: 'Prompt', submit: true });
	});

	it('keys: valid chords kept, invalid ones reported', () => {
		expect(parseKeysSetting('esc, shift+tab  enter')).toEqual({ keys: ['esc', 'shift+tab', 'enter'], invalid: [] });
		expect(parseKeysSetting('ctrl+o hyper+x')).toEqual({ keys: ['ctrl+o'], invalid: ['hyper+x'] });
		expect(normalizeActionSettings('send-keys', { keys: 'ctrl+o', label: '' })).toMatchObject({ label: 'ctrl+o', keys: ['ctrl+o'] });
	});

	it('new session and push to talk', () => {
		expect(normalizeActionSettings('new-session', {})).toEqual({ label: 'New session', command: '', cwd: '', placement: 'default' });
		expect(normalizeActionSettings('push-to-talk', { mode: 'toggle' }).mode).toBe('toggle');
		expect(normalizeActionSettings('push-to-talk', { mode: 'hold-enter' }).mode).toBe('hold-enter');
		expect(normalizeActionSettings('push-to-talk', { mode: 'shout' }).mode).toBe('hold');
		expect(normalizeActionSettings('approve', { scope: 'session' }).scope).toBe('session');
	});
});
