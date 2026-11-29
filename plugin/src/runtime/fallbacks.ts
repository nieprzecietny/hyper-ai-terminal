/**
 * Stand-ins used when a real component cannot be created, so that the plugin always loads and
 * shows a degraded state instead of dying.
 */
import {
	KEY_SIZE,
	SEGMENT_HEIGHT,
	SEGMENT_WIDTH,
	TerminalError,
	type CommandResult,
	type Hub,
	type HubSnapshot,
	type RenderResult,
	type Renderer,
	type TerminalController,
} from '@hat/protocol';

export function unavailableTerminal(reason: string): TerminalController {
	const fail = (): Promise<never> => Promise.reject(new TerminalError('unavailable', reason));
	return {
		available: false,
		start: () => Promise.resolve(),
		stop: () => Promise.resolve(),
		sendInput: fail,
		focus: fail,
		listWindows: fail,
		cycleTab: fail,
		cycleWindow: fail,
		selectTab: fail,
		focusWindow: fail,
		open: fail,
		scroll: fail,
		sendGlobalKeys: fail,
		isAlive: () => Promise.resolve(false),
	};
}

export function emptySnapshot(at: number, ingest: HubSnapshot['health']['ingest'] = 'error'): HubSnapshot {
	return {
		revision: 0,
		at,
		sessions: [],
		selectedSessionId: null,
		attentionQueue: [],
		voice: { active: false, sessionId: null, since: null, provider: 'agent-native' },
		health: { ingest, terminal: 'unavailable', integrations: {} },
	};
}

/** A hub that has no sessions and refuses every command. */
export function degradedHub(reason: string, now: () => number = Date.now): Hub {
	const snapshot = emptySnapshot(now());
	const refused = (): Promise<CommandResult> => Promise.resolve({ ok: false, reason: 'unavailable', message: reason });
	return {
		start: () => Promise.resolve(),
		stop: () => Promise.resolve(),
		getSnapshot: () => snapshot,
		subscribe: () => () => {},
		onActivity: () => () => {},
		getActivity: () => [],
		configure: () => {},
		select: () => {},
		selectRelative: () => null,
		selectNextAttention: () => null,
		acknowledge: () => {},
		resolveTarget: () => null,
		perform: refused,
		openSession: refused,
		ingest: () => {},
		dispatch: () => {},
	};
}

function placeholder(width: number, height: number): RenderResult {
	return {
		svg:
			`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
			`<rect width="${width}" height="${height}" fill="#101418"/>` +
			`<rect x="${width / 2 - 14}" y="${height / 2 - 3}" width="28" height="6" rx="3" fill="#5a6470"/>` +
			`</svg>`,
		nextFrameAt: null,
	};
}

export function fallbackRenderer(): Renderer {
	return {
		renderKey: () => placeholder(KEY_SIZE, KEY_SIZE),
		renderSegment: () => placeholder(SEGMENT_WIDTH, SEGMENT_HEIGHT),
	};
}

/** Wraps a renderer so that a throwing render call degrades to the placeholder. */
export function guardedRenderer(inner: Renderer, onError: (err: unknown) => void): Renderer {
	const fallback = fallbackRenderer();
	return {
		renderKey(view, ctx) {
			try {
				return inner.renderKey(view, ctx);
			} catch (err) {
				onError(err);
				return fallback.renderKey(view, ctx);
			}
		},
		renderSegment(view, ctx) {
			try {
				return inner.renderSegment(view, ctx);
			} catch (err) {
				onError(err);
				return fallback.renderSegment(view, ctx);
			}
		},
	};
}
