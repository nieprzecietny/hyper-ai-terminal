/**
 * The seam that keeps the system agent-agnostic. One implementation exists (Claude Code).
 * Supporting another agent means implementing this interface and nothing else.
 * See docs/ARCHITECTURE.md section 11.
 */
import type { AgentEvent } from './events';
import type { SessionCommand } from './hub';
import type { AgentId, Session } from './session';
import type { TerminalInput } from './terminal';
import type { IngestEnvelope } from './wire';

/** A live session found by polling the agent. */
export interface DiscoveredSession {
	agentSessionId: string;
	pid?: number;
	cwd?: string;
	/** Session name. */
	title?: string;
	status?: 'busy' | 'waiting' | 'idle';
	/** Agent's own description of what it waits for, when status is "waiting". */
	waitingFor?: string;
	startedAt?: number;
	/** False for sessions that are not interactive terminals (they are ignored). */
	interactive?: boolean;
	/**
	 * Epoch ms at which `status` was last known to change, when the source reports it. The hub
	 * treats the observation as made at min(observedAt, start of the discover call), so a status
	 * written before a newer hook event cannot override that event.
	 */
	observedAt?: number;
}

export interface IntegrationReport {
	status: 'installed' | 'missing' | 'outdated' | 'unknown';
	/** Human-readable lines describing what is installed where, or what was changed. */
	details: string[];
}

/** Installs the agent-side hooks. Every operation is idempotent and reversible. */
export interface AgentIntegration {
	status(): Promise<IntegrationReport>;
	install(options?: { dryRun?: boolean }): Promise<IntegrationReport>;
	uninstall(options?: { dryRun?: boolean }): Promise<IntegrationReport>;
}

export interface AgentAdapter {
	readonly id: AgentId;
	readonly displayName: string;

	/**
	 * Turns one raw envelope from the emitter into zero or more normalized events.
	 * Must never throw on malformed input: return [] instead.
	 */
	normalize(envelope: IngestEnvelope): AgentEvent[];

	/**
	 * Translates a semantic command into terminal input for this agent's interface.
	 * Returns null when the agent has no equivalent. Commands the hub handles itself
	 * ("focus", "voice") are never passed in.
	 */
	encodeCommand(command: SessionCommand, session: Session): TerminalInput[] | null;

	/**
	 * Optional. Events that follow from a command once `encodeCommand`'s input was delivered,
	 * applied by the hub immediately (optimistically). Use it for effects the agent does not
	 * report itself; for example Claude Code fires no hook when a dialog is declined with Esc,
	 * which also ends the turn. `discover()` later confirms or repairs the state.
	 * `at` is the hub's clock at delivery. Must not throw; return [] when nothing follows.
	 */
	commandEffects?(command: SessionCommand, session: Session, at: number): AgentEvent[];

	/** Lists live sessions. Slow (may spawn a process): the hub calls it sparingly and never concurrently. */
	discover?(): Promise<DiscoveredSession[]>;

	integration?: AgentIntegration;
}
