/** Short human summaries of Codex tool calls. All output is truncated untrusted text. */
import { baseName, isRecord, LIMITS, long, short, str } from '../../text';
import { summarizeTool, toolLabel, type ToolSummary } from '../claude-code/summarize';

/** The tool Codex uses to ask the user a multiple-choice question (seen in Plan mode). */
export const QUESTION_TOOL = 'request_user_input';
const PATCH_TOOLS: ReadonlySet<string> = new Set(['apply_patch', 'Edit', 'Write']);

/** Display name of a Codex tool. "Bash" is whatever shell Codex uses (PowerShell on Windows). */
export function codexToolLabel(name: string): string {
	if (name === 'Bash') return 'Shell';
	if (PATCH_TOOLS.has(name)) return 'Edit';
	if (name === QUESTION_TOOL) return 'Question';
	return toolLabel(name);
}

/** File paths named by an apply_patch envelope ("*** Add File: x", "*** Update File: y", ...). */
export function patchFiles(patch: string): string[] {
	const out: string[] = [];
	const re = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;
	for (let m = re.exec(patch); m && out.length < 50; m = re.exec(patch)) {
		const path = m[1]!.trim();
		if (path !== '' && !out.includes(path)) out.push(path);
	}
	return out;
}

export function summarizeCodexTool(toolName: string, input: unknown): ToolSummary {
	const i = isRecord(input) ? input : {};
	if (PATCH_TOOLS.has(toolName)) {
		const patch = str(i['command']) ?? str(i['patch']) ?? str(i['input']);
		const files = patch ? patchFiles(patch) : [];
		const path = files[0] ?? str(i['file_path']) ?? str(i['path']);
		const out: ToolSummary = {};
		if (!path) return out;
		const more = files.length > 1 ? ` +${files.length - 1}` : '';
		const summary = short(baseName(path) + more, LIMITS.summary);
		const detail = long(files.length > 0 ? files.join('\n') : path, LIMITS.detail);
		if (summary) out.summary = summary;
		if (detail) out.detail = detail;
		return out;
	}
	// Shell commands, MCP tools and everything else follow the same shapes as Claude Code's.
	return summarizeTool(toolName, input);
}

/**
 * What an approval dialog is about. The command is what will run, so it is the summary; the
 * reason Codex gives (`tool_input.description`) leads the detail.
 */
export function summarizePermission(toolName: string, input: unknown): ToolSummary {
	if (!isRecord(input)) return summarizeCodexTool(toolName, input);
	// `description` is the dialog's reason, not an argument of the call.
	const { description, ...args } = input;
	const base = summarizeCodexTool(toolName, args);
	const reason = str(description);
	if (!reason) return base;
	const out: ToolSummary = { ...base };
	const detail = long(base.detail ? `${reason}\n${base.detail}` : reason, LIMITS.detail);
	if (detail) out.detail = detail;
	if (!out.summary) {
		const summary = short(reason, LIMITS.summary);
		if (summary) out.summary = summary;
	}
	return out;
}
