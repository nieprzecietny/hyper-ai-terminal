/**
 * Coalesces dial ticks into few commands, so that a fast spin does not flood the terminal.
 *
 * - Ticks add up (a reversal cancels out).
 * - At most one dispatch is in flight; ticks arriving meanwhile are sent as one sum afterwards.
 * - Dispatches are at least `minIntervalMs` apart.
 * - One dispatch moves at most `maxStep`; whatever exceeds it is dropped, so the target does not
 *   keep moving long after the user stopped turning.
 */
import type { Clock } from '../clock';

export interface RotationOptions {
	maxStep?: number;
	minIntervalMs?: number;
}

export class RotationAccumulator {
	#pending = 0;
	#inFlight = false;
	#timer: unknown = null;
	#lastDispatchAt = Number.NEGATIVE_INFINITY;
	readonly #maxStep: number;
	readonly #minIntervalMs: number;

	constructor(
		private readonly dispatch: (delta: number) => Promise<unknown> | unknown,
		private readonly clock: Clock,
		options: RotationOptions = {},
	) {
		this.#maxStep = Math.max(1, options.maxStep ?? 5);
		this.#minIntervalMs = Math.max(0, options.minIntervalMs ?? 60);
	}

	get pendingTicks(): number {
		return this.#pending;
	}

	get busy(): boolean {
		return this.#inFlight || this.#timer !== null;
	}

	add(ticks: number): void {
		if (!Number.isFinite(ticks) || ticks === 0) return;
		this.#pending += Math.trunc(ticks);
		this.#schedule();
	}

	dispose(): void {
		if (this.#timer !== null) this.clock.clearTimeout(this.#timer);
		this.#timer = null;
		this.#pending = 0;
	}

	#schedule(): void {
		if (this.#inFlight || this.#timer !== null || this.#pending === 0) return;
		const wait = this.#lastDispatchAt + this.#minIntervalMs - this.clock.now();
		if (wait <= 0) {
			this.#flush();
			return;
		}
		this.#timer = this.clock.setTimeout(() => {
			this.#timer = null;
			this.#flush();
		}, wait);
	}

	#flush(): void {
		if (this.#pending === 0) return;
		const delta = Math.max(-this.#maxStep, Math.min(this.#maxStep, this.#pending));
		this.#pending = 0;
		this.#inFlight = true;
		this.#lastDispatchAt = this.clock.now();
		let result: unknown;
		try {
			result = this.dispatch(delta);
		} catch {
			result = undefined;
		}
		Promise.resolve(result)
			.catch(() => undefined)
			.finally(() => {
				this.#inFlight = false;
				this.#schedule();
			});
	}
}
