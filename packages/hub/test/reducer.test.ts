import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '@hat/protocol';
import { needsAttention } from '@hat/protocol';
import { reduceSession, type SessionRecord } from '../src/reducer';
import { deepFreeze, ev } from './helpers';

function run(events: AgentEvent[], start?: SessionRecord): SessionRecord {
	let rec = start;
	for (const e of events) {
		const r = reduceSession(rec ? deepFreeze(rec) : undefined, e, e.at);
		rec = r.record;
	}
	return rec!;
}

const S = 's1';

describe('reducer: a normal turn', () => {
	it('goes starting -> working -> awaiting_permission -> working -> idle with turn_complete attention', () => {
		let r = run([ev(S, 'session.started', { source: 'startup', at: 100, context: { cwd: 'C:\\src\\shop', title: 'fix-cart' } })]);
		expect(r.session.phase).toBe('starting');
		expect(r.session.projectName).toBe('shop');
		expect(r.session.title).toBe('fix-cart');

		r = run([ev(S, 'prompt.submitted', { text: 'fix the cart', at: 200 })], r);
		expect(r.session.phase).toBe('working');
		expect(r.session.turnStartedAt).toBe(200);
		expect(r.session.lastPrompt).toBe('fix the cart');
		expect(r.session.activity?.kind).toBe('thinking');

		r = run([ev(S, 'tool.started', { tool: 'Bash', summary: 'npm test', at: 300 })], r);
		expect(r.session.activity).toMatchObject({ kind: 'tool', tool: 'Bash', summary: 'npm test' });
		expect(r.session.turnToolCalls).toBe(1);

		r = run([ev(S, 'permission.requested', { tool: 'Bash', summary: 'rm -rf build', options: ['Yes', 'No'], at: 400 })], r);
		expect(r.session.phase).toBe('awaiting_permission');
		expect(r.session.pending).toMatchObject({ kind: 'permission', tool: 'Bash', summary: 'rm -rf build', since: 400 });
		expect(r.session.attention).toEqual({ reason: 'permission', since: 400, blocking: true, acknowledged: false });

		// Claude Code fires no "resolved" hook: the tool finishing is the signal.
		r = run([ev(S, 'tool.finished', { tool: 'Bash', ok: true, at: 500 })], r);
		expect(r.session.phase).toBe('working');
		expect(r.session.pending).toBeNull();
		expect(r.session.attention).toBeNull();

		r = run([ev(S, 'turn.completed', { lastMessage: 'All green', at: 600 })], r);
		expect(r.session.phase).toBe('idle');
		expect(r.session.lastMessage).toBe('All green');
		expect(r.session.attention).toEqual({ reason: 'turn_complete', since: 600, blocking: false, acknowledged: false });
		expect(needsAttention(r.session)).toBe(true);

		r = run([ev(S, 'prompt.submitted', { text: 'next', at: 700 })], r);
		expect(r.session.attention).toBeNull();
		expect(r.session.turnToolCalls).toBe(0);
	});

	it('creates a session for events of an unknown session (hub started mid-session)', () => {
		const r = run([ev(S, 'tool.started', { tool: 'Read', summary: 'a.ts', at: 50 })]);
		expect(r.session.phase).toBe('working');
		expect(r.session.discoveredOnly).toBe(false);
	});

	it('ignores session.ended for unknown sessions', () => {
		const r = reduceSession(undefined, ev(S, 'session.ended', { reason: 'x' }), 0);
		expect(r.record).toBeUndefined();
	});

	it('never mutates its input and returns the same record when nothing changed', () => {
		const r1 = run([ev(S, 'session.started', { at: 1 }), ev(S, 'prompt.submitted', { text: 'a', at: 2 }), ev(S, 'turn.interrupted', { at: 3 })]);
		const frozen = deepFreeze(r1);
		const r2 = reduceSession(frozen, ev(S, 'turn.interrupted', { at: 4 }), 4).record;
		expect(r2?.session).toBe(frozen.session);
	});

	it('turn.failed sets error with non-blocking attention; the next prompt clears it', () => {
		let r = run([ev(S, 'prompt.submitted', { at: 1 }), ev(S, 'turn.failed', { error: 'API Error: 429 rate_limit_error', at: 2 })]);
		expect(r.session.phase).toBe('error');
		expect(r.session.lastError).toContain('429');
		expect(r.session.attention).toMatchObject({ reason: 'error', blocking: false });
		r = run([ev(S, 'prompt.submitted', { at: 3 })], r);
		expect(r.session.phase).toBe('working');
		expect(r.session.lastError).toBeUndefined();
		expect(r.session.attention).toBeNull();
	});

	it('ended sessions ignore everything but a new session.started', () => {
		let r = run([ev(S, 'prompt.submitted', { at: 1 }), ev(S, 'session.ended', { reason: 'prompt_input_exit', at: 2 })]);
		expect(r.session.phase).toBe('ended');
		r = run([ev(S, 'tool.started', { tool: 'Bash', at: 3 }), ev(S, 'turn.completed', { at: 4 })], r);
		expect(r.session.phase).toBe('ended');
		expect(r.session.attention).toBeNull();
		r = run([ev(S, 'session.started', { source: 'resume', at: 5 })], r);
		expect(r.session.phase).toBe('starting');
	});

	it('truncates untrusted text', () => {
		const long = 'x'.repeat(1000) + '\nsecond line';
		const r = run([ev(S, 'prompt.submitted', { text: long, at: 1 }), ev(S, 'turn.completed', { lastMessage: long, at: 2 })]);
		expect([...r.session.lastPrompt!].length).toBeLessThanOrEqual(200);
		expect([...r.session.lastMessage!].length).toBeLessThanOrEqual(200);
		expect(r.session.lastPrompt).not.toContain('\n');
	});
});

describe('reducer: sub-agents', () => {
	it('interleaved sub-agent events neither resolve the main dialog nor end the turn', () => {
		let r = run([
			ev(S, 'prompt.submitted', { at: 1 }),
			ev(S, 'subagent.started', { name: 'general-purpose', at: 2 }),
			ev(S, 'subagent.started', { name: 'Explore', at: 3 }),
			ev(S, 'permission.requested', { tool: 'Bash', summary: 'git push', at: 4 }),
		]);
		expect(r.session.subagents).toBe(2);
		r = run(
			[
				ev(S, 'tool.started', { tool: 'Grep', fromSubagent: true, subagentId: 'a1', at: 5 }),
				ev(S, 'tool.finished', { tool: 'Grep', ok: true, fromSubagent: true, subagentId: 'a1', at: 6 }),
				ev(S, 'tool.started', { tool: 'Read', fromSubagent: true, subagentId: 'a2', at: 7 }),
				ev(S, 'turn.completed', { fromSubagent: true, at: 8 }),
				ev(S, 'prompt.submitted', { fromSubagent: true, at: 9 }),
				ev(S, 'turn.interrupted', { fromSubagent: true, at: 10 }),
				ev(S, 'tool.finished', { tool: 'Read', ok: true, fromSubagent: true, at: 11 }),
			],
			r,
		);
		expect(r.session.phase).toBe('awaiting_permission');
		expect(r.session.pending?.summary).toBe('git push');
		expect(r.session.attention?.reason).toBe('permission');
		expect(r.session.activity?.kind).toBe('subagent');

		r = run([ev(S, 'tool.finished', { tool: 'Bash', ok: true, at: 12 })], r);
		expect(r.session.phase).toBe('working');
		expect(r.session.attention).toBeNull();

		r = run([ev(S, 'subagent.stopped', { at: 13 }), ev(S, 'subagent.stopped', { at: 14 }), ev(S, 'subagent.stopped', { at: 15 })], r);
		expect(r.session.subagents).toBe(0);
	});

	it("a sub-agent's own dialog is resolved by that sub-agent, not by another one or by main tool activity", () => {
		let r = run([
			ev(S, 'prompt.submitted', { at: 1 }),
			ev(S, 'permission.requested', { tool: 'Bash', fromSubagent: true, subagentId: 'a1', at: 2 }),
		]);
		expect(r.session.phase).toBe('awaiting_permission');
		r = run([ev(S, 'tool.finished', { tool: 'Read', ok: true, fromSubagent: true, subagentId: 'a2', at: 3 })], r);
		expect(r.session.phase).toBe('awaiting_permission');
		r = run([ev(S, 'tool.started', { tool: 'Read', at: 4 })], r);
		expect(r.session.phase).toBe('awaiting_permission');
		r = run([ev(S, 'tool.finished', { tool: 'Bash', ok: true, fromSubagent: true, subagentId: 'a1', at: 5 })], r);
		expect(r.session.phase).toBe('working');
	});

	it('explicit resolution from the main conversation resolves any dialog', () => {
		let r = run([ev(S, 'prompt.submitted', { at: 1 }), ev(S, 'permission.requested', { tool: 'Bash', fromSubagent: true, subagentId: 'a1', at: 2 })]);
		r = run([ev(S, 'permission.resolved', { outcome: 'allowed', at: 3 })], r);
		expect(r.session.phase).toBe('working');
	});
});

describe('reducer: out-of-order delivery (each hook is its own emitter process)', () => {
	it('a late PreToolUse emitted before the dialog does not resolve it', () => {
		let r = run([ev(S, 'prompt.submitted', { at: 100 }), ev(S, 'permission.requested', { tool: 'Bash', at: 230 })]);
		r = run([ev(S, 'tool.started', { tool: 'Bash', summary: 'mkdir x', at: 200 })], r);
		expect(r.session.phase).toBe('awaiting_permission');
	});

	it('a late tool event emitted before Stop does not restart the finished turn', () => {
		let r = run([ev(S, 'prompt.submitted', { at: 100 }), ev(S, 'turn.completed', { at: 300 })]);
		r = run([ev(S, 'tool.started', { tool: 'Read', at: 290 }), ev(S, 'tool.finished', { tool: 'Read', ok: true, at: 295 })], r);
		expect(r.session.phase).toBe('idle');
		expect(r.session.attention?.reason).toBe('turn_complete');
	});

	it('status line refreshes do not block the interrupt repair', () => {
		let r = run([ev(S, 'prompt.submitted', { at: 100 })]);
		r = run([ev(S, 'usage.updated', { usage: { at: 500, costUsd: 1 }, at: 500 })], r);
		r = run([ev(S, 'status.observed', { status: 'idle', at: 400 })], r);
		expect(r.session.phase).toBe('idle');
	});
});

describe('reducer: questions', () => {
	it('merges the PreToolUse and PermissionRequest reports of one question', () => {
		const q = { kind: 'question' as const, tool: 'AskUserQuestion', summary: 'Which color?', options: ['Red', 'Blue'] };
		let r = run([ev(S, 'prompt.submitted', { at: 1 }), ev(S, 'question.asked', { ...q, at: 2 })]);
		const first = reduceSession(r, ev(S, 'question.asked', { ...q, at: 3 }), 3);
		expect(first.activity).toHaveLength(0);
		r = first.record!;
		expect(r.session.phase).toBe('awaiting_answer');
		expect(r.session.pending).toMatchObject({ kind: 'question', options: ['Red', 'Blue'], since: 2 });
		expect(r.session.attention).toMatchObject({ reason: 'question', blocking: true });
		r = run([ev(S, 'question.answered', { at: 4 })], r);
		expect(r.session.phase).toBe('working');
		expect(r.session.attention).toBeNull();
	});
});

describe('reducer: reconciliation with polled status', () => {
	it('repairs "working" after an interrupt (no hook fires) without raising attention', () => {
		let r = run([ev(S, 'prompt.submitted', { at: 100 }), ev(S, 'tool.started', { tool: 'Bash', at: 110 })]);
		r = run([ev(S, 'status.observed', { status: 'idle', at: 200 })], r);
		expect(r.session.phase).toBe('idle');
		expect(r.session.activity).toBeNull();
		expect(r.session.attention).toBeNull();
	});

	it('ignores observations older than the last streamed event', () => {
		let r = run([ev(S, 'prompt.submitted', { at: 100 })]);
		r = run([ev(S, 'status.observed', { status: 'idle', at: 90 })], r);
		expect(r.session.phase).toBe('working');
	});

	it('raises a missed dialog as blocking attention', () => {
		let r = run([ev(S, 'prompt.submitted', { at: 100 })]);
		r = run([ev(S, 'status.observed', { status: 'waiting', waitingFor: 'permission prompt', at: 200 })], r);
		expect(r.session.phase).toBe('awaiting_permission');
		expect(r.session.pending).toMatchObject({ kind: 'permission', summary: 'permission prompt' });
		expect(r.session.attention).toMatchObject({ reason: 'permission', blocking: true });
		r = run([ev(S, 'status.observed', { status: 'waiting', waitingFor: 'input needed', at: 300 })], r);
		expect(r.session.phase).toBe('awaiting_permission'); // already waiting: unchanged
	});

	it('maps "input needed" and "dialog open" to awaiting_answer', () => {
		const r = run([ev(S, 'prompt.submitted', { at: 1 }), ev(S, 'status.observed', { status: 'waiting', waitingFor: 'dialog open', at: 2 })]);
		expect(r.session.phase).toBe('awaiting_answer');
		expect(r.session.attention?.reason).toBe('question');
	});

	it('closes a dialog that was answered in the terminal (busy while awaiting)', () => {
		let r = run([ev(S, 'prompt.submitted', { at: 1 }), ev(S, 'permission.requested', { tool: 'Bash', at: 2 })]);
		r = run([ev(S, 'status.observed', { status: 'busy', at: 10 })], r);
		expect(r.session.phase).toBe('working');
		expect(r.session.attention).toBeNull();
	});

	it('does not close a dialog that opened after the poll started', () => {
		let r = run([ev(S, 'prompt.submitted', { at: 1 }), ev(S, 'permission.requested', { tool: 'Bash', at: 20 })]);
		r = run([ev(S, 'status.observed', { status: 'busy', at: 10 })], r);
		expect(r.session.phase).toBe('awaiting_permission');
	});

	it('creates discovered-only sessions with coarse state, and polled turn ends raise turn_complete', () => {
		let r = run([ev(S, 'status.observed', { status: 'busy', at: 10, context: { cwd: 'D:\\work\\billing', title: 'plan', terminal: { pid: 4242 } } })]);
		expect(r.session.discoveredOnly).toBe(true);
		expect(r.session.phase).toBe('working');
		expect(r.session.terminal).toEqual({ kind: 'unknown', pid: 4242 });
		expect(r.session.title).toBe('plan');
		r = run([ev(S, 'status.observed', { status: 'idle', at: 20 })], r);
		expect(r.session.phase).toBe('idle');
		expect(r.session.attention).toMatchObject({ reason: 'turn_complete', blocking: false });
		r = run([ev(S, 'prompt.submitted', { at: 30 })], r);
		expect(r.session.discoveredOnly).toBe(false);
	});

	it('a discovered session that is waiting starts with blocking attention', () => {
		const r = run([ev(S, 'status.observed', { status: 'waiting', waitingFor: 'permission prompt', at: 10 })]);
		expect(r.session.phase).toBe('awaiting_permission');
		expect(r.session.attention?.blocking).toBe(true);
	});
});

describe('reducer: compaction and context', () => {
	it('manual compaction while idle shows working, then idle again', () => {
		let r = run([ev(S, 'session.started', { at: 1 }), ev(S, 'compact.started', { at: 2 })]);
		expect(r.session.phase).toBe('working');
		expect(r.session.activity?.kind).toBe('compacting');
		r = run([ev(S, 'compact.finished', { at: 3 })], r);
		expect(r.session.phase).toBe('idle');
	});

	it('merges usage and ignores identical status line updates', () => {
		let r = run([ev(S, 'usage.updated', { usage: { at: 1, contextUsedPct: 10, costUsd: 0.5 } })]);
		const again = reduceSession(r, ev(S, 'usage.updated', { usage: { at: 2, contextUsedPct: 10 } }), 2).record!;
		expect(again.session).toBe(r.session);
		r = run([ev(S, 'usage.updated', { usage: { at: 3, contextUsedPct: 12 } })], r);
		expect(r.session.usage).toMatchObject({ contextUsedPct: 12, costUsd: 0.5 });
	});

	it('applies terminal, mode and model context', () => {
		const r = run([
			ev(S, 'session.started', { at: 1, context: { terminal: { kind: 'windows-terminal', pid: 10, wtSession: 'g' }, permissionMode: 'plan', model: { id: 'm1' } } }),
			ev(S, 'usage.updated', { usage: { at: 2 }, context: { model: { displayName: 'Model One' } } }),
		]);
		expect(r.session.terminal).toEqual({ kind: 'windows-terminal', pid: 10, wtSession: 'g' });
		expect(r.session.permissionMode).toBe('plan');
		expect(r.session.model).toEqual({ id: 'm1', displayName: 'Model One' });
	});
});
