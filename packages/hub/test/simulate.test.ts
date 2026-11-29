import { describe, expect, it } from 'vitest';
import type { AttentionReason, SessionPhase } from '@hat/protocol';
import { resolvePipePath } from '@hat/protocol';
import { createClaudeCodeAdapter } from '../src/adapters/claude-code';
import { runScenario, SCENARIOS } from '../src/dev/simulate';
import { createHubInternal } from '../src/hub';
import { fakeTerminal } from './helpers';

async function withHub(fn: (pipePath: string, seen: { phases: Set<SessionPhase>; reasons: Set<AttentionReason>; ids: Set<string> }) => Promise<void>) {
	const pipePath = resolvePipePath({ HAT_PIPE: `hat-hub-test-sim-${process.pid}-${Date.now()}` });
	const hub = createHubInternal({
		terminal: fakeTerminal(),
		adapters: [createClaudeCodeAdapter({ discover: false, integration: { claudeHome: '.tmp/hub/no-home' } })],
		pipePath,
		settings: { discoverIntervalMs: 0 },
	});
	const seen = { phases: new Set<SessionPhase>(), reasons: new Set<AttentionReason>(), ids: new Set<string>() };
	hub.subscribe((snap) => {
		for (const s of snap.sessions) {
			seen.ids.add(s.id);
			seen.phases.add(s.phase);
			if (s.attention) seen.reasons.add(s.attention.reason);
		}
	});
	await hub.start();
	try {
		await fn(pipePath, seen);
		await new Promise((r) => setTimeout(r, 100));
		// Every simulated session is ended when the simulator stops.
		expect(hub.getSnapshot().sessions.every((s) => s.phase === 'ended')).toBe(true);
		// Simulated sessions have no terminal process: deck commands cannot type anywhere.
		expect(hub.getSnapshot().sessions.every((s) => s.terminal?.pid === undefined)).toBe(true);
	} finally {
		await hub.stop();
	}
}

describe('simulator', () => {
	it('demo cycles through every phase and attention reason', async () => {
		await withHub(async (pipePath, seen) => {
			const sim = await runScenario('demo', { pipePath, speed: 12, durationMs: 9_000, sessions: 5 });
			expect(sim.failed).toBe(0);
			expect(seen.ids.size).toBeGreaterThanOrEqual(5);
			for (const p of ['starting', 'working', 'awaiting_permission', 'awaiting_answer', 'idle', 'error', 'ended'] as const) expect(seen.phases, p).toContain(p);
			for (const r of ['permission', 'question', 'turn_complete', 'error'] as const) expect(seen.reasons, r).toContain(r);
		});
	}, 20_000);

	for (const name of Object.keys(SCENARIOS).filter((n) => n !== 'demo')) {
		it(`scenario "${name}" runs and cleans up`, async () => {
			await withHub(async (pipePath, seen) => {
				const sim = await runScenario(name, { pipePath, speed: 20, durationMs: 1_500, sessions: 3 });
				expect(sim.failed).toBe(0);
				expect(seen.ids.size).toBeGreaterThanOrEqual(1);
			});
		}, 10_000);
	}
});
