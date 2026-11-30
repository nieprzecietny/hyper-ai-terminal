/**
 * The hub (docs/ARCHITECTURE.md sections 3, 6, 7): session store, snapshots, selection, command
 * routing, voice, timers, discovery/reconciliation and the ingest pipe.
 */
import type {
	ActivityEntry,
	AgentAdapter,
	AgentEvent,
	CommandFailure,
	CommandResult,
	DiscoveredSession,
	Hub,
	HubHealth,
	HubOptions,
	HubSettings,
	HubSnapshot,
	IngestEnvelope,
	IngestReply,
	Logger,
	NewSessionSettings,
	Session,
	SessionCommand,
	TargetSpec,
	TerminalController,
	TerminalTarget,
} from '@hat/protocol';
import { currentFollowUp, DEFAULT_HUB_SETTINGS, displayedFollowUp, isAwaiting, needsAttention, NULL_LOGGER, resolvePipePath, sessionId, TerminalError } from '@hat/protocol';
import { createPipeServer, type PipeServer } from './pipe-server';
import { reduceSession, type ActivityDraft, type SessionRecord } from './reducer';
import { attentionQueue, orderSessions } from './snapshot';
import { GLOBAL_TIMERS, type Timers } from './types';
import { VoiceController } from './voice';

/** Options beyond the protocol's HubOptions, for tests and tools. */
export interface HubInternalOptions extends HubOptions {
	timers?: Timers;
	/** Window in which changes are batched into one snapshot notification. */
	coalesceMs?: number;
	/** Activity entries kept per session. */
	activityLimit?: number;
	/** Liveness check used by discovery for sessions that vanished from the agent's list. */
	isPidAlive?: (pid: number) => boolean | Promise<boolean>;
	/** Shortest gap between two discovery runs (also for runs requested early). */
	discoverMinGapMs?: number;
	/** Consecutive discovery runs a session may be missing before it is checked for death. */
	discoverMissesBeforeEnd?: number;
	/** Upper bound for one adapter.discover() call. */
	discoverTimeoutMs?: number;
	/** Interval of the health.integrations refresh (adapter.integration.status()). Default 10 s; 0 disables the timer. */
	integrationRefreshMs?: number;
	/** Multipliers of discoverIntervalMs: streamed sessions working (default 2), everything idle (default 6). */
	discoverCadence?: { working?: number; idle?: number };
	/** Do not start the ingest pipe (in-process tools and tests). */
	noPipe?: boolean;
	/** Interval of the hold-mode key repeat for agent-native voice. */
	voiceRepeatMs?: number;
	/** Hard cap on one dictation. */
	voiceMaxHoldMs?: number;
}

export interface HubInternal extends Hub {
	/** Runs one discovery pass now (waits for a running one instead of overlapping). */
	discoverNow(): Promise<void>;
	/** Milliseconds until the next scheduled discovery run, or null when none is scheduled. */
	readonly nextDiscoverIn: number | null;
	readonly settings: HubSettings;
}

function defaultIsPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === 'EPERM';
	}
}

function mergeSettings(base: HubSettings, patch: Partial<HubSettings> | undefined): HubSettings {
	if (!patch) return base;
	return {
		...base,
		...patch,
		voice: { ...base.voice, ...(patch.voice ?? {}) },
		newSession: { ...base.newSession, ...(patch.newSession ?? {}) },
	};
}

function freezeSession(s: Session): Session {
	if (Object.isFrozen(s)) return s;
	for (const key of ['attention', 'activity', 'usage', 'model', 'terminal'] as const) {
		const v = s[key];
		if (v && typeof v === 'object') Object.freeze(v);
	}
	if (s.pending) {
		if (s.pending.options) Object.freeze(s.pending.options);
		Object.freeze(s.pending);
	}
	if (s.followUpQuestions) {
		for (const q of s.followUpQuestions) {
			if (q.options) Object.freeze(q.options);
			Object.freeze(q);
		}
		Object.freeze(s.followUpQuestions);
	}
	return Object.freeze(s);
}

function visibleSession(s: Session): Session {
	const question = currentFollowUp(s);
	if (!question || s.pending || s.phase !== 'working') return s;
	return freezeSession({
		...s,
		phase: 'awaiting_answer',
		phaseSince: question.since,
		pending: question,
		attention: { reason: 'question', since: question.since, blocking: false, acknowledged: false },
	});
}

export function mapTerminalError(err: unknown, sessionIdValue?: string): CommandResult {
	const message = err instanceof Error ? err.message : String(err);
	let reason: CommandFailure = 'failed';
	const code = err instanceof TerminalError ? err.code : (err as { code?: unknown })?.code;
	switch (code) {
		case 'unavailable':
			reason = 'unavailable';
			break;
		case 'target-not-found':
			reason = 'no-terminal';
			break;
		case 'not-supported':
			reason = 'unsupported';
			break;
		case 'access-denied':
		case 'timeout':
		case 'failed':
		default:
			reason = 'failed';
	}
	const result: CommandResult = { ok: false, reason, message };
	if (sessionIdValue) result.sessionId = sessionIdValue;
	return result;
}

/** Commands that only make sense while a dialog is open. */
const NEEDS_DIALOG = new Set<SessionCommand['type']>(['approve', 'deny', 'confirm', 'navigate']);
/** Commands that would misfire inside an open dialog (text could pick options, Shift+Tab toggles amend). */
const NOT_IN_DIALOG = new Set<SessionCommand['type']>(['sendText', 'cycleMode']);
/** Commands after which the session state is worth re-checking soon. */
const RECHECK_AFTER = new Set<SessionCommand['type']>(['approve', 'deny', 'interrupt', 'confirm', 'cancel', 'sendText']);

export function createHubInternal(options: HubInternalOptions): HubInternal {
	const logger: Logger = options.logger ?? NULL_LOGGER;
	const now = options.now ?? (() => Date.now());
	const timers = options.timers ?? GLOBAL_TIMERS;
	const terminal: TerminalController = options.terminal;
	const coalesceMs = options.coalesceMs ?? 16;
	const activityLimit = options.activityLimit ?? 100;
	const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
	const discoverMinGapMs = options.discoverMinGapMs ?? 1_000;
	const missesBeforeEnd = options.discoverMissesBeforeEnd ?? 2;
	const discoverTimeoutMs = options.discoverTimeoutMs ?? 15_000;
	const cadenceFactors = { working: options.discoverCadence?.working ?? 2, idle: options.discoverCadence?.idle ?? 6 };

	let settings = mergeSettings(DEFAULT_HUB_SETTINGS, options.settings);
	const adapters = new Map<string, AgentAdapter>();
	for (const a of options.adapters) adapters.set(a.id, a);

	const records = new Map<string, SessionRecord>();
	const answering = new Map<string, Promise<CommandResult>>();
	let selectedId: string | null = null;
	let revision = 0;
	let snapshot: HubSnapshot;
	let dirty = true;
	let notifiedRevision = 0;
	let flushTimer: unknown = null;
	const listeners = new Set<(s: HubSnapshot) => void>();
	const activityListeners = new Set<(e: ActivityEntry) => void>();
	const feeds = new Map<string, ActivityEntry[]>();
	let activityId = 0;
	let running = false;
	let housekeepingTimer: unknown = null;
	let housekeepingAt = Infinity;
	const integrations: HubHealth['integrations'] = {};
	let lastTerminalAvailable = safeAvailable();

	const pipePath = options.pipePath ?? resolvePipePath(process.env);
	let pipe: PipeServer | null = null;

	const voice = new VoiceController(
		{
			terminal,
			timers,
			now,
			logger,
			onChange: () => markDirty(),
			...(options.voiceRepeatMs !== undefined ? { repeatMs: options.voiceRepeatMs } : {}),
			...(options.voiceMaxHoldMs !== undefined ? { maxHoldMs: options.voiceMaxHoldMs } : {}),
		},
		settings.voice,
	);

	function safeAvailable(): boolean {
		try {
			return Boolean(terminal.available);
		} catch {
			return false;
		}
	}

	// -------------------------------------------------------------------------
	// Snapshots
	// -------------------------------------------------------------------------

	function health(): HubHealth {
		return {
			ingest: options.noPipe ? (running ? 'listening' : 'stopped') : (pipe?.state ?? 'stopped'),
			terminal: safeAvailable() ? 'ok' : 'unavailable',
			integrations: { ...integrations },
		};
	}

	function build(): HubSnapshot {
		const sessions = orderSessions([...records.values()].map((r) => visibleSession(r.session)));
		const snap: HubSnapshot = {
			revision: ++revision,
			at: now(),
			sessions: Object.freeze(sessions) as Session[],
			selectedSessionId: selectedId,
			attentionQueue: Object.freeze(attentionQueue(sessions)) as string[],
			voice: Object.freeze(voice.state),
			health: Object.freeze(health()),
		};
		return Object.freeze(snap);
	}

	snapshot = build();
	dirty = false;
	notifiedRevision = snapshot.revision;

	function markDirty(): void {
		dirty = true;
		if (flushTimer === null) {
			flushTimer = timers.setTimeout(() => {
				flushTimer = null;
				flush();
			}, coalesceMs);
		}
	}

	function flush(): void {
		if (dirty) {
			snapshot = build();
			dirty = false;
		}
		if (snapshot.revision > notifiedRevision) {
			notifiedRevision = snapshot.revision;
			for (const l of [...listeners]) {
				try {
					l(snapshot);
				} catch (err) {
					logger.warn('hub: snapshot listener failed', err instanceof Error ? err.message : String(err));
				}
			}
		}
	}

	function getSnapshot(): HubSnapshot {
		if (dirty) {
			snapshot = build();
			dirty = false;
			// Listeners are still notified by the pending flush.
			if (flushTimer === null) markDirty();
		}
		return snapshot;
	}

	// -------------------------------------------------------------------------
	// Activity feed
	// -------------------------------------------------------------------------

	function pushActivity(sid: string, draft: ActivityDraft): void {
		const entry: ActivityEntry = Object.freeze({ ...draft, id: ++activityId, sessionId: sid });
		let feed = feeds.get(sid);
		if (!feed) {
			feed = [];
			feeds.set(sid, feed);
		}
		feed.push(entry);
		if (feed.length > activityLimit) feed.splice(0, feed.length - activityLimit);
		for (const l of [...activityListeners]) {
			try {
				l(entry);
			} catch (err) {
				logger.warn('hub: activity listener failed', err instanceof Error ? err.message : String(err));
			}
		}
	}

	// -------------------------------------------------------------------------
	// Events
	// -------------------------------------------------------------------------

	function setRecord(id: string, record: SessionRecord): void {
		freezeSession(record.session);
		records.set(id, record);
		markDirty();
	}

	function applyEvent(event: AgentEvent): SessionRecord | undefined {
		if (!event || typeof event.agentSessionId !== 'string' || event.agentSessionId === '' || typeof event.agent !== 'string') {
			return undefined;
		}
		const id = sessionId(event.agent, event.agentSessionId);
		const prev = records.get(id);
		let result;
		try {
			result = reduceSession(prev, event, now());
		} catch (err) {
			logger.error('hub: reducer failed', event.type, err instanceof Error ? err.message : String(err));
			return prev;
		}
		const record = result.record;
		if (!record) return undefined;
		if (record !== prev) {
			if (prev && record.session === prev.session) {
				records.set(id, record); // bookkeeping only: nothing visible changed
			} else {
				setRecord(id, record);
				afterChange(id, prev?.session, record.session);
			}
		}
		for (const a of result.activity) pushActivity(id, a);
		return record;
	}

	function afterChange(id: string, before: Session | undefined, after: Session): void {
		if (!before) {
			if (selectedId === null) selectedId = id;
			if (after.discoveredOnly === false) discovery.soon();
		}
		if (after.phase === 'ended' && before?.phase !== 'ended') voice.sessionGone(id);
		if (!before || before.phase !== after.phase || before.discoveredOnly !== after.discoveredOnly) discovery.cadenceChanged();
		const nowBlocking = after.attention?.blocking === true;
		const wasBlocking = before?.attention?.blocking === true && before.attention.since === after.attention?.since;
		if (nowBlocking && !wasBlocking && settings.selectFollowsAttention) {
			const current = selectedId ? records.get(selectedId)?.session : undefined;
			if (!current || !needsAttention(current)) selectedId = id;
		}
		scheduleHousekeeping();
	}

	function ingest(envelope: IngestEnvelope): IngestReply {
		const adapter = envelope && typeof envelope.agent === 'string' ? adapters.get(envelope.agent) : undefined;
		if (!adapter) {
			logger.debug('hub: no adapter for agent', envelope?.agent);
			return { ok: false };
		}
		let events: AgentEvent[];
		try {
			events = adapter.normalize(envelope);
		} catch (err) {
			logger.warn('hub: adapter normalize failed', adapter.id, err instanceof Error ? err.message : String(err));
			return { ok: false };
		}
		if (!Array.isArray(events)) return { ok: false };
		for (const e of events) applyEvent(e);
		return { ok: true };
	}

	// -------------------------------------------------------------------------
	// Housekeeping timers (turn-complete calm-down, removal of ended sessions)
	// -------------------------------------------------------------------------

	function nextDeadline(): number {
		let next = Infinity;
		for (const { session, meta } of records.values()) {
			const a = session.attention;
			if (a && a.reason === 'turn_complete' && !a.acknowledged && settings.turnCompleteAttentionMs > 0) {
				next = Math.min(next, a.since + settings.turnCompleteAttentionMs);
			}
			if (session.phase === 'ended' && meta.endedAt !== null) next = Math.min(next, meta.endedAt + settings.endedGraceMs);
		}
		return next;
	}

	function scheduleHousekeeping(): void {
		if (!running) return;
		const next = nextDeadline();
		if (next === housekeepingAt) return;
		if (housekeepingTimer !== null) timers.clearTimeout(housekeepingTimer);
		housekeepingTimer = null;
		housekeepingAt = next;
		if (next === Infinity) return;
		housekeepingTimer = timers.setTimeout(runHousekeeping, Math.max(0, next - now()));
	}

	function runHousekeeping(): void {
		housekeepingTimer = null;
		housekeepingAt = Infinity;
		const t = now();
		for (const [id, { session, meta }] of [...records]) {
			const a = session.attention;
			if (
				a &&
				a.reason === 'turn_complete' &&
				!a.acknowledged &&
				settings.turnCompleteAttentionMs > 0 &&
				a.since + settings.turnCompleteAttentionMs <= t
			) {
				acknowledge(id);
			}
			if (session.phase === 'ended' && meta.endedAt !== null && meta.endedAt + settings.endedGraceMs <= t) {
				removeSession(id);
			}
		}
		scheduleHousekeeping();
	}

	function removeSession(id: string): void {
		const ordered = orderSessions([...records.values()].map((r) => r.session));
		const index = ordered.findIndex((s) => s.id === id);
		records.delete(id);
		feeds.delete(id);
		discovery.forget(id);
		voice.sessionGone(id);
		if (selectedId === id) {
			const rest = ordered.filter((s) => s.id !== id);
			const neighbour = rest[Math.min(Math.max(index, 0), rest.length - 1)];
			selectedId = neighbour ? neighbour.id : null;
		}
		markDirty();
	}

	// -------------------------------------------------------------------------
	// Selection
	// -------------------------------------------------------------------------

	function acknowledge(id: string): void {
		const r = records.get(id);
		const a = r?.session.attention;
		if (!r || !a || a.acknowledged) return;
		setRecord(id, { ...r, session: { ...r.session, attention: { ...a, acknowledged: true } } });
		scheduleHousekeeping();
	}

	function select(id: string | null): void {
		if (id !== null && !records.has(id)) return;
		if (selectedId !== id) {
			selectedId = id;
			markDirty();
		}
		if (id !== null) {
			const a = records.get(id)!.session.attention;
			if (a && !a.blocking) acknowledge(id);
		}
	}

	function ordered(): Session[] {
		return getSnapshot().sessions;
	}

	function selectRelative(delta: number): Session | null {
		const list = ordered();
		if (list.length === 0) return null;
		const step = Math.trunc(delta) || 0;
		const current = list.findIndex((s) => s.id === selectedId);
		let index: number;
		if (current === -1) index = step >= 0 ? 0 : list.length - 1;
		else index = (((current + step) % list.length) + list.length) % list.length;
		const target = list[index]!;
		select(target.id);
		return records.get(target.id)?.session ?? target;
	}

	function selectNextAttention(): Session | null {
		const snap = getSnapshot();
		const queue = snap.attentionQueue;
		if (queue.length === 0) return null;
		const pos = selectedId ? queue.indexOf(selectedId) : -1;
		const id = pos === -1 ? queue[0]! : queue[(pos + 1) % queue.length]!;
		select(id);
		return records.get(id)?.session ?? null;
	}

	function resolveTarget(target: TargetSpec): Session | null {
		const snap = getSnapshot();
		switch (target?.kind) {
			case 'selected':
				return snap.sessions.find((s) => s.id === snap.selectedSessionId) ?? null;
			case 'attention': {
				const head = snap.attentionQueue[0];
				if (head) return snap.sessions.find((s) => s.id === head) ?? null;
				return snap.sessions.find((s) => s.id === snap.selectedSessionId) ?? null;
			}
			case 'slot':
				return Number.isInteger(target.index) ? (snap.sessions[target.index] ?? null) : null;
			case 'session':
				return snap.sessions.find((s) => s.id === target.id) ?? null;
			default:
				return null;
		}
	}

	// -------------------------------------------------------------------------
	// Commands
	// -------------------------------------------------------------------------

	function terminalTarget(session: Session): TerminalTarget | null {
		const pid = session.terminal?.pid;
		if (typeof pid !== 'number' || pid <= 0) return null;
		const t: TerminalTarget = { pid };
		if (session.terminal?.wtSession) t.wtSession = session.terminal.wtSession;
		return t;
	}

	function fail(reason: CommandFailure, message: string, sid?: string): CommandResult {
		const r: CommandResult = { ok: false, reason, message };
		if (sid) r.sessionId = sid;
		return r;
	}

	function guard(session: Session, command: SessionCommand): CommandResult | null {
		const t = command.type;
		if (session.phase === 'ended' && t !== 'focus' && !(t === 'voice' && command.action === 'stop')) {
			return fail('wrong-phase', 'the session has ended', session.id);
		}
		if (NEEDS_DIALOG.has(t) && !isAwaiting(session)) return fail('wrong-phase', `no dialog is open (${session.phase})`, session.id);
		if (t === 'interrupt' && session.phase !== 'working') return fail('wrong-phase', `nothing is running (${session.phase})`, session.id);
		if (NOT_IN_DIALOG.has(t) && isAwaiting(session)) return fail('wrong-phase', 'a dialog is open', session.id);
		return null;
	}

	async function perform(target: TargetSpec, command: SessionCommand): Promise<CommandResult> {
		const session = resolveTarget(target);
		if (!session) return fail('no-session', 'no session for this target');
		if (!command || typeof command.type !== 'string') return fail('unsupported', 'invalid command', session.id);
		const blocked = guard(session, command);
		if (blocked) return blocked;

		if (command.type === 'voice') return performVoice(session, command.action);

		const tt = terminalTarget(session);
		if (!tt) return fail('no-terminal', 'the session has no known terminal process', session.id);
		if (!safeAvailable()) return fail('unavailable', 'the terminal bridge is not running', session.id);

		if (command.type === 'focus') {
			let focused;
			try {
				focused = await terminal.focus(tt);
			} catch (err) {
				return mapTerminalError(err, session.id);
			}
			// Windows can refuse the foreground change: a normal process cannot take focus away
			// from an elevated window. Say so instead of reporting success.
			if (!focused.windowFocused) {
				return fail(
					'failed',
					'Windows did not let the terminal window come to the front (this happens while a window that runs as Administrator is in front)',
					session.id,
				);
			}
			acknowledge(session.id);
			const result: CommandResult = { ok: true, sessionId: session.id };
			if (!focused.tabSelected) result.message = 'the window is in front, but the session tab could not be identified';
			return result;
		}

		const adapter = adapters.get(session.agent);
		if (!adapter) return fail('unsupported', `no adapter for ${session.agent}`, session.id);
		const question = displayedFollowUp(session);
		if (question && (NEEDS_DIALOG.has(command.type) || command.type === 'cancel' || command.type === 'openFollowUp')) {
			return performFollowUp(adapter, session, question.id, command);
		}
		let inputs;
		try {
			inputs = adapter.encodeCommand(command, session);
		} catch (err) {
			logger.warn('hub: encodeCommand failed', err instanceof Error ? err.message : String(err));
			return fail('failed', 'the adapter could not encode the command', session.id);
		}

		try {
			if (inputs === null || inputs === undefined) {
				if (command.type === 'scroll') {
					await terminal.scroll(tt, command.direction, command.amount);
				} else {
					return fail('unsupported', `${session.agent} has no equivalent for ${command.type}`, session.id);
				}
			} else if (inputs.length > 0) {
				await terminal.sendInput(tt, inputs);
			}
		} catch (err) {
			return mapTerminalError(err, session.id);
		}

		if (adapter.commandEffects) {
			try {
				const current = records.get(session.id)?.session ?? session;
				for (const e of adapter.commandEffects(command, current, now())) applyEvent(e);
			} catch (err) {
				logger.warn('hub: commandEffects failed', err instanceof Error ? err.message : String(err));
			}
		}
		if (RECHECK_AFTER.has(command.type)) discovery.soon();
		return { ok: true, sessionId: session.id };
	}

	async function performFollowUp(adapter: AgentAdapter, session: Session, id: string, command: SessionCommand): Promise<CommandResult> {
		const sid = session.id;
		const current = () => {
			const s = records.get(sid)?.session;
			return s?.phase === 'working' && !s.pending && s.terminal?.pid === session.terminal?.pid && currentFollowUp(s)?.id === id;
		};
		const run = async (): Promise<CommandResult> => {
			if (!current()) return fail('wrong-phase', 'the pending question changed', sid);
			if (!adapter.answerFollowUp) return fail('unsupported', 'this agent cannot answer queued questions', sid);
			try {
				// A preceding dial turn may have updated the displayed option while this command waited.
				const latest = records.get(sid)!.session;
				const result = await adapter.answerFollowUp(command, visibleSession(latest), terminal, current);
				const record = records.get(sid);
				if (result && record?.session.followUpQuestions && current()) {
					const questions = record.session.followUpQuestions.map((q) => q.id === result.id ? { ...q, selectedOption: result.selected } : q);
					setRecord(sid, { ...record, session: { ...record.session, activeFollowUpId: result.id, followUpQuestions: questions } });
				}
				return { ok: true, sessionId: sid };
			} catch (err) {
				return mapTerminalError(err, sid);
			}
		};
		const previous = answering.get(sid);
		const next = previous ? previous.then(run, run) : run();
		answering.set(sid, next);
		try {
			return await next;
		} finally {
			if (answering.get(sid) === next) answering.delete(sid);
		}
	}

	async function performVoice(session: Session, action: 'start' | 'stop' | 'toggle'): Promise<CommandResult> {
		if (action === 'stop') {
			try {
				await voice.stop(session.id);
			} catch (err) {
				return mapTerminalError(err, session.id);
			}
			return { ok: true, sessionId: session.id };
		}
		// An agent may bring its own push-to-talk key, or declare that it has no dictation to drive.
		const adapter = adapters.get(session.agent);
		const native = adapter?.nativeVoice;
		if (settings.voice.provider === 'agent-native' && native?.screenState && isAwaiting(session)) {
			return fail('wrong-phase', 'close the dialog before starting voice', session.id);
		}
		if (native === null && settings.voice.provider === 'agent-native') {
			return fail(
				'unsupported',
				`${adapter?.displayName ?? session.agent} has no dictation the deck can start; choose Windows voice typing or a hotkey in the plugin settings`,
				session.id,
			);
		}
		const tt = terminalTarget(session);
		if (!tt) return fail('no-terminal', 'the session has no known terminal process', session.id);
		if (!safeAvailable()) return fail('unavailable', 'the terminal bridge is not running', session.id);
		try {
			await voice.start(session.id, tt, native ?? undefined, action === 'toggle');
		} catch (err) {
			return mapTerminalError(err, session.id);
		}
		// The session may have ended while the first key was being sent.
		const now2 = records.get(session.id)?.session;
		if (!now2 || now2.phase === 'ended' || !running) {
			await voice.stop(session.id, true);
			return fail('wrong-phase', 'the session ended', session.id);
		}
		return { ok: true, sessionId: session.id };
	}

	async function openSession(overrides?: Partial<NewSessionSettings>): Promise<CommandResult> {
		const ns = { ...settings.newSession, ...(overrides ?? {}) };
		if (!safeAvailable()) return fail('unavailable', 'the terminal bridge is not running');
		try {
			const req: Parameters<TerminalController['open']>[0] = { command: ns.command, placement: ns.placement };
			if (ns.cwd) req.cwd = ns.cwd;
			if (ns.profile) req.profile = ns.profile;
			await terminal.open(req);
		} catch (err) {
			return mapTerminalError(err);
		}
		discovery.soon(2_000);
		return { ok: true };
	}

	// -------------------------------------------------------------------------
	// Discovery and reconciliation
	// -------------------------------------------------------------------------

	const discovery = (() => {
		let timer: unknown = null;
		let timerAt = Infinity;
		let inFlight: Promise<void> | null = null;
		let lastEnd = -Infinity;
		/** An early run was requested while one was in flight. */
		let rerun = false;
		/** The next run asks every adapter, due or not (the first run, and every run requested early). */
		let everyone = true;
		/** The run in flight asks every adapter. */
		let inFlightEveryone = false;
		/** When each adapter's last discovery finished (or failed). */
		const lastDone = new Map<string, number>();
		const misses = new Map<string, number>();
		/** Last error message per adapter, to log each distinct failure once. */
		const discoverErrors = new Map<string, string>();
		/** Last session count per adapter, to log changes only. */
		const discoverCounts = new Map<string, number>();
		const discoverers = ():AgentAdapter[] => [...adapters.values()].filter((a) => typeof a.discover === 'function');

		function enabled(): boolean {
			return running && settings.discoverIntervalMs > 0 && discoverers().length > 0;
		}

		/**
		 * Adaptive cadence, per adapter and from that agent's own sessions. Polling is the only way
		 * to learn that a dialog was answered with Esc at the keyboard (no hook fires) and the only
		 * source for sessions without an event stream, so those states use the fast interval
		 * (discoverIntervalMs). Streamed working sessions report nearly everything themselves (2x);
		 * when nothing runs, polling only finds new or dead sessions (6x, 30 s with the default).
		 * An adapter whose new sessions are found by polling alone stays at the fast interval.
		 */
		function cadence(adapter: AgentAdapter): number {
			const base = settings.discoverIntervalMs;
			if (adapter.discoverSteadily === true) return base;
			let working = false;
			for (const { session } of records.values()) {
				if (session.agent !== adapter.id || session.phase === 'ended') continue;
				if (session.discoveredOnly || isAwaiting(session)) return base;
				if (session.phase === 'working') working = true;
			}
			return base * (working ? cadenceFactors.working : cadenceFactors.idle);
		}

		/** Milliseconds until the first adapter is due again (0 for one that never ran). */
		function nextDue(): number {
			const t = now();
			let delay = Infinity;
			for (const adapter of discoverers()) {
				delay = Math.min(delay, Math.max(0, (lastDone.get(adapter.id) ?? -Infinity) + cadence(adapter) - t));
			}
			return delay === Infinity ? settings.discoverIntervalMs : delay;
		}

		function schedule(delay: number): void {
			if (!enabled()) return;
			const at = now() + Math.max(0, delay);
			if (timer !== null && timerAt <= at) return;
			if (timer !== null) timers.clearTimeout(timer);
			timerAt = at;
			timer = timers.setTimeout(() => {
				timer = null;
				timerAt = Infinity;
				void run();
			}, Math.max(0, delay));
		}

		function cancel(): void {
			if (timer !== null) timers.clearTimeout(timer);
			timer = null;
			timerAt = Infinity;
		}

		/** A timer may fire a moment early: an adapter due within this many ms is asked now. */
		const DUE_SLACK_MS = 20;

		/**
		 * One pass. A pass on the timer asks the adapters that are due; the first pass and every pass
		 * requested early (soon, runEveryone) ask all of them.
		 */
		async function run(): Promise<void> {
			if (inFlight) return inFlight;
			const all = everyone;
			everyone = false;
			const t = now();
			const due = discoverers().filter((a) => all || t - (lastDone.get(a.id) ?? -Infinity) >= cadence(a) - DUE_SLACK_MS);
			if (due.length === 0) {
				// The timer was set for an interval that has grown since (a turn ended): nobody to ask yet.
				schedule(nextDue());
				return;
			}
			inFlightEveryone = all;
			inFlight = (async () => {
				try {
					for (const adapter of due) {
						if (!running) break;
						const startedAt = now();
						let list: DiscoveredSession[];
						try {
							list = await withTimeout(adapter.discover!(), discoverTimeoutMs);
						} catch (err) {
							lastDone.set(adapter.id, now());
							// A failing discovery leaves sessions without an event stream invisible, so it is
							// reported once per distinct error rather than hidden at debug level.
							const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
							if (discoverErrors.get(adapter.id) !== message) {
								discoverErrors.set(adapter.id, message);
								logger.warn(`hub: session discovery for ${adapter.id} failed: ${message}`);
							} else {
								logger.debug('hub: discover failed', adapter.id, message);
							}
							continue;
						}
						if (discoverErrors.delete(adapter.id)) logger.info(`hub: session discovery for ${adapter.id} recovered`);
						const found = Array.isArray(list) ? list.length : 0;
						if (discoverCounts.get(adapter.id) !== found) {
							discoverCounts.set(adapter.id, found);
							logger.info(`hub: session discovery for ${adapter.id} sees ${found} session(s)`);
						}
						if (running) await reconcile(adapter.id, Array.isArray(list) ? list : [], startedAt);
						lastDone.set(adapter.id, now());
					}
				} finally {
					lastEnd = now();
					inFlight = null;
					refreshTerminalHealth();
					const again = rerun;
					rerun = false;
					schedule(again ? discoverMinGapMs : nextDue());
				}
			})();
			return inFlight;
		}

		/** A pass over every adapter, now: after the one in flight when that one skips some. */
		function runEveryone(): Promise<void> {
			if (inFlight) return inFlightEveryone ? inFlight : inFlight.then(runEveryone);
			everyone = true;
			return run();
		}

		async function reconcile(agent: string, list: DiscoveredSession[], startedAt: number): Promise<void> {
			const seen = new Set<string>();
			for (const d of list) {
				if (!d || typeof d.agentSessionId !== 'string' || d.agentSessionId === '') continue;
				if (d.interactive === false) continue;
				const id = sessionId(agent, d.agentSessionId);
				seen.add(id);
				misses.delete(id);
				const context: NonNullable<AgentEvent['context']> = {};
				if (d.cwd) context.cwd = d.cwd;
				if (d.title) context.title = d.title;
				if (typeof d.pid === 'number' && d.pid > 0) context.terminal = { pid: d.pid };
				const existing = records.get(id);
				if (!d.status && existing) continue;
				// A status written before the call started is an observation of that earlier moment.
				const observedAt = typeof d.observedAt === 'number' && d.observedAt > 0 ? Math.min(d.observedAt, startedAt) : startedAt;
				const ev: AgentEvent = {
					type: 'status.observed',
					agent,
					agentSessionId: d.agentSessionId,
					at: observedAt,
					status: d.status ?? 'idle',
					context,
				};
				if (d.waitingFor) (ev as { waitingFor?: string }).waitingFor = d.waitingFor;
				const rec = applyEvent(ev);
				if (rec && typeof d.startedAt === 'number' && d.startedAt > 0 && d.startedAt < rec.session.startedAt) {
					setRecord(id, { ...rec, session: { ...rec.session, startedAt: d.startedAt } });
				}
			}
			for (const [id, rec] of [...records]) {
				const s = rec.session;
				if (s.agent !== agent || s.phase === 'ended' || seen.has(id)) continue;
				if (rec.meta.lastStreamAt > startedAt) continue; // too new to be listed yet
				const n = (misses.get(id) ?? 0) + 1;
				misses.set(id, n);
				if (n < missesBeforeEnd) continue;
				const pid = s.terminal?.pid;
				let gone = s.discoveredOnly;
				if (!gone && typeof pid === 'number' && pid > 0) {
					try {
						gone = !(await isPidAlive(pid));
					} catch {
						gone = false;
					}
				}
				if (gone && running) {
					misses.delete(id);
					applyEvent({ type: 'session.ended', agent, agentSessionId: s.agentSessionId, at: now(), reason: 'gone' });
				}
			}
		}

		return {
			start(): void {
				schedule(300);
			},
			stop(): void {
				cancel();
			},
			/** Requests an early run, no sooner than the minimum gap after the last one. */
			soon(delay = 0): void {
				if (!enabled()) return;
				everyone = true;
				if (inFlight) {
					rerun = true;
					return;
				}
				const sinceLast = now() - lastEnd;
				schedule(Math.max(delay, discoverMinGapMs - sinceLast));
			},
			reschedule(): void {
				cancel();
				everyone = true;
				if (!inFlight) schedule(Math.min(settings.discoverIntervalMs, 1_000));
			},
			/**
			 * Called after every state change: when the required cadence went up (for example a
			 * dialog opened while the hub was in its 30 s idle sleep), the next run moves forward to
			 * that adapter's last run + the new interval. A lower cadence simply applies after the next run.
			 */
			cadenceChanged(): void {
				if (!enabled() || inFlight || lastEnd === -Infinity) return;
				schedule(Math.max(nextDue(), discoverMinGapMs - (now() - lastEnd)));
			},
			/** Delay the next run is (or would be) scheduled with: for tests and the monitor. */
			get nextRunIn(): number | null {
				return timer === null ? null : Math.max(0, timerAt - now());
			},
			forget(id: string): void {
				misses.delete(id);
			},
			run: runEveryone,
			get inFlight() {
				return inFlight;
			},
		};
	})();

	function refreshTerminalHealth(): void {
		const a = safeAvailable();
		if (a !== lastTerminalAvailable) {
			lastTerminalAvailable = a;
			markDirty();
		}
	}

	function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const t = timers.setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
			p.then(
				(v) => {
					timers.clearTimeout(t);
					resolve(v);
				},
				(e: unknown) => {
					timers.clearTimeout(t);
					reject(e instanceof Error ? e : new Error(String(e)));
				},
			);
		});
	}

	// -------------------------------------------------------------------------
	// Lifecycle
	// -------------------------------------------------------------------------

	// health.integrations: refreshed at start, every integrationRefreshMs (a status() is a few
	// file hashes), and immediately whenever status/install/uninstall is called on an adapter's
	// integration by anyone (the hub wraps those methods), so the plugin calls nothing on the hub.
	function setIntegrationStatus(id: string, status: HubHealth['integrations'][string]): void {
		if (integrations[id] === status) return;
		integrations[id] = status;
		markDirty();
	}

	const integrationStatus = new Map<string, () => Promise<{ status: HubHealth['integrations'][string] }>>();
	for (const a of adapters.values()) {
		const integ = a.integration;
		if (!integ) continue;
		const orig = { status: integ.status.bind(integ), install: integ.install.bind(integ), uninstall: integ.uninstall.bind(integ) };
		integrationStatus.set(a.id, orig.status);
		try {
			integ.status = async () => {
				const r = await orig.status();
				setIntegrationStatus(a.id, r.status);
				return r;
			};
			integ.install = async (o) => {
				const r = await orig.install(o);
				if (!o?.dryRun) setIntegrationStatus(a.id, r.status);
				return r;
			};
			integ.uninstall = async (o) => {
				const r = await orig.uninstall(o);
				if (!o?.dryRun) setIntegrationStatus(a.id, r.status);
				return r;
			};
		} catch {
			// A frozen integration object: the periodic refresh still keeps health current.
		}
	}

	let integrationRefresh: Promise<void> | null = null;
	let integrationTimer: unknown = null;
	const integrationRefreshMs = options.integrationRefreshMs ?? 10_000;

	function refreshIntegrations(): Promise<void> {
		if (integrationRefresh) return integrationRefresh;
		integrationRefresh = (async () => {
			try {
				for (const [id, status] of integrationStatus) {
					try {
						setIntegrationStatus(id, (await withTimeout(status(), 5_000)).status);
					} catch {
						setIntegrationStatus(id, 'unknown');
					}
				}
			} finally {
				integrationRefresh = null;
			}
		})();
		return integrationRefresh;
	}

	function scheduleIntegrationRefresh(): void {
		if (!running || integrationRefreshMs <= 0 || integrationStatus.size === 0) return;
		integrationTimer = timers.setTimeout(() => {
			integrationTimer = null;
			void refreshIntegrations().finally(scheduleIntegrationRefresh);
		}, integrationRefreshMs);
	}

	async function start(): Promise<void> {
		if (running) return;
		running = true;
		try {
			await terminal.start();
		} catch (err) {
			logger.warn('hub: terminal controller did not start', err instanceof Error ? err.message : String(err));
		}
		if (!options.noPipe) {
			pipe = createPipeServer({ path: pipePath, logger, onEnvelope: (e) => ingest(e) });
			pipe.onStateChange = () => markDirty();
			await pipe.start();
		}
		for (const id of integrationStatus.keys()) if (!(id in integrations)) integrations[id] = 'unknown';
		void refreshIntegrations();
		scheduleIntegrationRefresh();
		discovery.start();
		scheduleHousekeeping();
		refreshTerminalHealth();
		markDirty();
	}

	async function stop(): Promise<void> {
		if (!running) return;
		running = false;
		await voice.shutdown();
		discovery.stop();
		if (integrationTimer !== null) timers.clearTimeout(integrationTimer);
		integrationTimer = null;
		if (housekeepingTimer !== null) timers.clearTimeout(housekeepingTimer);
		housekeepingTimer = null;
		housekeepingAt = Infinity;
		if (pipe) await pipe.stop();
		try {
			await discovery.inFlight;
		} catch {
			/* ignore */
		}
		try {
			await terminal.stop();
		} catch {
			/* ignore */
		}
		markDirty();
		if (flushTimer !== null) timers.clearTimeout(flushTimer);
		flushTimer = null;
		flush();
	}

	function configure(patch: Partial<HubSettings>): void {
		const prev = settings;
		settings = mergeSettings(settings, patch);
		voice.configure(settings.voice);
		if (prev.discoverIntervalMs !== settings.discoverIntervalMs) discovery.reschedule();
		if (prev.turnCompleteAttentionMs !== settings.turnCompleteAttentionMs || prev.endedGraceMs !== settings.endedGraceMs) {
			housekeepingAt = -1; // force a reschedule
			scheduleHousekeeping();
		}
		markDirty();
	}

	return {
		start,
		stop,
		getSnapshot,
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		onActivity(listener) {
			activityListeners.add(listener);
			return () => {
				activityListeners.delete(listener);
			};
		},
		getActivity(sid, limit = 20) {
			const feed = feeds.get(sid) ?? [];
			const n = Math.max(0, Math.trunc(limit));
			return n === 0 ? [] : feed.slice(-n);
		},
		configure,
		select,
		selectRelative,
		selectNextAttention,
		acknowledge,
		resolveTarget,
		perform,
		openSession,
		ingest(envelope) {
			ingest(envelope);
		},
		dispatch(event) {
			applyEvent(event);
		},
		discoverNow() {
			return discovery.run();
		},
		get nextDiscoverIn() {
			return discovery.nextRunIn;
		},
		get settings() {
			return settings;
		},
	};
}

/** Creates the hub. `options` may include the HubInternalOptions extras. */
export function createHub(options: HubOptions): Hub {
	return createHubInternal(options as HubInternalOptions);
}
