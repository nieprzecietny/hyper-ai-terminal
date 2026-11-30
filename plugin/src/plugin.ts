/**
 * Composition root of the Stream Deck plugin.
 *
 * Order matters: actions are registered before connect(). The hub, terminal and renderer are
 * created synchronously (degrading when they cannot be), started after connect, and the
 * plugin keeps running whatever fails.
 */
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import streamDeck from '@elgato/streamdeck';
import { createClaudeCodeAdapter, createCodexAdapter, createHub } from '@hat/hub';
import { createRenderer } from '@hat/render';
import { createWindowsTerminalController, type WindowsTerminalController } from '@hat/terminal';
import type { Logger } from '@hat/protocol';
import { ActionController } from './actions/controller';
import { registerActions } from './actions/sdk';
import { systemClock } from './clock';
import { DisplayEngine } from './display/engine';
import { IntegrationManager, integrationEntriesOf } from './integrations';
import { ACTIVITY_LINES } from './display/views';
import { composeRuntime } from './runtime/compose';
import { normalizeGlobalSettings, toHubSettings, type GlobalSettings } from './settings/global';
import { TerminalWindowTracker } from './terminal-windows';

function wrapLogger(): Logger {
	const sd = streamDeck.logger;
	const call = (level: 'debug' | 'info' | 'warn' | 'error', message: string, args: unknown[]): void => {
		try {
			sd[level](message, ...args);
		} catch {
			// logging must never throw
		}
	};
	return {
		debug: (m, ...a) => call('debug', m, a),
		info: (m, ...a) => call('info', m, a),
		warn: (m, ...a) => call('warn', m, a),
		error: (m, ...a) => call('error', m, a),
	};
}

const logger = wrapLogger();

process.on('unhandledRejection', (reason) => {
	logger.error(`unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`);
});
process.on('uncaughtException', (err) => {
	logger.error(`uncaught exception: ${err.stack ?? err.message}`);
});

/** bin/plugin.js -> bin/bridge/hat-bridge.exe */
const bridgePath = fileURLToPath(new URL('./bridge/hat-bridge.exe', import.meta.url));
/** The folder the hooks installer copies the bridge from (the plugin's own bin/bridge). */
const bridgeDir = dirname(bridgePath);

let globals: GlobalSettings = normalizeGlobalSettings({});

/** The bridge-backed controller, for the one thing the adapters need beyond the protocol: listing processes. */
let bridgeTerminal: WindowsTerminalController | null = null;

const runtime = composeRuntime(
	{
		createTerminal: (options) => (bridgeTerminal = createWindowsTerminalController(options)),
		createHub,
		createAdapters: () => [
			createClaudeCodeAdapter({ logger, integration: { bridgeDir } }),
			createCodexAdapter({
				integration: { bridgeDir },
				// The adapter reads the codex.exe processes for two things: a Codex window is on the deck
				// before its first prompt (Codex reports nothing until then), and a session whose agent
				// runs in Codex's background server gets its terminal. A rejection (no bridge) makes it
				// fall back to the hook's own process chain.
				listProcesses: () => (bridgeTerminal ? bridgeTerminal.findProcesses('codex.exe') : Promise.reject(new Error('terminal bridge is not available'))),
			}),
		],
		createRenderer,
		fileExists: existsSync,
	},
	{ bridgePath, logger, settings: toHubSettings(globals) },
);
const { hub, terminal } = runtime;

const windows = new TerminalWindowTracker(terminal, systemClock, logger);
const activityCache = new Map<string, ReturnType<typeof hub.getActivity>>();

const engine = new DisplayEngine({
	renderer: runtime.renderer,
	clock: systemClock,
	logger,
	getGlobals: () => globals,
	getInput: () => ({
		snapshot: hub.getSnapshot(),
		terminal: windows.state,
		activity: (sessionId) => {
			let entries = activityCache.get(sessionId);
			if (!entries) {
				entries = hub.getActivity(sessionId, ACTIVITY_LINES);
				activityCache.set(sessionId, entries);
			}
			return entries;
		},
	}),
});

engine.onVisibilityChange((actionId, count) => {
	if (actionId === 'terminal-dial') windows.setActive(count > 0);
});
windows.onChange(() => engine.invalidate((a) => a === 'terminal-dial'));

const subscriptions: (() => void)[] = [];
const safeSubscribe = (what: string, fn: () => () => void): void => {
	try {
		subscriptions.push(fn());
	} catch (err) {
		logger.error(`${what} subscription failed: ${String(err)}`);
	}
};
safeSubscribe('snapshot', () =>
	hub.subscribe(() => {
		activityCache.clear();
		engine.invalidate();
	}),
);
// One log line whenever the mix of sessions changes: counts only, never session content.
// It is the trail to look at when the deck shows something unexpected.
let lastSummary = '';
safeSubscribe('summary', () =>
	hub.subscribe((snapshot) => {
		const byPhase = new Map<string, number>();
		for (const s of snapshot.sessions) byPhase.set(s.phase, (byPhase.get(s.phase) ?? 0) + 1);
		const phases = [...byPhase].map(([phase, n]) => `${phase} ${n}`).join(', ') || 'none';
		const streamed = snapshot.sessions.filter((s) => !s.discoveredOnly).length;
		const summary =
			`sessions: ${snapshot.sessions.length} (${phases}); with live events: ${streamed}; ` +
			`waiting on user: ${snapshot.attentionQueue.length}; ingest ${snapshot.health.ingest}, terminal ${snapshot.health.terminal}`;
		if (summary !== lastSummary) {
			lastSummary = summary;
			logger.info(summary);
		}
	}),
);
safeSubscribe('activity', () =>
	hub.onActivity((entry) => {
		activityCache.delete(entry.sessionId);
		engine.invalidate((a) => a === 'activity-dial');
	}),
);

/** Hook installation for every adapter that offers one, keyed by agent id. */
const integrations = new IntegrationManager(integrationEntriesOf(runtime.adapters), logger);

const controller = new ActionController({
	hub,
	terminal,
	engine,
	windows,
	clock: systemClock,
	logger,
	globals: () => globals,
	integrations,
});

registerActions({ controller, engine, logger });

function applyGlobals(raw: unknown): void {
	globals = normalizeGlobalSettings(raw);
	try {
		hub.configure(toHubSettings(globals));
	} catch (err) {
		logger.warn(`hub.configure failed: ${String(err)}`);
	}
	engine.invalidate();
}

streamDeck.settings.onDidReceiveGlobalSettings((ev) => applyGlobals(ev.settings));

async function main(): Promise<void> {
	await streamDeck.connect();
	try {
		applyGlobals(await streamDeck.settings.getGlobalSettings());
	} catch (err) {
		logger.warn(`global settings unavailable: ${String(err)}`);
	}
	await runtime.start();
	if (runtime.problems.length > 0) logger.warn(`running degraded: ${runtime.problems.join('; ')}`);
	else logger.info('hub, terminal bridge and renderer are running');
	engine.invalidate();
	// Status only: hooks are never installed or updated without an explicit press.
	void integrations
		.checkAtStartup('open the settings of any Hyper AI Terminal key, expand "Plugin settings"')
		.catch((err: unknown) => logger.warn(`hooks status check failed: ${String(err)}`));
}

main().catch((err: unknown) => logger.error(`startup failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`));
