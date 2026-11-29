/**
 * Builds the hub, terminal controller and renderer, degrading instead of failing: a missing
 * bridge exe, a throwing factory or a failing start never stops the plugin from loading.
 */
import type {
	AgentAdapter,
	Hub,
	HubOptions,
	HubSettings,
	Logger,
	Renderer,
	TerminalController,
	WindowsTerminalControllerOptions,
} from '@hat/protocol';
import { degradedHub, fallbackRenderer, guardedRenderer, unavailableTerminal } from './fallbacks';

export interface RuntimeFactories {
	createTerminal(options: WindowsTerminalControllerOptions): TerminalController;
	createHub(options: HubOptions): Hub;
	createAdapters(): AgentAdapter[];
	createRenderer(): Renderer;
	fileExists(path: string): boolean;
}

export interface RuntimeOptions {
	bridgePath: string;
	logger: Logger;
	settings?: Partial<HubSettings>;
}

export interface Runtime {
	hub: Hub;
	terminal: TerminalController;
	renderer: Renderer;
	/** The agent adapters given to the hub (empty when they could not be created). */
	adapters: AgentAdapter[];
	/** Human-readable reasons for every degraded component; empty when everything is real. */
	readonly problems: string[];
	start(): Promise<void>;
	stop(): Promise<void>;
}

function describe(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export function composeRuntime(factories: RuntimeFactories, options: RuntimeOptions): Runtime {
	const { logger } = options;
	const problems: string[] = [];
	const problem = (text: string): void => {
		problems.push(text);
		logger.warn(text);
	};

	let terminal: TerminalController;
	if (!factories.fileExists(options.bridgePath)) {
		problem(`terminal bridge not found at ${options.bridgePath}; terminal control is disabled`);
		terminal = unavailableTerminal('terminal bridge is not installed');
	} else {
		try {
			terminal = factories.createTerminal({ bridgePath: options.bridgePath, logger });
		} catch (err) {
			problem(`terminal controller could not be created: ${describe(err)}`);
			terminal = unavailableTerminal('terminal controller failed');
		}
	}

	let adapters: AgentAdapter[] = [];
	try {
		adapters = factories.createAdapters();
	} catch (err) {
		problem(`agent adapters could not be created: ${describe(err)}`);
	}

	let hub: Hub;
	let hubIsReal = false;
	try {
		hub = factories.createHub({
			terminal,
			adapters,
			logger,
			...(options.settings ? { settings: options.settings } : {}),
		});
		hubIsReal = true;
	} catch (err) {
		problem(`hub could not be created: ${describe(err)}`);
		hub = degradedHub('hub is not running');
	}

	let renderer: Renderer;
	let renderFailures = 0;
	try {
		renderer = guardedRenderer(factories.createRenderer(), (err) => {
			// Log the first few failures only: a broken renderer would otherwise log every frame.
			if (renderFailures++ < 5) logger.error(`renderer failed: ${describe(err)}`);
		});
	} catch (err) {
		problem(`renderer could not be created: ${describe(err)}`);
		renderer = fallbackRenderer();
	}

	return {
		hub,
		terminal,
		renderer,
		adapters,
		problems,
		async start() {
			// The hub starts the terminal controller it was given (packages/hub). Without a real hub
			// the plugin still drives the terminal directly (tab and window navigation): start it here.
			if (!hubIsReal) {
				try {
					await terminal.start();
				} catch (err) {
					problem(`terminal bridge did not start: ${describe(err)}`);
				}
			}
			try {
				await hub.start();
			} catch (err) {
				problem(`hub did not start: ${describe(err)}`);
			}
			if (hubIsReal && !terminal.available && factories.fileExists(options.bridgePath)) {
				problem('terminal bridge is not available after start');
			}
		},
		async stop() {
			await hub.stop().catch((err: unknown) => logger.warn(`hub stop failed: ${describe(err)}`));
			if (!hubIsReal) await terminal.stop().catch((err: unknown) => logger.warn(`terminal stop failed: ${describe(err)}`));
		},
	};
}
