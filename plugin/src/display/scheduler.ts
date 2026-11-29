/**
 * One shared frame timer for every visible instance.
 *
 * - `request(at)` asks for a frame at epoch ms `at` (`now` or earlier: as soon as allowed).
 * - Frames never run closer together than `minIntervalMs` (100 ms: 10 frames per second).
 * - Requests are coalesced: many requests before the frame produce one frame.
 * - The frame callback returns the next time it wants a frame, or null. When nothing asks for a
 *   frame there is no timer at all.
 */
import type { Clock } from '../clock';

export const MIN_FRAME_INTERVAL_MS = 100;

export class FrameScheduler {
	#timer: unknown = null;
	#timerAt = Number.POSITIVE_INFINITY;
	#wantedAt = Number.POSITIVE_INFINITY;
	#lastFrameAt = Number.NEGATIVE_INFINITY;
	#running = false;
	#disposed = false;

	constructor(
		private readonly frame: (now: number) => number | null,
		private readonly clock: Clock,
		private readonly minIntervalMs = MIN_FRAME_INTERVAL_MS,
	) {}

	/** True while a frame timer is pending. */
	get pending(): boolean {
		return this.#timer !== null;
	}

	request(at: number = this.clock.now()): void {
		if (this.#disposed || !Number.isFinite(at)) return;
		this.#wantedAt = Math.min(this.#wantedAt, at);
		if (this.#running) return; // re-armed when the running frame finishes
		this.#arm();
	}

	dispose(): void {
		this.#disposed = true;
		this.#cancel();
	}

	#arm(): void {
		if (!Number.isFinite(this.#wantedAt)) return;
		const fireAt = Math.max(this.#wantedAt, this.#lastFrameAt + this.minIntervalMs);
		if (this.#timer !== null && this.#timerAt <= fireAt) return;
		this.#cancel();
		this.#timerAt = fireAt;
		this.#timer = this.clock.setTimeout(() => this.#fire(), Math.max(0, fireAt - this.clock.now()));
	}

	#cancel(): void {
		if (this.#timer !== null) this.clock.clearTimeout(this.#timer);
		this.#timer = null;
		this.#timerAt = Number.POSITIVE_INFINITY;
	}

	#fire(): void {
		this.#timer = null;
		this.#timerAt = Number.POSITIVE_INFINITY;
		if (this.#disposed) return;
		const now = this.clock.now();
		this.#wantedAt = Number.POSITIVE_INFINITY;
		this.#lastFrameAt = now;
		this.#running = true;
		let next: number | null = null;
		try {
			next = this.frame(now);
		} finally {
			this.#running = false;
		}
		if (next !== null) this.#wantedAt = Math.min(this.#wantedAt, next);
		this.#arm();
	}
}
