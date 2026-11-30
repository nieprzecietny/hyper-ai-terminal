/**
 * Normalized agent events. An AgentAdapter turns raw, agent-specific input into these;
 * the hub's reducer is the only consumer and knows nothing about any particular agent.
 */
import type { AgentId, FollowUpQuestion, ModelInfo, TerminalRef, UsageInfo } from './session';

/** Facts about the session that may accompany any event. Present fields overwrite the session's. */
export interface SessionContextPatch {
	cwd?: string;
	/** Session name, when the agent has one. */
	title?: string;
	permissionMode?: string;
	model?: ModelInfo;
	terminal?: Partial<TerminalRef>;
}

export interface AgentEventBase {
	agent: AgentId;
	agentSessionId: string;
	at: number;
	/**
	 * True when the event comes from a sub-agent running inside the session. Such events update
	 * activity but must not resolve the main conversation's pending dialog or end its turn.
	 */
	fromSubagent?: boolean;
	/**
	 * Identity of the sub-agent when `fromSubagent` is true, if the agent reports one. A dialog
	 * opened by a sub-agent is resolved by that sub-agent's own activity (or by explicit
	 * resolution events), never by another sub-agent's.
	 */
	subagentId?: string;
	/** Identifies a blocking dialog and the tool completion that answers it, when the adapter can correlate them. */
	dialogId?: string;
	context?: SessionContextPatch;
}

export type AgentEvent = AgentEventBase &
	(
		| { type: 'session.started'; source?: 'startup' | 'resume' | 'clear' | 'compact' | 'fork' | 'discovered' }
		| { type: 'session.ended'; reason?: string }
		/** The user submitted a prompt: a turn starts. */
		| { type: 'prompt.submitted'; text?: string }
		| { type: 'tool.started'; tool: string; summary?: string; toolUseId?: string }
		| { type: 'tool.finished'; tool: string; ok: boolean; interrupted?: boolean; toolUseId?: string }
		/** A permission dialog opened. */
		| { type: 'permission.requested'; tool?: string; summary?: string; detail?: string; options?: string[] }
		/** The permission dialog was answered. */
		| { type: 'permission.resolved'; outcome: 'allowed' | 'denied' | 'unknown' }
		/** The agent asks the user something that is not a tool permission. */
		| {
				type: 'question.asked';
				kind: 'question' | 'plan' | 'elicitation' | 'other';
				tool?: string;
				summary?: string;
				detail?: string;
				options?: string[];
		  }
		| { type: 'question.answered' }
		| { type: 'followups.offered'; questions: FollowUpQuestion[] }
		| { type: 'followups.answered'; ids: string[] }
		/** The turn finished normally; the agent waits for the next prompt. */
		| { type: 'turn.completed'; lastMessage?: string }
		| { type: 'turn.failed'; error: string }
		/** The user interrupted the turn. */
		| { type: 'turn.interrupted' }
		| { type: 'subagent.started'; name?: string }
		| { type: 'subagent.stopped' }
		| { type: 'compact.started' }
		| { type: 'compact.finished' }
		| { type: 'usage.updated'; usage: UsageInfo }
		/**
		 * Coarse state observed by polling (adapter.discover). Used to reconcile: for example
		 * "idle" while the hub believes "working" means the turn was interrupted.
		 */
		| { type: 'status.observed'; status: 'busy' | 'waiting' | 'idle'; waitingFor?: string }
		/** Free-form notice for the activity feed. Does not change the phase. */
		| { type: 'notice'; message: string; title?: string }
		/**
		 * Only `context` changed (working directory, model, session name, ...). Does not change the
		 * phase and adds nothing to the activity feed.
		 */
		| { type: 'context.updated' }
	);

export type AgentEventType = AgentEvent['type'];
