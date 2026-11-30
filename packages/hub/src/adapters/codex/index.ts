/**
 * The Codex CLI adapter (OpenAI's terminal agent). Same seam as Claude Code: hook payloads in,
 * AgentEvents out, and Codex's key map for commands. See docs/research/codex.md.
 */
import type { AgentAdapter, AgentIntegration, DiscoveredSession, IntegrationReport } from '@hat/protocol';
import { AGENT_CODEX } from '@hat/protocol';
import { createCodexIntegration, type CodexIntegrationOptions } from './integration';
import { codexCommandEffects, encodeCodexCommand } from './keys';
import { CodexNormalizer } from './normalize';
import { CodexTerminals, type CodexProcess } from './terminals';
import { CodexWindows } from './windows';
import { answerFollowUp } from './follow-ups';
import { codexVoice } from './voice';

export interface CodexAdapterOptions {
	integration?: CodexIntegrationOptions;
	/**
	 * Lists the running codex.exe processes (the terminal bridge does). With it the adapter finds
	 * the terminal of a session whose agent runs in Codex's background server, and shows a Codex
	 * window before its first prompt. Without it the hook's own process chain is used, which is
	 * right only for `codex --no-daemon`, and a session appears with its first prompt.
	 */
	listProcesses?: () => Promise<CodexProcess[]>;
}

/** Never lets a filesystem error escape as an exception: it becomes an "unknown" report. */
function guarded(integration: AgentIntegration): AgentIntegration {
	const wrap =
		(fn: (o?: { dryRun?: boolean }) => Promise<IntegrationReport>) =>
		async (o?: { dryRun?: boolean }): Promise<IntegrationReport> => {
			try {
				return await fn(o);
			} catch (err) {
				return { status: 'unknown', details: [`failed: ${err instanceof Error ? err.message : String(err)}`] };
			}
		};
	return {
		status: wrap(() => integration.status()),
		install: wrap((o) => integration.install(o)),
		uninstall: wrap((o) => integration.uninstall(o)),
	};
}

export function createCodexAdapter(options: CodexAdapterOptions = {}): AgentAdapter {
	const terminals = options.listProcesses ? new CodexTerminals({ listProcesses: options.listProcesses }) : undefined;
	const windows = terminals ? new CodexWindows(terminals) : undefined;
	const normalizer = new CodexNormalizer(terminals, windows);
	return {
		id: AGENT_CODEX,
		displayName: 'Codex',
		answerFollowUp,
		normalize: (envelope) => normalizer.normalize(envelope),
		encodeCommand: (command, session) => {
			try {
				return encodeCodexCommand(command, session);
			} catch {
				return null;
			}
		},
		commandEffects: (command, session, at) => {
			try {
				return codexCommandEffects(command, session, at);
			} catch {
				return [];
			}
		},
		/**
		 * Codex has no list of live sessions, and its terminal UI reports nothing until the first
		 * prompt. So the list is made from the terminal UI processes themselves (windows.ts): a
		 * Codex window is on the deck as soon as it is open, and the conversation that starts in it
		 * continues the same session. Entries carry no status: what a session does comes from hooks.
		 * Sessions that are not listed (no process listing, or a window that cannot be told apart)
		 * are checked by the hub through their process, which ends those whose process is gone
		 * (a closed tab fires no SessionEnd hook).
		 */
		discover: async (): Promise<DiscoveredSession[]> => {
			if (!terminals || !windows) return [];
			await terminals.refresh();
			return windows.discovered();
		},
		/** Polling is the only way a new Codex window is found, and a process listing is cheap. */
		discoverSteadily: terminals !== undefined,
		nativeVoice: codexVoice,
		integration: guarded(createCodexIntegration(options.integration)),
	};
}

export { createCodexIntegration, defaultCodexHome, TRUST_HINT } from './integration';
export type { CodexIntegrationOptions, CodexIntegration } from './integration';
export { CODEX_HOOK_EVENTS, CODEX_HOOKS_VERSION, hookCommand, inspectHooks, mergeHooks, removeHooks } from './hooks-file';
export { encodeCodexCommand, codexCommandEffects } from './keys';
export { CodexNormalizer, codexPid } from './normalize';
export { summarizeCodexTool, summarizePermission, patchFiles } from './summarize';
export { CodexTerminals, findTerminal, kindOf } from './terminals';
export type { CodexProcess, CodexProcessKind } from './terminals';
export { CodexWindows } from './windows';
