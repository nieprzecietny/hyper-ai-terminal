/** Helpers shared by the agent adapters: finding the agent process and reading hook payloads. */
import type { IngestEnvelope, ProcessRef, TerminalRef } from '@hat/protocol';
import { isRecord } from '../text';

/** Processes that may sit between the agent and the emitter (shell-form hooks, status line). */
export const INTERMEDIATE_PROCESS_NAMES: ReadonlySet<string> = new Set([
	'bash.exe',
	'sh.exe',
	'dash.exe',
	'zsh.exe',
	'cmd.exe',
	'powershell.exe',
	'pwsh.exe',
	'conhost.exe',
	'openconsole.exe',
	'env.exe',
	'timeout.exe',
	'hat-bridge.exe',
	'git-bash.exe',
	'mintty.exe',
]);

/** The agent process: the nearest ancestor with one of `agentNames`, else the nearest that is not a shell. */
export function agentPid(ancestors: ProcessRef[], agentNames: ReadonlySet<string>): number | undefined {
	const valid = ancestors.filter((a) => a && typeof a.pid === 'number' && a.pid > 0);
	const named = valid.find((a) => agentNames.has(String(a.name).toLowerCase()));
	if (named) return named.pid;
	const other = valid.find((a) => !INTERMEDIATE_PROCESS_NAMES.has(String(a.name).toLowerCase()));
	return other?.pid;
}

/** Where the session lives, from the emitter's process chain and Windows Terminal's pane id. */
export function terminalRefFor(envelope: IngestEnvelope, agentNames: ReadonlySet<string>): Partial<TerminalRef> | undefined {
	const ancestors = Array.isArray(envelope.process?.ancestors) ? envelope.process.ancestors : [];
	const pid = agentPid(ancestors, agentNames);
	const wt = typeof envelope.env?.wtSession === 'string' && envelope.env.wtSession !== '' ? envelope.env.wtSession : undefined;
	if (pid === undefined && wt === undefined) return undefined;
	const ref: Partial<TerminalRef> = { kind: wt ? 'windows-terminal' : 'unknown' };
	if (pid !== undefined) ref.pid = pid;
	if (wt) ref.wtSession = wt;
	return ref;
}

/** The hook payload as an object: the emitter embeds valid JSON verbatim and anything else as a string. */
export function parsePayload(payload: unknown): Record<string, unknown> | null {
	if (isRecord(payload)) return payload;
	if (typeof payload === 'string') {
		try {
			const parsed: unknown = JSON.parse(payload);
			return isRecord(parsed) ? parsed : null;
		} catch {
			return null;
		}
	}
	return null;
}

/** Keeps track of running sub-agents per session, so duplicate or unmatched stops are ignored. */
export class SubagentTracker {
	private readonly running = new Map<string, Set<string>>();
	start(session: string, agent: string): boolean {
		let set = this.running.get(session);
		if (!set) {
			if (this.running.size > 500) this.running.delete(this.running.keys().next().value as string);
			set = new Set();
			this.running.set(session, set);
		}
		if (set.has(agent)) return false;
		if (set.size > 200) return false;
		set.add(agent);
		return true;
	}
	stop(session: string, agent: string): boolean {
		return this.running.get(session)?.delete(agent) ?? false;
	}
	clear(session: string): void {
		this.running.delete(session);
	}
}
