/**
 * Codex windows on the deck before their first prompt, and which hub session a window is.
 *
 * Codex's terminal UI fires its first hook with the first prompt, so a freshly opened Codex
 * window would stay invisible until the user typed something. The adapter therefore lists the
 * terminal UI processes themselves (discover()): each one it can tell apart is a session of its
 * own, under an id made from the process. When the first hook of the conversation in that
 * window arrives, its events go to that same hub session, so for the hub the window that sat
 * idle simply starts working: one key on the deck, before and after.
 *
 * The rules follow from "never guess which window a session is" (terminals.ts):
 *  - A window is listed before its first prompt only when it is the one terminal UI working in
 *    its folder. That is the test that maps a background-server session to its terminal, so the
 *    first hook is certain to find the window that was listed.
 *  - A conversation that reached the hub under its own id first (its first hook arrived before
 *    the window was listed) keeps that id and takes the window.
 *  - A second conversation in a window that already shows one keeps its own id, as before.
 */
import type { DiscoveredSession } from '@hat/protocol';
import { directoryOf, kindOf, pathKey, workingDirectory, type CodexProcess, type CodexTerminals } from './terminals';

interface Window {
	/** The agentSessionId the hub knows this window by. */
	id: string;
	/** No conversation of this window has reported yet, or its last one ended. */
	free: boolean;
}

interface Conversation {
	/** The agentSessionId its events are sent under: its own, or the id of the window it took over. */
	id: string;
	/** The terminal UI process it is placed on. */
	pid?: number;
	/** pathKey of its working directory. */
	dir?: string;
	/** Emitter time of its last event. */
	lastAt: number;
}

/** Conversations remembered at most (those without a window are only forgotten when they end). */
const MAX_CONVERSATIONS = 500;

/** FILETIME (100 ns since 1601-01-01 UTC, decimal string) to epoch milliseconds. */
function fileTimeToMs(fileTime: string | null | undefined): number | undefined {
	if (typeof fileTime !== 'string' || !/^\d{1,20}$/.test(fileTime)) return undefined;
	// A double holds a FILETIME to within a few microseconds: enough for milliseconds.
	const ms = Math.floor(Number(fileTime) / 10_000) - 11_644_473_600_000;
	return ms > 0 ? ms : undefined;
}

/** The id of a window nothing has reported from. The start time keeps a reused pid apart. */
function windowId(process: CodexProcess): string {
	return `window-${process.startedAtFileTime ?? '0'}-${process.pid}`;
}

export class CodexWindows {
	private readonly windows = new Map<number, Window>();
	private readonly conversations = new Map<string, Conversation>();
	private last: DiscoveredSession[] = [];

	constructor(private readonly terminals: CodexTerminals) {}

	/**
	 * The agentSessionId to send an event under: `sessionId` is Codex's own, `cwd` its working
	 * directory, `pid` the terminal process the event was mapped to (undefined when not known),
	 * `at` the event's time.
	 */
	idFor(sessionId: string, cwd: string | undefined, pid: number | undefined, at: number): string {
		const ui = pid !== undefined && this.terminals.isTerminalUi(pid) ? pid : undefined;
		let c = this.conversations.get(sessionId);
		if (!c) {
			c = { id: sessionId, lastAt: at };
			const window = ui === undefined ? undefined : this.windows.get(ui);
			// The window that was listed before its first prompt: this is its conversation.
			if (window?.free) c.id = window.id;
			if (this.conversations.size >= MAX_CONVERSATIONS) this.conversations.delete(this.conversations.keys().next().value as string);
			this.conversations.set(sessionId, c);
		}
		c.lastAt = Math.max(c.lastAt, at);
		if (cwd) c.dir = pathKey(cwd);
		if (ui !== undefined && c.pid !== ui) {
			const window = this.windows.get(ui);
			if (!window || window.free) {
				// Also when the window was listed under an id of its own meanwhile: the conversation is
				// already on the deck, so the window's own entry goes (the next discovery drops it).
				this.windows.set(ui, { id: c.id, free: false });
				c.pid = ui;
			} else if (window.id === c.id) {
				c.pid = ui;
			}
			// Otherwise the window shows another conversation too: this one keeps its id and no window.
		}
		return c.id;
	}

	/** The conversation ended (SessionEnd). Its window, when it stays open, is free for the next one. */
	ended(sessionId: string): void {
		const c = this.conversations.get(sessionId);
		if (!c) return;
		this.conversations.delete(sessionId);
		const window = c.pid === undefined ? undefined : this.windows.get(c.pid);
		if (window && window.id === c.id) window.free = true;
	}

	/**
	 * What discover() reports: one entry per terminal UI process that is on the deck or can be put
	 * there. No status: the hub then leaves the state of a session it knows alone and starts a new
	 * one idle. Uses the last process listing, so refresh the terminals first.
	 */
	discovered(): DiscoveredSession[] {
		const processes = this.terminals.list();
		// No listing to rely on: repeat the last answer, so that nothing ends on a guess.
		if (!processes) return this.last;
		const uis = processes.filter((p) => kindOf(p) === 'terminal');
		const alive = new Set(uis.map((p) => p.pid));
		for (const pid of [...this.windows.keys()]) {
			if (alive.has(pid)) continue;
			this.windows.delete(pid);
			// A conversation may be resumed in another window later: it starts from scratch then.
			for (const [sessionId, c] of this.conversations) if (c.pid === pid) this.conversations.delete(sessionId);
		}
		const perFolder = new Map<string, number>();
		for (const p of uis) {
			const dir = workingDirectory(p);
			if (dir !== undefined) perFolder.set(dir, (perFolder.get(dir) ?? 0) + 1);
		}

		const out: DiscoveredSession[] = [];
		for (const p of uis) {
			const dir = workingDirectory(p);
			const only = dir !== undefined && perFolder.get(dir) === 1;
			let window = this.windows.get(p.pid);
			if (window?.free && !only) {
				// A second terminal UI opened in the folder: nobody can tell any more which of them a
				// session there belongs to, so a window nothing has reported from is not listed.
				this.windows.delete(p.pid);
				window = undefined;
			}
			if (!window) {
				if (!only) continue;
				window = this.place(p, dir as string);
				if (!window) continue;
			}
			const d: DiscoveredSession = { agentSessionId: window.id, pid: p.pid };
			const shown = directoryOf(p);
			if (shown) d.cwd = shown;
			const startedAt = fileTimeToMs(p.startedAtFileTime);
			if (startedAt !== undefined) d.startedAt = startedAt;
			out.push(d);
		}
		this.last = out;
		return out;
	}

	/**
	 * A terminal UI process that is alone in its folder and has no entry yet. Usually it gets an
	 * id of its own. But its conversation may have reported already, before this listing showed
	 * the process: a conversation of that folder that has no window and reported after the
	 * process started. Exactly one: the window is that conversation. Several: not certain, so no
	 * entry.
	 */
	private place(process: CodexProcess, dir: string): Window | undefined {
		const startedAt = fileTimeToMs(process.startedAtFileTime) ?? 0;
		let waiting: Conversation | undefined;
		let count = 0;
		for (const c of this.conversations.values()) {
			if (c.pid !== undefined || c.dir !== dir || c.lastAt < startedAt) continue;
			waiting = c;
			count++;
		}
		if (count > 1) return undefined;
		const window: Window = waiting ? { id: waiting.id, free: false } : { id: windowId(process), free: true };
		if (waiting) waiting.pid = process.pid;
		this.windows.set(process.pid, window);
		return window;
	}
}
