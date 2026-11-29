/**
 * Time handling. Every time-dependent value is read through a Frame, which records the earliest
 * future instant at which any of those values changes. That instant is `nextFrameAt`.
 *
 * Animations run on the absolute clock (not on per-session start times) so that everything on
 * the deck that pulses, pulses together, and the four strip segments agree on the phase.
 */
import type { PressFeedback, RenderContext } from '@hat/protocol';

/** 10 frames per second at most. */
export const FRAME_MS = 100;
export const FEEDBACK_MS = 600;

export type Motion = RenderContext['motion'];
export type Intensity = RenderContext['intensity'];

function mod(a: number, b: number): number {
	return ((a % b) + b) % b;
}

export class Frame {
	readonly now: number;
	readonly motion: Motion;
	readonly intensity: Intensity;
	private nextAt = Number.POSITIVE_INFINITY;

	constructor(ctx: RenderContext) {
		this.now = Number.isFinite(ctx.now) ? Math.floor(ctx.now) : 0;
		this.motion = ctx.motion === 'reduced' || ctx.motion === 'off' ? ctx.motion : 'full';
		this.intensity = ctx.intensity === 'calm' || ctx.intensity === 'intense' ? ctx.intensity : 'normal';
	}

	/** Records that the image changes at time `t`. */
	changeAt(t: number): void {
		if (t > this.now && t < this.nextAt) this.nextAt = t;
	}

	get next(): number | null {
		return Number.isFinite(this.nextAt) ? this.nextAt : null;
	}

	/**
	 * A stepped periodic sequence: element `floor(now / stepMs) mod length`.
	 * Registers the step at which the value next differs. Values are compared with ===.
	 */
	seq<T>(values: readonly T[], stepMs: number): T {
		const len = values.length;
		const f = Math.floor(this.now / stepMs);
		const i = mod(f, len);
		const v = values[i] as T;
		for (let k = 1; k < len; k++) {
			if (values[(i + k) % len] !== v) {
				this.changeAt((f + k) * stepMs);
				break;
			}
		}
		return v;
	}

	/** Frame counter for animations whose every step differs (rotation, marching). */
	tick(stepMs: number): number {
		const f = Math.floor(this.now / stepMs);
		this.changeAt((f + 1) * stepMs);
		return f;
	}

	/** Elapsed time since `since` as a short clock string; registers the next visible change. */
	elapsed(since: number | null | undefined): string {
		if (since === null || since === undefined || !Number.isFinite(since)) return '';
		const ms = this.now - since;
		if (ms < 0) {
			this.changeAt(since);
			return '0s';
		}
		const s = Math.floor(ms / 1000);
		if (s < 3600) {
			this.changeAt(since + (s + 1) * 1000);
			if (s < 60) return `${s}s`;
			const m = Math.floor(s / 60);
			return `${m}:${String(s % 60).padStart(2, '0')}`;
		}
		const totalMin = Math.floor(s / 60);
		this.changeAt(since + (totalMin + 1) * 60_000);
		const h = Math.floor(totalMin / 60);
		if (h >= 100) return `${Math.floor(h / 24)}d`;
		return `${h}h${String(totalMin % 60).padStart(2, '0')}`;
	}

	/** Press feedback strength 1..0 (stepped fade), or null when there is none to draw. */
	feedback(fb: PressFeedback | null | undefined): { kind: PressFeedback['kind']; alpha: number } | null {
		if (!fb || !Number.isFinite(fb.at)) return null;
		const age = Math.max(0, this.now - fb.at);
		if (age >= FEEDBACK_MS) return null;
		if (this.now < fb.at) {
			// Clock skew: show at full strength until it is due to fade.
			this.changeAt((Math.floor(fb.at / FRAME_MS) + 1) * FRAME_MS);
			return { kind: fb.kind, alpha: 1 };
		}
		if (this.motion === 'off') {
			this.changeAt(fb.at + FEEDBACK_MS);
			return { kind: fb.kind, alpha: 1 };
		}
		// Stepped on the global frame grid, so every call inside one frame step agrees.
		const startFrame = Math.floor(fb.at / FRAME_MS);
		const steps = FEEDBACK_MS / FRAME_MS;
		const step = Math.floor(this.now / FRAME_MS) - startFrame;
		if (step >= steps) return null;
		this.changeAt((startFrame + step + 1) * FRAME_MS);
		return { kind: fb.kind, alpha: 1 - step / steps };
	}
}
