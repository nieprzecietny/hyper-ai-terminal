import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, IngestEnvelope, NativeVoiceBinding, Session, SessionCommand } from '@hat/protocol';
import { createCodexAdapter } from '../src/adapters/codex';
import { CODEX_HOOK_EVENTS, hookCommand, inspectHooks, isOurGroup, mergeHooks, plannedGroup, removeHooks, asHooksDocument } from '../src/adapters/codex/hooks-file';
import { createCodexIntegration, TRUST_HINT } from '../src/adapters/codex/integration';
import { codexCommandEffects, encodeCodexCommand } from '../src/adapters/codex/keys';
import { CodexNormalizer, codexPid } from '../src/adapters/codex/normalize';
import { patchFiles, summarizeCodexTool, summarizePermission } from '../src/adapters/codex/summarize';
import { CodexTerminals, findTerminal, kindOf, splitCommandLine, type CodexProcess } from '../src/adapters/codex/terminals';
import { makeEnvelope } from '../src/dev/envelope';
import { createHubInternal } from '../src/hub';
import { ev, fakeTerminal, REPO_ROOT, testAdapter, TEST_DIR } from './helpers';

const CODEX = 'codex';
const NO_HOME = join(REPO_ROOT, '.tmp', 'hub', 'no-codex-home');
const adapter = () => createCodexAdapter({ integration: { codexHome: NO_HOME } });

function loadCodexFixture(name: string): IngestEnvelope[] {
	return readFileSync(join(TEST_DIR, 'fixtures', 'codex', name), 'utf8')
		.split('\n')
		.filter((l) => l.trim() !== '')
		.map((l) => JSON.parse(l) as IngestEnvelope);
}

function replay(envelopes: IngestEnvelope[]) {
	const hub = createHubInternal({ terminal: fakeTerminal(), adapters: [adapter()], noPipe: true, settings: { discoverIntervalMs: 0 } });
	const steps: { label: string; session: Session | undefined }[] = [];
	for (const envelope of envelopes) {
		hub.ingest(envelope);
		const p = envelope.payload as Record<string, string>;
		steps.push({ label: `${p['hook_event_name']}${p['tool_name'] ? ':' + p['tool_name'] : ''}`, session: hub.getSnapshot().sessions[0] });
	}
	return { hub, steps };
}

function after(steps: { label: string; session: Session | undefined }[], label: string, nth = 0): Session {
	const found = steps.filter((s) => s.label === label)[nth];
	if (!found?.session) throw new Error(`no step ${label} #${nth}`);
	return found.session;
}

function hook(payload: Record<string, unknown>, at = 1_000, ancestors = [{ pid: 30, name: 'powershell.exe' }, { pid: 20, name: 'codex.exe' }, { pid: 10, name: 'node.exe' }]): IngestEnvelope {
	return makeEnvelope({ agent: CODEX, kind: 'hook', at, payload: { session_id: 's1', cwd: 'C:\\work\\shop', ...payload }, wtSession: 'wt-guid', ancestors });
}

describe('codex adapter: real hook payloads (Codex CLI 0.172.0, Windows terminal UI)', () => {
	// Recorded from a session opened for the purpose: an approval answered with "y", one declined
	// with Esc, a running command interrupted with Esc, a Plan mode question, then Ctrl+C.
	const fixture = loadCodexFixture('interactive-session.jsonl');

	it('follows a whole session: approval, denial, interrupt, question, end', () => {
		const { hub, steps } = replay(fixture);
		expect(hub.getSnapshot().sessions).toHaveLength(1);

		const started = after(steps, 'SessionStart');
		expect(started).toMatchObject({ agent: CODEX, phase: 'starting', title: 'work', model: { id: 'gpt-6.2-astra' }, permissionMode: 'default', discoveredOnly: false });
		// The agent process is codex.exe, not the PowerShell that ran the hook nor the npm launcher.
		const codexExe = fixture[0]!.process.ancestors.find((a) => a.name === 'codex.exe')!;
		expect(started.terminal).toEqual({ kind: 'windows-terminal', pid: codexExe.pid, wtSession: fixture[0]!.env.wtSession });

		expect(after(steps, 'UserPromptSubmit').phase).toBe('working');
		const asked = after(steps, 'PermissionRequest:Bash');
		expect(asked.phase).toBe('awaiting_permission');
		expect(asked.attention).toMatchObject({ reason: 'permission', blocking: true });
		expect(asked.pending).toMatchObject({ kind: 'permission', tool: 'Shell' });
		expect(asked.pending?.summary).toMatch(/^Set-Content /);
		// The reason Codex shows in the dialog leads the detail; the command follows.
		expect(asked.pending?.detail).toMatch(/^Allow writing hat-a\.txt in the read-only workspace/);
		expect(asked.pending?.detail).toContain('Set-Content');

		// PreToolUse of the same call was emitted 5 ms AFTER the request (both hooks run at once):
		// the dialog must stay open.
		expect(fixture[3]!.at).toBeGreaterThan(fixture[2]!.at);
		expect(after(steps, 'PreToolUse:Bash').phase).toBe('awaiting_permission');
		// Approved with "y": the tool ran.
		expect(after(steps, 'PostToolUse:Bash')).toMatchObject({ phase: 'working', pending: null, attention: null });
		const done = after(steps, 'Stop');
		expect(done.phase).toBe('idle');
		expect(done.attention).toMatchObject({ reason: 'turn_complete', blocking: false });
		expect(done.lastMessage).toBeTruthy();

		// Second approval, same emitter time for both hooks, declined with Esc: Codex reports Interrupt.
		expect(fixture[8]!.at).toBe(fixture[7]!.at);
		expect(after(steps, 'PreToolUse:Bash', 1).phase).toBe('awaiting_permission');
		expect(after(steps, 'Interrupt')).toMatchObject({ phase: 'idle', pending: null, attention: null });

		// A running command interrupted with Esc.
		expect(after(steps, 'PreToolUse:Bash', 2)).toMatchObject({ phase: 'working', activity: { kind: 'tool', tool: 'Shell', summary: 'Start-Sleep -Seconds 30' } });
		expect(after(steps, 'Interrupt', 1)).toMatchObject({ phase: 'idle', activity: null });

		// Plan mode: the question arrives as a tool call, with its options.
		const question = after(steps, 'PreToolUse:request_user_input');
		expect(question.phase).toBe('awaiting_answer');
		expect(question.attention).toMatchObject({ reason: 'question', blocking: true });
		expect(question.pending).toMatchObject({ kind: 'question', summary: 'Which language should the README use?' });
		expect(question.pending?.options).toEqual(['English (Recommended)', 'Polish']);
		expect(after(steps, 'PostToolUse:request_user_input')).toMatchObject({ phase: 'working', pending: null });
		// The proposed plan ends the turn with no assistant message.
		expect(after(steps, 'Stop', 1).phase).toBe('idle');

		const ended = after(steps, 'SessionEnd');
		expect(ended.phase).toBe('ended');
		const feed = hub.getActivity(ended.id, 100).map((e) => e.text);
		expect(feed).toContain('Session ended'); // not "Session ended (other)"
		expect(feed.filter((t) => t === 'Interrupted')).toHaveLength(2);
		expect(feed.some((t) => t.startsWith('Permission: Shell: Set-Content'))).toBe(true);
	});

	it('gives the same result when each approval request and its tool start arrive the other way round', () => {
		const swapped = [...fixture];
		for (const i of [2, 7]) [swapped[i], swapped[i + 1]] = [swapped[i + 1]!, swapped[i]!];
		const { steps } = replay(swapped);
		expect(after(steps, 'PermissionRequest:Bash').phase).toBe('awaiting_permission');
		expect(after(steps, 'PostToolUse:Bash').phase).toBe('working');
		expect(after(steps, 'PermissionRequest:Bash', 1).phase).toBe('awaiting_permission');
		expect(after(steps, 'Interrupt').phase).toBe('idle');
	});
});

describe('codex adapter: normalization details', () => {
	const types = (events: AgentEvent[]) => events.map((e) => e.type);

	it('never throws and ignores what it does not know', () => {
		const n = new CodexNormalizer();
		for (const bad of [null, undefined, 42, 'x', {}, { kind: 'hook' }, { kind: 'hook', payload: 'not json' }, { kind: 'hook', payload: { hook_event_name: 'Stop' } }]) {
			expect(n.normalize(bad as unknown as IngestEnvelope)).toEqual([]);
		}
		expect(n.normalize(hook({ hook_event_name: 'PreModelRequest' }))).toEqual([]);
		expect(n.normalize({ ...hook({ hook_event_name: 'Stop' }), kind: 'statusline' })).toEqual([]);
		expect(n.normalize(hook({ hook_event_name: 'Stop', session_id: 'x'.repeat(300) }))).toEqual([]);
	});

	it('finds the agent process in the hook process chain', () => {
		expect(codexPid([{ pid: 3, name: 'powershell.exe' }, { pid: 2, name: 'codex.exe' }, { pid: 1, name: 'node.exe' }])).toBe(2);
		// A renamed binary: the nearest process that is not a shell (the npm launcher shares the console).
		expect(codexPid([{ pid: 3, name: 'pwsh.exe' }, { pid: 2, name: 'node.exe' }, { pid: 1, name: 'windowsterminal.exe' }])).toBe(2);
		expect(codexPid([])).toBeUndefined();
	});

	it('maps prompts, the payload string form, session sources and the model', () => {
		const n = new CodexNormalizer();
		const [start] = n.normalize(hook({ hook_event_name: 'SessionStart', source: 'resume', model: 'gpt-x', permission_mode: 'default' }));
		expect(start).toMatchObject({ type: 'session.started', source: 'resume', agent: CODEX, agentSessionId: 's1' });
		expect(start!.context).toMatchObject({ cwd: 'C:\\work\\shop', permissionMode: 'default', model: { id: 'gpt-x' }, terminal: { kind: 'windows-terminal', pid: 20, wtSession: 'wt-guid' } });
		expect(n.normalize(hook({ hook_event_name: 'SessionStart', source: 'weird' }))[0]).not.toHaveProperty('source');

		// The emitter passes anything that is not valid JSON on as a string; valid JSON in a string still works.
		const asString = { ...hook({}), payload: JSON.stringify({ session_id: 's1', hook_event_name: 'UserPromptSubmit', prompt: 'fix   the\nbug' }) };
		expect(n.normalize(asString)[0]).toMatchObject({ type: 'prompt.submitted', text: 'fix the bug' });
		expect(n.normalize(hook({ hook_event_name: 'SessionEnd', reason: 'other' }))[0]).not.toHaveProperty('reason');
		expect(n.normalize(hook({ hook_event_name: 'SessionEnd', reason: 'archived' }))[0]).toMatchObject({ type: 'session.ended', reason: 'archived' });
		expect(n.normalize(hook({ hook_event_name: 'Stop', last_assistant_message: null }))[0]).toEqual(expect.not.objectContaining({ lastMessage: expect.anything() }));
	});

	it('keeps sub-agent activity apart from the main conversation', () => {
		const n = new CodexNormalizer();
		expect(types(n.normalize(hook({ hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'explorer' })))).toEqual(['subagent.started']);
		expect(types(n.normalize(hook({ hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'explorer' })))).toEqual([]); // duplicate
		const [tool] = n.normalize(hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, agent_id: 'a1' }));
		expect(tool).toMatchObject({ type: 'tool.started', fromSubagent: true, subagentId: 'a1' });
		// A sub-agent's prompt, stop or interrupt is not the user's turn.
		for (const e of ['UserPromptSubmit', 'Stop', 'Interrupt']) expect(n.normalize(hook({ hook_event_name: e, agent_id: 'a1' }))).toEqual([]);
		expect(types(n.normalize(hook({ hook_event_name: 'SubagentStop', agent_id: 'a1' })))).toEqual(['subagent.stopped']);
		expect(types(n.normalize(hook({ hook_event_name: 'SubagentStop', agent_id: 'a1' })))).toEqual([]);
		expect(types(n.normalize(hook({ hook_event_name: 'PreCompact', trigger: 'auto' })))).toEqual(['compact.started']);
		expect(types(n.normalize(hook({ hook_event_name: 'PostCompact', trigger: 'auto' })))).toEqual(['compact.finished']);
	});

	it('correlates a permission with its completion across reordered argument keys and preserves actual hook times', () => {
		const call = { turn_id: 't1', tool_name: 'Bash', tool_input: { command: 'Get-Date', directory: 'example' } };
		const n = new CodexNormalizer();
		const request = n.normalize(hook({ ...call, hook_event_name: 'PermissionRequest', tool_input: { description: 'Allow?', directory: 'example', command: 'Get-Date' } }, 5000))[0]!;
		expect(request.dialogId).toBeTruthy();
		expect(n.normalize(hook({ ...call, hook_event_name: 'PreToolUse' }, 5010))[0]!.at).toBe(5010);
		const completed = (fields: Record<string, unknown> = {}) => n.normalize(hook({ ...call, hook_event_name: 'PostToolUse', ...fields }))[0]!.dialogId;
		expect(completed()).toBe(request.dialogId);
		expect(completed({ turn_id: 'other' })).not.toBe(request.dialogId);
		expect(completed({ tool_input: { command: 'Get-Location' } })).not.toBe(request.dialogId);
	});

	it('keeps an open approval or blocking question while another call in the same turn starts and finishes', () => {
		const hub = createHubInternal({ terminal: fakeTerminal(), adapters: [adapter()], noPipe: true });
		const send = (event: string, fields: Record<string, unknown>, at: number) =>
			hub.ingest(hook({ hook_event_name: event, turn_id: 't', ...fields }, at));
		const phase = () => hub.getSnapshot().sessions[0]?.phase;
		const waiting = { tool_name: 'Bash', tool_input: { command: 'Get-Date' } };
		const background = { tool_name: 'Bash', tool_input: { command: 'Get-Location' }, tool_use_id: 'other' };
		send('PermissionRequest', { ...waiting, tool_input: { ...waiting.tool_input, description: 'Read the clock?' } }, 1000);
		send('PreToolUse', background, 1050);
		expect(phase()).toBe('awaiting_permission');
		send('PostToolUse', background, 1070);
		expect(phase()).toBe('awaiting_permission');
		send('PostToolUse', { ...waiting, tool_use_id: 'clock' }, 1090);
		expect(phase()).toBe('working');
		const question = { tool_name: 'request_user_input', tool_input: { questions: [{ question: 'Choose a colour' }] }, tool_use_id: 'colour' };
		send('PreToolUse', question, 2000);
		send('PostToolUse', background, 2030);
		expect(phase()).toBe('awaiting_answer');
		send('PostToolUse', { ...question, tool_use_id: 'previous-question' }, 2040);
		expect(phase()).toBe('awaiting_answer');
		send('PostToolUse', question, 2050);
		expect(phase()).toBe('working');
	});

	it('summarizes shell commands, patches and approval reasons', () => {
		expect(summarizeCodexTool('Bash', { command: 'npm test\nnpm run build' })).toEqual({ summary: 'npm test', detail: 'npm test\nnpm run build' });
		const patch = '*** Begin Patch\n*** Add File: src/new.ts\n+x\n*** Update File: C:\\work\\shop\\README.md\n@@\n-a\n+b\n*** Delete File: old.txt\n*** End Patch';
		expect(patchFiles(patch)).toEqual(['src/new.ts', 'C:\\work\\shop\\README.md', 'old.txt']);
		expect(summarizeCodexTool('apply_patch', { command: patch })).toEqual({ summary: 'new.ts +2', detail: 'src/new.ts\nC:\\work\\shop\\README.md\nold.txt' });
		expect(summarizeCodexTool('apply_patch', {})).toEqual({});
		expect(summarizeCodexTool('mcp__github__create_issue', { title: 'Bug' })).toMatchObject({ summary: 'Bug' });
		expect(summarizePermission('Bash', { command: 'rm x', description: 'Allow deleting x?' })).toEqual({ summary: 'rm x', detail: 'Allow deleting x?\nrm x' });
		// The reason is not an argument: it must not be mistaken for the tool's first parameter.
		expect(summarizePermission('mcp__net__fetch', { description: 'Allow network access?' })).toEqual({ summary: 'Allow network access?', detail: 'Allow network access?\nnet: fetch' });
		expect(summarizePermission('mcp__net__fetch', { url: 'https://example.com', description: 'Allow?' })).toMatchObject({ summary: 'https://example.com' });
		// Untrusted text is cut and stripped of control characters like everywhere else.
		expect(summarizePermission('Bash', { command: 'x'.repeat(500), description: '\u001b[31mred\u001b[0m' }).summary).toHaveLength(80);
		expect(summarizePermission('Bash', { command: 'ok', description: '\u001b[31mred\u001b[0m' }).detail).toBe('red\nok');
	});
});

describe('codex adapter: key map (verified on Codex CLI 0.172.0)', () => {
	const base: Session = {
		id: 'codex:s',
		agent: CODEX,
		agentSessionId: 's',
		title: 't',
		projectName: 'p',
		cwd: '',
		phase: 'awaiting_permission',
		phaseSince: 0,
		attention: null,
		activity: null,
		pending: { kind: 'permission', since: 0 },
		subagents: 0,
		turnStartedAt: 0,
		turnToolCalls: 0,
		terminal: { kind: 'windows-terminal', pid: 1 },
		startedAt: 0,
		updatedAt: 0,
		discoveredOnly: false,
	};
	const question: Session = { ...base, phase: 'awaiting_answer', pending: { kind: 'question', since: 0 } };
	const keys = (c: SessionCommand, s: Session = base) => encodeCodexCommand(c, s);
	const one = (...k: string[]) => [{ kind: 'keys', keys: k }];

	it('encodes approvals, answers, interrupts and mode changes', () => {
		expect(keys({ type: 'approve' })).toEqual(one('y'));
		expect(keys({ type: 'approve', scope: 'once' })).toEqual(one('y'));
		// "Yes, and don't ask again for commands that start with ...": offered for some commands only.
		expect(keys({ type: 'approve', scope: 'session' })).toEqual(one('p'));
		expect(keys({ type: 'approve' }, { ...base, pending: null })).toEqual(one('y'));
		expect(keys({ type: 'approve' }, question)).toEqual(one('enter'));
		expect(keys({ type: 'approve', scope: 'session' }, question)).toBeNull();
		expect(keys({ type: 'deny' })).toEqual(one('esc'));
		expect(keys({ type: 'interrupt' })).toEqual(one('esc'));
		expect(keys({ type: 'confirm' })).toEqual(one('enter'));
		expect(keys({ type: 'cancel' })).toEqual(one('esc'));
		expect(keys({ type: 'cycleMode' })).toEqual(one('shift+tab'));
		expect(keys({ type: 'toggleTranscript' })).toEqual(one('ctrl+t'));
		expect(keys({ type: 'navigate', direction: 'down', count: 2 })).toEqual(one('down', 'down'));
		expect(keys({ type: 'navigate', direction: 'up', count: 500 })![0]).toMatchObject({ keys: Array(20).fill('up') });
		expect(keys({ type: 'scroll', direction: 'up', amount: 'page' })).toBeNull();
		expect(keys({ type: 'focus' })).toBeNull();
		expect(keys({ type: 'voice', action: 'start' })).toBeNull();
	});

	it('types prompts the way Codex needs them: a pause before Enter, its own new-line key, no bracketed paste', () => {
		// Measured on a real session: Enter 60 ms after typed text is taken for a line break of a paste.
		expect(keys({ type: 'sendText', text: 'continue', submit: true })).toEqual([{ kind: 'text', text: 'continue' }, { kind: 'delay', ms: 300 }, { kind: 'keys', keys: ['enter'] }]);
		// Paste markers arrive in Codex as literal "[200~" text, so line breaks are typed with Ctrl+J.
		expect(keys({ type: 'sendText', text: 'a\r\nb\n\nc', submit: false })).toEqual([
			{ kind: 'text', text: 'a' },
			{ kind: 'keys', keys: ['ctrl+j'] },
			{ kind: 'text', text: 'b' },
			{ kind: 'keys', keys: ['ctrl+j'] },
			{ kind: 'keys', keys: ['ctrl+j'] },
			{ kind: 'text', text: 'c' },
		]);
		expect(JSON.stringify(keys({ type: 'sendText', text: 'a\nb', submit: true }))).not.toContain('paste');
		// Push to Talk's "tap to send": no text, only Enter.
		expect(keys({ type: 'sendText', text: '', submit: true })).toEqual(one('enter'));
		expect(keys({ type: 'sendText', text: '', submit: false })).toBeNull();
		expect(keys({ type: 'sendKeys', keys: ['ctrl+t', 'esc'] })).toEqual(one('ctrl+t', 'esc'));
		expect(keys({ type: 'sendKeys', keys: ['ctrl+win'] })).toBeNull();
		expect(keys({ type: 'sendKeys', keys: [] })).toBeNull();
	});

	it('applies the effects Codex confirms a moment later, and none it may ignore', () => {
		const effects = (c: SessionCommand, s: Session = base) => codexCommandEffects(c, s, 77).map((e) => ({ type: e.type, at: e.at, ...('outcome' in e ? { outcome: e.outcome } : {}) }));
		expect(effects({ type: 'approve' })).toEqual([{ type: 'permission.resolved', at: 77, outcome: 'allowed' }]);
		// "p" does nothing when the dialog has no such option.
		expect(effects({ type: 'approve', scope: 'session' })).toEqual([]);
		expect(effects({ type: 'approve' }, question)).toEqual([]);
		expect(effects({ type: 'deny' })).toEqual([{ type: 'permission.resolved', at: 77, outcome: 'denied' }, { type: 'turn.interrupted', at: 77 }]);
		expect(effects({ type: 'deny' }, question)).toEqual([{ type: 'question.answered', at: 77 }, { type: 'turn.interrupted', at: 77 }]);
		expect(effects({ type: 'interrupt' }, { ...base, phase: 'working', pending: null })).toEqual([{ type: 'turn.interrupted', at: 77 }]);
		expect(effects({ type: 'interrupt' }, { ...base, phase: 'idle', pending: null })).toEqual([]);
		expect(effects({ type: 'confirm' }, question)).toEqual([]);
	});

	it('drives a real hub: approve types "y" into the Codex console and the dialog closes', async () => {
		const terminal = fakeTerminal();
		const hub = createHubInternal({ terminal, adapters: [adapter()], noPipe: true, settings: { discoverIntervalMs: 0 } });
		hub.ingest(hook({ hook_event_name: 'UserPromptSubmit', turn_id: 't', prompt: 'go' }, 1_000));
		hub.ingest(hook({ hook_event_name: 'PermissionRequest', turn_id: 't', tool_name: 'Bash', tool_input: { command: 'rm x', description: 'Allow?' } }, 2_000));
		const id = 'codex:s1';
		expect(await hub.perform({ kind: 'session', id }, { type: 'approve' })).toMatchObject({ ok: true });
		expect(terminal.calls.at(-1)).toMatchObject({ op: 'sendInput', target: { pid: 20, wtSession: 'wt-guid' }, input: [{ kind: 'keys', keys: ['y'] }] });
		expect(hub.getSnapshot().sessions[0]).toMatchObject({ phase: 'working', pending: null });
		// Text is refused while a dialog is open, exactly as for the other agent.
		hub.ingest(hook({ hook_event_name: 'PermissionRequest', turn_id: 't', tool_name: 'Bash', tool_input: { command: 'rm y' } }, 3_000));
		expect(await hub.perform({ kind: 'session', id }, { type: 'sendText', text: '', submit: true })).toMatchObject({ ok: false, reason: 'wrong-phase' });
		expect(await hub.perform({ kind: 'session', id }, { type: 'deny' })).toMatchObject({ ok: true });
		expect(hub.getSnapshot().sessions[0]).toMatchObject({ phase: 'idle', pending: null, attention: null });
	});
});

describe('Codex queued follow-up questions', () => {
	const target = { kind: 'selected' } as const;
	const tool = 'request_user_input_async';
	const payload = { tool_name: tool, tool_use_id: 'call_probe',
		tool_input: { questions: [{ title: 'Choose a colour', options: ['Green', 'Blue'] }, { title: 'Choose a size', options: ['Large', 'Small'] }] } };
	const offer = () => hook({ ...payload, hook_event_name: 'PostToolUse', tool_response: '{"accepted":true}' }, 2000);
	const reply = (index: number) => hook({ hook_event_name: 'UserPromptSubmit', prompt:
		`<send_user_message_question_reply>\n${JSON.stringify([{ questionItemId: JSON.stringify([tool, 'call_probe', index]), answer: 'chosen' }])}\n</send_user_message_question_reply>` }, 3000 + index);
	const panel = (title: string, option: string) => ['• Queued follow-up inputs', title, `› 1. ${option}`, 'enter submit   ctrl+] skip   shift+→ main prompt'];

	function setup() {
		const terminal = fakeTerminal();
		const hub = createHubInternal({ terminal, adapters: [adapter()], noPipe: true, settings: { discoverIntervalMs: 0 } });
		hub.ingest(hook({ hook_event_name: 'UserPromptSubmit', prompt: 'probe' }, 1000));
		return { hub, terminal, session: () => hub.getSnapshot().sessions[0]! };
	}

	it('keeps accepted questions through background work, prioritises a permission and removes only the answered item', async () => {
		const { hub, terminal, session } = setup();
		hub.ingest(hook({ ...payload, hook_event_name: 'PreToolUse' }, 1900));
		expect(session().pending).toBeNull();
		hub.ingest(offer());
		hub.ingest(offer());
		hub.ingest(hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} }, 2100));
		expect(session()).toMatchObject({ phase: 'awaiting_answer', pending: { summary: 'Choose a colour', options: ['Green', 'Blue'] } });
		expect(session().followUpQuestions).toHaveLength(2);
		hub.ingest(hook({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: {} }, 2200));
		expect(session().phase).toBe('awaiting_permission');
		hub.ingest(hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {} }, 2300));
		terminal.readScreen = vi.fn()
			.mockResolvedValueOnce(['• Queued follow-up inputs','? 2 questions','shift+← to answer','› Draft','? for shortcuts'])
			.mockResolvedValueOnce(panel('Choose a colour', 'Green'))
			.mockResolvedValue(panel('Choose a colour', 'Blue'));
		expect(await hub.perform(target, { type: 'navigate', direction: 'down' })).toMatchObject({ ok: true });
		expect(session().followUpQuestions?.[0]?.selectedOption).toBe('Blue');
		expect(await hub.perform(target, { type: 'confirm' })).toMatchObject({ ok: true });
		expect(terminal.keysSent()).toEqual(['shift+left', 'down', 'enter']);
		hub.ingest(reply(0));
		expect(session().pending?.summary).toBe('Choose a size');
		terminal.readScreen = async () => panel('Choose a size', 'Large');
		expect(await hub.perform(target, { type: 'approve', scope: 'once' })).toMatchObject({ ok: true });
		hub.ingest(reply(1));
		expect(session()).toMatchObject({ phase: 'working', pending: null, lastPrompt: 'probe' });
		expect(terminal.keysSent()).toEqual(['shift+left', 'down', 'enter', 'enter']);
	});

	it('opens without submitting, changes questions with a held turn and submits the highlighted item out of order', async () => {
		const { hub, terminal, session } = setup();
		hub.ingest(offer());
		const first = [...panel('Choose a colour', 'Green').slice(0, -1), 'enter submit   shift+← next question   shift+→ main prompt'];
		const second = [...panel('Choose a size', 'Large').slice(0, -1), 'enter submit   shift+→ prev question'];
		terminal.readScreen = vi.fn()
			.mockResolvedValueOnce(['• Queued follow-up inputs', '? 2 questions', 'shift+← to answer', '› Draft'])
			.mockResolvedValueOnce(first).mockResolvedValueOnce(first).mockResolvedValue(second);
		expect(await hub.perform(target, { type: 'openFollowUp' })).toMatchObject({ ok: true });
		expect(session().pending).toMatchObject({ selectedOption: 'Green' });
		expect(await hub.perform(target, { type: 'navigate', direction: 'right' })).toMatchObject({ ok: true });
		expect(session().pending).toMatchObject({ summary: 'Choose a size', selectedOption: 'Large' });
		expect(terminal.keysSent()).toEqual(['shift+left', 'shift+left']);
		expect(await hub.perform(target, { type: 'confirm' })).toMatchObject({ ok: true });
		hub.ingest(reply(1));
		expect(terminal.keysSent()).toEqual(['shift+left', 'shift+left', 'enter']);
		expect(session().pending).toMatchObject({ summary: 'Choose a colour' });
	});

	it('refreshes a choice moved at the keyboard before the deck can submit it', async () => {
		const { hub, terminal, session } = setup();
		hub.ingest(offer());
		terminal.readScreen = async () => panel('Choose a colour', 'Blue');
		expect(await hub.perform(target, { type: 'confirm' })).toMatchObject({ ok: false });
		expect(terminal.keysSent()).toEqual([]);
		expect(await hub.perform(target, { type: 'openFollowUp' })).toMatchObject({ ok: true });
		expect(session().pending).toMatchObject({ selectedOption: 'Blue' });
		expect(await hub.perform(target, { type: 'confirm' })).toMatchObject({ ok: true });
		expect(terminal.keysSent()).toEqual(['enter']);
	});

	it('refuses Enter in the composer, in an unrelated picker or without a screen', async () => {
		const { hub, terminal } = setup();
		hub.ingest(offer());
		expect(await hub.perform(target, { type: 'approve' })).toMatchObject({ ok: false });
		for (const screen of [['› unfinished draft'], panel('Another question', 'Choose a colour')]) {
			terminal.readScreen = async () => screen;
			expect(await hub.perform(target, { type: 'approve' })).toMatchObject({ ok: false });
		}
		expect(terminal.keysSent()).toEqual([]);
	});

	it('ignores a delayed offer after a reply or end of turn', () => {
		const { hub, session } = setup();
		hub.ingest(reply(0));
		hub.ingest(offer());
		expect(session().pending?.summary).toBe('Choose a size');
		hub.ingest(hook({ hook_event_name: 'Stop' }, 3500));
		hub.ingest(offer());
		expect(session()).toMatchObject({ phase: 'idle', pending: null });
	});
});

describe('codex sessions whose agent runs in the background server', () => {
	// Shapes taken from a real machine: a terminal UI started as `codex` in D:\work\notes, and the
	// shared server that a plain `codex` uses, which is the process that runs the hooks.
	const TUI: CodexProcess = { pid: 500, cwd: 'D:\\work\\notes', commandLine: 'C:\\nvm\\v24\\node_modules\\@openai\\codex\\vendor\\bin\\codex.exe' };
	const SERVER: CodexProcess = {
		pid: 900,
		cwd: 'C:\\Users\\dev\\.codex\\app-server-daemon\\workdir',
		commandLine: '"\\\\?\\C:\\Users\\dev\\.codex\\packages\\app-server-daemon\\releases\\0.172.0\\bin\\codex.exe" app-server --listen unix:// --analytics-default-enabled --managed-daemon',
	};
	const fromServer = (payload: Record<string, unknown>, at = 1_000) =>
		hook({ cwd: 'D:\\work\\notes', ...payload }, at, [{ pid: 31, name: 'powershell.exe' }, { pid: 900, name: 'codex.exe' }]);

	it('tells the kinds of codex.exe apart by their command line', () => {
		const kind = (commandLine: string | null) => kindOf({ pid: 1, cwd: null, commandLine });
		expect(kind(TUI.commandLine)).toBe('terminal');
		expect(kind(SERVER.commandLine)).toBe('server');
		expect(kind('codex.exe app-server --listen ws://127.0.0.1:4000')).toBe('server');
		expect(kind('"C:\\x y\\codex.exe" app-server daemon pid-update-loop')).toBe('server');
		expect(kind('codex.exe resume --last')).toBe('terminal');
		expect(kind('codex.exe -C D:\\work\\shop --no-daemon')).toBe('terminal');
		expect(kind('codex.exe -m gpt-x "fix the exec bug"')).toBe('terminal'); // a prompt, not a subcommand
		// Option values are not subcommands: `-C exec` is a folder called exec.
		expect(kind('codex.exe -C exec')).toBe('terminal');
		expect(kind('codex.exe -c model="x" exec --json "do it"')).toBe('other');
		expect(kind('codex.exe exec "do it"')).toBe('other');
		expect(kind('codex.exe mcp-server')).toBe('other');
		expect(kind(null)).toBe('unknown');
		expect(splitCommandLine('"a b\\c.exe"  -x "say ""hi"""  z')).toEqual(['a b\\c.exe', '-x', 'say "hi"', 'z']);
	});

	it('finds the one terminal that works in the session folder, and refuses to guess', () => {
		expect(findTerminal('D:\\work\\notes', [TUI, SERVER])).toBe(500);
		// Paths compare the Windows way.
		expect(findTerminal('d:/WORK/notes/', [TUI, SERVER])).toBe(500);
		expect(findTerminal('\\\\?\\D:\\work\\notes', [TUI])).toBe(500);
		// Another folder, an unknown folder, no folder: no terminal.
		expect(findTerminal('D:\\work\\other', [TUI, SERVER])).toBeUndefined();
		expect(findTerminal(undefined, [TUI])).toBeUndefined();
		expect(findTerminal('D:\\work\\notes', [{ ...TUI, cwd: null }])).toBeUndefined();
		// Two terminals in the same folder: a wrong pick would type into the wrong session.
		expect(findTerminal('D:\\work\\notes', [TUI, { ...TUI, pid: 501 }])).toBeUndefined();
		// `codex exec` and the server itself in that folder are not terminals.
		expect(findTerminal('D:\\work\\notes', [{ pid: 7, cwd: 'D:\\work\\notes', commandLine: 'codex.exe exec "x"' }, { ...SERVER, cwd: 'D:\\work\\notes' }])).toBeUndefined();
		// --cd wins over the directory the terminal was started in.
		const elsewhere = { pid: 600, cwd: 'C:\\Users\\dev', commandLine: 'codex.exe --cd D:\\work\\notes' };
		expect(findTerminal('D:\\work\\notes', [elsewhere])).toBe(600);
		expect(findTerminal('C:\\Users\\dev', [elsewhere])).toBeUndefined();
		expect(findTerminal('C:\\Users\\dev\\proj', [{ pid: 601, cwd: 'C:\\Users\\dev', commandLine: 'codex.exe -C proj' }])).toBe(601);
		expect(findTerminal('C:\\Users', [{ pid: 602, cwd: 'C:\\Users\\dev', commandLine: 'codex.exe -C ..' }])).toBeUndefined();
	});

	it('reports the terminal UI process, not the server that ran the hook', async () => {
		const terminal = fakeTerminal();
		const a = createCodexAdapter({ integration: { codexHome: NO_HOME }, listProcesses: async () => [TUI, SERVER] });
		const hub = createHubInternal({ terminal, adapters: [a], noPipe: true, settings: { discoverIntervalMs: 0 } });
		await a.discover!(); // the hub's periodic call: the adapter lists the Codex processes
		hub.ingest(fromServer({ hook_event_name: 'UserPromptSubmit', turn_id: 't', prompt: 'go' }));
		hub.ingest(fromServer({ hook_event_name: 'PermissionRequest', turn_id: 't', tool_name: 'Bash', tool_input: { command: 'rm x' } }, 2_000));
		const s = hub.getSnapshot().sessions[0]!;
		// Only the pid: the pane id in the hook's environment belongs to wherever the server was started.
		expect(s.terminal).toEqual({ kind: 'unknown', pid: 500 });
		expect(await hub.perform({ kind: 'session', id: s.id }, { type: 'approve' })).toMatchObject({ ok: true });
		expect(terminal.calls.at(-1)).toMatchObject({ op: 'sendInput', target: { pid: 500 }, input: [{ kind: 'keys', keys: ['y'] }] });
	});

	it('gives no terminal when it cannot tell, so that keys are refused instead of typed somewhere', async () => {
		const terminal = fakeTerminal();
		const a = createCodexAdapter({ integration: { codexHome: NO_HOME }, listProcesses: async () => [TUI, { ...TUI, pid: 501 }, SERVER] });
		const hub = createHubInternal({ terminal, adapters: [a], noPipe: true, settings: { discoverIntervalMs: 0 } });
		await a.discover!();
		hub.ingest(fromServer({ hook_event_name: 'PermissionRequest', turn_id: 't', tool_name: 'Bash', tool_input: { command: 'rm x' } }));
		const s = hub.getSnapshot().sessions[0]!;
		expect(s.phase).toBe('awaiting_permission'); // the session still shows and animates
		expect(s.terminal).toBeNull();
		expect(await hub.perform({ kind: 'session', id: s.id }, { type: 'approve' })).toMatchObject({ ok: false, reason: 'no-terminal' });
		expect(terminal.calls).toEqual([]);
	});

	it('keeps using the hook process when Codex runs its agent in the terminal itself', async () => {
		const a = createCodexAdapter({ integration: { codexHome: NO_HOME }, listProcesses: async () => [{ ...TUI, pid: 20 }, SERVER] });
		const hub = createHubInternal({ terminal: fakeTerminal(), adapters: [a], noPipe: true, settings: { discoverIntervalMs: 0 } });
		await a.discover!();
		hub.ingest(hook({ hook_event_name: 'UserPromptSubmit', prompt: 'go' })); // chain: powershell < codex.exe:20 < node.exe
		expect(hub.getSnapshot().sessions[0]!.terminal).toEqual({ kind: 'windows-terminal', pid: 20, wtSession: 'wt-guid' });
	});

	it('looks again when a process is new, and falls back to the hook chain while the bridge cannot list', async () => {
		let list: CodexProcess[] | Error = [SERVER];
		let calls = 0;
		let clock = 10_000;
		const terminals = new CodexTerminals({
			listProcesses: async () => {
				calls++;
				if (list instanceof Error) throw list;
				return list;
			},
			now: () => clock,
			minRefreshGapMs: 1_000,
		});
		const fromHook = { kind: 'unknown' as const, pid: 900 };
		// Nothing listed yet: the hook's own chain, and a listing is started.
		expect(terminals.resolve('D:\\work\\notes', 900, fromHook)).toBe(fromHook);
		await terminals.refresh();
		expect(calls).toBe(1);
		// The server is known, but no terminal works in that folder yet: unknown, and (after the gap) another look.
		expect(terminals.resolve('D:\\work\\notes', 900, fromHook)).toBeUndefined();
		expect(calls).toBe(1); // throttled
		list = [SERVER, TUI];
		clock += 1_500;
		expect(terminals.resolve('D:\\work\\notes', 900, fromHook)).toBeUndefined();
		await terminals.refresh();
		expect(calls).toBe(2);
		expect(terminals.resolve('D:\\work\\notes', 900, fromHook)).toEqual({ pid: 500 });
		// A codex.exe that started after the last listing: unknown until listed.
		clock += 1_500;
		expect(terminals.resolve('D:\\work\\x', 777, { kind: 'unknown', pid: 777 })).toBeUndefined();
		await terminals.refresh();
		// The bridge stops answering: back to the hook's own chain rather than no terminal at all.
		list = new Error('terminal bridge is not available');
		await terminals.refresh();
		expect(terminals.resolve('D:\\work\\notes', 900, fromHook)).toBe(fromHook);
	});
});

describe('codex windows on the deck before their first prompt', () => {
	// Codex's terminal UI fires its first hook with the first prompt. Until then a window is known
	// only as a process: the adapter lists it, and the conversation that starts in it continues
	// the same hub session.
	const fileTime = (ms: number) => String((ms + 11_644_473_600_000) * 10_000);
	const TUI: CodexProcess = {
		pid: 500,
		cwd: 'D:\\work\\notes',
		commandLine: 'C:\\nvm\\v24\\node_modules\\@openai\\codex\\vendor\\bin\\codex.exe',
		hasConsole: true,
		startedAtFileTime: fileTime(900_000),
	};
	const SERVER: CodexProcess = {
		pid: 900,
		cwd: 'C:\\Users\\dev\\.codex\\app-server-daemon\\workdir',
		commandLine: '"\\\\?\\C:\\Users\\dev\\.codex\\packages\\app-server-daemon\\releases\\0.172.0\\bin\\codex.exe" app-server --listen unix:// --managed-daemon',
		hasConsole: false,
	};
	const WINDOW = `codex:window-${fileTime(900_000)}-500`;
	const fromServer = (payload: Record<string, unknown>, at: number) =>
		hook({ cwd: 'D:\\work\\notes', ...payload }, at, [{ pid: 31, name: 'powershell.exe' }, { pid: 900, name: 'codex.exe' }]);

	/** A hub with the Codex adapter over a process list the test controls; the hub's clock starts at 1 000 000. */
	function deck(initial: CodexProcess[] | Error) {
		let list = initial;
		let clock = 1_000_000;
		const terminal = fakeTerminal();
		const a = createCodexAdapter({
			integration: { codexHome: NO_HOME },
			listProcesses: async () => {
				if (list instanceof Error) throw list;
				return list;
			},
		});
		const hub = createHubInternal({
			terminal,
			adapters: [a],
			noPipe: true,
			now: () => clock,
			isPidAlive: (pid) => !(list instanceof Error) && list.some((p) => p.pid === pid),
			settings: { discoverIntervalMs: 60_000 },
		});
		return {
			hub,
			terminal,
			adapter: a,
			set(next: CodexProcess[] | Error) {
				list = next;
			},
			/** Moves the clock and runs one discovery pass. */
			async poll(ms = 5_000) {
				clock += ms;
				await hub.discoverNow();
			},
			sessions: () => hub.getSnapshot().sessions,
			now: () => clock,
		};
	}

	it('shows a window as an idle session as soon as it is open, and its first prompt continues that session', async () => {
		const d = deck([TUI, SERVER]);
		await d.hub.start();
		await d.poll(0);
		expect(d.sessions()).toMatchObject([
			{ id: WINDOW, agent: 'codex', phase: 'idle', discoveredOnly: true, title: 'notes', cwd: 'D:\\work\\notes', startedAt: 900_000, terminal: { pid: 500 } },
		]);
		// The deck can already type into it: Talk's tap (Enter) before Codex has reported anything.
		expect(await d.hub.perform({ kind: 'session', id: WINDOW }, { type: 'sendText', text: '', submit: true })).toMatchObject({ ok: true });
		expect(d.terminal.calls.at(-1)).toMatchObject({ op: 'sendInput', target: { pid: 500 }, input: [{ kind: 'keys', keys: ['enter'] }] });

		// The first prompt: Codex's own session id appears now, from the background server.
		d.hub.ingest(fromServer({ session_id: 'conv-1', hook_event_name: 'SessionStart', source: 'startup', model: 'gpt-x' }, d.now() + 100));
		d.hub.ingest(fromServer({ session_id: 'conv-1', hook_event_name: 'UserPromptSubmit', turn_id: 't', prompt: 'go' }, d.now() + 110));
		expect(d.sessions()).toHaveLength(1);
		expect(d.sessions()[0]).toMatchObject({ id: WINDOW, phase: 'working', discoveredOnly: false, lastPrompt: 'go', startedAt: 900_000, terminal: { pid: 500 } });

		// Polling goes on and says nothing about the state: the turn stays as the hooks left it.
		await d.poll();
		await d.poll();
		expect(d.sessions()).toMatchObject([{ id: WINDOW, phase: 'working' }]);
		d.hub.ingest(fromServer({ session_id: 'conv-1', hook_event_name: 'PermissionRequest', turn_id: 't', tool_name: 'Bash', tool_input: { command: 'rm x' } }, d.now() + 10));
		expect(await d.hub.perform({ kind: 'session', id: WINDOW }, { type: 'approve' })).toMatchObject({ ok: true });
		expect(d.terminal.calls.at(-1)).toMatchObject({ op: 'sendInput', target: { pid: 500 }, input: [{ kind: 'keys', keys: ['y'] }] });

		// The window is closed (no SessionEnd from a closed tab): gone from the list, then its process is checked.
		d.set([SERVER]);
		await d.poll();
		await d.poll();
		expect(d.sessions()).toMatchObject([{ id: WINDOW, phase: 'ended' }]);
		await d.hub.stop();
	});

	it('ends a window that was closed without a prompt, and nothing while the processes cannot be listed', async () => {
		const d = deck([TUI, SERVER]);
		await d.hub.start();
		await d.poll(0);
		expect(d.sessions()).toMatchObject([{ id: WINDOW, phase: 'idle' }]);
		// The bridge stops answering: unknown is not "closed".
		d.set(new Error('terminal bridge is not available'));
		await d.poll();
		await d.poll();
		await d.poll();
		expect(d.sessions()).toMatchObject([{ id: WINDOW, phase: 'idle' }]);
		d.set([SERVER]);
		await d.poll();
		await d.poll();
		expect(d.sessions()).toMatchObject([{ id: WINDOW, phase: 'ended' }]);
		await d.hub.stop();
	});

	it('lists only what is a terminal UI and can be told apart', async () => {
		const list = async (processes: CodexProcess[]) => {
			const a = createCodexAdapter({ integration: { codexHome: NO_HOME }, listProcesses: async () => processes });
			return (await a.discover!()).map((s) => s.pid);
		};
		// A server, `codex exec`, and a windowed program that is also called codex.exe (the desktop app) are no windows.
		const desktop: CodexProcess = { pid: 700, cwd: 'D:\\work\\notes', commandLine: '"C:\\Program Files\\Codex\\Codex.exe"', hasConsole: false };
		expect(await list([SERVER, { pid: 7, cwd: 'D:\\work\\notes', commandLine: 'codex.exe exec "x"', hasConsole: true }, desktop])).toEqual([]);
		expect(kindOf(desktop)).toBe('other');
		// Without a console it is still a server when its command line says so.
		expect(kindOf(SERVER)).toBe('server');
		// The windowed program does not make the folder ambiguous either.
		expect(await list([TUI, desktop, SERVER])).toEqual([500]);
		// Terminals in different folders: each is listed.
		expect(await list([TUI, { ...TUI, pid: 501, cwd: 'D:\\work\\shop' }])).toEqual([500, 501]);
		// Two in one folder: a session there could not be mapped to either, so neither is listed.
		expect(await list([TUI, { ...TUI, pid: 501 }, { ...TUI, pid: 502, cwd: 'D:\\work\\shop' }])).toEqual([502]);
		// An unreadable process (elevated) has no folder.
		expect(await list([{ pid: 503, cwd: null, commandLine: null, hasConsole: null }])).toEqual([]);
		// --cd names the folder, and is what the session shows.
		const a = createCodexAdapter({ integration: { codexHome: NO_HOME }, listProcesses: async () => [{ ...TUI, cwd: 'C:\\Users\\dev', commandLine: 'codex.exe --cd D:\\work\\notes' }] });
		expect(await a.discover!()).toMatchObject([{ pid: 500, cwd: 'D:\\work\\notes', startedAt: 900_000 }]);
		// No status ever: what a session does comes from hooks, never from the process list.
		expect((await a.discover!()).every((s) => s.status === undefined)).toBe(true);
	});

	it('drops a window nothing has reported from when a second terminal opens in its folder', async () => {
		const d = deck([TUI, SERVER]);
		await d.hub.start();
		await d.poll(0);
		expect(d.sessions()).toMatchObject([{ id: WINDOW, phase: 'idle' }]);
		d.set([TUI, { ...TUI, pid: 501, startedAtFileTime: fileTime(1_001_000) }, SERVER]);
		await d.poll();
		await d.poll();
		expect(d.sessions()).toMatchObject([{ id: WINDOW, phase: 'ended' }]);
		// A session there shows from its hooks, under its own id and without a terminal, as before.
		d.hub.ingest(fromServer({ session_id: 'conv-1', hook_event_name: 'UserPromptSubmit', turn_id: 't', prompt: 'go' }, d.now() + 10));
		expect(d.sessions().find((s) => s.id === 'codex:conv-1')).toMatchObject({ phase: 'working', terminal: null });
		await d.hub.stop();
	});

	it('keeps a conversation that reported before its window was listed as one session', async () => {
		// `codex "do it"`: the first hooks arrive before any listing has shown the new process.
		const d = deck([SERVER]);
		await d.hub.start();
		await d.poll(0);
		d.hub.ingest(fromServer({ session_id: 'conv-1', hook_event_name: 'UserPromptSubmit', turn_id: 't', prompt: 'do it' }, d.now() + 10));
		expect(d.sessions()).toMatchObject([{ id: 'codex:conv-1', phase: 'working', terminal: null }]);
		d.set([TUI, SERVER]);
		await d.poll();
		// The window is that conversation's: no second session.
		expect(d.sessions()).toMatchObject([{ id: 'codex:conv-1', phase: 'working' }]);
		d.hub.ingest(fromServer({ session_id: 'conv-1', hook_event_name: 'Stop', turn_id: 't', last_assistant_message: 'done' }, d.now() + 10));
		expect(d.sessions()).toMatchObject([{ id: 'codex:conv-1', phase: 'idle', terminal: { pid: 500 } }]);
		await d.poll();
		expect(d.sessions()).toHaveLength(1);
		await d.hub.stop();
	});

	it('does not give a new window to a conversation that last reported before the window existed', async () => {
		// A conversation without a terminal in that folder (the desktop app, say), quiet since 950 000.
		const d = deck([SERVER]);
		await d.hub.start();
		await d.poll(0);
		d.hub.ingest(fromServer({ session_id: 'old', hook_event_name: 'Stop', turn_id: 't' }, 1_000_010));
		const later = { ...TUI, startedAtFileTime: fileTime(1_002_000) };
		d.set([later, SERVER]);
		await d.poll();
		expect(d.sessions().map((s) => s.id).sort()).toEqual(['codex:old', `codex:window-${fileTime(1_002_000)}-500`]);
		await d.hub.stop();
	});

	it('gives the window back when its conversation ends and the terminal stays open', async () => {
		const d = deck([TUI, SERVER]);
		await d.hub.start();
		await d.poll(0);
		d.hub.ingest(fromServer({ session_id: 'conv-1', hook_event_name: 'UserPromptSubmit', turn_id: 't', prompt: 'go' }, d.now() + 10));
		d.hub.ingest(fromServer({ session_id: 'conv-1', hook_event_name: 'SessionEnd', reason: 'other' }, d.now() + 20));
		expect(d.sessions()).toMatchObject([{ id: WINDOW, phase: 'ended' }]);
		// The next conversation in that window is the same key again.
		d.hub.ingest(fromServer({ session_id: 'conv-2', hook_event_name: 'SessionStart', source: 'startup' }, d.now() + 30));
		d.hub.ingest(fromServer({ session_id: 'conv-2', hook_event_name: 'UserPromptSubmit', turn_id: 'u', prompt: 'again' }, d.now() + 40));
		expect(d.sessions()).toMatchObject([{ id: WINDOW, phase: 'working', lastPrompt: 'again' }]);
		// A second conversation while the first still runs in the same window keeps its own id.
		d.hub.ingest(fromServer({ session_id: 'conv-3', hook_event_name: 'UserPromptSubmit', turn_id: 'v', prompt: 'side' }, d.now() + 50));
		expect(d.sessions().map((s) => s.id).sort()).toEqual(['codex:conv-3', WINDOW].sort());
		await d.hub.stop();
	});

	it('needs the process list: without it a session appears with its first prompt, as Codex reports it', async () => {
		const plain = adapter();
		expect(await plain.discover!()).toEqual([]);
		expect(plain.discoverSteadily).toBe(false);
		// With it, polling is the only way a new window is found: the hub keeps asking at its base interval.
		expect(createCodexAdapter({ integration: { codexHome: NO_HOME }, listProcesses: async () => [] }).discoverSteadily).toBe(true);
	});
});

describe('voice and agents with their own or no dictation', () => {
	beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
	afterEach(() => vi.useRealTimers());

	async function started(nativeVoice: NativeVoiceBinding | null | undefined, voice: Record<string, unknown> = {}) {
		const terminal = fakeTerminal();
		const hub = createHubInternal({
			terminal,
			adapters: [testAdapter(nativeVoice === undefined ? {} : { nativeVoice })],
			noPipe: true,
			settings: { discoverIntervalMs: 0, voice: { provider: 'agent-native', nativeKey: 'space', nativeMode: 'hold', hotkey: 'win+h', hotkeyMode: 'tap', ...voice } },
			voiceRepeatMs: 70,
		});
		await hub.start();
		hub.dispatch(ev('s', 'session.started', { at: 1, context: { terminal: { kind: 'windows-terminal', pid: 9, wtSession: 'wt' } } }));
		return { hub, terminal };
	}
	const sel = { kind: 'selected' } as const;

	it('refuses agent-native dictation for an agent without one, and types nothing', async () => {
		const { hub, terminal } = await started(null);
		const r = await hub.perform(sel, { type: 'voice', action: 'start' });
		expect(r).toMatchObject({ ok: false, reason: 'unsupported', sessionId: 'test-agent:s' });
		expect(r.message).toMatch(/no dictation the deck can start/);
		expect(terminal.calls).toEqual([]);
		expect(hub.getSnapshot().voice.active).toBe(false);
		// Stopping is always allowed.
		expect(await hub.perform(sel, { type: 'voice', action: 'stop' })).toMatchObject({ ok: true });
		await hub.stop();
	});

	it('still offers the other providers for that agent', async () => {
		const { hub, terminal } = await started(null, { provider: 'windows-voice-typing' });
		expect(await hub.perform(sel, { type: 'voice', action: 'start' })).toMatchObject({ ok: true });
		expect(terminal.calls.map((c) => c.op)).toEqual(['focus', 'global']);
		await hub.stop();
		expect(terminal.calls.map((c) => c.op)).toEqual(['focus', 'global']);
	});

	it("uses an agent's own push-to-talk key and mode instead of the settings'", async () => {
		const { hub, terminal } = await started({ key: 'f8', mode: 'tap' });
		expect(await hub.perform(sel, { type: 'voice', action: 'start' })).toMatchObject({ ok: true });
		await vi.advanceTimersByTimeAsync(500);
		expect(terminal.keysSent()).toEqual(['f8']); // tap mode: no repeats
		expect(await hub.perform(sel, { type: 'voice', action: 'stop' })).toMatchObject({ ok: true });
		expect(terminal.keysSent()).toEqual(['f8', 'f8']);
		await hub.stop();
	});

	const composer = ['› Ask Codex to do anything', '  GPT-6.2-Astra default · D:\\work', '  ← for agents · ? for shortcuts'];
	const call = [' voice ⠴ connecting     f9 mute     /voice stop', '   mic ▁▁▁▁▁▁  codex ▁▁▁▁▁▁', '', ...composer];

	it('recognises muted meters during work and treats unfamiliar voice controls as unknown', () => {
		const read = adapter().nativeVoice!.screenState!;
		expect(read([call[0]!.replace('f9 mute', 'f9 unmute'), call[1]!, '• Working (2s • esc to interrupt)', ...composer])).toBe('on');
		expect(read(['voice connected    f9 audio', ...composer])).toBe('unknown');
		expect(read(['call options   F9', ...composer])).toBe('unknown');
		expect(read(composer)).toBe('off');
	});

	it('checks the Codex call display and never turns voice back on after a keyboard stop', async () => {
		const { hub, terminal } = await started(adapter().nativeVoice);
		let rows = composer;
		terminal.readScreen = vi.fn(async () => rows);
		const start = hub.perform(sel, { type: 'voice', action: 'start' });
		await vi.advanceTimersByTimeAsync(1);
		rows = call;
		await vi.advanceTimersByTimeAsync(60);
		expect(await start).toMatchObject({ ok: true });
		expect(terminal.keysSent()).toEqual(['f8']);
		rows = composer;
		expect(await hub.perform(sel, { type: 'voice', action: 'stop' })).toMatchObject({ ok: true });
		expect(terminal.keysSent()).toEqual(['f8']);
		await hub.stop();
	});

	it('reports an unreadable Codex call and can retry the stop once the terminal is visible', async () => {
		const { hub, terminal } = await started(adapter().nativeVoice);
		let rows = call;
		terminal.readScreen = async () => rows;
		expect(await hub.perform(sel, { type: 'voice', action: 'start' })).toMatchObject({ ok: true });
		rows = ['1. Allow', '2. Deny'];
		expect(await hub.perform(sel, { type: 'voice', action: 'stop' })).toMatchObject({ ok: false });
		expect(hub.getSnapshot().voice.active).toBe(true);
		expect(terminal.keysSent()).toEqual([]);
		rows = call;
		const stop = hub.perform(sel, { type: 'voice', action: 'stop' });
		await vi.advanceTimersByTimeAsync(1);
		rows = composer;
		await vi.advanceTimersByTimeAsync(60);
		expect(await stop).toMatchObject({ ok: true });
		expect(terminal.keysSent()).toEqual(['f8']);
		await hub.stop();
	});

	it('toggles the visible Codex state when a call was started at the keyboard', async () => {
		const { hub, terminal } = await started(adapter().nativeVoice);
		let rows = call;
		terminal.readScreen = async () => rows;
		const toggle = hub.perform(sel, { type: 'voice', action: 'toggle' });
		await vi.advanceTimersByTimeAsync(1);
		rows = composer;
		await vi.advanceTimersByTimeAsync(60);
		expect(await toggle).toMatchObject({ ok: true });
		expect(hub.getSnapshot().voice.active).toBe(false);
		expect(terminal.keysSent()).toEqual(['f8']);
		await hub.stop();
	});

	it('retains the release target when F8 was delivered and the following screen read failed', async () => {
		const { hub, terminal } = await started(adapter().nativeVoice);
		terminal.readScreen = vi.fn().mockResolvedValueOnce(composer).mockRejectedValue(new Error('gone'));
		const start = hub.perform(sel, { type: 'voice', action: 'start' });
		const result = expect(start).resolves.toMatchObject({ ok: false });
		await vi.advanceTimersByTimeAsync(60);
		await result;
		expect(hub.getSnapshot().voice.active).toBe(true);
		terminal.readScreen = vi.fn().mockResolvedValueOnce(call).mockResolvedValue(composer);
		const stop = hub.perform(sel, { type: 'voice', action: 'stop' });
		await vi.advanceTimersByTimeAsync(60);
		expect(await stop).toMatchObject({ ok: true });
		expect(terminal.keysSent()).toEqual(['f8','f8']);
		await hub.stop();
	});
});

describe('codex hooks file (pure merge logic)', () => {
	const EXE = 'C:\\Users\\dev\\.codex\\hyper-ai-terminal\\bin\\hat-bridge.exe';
	const mine = { matcher: '^Bash$', hooks: [{ type: 'command', command: 'python C:\\my\\check.py', timeout: 30 }] };

	it('writes a command PowerShell can run, quoting only when it has to', () => {
		expect(hookCommand(EXE)).toBe(`${EXE} emit --agent codex --kind hook`);
		expect(hookCommand("C:\\Users\\John O'Neil\\.codex\\hyper-ai-terminal\\bin\\hat-bridge.exe")).toBe(
			"& 'C:\\Users\\John O''Neil\\.codex\\hyper-ai-terminal\\bin\\hat-bridge.exe' emit --agent codex --kind hook",
		);
		// Background everywhere except SessionEnd, which Codex would cancel.
		expect(plannedGroup('Stop', EXE)).toEqual({ hooks: [{ type: 'command', command: hookCommand(EXE), async: true, timeout: 10 }] });
		expect(plannedGroup('SessionEnd', EXE)).toEqual({ hooks: [{ type: 'command', command: hookCommand(EXE), timeout: 3 }] });
	});

	it('recognises its own entries wherever the executable lives, and nothing else', () => {
		expect(isOurGroup(plannedGroup('Stop', EXE))).toBe(true);
		expect(isOurGroup(plannedGroup('Stop', 'D:\\with space\\hat-bridge.exe'))).toBe(true);
		expect(isOurGroup(mine)).toBe(false);
		expect(isOurGroup({ hooks: [] })).toBe(false);
		expect(isOurGroup({ hooks: [{ type: 'command', command: 'hat-bridge.exe emit --agent claude-code --kind hook' }] })).toBe(false);
		// A group that mixes our handler with the user's is the user's.
		expect(isOurGroup({ hooks: [plannedGroup('Stop', EXE).hooks[0], mine.hooks[0]] })).toBe(false);
	});

	it('merges into existing hooks without touching them, and removes only its own', () => {
		const doc = asHooksDocument({ description: 'my hooks', hooks: { PreToolUse: [mine], Notification: [mine] } })!;
		const merged = mergeHooks(doc, EXE);
		expect(merged['description']).toBe('my hooks');
		expect(merged.hooks['PreToolUse']).toEqual([mine, plannedGroup('PreToolUse', EXE)]);
		expect(merged.hooks['Notification']).toEqual([mine]);
		expect(Object.keys(merged.hooks).sort()).toEqual([...CODEX_HOOK_EVENTS, 'Notification'].sort());
		expect(inspectHooks(merged, EXE)).toMatchObject({ missing: [], different: [], stale: [], ours: CODEX_HOOK_EVENTS.length });
		expect(inspectHooks(merged, EXE).current).toHaveLength(CODEX_HOOK_EVENTS.length);
		// Merging again changes nothing; a moved executable shows as "different".
		expect(mergeHooks(merged, EXE)).toEqual(merged);
		expect(inspectHooks(merged, 'D:\\elsewhere\\hat-bridge.exe').different).toHaveLength(CODEX_HOOK_EVENTS.length);

		const { doc: cleaned, removed } = removeHooks(merged);
		expect(removed).toBe(CODEX_HOOK_EVENTS.length);
		expect(cleaned).toEqual(doc);
		expect(doc.hooks['PreToolUse']).toEqual([mine]); // inputs are never mutated
	});

	it('reports missing, changed and left-over entries', () => {
		const doc = mergeHooks(asHooksDocument({})!, EXE);
		delete doc.hooks['Stop'];
		(doc.hooks['Interrupt']![0] as { hooks: Record<string, unknown>[] }).hooks[0]!['timeout'] = 99;
		doc.hooks['Notification'] = [plannedGroup('Notification', EXE)];
		expect(inspectHooks(doc, EXE)).toMatchObject({ missing: ['Stop'], different: ['Interrupt'], stale: ['Notification'] });
	});

	it('accepts only the documented shape', () => {
		expect(asHooksDocument({})).toEqual({ hooks: {} });
		for (const bad of [null, [], 'x', { hooks: [] }, { hooks: { Stop: {} } }]) expect(asHooksDocument(bad)).toBeNull();
	});
});

describe('codex integration installer (hooks.json entries and the emitter folder)', () => {
	const ROOT = join(REPO_ROOT, '.tmp', 'hub', 'test-codex-homes', `run-${process.pid}-${Date.now()}`);
	let home: string;
	let bridge: string;
	let k = 0;
	let clock = Date.UTC(2026, 10, 30, 12, 0, 0);
	const integ = () => createCodexIntegration({ codexHome: home, bridgeDir: bridge, now: () => (clock += 1000), retry: { attempts: 2, delayMs: 5 } });
	const hooksFile = () => join(home, 'hooks.json');
	const readHooks = () => JSON.parse(readFileSync(hooksFile(), 'utf8')) as { hooks: Record<string, unknown[]>; description?: string };

	beforeEach(() => {
		home = join(ROOT, `home-${++k}`);
		bridge = join(ROOT, `bridge-${k}`);
		mkdirSync(home, { recursive: true });
		writeFileSync(join(home, 'config.toml'), 'model = "gpt-x"\n');
		mkdirSync(bridge, { recursive: true });
		writeFileSync(join(bridge, 'hat-bridge.exe'), 'MZ fake bridge');
		writeFileSync(join(bridge, 'README.md'), 'not copied');
	});
	afterAll(() => {
		try {
			rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch {
			/* scratch space under .tmp */
		}
	});

	it('installs into a home without hooks, idempotently, and removes every trace', async () => {
		const i = integ();
		expect(await i.status()).toMatchObject({ status: 'missing' });

		const dry = await i.install({ dryRun: true });
		expect(dry.status).toBe('missing');
		expect(dry.details.join('\n')).toMatch(/would create .*hooks\.json/);
		expect(existsSync(hooksFile())).toBe(false);
		expect(existsSync(join(home, 'hyper-ai-terminal'))).toBe(false);

		const done = await i.install();
		expect(done.status).toBe('installed');
		// Codex skips hooks until the user has reviewed them: every report has to say so.
		expect(done.details).toContain(TRUST_HINT);
		expect(readdirSync(join(home, 'hyper-ai-terminal', 'bin'))).toEqual(['hat-bridge.exe']);
		const hooks = readHooks().hooks;
		expect(Object.keys(hooks).sort()).toEqual([...CODEX_HOOK_EVENTS].sort());
		expect(hooks['Stop']).toEqual([{ hooks: [{ type: 'command', command: hookCommand(i.exePath), async: true, timeout: 10 }] }]);
		expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe('model = "gpt-x"\n');

		const status = await i.status();
		expect(status.status).toBe('installed');
		expect(status.details).toContain(TRUST_HINT);
		const before = readFileSync(hooksFile(), 'utf8');
		const again = await i.install();
		expect(again.status).toBe('installed');
		expect(again.details.join('\n')).toContain('nothing to do');
		expect(readFileSync(hooksFile(), 'utf8')).toBe(before);

		expect((await i.uninstall({ dryRun: true })).status).toBe('installed');
		expect(existsSync(hooksFile())).toBe(true);
		const gone = await i.uninstall();
		expect(gone.status).toBe('missing');
		// The file was ours alone: it is deleted. Only the saved copies remain in our folder.
		expect(existsSync(hooksFile())).toBe(false);
		expect(existsSync(join(home, 'hyper-ai-terminal', 'bin'))).toBe(false);
		expect(readdirSync(join(home, 'hyper-ai-terminal'))).toEqual(['backups']);
		expect((await i.status()).status).toBe('missing');
		expect((await i.uninstall()).details.join('\n')).toContain('nothing to do');
	});

	it("keeps the user's own hooks, their formatting style and a copy of the file as it was", async () => {
		const mine = { description: 'mine', hooks: { PreToolUse: [{ matcher: '^Bash$', hooks: [{ type: 'command', command: 'python check.py' }] }], Notification: [] } };
		const original = JSON.stringify(mine, null, '\t') + '\n';
		writeFileSync(hooksFile(), original);
		const i = integ();
		expect((await i.status()).status).toBe('missing');
		const done = await i.install();
		expect(done.status).toBe('installed');
		expect(done.details.join('\n')).toContain('previous hooks.json kept in');

		const raw = readFileSync(hooksFile(), 'utf8');
		expect(raw).toContain('\n\t"description"'); // tabs kept
		const now = readHooks();
		expect(now.description).toBe('mine');
		expect(now.hooks['PreToolUse']![0]).toEqual(mine.hooks.PreToolUse[0]);
		expect(now.hooks['PreToolUse']).toHaveLength(2);
		expect(now.hooks['Notification']).toEqual([]);
		const backups = readdirSync(join(home, 'hyper-ai-terminal', 'backups'));
		expect(backups).toHaveLength(1);
		expect(readFileSync(join(home, 'hyper-ai-terminal', 'backups', backups[0]!), 'utf8')).toBe(original);

		expect((await i.uninstall()).status).toBe('missing');
		// Their file is back to what it was, byte for byte, and still there.
		expect(readFileSync(hooksFile(), 'utf8')).toBe(original);
	});

	it('reports and repairs an old or damaged installation', async () => {
		const i = integ();
		await i.install();
		writeFileSync(join(bridge, 'hat-bridge.exe'), 'MZ newer bridge');
		const stale = await i.status();
		expect(stale.status).toBe('outdated');
		expect(stale.details.join('\n')).toContain('differs from the bundled bridge');
		expect((await i.install()).status).toBe('installed');
		expect(readFileSync(i.exePath, 'utf8')).toBe('MZ newer bridge');
		expect(readdirSync(join(home, 'hyper-ai-terminal')).filter((n) => n.startsWith('bin.'))).toEqual([]);

		const doc = readHooks();
		delete doc.hooks['Interrupt'];
		writeFileSync(hooksFile(), JSON.stringify(doc, null, 2));
		expect((await i.status()).details.join('\n')).toContain('no hook installed for: Interrupt');
		expect((await i.install()).status).toBe('installed');
		expect(readHooks().hooks['Interrupt']).toHaveLength(1);

		rmSync(join(home, 'hyper-ai-terminal', 'bin'), { recursive: true });
		expect((await i.status()).status).toBe('outdated');
		expect((await i.install()).status).toBe('installed');
		expect(existsSync(i.exePath)).toBe(true);
	});

	it('never edits a hooks file it cannot read safely, and says why', async () => {
		const i = integ();
		for (const [content, reason] of [
			['{ not json', 'not valid JSON'],
			['{"hooks": []}', 'expected shape'],
		] as const) {
			writeFileSync(hooksFile(), content);
			expect(await i.status()).toMatchObject({ status: 'unknown' });
			const r = await i.install();
			expect(r.status).toBe('unknown');
			expect(r.details.join('\n')).toContain(reason);
			expect((await i.uninstall()).status).toBe('unknown');
			expect(readFileSync(hooksFile(), 'utf8')).toBe(content);
			expect(existsSync(join(home, 'hyper-ai-terminal'))).toBe(false);
		}
	});

	it('does not invent a Codex home, and needs the bridge to install', async () => {
		const absent = createCodexIntegration({ codexHome: join(ROOT, 'no-such-home'), bridgeDir: bridge });
		expect((await absent.status()).details.join('\n')).toContain('is Codex installed?');
		expect((await absent.install()).status).toBe('missing');
		expect(existsSync(join(ROOT, 'no-such-home'))).toBe(false);

		const noBridge = createCodexIntegration({ codexHome: home, bridgeDir: join(ROOT, 'no-bridge') });
		const r = await noBridge.install();
		expect(r.status).toBe('missing');
		expect(r.details.join('\n')).toContain('hat-bridge.exe not found');
		expect(existsSync(hooksFile())).toBe(false);
	});

	it('notes hooks declared in config.toml too, since Codex warns about the pair', async () => {
		writeFileSync(join(home, 'config.toml'), 'model = "x"\n\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "x"\n');
		expect((await integ().install()).details.join('\n')).toContain('config.toml also declares hooks');
	});

	it('does not mistake the trust Codex records in config.toml for hook declarations', async () => {
		// What `/hooks` wrote on a real machine after the installed entries were trusted.
		writeFileSync(
			join(home, 'config.toml'),
			'model = "x"\n\n[hooks.state]\n\n[hooks.state.\'C:\\Users\\dev\\.codex\\hooks.json:pre_tool_use:0:0\']\ntrusted_hash = "sha256:9370"\n',
		);
		const i = integ();
		expect((await i.install()).details.join('\n')).not.toContain('config.toml also declares hooks');
		expect((await i.status()).details.join('\n')).not.toContain('config.toml also declares hooks');
	});

	it('the adapter never lets an installer error escape', async () => {
		const a = createCodexAdapter({ integration: { codexHome: home, bridgeDir: bridge } });
		mkdirSync(hooksFile()); // a directory where the file should be
		const r = await a.integration!.status();
		expect(r.status).toBe('unknown');
		expect(r.details.join(' ')).toContain('failed');
	});
});
