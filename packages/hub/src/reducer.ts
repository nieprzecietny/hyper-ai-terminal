/**
 * The agent-agnostic session reducer (docs/ARCHITECTURE.md section 6).
 * Pure: (record, event) -> record. Never mutates its inputs; returns the same object when
 * nothing changed so that the hub can skip publishing.
 */
import type { ActivityEntry, AgentEvent, Attention, AttentionReason, Session, SessionContextPatch, SessionPhase } from '@hat/protocol';
import { sessionId } from '@hat/protocol';
import { baseName, LIMITS, short } from './text';

/** Who owns a pending dialog: null for the main conversation, otherwise a sub-agent id ("?" when unknown). */
type Owner = string | null;

export interface SessionMeta {
	/** Session name reported by the agent, if any. */
	agentTitle?: string;
	pendingOwner: Owner;
	/** Time of the last event that came from the agent's own event stream (not from polling). */
	lastStreamAt: number;
	/** When the session ended (for removal after the grace period). */
	endedAt: number | null;
	/** A compaction started while no turn was running. */
	compactingFromIdle: boolean;
	/** Background hooks can deliver a reply or the turn end before its question offer. */
	answeredFollowUps?: string[];
	followUpsClosedAt?: number;
}

export interface SessionRecord {
	session: Session;
	meta: SessionMeta;
}

export type ActivityDraft = Omit<ActivityEntry, 'id' | 'sessionId'>;

export interface ReduceResult {
	record: SessionRecord | undefined;
	activity: ActivityDraft[];
}

const AWAITING: ReadonlySet<SessionPhase> = new Set(['awaiting_permission', 'awaiting_answer']);

function isAwaitingPhase(phase: SessionPhase): boolean {
	return AWAITING.has(phase);
}

/** Copy-on-write helper for Session and SessionMeta. */
class Draft {
	session: Session;
	meta: SessionMeta;
	private sessionCopied = false;
	private metaCopied = false;
	constructor(private readonly base: SessionRecord) {
		this.session = base.session;
		this.meta = base.meta;
	}
	set<K extends keyof Session>(key: K, value: Session[K]): void {
		if (this.session[key] === value) return;
		if (!this.sessionCopied) {
			this.session = { ...this.session };
			this.sessionCopied = true;
		}
		this.session[key] = value;
	}
	setMeta<K extends keyof SessionMeta>(key: K, value: SessionMeta[K]): void {
		if (this.meta[key] === value) return;
		if (!this.metaCopied) {
			this.meta = { ...this.meta };
			this.metaCopied = true;
		}
		this.meta[key] = value;
	}
	phase(phase: SessionPhase, at: number): void {
		if (this.session.phase === phase) return;
		this.set('phase', phase);
		this.set('phaseSince', at);
	}
	attention(reason: AttentionReason | null, at: number, blocking = false): void {
		if (reason === null) {
			this.set('attention', null);
			return;
		}
		const a: Attention = { reason, since: at, blocking, acknowledged: false };
		this.set('attention', a);
	}
	get changed(): boolean {
		return this.sessionCopied || this.metaCopied;
	}
	get sessionChanged(): boolean {
		return this.sessionCopied;
	}
	result(): SessionRecord {
		return this.changed ? { session: this.session, meta: this.meta } : this.base;
	}
}

export function createRecord(event: AgentEvent, at: number, phase: SessionPhase, discoveredOnly: boolean): SessionRecord {
	const session: Session = {
		id: sessionId(event.agent, event.agentSessionId),
		agent: event.agent,
		agentSessionId: event.agentSessionId,
		title: event.agentSessionId.slice(0, 8),
		projectName: '',
		cwd: '',
		phase,
		phaseSince: at,
		attention: null,
		activity: null,
		pending: null,
		subagents: 0,
		turnStartedAt: null,
		turnToolCalls: 0,
		terminal: null,
		startedAt: at,
		updatedAt: at,
		discoveredOnly,
	};
	return {
		session,
		meta: { pendingOwner: null, lastStreamAt: discoveredOnly ? 0 : at, endedAt: null, compactingFromIdle: false },
	};
}

function applyContext(d: Draft, ctx: SessionContextPatch | undefined): void {
	if (!ctx) return;
	if (typeof ctx.cwd === 'string' && ctx.cwd !== '') {
		d.set('cwd', ctx.cwd);
		d.set('projectName', short(baseName(ctx.cwd), LIMITS.title) ?? '');
	}
	if (typeof ctx.title === 'string') {
		const t = short(ctx.title, LIMITS.title);
		if (t) d.setMeta('agentTitle', t);
	}
	if (typeof ctx.permissionMode === 'string' && ctx.permissionMode !== '') d.set('permissionMode', ctx.permissionMode);
	if (ctx.model && (ctx.model.id || ctx.model.displayName)) {
		const prev = d.session.model ?? {};
		const next = {
			...prev,
			...(ctx.model.id ? { id: ctx.model.id } : {}),
			...(ctx.model.displayName ? { displayName: ctx.model.displayName } : {}),
		};
		if (next.id !== prev.id || next.displayName !== prev.displayName) d.set('model', next);
	}
	if (ctx.terminal) {
		const prev = d.session.terminal;
		const pid = typeof ctx.terminal.pid === 'number' && ctx.terminal.pid > 0 ? ctx.terminal.pid : prev?.pid;
		const wtSession = ctx.terminal.wtSession ?? prev?.wtSession;
		const kind = ctx.terminal.kind ?? (wtSession ? 'windows-terminal' : (prev?.kind ?? 'unknown'));
		if (!prev || prev.pid !== pid || prev.wtSession !== wtSession || prev.kind !== kind) {
			const next: Session['terminal'] = { kind };
			if (pid !== undefined) next.pid = pid;
			if (wtSession !== undefined) next.wtSession = wtSession;
			d.set('terminal', next);
		}
	}
	const title = d.meta.agentTitle || d.session.projectName || d.session.agentSessionId.slice(0, 8);
	d.set('title', title);
}

function ownerOf(event: AgentEvent): Owner {
	return event.fromSubagent ? (event.subagentId ?? '?') : null;
}

/** Whether an event from `owner` may resolve a dialog owned by `pendingOwner` through tool activity. */
function toolActivityResolves(pendingOwner: Owner, owner: Owner): boolean {
	if (pendingOwner === null) return owner === null;
	if (owner === null) return false;
	return owner === pendingOwner || owner === '?' || pendingOwner === '?';
}

/** Whether an explicit resolution event (permission.resolved, question.answered) from `owner` may resolve. */
function explicitResolves(pendingOwner: Owner, owner: Owner): boolean {
	if (owner === null) return true;
	return toolActivityResolves(pendingOwner, owner);
}

function resolvePending(d: Draft, at: number): void {
	d.set('pending', null);
	d.setMeta('pendingOwner', null);
	if (d.session.attention && (d.session.attention.reason === 'permission' || d.session.attention.reason === 'question')) {
		d.attention(null, at);
	}
	d.phase('working', at);
}

function startTurnIfIdle(d: Draft, at: number): void {
	const p = d.session.phase;
	if (p === 'idle' || p === 'starting' || p === 'error') {
		d.phase('working', at);
		if (d.session.turnStartedAt === null || p !== 'starting') {
			d.set('turnStartedAt', at);
			d.set('turnToolCalls', 0);
		}
		if (d.session.attention && !d.session.attention.blocking) d.attention(null, at);
		d.set('lastError', undefined);
	}
}

function label(tool: string | undefined, summary: string | undefined): string {
	return [tool, summary].filter((x) => x && x !== '').join(': ') || 'tool';
}

/**
 * Applies one event. `now` is used when the event carries no usable timestamp.
 * Events for unknown sessions create the session (except session.ended).
 */
export function reduceSession(prev: SessionRecord | undefined, event: AgentEvent, now: number): ReduceResult {
	const at = typeof event.at === 'number' && Number.isFinite(event.at) ? event.at : now;
	const activity: ActivityDraft[] = [];
	const entry = (tone: ActivityDraft['tone'], text: string, detail?: string): void => {
		const e: ActivityDraft = { at, tone, text: short(text, LIMITS.summary) ?? '' };
		if (detail) e.detail = detail;
		activity.push(e);
	};

	let base = prev;
	if (!base) {
		if (event.type === 'session.ended') return { record: undefined, activity };
		if (event.type === 'status.observed') {
			// Start idle and let reconcile() apply the observed status (pending, attention, turn).
			base = createRecord(event, at, 'idle', true);
		} else if (event.type === 'session.started') {
			base = createRecord(event, at, 'starting', false);
			entry('info', event.source === 'resume' ? 'Session resumed' : 'Session started');
		} else {
			// The hub started in the middle of a session: assume nothing is running, then apply.
			base = createRecord(event, at, 'idle', false);
		}
	}

	const d = new Draft(base);
	const s = (): Session => d.session;
	applyContext(d, event.context);

	const owner = ownerOf(event);
	const main = owner === null;
	// Status line refreshes and notices say nothing about the phase; they must not make polled
	// observations look stale (a status line on a refresh interval would block interrupt repair).
	if (event.type !== 'status.observed' && event.type !== 'usage.updated' && event.type !== 'notice' && event.type !== 'context.updated') {
		d.setMeta('lastStreamAt', Math.max(d.meta.lastStreamAt, at));
		if (s().discoveredOnly) d.set('discoveredOnly', false);
	}

	if (s().phase === 'ended' && event.type !== 'session.started') {
		// Ended sessions only accept context; nothing else moves them.
		if (d.sessionChanged) d.set('updatedAt', at);
		return { record: d.result(), activity: [] };
	}

	switch (event.type) {
		case 'session.started': {
			if (prev && prev.session.phase === 'ended') {
				d.phase('starting', at);
				d.attention(null, at);
				d.setMeta('endedAt', null);
				d.set('subagents', 0);
				entry('info', 'Session restarted');
			}
			d.set('discoveredOnly', false);
			break;
		}
		case 'session.ended': {
			d.phase('ended', at);
			d.attention(null, at);
			d.set('pending', null);
			d.set('activity', null);
			d.set('subagents', 0);
			d.setMeta('pendingOwner', null);
			d.setMeta('endedAt', at);
			entry('info', event.reason ? `Session ended (${event.reason})` : 'Session ended');
			break;
		}
		case 'prompt.submitted': {
			if (!main) break;
			d.phase('working', at);
			d.set('turnStartedAt', at);
			d.set('turnToolCalls', 0);
			const text = short(event.text, LIMITS.prompt);
			if (text !== undefined) d.set('lastPrompt', text);
			d.attention(null, at);
			d.set('pending', null);
			d.setMeta('pendingOwner', null);
			d.set('activity', { kind: 'thinking', since: at });
			d.set('lastError', undefined);
			entry('info', text ? `Prompt: ${text}` : 'Prompt submitted');
			break;
		}
		case 'tool.started': {
			const summary = short(event.summary, LIMITS.summary);
			const tool = short(event.tool, 40) ?? 'tool';
			d.set('turnToolCalls', s().turnToolCalls + 1);
			// Hooks run as separate processes and may arrive out of order: an event emitted before
			// the current phase began (for example the PreToolUse that preceded a dialog) must not
			// resolve that dialog or restart a finished turn.
			if (at < s().phaseSince) {
				entry('tool', (main ? '' : '↳ ') + label(tool, summary));
				break;
			}
			if (isAwaitingPhase(s().phase)) {
				if (!s().pending?.dialogId && toolActivityResolves(d.meta.pendingOwner, owner)) resolvePending(d, at);
			} else if (main) {
				startTurnIfIdle(d, at);
			}
			if (s().phase !== 'idle' && s().phase !== 'starting' && s().phase !== 'error') {
				const act: Session['activity'] = main
					? { kind: 'tool', tool, since: at }
					: { kind: 'subagent', tool, since: at };
				if (summary) act.summary = summary;
				d.set('activity', act);
			}
			entry('tool', (main ? '' : '↳ ') + label(tool, summary));
			break;
		}
		case 'tool.finished': {
			if (at < s().phaseSince) {
				if (!event.ok) entry('error', `${short(event.tool, 40) ?? 'tool'} ${event.interrupted ? 'interrupted' : 'failed'}`);
				break;
			}
			const dialogId = s().pending?.dialogId;
			if (isAwaitingPhase(s().phase) && (!dialogId || dialogId === event.dialogId) && toolActivityResolves(d.meta.pendingOwner, owner)) resolvePending(d, at);
			if (main && s().phase === 'working' && s().activity?.kind !== 'compacting') {
				d.set('activity', { kind: 'thinking', since: at });
			}
			if (!event.ok) entry('error', `${short(event.tool, 40) ?? 'tool'} ${event.interrupted ? 'interrupted' : 'failed'}`);
			break;
		}
		case 'permission.requested': {
			const tool = short(event.tool, 40);
			const summary = short(event.summary, LIMITS.summary);
			const p = s().pending;
			if (s().phase === 'awaiting_permission' && p && p.kind === 'permission' && p.dialogId === event.dialogId && (p.tool === tool || !tool || !p.tool)) {
				// Same dialog reported twice (hook and notification, or a re-send): merge.
				const merged = { ...p };
				if (tool) merged.tool = tool;
				if (summary) merged.summary = summary;
				if (event.detail) merged.detail = event.detail;
				if (event.options) merged.options = event.options;
				d.set('pending', merged);
				break;
			}
			const pending: Session['pending'] = { kind: 'permission', since: at };
			if (event.dialogId) pending.dialogId = event.dialogId;
			if (tool) pending.tool = tool;
			if (summary) pending.summary = summary;
			if (event.detail) pending.detail = event.detail;
			if (event.options && event.options.length > 0) pending.options = event.options;
			d.set('pending', pending);
			d.setMeta('pendingOwner', owner);
			d.phase('awaiting_permission', at);
			if (s().turnStartedAt === null) d.set('turnStartedAt', at);
			d.attention('permission', at, true);
			entry('attention', `Permission: ${label(tool, summary)}`, event.detail);
			break;
		}
		case 'permission.resolved': {
			if (s().phase === 'awaiting_permission' && explicitResolves(d.meta.pendingOwner, owner)) {
				resolvePending(d, at);
				if (event.outcome === 'denied') entry('info', 'Permission denied');
			} else if (event.outcome === 'denied') {
				entry('info', 'Permission denied');
			}
			break;
		}
		case 'question.asked': {
			const tool = short(event.tool, 40);
			const summary = short(event.summary, LIMITS.summary);
			const p = s().pending;
			if (s().phase === 'awaiting_answer' && p && p.kind === event.kind && p.tool === tool && p.dialogId === event.dialogId) {
				const merged = { ...p };
				if (summary) merged.summary = summary;
				if (event.detail) merged.detail = event.detail;
				if (event.options && event.options.length > 0) merged.options = event.options;
				d.set('pending', merged);
				break;
			}
			const pending: Session['pending'] = { kind: event.kind, since: at };
			if (event.dialogId) pending.dialogId = event.dialogId;
			if (tool) pending.tool = tool;
			if (summary) pending.summary = summary;
			if (event.detail) pending.detail = event.detail;
			if (event.options && event.options.length > 0) pending.options = event.options;
			d.set('pending', pending);
			d.setMeta('pendingOwner', owner);
			d.phase('awaiting_answer', at);
			if (s().turnStartedAt === null) d.set('turnStartedAt', at);
			d.attention('question', at, true);
			const what = event.kind === 'plan' ? 'Plan approval' : event.kind === 'elicitation' ? 'Input requested' : 'Question';
			entry('attention', summary ? `${what}: ${summary}` : what, event.detail);
			break;
		}
		case 'question.answered': {
			if (s().phase === 'awaiting_answer' && (!event.dialogId || event.dialogId === s().pending?.dialogId) && explicitResolves(d.meta.pendingOwner, owner)) resolvePending(d, at);
			break;
		}
		case 'followups.offered': {
			// A delayed background hook can arrive after this turn has already closed.
			if (at <= (d.meta.followUpsClosedAt ?? -Infinity)) break;
			const queued = s().followUpQuestions ?? [];
			const known = new Set([...queued.map((q) => q.id), ...(d.meta.answeredFollowUps ?? [])]);
			const added = event.questions.filter((q) => !known.has(q.id));
			if (added.length) {
				startTurnIfIdle(d, at);
				d.set('followUpQuestions', [...queued, ...added].sort((a, b) => a.since - b.since).slice(0, 64));
			}
			break;
		}
		case 'followups.answered': {
			d.setMeta('answeredFollowUps', [...new Set([...(d.meta.answeredFollowUps ?? []), ...event.ids])].slice(-64));
			const queued = s().followUpQuestions ?? [];
			const remaining = queued.filter((q) => !event.ids.includes(q.id));
			if (remaining.length !== queued.length) d.set('followUpQuestions', remaining.length ? remaining : undefined);
			break;
		}
		case 'turn.completed': {
			if (!main) break;
			d.phase('idle', at);
			d.set('pending', null);
			d.setMeta('pendingOwner', null);
			d.set('activity', null);
			d.setMeta('compactingFromIdle', false);
			const msg = short(event.lastMessage, LIMITS.message);
			if (msg !== undefined) d.set('lastMessage', msg);
			d.attention('turn_complete', at, false);
			entry('success', 'Turn complete', msg);
			break;
		}
		case 'turn.failed': {
			if (!main) break;
			const err = short(event.error, LIMITS.error) ?? 'Turn failed';
			d.phase('error', at);
			d.set('lastError', err);
			d.set('pending', null);
			d.setMeta('pendingOwner', null);
			d.set('activity', null);
			d.attention('error', at, false);
			entry('error', `Error: ${err}`);
			break;
		}
		case 'turn.interrupted': {
			if (!main) break;
			if (s().phase === 'idle' && !s().pending) break;
			d.phase('idle', at);
			d.set('pending', null);
			d.setMeta('pendingOwner', null);
			d.set('activity', null);
			if (s().attention?.blocking) d.attention(null, at);
			entry('info', 'Interrupted');
			break;
		}
		case 'subagent.started': {
			d.set('subagents', s().subagents + 1);
			const name = short(event.name, 40);
			if (s().phase === 'working') {
				const act: Session['activity'] = { kind: 'subagent', since: at };
				if (name) act.summary = name;
				d.set('activity', act);
			}
			entry('info', name ? `Sub-agent started: ${name}` : 'Sub-agent started');
			break;
		}
		case 'subagent.stopped': {
			if (s().subagents === 0) break;
			d.set('subagents', s().subagents - 1);
			entry('info', 'Sub-agent finished');
			break;
		}
		case 'compact.started': {
			if (s().phase === 'idle' || s().phase === 'starting' || s().phase === 'error') {
				d.phase('working', at);
				d.setMeta('compactingFromIdle', true);
			}
			d.set('activity', { kind: 'compacting', since: at });
			entry('info', 'Compacting');
			break;
		}
		case 'compact.finished': {
			if (d.meta.compactingFromIdle) {
				d.setMeta('compactingFromIdle', false);
				if (s().phase === 'working') {
					d.phase('idle', at);
					d.set('activity', null);
				}
			} else if (s().activity?.kind === 'compacting') {
				d.set('activity', s().phase === 'working' ? { kind: 'thinking', since: at } : null);
			}
			entry('info', 'Compacted');
			break;
		}
		case 'usage.updated': {
			const prevUsage = s().usage;
			const next = { ...(prevUsage ?? {}), ...event.usage };
			const same =
				prevUsage !== undefined &&
				(Object.keys(next) as (keyof typeof next)[]).every((k) => k === 'at' || next[k] === prevUsage[k]);
			if (!same) d.set('usage', next);
			break;
		}
		case 'notice': {
			const text = short(event.message, LIMITS.summary);
			if (text) entry('info', event.title ? `${short(event.title, 30)}: ${text}` : text);
			break;
		}
		case 'status.observed': {
			reconcile(d, event, at, entry);
			break;
		}
		case 'context.updated':
			// The context patch was applied above; nothing else changes.
			break;
	}

	if (main && ['turn.completed', 'turn.interrupted', 'turn.failed', 'session.ended'].includes(event.type)) {
		d.setMeta('followUpsClosedAt', Math.max(d.meta.followUpsClosedAt ?? -Infinity, at));
		d.set('followUpQuestions', undefined);
	}
	if (d.sessionChanged) d.set('updatedAt', at);
	return { record: d.result(), activity };
}

function waitingKind(waitingFor: string | undefined): 'permission' | 'other' {
	const w = (waitingFor ?? '').toLowerCase();
	if (w === '' || w.includes('permission') || w.includes('sandbox') || w.includes('worker')) return 'permission';
	return 'other';
}

/**
 * Reconciles with coarse state observed by polling. Observations are taken at `at` (the start of
 * the poll); anything the event stream said after that wins.
 */
function reconcile(
	d: Draft,
	event: Extract<AgentEvent, { type: 'status.observed' }>,
	at: number,
	entry: (tone: ActivityDraft['tone'], text: string, detail?: string) => void,
): void {
	const s = d.session;
	if (d.meta.lastStreamAt > at) return; // stale: the stream reported something newer
	const phase = s.phase;
	const awaiting = isAwaitingPhase(phase);

	switch (event.status) {
		case 'busy': {
			if (awaiting) {
				resolvePending(d, at);
				d.set('activity', { kind: 'thinking', since: at });
				entry('info', 'Dialog answered');
			} else if (phase === 'idle' || phase === 'starting' || phase === 'error') {
				startTurnIfIdle(d, at);
				d.set('activity', { kind: 'thinking', since: at });
				entry('info', 'Working');
			}
			break;
		}
		case 'waiting': {
			if (awaiting) break;
			const kind = waitingKind(event.waitingFor);
			const summary = short(event.waitingFor, LIMITS.summary);
			const pending: Session['pending'] = { kind: kind === 'permission' ? 'permission' : 'other', since: at };
			if (summary) pending.summary = summary;
			d.set('pending', pending);
			d.setMeta('pendingOwner', null);
			d.phase(kind === 'permission' ? 'awaiting_permission' : 'awaiting_answer', at);
			d.set('activity', null);
			d.attention(kind === 'permission' ? 'permission' : 'question', at, true);
			entry('attention', summary ? `Waiting: ${summary}` : 'Waiting for you');
			break;
		}
		case 'idle': {
			if (phase !== 'working' && !awaiting) break;
			const wasWorking = phase === 'working';
			d.phase('idle', at);
			d.set('pending', null);
			d.setMeta('pendingOwner', null);
			d.set('activity', null);
			d.setMeta('compactingFromIdle', false);
			if (s.discoveredOnly && wasWorking) {
				// No event stream: polling is the only way to learn that a turn finished.
				d.attention('turn_complete', at, false);
				entry('success', 'Turn complete');
			} else {
				if (d.session.attention?.blocking) d.attention(null, at);
				entry('info', awaiting ? 'Dialog closed' : 'Stopped');
			}
			break;
		}
	}
}
