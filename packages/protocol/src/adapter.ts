/**
 * The seam that keeps the system agent-agnostic. Two implementations exist (Claude Code, Codex).
 * Supporting another agent means implementing this interface and nothing else.
 * See docs/ARCHITECTURE.md section 11.
 */
import type { AgentEvent } from './events';
import type { SessionCommand } from './hub';
import type { KeyChord } from './keys';
import type { AgentId, Session } from './session';
import type { TerminalController, TerminalInput } from './terminal';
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

export interface NativeVoiceBinding {
	key: KeyChord;
	mode: 'hold' | 'tap';
	/** For toggle-based voice, distinguish an active call, the composer and an unrecognised screen. */
	screenState?(rows: readonly string[]): 'on' | 'off' | 'unknown';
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

	/** Operate a non-blocking picker. Check that the question is current before sending keys.
	 * Returns the selected option, when navigation exposes it on the terminal. */
	answerFollowUp?(command: SessionCommand, session: Session, terminal: TerminalController, isCurrent: () => boolean): Promise<{ id: string; selected?: string } | undefined>;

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

	/**
	 * Set when polling is the only way a new session of this agent is found (the agent reports
	 * nothing until its first prompt). The hub then calls `discover()` at its base interval even
	 * while every session of the agent is idle, instead of slowing down. `discover()` must be
	 * cheap for such an adapter.
	 */
	discoverSteadily?: boolean;

	/**
	 * The agent's own dictation, as driven by the "agent-native" voice provider (the hub types
	 * the agent's push-to-talk key into the session's console).
	 * - absent: the key and mode of the global voice settings apply (Claude Code).
	 * - an object: use this agent's key and mode. With screenState the key toggles voice
	 *   once per requested state change. The hub checks the screen before and after each press.
	 * - null: the agent has no dictation the hub can drive; starting it is refused with
	 *   `unsupported` instead of typing a key the agent would take as text.
	 * The other voice providers (Windows voice typing, hotkey) work with every agent.
	 */
	nativeVoice?: NativeVoiceBinding | null;

	integration?: AgentIntegration;
}
