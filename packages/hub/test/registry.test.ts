import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { DiscoveredSession } from '@hat/protocol';
import { createClaudeDiscoverer, type DiscoverReport } from '../src/adapters/claude-code/discover';
import { parseRegistryEntry, readSessionRegistry } from '../src/adapters/claude-code/registry';
import { createHubInternal } from '../src/hub';
import { ev, fakeTerminal, REPO_ROOT, testAdapter } from './helpers';

const ROOT = join(REPO_ROOT, '.tmp', 'hub', 'test-registry', `run-${process.pid}-${Date.now()}`);
let dir: string;
let n = 0;

/** Shape observed on Claude Code 2.1.332 (values made up). */
function entry(pid: number, over: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		pid,
		sessionId: `sess-${pid}`,
		cwd: 'C:\\work\\proj',
		startedAt: 1_795_976_771_804,
		procStart: 134_404_503_696_753_803,
		version: '2.1.332',
		peerProtocol: 1,
		peerFeatures: [],
		kind: 'interactive',
		entrypoint: 'cli',
		pidDomain: 'win32:host',
		asksForConvertedSkills: false,
		messagingSocketPath: `\\\\.\\pipe\\LOCAL\\cc-msg-${pid}abcdef`,
		name: `name-${pid}`,
		nameSource: 'auto',
		nameSince: 1,
		status: 'idle',
		updatedAt: 1_795_986_639_077,
		statusUpdatedAt: 1_795_986_639_077,
		...over,
	};
}

function put(name: string, content: string | Record<string, unknown>): void {
	writeFileSync(join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
}

// A fresh directory per test (unique per process and test), never ~/.claude/sessions.
beforeEach(() => {
	dir = join(ROOT, `sessions-${++n}`);
	mkdirSync(dir, { recursive: true });
});
afterAll(() => {
	try {
		rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	} catch {
		/* scratch space under .tmp; a locked leftover is harmless */
	}
});

const alive = (...pids: number[]) => (pid: number) => pids.includes(pid);
const pipesFor = (...pids: number[]) => () => new Set(pids.map((p) => `local\\cc-msg-${p}abcdef`));

describe('Claude Code session registry', () => {
	it('maps live interactive sessions, with status, waitingFor and observedAt', () => {
		put('101.json', entry(101, { status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: 5_000 }));
		put('102.json', entry(102, { status: 'busy' }));
		put('101.abc123.key', 'secret');
		const r = readSessionRegistry({ dir, isPidAlive: alive(101, 102), listPipes: pipesFor(101, 102) });
		expect(r.usable).toBe(true);
		expect(r.sessions).toHaveLength(2);
		expect(r.sessions.find((s) => s.pid === 101)).toEqual({
			agentSessionId: 'sess-101',
			pid: 101,
			cwd: 'C:\\work\\proj',
			title: 'name-101',
			startedAt: 1_795_976_771_804,
			status: 'waiting',
			waitingFor: 'permission prompt',
			observedAt: 5_000,
			interactive: true,
		});
		expect(r.ignored).toBe(0); // the .key file is not even looked at
	});

	it('ignores junk without throwing', () => {
		put('201.json', '{ not json');
		put('202.json', '[1,2]');
		put('203.json', entry(203, { sessionId: undefined }));
		put('204.json', entry(999)); // pid does not match the file name
		put('205.json', entry(205, { pid: -5 }));
		put('206.json', JSON.stringify(entry(206, { pad: 'x'.repeat(70 * 1024) })));
		put('notes.json', entry(207));
		put('208.json', 'null');
		mkdirSync(join(dir, '209.json'));
		put('210.json', entry(210));
		const r = readSessionRegistry({ dir, isPidAlive: () => true, listPipes: pipesFor(210) });
		expect(r.sessions.map((s) => s.pid)).toEqual([210]);
		expect(r.ignored).toBe(8);
		expect(r.usable).toBe(true);
	});

	it('drops stale files: dead pid, and a pid reused by a process without the session pipe', () => {
		put('301.json', entry(301));
		put('302.json', entry(302));
		put('303.json', entry(303, { messagingSocketPath: undefined }));
		const r = readSessionRegistry({ dir, isPidAlive: alive(302, 303), listPipes: pipesFor() });
		expect(r.sessions.map((s) => s.pid)).toEqual([303]); // no pipe path: pid check only
		expect(r.stale).toBe(2);
		// When pipes cannot be listed the pid check alone decides.
		const r2 = readSessionRegistry({ dir, isPidAlive: alive(302), listPipes: () => null });
		expect(r2.sessions.map((s) => s.pid)).toEqual([302]);
	});

	it('keeps sessions with an unknown status (without guessing a status) and skips non-interactive ones', () => {
		put('401.json', entry(401, { status: 'compacting-or-whatever' }));
		put('402.json', entry(402, { kind: 'background' }));
		put('403.json', entry(403, { status: undefined, statusUpdatedAt: undefined, updatedAt: undefined, name: undefined, cwd: 42 }));
		const r = readSessionRegistry({ dir, isPidAlive: () => true, listPipes: () => null });
		expect(r.sessions.find((s) => s.pid === 401)).toMatchObject({ agentSessionId: 'sess-401' });
		expect(r.sessions.find((s) => s.pid === 401)?.status).toBeUndefined();
		expect(r.sessions.find((s) => s.pid === 401)?.observedAt).toBeUndefined();
		expect(r.sessions.find((s) => s.pid === 403)).toEqual({ agentSessionId: 'sess-403', pid: 403, startedAt: 1_795_976_771_804, interactive: true });
		expect(r.notInteractive).toBe(1);
	});

	it('is unusable when the directory is missing or no file has the expected shape; an empty directory is usable', () => {
		const fixed = { isPidAlive: () => true, listPipes: () => null };
		expect(readSessionRegistry({ dir: join(dir, 'nope'), ...fixed })).toMatchObject({ usable: false, reason: expect.stringContaining('cannot read') });
		expect(readSessionRegistry({ dir, ...fixed })).toMatchObject({ usable: true, sessions: [] });
		put('501.json', { format: 'v99' });
		expect(readSessionRegistry({ dir, ...fixed })).toMatchObject({ usable: false, reason: expect.stringContaining('expected shape') });
	});

	it('parseRegistryEntry never throws', () => {
		for (const text of ['', 'x', '{}', '"s"', '{"pid":"7","sessionId":"a"}', JSON.stringify(entry(7, { sessionId: 'x'.repeat(300) }))]) {
			expect(parseRegistryEntry('7.json', text)).toBeNull();
		}
		expect(parseRegistryEntry('7.json', JSON.stringify(entry(7)))?.agentSessionId).toBe('sess-7');
	});
});

describe('Claude Code discoverer: registry first, CLI as fallback and cross-check', () => {
	function make(cli: () => Promise<string>, clock: { t: number }) {
		const reports: DiscoverReport[] = [];
		let cliCalls = 0;
		const discover = createClaudeDiscoverer({
			registryDir: dir,
			isPidAlive: () => true,
			listPipes: () => null,
			now: () => clock.t,
			cliCrossCheckMs: 60_000,
			run: () => {
				cliCalls++;
				return cli();
			},
			onReport: (r) => reports.push(r),
		});
		return { discover, reports, cliCalls: () => cliCalls };
	}
	const cliList = (items: unknown[]) => async () => JSON.stringify(items);

	it('uses the registry and cross-checks with the CLI at most once a minute, merging what the CLI adds', async () => {
		put('601.json', entry(601, { status: 'busy' }));
		const clock = { t: 1_000_000 };
		const d = make(cliList([{ pid: 601, sessionId: 'sess-601', kind: 'interactive', status: 'idle' }, { pid: 602, sessionId: 'extra', kind: 'interactive', status: 'idle' }]), clock);
		const first = await d.discover();
		expect(d.cliCalls()).toBe(1);
		expect(first.map((s) => [s.agentSessionId, s.status])).toEqual([['sess-601', 'busy'], ['extra', 'idle']]); // registry wins
		for (let i = 0; i < 10; i++) {
			clock.t += 5_000;
			expect((await d.discover()).map((s) => s.agentSessionId)).toEqual(['sess-601']);
		}
		expect(d.cliCalls()).toBe(1);
		clock.t += 10_000;
		await d.discover();
		expect(d.cliCalls()).toBe(2);
		expect(d.reports.map((r) => r.source)).toContain('registry');
	});

	it('falls back to the CLI when the registry lists nothing or is unusable', async () => {
		const clock = { t: 0 };
		const d = make(cliList([{ pid: 9, sessionId: 'from-cli', kind: 'interactive', status: 'idle' }]), clock);
		expect((await d.discover()).map((s) => s.agentSessionId)).toEqual(['from-cli']); // empty registry
		put('701.json', { unknown: 'format' });
		expect((await d.discover()).map((s) => s.agentSessionId)).toEqual(['from-cli']);
		expect(d.reports.at(-1)?.source).toBe('cli');
		expect(d.cliCalls()).toBe(2);
	});

	it('throws with both reasons only when neither source works; a CLI failure is tolerated while the registry works', async () => {
		const clock = { t: 0 };
		const failing = make(async () => '', clock);
		put('801.json', { unknown: 'format' });
		await expect(failing.discover()).rejects.toThrow(/printed nothing.*session registry: none of 1/);
		// Add a valid file next to the junk one instead of deleting it: deleting a file written
		// moments ago is not reliable on Windows under load (a scanner may still hold it open).
		put('802.json', entry(802));
		// Within the minute after a failed CLI attempt the CLI is not retried.
		expect((await failing.discover()).map((s) => s.pid)).toEqual([802]);
		expect(failing.cliCalls()).toBe(1);
		clock.t += 60_000;
		expect((await failing.discover()).map((s) => s.pid)).toEqual([802]);
		expect(failing.cliCalls()).toBe(2);
		expect(failing.reports.at(-1)?.cli).toEqual({ error: 'claude agents --json printed nothing' });
	});
});

describe('hub: registry observations carry their own time', () => {
	it('a status written before the latest hook event does not override it', async () => {
		const adapter = testAdapter();
		let list: DiscoveredSession[] = [];
		adapter.discover = async () => list;
		let clock = 10_000;
		const hub = createHubInternal({
			terminal: fakeTerminal(),
			adapters: [adapter],
			noPipe: true,
			now: () => clock,
			isPidAlive: () => true,
			settings: { discoverIntervalMs: 60_000 },
		});
		await hub.start();
		hub.dispatch(ev('s', 'prompt.submitted', { at: 9_000 }));
		// The registry still says idle (written at 8 000), the poll runs at 10 000.
		list = [{ agentSessionId: 's', pid: 1, status: 'idle', observedAt: 8_000 }];
		await hub.discoverNow();
		expect(hub.getSnapshot().sessions[0]!.phase).toBe('working');
		// Esc at the keyboard: the registry says idle at 9 500, after the last hook event.
		list = [{ agentSessionId: 's', pid: 1, status: 'idle', observedAt: 9_500 }];
		clock += 1_000;
		await hub.discoverNow();
		expect(hub.getSnapshot().sessions[0]!.phase).toBe('idle');
		await hub.stop();
	});
});
