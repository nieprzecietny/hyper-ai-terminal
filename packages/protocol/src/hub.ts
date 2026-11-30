/**
 * The hub: single source of truth for sessions, selection and commands.
 * It runs inside the Stream Deck plugin process. Implemented by @hat/hub.
 */
import type { AgentAdapter } from './adapter';
import type { AgentEvent } from './events';
import type { KeyChord } from './keys';
import type { Logger } from './logger';
import type { AgentId, Session } from './session';
import type { TerminalController } from './terminal';
import type { IngestEnvelope } from './wire';

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** Which session an action acts on. */
export type TargetSpec =
	| { kind: 'selected' }
	/** Head of the attention queue; falls back to the selected session. */
	| { kind: 'attention' }
	/** 0-based index into snapshot.sessions. */
	| { kind: 'slot'; index: number }
	| { kind: 'session'; id: string };

export type SessionCommand =
	/** Bring the session's terminal window and tab to the foreground. */
	| { type: 'focus' }
	/** Accept the pending dialog. scope "session": allow for the rest of the session when offered. */
	| { type: 'approve'; scope?: 'once' | 'session' }
	| { type: 'deny' }
	/** Interrupt the running turn. */
	| { type: 'interrupt' }
	/** Enter, in whatever dialog or menu is open. */
	| { type: 'confirm' }
	/** Open the pending non-blocking question picker without submitting an answer. */
	| { type: 'openFollowUp' }
	/** Esc, in whatever dialog or menu is open. */
	| { type: 'cancel' }
	| { type: 'navigate'; direction: 'up' | 'down' | 'left' | 'right'; count?: number }
	| { type: 'cycleMode' }
	| { type: 'scroll'; direction: 'up' | 'down'; amount: 'line' | 'page' | 'end' }
	| { type: 'toggleTranscript' }
	/** Type text into the prompt; submit presses Enter afterwards. */
	| { type: 'sendText'; text: string; submit: boolean }
	| { type: 'sendKeys'; keys: KeyChord[] }
	| { type: 'voice'; action: 'start' | 'stop' | 'toggle' };

export type CommandFailure =
	| 'no-session' // the target resolved to nothing
	| 'no-terminal' // the session's terminal is unknown
	| 'wrong-phase' // the command does not apply to the session's current phase
	| 'unsupported' // the agent has no equivalent
	| 'unavailable' // the terminal bridge is not running
	| 'failed';

export interface CommandResult {
	ok: boolean;
	reason?: CommandFailure;
	message?: string;
	/**
	 * The session the target resolved to. Set whenever the target resolved to a session, also
	 * when the command failed (for example "wrong-phase" or "no-terminal"); absent only for
	 * "no-session" and for commands without a target (openSession).
	 */
	sessionId?: string;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export type VoiceProviderId =
	/** The agent's own dictation, driven by injecting its push-to-talk key into the session's console. */
	| 'agent-native'
	/** Windows voice typing (Win+H) in the focused terminal. */
	| 'windows-voice-typing'
	/** A configurable global hotkey, for third-party dictation tools. */
	| 'hotkey';

export interface VoiceSettings {
	provider: VoiceProviderId;
	/** agent-native: the key bound to the agent's push-to-talk. */
	nativeKey: KeyChord;
	/** agent-native: "hold" repeats the key while talking, "tap" presses it once to start and once to stop. */
	nativeMode: 'hold' | 'tap';
	/** hotkey provider: the global chord. */
	hotkey: KeyChord;
	hotkeyMode: 'hold' | 'tap';
}

export interface NewSessionSettings {
	/** Command line that starts the agent, e.g. "claude". */
	command: string;
	/** Working directory; null: the terminal's default. */
	cwd: string | null;
	placement: 'tab' | 'window';
	/** Windows Terminal profile name; null: the default profile. */
	profile: string | null;
}

export interface HubSettings {
	voice: VoiceSettings;
	newSession: NewSessionSettings;
	/** How long a finished turn keeps demanding attention before it calms down by itself. 0: until acknowledged. */
	turnCompleteAttentionMs: number;
	/** Select a session automatically when it starts blocking and the current selection needs nothing. */
	selectFollowsAttention: boolean;
	/** How long an ended session stays visible. */
	endedGraceMs: number;
	/** Interval of adapter.discover() reconciliation. 0 disables it. */
	discoverIntervalMs: number;
}

export const DEFAULT_HUB_SETTINGS: HubSettings = {
	voice: {
		provider: 'agent-native',
		nativeKey: 'space',
		nativeMode: 'hold',
		hotkey: 'win+h',
		hotkeyMode: 'tap',
	},
	newSession: { command: 'claude', cwd: null, placement: 'tab', profile: null },
	turnCompleteAttentionMs: 30_000,
	selectFollowsAttention: false,
	endedGraceMs: 8_000,
	discoverIntervalMs: 5_000,
};

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export interface VoiceState {
	active: boolean;
	sessionId: string | null;
	since: number | null;
	provider: VoiceProviderId;
}

export interface HubHealth {
	/** The named pipe that receives agent events. */
	ingest: 'listening' | 'stopped' | 'error';
	/** The terminal bridge. */
	terminal: 'ok' | 'unavailable';
	/** Whether each agent's hooks are installed. */
	integrations: Record<AgentId, 'installed' | 'missing' | 'outdated' | 'unknown'>;
}

/** Immutable. A new object is published for every change; `revision` increases by one each time. */
export interface HubSnapshot {
	revision: number;
	at: number;
	/** Live sessions in a stable order: by startedAt, oldest first. */
	sessions: Session[];
	selectedSessionId: string | null;
	/** Ids of sessions that need the user, most urgent first: blocking before non-blocking, then oldest first. */
	attentionQueue: string[];
	voice: VoiceState;
	health: HubHealth;
}

/** One line of the activity feed. */
export interface ActivityEntry {
	id: number;
	sessionId: string;
	at: number;
	tone: 'info' | 'tool' | 'attention' | 'success' | 'error';
	/** One short line. Untrusted text. */
	text: string;
	detail?: string;
}

// ---------------------------------------------------------------------------
// Hub
// ---------------------------------------------------------------------------

export interface HubOptions {
	/**
	 * The hub owns this controller's lifecycle: `Hub.start()` calls `terminal.start()` (a failure
	 * only makes `health.terminal` "unavailable") and `Hub.stop()` calls `terminal.stop()`.
	 * Callers must not start or stop it themselves.
	 */
	terminal: TerminalController;
	adapters: AgentAdapter[];
	/** Full pipe path. Default: resolvePipePath(process.env). */
	pipePath?: string;
	settings?: Partial<HubSettings>;
	logger?: Logger;
	/** Clock, for tests. */
	now?: () => number;
}

export interface Hub {
	start(): Promise<void>;
	stop(): Promise<void>;

	getSnapshot(): HubSnapshot;
	/** Called after every state change with the new snapshot. Returns an unsubscribe function. */
	subscribe(listener: (snapshot: HubSnapshot) => void): () => void;

	/** Activity feed. */
	onActivity(listener: (entry: ActivityEntry) => void): () => void;
	/** Most recent entries for a session, oldest first. */
	getActivity(sessionId: string, limit?: number): ActivityEntry[];

	configure(settings: Partial<HubSettings>): void;

	// Selection. Selecting a session acknowledges its non-blocking attention.
	select(sessionId: string | null): void;
	/** Moves the selection through snapshot.sessions, wrapping. */
	selectRelative(delta: number): Session | null;
	/** Selects the head of the attention queue (cycling through it on repeated calls). */
	selectNextAttention(): Session | null;
	acknowledge(sessionId: string): void;

	resolveTarget(target: TargetSpec): Session | null;
	perform(target: TargetSpec, command: SessionCommand): Promise<CommandResult>;
	/** Opens a new terminal running the agent. */
	openSession(overrides?: Partial<NewSessionSettings>): Promise<CommandResult>;

	// Direct input, used by tests, the simulator and in-process sources.
	ingest(envelope: IngestEnvelope): void;
	dispatch(event: AgentEvent): void;
}
