/**
 * Codex CLI hook payloads -> AgentEvents.
 * Verified against Codex CLI 0.172.0 on Windows (fixtures in packages/hub/test/fixtures/codex,
 * findings in docs/research/codex.md). Never throws: anything unexpected yields [].
 */
import { createHash } from 'node:crypto';
import type { AgentEvent, IngestEnvelope, ProcessRef, SessionContextPatch, TerminalRef } from '@hat/protocol';
import { AGENT_CODEX } from '@hat/protocol';
import { isRecord, LIMITS, num, short, str } from '../../text';
import { summarizeQuestion } from '../claude-code/summarize';
import { agentPid, parsePayload, SubagentTracker, terminalRefFor } from '../shared';
import { codexToolLabel, QUESTION_TOOL, summarizeCodexTool, summarizePermission } from './summarize';
import type { CodexTerminals } from './terminals';
import type { CodexWindows } from './windows';
import { answeredQuestions, ASYNC_QUESTION, offeredQuestions } from './follow-ups';

/** The Rust binary. The npm launcher (node.exe) sits above it and is attached to the same console. */
const CODEX_PROCESS_NAMES: ReadonlySet<string> = new Set(['codex.exe', 'codex']);

/** The agent process: the nearest ancestor called codex.exe, else the nearest that is not a shell. */
export function codexPid(ancestors: ProcessRef[]): number | undefined {
	return agentPid(ancestors, CODEX_PROCESS_NAMES);
}

export function codexTerminalRef(envelope: IngestEnvelope): Partial<TerminalRef> | undefined {
	return terminalRefFor(envelope, CODEX_PROCESS_NAMES);
}

const SESSION_SOURCES = ['startup', 'resume', 'clear', 'compact', 'fork'];

/** PermissionRequest omits tool_use_id. Its turn, tool and arguments are also present on PostToolUse. */
function dialogId(p: Record<string, unknown>): string {
	if (p['tool_name'] === QUESTION_TOOL && str(p['tool_use_id'])) return `question:${p['tool_use_id']}`;
	const input = p['tool_input'];
	let args: unknown = input;
	if (isRecord(input)) {
		// PermissionRequest adds `description` (the reason shown in the dialog) to the same input.
		const { description: _reason, ...rest } = input;
		args = rest;
	}
	const signature = JSON.stringify([p['turn_id'], p['agent_id'], p['tool_name'], args], (_key, value: unknown) =>
		isRecord(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])) : value);
	return createHash('sha256').update(signature).digest('hex');
}

export class CodexNormalizer {
	private readonly subagents = new SubagentTracker();

	/**
	 * `terminals`: finds the terminal of sessions whose hooks run in Codex's background server.
	 * Without it the hook's own process chain is used, which is right only when Codex runs its
	 * agent inside the terminal UI process.
	 * `windows`: names the hub session of an event, so that a window listed before its first
	 * prompt and the conversation that then starts in it are one session (windows.ts). Without it
	 * every event goes under Codex's own session id.
	 */
	constructor(
		private readonly terminals?: CodexTerminals,
		private readonly windows?: CodexWindows,
	) {}

	normalize(envelope: IngestEnvelope): AgentEvent[] {
		try {
			return this.normalizeUnsafe(envelope);
		} catch {
			return [];
		}
	}

	private normalizeUnsafe(envelope: IngestEnvelope): AgentEvent[] {
		if (!envelope || typeof envelope !== 'object' || envelope.kind !== 'hook') return [];
		const p = parsePayload(envelope.payload);
		if (!p) return [];
		// Codex's own id of the conversation. The trackers below are keyed by it; the events go out
		// under `agentSessionId`, which is the id of the conversation's window when that was listed first.
		const sessionId = str(p['session_id']);
		if (!sessionId || sessionId.length > 200) return [];
		const at = num(envelope.at) ?? Date.now();

		const context: SessionContextPatch = {};
		const cwd = str(p['cwd']);
		if (cwd) context.cwd = cwd;
		const mode = str(p['permission_mode']);
		if (mode) context.permissionMode = mode;
		// Codex sends the active model slug with every event except SessionEnd.
		const model = str(p['model']);
		if (model) context.model = { id: model };
		const fromHook = codexTerminalRef(envelope);
		const ancestors = Array.isArray(envelope.process?.ancestors) ? envelope.process.ancestors : [];
		const origin = ancestors.find((a) => a && typeof a.pid === 'number' && a.pid > 0 && CODEX_PROCESS_NAMES.has(String(a.name).toLowerCase()))?.pid;
		// With a process listing and a codex.exe in the chain, the hook may have run in the background
		// server rather than in the terminal: ask which terminal shows this session.
		const terminal = this.terminals && origin !== undefined ? this.terminals.resolve(cwd, origin, fromHook) : fromHook;
		if (terminal) context.terminal = terminal;
		const agentSessionId = this.windows ? this.windows.idFor(sessionId, cwd, terminal?.pid, at) : sessionId;

		const base = { agent: AGENT_CODEX, agentSessionId, at, context } as const;
		// Sub-agent hooks carry the parent's session id; `agent_id` tells them apart.
		const subagentId = str(p['agent_id']);
		const sub = subagentId ? { fromSubagent: true, subagentId } : {};
		const event = str(p['hook_event_name']) ?? '';
		const toolName = str(p['tool_name']) ?? '';
		const out: AgentEvent[] = [];
		const push = (e: Record<string, unknown>): void => {
			out.push({ ...base, ...e } as AgentEvent);
		};

		switch (event) {
			case 'SessionStart': {
				// In the terminal UI this fires with the first prompt, not when Codex opens.
				const source = str(p['source']);
				if (source !== 'compact') this.subagents.clear(sessionId);
				push({ type: 'session.started', ...(source && SESSION_SOURCES.includes(source) ? { source } : {}) });
				break;
			}
			case 'SessionEnd': {
				this.subagents.clear(sessionId);
				// Codex 0.172 always says "other": not worth showing.
				const reason = short(str(p['reason']), 40);
				push({ type: 'session.ended', ...(reason && reason !== 'other' ? { reason } : {}) });
				this.windows?.ended(sessionId);
				break;
			}
			case 'UserPromptSubmit': {
				if (subagentId) break;
				const ids = answeredQuestions(p['prompt']);
				if (ids.length) {
					push({ type: 'followups.answered', ids });
					break;
				}
				const text = short(str(p['prompt']), LIMITS.prompt);
				push({ type: 'prompt.submitted', ...(text ? { text } : {}) });
				break;
			}
			case 'PreToolUse': {
				if (!toolName) break;
				if (toolName === ASYNC_QUESTION) break;
				if (toolName === QUESTION_TOOL) {
					// No PermissionRequest follows: the question dialog opens right away.
					push({ type: 'question.asked', ...sub, dialogId: dialogId(p), kind: 'question', tool: codexToolLabel(toolName), ...summarizeQuestion(p['tool_input']) });
					break;
				}
				const { summary } = summarizeCodexTool(toolName, p['tool_input']);
				const toolUseId = str(p['tool_use_id']);
				push({
					type: 'tool.started',
					...sub,
					tool: codexToolLabel(toolName),
					...(summary ? { summary } : {}),
					...(toolUseId ? { toolUseId } : {}),
				});
				break;
			}
			case 'PostToolUse': {
				if (!toolName) break;
				if (toolName === ASYNC_QUESTION) {
					// accepted means the TUI received the questions. Its answers arrive as UserPromptSubmit.
					const reply = parsePayload(p['tool_response']);
					if (reply?.['accepted'] === true) {
						const questions = offeredQuestions(p['tool_input'], str(p['tool_use_id']), at);
						if (questions.length) push({ type: 'followups.offered', questions });
					}
					break;
				}
				const toolUseId = str(p['tool_use_id']);
				const id = dialogId(p);
				if (toolName === QUESTION_TOOL) push({ type: 'question.answered', ...sub, dialogId: id });
				// Codex reports no exit status here: a shell command that failed still arrives as PostToolUse.
				push({ type: 'tool.finished', ...sub, tool: codexToolLabel(toolName), dialogId: id, ok: true, ...(toolUseId ? { toolUseId } : {}) });
				break;
			}
			case 'PermissionRequest': {
				if (!toolName) break;
				const { summary, detail } = summarizePermission(toolName, p['tool_input']);
				// The dialog also offers "don't ask again" for some commands; the hook does not say when.
				push({
					type: 'permission.requested',
					dialogId: dialogId(p),
					...sub,
					tool: codexToolLabel(toolName),
					...(summary ? { summary } : {}),
					...(detail ? { detail } : {}),
				});
				break;
			}
			case 'Stop': {
				if (subagentId) break;
				// last_assistant_message is null when the turn ended with a proposed plan.
				const msg = short(str(p['last_assistant_message']), LIMITS.message);
				push({ type: 'turn.completed', ...(msg ? { lastMessage: msg } : {}) });
				break;
			}
			case 'Interrupt': {
				// Esc while working, and Esc on an approval dialog ("No, and tell Codex what to do differently").
				if (subagentId) break;
				push({ type: 'turn.interrupted' });
				break;
			}
			case 'SubagentStart': {
				if (!subagentId) break;
				const agentType = short(str(p['agent_type']), 40);
				if (this.subagents.start(sessionId, subagentId)) push({ type: 'subagent.started', ...(agentType ? { name: agentType } : {}) });
				break;
			}
			case 'SubagentStop': {
				if (!subagentId) break;
				if (this.subagents.stop(sessionId, subagentId)) push({ type: 'subagent.stopped' });
				break;
			}
			case 'PreCompact':
				push({ type: 'compact.started' });
				break;
			case 'PostCompact':
				push({ type: 'compact.finished' });
				break;
			default:
				break;
		}
		return out;
	}
}
