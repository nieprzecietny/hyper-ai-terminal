import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminalError } from '@hat/protocol';
import { createClaudeCodeAdapter } from '../src/adapters/claude-code';
import { createHubInternal } from '../src/hub';
import { join } from 'node:path';
import { ev, fakeTerminal, REPO_ROOT } from './helpers';

const CC = 'claude-code';
const sel = { kind: 'selected' } as const;

function setup(settings: Record<string, unknown> = {}) {
	const terminal = fakeTerminal();
	const hub = createHubInternal({
		terminal,
		adapters: [createClaudeCodeAdapter({ discover: false, integration: { claudeHome: join(REPO_ROOT, '.tmp', 'hub', 'no-home') } })],
		noPipe: true,
		settings: { discoverIntervalMs: 0, ...settings },
		voiceRepeatMs: 70,
	});
	const session = (key = 's', pid = 4321) => {
		hub.dispatch(ev(key, 'session.started', { at: 1, context: { cwd: 'C:\\src\\shop', terminal: { kind: 'windows-terminal', pid, wtSession: 'wt-guid' } } }, CC));
		return `${CC}:${key}`;
	};
	return { hub, terminal, session };
}

describe('commands: phase guards (section 7)', () => {
	it('approve, deny, confirm and navigate need an open dialog; interrupt needs a running turn', async () => {
		const { hub, terminal, session } = setup();
		session();
		for (const command of [{ type: 'approve' }, { type: 'deny' }, { type: 'confirm' }, { type: 'navigate', direction: 'down' }, { type: 'interrupt' }] as const) {
			const r = await hub.perform(sel, command);
			expect(r, command.type).toMatchObject({ ok: false, reason: 'wrong-phase', sessionId: `${CC}:s` });
		}
		expect(terminal.calls).toHaveLength(0);
	});

	it('refuses typing text or Shift+Tab into an open dialog', async () => {
		const { hub, terminal, session } = setup();
		session();
		hub.dispatch(ev('s', 'prompt.submitted', { at: 2 }, CC));
		hub.dispatch(ev('s', 'permission.requested', { tool: 'Bash', options: ['Yes', 'No'], at: 3 }, CC));
		expect(await hub.perform(sel, { type: 'sendText', text: '2', submit: true })).toMatchObject({ reason: 'wrong-phase' });
		expect(await hub.perform(sel, { type: 'cycleMode' })).toMatchObject({ reason: 'wrong-phase' });
		expect(terminal.calls).toHaveLength(0);
	});

	it('ended sessions accept nothing but focus', async () => {
		const { hub, session } = setup();
		session();
		hub.dispatch(ev('s', 'session.ended', { at: 5 }, CC));
		expect(await hub.perform(sel, { type: 'sendText', text: 'x', submit: false })).toMatchObject({ reason: 'wrong-phase' });
		expect(await hub.perform(sel, { type: 'focus' })).toMatchObject({ ok: true });
	});
});

describe('commands: routing to the terminal', () => {
	it('approve sends "1" to the session pid and resolves the dialog optimistically', async () => {
		const { hub, terminal, session } = setup();
		session();
		hub.dispatch(ev('s', 'prompt.submitted', { at: 2 }, CC));
		hub.dispatch(ev('s', 'permission.requested', { tool: 'Bash', options: ['Yes', "Yes, and don't ask again", 'No'], at: 3 }, CC));
		const r = await hub.perform({ kind: 'attention' }, { type: 'approve' });
		expect(r).toEqual({ ok: true, sessionId: `${CC}:s` });
		expect(terminal.calls[0]).toEqual({ op: 'sendInput', target: { pid: 4321, wtSession: 'wt-guid' }, input: [{ kind: 'keys', keys: ['1'] }] });
		expect(hub.getSnapshot().sessions[0]!.phase).toBe('working');
	});

	it('approve for the session picks option 2 only when the dialog offers it', async () => {
		const { hub, terminal, session } = setup();
		session();
		hub.dispatch(ev('s', 'prompt.submitted', { at: 2 }, CC));
		hub.dispatch(ev('s', 'permission.requested', { tool: 'Bash', options: ['Yes', 'No'], at: 3 }, CC));
		expect(await hub.perform(sel, { type: 'approve', scope: 'session' })).toMatchObject({ ok: false, reason: 'unsupported' });
		hub.dispatch(ev('s', 'permission.requested', { tool: 'Edit', options: ['Yes', "Yes, and don't ask again", 'No'], at: 4 }, CC));
		expect(await hub.perform(sel, { type: 'approve', scope: 'session' })).toMatchObject({ ok: true });
		expect(terminal.keysSent()).toEqual(['2']);
	});

	it('deny sends Esc and ends the turn (Claude Code fires no hook for it)', async () => {
		const { hub, terminal, session } = setup();
		session();
		hub.dispatch(ev('s', 'prompt.submitted', { at: 2 }, CC));
		hub.dispatch(ev('s', 'permission.requested', { tool: 'Bash', at: 3 }, CC));
		expect(await hub.perform(sel, { type: 'deny' })).toMatchObject({ ok: true });
		expect(terminal.keysSent()).toEqual(['esc']);
		const s = hub.getSnapshot().sessions[0]!;
		expect(s.phase).toBe('idle');
		expect(s.attention).toBeNull();
	});

	it('interrupt sends Esc while working', async () => {
		const { hub, terminal, session } = setup();
		session();
		hub.dispatch(ev('s', 'prompt.submitted', { at: 2 }, CC));
		expect(await hub.perform(sel, { type: 'interrupt' })).toMatchObject({ ok: true });
		expect(terminal.keysSent()).toEqual(['esc']);
		expect(hub.getSnapshot().sessions[0]!.phase).toBe('idle');
	});

	it('navigates, cycles the mode, sends text and keys', async () => {
		const { hub, terminal, session } = setup();
		session();
		expect(await hub.perform(sel, { type: 'cycleMode' })).toMatchObject({ ok: true });
		expect(await hub.perform(sel, { type: 'sendText', text: 'continue', submit: true })).toMatchObject({ ok: true });
		expect(await hub.perform(sel, { type: 'sendText', text: 'two\nlines', submit: false })).toMatchObject({ ok: true });
		expect(await hub.perform(sel, { type: 'sendKeys', keys: ['esc', 'esc'] })).toMatchObject({ ok: true });
		expect(await hub.perform(sel, { type: 'sendKeys', keys: ['ctrl+nonsense'] })).toMatchObject({ reason: 'unsupported' });
		expect(await hub.perform(sel, { type: 'toggleTranscript' })).toMatchObject({ ok: true });
		hub.dispatch(ev('s', 'prompt.submitted', { at: 2 }, CC));
		hub.dispatch(ev('s', 'question.asked', { kind: 'question', options: ['a', 'b', 'c'], at: 3 }, CC));
		expect(await hub.perform(sel, { type: 'navigate', direction: 'down', count: 2 })).toMatchObject({ ok: true });
		expect(await hub.perform(sel, { type: 'confirm' })).toMatchObject({ ok: true });
		const inputs = terminal.calls.filter((c) => c.op === 'sendInput').map((c) => (c.op === 'sendInput' ? c.input : []));
		expect(inputs).toEqual([
			[{ kind: 'keys', keys: ['shift+tab'] }],
			[{ kind: 'text', text: 'continue' }, { kind: 'delay', ms: 60 }, { kind: 'keys', keys: ['enter'] }],
			[{ kind: 'paste', text: 'two\nlines' }],
			[{ kind: 'keys', keys: ['esc', 'esc'] }],
			[{ kind: 'keys', keys: ['ctrl+o'] }],
			[{ kind: 'keys', keys: ['down', 'down'] }],
			[{ kind: 'keys', keys: ['enter'] }],
		]);
	});

	it('scroll falls back to the terminal scrollback', async () => {
		const { hub, terminal, session } = setup();
		session();
		expect(await hub.perform(sel, { type: 'scroll', direction: 'up', amount: 'page' })).toMatchObject({ ok: true });
		expect(terminal.calls).toEqual([{ op: 'scroll', target: { pid: 4321, wtSession: 'wt-guid' }, direction: 'up', amount: 'page' }]);
	});

	it('focus brings the terminal forward and acknowledges turn_complete', async () => {
		const { hub, terminal, session } = setup();
		session();
		hub.dispatch(ev('s', 'prompt.submitted', { at: 2 }, CC));
		hub.dispatch(ev('s', 'turn.completed', { at: 3 }, CC));
		hub.select(null);
		expect(hub.getSnapshot().attentionQueue).toHaveLength(1);
		expect(await hub.perform({ kind: 'slot', index: 0 }, { type: 'focus' })).toMatchObject({ ok: true });
		expect(terminal.calls[0]?.op).toBe('focus');
		expect(hub.getSnapshot().attentionQueue).toHaveLength(0);
	});

	it('focus fails, and acknowledges nothing, when Windows refuses the foreground change', async () => {
		const { hub, terminal, session } = setup();
		session();
		hub.dispatch(ev('s', 'prompt.submitted', { at: 2 }, CC));
		hub.dispatch(ev('s', 'turn.completed', { at: 3 }, CC));
		hub.select(null);
		terminal.focusResult = { windowFocused: false, tabSelected: true };
		const result = await hub.perform({ kind: 'slot', index: 0 }, { type: 'focus' });
		expect(result).toMatchObject({ ok: false, reason: 'failed' });
		expect(result.message).toMatch(/Administrator/);
		expect(result.sessionId).toBeDefined();
		expect(hub.getSnapshot().attentionQueue).toHaveLength(1);
	});

	it('focus succeeds with a note when the window is in front but the tab is unknown', async () => {
		const { hub, terminal, session } = setup();
		session();
		terminal.focusResult = { windowFocused: true, tabSelected: false };
		const result = await hub.perform({ kind: 'slot', index: 0 }, { type: 'focus' });
		expect(result).toMatchObject({ ok: true });
		expect(result.message).toMatch(/tab/);
	});
});

describe('commands: failures', () => {
	it('reports no-session, no-terminal and unavailable', async () => {
		const { hub, terminal } = setup();
		expect(await hub.perform(sel, { type: 'focus' })).toMatchObject({ ok: false, reason: 'no-session' });
		hub.dispatch(ev('np', 'session.started', { at: 1 }, CC));
		expect(await hub.perform(sel, { type: 'cycleMode' })).toMatchObject({ ok: false, reason: 'no-terminal' });
		hub.dispatch(ev('np', 'session.started', { at: 2, context: { terminal: { pid: 5 } } }, CC));
		terminal.available = false;
		expect(await hub.perform(sel, { type: 'cycleMode' })).toMatchObject({ ok: false, reason: 'unavailable' });
		expect(await hub.openSession()).toMatchObject({ ok: false, reason: 'unavailable' });
	});

	it('maps TerminalError codes to command failures', async () => {
		const { hub, terminal, session } = setup();
		session();
		const cases: [ConstructorParameters<typeof TerminalError>[0], string][] = [
			['unavailable', 'unavailable'],
			['target-not-found', 'no-terminal'],
			['access-denied', 'failed'],
			['not-supported', 'unsupported'],
			['timeout', 'failed'],
			['failed', 'failed'],
		];
		for (const [code, reason] of cases) {
			terminal.failWith.sendInput = new TerminalError(code, `x ${code}`);
			expect(await hub.perform(sel, { type: 'cycleMode' }), code).toMatchObject({ ok: false, reason, message: `x ${code}` });
		}
	});

	it('opens a new session with merged settings', async () => {
		const { hub, terminal } = setup({ newSession: { command: 'claude', cwd: 'D:\\proj', placement: 'tab', profile: null } });
		expect(await hub.openSession({ placement: 'window' })).toEqual({ ok: true });
		expect(terminal.calls).toEqual([{ op: 'open', request: { command: 'claude', cwd: 'D:\\proj', placement: 'window' } }]);
	});
});

describe('voice', () => {
	beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
	afterEach(() => vi.useRealTimers());

	async function started(settings: Record<string, unknown> = {}) {
		const s = setup(settings);
		await s.hub.start();
		s.session();
		return s;
	}

	it('agent-native hold repeats the key while held and stops on stop', async () => {
		const { hub, terminal } = await started();
		expect(await hub.perform(sel, { type: 'voice', action: 'start' })).toMatchObject({ ok: true });
		expect(hub.getSnapshot().voice).toMatchObject({ active: true, sessionId: `${CC}:s`, provider: 'agent-native' });
		await vi.advanceTimersByTimeAsync(700);
		const n = terminal.keysSent().length;
		expect(n).toBeGreaterThanOrEqual(9);
		expect(new Set(terminal.keysSent())).toEqual(new Set(['space']));
		expect(await hub.perform(sel, { type: 'voice', action: 'stop' })).toMatchObject({ ok: true });
		await vi.advanceTimersByTimeAsync(1_000);
		expect(terminal.keysSent().length).toBe(terminal.keysSent().length);
		const after = terminal.keysSent().length;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(terminal.keysSent().length).toBe(after);
		expect(hub.getSnapshot().voice.active).toBe(false);
		await hub.stop();
	});

	it('hold stops when the session ends', async () => {
		const { hub, terminal } = await started();
		await hub.perform(sel, { type: 'voice', action: 'toggle' });
		await vi.advanceTimersByTimeAsync(300);
		hub.dispatch(ev('s', 'session.ended', { at: Date.now() }, CC));
		await vi.advanceTimersByTimeAsync(10);
		const after = terminal.keysSent().length;
		await vi.advanceTimersByTimeAsync(2_000);
		expect(terminal.keysSent().length).toBe(after);
		expect(hub.getSnapshot().voice.active).toBe(false);
		await hub.stop();
	});

	it('hold stops when the hub stops, when the provider changes, and on a second start', async () => {
		const { hub, terminal, session } = await started();
		session('t', 999);
		// second start (other session) stops the first
		await hub.perform({ kind: 'session', id: `${CC}:s` }, { type: 'voice', action: 'start' });
		await hub.perform({ kind: 'session', id: `${CC}:t` }, { type: 'voice', action: 'start' });
		await vi.advanceTimersByTimeAsync(500);
		const targets = new Set(terminal.calls.slice(-4).map((c) => (c.op === 'sendInput' ? c.target.pid : 0)));
		expect(targets).toEqual(new Set([999]));
		expect(hub.getSnapshot().voice.sessionId).toBe(`${CC}:t`);
		await hub.perform({ kind: 'session', id: `${CC}:s` }, { type: 'voice', action: 'stop' });
		expect(hub.getSnapshot().voice.sessionId).toBe(`${CC}:t`);
		// provider change
		hub.configure({ voice: { ...hub.settings.voice, nativeMode: 'tap' } });
		await vi.advanceTimersByTimeAsync(10);
		expect(hub.getSnapshot().voice.active).toBe(false);
		let after = terminal.keysSent().length;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(terminal.keysSent().length).toBe(after);
		// hub stop
		hub.configure({ voice: { ...hub.settings.voice, nativeMode: 'hold' } });
		await hub.perform(sel, { type: 'voice', action: 'start' });
		await vi.advanceTimersByTimeAsync(200);
		await hub.stop();
		after = terminal.keysSent().length;
		await vi.advanceTimersByTimeAsync(2_000);
		expect(terminal.keysSent().length).toBe(after);
		expect(hub.getSnapshot().voice.active).toBe(false);
	});

	it('hold stops by itself when a repeat fails and after the maximum time', async () => {
		const { hub, terminal } = await started();
		await hub.perform(sel, { type: 'voice', action: 'start' });
		terminal.failWith.sendInput = new TerminalError('target-not-found', 'gone');
		await vi.advanceTimersByTimeAsync(200);
		expect(hub.getSnapshot().voice.active).toBe(false);
		delete terminal.failWith.sendInput;
		await hub.perform(sel, { type: 'voice', action: 'start' });
		await vi.advanceTimersByTimeAsync(5 * 60_000 + 100);
		expect(hub.getSnapshot().voice.active).toBe(false);
		await hub.stop();
	});

	it('tap mode presses the key once at start and once at stop', async () => {
		const { hub, terminal } = await started({ voice: { provider: 'agent-native', nativeKey: 'f13', nativeMode: 'tap', hotkey: 'win+h', hotkeyMode: 'tap' } });
		await hub.perform(sel, { type: 'voice', action: 'toggle' });
		await vi.advanceTimersByTimeAsync(1_000);
		await hub.perform(sel, { type: 'voice', action: 'toggle' });
		expect(terminal.keysSent()).toEqual(['f13', 'f13']);
		await hub.stop();
	});

	it('windows voice typing focuses the tab and presses Win+H', async () => {
		const { hub, terminal } = await started({ voice: { provider: 'windows-voice-typing', nativeKey: 'space', nativeMode: 'hold', hotkey: 'win+h', hotkeyMode: 'tap' } });
		await hub.perform(sel, { type: 'voice', action: 'start' });
		await hub.perform(sel, { type: 'voice', action: 'stop' });
		expect(terminal.calls.map((c) => c.op + (c.op === 'global' ? `:${c.keys.join()}:${c.phase}` : ''))).toEqual(['focus', 'global:win+h:tap', 'global:win+h:tap']);
		await hub.stop();
	});

	it('windows voice typing sends no hotkey when the window did not come to the front', async () => {
		const { hub, terminal } = await started({ voice: { provider: 'windows-voice-typing', nativeKey: 'space', nativeMode: 'hold', hotkey: 'win+h', hotkeyMode: 'tap' } });
		terminal.focusResult = { windowFocused: false, tabSelected: true };
		expect(await hub.perform(sel, { type: 'voice', action: 'start' })).toMatchObject({ ok: false });
		expect(terminal.calls.filter((c) => c.op === 'global')).toEqual([]);
		expect(hub.getSnapshot().voice.active).toBe(false);
		await hub.stop();
	});

	it('hotkey hold presses the chord down and releases it, also when the hub stops', async () => {
		const { hub, terminal } = await started({ voice: { provider: 'hotkey', nativeKey: 'space', nativeMode: 'hold', hotkey: 'ctrl+alt+f9', hotkeyMode: 'hold' } });
		await hub.perform(sel, { type: 'voice', action: 'start' });
		expect(hub.getSnapshot().voice.provider).toBe('hotkey');
		await hub.stop();
		const globals = terminal.calls.filter((c) => c.op === 'global').map((c) => (c.op === 'global' ? c.phase : ''));
		expect(globals[0]).toBe('down');
		expect(globals).toContain('up');
	});

	it('voice into a session without a terminal fails cleanly and names the session', async () => {
		const { hub } = await started();
		hub.dispatch(ev('np', 'session.started', { at: 0 }, CC));
		expect(await hub.perform({ kind: 'session', id: `${CC}:np` }, { type: 'voice', action: 'start' })).toEqual({
			ok: false,
			reason: 'no-terminal',
			message: expect.any(String),
			sessionId: `${CC}:np`,
		});
		expect(hub.getSnapshot().voice.active).toBe(false);
		await hub.stop();
	});

	it('the hotkey provider accepts a modifier-only hold-to-talk chord', async () => {
		const { hub, terminal } = await started({ voice: { provider: 'hotkey', nativeKey: 'space', nativeMode: 'hold', hotkey: 'ctrl+win', hotkeyMode: 'hold' } });
		expect(await hub.perform(sel, { type: 'voice', action: 'start' })).toMatchObject({ ok: true });
		expect(await hub.perform(sel, { type: 'voice', action: 'stop' })).toMatchObject({ ok: true });
		const globals = terminal.calls.filter((c) => c.op === 'global').map((c) => (c.op === 'global' ? `${c.keys.join()}:${c.phase}` : ''));
		expect(globals).toEqual(['ctrl+win:down', 'ctrl+win:up']);
		expect(terminal.calls.some((c) => c.op === 'sendInput')).toBe(false);
		await hub.stop();
	});

	it('agent-native voice refuses a modifier-only key instead of sending it to the console', async () => {
		const { hub, terminal } = await started({ voice: { provider: 'agent-native', nativeKey: 'ctrl+win', nativeMode: 'hold', hotkey: 'win+h', hotkeyMode: 'tap' } });
		expect(await hub.perform(sel, { type: 'voice', action: 'start' })).toMatchObject({ ok: false, reason: 'unsupported', sessionId: `${CC}:s` });
		await vi.advanceTimersByTimeAsync(1_000);
		expect(terminal.calls.some((c) => c.op === 'sendInput')).toBe(false);
		expect(hub.getSnapshot().voice.active).toBe(false);
		await hub.stop();
	});
});

describe('commands: modifier-only chords and sessionId', () => {
	it('sendKeys refuses modifier-only chords (never passed to sendInput)', async () => {
		const { hub, terminal, session } = setup();
		session();
		for (const keys of [['ctrl+win'], ['alt'], ['esc', 'ctrl+shift']]) {
			expect(await hub.perform(sel, { type: 'sendKeys', keys })).toMatchObject({ ok: false, reason: 'unsupported', sessionId: `${CC}:s` });
		}
		expect(terminal.calls).toHaveLength(0);
	});

	it('sets sessionId on every failure once the target resolved, and omits it for no-session', async () => {
		const { hub, terminal, session } = setup();
		expect((await hub.perform(sel, { type: 'deny' })).sessionId).toBeUndefined();
		session();
		const id = `${CC}:s`;
		expect(await hub.perform(sel, { type: 'deny' })).toMatchObject({ reason: 'wrong-phase', sessionId: id });
		expect(await hub.perform(sel, { type: 'scroll', direction: 'up', amount: 'line' } as never)).toMatchObject({ ok: true, sessionId: id });
		terminal.failWith.sendInput = new TerminalError('timeout', 't');
		expect(await hub.perform(sel, { type: 'cycleMode' })).toMatchObject({ reason: 'failed', sessionId: id });
		terminal.available = false;
		expect(await hub.perform(sel, { type: 'cycleMode' })).toMatchObject({ reason: 'unavailable', sessionId: id });
		expect(await hub.perform(sel, { type: 'nonsense' } as never)).toMatchObject({ ok: false, sessionId: id });
	});
});

describe('context.updated', () => {
	it('changes context only, with no activity entry', () => {
		const { hub, session } = setup();
		const id = session();
		const before = hub.getActivity(id, 100).length;
		hub.dispatch(ev('s', 'context.updated', { at: 9, context: { cwd: 'C:\\src\\other', model: { id: 'm2' } } }, CC));
		const s = hub.getSnapshot().sessions[0]!;
		expect(s.projectName).toBe('other');
		expect(s.model?.id).toBe('m2');
		expect(s.phase).toBe('starting');
		expect(hub.getActivity(id, 100)).toHaveLength(before);
	});
});
