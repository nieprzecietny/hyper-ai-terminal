/**
 * View fixtures covering every view kind and state, plus whole-deck scenarios.
 * Shared by the tests, the preview script and the browser gallery. All times derive from `T`.
 */
import { displayedFollowUp, type ActivityEntry, type KeyView, type SegmentView, type Session, type StripState, type TerminalWindow } from '@hat/protocol';

export interface Case<V> {
	group: string;
	name: string;
	view: V;
}

export interface Scenario {
	name: string;
	title: string;
	keys: KeyView[];
	segments: SegmentView[];
}

export interface Fixtures {
	keys: Case<KeyView>[];
	segments: Case<SegmentView>[];
	scenarios: Scenario[];
	hostile: string[];
}

export const HOSTILE_STRINGS: string[] = [
	'</text></svg><script>alert(1)</script>',
	'"><foreignObject><div onload="x()">',
	'a & b < c > d " e \' f',
	']]><!-- --><![CDATA[x]]>',
	'&amp;&lt;&#x41;&#0;',
	'tab\there\nnewline\r\u0000nul\u0007bell\u001b[31mansi',
	'\u202Eevil-override\u202C \u2066iso\u2069',
	'\uD800 lone surrogate \uDFFF',
	'\uFFFE\uFFFF non-chars',
	'x'.repeat(5000),
	'W'.repeat(300),
	'\uD83D\uDE80\uD83D\uDD25\uD83D\uDCA5 emoji \uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67\u200D\uD83D\uDC66 family \uD83C\uDFF3\uFE0F\u200D\uD83C\uDF08',
	'\u65E5\u672C\u8A9E\u306E\u30D7\u30ED\u30B8\u30A7\u30AF\u30C8\u540D\u304C\u3068\u3066\u3082\u9577\u3044\u5834\u5408\u306E\u8868\u793A\u30C6\u30B9\u30C8',
	'\uD55C\uAD6D\uC5B4 \uC138\uC158 \uC774\uB984',
	'\u0645\u0634\u0631\u0648\u0639 \u0639\u0631\u0628\u064A \u0637\u0648\u064A\u0644 \u062C\u062F\u0627',
	'\u05E4\u05E8\u05D5\u05D9\u05E7\u05D8 \u05D1\u05E2\u05D1\u05E8\u05D9\u05EA',
	'Zalgo t\u0337\u0322\u031B\u0359e\u0336\u0321\u0353x\u0338\u0327\u031Bt\u0334\u034E\u033E',
	'      ',
	'',
	'\u00DCn\u00EFc\u00F6d\u00E9 \u00D1ame \u2014 \u201Cquotes\u201D \u2026',
];

let seq = 0;

export function makeSession(T: number, over: Partial<Session> = {}): Session {
	seq++;
	const id = over.id ?? `claude-code:s${seq}`;
	return {
		id,
		agent: 'claude-code',
		agentSessionId: id.split(':')[1] ?? id,
		title: 'hyper-ai-terminal',
		projectName: 'hyper-ai-terminal',
		cwd: 'D:\\work\\hyper-ai-terminal',
		phase: 'idle',
		phaseSince: T - 40_000,
		attention: null,
		activity: null,
		pending: null,
		permissionMode: 'default',
		subagents: 0,
		turnStartedAt: T - 60_000,
		turnToolCalls: 3,
		terminal: { kind: 'windows-terminal', pid: 1234 },
		startedAt: T - 3_600_000,
		updatedAt: T - 1000,
		discoveredOnly: false,
		...over,
	};
}

/** Sessions in each state, keyed by a short name. */
export function sessionStates(T: number): Record<string, Session> {
	const mk = (over: Partial<Session>) => makeSession(T, over);
	return {
		idle: mk({ title: 'api-server', projectName: 'api-server', phase: 'idle' }),
		starting: mk({ title: 'new-thing', projectName: 'new-thing', phase: 'starting', turnStartedAt: null }),
		working: mk({
			title: 'hyper-ai-terminal',
			phase: 'working',
			phaseSince: T - 83_000,
			turnStartedAt: T - 83_000,
			activity: { kind: 'tool', tool: 'Bash', summary: 'npm test -w @hat/hub', since: T - 4000 },
			permissionMode: 'acceptEdits',
			subagents: 2,
		}),
		thinking: mk({
			title: 'docs-site',
			projectName: 'docs-site',
			phase: 'working',
			phaseSince: T - 12_000,
			turnStartedAt: T - 12_000,
			activity: { kind: 'thinking', since: T - 12_000 },
			permissionMode: 'plan',
		}),
		editing: mk({
			title: 'renderer',
			projectName: 'renderer',
			phase: 'working',
			phaseSince: T - 7_300_000,
			turnStartedAt: T - 7_300_000,
			activity: { kind: 'tool', tool: 'Edit', summary: 'src/keys.ts', since: T - 2000 },
		}),
		polled: mk({ title: 'legacy-app', projectName: 'legacy-app', phase: 'working', phaseSince: T - 31_000, discoveredOnly: true }),
		permission: mk({
			title: 'payments',
			projectName: 'payments',
			phase: 'awaiting_permission',
			phaseSince: T - 5000,
			attention: { reason: 'permission', since: T - 5000, blocking: true, acknowledged: false },
			pending: {
				kind: 'permission',
				tool: 'Bash',
				summary: 'git push --force origin main',
				detail: 'git push --force origin main',
				options: ['Yes', "Yes, don't ask again", 'No'],
				since: T - 5000,
			},
		}),
		question: mk({
			title: 'ml-pipeline',
			projectName: 'ml-pipeline',
			phase: 'awaiting_answer',
			phaseSince: T - 9000,
			attention: { reason: 'question', since: T - 9000, blocking: true, acknowledged: false },
			pending: {
				kind: 'question',
				tool: 'AskUserQuestion',
				summary: 'Which database should the cache use?',
				detail: 'Which database should the cache use?',
				options: ['Redis', 'SQLite', 'In-memory'],
				since: T - 9000,
			},
		}),
		plan: mk({
			title: 'refactor',
			projectName: 'refactor',
			phase: 'awaiting_answer',
			phaseSince: T - 9000,
			permissionMode: 'plan',
			attention: { reason: 'question', since: T - 9000, blocking: true, acknowledged: false },
			pending: { kind: 'plan', summary: 'Approve the plan?', detail: 'Split the hub into ingest, store and router modules', since: T - 9000 },
		}),
		turnComplete: mk({
			title: 'website',
			projectName: 'website',
			phase: 'idle',
			attention: { reason: 'turn_complete', since: T - 3000, blocking: false, acknowledged: false },
			lastMessage: 'Done. All 42 tests pass.',
		}),
		done: mk({
			title: 'website',
			projectName: 'website',
			phase: 'idle',
			attention: { reason: 'turn_complete', since: T - 30_000, blocking: false, acknowledged: true },
			lastMessage: 'Done. All 42 tests pass.',
		}),
		error: mk({
			title: 'scraper',
			projectName: 'scraper',
			phase: 'error',
			attention: { reason: 'error', since: T - 2000, blocking: false, acknowledged: false },
			lastError: 'API Error: 529 overloaded',
		}),
		errorAck: mk({
			title: 'scraper',
			projectName: 'scraper',
			phase: 'error',
			attention: { reason: 'error', since: T - 60_000, blocking: false, acknowledged: true },
			lastError: 'API Error: 529 overloaded',
		}),
		ended: mk({ title: 'old-session', projectName: 'old-session', phase: 'ended' }),
		bypass: mk({ title: 'sandbox', projectName: 'sandbox', phase: 'idle', permissionMode: 'bypassPermissions' }),
		long: mk({
			title: 'an-extremely-long-project-name-that-never-ends-and-keeps-going',
			projectName: 'x',
			phase: 'working',
			phaseSince: T - 5000,
			turnStartedAt: T - 5000,
			activity: { kind: 'tool', tool: 'mcp__playwright__browser_navigate_and_snapshot', since: T - 1000 },
			permissionMode: 'someFutureMode',
		}),
		cjk: mk({ title: '\u65E5\u672C\u8A9E\u306E\u30D7\u30ED\u30B8\u30A7\u30AF\u30C8', projectName: 'nihongo', phase: 'idle' }),
		emoji: mk({ title: '\uD83D\uDE80 launch \uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67\u200D\uD83D\uDC66', projectName: 'launch', phase: 'idle' }),
		rtl: mk({ title: '\u0645\u0634\u0631\u0648\u0639 \u0639\u0631\u0628\u064A', projectName: 'arabic', phase: 'idle' }),
		hostile: mk({
			title: '</text><script>x</script>&',
			projectName: '<b>',
			phase: 'awaiting_permission',
			attention: { reason: 'permission', since: T - 1000, blocking: true, acknowledged: false },
			pending: { kind: 'permission', tool: '"><svg onload=1>', summary: '\u0000\u001b[2J & <', options: ['<a>', '&amp;'], since: T - 1000 },
		}),
		missing: {
			...mk({}),
			title: '',
			projectName: '',
			permissionMode: undefined,
			turnStartedAt: null,
			terminal: null,
			phase: 'working',
			activity: null,
		},
	};
}

function windowFixture(): TerminalWindow {
	return {
		id: 'w1',
		title: 'Windows PowerShell',
		isForeground: true,
		tabs: [
			{ index: 0, title: 'pwsh', isSelected: false },
			{ index: 1, title: '\u2733 hyper-ai-terminal', isSelected: true },
			{ index: 2, title: 'payments', isSelected: false },
			{ index: 3, title: 'npm run dev', isSelected: false },
		],
	};
}

export function activity(T: number, sessionId: string): ActivityEntry[] {
	return [
		{ id: 1, sessionId, at: T - 9000, tone: 'info', text: 'Prompt: run the test suite and fix failures' },
		{ id: 2, sessionId, at: T - 6000, tone: 'tool', text: 'Read packages/hub/src/store.ts' },
		{ id: 3, sessionId, at: T - 4000, tone: 'tool', text: 'Bash npm test -w @hat/hub' },
		{ id: 4, sessionId, at: T - 1000, tone: 'success', text: '42 tests passed' },
	];
}

export const STRIPS: Record<string, StripState> = {
	none: { attention: null },
	permission: { attention: { reason: 'permission', since: 0, count: 1 } },
	question: { attention: { reason: 'question', since: 0, count: 1 } },
	turn_complete: { attention: { reason: 'turn_complete', since: 0, count: 2 } },
	error: { attention: { reason: 'error', since: 0, count: 1 } },
};

export function buildFixtures(T: number): Fixtures {
	const s = sessionStates(T);
	const keys: Case<KeyView>[] = [];
	const k = (group: string, name: string, view: KeyView) => keys.push({ group, name, view });

	k('session', 'empty slot', { kind: 'session', slot: 3, session: null, selected: false });
	for (const [name, session] of Object.entries(s)) {
		k('session', name, { kind: 'session', slot: 0, session, selected: false });
	}
	k('session', 'idle selected', { kind: 'session', slot: 1, session: s.idle!, selected: true });
	k('session', 'working selected', { kind: 'session', slot: 1, session: s.working!, selected: true });
	k('session', 'permission selected', { kind: 'session', slot: 1, session: s.permission!, selected: true });
	k('session', 'turn complete selected', { kind: 'session', slot: 1, session: s.turnComplete!, selected: true });

	k('attention', 'none waiting', { kind: 'attention', waiting: [] });
	k('attention', 'one permission', { kind: 'attention', waiting: [s.permission!] });
	k('attention', 'three, question first', { kind: 'attention', waiting: [s.question!, s.permission!, s.turnComplete!] });
	k('attention', 'turn complete', { kind: 'attention', waiting: [s.turnComplete!] });
	k('attention', 'error', { kind: 'attention', waiting: [s.error!] });

	k('approve', 'armed once', { kind: 'approve', scope: 'once', target: s.permission!, armed: true });
	k('approve', 'armed session', { kind: 'approve', scope: 'session', target: s.permission!, armed: true });
	k('approve', 'unarmed', { kind: 'approve', scope: 'once', target: s.working!, armed: false });
	k('approve', 'no target', { kind: 'approve', scope: 'once', target: null, armed: false });
	k('approve', 'hostile', { kind: 'approve', scope: 'once', target: s.hostile!, armed: true });
	k('deny', 'armed', { kind: 'deny', target: s.permission!, armed: true });
	k('deny', 'unarmed', { kind: 'deny', target: s.idle!, armed: false });
	k('interrupt', 'armed', { kind: 'interrupt', target: s.working!, armed: true });
	k('interrupt', 'unarmed', { kind: 'interrupt', target: s.idle!, armed: false });
	k('interrupt', 'no target', { kind: 'interrupt', target: null, armed: false });

	k('voice', 'idle', { kind: 'voice', target: s.working!, state: 'idle', since: null, provider: 'agent-native' });
	k('voice', 'invite (your turn)', { kind: 'voice', target: s.turnComplete!, state: 'idle', since: null, provider: 'agent-native' });
	k('voice', 'listening', { kind: 'voice', target: s.idle!, state: 'listening', since: T - 4200, provider: 'agent-native' });
	k('voice', 'unavailable', { kind: 'voice', target: null, state: 'unavailable', since: null, provider: 'windows-voice-typing' });

	k('mode', 'default', { kind: 'mode', target: s.idle! });
	k('mode', 'accept edits', { kind: 'mode', target: s.working! });
	k('mode', 'plan', { kind: 'mode', target: s.thinking! });
	k('mode', 'bypass', { kind: 'mode', target: s.bypass! });
	k('mode', 'unknown', { kind: 'mode', target: s.long! });
	k('mode', 'no target', { kind: 'mode', target: null });

	k('prompt', 'continue', { kind: 'prompt', label: 'continue', icon: 'play', target: s.idle! });
	k('prompt', '/compact', { kind: 'prompt', label: '/compact', icon: 'compress', target: null });
	k('prompt', '/clear', { kind: 'prompt', label: '/clear', icon: 'broom', target: null });
	k('prompt', 'long label', { kind: 'prompt', label: 'Review the diff and write a commit message please', icon: null, target: null });
	k('prompt', 'hostile', { kind: 'prompt', label: HOSTILE_STRINGS[0]!, icon: 'sparkles', target: null });
	k('keys', 'ctrl+o with label', { kind: 'keys', label: 'Transcript', keys: ['ctrl+o'], icon: null });
	k('keys', 'esc esc', { kind: 'keys', label: 'Rewind', keys: ['esc', 'esc'], icon: null });
	k('keys', 'shift+tab, no label', { kind: 'keys', label: '', keys: ['shift+tab'], icon: null });
	k('keys', 'with icon', { kind: 'keys', label: 'Transcript', keys: ['ctrl+o'], icon: 'eye' });
	k('keys', 'many chords', { kind: 'keys', label: 'Macro', keys: ['ctrl+shift+alt+pagedown', 'enter', 'esc'], icon: null });
	k('keys', 'invalid chord', { kind: 'keys', label: '', keys: ['hyper+<x>'], icon: null });
	k('new-session', 'default', { kind: 'new-session', label: 'New session' });
	k('new-session', 'custom', { kind: 'new-session', label: 'claude in D:\\work' });
	k('nav', 'tab prev', { kind: 'nav', direction: 'tab-prev' });
	k('nav', 'tab next', { kind: 'nav', direction: 'tab-next' });
	k('nav', 'window prev', { kind: 'nav', direction: 'window-prev' });
	k('nav', 'window next', { kind: 'nav', direction: 'window-next' });

	const many: Session[] = [];
	const order = ['working', 'idle', 'permission', 'turnComplete', 'question', 'done', 'error', 'thinking', 'polled', 'ended'];
	for (let i = 0; i < 22; i++) many.push({ ...s[order[i % order.length] as string]!, id: `many:${i}` });
	k('overview', 'none', { kind: 'overview', sessions: [], selectedId: null });
	k('overview', 'five', {
		kind: 'overview',
		sessions: [s.working!, s.idle!, s.permission!, s.turnComplete!, s.question!],
		selectedId: s.working!.id,
	});
	k('overview', 'ten', { kind: 'overview', sessions: many.slice(0, 10), selectedId: 'many:1' });
	k('overview', 'twenty-two', { kind: 'overview', sessions: many, selectedId: 'many:2' });

	const withUsage = (u: Session['usage']) => ({ ...s.working!, usage: u });
	k('usage', 'full', { kind: 'usage', target: withUsage({ contextUsedPct: 63, costUsd: 1.27, rateLimitFiveHourPct: 41, at: T }) });
	k('usage', 'high', { kind: 'usage', target: withUsage({ contextUsedPct: 92, costUsd: 14.5, rateLimitFiveHourPct: 88, at: T }) });
	k('usage', 'cost only', { kind: 'usage', target: withUsage({ costUsd: 0.42, at: T }) });
	k('usage', 'limits only', { kind: 'usage', target: withUsage({ rateLimitSevenDayPct: 77, at: T }) });
	k('usage', 'no data', { kind: 'usage', target: s.idle! });
	k('usage', 'no target', { kind: 'usage', target: null });

	// Feedback variants.
	k('feedback', 'press', { kind: 'prompt', label: 'continue', icon: 'play', target: null, feedback: { kind: 'press', at: T - 50 } });
	k('feedback', 'ok', { kind: 'approve', scope: 'once', target: s.permission!, armed: false, feedback: { kind: 'ok', at: T - 50 } });
	k('feedback', 'error', { kind: 'deny', target: s.idle!, armed: false, feedback: { kind: 'error', at: T - 50 } });

	// Segments.
	const segments: Case<SegmentView>[] = [];
	const g = (group: string, name: string, view: SegmentView) => segments.push({ group, name, view });
	const none = STRIPS.none!;
	const all = [s.working!, s.idle!, s.permission!, s.turnComplete!, s.question!];
	g('session-dial', 'no sessions', { kind: 'session-dial', column: 0, strip: none, sessions: [], selectedId: null });
	g('session-dial', 'no selection', { kind: 'session-dial', column: 0, strip: none, sessions: all, selectedId: null });
	g('session-dial', 'working', { kind: 'session-dial', column: 0, strip: none, sessions: all, selectedId: s.working!.id });
	g('session-dial', 'permission', { kind: 'session-dial', column: 0, strip: STRIPS.permission!, sessions: all, selectedId: s.permission!.id });
	g('session-dial', 'turn complete', { kind: 'session-dial', column: 0, strip: none, sessions: all, selectedId: s.turnComplete!.id });
	g('session-dial', 'idle', { kind: 'session-dial', column: 0, strip: none, sessions: all, selectedId: s.idle!.id });
	g('session-dial', 'error', { kind: 'session-dial', column: 0, strip: none, sessions: [s.error!, s.idle!], selectedId: s.error!.id });
	g('session-dial', 'polled', { kind: 'session-dial', column: 0, strip: none, sessions: [s.polled!], selectedId: s.polled!.id });
	g('session-dial', 'many sessions', { kind: 'session-dial', column: 0, strip: none, sessions: many, selectedId: 'many:4' });
	g('session-dial', 'hostile', { kind: 'session-dial', column: 0, strip: none, sessions: [s.hostile!, s.long!], selectedId: s.hostile!.id });

	g('terminal-dial', 'no window', { kind: 'terminal-dial', column: 1, strip: none, window: null, windowCount: 0 });
	g('terminal-dial', 'four tabs', { kind: 'terminal-dial', column: 1, strip: none, window: windowFixture(), windowCount: 2 });
	g('terminal-dial', 'many tabs', {
		kind: 'terminal-dial',
		column: 1,
		strip: none,
		window: {
			id: 'w2',
			title: 'A very long window title that goes on and on and on',
			isForeground: false,
			tabs: Array.from({ length: 30 }, (_, i) => ({ index: i, title: `tab ${i} ${HOSTILE_STRINGS[i % HOSTILE_STRINGS.length]}`, isSelected: i === 17 })),
		},
		windowCount: 1,
	});

	g('answer-dial', 'no target', { kind: 'answer-dial', column: 2, strip: none, target: null });
	g('answer-dial', 'nothing pending', { kind: 'answer-dial', column: 2, strip: none, target: s.idle! });
	g('answer-dial', 'working', { kind: 'answer-dial', column: 2, strip: none, target: s.working! });
	g('answer-dial', 'permission', { kind: 'answer-dial', column: 2, strip: STRIPS.permission!, target: s.permission! });
	g('answer-dial', 'permission, no options', {
		kind: 'answer-dial',
		column: 2,
		strip: none,
		target: { ...s.permission!, pending: { kind: 'permission', tool: 'Write', summary: 'src/index.ts', since: T } },
	});
	g('answer-dial', 'question', { kind: 'answer-dial', column: 2, strip: STRIPS.question!, target: s.question! });
	g('answer-dial', 'question, no options', {
		kind: 'answer-dial',
		column: 2,
		strip: none,
		target: { ...s.question!, pending: { kind: 'question', detail: 'Should I also update the README and the changelog for this release?', since: T } },
	});
	g('answer-dial', 'plan', { kind: 'answer-dial', column: 2, strip: none, target: s.plan! });
	g('answer-dial', 'hostile', { kind: 'answer-dial', column: 2, strip: none, target: s.hostile! });

	g('activity-dial', 'no target', { kind: 'activity-dial', column: 3, strip: none, target: null, recent: [] });
	g('activity-dial', 'no activity', { kind: 'activity-dial', column: 3, strip: none, target: s.idle!, recent: [] });
	g('activity-dial', 'working', {
		kind: 'activity-dial',
		column: 3,
		strip: none,
		target: { ...s.working!, usage: { contextUsedPct: 38, at: T } },
		recent: activity(T, s.working!.id),
	});
	g('activity-dial', 'context high', {
		kind: 'activity-dial',
		column: 3,
		strip: none,
		target: { ...s.turnComplete!, usage: { contextUsedPct: 91, at: T } },
		recent: activity(T, s.turnComplete!.id).slice(0, 2),
	});
	g('activity-dial', 'error', {
		kind: 'activity-dial',
		column: 3,
		strip: none,
		target: s.error!,
		recent: [{ id: 9, sessionId: s.error!.id, at: T, tone: 'error', text: 'API Error: 529 overloaded' }],
	});
	g('activity-dial', 'hostile', {
		kind: 'activity-dial',
		column: 3,
		strip: none,
		target: s.hostile!,
		recent: HOSTILE_STRINGS.slice(0, 3).map((text, i) => ({ id: i, sessionId: 'x', at: T, tone: 'attention' as const, text })),
	});
	g('feedback', 'press', { kind: 'session-dial', column: 0, strip: none, sessions: all, selectedId: s.working!.id, feedback: { kind: 'press', at: T - 50 } });

	return { keys, segments, scenarios: scenarios(T, s), hostile: HOSTILE_STRINGS };
}

function deck(
	name: string,
	title: string,
	slots: Array<Session | null>,
	selectedId: string | null,
	opts: { voice?: 'idle' | 'listening' | 'unavailable'; strip?: StripState; recent?: ActivityEntry[]; T: number },
): Scenario {
	const all = slots.filter((x): x is Session => x !== null);
	const selected = all.find((x) => x.id === selectedId) ?? null;
	const waiting = all.filter((x) => x.attention && (x.attention.blocking || !x.attention.acknowledged));
	waiting.sort((a, b) => Number(b.attention!.blocking) - Number(a.attention!.blocking));
	const target = waiting.find((x) => x.attention!.blocking) ?? selected;
	const awaiting = target && (target.phase === 'awaiting_permission' || target.phase === 'awaiting_answer');
	const strip: StripState = opts.strip ?? {
		attention: waiting[0] ? { reason: waiting[0].attention!.reason, since: waiting[0].attention!.since, count: waiting.length } : null,
	};
	const keys: KeyView[] = [
		...slots.slice(0, 4).map((session, i): KeyView => ({ kind: 'session', slot: i, session, selected: !!session && session.id === selectedId })),
		{ kind: 'approve', scope: 'once', target, armed: !!awaiting },
		{ kind: 'deny', target, armed: !!awaiting && !displayedFollowUp(target) },
		{ kind: 'interrupt', target: selected, armed: selected?.phase === 'working' },
		{
			kind: 'voice',
			target: selected,
			state: opts.voice ?? 'idle',
			since: opts.voice === 'listening' ? opts.T - 3400 : null,
			provider: 'agent-native',
		},
	];
	const segments: SegmentView[] = [
		{ kind: 'session-dial', column: 0, strip, sessions: all, selectedId },
		{ kind: 'terminal-dial', column: 1, strip, window: all.length ? windowFixture() : null, windowCount: all.length ? 2 : 0 },
		{ kind: 'answer-dial', column: 2, strip, target: target ?? null },
		{ kind: 'activity-dial', column: 3, strip, target: selected, recent: selected ? (opts.recent ?? activity(opts.T, selected.id)) : [] },
	];
	return { name, title, keys, segments };
}

function scenarios(T: number, s: Record<string, Session>): Scenario[] {
	const idle = (id: string, title: string) => ({ ...s.idle!, id, title, projectName: title });
	const a = idle('d:a', 'api-server');
	const b = idle('d:b', 'website');
	const c = idle('d:c', 'docs-site');
	const d = idle('d:d', 'infra');
	const perm = { ...s.permission!, id: 'd:p' };
	const q = { ...s.question!, id: 'd:q' };
	const follow = { kind: 'question' as const, id: 'call-1', summary: 'Which tests should run?', options: ['Unit tests', 'All tests'], selectedOption: 'All tests', since: T };
	const followSession = { ...q, title: 'api-server', pending: follow, followUpQuestions: [follow, { ...follow, id: 'call-2' }] };
	const work = { ...s.working!, id: 'd:w' };
	const tc = { ...s.turnComplete!, id: 'd:t' };
	const errAck = { ...s.errorAck!, id: 'd:e' };
	return [
		deck('all-idle', 'All idle', [a, b, c, d], a.id, { T, recent: [] }),
		deck('permission', 'Waiting for permission', [work, perm, c, d], perm.id, { T }),
		deck('question', 'Question pending', [a, b, q, d], q.id, { T }),
		deck('follow-up', 'Codex follow-up on the Answer dial', [c, b, followSession, d], followSession.id, { T }),
		deck('mixed', 'Mixed activity, a finished turn', [work, tc, a, errAck], work.id, { T }),
		deck('listening', 'Listening to voice', [a, { ...tc, attention: { ...tc.attention!, acknowledged: true } }, c, d], tc.id, { T, voice: 'listening' }),
		deck('no-sessions', 'No sessions', [null, null, null, null], null, { T, voice: 'idle' }),
	];
}
