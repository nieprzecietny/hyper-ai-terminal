import type { WindowsTerminalControllerOptions } from '@hat/protocol';
import { createController, type WindowsTerminalController, type WindowsTerminalControllerTuning } from './controller';

export type { FoundProcess, ProcessFacts, WindowsTerminalController, WindowsTerminalControllerTuning } from './controller';
export { canonicalChords, encodeInput, MAX_DELAY_MS } from './controller';
export { BridgeProcess, toTerminalErrorCode, type BridgeProcessOptions, type ReadyInfo } from './bridge-process';

/**
 * TerminalController for Windows Terminal, backed by `hat-bridge.exe serve` (native/bridge).
 *
 * start() resolves once the bridge is ready. It rejects with "unavailable" when the executable is
 * missing (no retries) or does not become ready in time (it keeps retrying in the background with
 * backoff, so `available` may turn true later). A bridge that dies is restarted with exponential
 * backoff; requests made meanwhile reject with "unavailable".
 */
export function createWindowsTerminalController(
	options: WindowsTerminalControllerOptions & WindowsTerminalControllerTuning,
): WindowsTerminalController {
	return createController(options);
}
