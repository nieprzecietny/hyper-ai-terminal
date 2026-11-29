import { describe, expect, it } from 'vitest';
import {
	formatKeyChord,
	isModifierOnlyChord,
	isValidKeyChord,
	parseKeyChord,
	pipeNameFor,
	resolvePipePath,
	splitKeyChords,
} from '../src';

describe('parseKeyChord', () => {
	it('parses named keys and aliases', () => {
		expect(parseKeyChord('enter')).toEqual({ modifiers: [], key: 'enter', char: null });
		expect(parseKeyChord('Escape')).toEqual({ modifiers: [], key: 'esc', char: null });
		expect(parseKeyChord('PgDn')).toEqual({ modifiers: [], key: 'pagedown', char: null });
	});

	it('parses modifiers in canonical order', () => {
		expect(parseKeyChord('shift+ctrl+o')).toEqual({ modifiers: ['ctrl', 'shift'], key: null, char: 'o' });
		expect(parseKeyChord('shift+tab')).toEqual({ modifiers: ['shift'], key: 'tab', char: null });
		expect(parseKeyChord('win+h')).toEqual({ modifiers: ['win'], key: null, char: 'h' });
	});

	it('keeps literal characters case-sensitive, including "+"', () => {
		expect(parseKeyChord('A')).toEqual({ modifiers: [], key: null, char: 'A' });
		expect(parseKeyChord('+')).toEqual({ modifiers: [], key: null, char: '+' });
		expect(parseKeyChord('ctrl+plus')).toEqual({ modifiers: ['ctrl'], key: 'plus', char: null });
	});

	it('rejects invalid chords', () => {
		for (const bad of ['', '  ', 'ctrl+', 'hyper+a', 'ctrl+banana', 'a+b']) {
			expect(isValidKeyChord(bad), bad).toBe(false);
		}
	});

	it('accepts modifier-only chords', () => {
		expect(parseKeyChord('win+ctrl')).toEqual({ modifiers: ['ctrl', 'win'], key: null, char: null });
		expect(parseKeyChord('alt')).toEqual({ modifiers: ['alt'], key: null, char: null });
		expect(isModifierOnlyChord(parseKeyChord('ctrl+win'))).toBe(true);
		expect(isModifierOnlyChord(parseKeyChord('ctrl+a'))).toBe(false);
		expect(formatKeyChord(parseKeyChord('win+ctrl'))).toBe('ctrl+win');
	});

	it('round-trips through formatKeyChord', () => {
		for (const chord of ['enter', 'ctrl+shift+o', 'shift+tab', 'f13', 'a']) {
			expect(formatKeyChord(parseKeyChord(chord))).toBe(chord);
		}
		expect(formatKeyChord(parseKeyChord('+'))).toBe('plus');
	});
});

describe('splitKeyChords', () => {
	it('splits on whitespace and commas', () => {
		expect(splitKeyChords('esc esc')).toEqual(['esc', 'esc']);
		expect(splitKeyChords(' shift+tab, enter ')).toEqual(['shift+tab', 'enter']);
	});
});

describe('pipe names', () => {
	it('derives a per-user name', () => {
		expect(pipeNameFor('Jane Doe')).toBe('hyper-ai-terminal.v1.jane_doe');
		expect(pipeNameFor('')).toBe('hyper-ai-terminal.v1.user');
	});

	it('prefers the override', () => {
		expect(resolvePipePath({ USERNAME: 'x', HAT_PIPE: 'test-pipe' })).toBe('\\\\.\\pipe\\test-pipe');
		expect(resolvePipePath({ USERNAME: 'Dev' })).toBe('\\\\.\\pipe\\hyper-ai-terminal.v1.dev');
	});
});
