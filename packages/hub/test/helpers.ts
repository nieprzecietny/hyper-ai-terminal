import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
	AgentAdapter,
	AgentEvent,
	DiscoveredSession,
	FocusResult,
	IngestEnvelope,
	KeyChord,
	OpenTerminalRequest,
	SessionCommand,
	TerminalController,
	TerminalInput,
	TerminalTarget,
} from '@hat/protocol';
import { TerminalError } from '@hat/protocol';
import { createHubInternal, type HubInternalOptions } from '../src/hub';

export const TEST_DIR = dirname(fileURLToPath(import.meta.url));
export const FIXTURES = join(TEST_DIR, 'fixtures', 'claude-code');
export const REPO_ROOT = join(TEST_DIR, '..', '..', '..');

export function loadFixture(name: string): IngestEnvelope[] {
	return readFileSync(join(FIXTURES, name), 'utf8')
		.split('\n')
		.filter((l) => l.trim() !== '')
		.map((l) => JSON.parse(l) as IngestEnvelope);
}

export type Call =
	| { op: 'sendInput'; target: TerminalTarget; input: TerminalInput[] }
	| { op: 'focus'; target: TerminalTarget }
	| { op: 'scroll'; target: TerminalTarget | null; direction: string; amount: string }
	| { op: 'open'; request: OpenTerminalRequest }
	| { op: 'global'; keys: KeyChord[]; phase: string };

export interface FakeTerminal extends TerminalController {
	calls: Call[];
	available: boolean;
	/** Makes the next calls of this op reject with a TerminalError. */
	failWith: Partial<Record<Call['op'], TerminalError>>;
	/** What focus() reports. Default: window in front and tab selected. */
	focusResult: FocusResult;
	keysSent(): string[];
}

export function fakeTerminal(): FakeTerminal {
	const calls: Call[] = [];
	const t: FakeTerminal = {
		calls,
		available: true,
		failWith: {},
		focusResult: { windowFocused: true, tabSelected: true },
		keysSent() {
			return calls.flatMap((c) => (c.op === 'sendInput' ? c.input.flatMap((i) => (i.kind === 'keys' ? i.keys : [`<${i.kind}>`])) : []));
		},
		async start() {},
		async stop() {},
		async sendInput(target, input) {
			if (t.failWith.sendInput) throw t.failWith.sendInput;
			calls.push({ op: 'sendInput', target, input });
		},
		async focus(target): Promise<FocusResult> {
			if (t.failWith.focus) throw t.failWith.focus;
			calls.push({ op: 'focus', target });
			return { ...t.focusResult };
		},
		async listWindows() {
			return [];
		},
		async cycleTab() {
			return null;
		},
		async cycleWindow() {
			return null;
		},
		async selectTab() {},
		async focusWindow() {},
		async open(request) {
			if (t.failWith.open) throw t.failWith.open;
			calls.push({ op: 'open', request });
		},
		async scroll(target, direction, amount) {
			calls.push({ op: 'scroll', target, direction, amount });
		},
		async sendGlobalKeys(keys, phase = 'tap') {
			if (t.failWith.global) throw t.failWith.global;
			calls.push({ op: 'global', keys, phase });
		},
		async isAlive() {
			return true;
		},
	};
	return t;
}

/** A minimal agent-agnostic adapter for hub tests. */
export function testAdapter(overrides: Partial<AgentAdapter> = {}): AgentAdapter & { discovered: DiscoveredSession[]; discoverCalls: number } {
	const a = {
		id: 'test-agent',
		displayName: 'Test',
		discovered: [] as DiscoveredSession[],
		discoverCalls: 0,
		normalize(): AgentEvent[] {
			return [];
		},
		encodeCommand(command: SessionCommand): TerminalInput[] | null {
			if (command.type === 'approve') return [{ kind: 'keys', keys: ['enter'] }];
			if (command.type === 'deny' || command.type === 'interrupt') return [{ kind: 'keys', keys: ['esc'] }];
			return null;
		},
		...overrides,
	};
	return a;
}

export function makeHub(extra: Partial<HubInternalOptions> = {}) {
	const terminal = fakeTerminal();
	let clock = 1_000_000;
	const hub = createHubInternal({
		terminal,
		adapters: [testAdapter()],
		noPipe: true,
		now: () => clock,
		coalesceMs: 5,
		settings: { discoverIntervalMs: 0 },
		...extra,
	});
	return {
		hub,
		terminal,
		advance(ms: number) {
			clock += ms;
		},
		get now() {
			return clock;
		},
	};
}

let seq = 0;
/** Builds an event for agent "test-agent". */
export function ev<T extends AgentEvent['type']>(
	sessionKey: string,
	type: T,
	fields: Omit<Extract<AgentEvent, { type: T }>, 'agent' | 'agentSessionId' | 'at' | 'type'> & { at?: number; subagentId?: string },
	agent = 'test-agent',
): AgentEvent {
	return { agent, agentSessionId: sessionKey, at: fields.at ?? 1_000_000 + ++seq, type, ...fields } as unknown as AgentEvent;
}

export function deepFreeze<T>(o: T): T {
	if (o && typeof o === 'object' && !Object.isFrozen(o)) {
		Object.freeze(o);
		for (const v of Object.values(o as object)) deepFreeze(v);
	}
	return o;
}
