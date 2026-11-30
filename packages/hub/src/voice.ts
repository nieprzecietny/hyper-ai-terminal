/**
 * Push-to-talk (docs/ARCHITECTURE.md section 7): three providers behind one interface.
 * Invariant: a hold-mode repeat timer never outlives the dictation. It stops on stop(), on a
 * second start(), when the session ends, when the provider settings change, when the hub
 * stops, after a send failure, and after `maxHoldMs` as a last resort.
 */
import type { KeyChord, Logger, NativeVoiceBinding, TerminalController, TerminalTarget, VoiceProviderId, VoiceSettings, VoiceState } from '@hat/protocol';
import { TerminalError } from '@hat/protocol';
import { isConsoleChord, isGlobalChord } from './chords';
import type { Timers } from './types';

export interface VoiceProvider {
	readonly id: VoiceProviderId;
	start(target: TerminalTarget): Promise<void>;
	stop(target: TerminalTarget): Promise<void>;
	/** For a visible on/off switch, toggle the actual state and return its new value. */
	toggle?(target: TerminalTarget): Promise<boolean>;
	/** Clears timers immediately and releases any depressed global chord. */
	abort(): void | Promise<void>;
}

interface ProviderDeps {
	terminal: TerminalController;
	timers: Timers;
	logger: Logger;
	/** Called when a background send fails, so the controller can end the dictation. */
	onFailure(error: unknown): void;
	repeatMs: number;
}

/** Claude Code's own dictation: its push-to-talk key injected into the session's console. */
export function agentNativeProvider(key: KeyChord, mode: 'hold' | 'tap', deps: ProviderDeps): VoiceProvider {
	let timer: unknown = null;
	let inFlight = false;
	const clear = (): void => {
		if (timer !== null) deps.timers.clearInterval(timer);
		timer = null;
	};
	return {
		id: 'agent-native',
		async start(target) {
			clear();
			if (!isConsoleChord(key)) {
				throw new TerminalError('not-supported', `"${key}" cannot be typed into a console (modifier-only or invalid); use the hotkey provider for it`);
			}
			await deps.terminal.sendInput(target, [{ kind: 'keys', keys: [key] }]);
			if (mode !== 'hold') return;
			// Hold mode is detected through key repeat, so keep the key "repeating" while held.
			timer = deps.timers.setInterval(() => {
				if (inFlight) return;
				inFlight = true;
				deps.terminal
					.sendInput(target, [{ kind: 'keys', keys: [key] }])
					.catch((err: unknown) => {
						clear();
						deps.onFailure(err);
					})
					.finally(() => {
						inFlight = false;
					});
			}, deps.repeatMs);
		},
		async stop(target) {
			// Hold mode: releasing is simply the end of the repeats. Tap mode: tap again to send.
			clear();
			if (mode === 'tap') await deps.terminal.sendInput(target, [{ kind: 'keys', keys: [key] }]);
		},
		abort: clear,
	};
}

/** A start key was delivered, so keep its target available for release even if the screen disappeared. */
class UnconfirmedVoiceStart extends TerminalError {
	constructor() { super('failed', 'voice start was sent but could not be confirmed; check the terminal'); }
}

/** A second toggle can turn a microphone back on after a keyboard stop. Check the visible state before each press. */
function observedVoiceProvider(key: KeyChord, state: NonNullable<NativeVoiceBinding['screenState']>, deps: ProviderDeps): VoiceProvider {
	const read = async (target: TerminalTarget) => {
		if (!deps.terminal.readScreen) throw new TerminalError('not-supported', 'the terminal cannot check voice status');
		return state(await deps.terminal.readScreen(target));
	};
	const change = async (target: TerminalTarget, action: 'on' | 'off' | 'toggle') => {
		const current = await read(target);
		if (current === 'unknown') throw new TerminalError('failed', 'cannot identify the voice controls in the terminal');
		const desired = action === 'toggle' ? (current === 'on' ? 'off' : 'on') : action;
		if (current === desired) return desired === 'on';
		await deps.terminal.sendInput(target, [{ kind: 'keys', keys: [key] }]);
		try {
			for (let i = 0; i < 12; i++) {
				await new Promise<void>((resolve) => deps.timers.setTimeout(resolve, 50));
				if (await read(target) === desired) return desired === 'on';
			}
		} catch (err) {
			if (desired === 'off') throw err;
		}
		if (desired === 'on') throw new UnconfirmedVoiceStart();
		throw new TerminalError('failed', 'the terminal did not confirm the voice change');
	};
	return {
		id: 'agent-native',
		async start(target) { await change(target, 'on'); },
		async stop(target) { await change(target, 'off'); },
		toggle: (target) => change(target, 'toggle'),
		abort() {},
	};
}

/**
 * Global key input goes to whatever window is in front, so a provider that relies on it must
 * not continue when the session's terminal could not be brought to the front.
 */
async function focusOrThrow(deps: ProviderDeps, target: Parameters<ProviderDeps['terminal']['focus']>[0]): Promise<void> {
	const focused = await deps.terminal.focus(target);
	if (!focused.windowFocused) {
		throw new TerminalError('failed', 'the terminal window could not be brought to the front, so the hotkey was not sent');
	}
}

/** Windows voice typing: focus the session's tab, then Win+H (pressed again to close). */
export function windowsVoiceTypingProvider(deps: ProviderDeps): VoiceProvider {
	return {
		id: 'windows-voice-typing',
		async start(target) {
			await focusOrThrow(deps, target);
			await deps.terminal.sendGlobalKeys(['win+h'], 'tap');
		},
		async stop() {
			await deps.terminal.sendGlobalKeys(['win+h'], 'tap');
		},
		abort() {},
	};
}

/** A global chord for third-party dictation tools: held down while talking, or tapped twice. */
export function hotkeyProvider(chord: KeyChord, mode: 'hold' | 'tap', deps: ProviderDeps): VoiceProvider {
	let down = false;
	return {
		id: 'hotkey',
		async start(target) {
			// Global input: modifier-only chords such as "ctrl+win" are fine (hold-to-talk tools).
			if (!isGlobalChord(chord)) throw new TerminalError('not-supported', `invalid hotkey "${chord}"`);
			await focusOrThrow(deps, target);
			if (mode === 'hold') {
				down = true;
				await deps.terminal.sendGlobalKeys([chord], 'down');
			} else {
				await deps.terminal.sendGlobalKeys([chord], 'tap');
			}
		},
		async stop() {
			if (mode === 'hold') {
				if (!down) return;
				down = false;
				await deps.terminal.sendGlobalKeys([chord], 'up');
			} else {
				await deps.terminal.sendGlobalKeys([chord], 'tap');
			}
		},
		abort() {
			if (down) {
				down = false;
				// Never leave a chord held down.
				return deps.terminal.sendGlobalKeys([chord], 'up').catch(() => {});
			}
		},
	};
}

export interface VoiceControllerOptions {
	terminal: TerminalController;
	timers: Timers;
	now: () => number;
	logger: Logger;
	onChange(): void;
	repeatMs?: number;
	maxHoldMs?: number;
}

export class VoiceController {
	private active: { sessionId: string; target: TerminalTarget; provider: VoiceProvider; since: number } | null = null;
	private chain: Promise<unknown> = Promise.resolve();
	private settings: VoiceSettings;
	private safetyTimer: unknown = null;

	constructor(
		private readonly opts: VoiceControllerOptions,
		settings: VoiceSettings,
	) {
		this.settings = settings;
	}

	get state(): VoiceState {
		return {
			active: this.active !== null,
			sessionId: this.active?.sessionId ?? null,
			since: this.active?.since ?? null,
			provider: this.active?.provider.id ?? this.settings.provider,
		};
	}

	get activeSessionId(): string | null {
		return this.active?.sessionId ?? null;
	}

	/** New settings. Any change that affects the running dictation stops it first. */
	configure(settings: VoiceSettings): void {
		const prev = this.settings;
		this.settings = settings;
		const changed =
			prev.provider !== settings.provider ||
			prev.nativeKey !== settings.nativeKey ||
			prev.nativeMode !== settings.nativeMode ||
			prev.hotkey !== settings.hotkey ||
			prev.hotkeyMode !== settings.hotkeyMode;
		if (changed) {
			void this.stop().catch(() => {});
			this.opts.onChange();
		}
	}

	/**
	 * `native`: the session's agent has its own push-to-talk key and mode; they replace the
	 * settings' for the agent-native provider (the other providers ignore them).
	 */
	start(sessionId: string, target: TerminalTarget, native?: NativeVoiceBinding, toggle = false): Promise<void> {
		return this.serial(async () => {
			const same = this.active?.sessionId === sessionId;
			if (same && toggle && !this.active?.provider.toggle) return this.stopNow();
			if (this.active && !(same && toggle)) {
				const previous = this.active.sessionId;
				try {
					await this.stopNow();
				} catch (err) {
					throw new TerminalError('failed', `could not stop voice in ${previous}: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			const provider = this.active?.provider ?? this.createProvider(native);
			try {
				if (toggle && provider.toggle) {
					if (!(await provider.toggle(target))) {
						this.active = null;
						this.clearSafetyTimer();
						this.opts.onChange();
						return;
					}
				} else {
					await provider.start(target);
				}
			} catch (err) {
				if (err instanceof UnconfirmedVoiceStart) {
					this.active = { sessionId, target, provider, since: this.opts.now() };
					this.armSafetyTimer();
					this.opts.onChange();
				} else if (!this.active) provider.abort();
				throw err;
			}
			this.active = { sessionId, target, provider, since: this.opts.now() };
			this.armSafetyTimer();
			this.opts.onChange();
		});
	}

	stop(sessionId?: string, discardOnFailure = false): Promise<void> {
		return this.serial(async () => {
			if (sessionId === undefined || this.active?.sessionId === sessionId) await this.stopNow(discardOnFailure);
		});
	}

	/** Close native calls in their own consoles. A global toggle could target another foreground window. */
	shutdown(): Promise<void> {
		return this.serial(async () => {
			if (this.active?.provider.id === 'agent-native') await this.stopNow(true);
			else await this.abortNow();
		});
	}

	/** Clears timers and state immediately. A caller shutting down the bridge can await key release. */
	abortNow(): void | Promise<void> {
		const a = this.active;
		if (!a) return;
		this.active = null;
		this.clearSafetyTimer();
		const released = a.provider.abort();
		this.opts.onChange();
		return released;
	}

	/** Ends the dictation if it targets this session. */
	sessionGone(sessionId: string): void {
		if (this.active?.sessionId === sessionId) {
			void this.stop(sessionId, true);
		}
	}

	private async stopNow(discardOnFailure = false): Promise<void> {
		const a = this.active;
		if (!a) return;
		try {
			await a.provider.stop(a.target);
		} catch (err) {
			this.opts.logger.warn('voice: stop failed', err instanceof Error ? err.message : String(err));
			if (!discardOnFailure) throw err;
			a.provider.abort();
		}
		this.clearSafetyTimer();
		this.active = null;
		this.opts.onChange();
	}

	private serial<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.chain.then(fn, fn);
		this.chain = run.catch(() => {});
		return run;
	}

	private armSafetyTimer(): void {
		this.clearSafetyTimer();
		const max = this.opts.maxHoldMs ?? 5 * 60_000;
		this.safetyTimer = this.opts.timers.setTimeout(() => {
			this.safetyTimer = null;
			this.opts.logger.warn('voice: maximum dictation time reached, stopping');
			void this.stop().catch(() => {});
		}, max);
	}

	private clearSafetyTimer(): void {
		if (this.safetyTimer !== null) this.opts.timers.clearTimeout(this.safetyTimer);
		this.safetyTimer = null;
	}

	private createProvider(native?: NativeVoiceBinding): VoiceProvider {
		const deps: ProviderDeps = {
			terminal: this.opts.terminal,
			timers: this.opts.timers,
			logger: this.opts.logger,
			repeatMs: this.opts.repeatMs ?? 70,
			onFailure: (err) => {
				this.opts.logger.warn('voice: key repeat failed, stopping', err instanceof Error ? err.message : String(err));
				this.abortNow();
			},
		};
		const s = this.settings;
		switch (s.provider) {
			case 'windows-voice-typing':
				return windowsVoiceTypingProvider(deps);
			case 'hotkey':
				return hotkeyProvider(s.hotkey, s.hotkeyMode, deps);
			case 'agent-native':
			default:
				if (native?.screenState) return observedVoiceProvider(native.key, native.screenState, deps);
				return agentNativeProvider(native?.key ?? s.nativeKey, native?.mode ?? s.nativeMode, deps);
		}
	}
}
