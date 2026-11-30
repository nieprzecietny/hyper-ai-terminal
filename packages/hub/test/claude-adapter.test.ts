import { describe, expect, it } from 'vitest';
import type { IngestEnvelope, Session } from '@hat/protocol';
import { createClaudeCodeAdapter } from '../src/adapters/claude-code';
import { parseAgentsJson, discoverClaudeSessions } from '../src/adapters/claude-code/discover';
import { encodeClaudeCommand } from '../src/adapters/claude-code/keys';
import { claudePid, ClaudeCodeNormalizer } from '../src/adapters/claude-code/normalize';
import { summarizeQuestion, summarizeTool } from '../src/adapters/claude-code/summarize';
import { makeEnvelope } from '../src/dev/envelope';
import { createHubInternal } from '../src/hub';
import { fakeTerminal, loadFixture } from './helpers';

function replay(file: string) {
	const hub = createHubInternal({
		terminal: fakeTerminal(),
		adapters: [createClaudeCodeAdapter({ discover: false, integration: { claudeHome: '.tmp/hub/no-home' } })],
		noPipe: true,
		settings: { discoverIntervalMs: 0 },
	});
	const steps: { label: string; session: Session | undefined }[] = [];
	for (const envelope of loadFixture(file)) {
		hub.ingest(envelope);
		const p = envelope.payload as Record<string, string>;
		const label = envelope.kind === 'statusline' ? 'statusline' : `${p['hook_event_name']}${p['tool_name'] ? ':' + p['tool_name'] : ''}${p['agent_id'] ? '@sub' : ''}`;
		steps.push({ label, session: hub.getSnapshot().sessions[0] });
	}
	return { hub, steps };
}

function after(steps: { label: string; session: Session | undefined }[], label: string, nth = 0): Session {
	const found = steps.filter((s) => s.label === label)[nth];
	if (!found?.session) throw new Error(`no step ${label} #${nth}`);
	return found.session;
}

describe('claude-code adapter: real hook payloads (Claude Code 2.1.332, Windows)', () => {
	it('headless run with tools, a failing tool and a background sub-agent', () => {
		const { hub, steps } = replay('headless-tools-subagent.jsonl');
		const sessions = hub.getSnapshot().sessions;
		expect(sessions).toHaveLength(1);
		expect(after(steps, 'SessionStart').phase).toBe('starting');
		expect(after(steps, 'UserPromptSubmit').phase).toBe('working');
		expect(after(steps, 'PreToolUse:Bash').activity).toMatchObject({ kind: 'tool', tool: 'Bash', summary: 'echo hat-probe' });
		expect(after(steps, 'PostToolUseFailure:Bash').phase).toBe('working');
		expect(after(steps, 'PreToolUse:Agent').activity).toMatchObject({ tool: 'Agent', summary: 'probe' });
		expect(after(steps, 'SubagentStart@sub').subagents).toBe(1);
		// Background sub-agent: Stop fires while it still runs; the count survives the turn end.
		const stopped = after(steps, 'Stop', 0);
		expect(stopped.phase).toBe('idle');
		expect(stopped.attention?.reason).toBe('turn_complete');
		// SubagentStop fires twice for the same agent: counted once.
		expect(after(steps, 'SubagentStop@sub', 1).subagents).toBe(0);
		const last = sessions[0]!;
		expect(last.phase).toBe('idle');
		expect(last.subagents).toBe(0);
		expect(last.lastPrompt).toBe('[agent-message]');
		expect(last.terminal?.kind).toBe('windows-terminal');
		expect(last.terminal?.pid).toBeGreaterThan(0);
		expect(last.permissionMode).toBe('auto');
		const tones = hub.getActivity(last.id, 100).map((e) => e.tone);
		expect(tones).toContain('error');
		expect(tones).toContain('success');
	});

	it('interactive run: permission dialog, approve, Esc deny, question, plan, status line, /exit', () => {
		const { hub, steps } = replay('interactive-dialogs.jsonl');
		const s0 = after(steps, 'SessionStart');
		expect(s0.title).toBe('hat-probe-run2');
		expect(s0.model?.id).toBe('claude-haiku-5-5');

		// echo one runs without a dialog
		expect(after(steps, 'PostToolUse:Bash', 0).phase).toBe('working');

		// mkdir probe1: PreToolUse -> PermissionRequest -> Notification(permission_prompt) -> PostToolUse
		const asked = after(steps, 'PermissionRequest:Bash', 0);
		expect(asked.phase).toBe('awaiting_permission');
		expect(asked.pending).toMatchObject({ kind: 'permission', tool: 'Bash', summary: 'mkdir probe1', options: ['Yes', "Yes, and don't ask again", 'No'] });
		expect(asked.attention).toMatchObject({ reason: 'permission', blocking: true });
		const notified = after(steps, 'Notification', 0);
		expect(notified.phase).toBe('awaiting_permission');
		expect(notified.pending?.summary).toBe('mkdir probe1'); // the notification does not replace the details
		const approved = after(steps, 'PostToolUse:Bash', 2);
		expect(approved.phase).toBe('working');
		expect(approved.attention).toBeNull();

		// mkdir probe2 denied with Esc: no hook at all, so the dialog is still believed open
		// (the hub repairs this from `claude agents` or its own command effects).
		expect(after(steps, 'PermissionRequest:Bash', 1).phase).toBe('awaiting_permission');

		// AskUserQuestion is a question, not a permission
		const q = after(steps, 'PermissionRequest:AskUserQuestion');
		expect(q.phase).toBe('awaiting_answer');
		expect(q.pending).toMatchObject({ kind: 'question', tool: 'AskUserQuestion', summary: 'Which color do you prefer?', options: ['Red', 'Blue'] });
		expect(after(steps, 'PostToolUse:AskUserQuestion').phase).toBe('working');

		// ExitPlanMode is a plan approval
		const plan = after(steps, 'PermissionRequest:ExitPlanMode');
		expect(plan.phase).toBe('awaiting_answer');
		expect(plan.pending?.kind).toBe('plan');
		expect(plan.pending?.summary).toContain('x.txt');
		expect(plan.permissionMode).toBe('plan');

		// Status line: usage and model
		const withUsage = steps.filter((s) => s.label === 'statusline').at(-1)!.session!;
		expect(withUsage.usage?.contextWindowSize).toBe(1_000_000);
		expect(withUsage.usage?.costUsd).toBeGreaterThan(0);
		expect(withUsage.usage?.rateLimitSevenDayPct).toBe(9);
		expect(after(steps, 'statusline', 0).model).toEqual({ id: 'claude-haiku-5-5', displayName: 'Haiku 5.5' });
		// Plan mode ran on another model in this session; the status line reports the switch.
		expect(withUsage.model?.displayName).toBe('Sonnet 5.5');

		// Internal prompt-suggestion helpers send SubagentStop without a start: ignored.
		expect(steps.every((s) => (s.session?.subagents ?? 0) === 0)).toBe(true);

		const final = hub.getSnapshot().sessions[0]!;
		expect(final.phase).toBe('ended');
		// All envelopes (hooks via exec form, status line via bash) resolve to the same claude.exe pid.
		const pids = new Set(loadFixture('interactive-dialogs.jsonl').map((e) => claudePid(e.process.ancestors)));
		expect(pids.size).toBe(1);
		expect(final.terminal?.pid).toBe([...pids][0]);
	});
});

describe('claude-code adapter: normalize edge cases', () => {
	const n = new ClaudeCodeNormalizer();
	const hook = (payload: unknown, extra: Partial<IngestEnvelope> = {}) => n.normalize({ ...makeEnvelope({ payload }), ...extra });

	it('never throws on malformed input', () => {
		const bad: unknown[] = [null, undefined, 42, 'nope', '{"session_id":', [], {}, { session_id: 5 }, { session_id: 'x'.repeat(500) }, { session_id: 's', hook_event_name: 'PreToolUse' }];
		for (const p of bad) expect(hook(p)).toEqual([]);
		expect(n.normalize(null as never)).toEqual([]);
		expect(n.normalize({ v: 1 } as never)).toEqual([]);
		expect(hook({ session_id: 's', hook_event_name: 'Unknown' })).toEqual([]);
		expect(hook({ session_id: 's', hook_event_name: 'Stop' }, { kind: 'mystery' })).toEqual([]);
		const weird = hook({ session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: { not: 'a string' } } });
		expect(weird[0]?.type).toBe('tool.started');
	});

	it('accepts a payload that arrives as a JSON string', () => {
		expect(hook(JSON.stringify({ session_id: 's', hook_event_name: 'Stop' }))[0]?.type).toBe('turn.completed');
	});

	it('maps notification types', () => {
		const t = (notification_type: string) => hook({ session_id: 's', hook_event_name: 'Notification', notification_type, message: 'm' }).map((e) => e.type);
		expect(t('permission_prompt')).toEqual(['status.observed']);
		expect(t('idle_prompt')).toEqual(['status.observed']);
		expect(t('elicitation_dialog')).toEqual(['question.asked']);
		expect(t('elicitation_complete')).toEqual(['question.answered']);
		expect(t('auth_success')).toEqual(['notice']);
	});

	it('maps failures, interrupts, compaction, elicitation, cwd changes', () => {
		const types = (p: Record<string, unknown>) => hook({ session_id: 's', ...p }).map((e) => e.type);
		expect(types({ hook_event_name: 'StopFailure', error: 'rate_limit' })).toEqual(['turn.failed']);
		expect(types({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', is_interrupt: true })).toEqual(['tool.finished', 'turn.interrupted']);
		expect(types({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', is_interrupt: true, agent_id: 'a' })).toEqual(['tool.finished']);
		expect(types({ hook_event_name: 'PreCompact' })).toEqual(['compact.started']);
		expect(types({ hook_event_name: 'PostCompact' })).toEqual(['compact.finished']);
		expect(types({ hook_event_name: 'Elicitation', mcp_server_name: 'github', message: 'Token?' })).toEqual(['question.asked']);
		expect(types({ hook_event_name: 'ElicitationResult' })).toEqual(['question.answered']);
		const cwd = hook({ session_id: 's', hook_event_name: 'CwdChanged', new_cwd: 'C:\\a\\b' });
		expect(cwd[0]?.context?.cwd).toBe('C:\\a\\b');
		expect(types({ hook_event_name: 'PermissionDenied', tool_name: 'Bash', reason: 'auto mode' })).toEqual(['permission.resolved', 'notice']);
	});

	it('marks sub-agent events and tracks sub-agents by id', () => {
		const n2 = new ClaudeCodeNormalizer();
		const h = (p: Record<string, unknown>) => n2.normalize(makeEnvelope({ payload: { session_id: 's', ...p } }));
		expect(h({ hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'Explore' })[0]).toMatchObject({ type: 'subagent.started', name: 'Explore' });
		expect(h({ hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'Explore' })).toEqual([]);
		expect(h({ hook_event_name: 'SubagentStart', agent_id: 'x', agent_type: '' })).toEqual([]);
		const tool = h({ hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern: 'foo' }, agent_id: 'a1' })[0]!;
		expect(tool).toMatchObject({ type: 'tool.started', fromSubagent: true, subagentId: 'a1', summary: 'foo' });
		expect(h({ hook_event_name: 'SubagentStop', agent_id: 'zz' })).toEqual([]);
		expect(h({ hook_event_name: 'SubagentStop', agent_id: 'a1' })[0]?.type).toBe('subagent.stopped');
		expect(h({ hook_event_name: 'SubagentStop', agent_id: 'a1' })).toEqual([]);
	});

	it('derives the terminal from the nearest claude.exe ancestor and WT_SESSION', () => {
		expect(claudePid([{ pid: 1, name: 'bash.exe' }, { pid: 2, name: 'bash.exe' }, { pid: 3, name: 'claude.exe' }, { pid: 4, name: 'windowsterminal.exe' }])).toBe(3);
		expect(claudePid([{ pid: 5, name: 'cmd.exe' }, { pid: 6, name: 'node.exe' }])).toBe(6);
		expect(claudePid([])).toBeUndefined();
		const e = n.normalize(makeEnvelope({ payload: { session_id: 's', hook_event_name: 'Stop' }, wtSession: 'g', ancestors: [{ pid: 77, name: 'claude.exe' }] }));
		expect(e[0]?.context?.terminal).toEqual({ kind: 'windows-terminal', pid: 77, wtSession: 'g' });
	});

	it('status line: seconds-based reset times become epoch ms; percentages are clamped', () => {
		const e = n.normalize(
			makeEnvelope({
				kind: 'statusline',
				payload: { session_id: 's', context_window: { used_percentage: 140 }, rate_limits: { five_hour: { used_percentage: 20, resets_at: 1796536800 } } },
			}),
		)[0]!;
		expect(e.type).toBe('usage.updated');
		if (e.type === 'usage.updated') {
			expect(e.usage.contextUsedPct).toBe(100);
			expect(e.usage.rateLimitFiveHourResetsAt).toBe(1796536800000);
		}
	});
});

describe('claude-code adapter: summaries', () => {
	it('summarizes tools briefly', () => {
		expect(summarizeTool('Bash', { command: 'npm test\n&& echo done' })).toEqual({ summary: 'npm test', detail: 'npm test\n&& echo done' });
		expect(summarizeTool('Edit', { file_path: 'C:\\src\\app\\main.ts' })).toEqual({ summary: 'main.ts', detail: 'C:\\src\\app\\main.ts' });
		expect(summarizeTool('Grep', { pattern: 'TODO', path: 'src' }).summary).toBe('TODO');
		expect(summarizeTool('Agent', { description: 'Find callers', prompt: 'long' }).summary).toBe('Find callers');
		expect(summarizeTool('mcp__github__search_issues', { query: 'flaky' })).toEqual({ summary: 'flaky', detail: 'github: search_issues flaky' });
		expect(summarizeTool('WebFetch', { url: 'https://example.com/a/b?q=1' }).summary).toBe('example.com/a/b');
		const huge = summarizeTool('Bash', { command: 'x'.repeat(5000) });
		expect([...huge.summary!].length).toBeLessThanOrEqual(80);
		expect([...huge.detail!].length).toBeLessThanOrEqual(400);
		expect(summarizeTool('Bash', { command: '\u001b[31mred\u001b[0m' }).summary).toBe('red');
	});

	it('extracts question options', () => {
		const q = summarizeQuestion({ questions: [{ question: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }, { question: 'Second' }] });
		expect(q).toEqual({ summary: 'Pick', detail: 'Pick\n(+1 more question)', options: ['A', 'B'] });
		expect(summarizeQuestion(null)).toEqual({});
	});
});

describe('claude-code adapter: key map', () => {
	const base: Session = {
		id: 'claude-code:s',
		agent: 'claude-code',
		agentSessionId: 's',
		title: 't',
		projectName: 'p',
		cwd: '',
		phase: 'awaiting_permission',
		phaseSince: 0,
		attention: null,
		activity: null,
		pending: { kind: 'permission', since: 0, options: ['Yes', "Yes, and don't ask again", 'No'] },
		subagents: 0,
		turnStartedAt: 0,
		turnToolCalls: 0,
		terminal: { kind: 'windows-terminal', pid: 1 },
		startedAt: 0,
		updatedAt: 0,
		discoveredOnly: false,
	};
	const keys = (c: Parameters<typeof encodeClaudeCommand>[0], s: Session = base) => encodeClaudeCommand(c, s);

	it('encodes the verified Claude Code keys', () => {
		expect(keys({ type: 'approve' })).toEqual([{ kind: 'keys', keys: ['1'] }]);
		expect(keys({ type: 'approve', scope: 'session' })).toEqual([{ kind: 'keys', keys: ['2'] }]);
		expect(keys({ type: 'approve', scope: 'session' }, { ...base, pending: { kind: 'permission', since: 0, options: ['Yes', 'No'] } })).toBeNull();
		expect(keys({ type: 'approve' }, { ...base, phase: 'awaiting_answer', pending: { kind: 'question', since: 0 } })).toEqual([{ kind: 'keys', keys: ['enter'] }]);
		expect(keys({ type: 'deny' })).toEqual([{ kind: 'keys', keys: ['esc'] }]);
		expect(keys({ type: 'interrupt' })).toEqual([{ kind: 'keys', keys: ['esc'] }]);
		expect(keys({ type: 'cycleMode' })).toEqual([{ kind: 'keys', keys: ['shift+tab'] }]);
		expect(keys({ type: 'toggleTranscript' })).toEqual([{ kind: 'keys', keys: ['ctrl+o'] }]);
		expect(keys({ type: 'navigate', direction: 'up', count: 500 })![0]).toMatchObject({ keys: Array(20).fill('up') });
		expect(keys({ type: 'scroll', direction: 'up', amount: 'page' })).toBeNull();
		expect(keys({ type: 'focus' })).toBeNull();
		expect(keys({ type: 'sendText', text: '', submit: false })).toBeNull();
		// Push to Talk's "tap to send" relies on this: no text, only Enter.
		expect(keys({ type: 'sendText', text: '', submit: true })).toEqual([{ kind: 'keys', keys: ['enter'] }]);
		expect(keys({ type: 'sendKeys', keys: [] })).toBeNull();
	});
});

describe('claude-code adapter: discovery', () => {
	const sample = JSON.stringify([
		{ pid: 101, cwd: 'C:\\work\\a', kind: 'interactive', startedAt: 1795563460448, sessionId: 'aaaa-1', name: 'plan-a', status: 'idle' },
		{ pid: 102, cwd: 'C:\\work\\b', kind: 'interactive', startedAt: 1795969720642, sessionId: 'bbbb-2', name: 'plan-b', status: 'waiting', waitingFor: 'permission prompt' },
		{ pid: 103, cwd: 'C:\\work\\c', kind: 'background', startedAt: 1, sessionId: 'cccc-3', status: 'busy' },
		{ pid: 'x', sessionId: 42 },
		'junk',
	]);

	it('parses `claude agents --json` defensively', () => {
		const list = parseAgentsJson(sample);
		expect(list).toHaveLength(3);
		expect(list[1]).toEqual({ agentSessionId: 'bbbb-2', pid: 102, cwd: 'C:\\work\\b', title: 'plan-b', status: 'waiting', waitingFor: 'permission prompt', startedAt: 1795969720642, interactive: true });
		expect(list[2]?.interactive).toBe(false);
		expect(parseAgentsJson('warning: something\n' + sample)).toHaveLength(3);
		expect(parseAgentsJson('')).toEqual([]);
		expect(parseAgentsJson('{"a":1}')).toEqual([]);
		expect(parseAgentsJson('[')).toEqual([]);
	});

	it('keeps interactive sessions only', async () => {
		const list = await discoverClaudeSessions({ run: async () => sample });
		expect(list.map((d) => d.agentSessionId)).toEqual(['aaaa-1', 'bbbb-2']);
	});
});
