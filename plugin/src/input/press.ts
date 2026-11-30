/**
 * Long-press detection for keys. The SDK has no long press: time keyDown against keyUp.
 * The long action fires while the key is still held (as soon as the threshold passes), so the
 * user gets feedback without releasing; the release is then swallowed.
 */
import type { Clock } from '../clock';

export const LONG_PRESS_MS = 500;

/**
 * Push to Talk in "hold-enter" mode: a press shorter than this is a tap (Enter), a longer one
 * dictates. Much shorter than LONG_PRESS_MS because it delays the start of the dictation and
 * so clips the first word. Taps measured on a real deck lasted 60 to 190 ms.
 */
export const TALK_HOLD_MS = 200;

interface Pending {
	timer: unknown;
	fired: boolean;
}

export class PressTracker {
	readonly #pending = new Map<string, Pending>();

	constructor(
		private readonly clock: Clock,
		private readonly longPressMs = LONG_PRESS_MS,
	) {}

	/** Key went down. `onLong` runs if the key is still held after the threshold. */
	down(id: string, onLong?: () => void): void {
		this.cancel(id);
		const entry: Pending = { timer: null, fired: false };
		if (onLong) {
			entry.timer = this.clock.setTimeout(() => {
				entry.timer = null;
				entry.fired = true;
				onLong();
			}, this.longPressMs);
		}
		this.#pending.set(id, entry);
	}

	/** Key went up. "short": run the short action. "long": already handled. "none": no matching down. */
	up(id: string): 'short' | 'long' | 'none' {
		const entry = this.#pending.get(id);
		if (!entry) return 'none';
		this.#pending.delete(id);
		if (entry.timer !== null) this.clock.clearTimeout(entry.timer);
		return entry.fired ? 'long' : 'short';
	}

	cancel(id: string): void {
		const entry = this.#pending.get(id);
		if (entry?.timer !== null && entry?.timer !== undefined) this.clock.clearTimeout(entry.timer);
		this.#pending.delete(id);
	}

	isHeld(id: string): boolean {
		return this.#pending.has(id);
	}
}
