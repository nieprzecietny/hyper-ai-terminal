/**
 * The agent-agnostic session model. The hub owns these objects; snapshots are immutable.
 * All timestamps are epoch milliseconds.
 */

/** Identifies an agent integration, e.g. "claude-code" or "codex". */
export type AgentId = string;
export const AGENT_CLAUDE_CODE: AgentId = 'claude-code';
export const AGENT_CODEX: AgentId = 'codex';

export type SessionPhase =
	/** Seen, but no prompt has been submitted yet. */
	| 'starting'
	/** Waiting for the next prompt. Nothing is running. */
	| 'idle'
	/** The model or a tool is running. */
	| 'working'
	/** A permission dialog is open: the agent cannot continue until it is answered. */
	| 'awaiting_permission'
	/** The agent asked a question, wants a plan approved, or shows another dialog. */
	| 'awaiting_answer'
	/** The last turn failed (rate limit, API error, ...). */
	| 'error'
	/** The session ended. Kept for a grace period, then removed. */
	| 'ended';

export type AttentionReason = 'permission' | 'question' | 'turn_complete' | 'error';

export interface Attention {
	reason: AttentionReason;
	since: number;
	/** True when the agent cannot continue until the user responds. Blocking attention animates until resolved. */
	blocking: boolean;
	/** The user has seen it. Non-blocking attention stops animating once acknowledged. */
	acknowledged: boolean;
}

export interface ModelInfo {
	id?: string;
	displayName?: string;
}

/** What the session is doing right now. */
export interface Activity {
	kind: 'thinking' | 'tool' | 'subagent' | 'compacting';
	/** Tool name when kind is "tool", e.g. "Bash". */
	tool?: string;
	/** One short line, e.g. the command or file name. Untrusted text. */
	summary?: string;
	since: number;
}

/** The dialog the user has to answer. */
export interface PendingInteraction {
	kind: 'permission' | 'question' | 'plan' | 'elicitation' | 'other';
	/** For agent-correlated dialogs, only the matching completion clears this request. */
	dialogId?: string;
	tool?: string;
	/** One short line. Untrusted text. */
	summary?: string;
	/** Longer text, e.g. the full command or the question. Untrusted text. */
	detail?: string;
	/** Option labels when known (e.g. a multiple-choice question). Untrusted text. */
	options?: string[];
	since: number;
}

/** A question the agent can leave open while tools and the turn continue. */
export interface FollowUpQuestion extends PendingInteraction {
	kind: 'question';
	id: string;
	selectedOption?: string;
}

export interface UsageInfo {
	/** 0..100 */
	contextUsedPct?: number;
	contextWindowSize?: number;
	costUsd?: number;
	linesAdded?: number;
	linesRemoved?: number;
	/** 0..100 */
	rateLimitFiveHourPct?: number;
	rateLimitFiveHourResetsAt?: number;
	/** 0..100 */
	rateLimitSevenDayPct?: number;
	at: number;
}

/** Where the session lives. `pid` is the anchor for all terminal operations. */
export interface TerminalRef {
	kind: 'windows-terminal' | 'unknown';
	/** Process id of the agent process, which is attached to the session's console. */
	pid?: number;
	/** WT_SESSION of the pane (a GUID), when known. */
	wtSession?: string;
}

export interface Session {
	/** Hub-unique id: `${agent}:${agentSessionId}`. */
	id: string;
	agent: AgentId;
	agentSessionId: string;
	/** Display name: the session name when the agent has one, otherwise the project name. Untrusted text. */
	title: string;
	/** Last path segment of the working directory. Untrusted text. */
	projectName: string;
	cwd: string;

	phase: SessionPhase;
	phaseSince: number;
	attention: Attention | null;
	activity: Activity | null;
	pending: PendingInteraction | null;
	followUpQuestions?: readonly FollowUpQuestion[];
	activeFollowUpId?: string;

	/** Agent-specific permission mode, e.g. "default", "acceptEdits", "plan", "auto". */
	permissionMode?: string;
	model?: ModelInfo;
	usage?: UsageInfo;
	/** Number of sub-agents currently running inside the session. */
	subagents: number;

	/** Start of the current (or last) turn; null before the first prompt. */
	turnStartedAt: number | null;
	/** Tool calls in the current (or last) turn. */
	turnToolCalls: number;
	/** Truncated last prompt. Untrusted text. */
	lastPrompt?: string;
	/** Truncated last assistant message. Untrusted text. */
	lastMessage?: string;
	/** Error text when phase is "error". Untrusted text. */
	lastError?: string;

	terminal: TerminalRef | null;

	startedAt: number;
	updatedAt: number;
	/** True when the session was only discovered by polling: no event stream, coarse state. */
	discoveredOnly: boolean;
}

export function sessionId(agent: AgentId, agentSessionId: string): string {
	return `${agent}:${agentSessionId}`;
}

/** True when the session currently demands the user's attention with an animation. */
export function needsAttention(session: Session): boolean {
	const a = session.attention;
	return a !== null && (a.blocking || !a.acknowledged);
}

/** True for the phases in which a dialog is open. */
export function isAwaiting(session: Session): boolean {
	return session.phase === 'awaiting_permission' || session.phase === 'awaiting_answer';
}

export function currentFollowUp(session: Session): FollowUpQuestion | undefined {
	const questions = session.followUpQuestions;
	return questions?.find((q) => q.id === session.activeFollowUpId) ?? questions?.[0];
}

/** Present only while this picker is the interaction displayed for the session. */
export function displayedFollowUp(session: Session | null | undefined): FollowUpQuestion | undefined {
	const pending = session?.pending;
	if (!pending || session?.phase !== 'awaiting_answer' || !('id' in pending)) return undefined;
	return session.followUpQuestions?.find((q) => q.id === pending.id);
}
