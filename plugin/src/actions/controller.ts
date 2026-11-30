/**
 * Behaviour of every action (ARCHITECTURE.md section 8.1), independent of the Stream Deck SDK.
 * The SDK bridge (sdk.ts) forwards events here with the instance's raw settings.
 */
import type {
	ActionId,
	CommandResult,
	Hub,
	Logger,
	Session,
	SessionCommand,
	TargetSpec,
	TerminalController,
	TerminalWindow,
} from '@hat/protocol';
import type { Clock } from '../clock';
import { displayedFollowUp } from '@hat/protocol';
import type { DisplayEngine } from '../display/engine';
import { answerTarget, resolveTargetIn } from '../display/views';
import { PressTracker, TALK_HOLD_MS } from '../input/press';
import { RotationAccumulator } from '../input/rotation';
import { normalizeActionSettings, toTargetSpec } from '../settings/action';
import type { GlobalSettings } from '../settings/global';
import { IntegrationManager, type IntegrationReply } from '../integrations';
import type { TerminalWindowTracker } from '../terminal-windows';

/** What the controller needs to know about the instance an event came from. */
export interface InstanceRef {
	id: string;
	actionId: ActionId;
	/** Raw settings from the event payload. */
	settings: unknown;
	showAlert(): void;
}

export interface ControllerHost {
	hub: Hub;
	terminal: TerminalController;
	engine: DisplayEngine;
	windows: TerminalWindowTracker;
	clock: Clock;
	logger: Logger;
	globals(): GlobalSettings;
	/** Agent-side hook installation, keyed by agent id. Absent: no agent offers one. */
	integrations?: IntegrationManager;
}

type Outcome = { ok: true } | { ok: false; reason: string };

const OK: Outcome = { ok: true };

function fromResult(r: CommandResult): Outcome {
	return r.ok ? OK : { ok: false, reason: r.reason ? `${r.reason}${r.message ? `: ${r.message}` : ''}` : (r.message ?? 'failed') };
}

function describe(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** Activity dial: this many accumulated ticks scroll a page instead of lines. */
export const PAGE_SCROLL_TICKS = 4;

export class ActionController {
	readonly #press: PressTracker;
	readonly #accumulators = new Map<string, RotationAccumulator>();
	/** Dials currently held down, and whether they were rotated while held. */
	readonly #held = new Map<string, { rotated: boolean; answerSession?: Session | null }>();
	/** push-to-talk (hold mode): the start command per instance, so the release stops that session. */
	readonly #voiceHolds = new Map<string, Promise<string | null>>();
	/** push-to-talk (hold-enter mode): tells a tap (Enter) from a hold (dictation). */
	readonly #talkPress: PressTracker;
	/** push-to-talk: when each key went down and when the last dictation ended, for the log trail. */
	readonly #talkDownAt = new Map<string, number>();
	#dictationEndedAt: number | null = null;
	/** Newest event per dial instance. */
	readonly #latest = new Map<string, InstanceRef>();

	readonly #integrations: IntegrationManager;

	constructor(private readonly host: ControllerHost) {
		this.#press = new PressTracker(host.clock);
		this.#talkPress = new PressTracker(host.clock, TALK_HOLD_MS);
		this.#integrations = host.integrations ?? new IntegrationManager([], host.logger);
	}

	// -------------------------------------------------------------------------
	// Keys
	// -------------------------------------------------------------------------

	keyDown(ref: InstanceRef): void {
		switch (ref.actionId) {
			case 'session-slot':
				this.#press.down(ref.id, () => this.#track(ref, this.#slotFocus(ref)));
				return;
			case 'push-to-talk':
				this.#voiceDown(ref);
				return;
			default:
				this.#track(ref, this.#keyPress(ref));
		}
	}

	keyUp(ref: InstanceRef): void {
		if (ref.actionId === 'session-slot') {
			if (this.#press.up(ref.id) === 'short') this.#track(ref, this.#slotSelect(ref));
			return;
		}
		if (ref.actionId === 'push-to-talk') {
			// Decided by what the press started, not by the settings now: they can change while held.
			// "short" only happens in hold-enter mode, and then no dictation was started.
			const downAt = this.#talkDownAt.get(ref.id);
			this.#talkDownAt.delete(ref.id);
			const heldMs = downAt === undefined ? null : this.host.clock.now() - downAt;
			if (this.#talkPress.up(ref.id) === 'short') {
				this.host.logger.info(`push-to-talk: tap (${heldMs ?? '?'} ms), sending Enter to ${this.#describeTarget(ref)}${this.#sinceDictation()}`);
				this.#track(ref, this.#submit(ref));
			}
			this.#voiceUp(ref, heldMs);
		}
	}

	/** For the log: which session a key acts on right now. Ids and phases only, never session text. */
	#describeTarget(ref: InstanceRef): string {
		const s = this.host.hub.resolveTarget(this.#target(ref));
		return s ? `session ${s.id.slice(-6)} (${s.phase})` : 'no session';
	}

	#sinceDictation(): string {
		if (this.#dictationEndedAt === null) return '';
		return `, ${this.host.clock.now() - this.#dictationEndedAt} ms after the last dictation ended`;
	}

	async #keyPress(ref: InstanceRef): Promise<Outcome | null> {
		const { hub } = this.host;
		switch (ref.actionId) {
			case 'next-attention': {
				const s = hub.selectNextAttention();
				if (!s) return { ok: false, reason: 'nothing is waiting' };
				return this.#afterSelect(s);
			}
			case 'approve': {
				const s = normalizeActionSettings('approve', ref.settings);
				return this.#perform(toTargetSpec(s.target), { type: 'approve', scope: s.scope });
			}
			case 'deny':
				return this.#perform(this.#target(ref), { type: 'deny' });
			case 'interrupt':
				return this.#perform(this.#target(ref), { type: 'interrupt' });
			case 'cycle-mode':
				return this.#perform(this.#target(ref), { type: 'cycleMode' });
			case 'send-prompt': {
				const s = normalizeActionSettings('send-prompt', ref.settings);
				if (s.text.trim() === '') return { ok: false, reason: 'no prompt configured' };
				return this.#perform(toTargetSpec(s.target), { type: 'sendText', text: s.text, submit: s.submit });
			}
			case 'send-keys': {
				const s = normalizeActionSettings('send-keys', ref.settings);
				if (s.operation === 'transcript') return this.#perform(toTargetSpec(s.target), { type: 'toggleTranscript' });
				if (s.invalid.length > 0) return { ok: false, reason: `invalid key chords: ${s.invalid.join(' ')}` };
				if (s.keys.length === 0) return { ok: false, reason: 'no keys configured' };
				return this.#perform(toTargetSpec(s.target), { type: 'sendKeys', keys: s.keys });
			}
			case 'new-session': {
				const s = normalizeActionSettings('new-session', ref.settings);
				const overrides: Parameters<Hub['openSession']>[0] = {};
				if (s.command !== '') overrides.command = s.command;
				if (s.cwd !== '') overrides.cwd = s.cwd;
				if (s.placement !== 'default') overrides.placement = s.placement;
				return fromResult(await hub.openSession(overrides));
			}
			case 'terminal-nav': {
				const { direction } = normalizeActionSettings('terminal-nav', ref.settings);
				const delta = direction.endsWith('prev') ? -1 : 1;
				return this.#terminalMove(() =>
					direction.startsWith('tab') ? this.host.terminal.cycleTab(delta) : this.host.terminal.cycleWindow(delta),
				);
			}
			case 'overview': {
				const s = hub.selectRelative(1);
				if (!s) return { ok: false, reason: 'no sessions' };
				return this.#afterSelect(s);
			}
			case 'usage':
				this.host.engine.feedback(ref.id, 'press');
				return null;
			default:
				return null;
		}
	}

	#slotSession(ref: InstanceRef): Session | null {
		const snapshot = this.host.hub.getSnapshot();
		const index = this.host.engine.slotIndexOf(ref.id) ?? normalizeActionSettings('session-slot', ref.settings).fixedIndex ?? 0;
		return snapshot.sessions[index] ?? null;
	}

	async #slotSelect(ref: InstanceRef): Promise<Outcome> {
		const s = this.#slotSession(ref);
		if (!s) return { ok: false, reason: 'empty slot' };
		this.host.hub.select(s.id);
		return this.#afterSelect(s);
	}

	async #slotFocus(ref: InstanceRef): Promise<Outcome> {
		const s = this.#slotSession(ref);
		if (!s) return { ok: false, reason: 'empty slot' };
		return this.#perform({ kind: 'session', id: s.id }, { type: 'focus' });
	}

	/** After a selection from the deck: focus the terminal when the user wants that. */
	async #afterSelect(s: Session): Promise<Outcome> {
		if (!this.host.globals().focusOnSelect) return OK;
		return this.#perform({ kind: 'session', id: s.id }, { type: 'focus' });
	}

	// push-to-talk ---------------------------------------------------------------

	#voiceDown(ref: InstanceRef): void {
		const s = normalizeActionSettings('push-to-talk', ref.settings);
		const target = toTargetSpec(s.target);
		if (s.mode === 'toggle') {
			this.#track(ref, this.#perform(target, { type: 'voice', action: 'toggle' }));
			return;
		}
		this.#talkDownAt.set(ref.id, this.host.clock.now());
		if (s.mode === 'hold-enter') {
			// Nothing is sent until the press has outlasted a tap: a tap must not type the voice key.
			this.#talkPress.down(ref.id, () => {
				this.host.logger.info(`push-to-talk: held ${TALK_HOLD_MS} ms, starting dictation in ${this.#describeTarget(ref)}`);
				this.#voiceStart(ref, target);
			});
			return;
		}
		this.#voiceStart(ref, target);
	}

	/** Enter in the target's prompt. The hub refuses it while a dialog is open (it would answer the dialog). */
	async #submit(ref: InstanceRef): Promise<Outcome> {
		return this.#perform(this.#target(ref), { type: 'sendText', text: '', submit: true });
	}

	#voiceStart(ref: InstanceRef, target: TargetSpec): void {
		const started = this.host.hub
			.perform(target, { type: 'voice', action: 'start' })
			.then((r) => {
				this.#report(ref, fromResult(r));
				if (r.ok) return r.sessionId ?? this.host.hub.resolveTarget(target)?.id ?? null;
				const voice = this.host.hub.getSnapshot().voice;
				return voice.active && voice.sessionId === r.sessionId ? voice.sessionId : null;
			})
			.catch((err: unknown) => {
				this.#report(ref, { ok: false, reason: describe(err) });
				return null;
			});
		this.#voiceHolds.set(ref.id, started);
	}

	#voiceUp(ref: InstanceRef, heldMs: number | null = null): void {
		const started = this.#voiceHolds.get(ref.id);
		if (!started) return; // toggle mode, a tap, or no matching press
		this.#voiceHolds.delete(ref.id);
		this.#dictationEndedAt = this.host.clock.now();
		this.host.logger.info(`push-to-talk: released after ${heldMs ?? '?'} ms, stopping dictation`);
		void started.then(async (sessionId) => {
			if (sessionId === null) return; // start failed: nothing to stop
			try {
				const r = await this.host.hub.perform({ kind: 'session', id: sessionId }, { type: 'voice', action: 'stop' });
				if (!r.ok) this.#report(ref, fromResult(r));
			} catch (err) {
				this.#report(ref, { ok: false, reason: describe(err) });
			}
		});
	}

	// -------------------------------------------------------------------------
	// Dials
	// -------------------------------------------------------------------------

	dialRotate(ref: InstanceRef, ticks: number, pressed: boolean): void {
		if (!Number.isFinite(ticks) || ticks === 0) return;
		const held = this.#held.get(ref.id);
		if (pressed && held) held.rotated = true;
		this.#latest.set(ref.id, ref);
		// Accumulated dispatches run later: they use the newest event's settings and alert target.
		const cur = (): InstanceRef => this.#latest.get(ref.id) ?? ref;
		switch (ref.actionId) {
			case 'session-dial': {
				// Moving the selection is in-process and cheap; the frame cap limits redraws.
				const s = this.host.hub.selectRelative(Math.trunc(ticks));
				if (!s) this.#report(ref, { ok: false, reason: 'no sessions' });
				return;
			}
			case 'terminal-dial':
				this.#accumulator(ref, 'tab', (delta) => this.#track(cur(), this.#terminalMove(() => this.host.terminal.cycleTab(delta)), false)).add(ticks);
				return;
			case 'answer-dial': {
				const target = this.#target(ref);
				const session = this.host.hub.resolveTarget(target);
				if (session && displayedFollowUp(session)) {
					const direction = pressed ? (ticks > 0 ? 'right' : 'left') : ticks > 0 ? 'down' : 'up';
					this.#track(ref, this.#perform({ kind: 'session', id: session.id }, { type: 'navigate', direction, count: Math.abs(ticks) }), false);
					return;
				}
				this.#accumulator(ref, pressed ? 'lr' : 'ud', (delta) => {
					const direction = pressed ? (delta > 0 ? 'right' : 'left') : delta > 0 ? 'down' : 'up';
					return this.#track(cur(), this.#perform(this.#target(cur()), { type: 'navigate', direction, count: Math.abs(delta) }), false);
				}).add(ticks);
				return;
			}
			case 'activity-dial':
				this.#accumulator(ref, pressed ? 'page' : 'line', (delta) => this.#track(cur(), this.#scroll(cur(), delta, pressed), false), {
					maxStep: 10,
				}).add(ticks);
				return;
		}
	}

	dialDown(ref: InstanceRef): void {
		const answerSession = ref.actionId === 'answer-dial' ? this.host.hub.resolveTarget(this.#target(ref)) : undefined;
		this.#held.set(ref.id, { rotated: false, answerSession });
	}

	/** Push fires on release, and not at all when the dial was rotated while held. */
	dialUp(ref: InstanceRef): void {
		const held = this.#held.get(ref.id);
		this.#held.delete(ref.id);
		if (held?.rotated) return;
		if (held?.answerSession !== undefined) {
			const start = held.answerSession;
			const now = this.host.hub.resolveTarget(this.#target(ref));
			if (start?.id !== now?.id || start?.pending?.since !== now?.pending?.since ||
				start?.pending?.kind !== now?.pending?.kind || start?.pending?.dialogId !== now?.pending?.dialogId ||
				displayedFollowUp(start)?.id !== displayedFollowUp(now)?.id) {
				this.#report(ref, { ok: false, reason: 'the displayed dialog changed during the press' });
				return;
			}
		}
		this.#track(ref, this.#push(ref));
	}

	async #push(ref: InstanceRef): Promise<Outcome | null> {
		switch (ref.actionId) {
			case 'session-dial':
				return this.#focusSelected();
			case 'terminal-dial':
				return this.#terminalMove(() => this.host.terminal.cycleWindow(1));
			case 'answer-dial':
				return this.#perform(this.#target(ref), { type: 'confirm' });
			case 'activity-dial':
				return this.#perform(this.#target(ref), { type: 'toggleTranscript' });
			default:
				return null;
		}
	}

	touchTap(ref: InstanceRef, hold: boolean): void {
		this.#track(ref, this.#touch(ref, hold));
	}

	async #touch(ref: InstanceRef, hold: boolean): Promise<Outcome | null> {
		switch (ref.actionId) {
			case 'session-dial': {
				if (!hold) return this.#focusSelected();
				const s = this.host.hub.selectNextAttention();
				if (!s) return { ok: false, reason: 'nothing is waiting' };
				return this.#afterSelect(s);
			}
			case 'terminal-dial': {
				const w = this.host.windows.currentWindow();
				if (!w) return { ok: false, reason: 'no terminal window' };
				return this.#terminalMove(async () => {
					await this.host.terminal.focusWindow(w.id);
					return { ...w, isForeground: true };
				});
			}
			case 'answer-dial':
				if (hold) return this.#perform(this.#target(ref), { type: 'cancel' });
				if (displayedFollowUp(this.host.hub.resolveTarget(this.#target(ref)))) return this.#perform(this.#target(ref), { type: 'openFollowUp' });
				this.host.engine.feedback(ref.id, 'press');
				return null;
			default:
				this.host.engine.feedback(ref.id, 'press');
				return null;
		}
	}

	async #focusSelected(): Promise<Outcome> {
		return this.#perform({ kind: 'selected' }, { type: 'focus' });
	}

	async #scroll(ref: InstanceRef, delta: number, pressed: boolean): Promise<Outcome> {
		const direction = delta < 0 ? 'up' : 'down';
		const magnitude = Math.abs(delta);
		if (pressed || magnitude >= PAGE_SCROLL_TICKS) return this.#perform(this.#target(ref), { type: 'scroll', direction, amount: 'page' });
		let last: Outcome = OK;
		for (let i = 0; i < magnitude; i++) {
			last = await this.#perform(this.#target(ref), { type: 'scroll', direction, amount: 'line' });
			if (!last.ok) break;
		}
		return last;
	}

	// -------------------------------------------------------------------------
	// Helpers
	// -------------------------------------------------------------------------

	/** Disposes per-instance state when an instance disappears. */
	forget(id: string): void {
		this.#press.cancel(id);
		this.#talkPress.cancel(id);
		this.#talkDownAt.delete(id);
		this.#held.delete(id);
		this.#latest.delete(id);
		for (const [key, acc] of this.#accumulators) {
			if (key.startsWith(`${id}\u0000`)) {
				acc.dispose();
				this.#accumulators.delete(key);
			}
		}
		// A held push-to-talk key whose instance vanished: stop dictation.
		if (this.#voiceHolds.has(id)) this.#voiceUp({ id, actionId: 'push-to-talk', settings: {}, showAlert: () => {} });
	}

	/**
	 * A hooks message from the property inspector (status, install, update, remove). Returns the
	 * immediate reply; progress and the result follow through `emit`. Never blocks other actions.
	 */
	integrationMessage(message: unknown, emit: (reply: IntegrationReply) => void): IntegrationReply {
		return this.#integrations.handle(message, emit);
	}

	/** Status shown in the property inspector. Session text is untrusted; the inspector escapes it. */
	status(actionId: ActionId, rawSettings: unknown): StatusPayload {
		const snapshot = this.host.hub.getSnapshot();
		let target: Session | null = null;
		const settings = normalizeActionSettings(actionId, rawSettings) as { target?: Parameters<typeof toTargetSpec>[0] };
		if (settings.target) {
			const spec = toTargetSpec(settings.target);
			target = resolveTargetIn(snapshot, actionId === 'answer-dial' ? answerTarget(snapshot, spec) : spec);
		}
		return {
			event: 'hat.status',
			health: {
				ingest: snapshot.health.ingest,
				terminal: this.host.terminal.available ? 'ok' : snapshot.health.terminal,
				integrations: { ...snapshot.health.integrations },
			},
			sessions: snapshot.sessions.map((s, i) => ({
				slot: i + 1,
				title: s.title,
				phase: s.phase,
				selected: s.id === snapshot.selectedSessionId,
			})),
			target: target ? { title: target.title, phase: target.phase } : null,
		};
	}

	#target(ref: InstanceRef): TargetSpec {
		const s = normalizeActionSettings(ref.actionId, ref.settings) as { target?: Parameters<typeof toTargetSpec>[0] };
		const spec: TargetSpec = s.target ? toTargetSpec(s.target) : { kind: 'selected' };
		return ref.actionId === 'answer-dial' ? answerTarget(this.host.hub.getSnapshot(), spec) : spec;
	}

	async #perform(target: TargetSpec, command: SessionCommand): Promise<Outcome> {
		return fromResult(await this.host.hub.perform(target, command));
	}

	async #terminalMove(move: () => Promise<TerminalWindow | null>): Promise<Outcome> {
		try {
			const w = await move();
			this.host.windows.adopt(w);
			return OK;
		} catch (err) {
			void this.host.windows.refresh();
			return { ok: false, reason: describe(err) };
		}
	}

	#accumulator(
		ref: InstanceRef,
		mode: string,
		dispatch: (delta: number) => Promise<unknown>,
		options?: { maxStep?: number },
	): RotationAccumulator {
		const key = `${ref.id}\u0000${mode}`;
		let acc = this.#accumulators.get(key);
		if (!acc) {
			acc = new RotationAccumulator((delta) => dispatch(delta), this.host.clock, options);
			this.#accumulators.set(key, acc);
		}
		return acc;
	}

	/** Runs an action and reports its outcome: feedback on success, alert and feedback on failure. */
	#track(ref: InstanceRef, work: Promise<Outcome | null>, okFeedback = true): Promise<void> {
		return work
			.then((outcome) => {
				if (outcome) this.#report(ref, outcome, okFeedback);
			})
			.catch((err: unknown) => this.#report(ref, { ok: false, reason: describe(err) }));
	}

	#report(ref: InstanceRef, outcome: Outcome, okFeedback = true): void {
		if (outcome.ok) {
			// A trail of what the deck did, for troubleshooting. Dials are left out: they repeat.
			if (!ref.actionId.endsWith('-dial')) this.host.logger.info(`${ref.actionId}: ok`);
			if (okFeedback) this.host.engine.feedback(ref.id, 'ok');
			return;
		}
		this.host.logger.info(`${ref.actionId}: ${outcome.reason}`);
		this.host.engine.feedback(ref.id, 'error');
		try {
			ref.showAlert();
		} catch {
			// the instance may have disappeared
		}
	}
}

export interface StatusPayload {
	[key: string]: unknown;
	event: 'hat.status';
	health: { ingest: string; terminal: string; integrations: Record<string, string> };
	sessions: { slot: number; title: string; phase: string; selected: boolean }[];
	target: { title: string; phase: string } | null;
}
