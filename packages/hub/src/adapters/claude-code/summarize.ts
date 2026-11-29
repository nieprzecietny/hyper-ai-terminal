/** Short human summaries of Claude Code tool calls. All output is truncated untrusted text. */
import { baseName, firstLine, isRecord, LIMITS, long, short, str } from '../../text';

export interface ToolSummary {
	summary?: string;
	detail?: string;
}

const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'NotebookRead']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'BashOutput', 'Monitor']);
const SEARCH_TOOLS = new Set(['Glob', 'Grep', 'LS']);
const AGENT_TOOLS = new Set(['Agent', 'Task']);

/** "mcp__server__tool" -> { server, tool } */
export function parseMcpTool(name: string): { server: string; tool: string } | null {
	const m = /^mcp__(.+?)__(.+)$/.exec(name);
	if (!m) return null;
	return { server: m[1]!.replace(/^plugin_[^_]+_/, ''), tool: m[2]! };
}

function hostAndPath(url: string): string {
	try {
		const u = new URL(url);
		return u.host + (u.pathname === '/' ? '' : u.pathname);
	} catch {
		return url;
	}
}

/** Display name of a tool: MCP tools become "server: tool". */
export function toolLabel(name: string): string {
	const mcp = parseMcpTool(name);
	return mcp ? `${mcp.server}: ${mcp.tool}` : name;
}

export function summarizeTool(toolName: string, input: unknown): ToolSummary {
	const i = isRecord(input) ? input : {};
	const out: ToolSummary = {};
	const set = (summary: unknown, detail?: unknown): ToolSummary => {
		const s = typeof summary === 'string' ? short(summary, LIMITS.summary) : undefined;
		const d = typeof detail === 'string' ? long(detail, LIMITS.detail) : undefined;
		if (s) out.summary = s;
		if (d) out.detail = d;
		return out;
	};

	if (SHELL_TOOLS.has(toolName)) {
		const cmd = str(i['command']);
		if (cmd) return set(firstLine(cmd, LIMITS.summary), cmd);
		return set(str(i['description']) ?? str(i['bash_id']) ?? str(i['shell_id']));
	}
	if (FILE_TOOLS.has(toolName)) {
		const path = str(i['file_path']) ?? str(i['notebook_path']) ?? str(i['path']);
		if (path) return set(baseName(path), path);
		return out;
	}
	if (SEARCH_TOOLS.has(toolName)) {
		const pattern = str(i['pattern']) ?? str(i['path']);
		const where = str(i['path']);
		const detail = pattern && where && pattern !== where ? `${pattern} in ${where}` : pattern;
		return set(pattern, detail);
	}
	if (AGENT_TOOLS.has(toolName)) {
		const desc = str(i['description']) ?? str(i['subagent_type']);
		return set(desc, str(i['prompt']));
	}
	switch (toolName) {
		case 'WebFetch': {
			const url = str(i['url']);
			return set(url ? hostAndPath(url) : undefined, url);
		}
		case 'WebSearch':
			return set(str(i['query']));
		case 'TodoWrite': {
			const todos = Array.isArray(i['todos']) ? i['todos'] : [];
			return set(`${todos.length} todo${todos.length === 1 ? '' : 's'}`);
		}
		case 'Skill':
			return set(str(i['skill']) ?? str(i['command']));
		case 'SlashCommand':
			return set(str(i['command']));
		case 'ToolSearch':
			return set(str(i['query']));
		case 'KillShell':
		case 'KillBash':
			return set(str(i['shell_id']) ?? str(i['bash_id']));
		case 'ExitPlanMode':
			return set(firstLine(str(i['plan']) ?? '', LIMITS.summary), str(i['plan']));
	}
	const mcp = parseMcpTool(toolName);
	if (mcp) {
		// The tool label already reads "server: tool"; the summary is the first argument.
		const first = firstStringValue(i);
		return set(first, first ? `${mcp.server}: ${mcp.tool} ${first}` : `${mcp.server}: ${mcp.tool}`);
	}
	const first = firstStringValue(i);
	return set(first, first);
}

function firstStringValue(obj: Record<string, unknown>): string | undefined {
	for (const v of Object.values(obj)) {
		if (typeof v === 'string' && v.trim() !== '') return v;
	}
	return undefined;
}

export interface QuestionInfo {
	summary?: string;
	detail?: string;
	options?: string[];
}

/** AskUserQuestion input: { questions: [{ question, header, options: [{ label, description }], multiSelect }] } */
export function summarizeQuestion(input: unknown): QuestionInfo {
	const i = isRecord(input) ? input : {};
	const questions = Array.isArray(i['questions']) ? i['questions'].filter(isRecord) : [];
	const first = questions[0];
	const out: QuestionInfo = {};
	if (!first) {
		const q = short(str(i['question']), LIMITS.summary);
		if (q) out.summary = q;
		return out;
	}
	const q = str(first['question']) ?? str(first['header']);
	const s = short(q, LIMITS.summary);
	if (s) out.summary = s;
	const more = questions.length > 1 ? `\n(+${questions.length - 1} more question${questions.length > 2 ? 's' : ''})` : '';
	const d = long(q ? q + more : undefined, LIMITS.detail);
	if (d) out.detail = d;
	const opts = Array.isArray(first['options'])
		? first['options']
				.map((o) => (isRecord(o) ? str(o['label']) : str(o)))
				.map((l) => short(l, 40))
				.filter((l): l is string => !!l)
				.slice(0, 12)
		: [];
	if (opts.length > 0) out.options = opts;
	return out;
}
