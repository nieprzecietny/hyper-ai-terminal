/**
 * Terminal control: typing into a session's console, focusing its window and tab,
 * moving between tabs and windows. Implemented for Windows Terminal by @hat/terminal.
 */
import type { KeyChord } from './keys';
import type { Logger } from './logger';

/** A session's console, addressed by any process attached to it (normally the agent process). */
export interface TerminalTarget {
	pid: number;
	/** WT_SESSION of the pane, when known. A hint only. */
	wtSession?: string;
}

export type TerminalInput =
	/** Key presses, in order. */
	| { kind: 'keys'; keys: KeyChord[] }
	/** Literal text, typed as characters. Must not contain line breaks (use keys ["enter"]). */
	| { kind: 'text'; text: string }
	/** Text delivered as one bracketed paste, so embedded line breaks do not submit. */
	| { kind: 'paste'; text: string }
	| { kind: 'delay'; ms: number };

export interface TerminalTab {
	index: number;
	/** Untrusted text. */
	title: string;
	isSelected: boolean;
}

export interface TerminalWindow {
	/** Opaque, stable while the window lives. */
	id: string;
	/** Untrusted text. */
	title: string;
	isForeground: boolean;
	tabs: TerminalTab[];
}

export interface FocusResult {
	/** The window was brought to the foreground. */
	windowFocused: boolean;
	/** The tab hosting the target was identified and selected. False means only the window could be focused. */
	tabSelected: boolean;
	windowId?: string;
	tabIndex?: number;
}

export interface OpenTerminalRequest {
	/** Command line to run, e.g. "claude". Empty: the default shell. */
	command: string;
	cwd?: string;
	placement: 'tab' | 'window';
	/** Windows Terminal profile name. */
	profile?: string;
	title?: string;
}

export type TerminalErrorCode =
	| 'unavailable' // the native bridge is not running
	| 'target-not-found' // the process is gone or has no console
	| 'access-denied' // e.g. the target runs elevated
	| 'not-supported'
	| 'timeout'
	| 'failed';

export class TerminalError extends Error {
	readonly code: TerminalErrorCode;
	constructor(code: TerminalErrorCode, message: string) {
		super(message);
		this.name = 'TerminalError';
		this.code = code;
	}
}

/**
 * Every method rejects with TerminalError on failure.
 *
 * Only `sendInput` works without focus. `focus`, `selectTab`, `cycleTab`, `cycleWindow`,
 * `focusWindow` and `scroll` bring the terminal window to the foreground.
 */
export interface TerminalController {
	start(): Promise<void>;
	stop(): Promise<void>;
	/** False while the native bridge is not running. */
	readonly available: boolean;

	/** Types into the target's console. The terminal does not need focus. */
	sendInput(target: TerminalTarget, input: TerminalInput[]): Promise<void>;
	/** Visible console rows, for controls that depend on the target's current UI. Never log the rows. */
	readScreen?(target: TerminalTarget): Promise<string[]>;

	/** Brings the window and tab that host the target to the foreground. */
	focus(target: TerminalTarget): Promise<FocusResult>;

	/** All terminal windows with their tabs. */
	listWindows(): Promise<TerminalWindow[]>;
	/** Selects the tab `delta` positions away in the foreground (or most recent) terminal window, wrapping. */
	cycleTab(delta: number): Promise<TerminalWindow | null>;
	/** Brings the terminal window `delta` positions away to the foreground, wrapping. */
	cycleWindow(delta: number): Promise<TerminalWindow | null>;
	selectTab(windowId: string, tabIndex: number): Promise<void>;
	focusWindow(windowId: string): Promise<void>;

	open(request: OpenTerminalRequest): Promise<void>;

	/**
	 * Scrolls the terminal viewport (scrollback). `target` null means the foreground terminal.
	 * Best effort: may require the terminal to be focused.
	 */
	scroll(target: TerminalTarget | null, direction: 'up' | 'down', amount: 'line' | 'page' | 'end'): Promise<void>;

	/**
	 * System-wide key input to whatever has focus. Used for OS and third-party hotkeys only.
	 * "down" and "up" allow holding a chord.
	 */
	sendGlobalKeys(keys: KeyChord[], phase?: 'tap' | 'down' | 'up'): Promise<void>;

	isAlive(pid: number): Promise<boolean>;
}

export interface WindowsTerminalControllerOptions {
	/** Absolute path to hat-bridge.exe. */
	bridgePath: string;
	logger?: Logger;
}
