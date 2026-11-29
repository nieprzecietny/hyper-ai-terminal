import type { FocusResult, Logger, TerminalController, TerminalWindow } from '@hat/protocol';
import { NULL_LOGGER } from '@hat/protocol';

/**
 * A TerminalController that does nothing: for running the hub without the native bridge
 * (monitor, simulator demos). It never touches a real terminal; calls are only logged at debug.
 */
export function createNullTerminalController(options: { available?: boolean; logger?: Logger } = {}): TerminalController {
	const logger = options.logger ?? NULL_LOGGER;
	const available = options.available ?? true;
	const noFocus: FocusResult = { windowFocused: false, tabSelected: false };
	return {
		available,
		async start() {},
		async stop() {},
		async sendInput(target, input) {
			logger.debug(`null-terminal: sendInput pid=${target.pid} (${input.length} items) ignored`);
		},
		async focus(target) {
			logger.debug(`null-terminal: focus pid=${target.pid} ignored`);
			return noFocus;
		},
		async listWindows(): Promise<TerminalWindow[]> {
			return [];
		},
		async cycleTab() {
			return null;
		},
		async cycleWindow() {
			return null;
		},
		async selectTab() {},
		async focusWindow() {},
		async open() {},
		async scroll() {},
		async sendGlobalKeys() {},
		async isAlive() {
			return false;
		},
	};
}
