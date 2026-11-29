/**
 * Wire format between the native emitter (`hat-bridge.exe emit`) and the hub.
 * One JSON object per line on the named pipe. See docs/ARCHITECTURE.md section 5.
 */
import type { AgentId } from './session';

export interface ProcessRef {
	pid: number;
	/** Lower-cased executable file name, e.g. "claude.exe". */
	name: string;
}

export interface IngestEnvelope {
	v: 1;
	agent: AgentId;
	/** Source channel within the agent: "hook", "statusline", "notify", ... */
	kind: string;
	/** Epoch ms when the emitter ran. */
	at: number;
	/** The agent's raw JSON, untouched. Untrusted. */
	payload: unknown;
	env: {
		/** WT_SESSION: GUID of the Windows Terminal pane. */
		wtSession?: string;
		wtProfileId?: string;
		termProgram?: string;
	};
	process: {
		emitterPid: number;
		/** Ancestors of the emitter, nearest first, at most 8. */
		ancestors: ProcessRef[];
	};
}

/** Optional single-line answer from the hub. */
export interface IngestReply {
	ok: boolean;
	/** Text the emitter prints to stdout when it was started with --wait. */
	stdout?: string;
}
