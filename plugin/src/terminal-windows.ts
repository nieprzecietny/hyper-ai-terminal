/**
 * Window and tab list for the terminal dial. Polls `listWindows` only while at least one
 * terminal dial is visible, never concurrently, and refreshes right after the dial's own actions.
 */
import type { Logger, TerminalController, TerminalWindow } from '@hat/protocol';
import type { Clock } from './clock';
import type { TerminalDialState } from './display/views';

export const WINDOW_POLL_MS = 1500;

export class TerminalWindowTracker {
	#windows: TerminalWindow[] = [];
	/** The window the dial last acted on, shown when no terminal window is in the foreground. */
	#preferredId: string | null = null;
	#active = false;
	#timer: unknown = null;
	#inFlight: Promise<void> | null = null;
	#again = false;
	#failing = false;
	readonly #listeners = new Set<() => void>();

	constructor(
		private readonly terminal: TerminalController,
		private readonly clock: Clock,
		private readonly logger: Logger,
		private readonly intervalMs = WINDOW_POLL_MS,
	) {}

	get active(): boolean {
		return this.#active;
	}

	get polling(): boolean {
		return this.#timer !== null;
	}

	get state(): TerminalDialState {
		return { window: this.currentWindow(), windowCount: this.#windows.length };
	}

	currentWindow(): TerminalWindow | null {
		return (
			this.#windows.find((w) => w.isForeground) ??
			this.#windows.find((w) => w.id === this.#preferredId) ??
			this.#windows[0] ??
			null
		);
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Starts or stops polling. Stopping keeps the last list, so a dial reappearing shows it at once. */
	setActive(active: boolean): void {
		if (active === this.#active) return;
		this.#active = active;
		if (active) void this.refresh();
		else this.#cancel();
	}

	/** Takes a window returned by cycleTab/cycleWindow, then re-reads the full list. */
	adopt(window: TerminalWindow | null): void {
		if (window) {
			this.#preferredId = window.id;
			const i = this.#windows.findIndex((w) => w.id === window.id);
			const others = this.#windows.map((w) => (w.id === window.id ? w : { ...w, isForeground: false }));
			this.#windows = i >= 0 ? others.map((w) => (w.id === window.id ? window : w)) : [...others, window];
			this.#emit();
		}
		void this.refresh();
	}

	/** Reads the list now (coalesced with a read in flight). */
	refresh(): Promise<void> {
		if (this.#inFlight) {
			this.#again = true;
			return this.#inFlight;
		}
		this.#cancel();
		this.#inFlight = this.#read().finally(() => {
			this.#inFlight = null;
			if (this.#again) {
				this.#again = false;
				void this.refresh();
			} else this.#arm();
		});
		return this.#inFlight;
	}

	dispose(): void {
		this.#active = false;
		this.#cancel();
		this.#listeners.clear();
	}

	async #read(): Promise<void> {
		try {
			const windows = await this.terminal.listWindows();
			this.#failing = false;
			if (!sameWindows(windows, this.#windows)) {
				this.#windows = windows;
				this.#emit();
			}
		} catch (err) {
			if (!this.#failing) this.logger.warn(`terminal window list unavailable: ${err instanceof Error ? err.message : String(err)}`);
			this.#failing = true;
			if (this.#windows.length > 0) {
				this.#windows = [];
				this.#emit();
			}
		}
	}

	#arm(): void {
		if (!this.#active || this.#timer !== null) return;
		this.#timer = this.clock.setTimeout(() => {
			this.#timer = null;
			void this.refresh();
		}, this.intervalMs);
	}

	#cancel(): void {
		if (this.#timer !== null) this.clock.clearTimeout(this.#timer);
		this.#timer = null;
	}

	#emit(): void {
		for (const listener of this.#listeners) {
			try {
				listener();
			} catch {
				// a listener failure must not stop polling
			}
		}
	}
}

function sameWindows(a: TerminalWindow[], b: TerminalWindow[]): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}
