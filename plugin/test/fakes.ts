/** Fakes built on the protocol interfaces. */
import {
	TerminalError,
	type ActivityEntry,
	type CommandResult,
	type Hub,
	type HubSnapshot,
	type KeyView,
	type Logger,
	type RenderContext,
	type RenderResult,
	type Renderer,
	type SegmentView,
	type Session,
	type SessionCommand,
	type TargetSpec,
	type TerminalController,
	type TerminalWindow,
} from '@hat/protocol';
import { resolveTargetIn } from '../src/display/views';

export function makeSession(id: string, patch: Partial<Session> = {}): Session {
	return {
		id: `claude-code:${id}`,
		agent: 'claude-code',
		agentSessionId: id,
		title: id,
		projectName: id,
		cwd: `C:\\work\\${id}`,
		phase: 'idle',
		phaseSince: 0,
		attention: null,
		activity: null,
		pending: null,
		subagents: 0,
		turnStartedAt: null,
		turnToolCalls: 0,
		terminal: { kind: 'windows-terminal', pid: 1000 },
		startedAt: 0,
		updatedAt: 0,
		discoveredOnly: false,
		...patch,
	};
}

export function makeSnapshot(patch: Partial<HubSnapshot> = {}): HubSnapshot {
	return {
		revision: 1,
		at: 0,
		sessions: [],
		selectedSessionId: null,
		attentionQueue: [],
		voice: { active: false, sessionId: null, since: null, provider: 'agent-native' },
		health: { ingest: 'listening', terminal: 'ok', integrations: {} },
		...patch,
	};
}

export function recordingLogger(): Logger & { lines: string[] } {
	const lines: string[] = [];
	const push = (m: string): void => void lines.push(m);
	return { lines, debug: push, info: push, warn: push, error: push };
}

export class FakeHub implements Hub {
	snapshot: HubSnapshot;
	readonly performed: { target: TargetSpec; command: SessionCommand }[] = [];
	readonly opened: unknown[] = [];
	readonly configured: unknown[] = [];
	selected: (string | null)[] = [];
	result: (command: SessionCommand) => CommandResult = () => ({ ok: true });
	activity: ActivityEntry[] = [];
	readonly #listeners = new Set<(s: HubSnapshot) => void>();

	constructor(snapshot: HubSnapshot = makeSnapshot()) {
		this.snapshot = snapshot;
	}

	publish(patch: Partial<HubSnapshot>): void {
		this.snapshot = { ...this.snapshot, ...patch, revision: this.snapshot.revision + 1 };
		for (const l of this.#listeners) l(this.snapshot);
	}

	start = async (): Promise<void> => {};
	stop = async (): Promise<void> => {};
	getSnapshot = (): HubSnapshot => this.snapshot;
	subscribe = (l: (s: HubSnapshot) => void): (() => void) => {
		this.#listeners.add(l);
		return () => this.#listeners.delete(l);
	};
	onActivity = (): (() => void) => () => {};
	getActivity = (sessionId: string, limit = 50): ActivityEntry[] =>
		this.activity.filter((a) => a.sessionId === sessionId).slice(-limit);
	configure = (s: unknown): void => void this.configured.push(s);
	select = (id: string | null): void => {
		this.selected.push(id);
		this.publish({ selectedSessionId: id });
	};
	selectRelative = (delta: number): Session | null => {
		const list = this.snapshot.sessions;
		if (list.length === 0) return null;
		const i = list.findIndex((s) => s.id === this.snapshot.selectedSessionId);
		const next = list[(((i < 0 ? 0 : i) + delta) % list.length + list.length) % list.length] as Session;
		this.select(next.id);
		return next;
	};
	selectNextAttention = (): Session | null => {
		const id = this.snapshot.attentionQueue[0];
		const s = this.snapshot.sessions.find((x) => x.id === id) ?? null;
		if (s) this.select(s.id);
		return s;
	};
	acknowledge = (): void => {};
	resolveTarget = (t: TargetSpec): Session | null => resolveTargetIn(this.snapshot, t);
	perform = async (target: TargetSpec, command: SessionCommand): Promise<CommandResult> => {
		this.performed.push({ target, command });
		const r = this.result(command);
		const s = this.resolveTarget(target);
		return s ? { ...r, sessionId: s.id } : r;
	};
	openSession = async (o?: unknown): Promise<CommandResult> => {
		this.opened.push(o);
		return { ok: true };
	};
	ingest = (): void => {};
	dispatch = (): void => {};
}

export class FakeTerminal implements TerminalController {
	available = true;
	windows: TerminalWindow[] = [];
	readonly calls: string[] = [];
	listCalls = 0;
	failList = false;

	start = async (): Promise<void> => {};
	stop = async (): Promise<void> => {};
	sendInput = async (): Promise<void> => {};
	focus = async () => ({ windowFocused: true, tabSelected: true });
	listWindows = async (): Promise<TerminalWindow[]> => {
		this.listCalls++;
		if (this.failList) throw new TerminalError('unavailable', 'no bridge');
		return this.windows;
	};
	cycleTab = async (delta: number): Promise<TerminalWindow | null> => {
		this.calls.push(`cycleTab ${delta}`);
		return this.windows[0] ?? null;
	};
	cycleWindow = async (delta: number): Promise<TerminalWindow | null> => {
		this.calls.push(`cycleWindow ${delta}`);
		return this.windows[0] ?? null;
	};
	selectTab = async (): Promise<void> => {};
	focusWindow = async (id: string): Promise<void> => void this.calls.push(`focusWindow ${id}`);
	open = async (): Promise<void> => {};
	scroll = async (): Promise<void> => {};
	sendGlobalKeys = async (): Promise<void> => {};
	isAlive = async (): Promise<boolean> => true;
}

/** Renderer that encodes the view as JSON and lets tests control animation. */
export class FakeRenderer implements Renderer {
	readonly keyCalls: KeyView[] = [];
	readonly segmentCalls: SegmentView[] = [];
	/** Returns the next frame time for a view; default static. */
	animate: (view: KeyView | SegmentView, ctx: RenderContext) => number | null = () => null;
	/** Include ctx.now in the image (changes every frame) when true. */
	timeVarying = false;
	throwFor: (view: KeyView | SegmentView) => boolean = () => false;

	renderKey(view: KeyView, ctx: RenderContext): RenderResult {
		this.keyCalls.push(view);
		return this.#render(view, ctx);
	}

	renderSegment(view: SegmentView, ctx: RenderContext): RenderResult {
		this.segmentCalls.push(view);
		return this.#render(view, ctx);
	}

	#render(view: KeyView | SegmentView, ctx: RenderContext): RenderResult {
		if (this.throwFor(view)) throw new Error('boom');
		const svg = `<svg>${JSON.stringify({ kind: view.kind, f: view.feedback?.kind ?? null, t: this.timeVarying ? ctx.now : 0 })}</svg>`;
		return { svg, nextFrameAt: this.animate(view, ctx) };
	}
}
