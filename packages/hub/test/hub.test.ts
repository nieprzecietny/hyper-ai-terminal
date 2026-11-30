import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, DiscoveredSession, HubSnapshot } from '@hat/protocol';
import { createHubInternal } from '../src/hub';
import { ev, fakeTerminal, makeHub, testAdapter } from './helpers';

const A = 'test-agent';

describe('hub: snapshots', () => {
	it('publishes immutable snapshots with increasing revisions and coalesces bursts', async () => {
		vi.useFakeTimers();
		try {
			const { hub } = makeHub();
			const seen: HubSnapshot[] = [];
			hub.subscribe((s) => seen.push(s));
			const r0 = hub.getSnapshot().revision;
			for (let i = 0; i < 50; i++) hub.dispatch(ev('s1', 'tool.started', { tool: 'Bash', summary: `step ${i}` }));
			hub.dispatch(ev('s2', 'prompt.submitted', { text: 'x' }));
			expect(seen).toHaveLength(0);
			await vi.advanceTimersByTimeAsync(10);
			expect(seen).toHaveLength(1);
			const snap = seen[0]!;
			expect(snap.revision).toBeGreaterThan(r0);
			expect(snap.sessions).toHaveLength(2);
			expect(Object.isFrozen(snap)).toBe(true);
			expect(Object.isFrozen(snap.sessions)).toBe(true);
			expect(Object.isFrozen(snap.sessions[0])).toBe(true);
			expect(() => {
				(snap.sessions[0] as { phase: string }).phase = 'idle';
			}).toThrow();
			// Reading the snapshot in between does not produce extra notifications.
			hub.dispatch(ev('s1', 'turn.completed', {}));
			const mid = hub.getSnapshot();
			expect(mid.revision).toBe(snap.revision + 1);
			await vi.advanceTimersByTimeAsync(10);
			expect(seen).toHaveLength(2);
			expect(seen[1]).toBe(mid);
			// No change, no notification.
			await vi.advanceTimersByTimeAsync(100);
			expect(seen).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it('orders sessions by startedAt and the attention queue blocking-first, then oldest', () => {
		const { hub } = makeHub();
		hub.dispatch(ev('c', 'session.started', { at: 300 }));
		hub.dispatch(ev('a', 'session.started', { at: 100 }));
		hub.dispatch(ev('b', 'session.started', { at: 200 }));
		hub.dispatch(ev('a', 'prompt.submitted', { at: 400 }));
		hub.dispatch(ev('a', 'turn.completed', { at: 410 })); // non-blocking, oldest
		hub.dispatch(ev('b', 'prompt.submitted', { at: 420 }));
		hub.dispatch(ev('b', 'permission.requested', { tool: 'Bash', at: 450 })); // blocking, newer
		hub.dispatch(ev('c', 'prompt.submitted', { at: 430 }));
		hub.dispatch(ev('c', 'question.asked', { kind: 'question', at: 440 })); // blocking, older
		const snap = hub.getSnapshot();
		expect(snap.sessions.map((s) => s.agentSessionId)).toEqual(['a', 'b', 'c']);
		expect(snap.attentionQueue).toEqual([`${A}:c`, `${A}:b`, `${A}:a`]);
	});

	it('bounds the activity feed per session', () => {
		const { hub } = makeHub({ activityLimit: 10 });
		const got: string[] = [];
		hub.onActivity((e) => got.push(e.text));
		for (let i = 0; i < 25; i++) hub.dispatch(ev('s1', 'tool.started', { tool: 'Read', summary: `f${i}.ts` }));
		const feed = hub.getActivity(`${A}:s1`, 100);
		expect(feed).toHaveLength(10);
		expect(feed[9]!.text).toBe('Read: f24.ts');
		expect(hub.getActivity(`${A}:s1`, 3).map((e) => e.text)).toEqual(['Read: f22.ts', 'Read: f23.ts', 'Read: f24.ts']);
		expect(got).toHaveLength(25);
		expect(new Set(feed.map((e) => e.id)).size).toBe(10);
	});
});

describe('hub: selection', () => {
	it('auto-selects the first session, wraps relative moves, and acknowledges on select', () => {
		const { hub } = makeHub();
		hub.dispatch(ev('a', 'session.started', { at: 1 }));
		hub.dispatch(ev('b', 'session.started', { at: 2 }));
		hub.dispatch(ev('c', 'session.started', { at: 3 }));
		expect(hub.getSnapshot().selectedSessionId).toBe(`${A}:a`);
		expect(hub.selectRelative(-1)?.agentSessionId).toBe('c');
		expect(hub.selectRelative(2)?.agentSessionId).toBe('b');
		hub.dispatch(ev('a', 'prompt.submitted', { at: 4 }));
		hub.dispatch(ev('a', 'turn.completed', { at: 5 }));
		expect(hub.getSnapshot().attentionQueue).toEqual([`${A}:a`]);
		hub.select(`${A}:a`);
		const a = hub.getSnapshot().sessions[0]!;
		expect(a.attention).toMatchObject({ reason: 'turn_complete', acknowledged: true });
		expect(hub.getSnapshot().attentionQueue).toEqual([]);
		hub.select('nope');
		expect(hub.getSnapshot().selectedSessionId).toBe(`${A}:a`);
	});

	it('selectNextAttention cycles through blocking sessions', () => {
		const { hub } = makeHub();
		for (const [k, at] of [['a', 1], ['b', 2], ['c', 3]] as const) {
			hub.dispatch(ev(k, 'session.started', { at }));
			hub.dispatch(ev(k, 'prompt.submitted', { at: at + 10 }));
		}
		hub.dispatch(ev('b', 'permission.requested', { tool: 'Bash', at: 20 }));
		hub.dispatch(ev('c', 'permission.requested', { tool: 'Bash', at: 21 }));
		expect(hub.selectNextAttention()?.agentSessionId).toBe('b');
		expect(hub.selectNextAttention()?.agentSessionId).toBe('c');
		expect(hub.selectNextAttention()?.agentSessionId).toBe('b');
		hub.dispatch(ev('b', 'permission.resolved', { outcome: 'allowed', at: 30 }));
		hub.dispatch(ev('c', 'permission.resolved', { outcome: 'allowed', at: 31 }));
		expect(hub.selectNextAttention()).toBeNull();
	});

	it('selectFollowsAttention moves the selection to a newly blocking session', () => {
		const { hub } = makeHub({ settings: { discoverIntervalMs: 0, selectFollowsAttention: true } });
		hub.dispatch(ev('a', 'session.started', { at: 1 }));
		hub.dispatch(ev('b', 'prompt.submitted', { at: 2 }));
		hub.dispatch(ev('b', 'permission.requested', { tool: 'Bash', at: 3 }));
		expect(hub.getSnapshot().selectedSessionId).toBe(`${A}:b`);
	});

	it('resolves targets', () => {
		const { hub } = makeHub();
		hub.dispatch(ev('a', 'session.started', { at: 1 }));
		hub.dispatch(ev('b', 'prompt.submitted', { at: 2 }));
		expect(hub.resolveTarget({ kind: 'selected' })?.agentSessionId).toBe('a');
		expect(hub.resolveTarget({ kind: 'attention' })?.agentSessionId).toBe('a');
		hub.dispatch(ev('b', 'permission.requested', { tool: 'Bash', at: 3 }));
		expect(hub.resolveTarget({ kind: 'attention' })?.agentSessionId).toBe('b');
		expect(hub.resolveTarget({ kind: 'slot', index: 1 })?.agentSessionId).toBe('b');
		expect(hub.resolveTarget({ kind: 'slot', index: 7 })).toBeNull();
		expect(hub.resolveTarget({ kind: 'session', id: `${A}:a` })?.agentSessionId).toBe('a');
	});
});

describe('hub: timers', () => {
	beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
	afterEach(() => vi.useRealTimers());

	it('calms turn_complete attention after turnCompleteAttentionMs and removes ended sessions after the grace period', async () => {
		const hub = createHubInternal({
			terminal: fakeTerminal(),
			adapters: [testAdapter()],
			noPipe: true,
			now: () => Date.now(),
			settings: { discoverIntervalMs: 0, turnCompleteAttentionMs: 30_000, endedGraceMs: 8_000 },
		});
		await hub.start();
		const t = Date.now();
		hub.dispatch(ev('a', 'prompt.submitted', { at: t }));
		hub.dispatch(ev('a', 'turn.completed', { at: t }));
		hub.dispatch(ev('b', 'session.started', { at: t }));
		hub.dispatch(ev('b', 'session.ended', { at: t, reason: 'prompt_input_exit' }));
		hub.select(`${A}:b`);
		await vi.advanceTimersByTimeAsync(7_000);
		expect(hub.getSnapshot().sessions).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1_100);
		expect(hub.getSnapshot().sessions.map((s) => s.agentSessionId)).toEqual(['a']);
		expect(hub.getSnapshot().selectedSessionId).toBe(`${A}:a`);
		expect(hub.getSnapshot().sessions[0]!.attention?.acknowledged).toBe(false);
		await vi.advanceTimersByTimeAsync(22_000);
		expect(hub.getSnapshot().sessions[0]!.attention).toMatchObject({ reason: 'turn_complete', acknowledged: true });
		expect(hub.getSnapshot().attentionQueue).toEqual([]);
		await hub.stop();
	});
});

describe('hub: ingest and adapters', () => {
	it('routes envelopes by agent and contains adapter exceptions', () => {
		const good = testAdapter({
			id: 'good',
			normalize: (e) => [{ type: 'prompt.submitted', agent: 'good', agentSessionId: String((e.payload as { id: string }).id), at: e.at }],
		});
		const bad: AgentAdapter = {
			...testAdapter({ id: 'bad' }),
			normalize: () => {
				throw new Error('boom');
			},
		};
		const hub = createHubInternal({ terminal: fakeTerminal(), adapters: [good, bad], noPipe: true, settings: { discoverIntervalMs: 0 } });
		const base = { v: 1 as const, kind: 'hook', at: 5, env: {}, process: { emitterPid: 1, ancestors: [] } };
		expect(() => hub.ingest({ ...base, agent: 'bad', payload: {} })).not.toThrow();
		hub.ingest({ ...base, agent: 'unknown', payload: { id: 'z' } });
		hub.ingest({ ...base, agent: 'good', payload: { id: 'x' } });
		expect(hub.getSnapshot().sessions.map((s) => s.id)).toEqual(['good:x']);
	});

	it('ignores malformed events', () => {
		const { hub } = makeHub();
		hub.dispatch({} as never);
		hub.dispatch({ type: 'prompt.submitted', agent: A, agentSessionId: '', at: 1 });
		hub.dispatch(null as never);
		expect(hub.getSnapshot().sessions).toHaveLength(0);
	});
});

describe('hub: discovery and reconciliation', () => {
	function discoveringHub(list: () => DiscoveredSession[] | Promise<DiscoveredSession[]>, alive: (pid: number) => boolean = () => true) {
		const adapter = testAdapter();
		let calls = 0;
		adapter.discover = async () => {
			calls++;
			return list();
		};
		let clock = 10_000;
		const hub = createHubInternal({
			terminal: fakeTerminal(),
			adapters: [adapter],
			noPipe: true,
			now: () => clock,
			isPidAlive: alive,
			settings: { discoverIntervalMs: 60_000 },
		});
		return {
			hub,
			calls: () => calls,
			advance: (ms: number) => {
				clock += ms;
			},
		};
	}

	it('surfaces sessions without an event stream as discoveredOnly', async () => {
		const d = discoveringHub(() => [
			{ agentSessionId: 'x', pid: 11, cwd: 'D:\\work\\billing', title: 'plan', status: 'waiting', waitingFor: 'permission prompt', startedAt: 5, interactive: true },
			{ agentSessionId: 'bg', pid: 12, status: 'busy', interactive: false },
		]);
		await d.hub.start();
		await d.hub.discoverNow();
		const snap = d.hub.getSnapshot();
		expect(snap.sessions).toHaveLength(1);
		expect(snap.sessions[0]).toMatchObject({ discoveredOnly: true, phase: 'awaiting_permission', title: 'plan', startedAt: 5, terminal: { pid: 11 } });
		expect(snap.attentionQueue).toEqual([`${A}:x`]);
		await d.hub.stop();
	});

	it('repairs working -> idle after an interrupt, and finds a missed dialog', async () => {
		let status: DiscoveredSession['status'] = 'idle';
		const d = discoveringHub(() => [{ agentSessionId: 's', pid: 7, status, ...(status === 'waiting' ? { waitingFor: 'permission prompt' } : {}) }]);
		await d.hub.start();
		d.hub.dispatch(ev('s', 'prompt.submitted', { at: 9_000 }));
		d.hub.dispatch(ev('s', 'tool.started', { tool: 'Bash', at: 9_100 }));
		expect(d.hub.getSnapshot().sessions[0]!.phase).toBe('working');
		await d.hub.discoverNow();
		expect(d.hub.getSnapshot().sessions[0]!.phase).toBe('idle');
		expect(d.hub.getSnapshot().sessions[0]!.attention).toBeNull();

		d.hub.dispatch(ev('s', 'prompt.submitted', { at: 9_500 }));
		status = 'waiting';
		d.advance(1_000);
		await d.hub.discoverNow();
		expect(d.hub.getSnapshot().sessions[0]!.phase).toBe('awaiting_permission');
		await d.hub.stop();
	});

	it('detects sessions that died without SessionEnd (missing twice and the pid is gone)', async () => {
		const alive = new Set([7]);
		const d = discoveringHub(() => [], (pid) => alive.has(pid));
		await d.hub.start();
		d.hub.dispatch(ev('dead', 'prompt.submitted', { at: 1_000, context: { terminal: { pid: 99 } } }));
		d.hub.dispatch(ev('alive', 'prompt.submitted', { at: 1_000, context: { terminal: { pid: 7 } } }));
		d.hub.dispatch(ev('nopid', 'prompt.submitted', { at: 1_000 }));
		await d.hub.discoverNow();
		expect(d.hub.getSnapshot().sessions.every((s) => s.phase === 'working')).toBe(true);
		await d.hub.discoverNow();
		const phases = Object.fromEntries(d.hub.getSnapshot().sessions.map((s) => [s.agentSessionId, s.phase]));
		expect(phases).toEqual({ dead: 'ended', alive: 'working', nopid: 'working' });
		await d.hub.stop();
	});

	it('ends discovered-only sessions that disappear from the list', async () => {
		let list: DiscoveredSession[] = [{ agentSessionId: 'x', pid: 7, status: 'idle' }];
		const d = discoveringHub(() => list);
		await d.hub.start();
		await d.hub.discoverNow();
		list = [];
		await d.hub.discoverNow();
		await d.hub.discoverNow();
		expect(d.hub.getSnapshot().sessions[0]!.phase).toBe('ended');
		await d.hub.stop();
	});

	it('is single-flight: concurrent requests share one call', async () => {
		let release!: (v: DiscoveredSession[]) => void;
		const d = discoveringHub(() => new Promise<DiscoveredSession[]>((r) => (release = r)));
		await d.hub.start();
		const p1 = d.hub.discoverNow();
		const p2 = d.hub.discoverNow();
		await Promise.resolve();
		await new Promise((r) => setImmediate(r));
		expect(d.calls()).toBe(1);
		release([]);
		await Promise.all([p1, p2]);
		expect(d.calls()).toBe(1);
		await d.hub.stop();
	});

	it('survives a failing discover()', async () => {
		const d = discoveringHub(() => {
			throw new Error('claude not found');
		});
		await d.hub.start();
		d.hub.dispatch(ev('s', 'prompt.submitted', { at: 1 }));
		await d.hub.discoverNow();
		await d.hub.discoverNow();
		expect(d.hub.getSnapshot().sessions[0]!.phase).toBe('working');
		await d.hub.stop();
	});
});

describe('hub: discovery cadence with fake timers', () => {
	beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
	afterEach(() => vi.useRealTimers());

	/** A hub whose discover() takes 1.3 s (like `claude agents --json`) and records call start times. */
	async function cadenceHub(list: () => DiscoveredSession[] = () => []) {
		const adapter = testAdapter();
		const starts: number[] = [];
		let active = 0;
		let maxActive = 0;
		adapter.discover = () =>
			new Promise<DiscoveredSession[]>((resolve) => {
				starts.push(Date.now());
				active++;
				maxActive = Math.max(maxActive, active);
				setTimeout(() => {
					active--;
					resolve(list());
				}, 1_300);
			});
		const hub = createHubInternal({
			terminal: fakeTerminal(),
			adapters: [adapter],
			noPipe: true,
			now: () => Date.now(),
			isPidAlive: () => true,
			settings: { discoverIntervalMs: 5_000 },
		});
		await hub.start();
		await vi.advanceTimersByTimeAsync(300 + 1_300); // first run, right after start
		expect(starts).toHaveLength(1);
		const gaps = () => starts.slice(1).map((t, i) => t - starts[i]!);
		return { hub, starts, gaps, maxActive: () => maxActive };
	}

	it('polls every 30 s (6x) when there is nothing to watch, and never overlaps calls', async () => {
		const c = await cadenceHub();
		await vi.advanceTimersByTimeAsync(100_000);
		expect(c.gaps().every((g) => g === 31_300)).toBe(true); // 1.3 s call + 30 s sleep
		expect(c.starts).toHaveLength(4);
		expect(c.maxActive()).toBe(1);
		await c.hub.stop();
		const after = c.starts.length;
		await vi.advanceTimersByTimeAsync(100_000);
		expect(c.starts).toHaveLength(after);
	});

	it('polls at 2x while streamed sessions are working, and 6x again once they are idle', async () => {
		const c = await cadenceHub();
		c.hub.dispatch(ev('s', 'prompt.submitted', { at: Date.now() })); // new session: early run after the min gap
		await vi.advanceTimersByTimeAsync(1_000 + 1_300);
		expect(c.starts).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(3 * 11_300);
		expect(c.gaps().slice(1)).toEqual([11_300, 11_300, 11_300]);
		c.hub.dispatch(ev('s', 'turn.completed', { at: Date.now() }));
		// The already scheduled 10 s timer fires without asking (not due any more), then the 30 s cadence.
		await vi.advanceTimersByTimeAsync(11_300 + 2 * 31_300);
		expect(c.gaps().slice(-2)).toEqual([31_300, 31_300]);
		await c.hub.stop();
	});

	it('a dialog opening during the long idle sleep brings the next run forward immediately', async () => {
		const c = await cadenceHub();
		const lastEnd = c.starts[0]! + 1_300;
		await vi.advanceTimersByTimeAsync(3_000);
		c.hub.dispatch(ev('s', 'session.started', { at: Date.now() }));
		c.hub.dispatch(ev('s', 'prompt.submitted', { at: Date.now() }));
		c.hub.dispatch(ev('s', 'permission.requested', { tool: 'Bash', at: Date.now() }));
		expect(c.hub.nextDiscoverIn).toBeLessThanOrEqual(lastEnd + 5_000 - Date.now());
		await vi.advanceTimersByTimeAsync(5_000);
		expect(c.starts).toHaveLength(2);
		expect(c.starts[1]! - lastEnd).toBeLessThanOrEqual(5_000);
		// While the dialog stays open: the fast 5 s interval.
		await vi.advanceTimersByTimeAsync(3 * 6_300);
		expect(c.gaps().slice(-3)).toEqual([6_300, 6_300, 6_300]);
		await c.hub.stop();
	});

	it('sessions without an event stream keep the fast interval', async () => {
		const c = await cadenceHub(() => [{ agentSessionId: 'x', pid: 7, status: 'idle' }]);
		await vi.advanceTimersByTimeAsync(4 * 6_300);
		expect(c.hub.getSnapshot().sessions[0]!.discoveredOnly).toBe(true);
		expect(c.gaps()).toEqual([6_300, 6_300, 6_300, 6_300]);
		await c.hub.stop();
	});

	it('asks each adapter at its own pace: one whose new sessions are found by polling alone stays fast', async () => {
		const calls: Record<string, number[]> = { slow: [], steady: [] };
		let steadyList: DiscoveredSession[] = [];
		const make = (id: string, extra: Partial<AgentAdapter> = {}) =>
			testAdapter({
				id,
				discover: async () => {
					calls[id]!.push(Date.now());
					return id === 'steady' ? steadyList : [];
				},
				...extra,
			});
		const hub = createHubInternal({
			terminal: fakeTerminal(),
			adapters: [make('slow'), make('steady', { discoverSteadily: true })],
			noPipe: true,
			now: () => Date.now(),
			isPidAlive: () => true,
			settings: { discoverIntervalMs: 5_000 },
		});
		await hub.start();
		await vi.advanceTimersByTimeAsync(300); // the first pass asks everyone
		expect([calls['slow']!.length, calls['steady']!.length]).toEqual([1, 1]);
		// Nothing to watch: the steady one every 5 s, the other every 30 s.
		await vi.advanceTimersByTimeAsync(60_000);
		expect([calls['slow']!.length, calls['steady']!.length]).toEqual([3, 13]);
		expect(calls['steady']!.slice(1).every((t, i) => t - calls['steady']![i]! === 5_000)).toBe(true);
		expect(calls['slow']!.slice(1).every((t, i) => t - calls['slow']![i]! === 30_000)).toBe(true);
		// A session of the steady agent that has no event stream does not make the hub ask the other one faster.
		steadyList = [{ agentSessionId: 'w', pid: 7 }];
		await vi.advanceTimersByTimeAsync(30_000);
		expect(hub.getSnapshot().sessions).toMatchObject([{ agent: 'steady', discoveredOnly: true, phase: 'idle' }]);
		expect([calls['slow']!.length, calls['steady']!.length]).toEqual([4, 19]);
		// A pass asked for by name asks everyone, due or not.
		await vi.advanceTimersByTimeAsync(1_000);
		await hub.discoverNow();
		expect([calls['slow']!.length, calls['steady']!.length]).toEqual([5, 20]);
		await hub.stop();
	});
});
