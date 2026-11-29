/**
 * Claude Code hook and status line payloads -> AgentEvents.
 * Verified against Claude Code 2.1.332 on Windows (fixtures in packages/hub/test/fixtures/claude-code).
 * Never throws: anything unexpected yields [].
 */
import type { AgentEvent, IngestEnvelope, ProcessRef, SessionContextPatch, TerminalRef, UsageInfo } from '@hat/protocol';
import { AGENT_CLAUDE_CODE } from '@hat/protocol';
import { isRecord, LIMITS, long, num, short, str } from '../../text';
import { summarizeQuestion, summarizeTool, toolLabel } from './summarize';

/** Tools that are really dialogs for the user, not permissions. */
const QUESTION_TOOLS: Record<string, 'question' | 'plan'> = {
	AskUserQuestion: 'question',
	ExitPlanMode: 'plan',
};

const CLAUDE_PROCESS_NAMES = new Set(['claude.exe', 'claude']);
/** Processes that may sit between Claude and the emitter (shell-form hooks, status line). */
const INTERMEDIATE_PROCESS_NAMES = new Set([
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

/** The agent process: the nearest ancestor called claude.exe, else the nearest that is not a shell. */
export function claudePid(ancestors: ProcessRef[]): number | undefined {
	const valid = ancestors.filter((a) => a && typeof a.pid === 'number' && a.pid > 0);
	const named = valid.find((a) => CLAUDE_PROCESS_NAMES.has(String(a.name).toLowerCase()));
	if (named) return named.pid;
	const other = valid.find((a) => !INTERMEDIATE_PROCESS_NAMES.has(String(a.name).toLowerCase()));
	return other?.pid;
}

export function terminalRefFrom(envelope: IngestEnvelope): Partial<TerminalRef> | undefined {
	const ancestors = Array.isArray(envelope.process?.ancestors) ? envelope.process.ancestors : [];
	const pid = claudePid(ancestors);
	const wt = typeof envelope.env?.wtSession === 'string' && envelope.env.wtSession !== '' ? envelope.env.wtSession : undefined;
	if (pid === undefined && wt === undefined) return undefined;
	const ref: Partial<TerminalRef> = { kind: wt ? 'windows-terminal' : 'unknown' };
	if (pid !== undefined) ref.pid = pid;
	if (wt) ref.wtSession = wt;
	return ref;
}

function parsePayload(payload: unknown): Record<string, unknown> | null {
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

function errorText(p: Record<string, unknown>): string {
	const e = p['error'];
	if (typeof e === 'string' && e.trim() !== '') return e;
	if (isRecord(e)) {
		const m = str(e['message']) ?? str(e['type']);
		if (m) return m;
	}
	return (
		str(p['error_message']) ??
		str(p['message']) ??
		str(p['error_type']) ??
		str(p['reason']) ??
		str(p['matcher']) ??
		str(p['stop_reason']) ??
		'Turn failed'
	);
}

/** Synthetic prompts (sub-agent reports, task notifications) start with an XML-ish tag. */
function promptText(prompt: unknown): string | undefined {
	if (typeof prompt !== 'string') return undefined;
	const tag = /^\s*<([a-zA-Z][\w-]*)[\s>]/.exec(prompt);
	if (tag) return `[${tag[1]}]`;
	return short(prompt, LIMITS.prompt);
}

/** Keeps track of running sub-agents per session, so duplicate or unmatched stops are ignored. */
class SubagentTracker {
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

export class ClaudeCodeNormalizer {
	private readonly subagents = new SubagentTracker();

	normalize(envelope: IngestEnvelope): AgentEvent[] {
		try {
			return this.normalizeUnsafe(envelope);
		} catch {
			return [];
		}
	}

	private normalizeUnsafe(envelope: IngestEnvelope): AgentEvent[] {
		if (!envelope || typeof envelope !== 'object') return [];
		const p = parsePayload(envelope.payload);
		if (!p) return [];
		const agentSessionId = str(p['session_id']);
		if (!agentSessionId || agentSessionId.length > 200) return [];
		const at = num(envelope.at) ?? Date.now();
		const agent = AGENT_CLAUDE_CODE;

		const context: SessionContextPatch = {};
		const cwd = str(p['cwd']);
		if (cwd) context.cwd = cwd;
		const mode = str(p['permission_mode']);
		if (mode) context.permissionMode = mode;
		const title = str(p['session_title']) ?? str(p['session_name']);
		if (title) context.title = title;
		const terminal = terminalRefFrom(envelope);
		if (terminal) context.terminal = terminal;

		const base = { agent, agentSessionId, at, context } as const;
		const subagentId = str(p['agent_id']);

		if (envelope.kind === 'statusline') return this.statusLine(p, base);
		if (envelope.kind !== 'hook') return [];

		const sub = subagentId ? { fromSubagent: true, subagentId } : {};
		const event = str(p['hook_event_name']) ?? '';
		const toolName = str(p['tool_name']) ?? '';
		const out: AgentEvent[] = [];
		const push = (e: Record<string, unknown>): void => {
			out.push({ ...base, ...e } as AgentEvent);
		};

		switch (event) {
			case 'SessionStart': {
				const source = str(p['source']);
				const model = str(p['model']);
				if (model) context.model = { id: model };
				const allowed = ['startup', 'resume', 'clear', 'compact', 'fork'];
				if (source !== 'compact') this.subagents.clear(agentSessionId);
				push({ type: 'session.started', ...(source && allowed.includes(source) ? { source } : {}) });
				break;
			}
			case 'SessionEnd': {
				this.subagents.clear(agentSessionId);
				const reason = short(str(p['reason']), 40);
				push({ type: 'session.ended', ...(reason ? { reason } : {}) });
				break;
			}
			case 'UserPromptSubmit': {
				if (subagentId) break;
				const text = promptText(p['prompt']);
				push({ type: 'prompt.submitted', ...(text ? { text } : {}) });
				break;
			}
			case 'PreToolUse': {
				if (!toolName) break;
				const q = QUESTION_TOOLS[toolName];
				if (q) {
					push({ type: 'question.asked', ...sub, ...this.questionFields(q, toolName, p['tool_input']) });
					break;
				}
				const { summary } = summarizeTool(toolName, p['tool_input']);
				const toolUseId = str(p['tool_use_id']);
				push({
					type: 'tool.started',
					...sub,
					tool: toolLabel(toolName),
					...(summary ? { summary } : {}),
					...(toolUseId ? { toolUseId } : {}),
				});
				break;
			}
			case 'PostToolUse':
			case 'PostToolUseFailure': {
				if (!toolName) break;
				const ok = event === 'PostToolUse';
				const interrupted = p['is_interrupt'] === true;
				const toolUseId = str(p['tool_use_id']);
				if (QUESTION_TOOLS[toolName]) push({ type: 'question.answered', ...sub });
				push({
					type: 'tool.finished',
					...sub,
					tool: toolLabel(toolName),
					ok,
					...(interrupted ? { interrupted } : {}),
					...(toolUseId ? { toolUseId } : {}),
				});
				if (interrupted && !subagentId) push({ type: 'turn.interrupted' });
				break;
			}
			case 'PermissionRequest': {
				if (!toolName) break;
				const q = QUESTION_TOOLS[toolName];
				if (q) {
					push({ type: 'question.asked', ...sub, ...this.questionFields(q, toolName, p['tool_input']) });
					break;
				}
				const { summary, detail } = summarizeTool(toolName, p['tool_input']);
				const suggestions = Array.isArray(p['permission_suggestions']) ? p['permission_suggestions'].length : 0;
				// Claude Code's dialog: "1. Yes", then "2. Yes, and don't ask again ..." when it can
				// offer a rule (that is when it sends suggestions), and "No" last. Best effort labels.
				const options = suggestions > 0 ? ['Yes', "Yes, and don't ask again", 'No'] : ['Yes', 'No'];
				push({
					type: 'permission.requested',
					...sub,
					tool: toolLabel(toolName),
					...(summary ? { summary } : {}),
					...(detail ? { detail } : {}),
					options,
				});
				break;
			}
			case 'PermissionDenied': {
				const tool = toolName ? toolLabel(toolName) : 'tool';
				push({ type: 'permission.resolved', ...sub, outcome: 'denied' });
				const reason = short(str(p['reason']) ?? str(p['message']), LIMITS.summary);
				push({ type: 'notice', message: reason ? `${tool} denied: ${reason}` : `${tool} denied` });
				break;
			}
			case 'Notification':
				this.notification(p, push);
				break;
			case 'Stop': {
				if (subagentId) break;
				const msg = short(str(p['last_assistant_message']), LIMITS.message);
				push({ type: 'turn.completed', ...(msg ? { lastMessage: msg } : {}) });
				break;
			}
			case 'StopFailure': {
				if (subagentId) break;
				push({ type: 'turn.failed', error: short(errorText(p), LIMITS.error) ?? 'Turn failed' });
				break;
			}
			case 'SubagentStart': {
				const agentType = str(p['agent_type']);
				if (!subagentId || !agentType) break; // internal forked helpers have no type
				if (this.subagents.start(agentSessionId, subagentId)) push({ type: 'subagent.started', name: short(agentType, 40) });
				break;
			}
			case 'SubagentStop': {
				if (!subagentId) break;
				// Fires twice for background agents and also for internal helpers that never "started".
				if (this.subagents.stop(agentSessionId, subagentId)) push({ type: 'subagent.stopped' });
				break;
			}
			case 'PreCompact':
				push({ type: 'compact.started' });
				break;
			case 'PostCompact':
				push({ type: 'compact.finished' });
				break;
			case 'Elicitation': {
				const server = short(str(p['mcp_server_name']) ?? str(p['server_name']) ?? str(p['mcp_server']), 40);
				const message = str(p['message']) ?? str(p['title']);
				push({
					type: 'question.asked',
					kind: 'elicitation',
					...(server ? { tool: server } : {}),
					...(message ? { summary: short(message, LIMITS.summary), detail: long(message, LIMITS.detail) } : {}),
				});
				break;
			}
			case 'ElicitationResult':
				push({ type: 'question.answered' });
				break;
			case 'CwdChanged': {
				const next = str(p['new_cwd']) ?? str(p['cwd']);
				if (next) context.cwd = next;
				push({ type: 'context.updated' });
				break;
			}
			case 'PostModelSwitch':
			case 'PreModelSwitch': {
				if (event === 'PreModelSwitch') break;
				const m = p['model'] ?? p['new_model'] ?? p['to_model'] ?? p['to'];
				const id = typeof m === 'string' ? m : isRecord(m) ? str(m['id']) : undefined;
				const displayName = isRecord(m) ? str(m['display_name']) : undefined;
				if (id || displayName) context.model = { ...(id ? { id } : {}), ...(displayName ? { displayName } : {}) };
				push({ type: 'context.updated' });
				break;
			}
			default:
				break;
		}
		return out;
	}

	private questionFields(kind: 'question' | 'plan', tool: string, input: unknown): Record<string, unknown> {
		if (kind === 'question') {
			const q = summarizeQuestion(input);
			return { kind, tool, ...q };
		}
		const { summary, detail } = summarizeTool(tool, input);
		return { kind, tool, summary: summary ?? 'Plan ready', ...(detail ? { detail } : {}) };
	}

	private notification(p: Record<string, unknown>, push: (e: Record<string, unknown>) => void): void {
		const type = str(p['notification_type']) ?? '';
		const message = short(str(p['message']), LIMITS.summary);
		const title = short(str(p['title']), 40);
		switch (type) {
			case 'permission_prompt':
				// Fires about 6 s after the dialog opened; the dialog is normally known from
				// PermissionRequest already. Treated as an observation: it only fills a gap.
				push({ type: 'status.observed', status: 'waiting', waitingFor: 'permission prompt' });
				break;
			case 'idle_prompt':
				push({ type: 'status.observed', status: 'idle' });
				break;
			case 'elicitation_dialog':
			case 'elicitation_url_dialog':
				push({ type: 'question.asked', kind: 'elicitation', ...(message ? { summary: message } : {}) });
				break;
			case 'elicitation_complete':
			case 'elicitation_response':
				push({ type: 'question.answered' });
				break;
			default:
				if (message) push({ type: 'notice', message, ...(title ? { title } : {}) });
		}
	}

	private statusLine(
		p: Record<string, unknown>,
		base: { agent: string; agentSessionId: string; at: number; context: SessionContextPatch },
	): AgentEvent[] {
		const context = base.context;
		const ws = isRecord(p['workspace']) ? p['workspace'] : {};
		const dir = str(ws['current_dir']);
		if (dir) context.cwd = dir;
		const model = isRecord(p['model']) ? p['model'] : null;
		if (model) {
			const id = str(model['id']);
			const displayName = str(model['display_name']);
			if (id || displayName) context.model = { ...(id ? { id } : {}), ...(displayName ? { displayName } : {}) };
		}
		const usage: UsageInfo = { at: base.at };
		const cw = isRecord(p['context_window']) ? p['context_window'] : {};
		const pct = num(cw['used_percentage']);
		if (pct !== undefined) usage.contextUsedPct = clampPct(pct);
		const size = num(cw['context_window_size']);
		if (size !== undefined) usage.contextWindowSize = size;
		const cost = isRecord(p['cost']) ? p['cost'] : {};
		const usd = num(cost['total_cost_usd']);
		if (usd !== undefined) usage.costUsd = usd;
		const added = num(cost['total_lines_added']);
		if (added !== undefined) usage.linesAdded = added;
		const removed = num(cost['total_lines_removed']);
		if (removed !== undefined) usage.linesRemoved = removed;
		const rl = isRecord(p['rate_limits']) ? p['rate_limits'] : {};
		const five = isRecord(rl['five_hour']) ? rl['five_hour'] : {};
		const seven = isRecord(rl['seven_day']) ? rl['seven_day'] : {};
		const fivePct = num(five['used_percentage']);
		if (fivePct !== undefined) usage.rateLimitFiveHourPct = clampPct(fivePct);
		const resets = num(five['resets_at']);
		if (resets !== undefined) usage.rateLimitFiveHourResetsAt = resets < 1e12 ? resets * 1000 : resets;
		const sevenPct = num(seven['used_percentage']);
		if (sevenPct !== undefined) usage.rateLimitSevenDayPct = clampPct(sevenPct);
		return [{ ...base, type: 'usage.updated', usage }];
	}
}

function clampPct(v: number): number {
	return Math.max(0, Math.min(100, v));
}
