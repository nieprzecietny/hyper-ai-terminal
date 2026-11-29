/**
 * The display engine shared by every action.
 *
 * It tracks the visible action instances (any number of devices, any number of copies of an
 * action), builds each one's view from the hub snapshot and its settings, renders it, and sends
 * the image only when it differs from the last one sent to that instance. Frames come from one
 * FrameScheduler driven by the renderer's `nextFrameAt`; when nothing animates there is no timer.
 * A failure in one instance (view, render or send) is logged and does not affect the others.
 */
import {
	type ActionId,
	type DialActionId,
	type KeyActionId,
	type KeyView,
	type Logger,
	type PressFeedback,
	type Renderer,
	type SegmentView,
} from '@hat/protocol';
import type { Clock } from '../clock';
import { normalizeActionSettings, type ActionSettings, type ActionSettingsMap } from '../settings/action';
import { renderContextOf, type GlobalSettings } from '../settings/global';
import { FrameScheduler, MIN_FRAME_INTERVAL_MS } from './scheduler';
import { assignSlots, buildKeyView, buildSegmentView, isDialAction, type SlotPlacement, type ViewInput } from './views';

/** How long a press feedback stays in the view (the renderer fades it over about 600 ms). */
export const FEEDBACK_MS = 700;

/** Where an instance's image goes: setImage for keys, setFeedback for dial segments. */
export interface ImageSink {
	show(svg: string): Promise<void> | void;
}

export interface InstanceInfo {
	/** Stream Deck action context id. */
	id: string;
	actionId: ActionId;
	deviceId: string;
	coordinates: { column: number; row: number } | undefined;
	/** Raw settings as stored by Stream Deck. */
	settings: unknown;
}

interface Instance {
	info: InstanceInfo;
	settings: ActionSettings;
	sink: ImageSink;
	dirty: boolean;
	nextFrameAt: number | null;
	lastSvg: string | null;
	feedback: PressFeedback | null;
	lastError: string | null;
}

export interface DisplayEngineDeps {
	renderer: Renderer;
	clock: Clock;
	logger: Logger;
	getInput(): ViewInput;
	getGlobals(): GlobalSettings;
	minFrameIntervalMs?: number;
}

export class DisplayEngine {
	readonly #instances = new Map<string, Instance>();
	readonly #scheduler: FrameScheduler;
	readonly #visibilityListeners = new Set<(actionId: ActionId, count: number) => void>();

	constructor(private readonly deps: DisplayEngineDeps) {
		this.#scheduler = new FrameScheduler(
			(now) => this.frame(now),
			deps.clock,
			deps.minFrameIntervalMs ?? MIN_FRAME_INTERVAL_MS,
		);
	}

	// -- registry ------------------------------------------------------------

	add(info: InstanceInfo, sink: ImageSink): void {
		const previous = this.#instances.get(info.id);
		this.#instances.set(info.id, {
			info,
			settings: normalizeActionSettings(info.actionId, info.settings),
			sink,
			dirty: true,
			nextFrameAt: null,
			lastSvg: null, // the device shows the default image again after an appear: always resend
			feedback: previous?.feedback ?? null,
			lastError: null,
		});
		if (!previous) this.#notifyVisibility(info.actionId);
		this.#scheduler.request();
	}

	remove(id: string): void {
		const inst = this.#instances.get(id);
		if (!inst) return;
		this.#instances.delete(id);
		this.#notifyVisibility(inst.info.actionId);
		// Removing an automatic slot re-pages the remaining ones.
		if (inst.info.actionId === 'session-slot') this.invalidate((a) => a === 'session-slot');
	}

	updateSettings(id: string, raw: unknown): void {
		const inst = this.#instances.get(id);
		if (!inst) return;
		inst.info = { ...inst.info, settings: raw };
		inst.settings = normalizeActionSettings(inst.info.actionId, raw);
		// A slot that changes between fixed and automatic changes the paging of its neighbours.
		if (inst.info.actionId === 'session-slot') this.invalidate((a) => a === 'session-slot');
		else this.#markDirty(inst);
	}

	has(id: string): boolean {
		return this.#instances.has(id);
	}

	info(id: string): InstanceInfo | undefined {
		return this.#instances.get(id)?.info;
	}

	settingsOf<A extends ActionId>(id: string, actionId: A): ActionSettingsMap[A] | undefined {
		const inst = this.#instances.get(id);
		return inst && inst.info.actionId === actionId ? (inst.settings as ActionSettingsMap[A]) : undefined;
	}

	count(actionId: ActionId): number {
		let n = 0;
		for (const inst of this.#instances.values()) if (inst.info.actionId === actionId) n++;
		return n;
	}

	get size(): number {
		return this.#instances.size;
	}

	onVisibilityChange(listener: (actionId: ActionId, count: number) => void): () => void {
		this.#visibilityListeners.add(listener);
		return () => this.#visibilityListeners.delete(listener);
	}

	/** Session index currently shown by a session-slot instance. */
	slotIndexOf(id: string): number | null {
		const inst = this.#instances.get(id);
		if (!inst || inst.info.actionId !== 'session-slot') return null;
		return this.#slotAssignments().get(id) ?? null;
	}

	// -- invalidation ----------------------------------------------------------

	/** Marks instances for re-render (all, or those whose action matches). */
	invalidate(filter?: (actionId: ActionId) => boolean): void {
		let any = false;
		for (const inst of this.#instances.values()) {
			if (!filter || filter(inst.info.actionId)) {
				inst.dirty = true;
				any = true;
			}
		}
		if (any) this.#scheduler.request();
	}

	feedback(id: string, kind: PressFeedback['kind']): void {
		const inst = this.#instances.get(id);
		if (!inst) return;
		inst.feedback = { kind, at: this.deps.clock.now() };
		this.#markDirty(inst);
	}

	dispose(): void {
		this.#scheduler.dispose();
		this.#instances.clear();
	}

	// -- frames ----------------------------------------------------------------

	/** Renders what is due. Returns the next time a frame is wanted, or null. Exposed for tests. */
	frame(now: number): number | null {
		const due = [...this.#instances.values()].filter(
			(inst) =>
				inst.dirty ||
				(inst.nextFrameAt !== null && inst.nextFrameAt <= now) ||
				(inst.feedback !== null && inst.feedback.at + FEEDBACK_MS <= now),
		);
		if (due.length > 0) {
			let input: ViewInput | null = null;
			let slots: Map<string, number> | null = null;
			const globals = this.deps.getGlobals();
			const ctx = renderContextOf(globals, now);
			for (const inst of due) {
				inst.dirty = false;
				try {
					input ??= this.deps.getInput();
					if (inst.feedback && inst.feedback.at + FEEDBACK_MS <= now) inst.feedback = null;
					let result;
					if (isDialAction(inst.info.actionId)) {
						const view = this.#segmentView(inst, input);
						result = this.deps.renderer.renderSegment(view, ctx);
					} else {
						slots ??= inst.info.actionId === 'session-slot' ? this.#slotAssignments(input) : null;
						const view = this.#keyView(inst, input, slots);
						result = this.deps.renderer.renderKey(view, ctx);
					}
					inst.nextFrameAt = typeof result.nextFrameAt === 'number' && Number.isFinite(result.nextFrameAt) ? result.nextFrameAt : null;
					this.#send(inst, result.svg);
					inst.lastError = null;
				} catch (err) {
					inst.nextFrameAt = null;
					this.#reportError(inst, 'render', err);
				}
			}
		}
		return this.#nextWanted(now);
	}

	#keyView(inst: Instance, input: ViewInput, slots: Map<string, number> | null): KeyView {
		const id = inst.info.actionId as KeyActionId;
		const placement = id === 'session-slot' ? { sessionIndex: (slots ?? this.#slotAssignments(input)).get(inst.info.id) } : {};
		const view = buildKeyView(id, inst.settings as ActionSettingsMap[KeyActionId], input, placement);
		return inst.feedback ? { ...view, feedback: inst.feedback } : view;
	}

	#segmentView(inst: Instance, input: ViewInput): SegmentView {
		const id = inst.info.actionId as DialActionId;
		const column = inst.info.coordinates?.column ?? 0;
		const view = buildSegmentView(id, inst.settings as ActionSettingsMap[DialActionId], input, column);
		return inst.feedback ? { ...view, feedback: inst.feedback } : view;
	}

	#slotAssignments(input: ViewInput = this.deps.getInput()): Map<string, number> {
		const placements: SlotPlacement[] = [];
		for (const inst of this.#instances.values()) {
			if (inst.info.actionId !== 'session-slot') continue;
			placements.push({
				id: inst.info.id,
				deviceId: inst.info.deviceId,
				coordinates: inst.info.coordinates,
				fixedIndex: (inst.settings as ActionSettingsMap['session-slot']).fixedIndex,
			});
		}
		return assignSlots(placements, input.snapshot);
	}

	#send(inst: Instance, svg: string): void {
		if (svg === inst.lastSvg) return;
		inst.lastSvg = svg;
		const onError = (err: unknown): void => {
			// Unknown state on the device: send again on the next frame that renders it.
			if (inst.lastSvg === svg) inst.lastSvg = null;
			this.#reportError(inst, 'send', err);
		};
		try {
			const pending = inst.sink.show(svg);
			if (pending && typeof (pending as Promise<void>).catch === 'function') (pending as Promise<void>).catch(onError);
		} catch (err) {
			onError(err);
		}
	}

	#reportError(inst: Instance, stage: string, err: unknown): void {
		const message = `${stage}: ${err instanceof Error ? err.message : String(err)}`;
		if (inst.lastError === message) return; // once per distinct failure, not every frame
		inst.lastError = message;
		this.deps.logger.warn(`display ${inst.info.actionId} ${inst.info.id} failed (${message})`);
	}

	#nextWanted(now: number): number | null {
		let next = Number.POSITIVE_INFINITY;
		for (const inst of this.#instances.values()) {
			if (inst.dirty) next = Math.min(next, now);
			if (inst.nextFrameAt !== null) next = Math.min(next, inst.nextFrameAt);
			if (inst.feedback) next = Math.min(next, inst.feedback.at + FEEDBACK_MS);
		}
		return Number.isFinite(next) ? next : null;
	}

	#markDirty(inst: Instance): void {
		inst.dirty = true;
		this.#scheduler.request();
	}

	#notifyVisibility(actionId: ActionId): void {
		const count = this.count(actionId);
		for (const listener of this.#visibilityListeners) {
			try {
				listener(actionId, count);
			} catch (err) {
				this.deps.logger.warn(`visibility listener failed: ${String(err)}`);
			}
		}
	}
}
