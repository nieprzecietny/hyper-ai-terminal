/**
 * The hook entries Hyper AI Terminal adds to Codex's user hooks file (`<codex home>/hooks.json`),
 * and the pure functions that merge them into, find them in and remove them from whatever the
 * user already has there. Nothing here touches the disk (see integration.ts).
 *
 * Shape of the file (https://developers.openai.com/codex/hooks):
 *   { "hooks": { "<Event>": [ { "matcher"?: "...", "hooks": [ { "type": "command", ... } ] } ] } }
 */
import { isRecord } from '../../text';

export const CODEX_HOOKS_VERSION = '0.1.0';

/** Hook events forwarded to the hub. Verified on Codex CLI 0.172.0 (docs/research/codex.md). */
export const CODEX_HOOK_EVENTS = [
	'SessionStart',
	'SessionEnd',
	'UserPromptSubmit',
	'PreToolUse',
	'PermissionRequest',
	'PostToolUse',
	'Stop',
	'Interrupt',
	'SubagentStart',
	'SubagentStop',
	'PreCompact',
	'PostCompact',
] as const;

const EMIT_ARGS = 'emit --agent codex --kind hook';
/** Recognises a handler this project wrote, wherever the executable was installed. */
const OURS = /hat-bridge\.exe\S*\s+emit\s+--agent\s+codex(\s|$)/i;

/**
 * The command line of one hook. Codex on Windows runs hook commands through PowerShell
 * (verified: the emitter's parent is powershell.exe). A plain path is written as is, which
 * cmd.exe would accept too; any other path goes through PowerShell's call operator.
 */
export function hookCommand(exePath: string): string {
	if (/^[A-Za-z0-9_.:\\-]+$/.test(exePath)) return `${exePath} ${EMIT_ARGS}`;
	return `& '${exePath.replace(/'/g, "''")}' ${EMIT_ARGS}`;
}

export type HookHandler = Record<string, unknown>;
export interface HookGroup {
	matcher?: string;
	hooks: HookHandler[];
}

/**
 * Asynchronous with a 10 s timeout, so a hook never holds Codex up (each one starts PowerShell,
 * about 0.3 s). SessionEnd cannot run in the background: Codex cancels unfinished background
 * hooks when the session ends. Its limit is 3 s, the most Codex allows.
 */
export function plannedGroup(event: string, exePath: string): HookGroup {
	const handler: HookHandler = { type: 'command', command: hookCommand(exePath) };
	if (event === 'SessionEnd') handler['timeout'] = 3;
	else {
		handler['async'] = true;
		handler['timeout'] = 10;
	}
	return { hooks: [handler] };
}

function isOurHandler(h: unknown): boolean {
	return isRecord(h) && h['type'] === 'command' && typeof h['command'] === 'string' && OURS.test(h['command']);
}

/** A matcher group that holds nothing but our handlers. */
export function isOurGroup(group: unknown): boolean {
	if (!isRecord(group) || !Array.isArray(group['hooks']) || group['hooks'].length === 0) return false;
	return group['hooks'].every(isOurHandler);
}

export interface HooksDocument {
	[key: string]: unknown;
	hooks: Record<string, unknown[]>;
}

/** Accepts the file's parsed content when it has the documented shape; null otherwise. */
export function asHooksDocument(value: unknown): HooksDocument | null {
	if (!isRecord(value)) return null;
	const hooks = value['hooks'];
	if (hooks === undefined) return { ...value, hooks: {} };
	if (!isRecord(hooks)) return null;
	for (const groups of Object.values(hooks)) if (!Array.isArray(groups)) return null;
	return value as HooksDocument;
}

export interface HooksInspection {
	/** Events that carry exactly the entry this version installs. */
	current: string[];
	/** Events this version installs that have no entry of ours. */
	missing: string[];
	/** Events whose entry of ours differs from what this version installs. */
	different: string[];
	/** Events we no longer install that still carry an entry of ours. */
	stale: string[];
	/** Number of our matcher groups found. */
	ours: number;
}

export function inspectHooks(doc: HooksDocument, exePath: string): HooksInspection {
	const out: HooksInspection = { current: [], missing: [], different: [], stale: [], ours: 0 };
	const wanted = new Set<string>(CODEX_HOOK_EVENTS);
	for (const [event, groups] of Object.entries(doc.hooks)) {
		const ours = groups.filter(isOurGroup);
		out.ours += ours.length;
		if (ours.length > 0 && !wanted.has(event)) out.stale.push(event);
	}
	for (const event of CODEX_HOOK_EVENTS) {
		const ours = (doc.hooks[event] ?? []).filter(isOurGroup);
		if (ours.length === 0) out.missing.push(event);
		else if (ours.length === 1 && JSON.stringify(ours[0]) === JSON.stringify(plannedGroup(event, exePath))) out.current.push(event);
		else out.different.push(event);
	}
	return out;
}

/** Removes every entry of ours and drops the events that held nothing else. Other content is kept as is. */
export function removeHooks(doc: HooksDocument): { doc: HooksDocument; removed: number } {
	let removed = 0;
	const hooks: Record<string, unknown[]> = {};
	for (const [event, groups] of Object.entries(doc.hooks)) {
		const rest = groups.filter((g) => !isOurGroup(g));
		removed += groups.length - rest.length;
		if (rest.length > 0 || groups.length === 0) hooks[event] = rest;
	}
	return { doc: { ...doc, hooks }, removed };
}

/** The document with this version's entries: ours replaced, everything else untouched and first. */
export function mergeHooks(doc: HooksDocument, exePath: string): HooksDocument {
	const { doc: cleaned } = removeHooks(doc);
	const hooks: Record<string, unknown[]> = { ...cleaned.hooks };
	for (const event of CODEX_HOOK_EVENTS) hooks[event] = [...(hooks[event] ?? []), plannedGroup(event, exePath)];
	return { ...cleaned, hooks };
}

/** True when nothing but an empty `hooks` object is left. */
export function isEmptyDocument(doc: HooksDocument): boolean {
	return Object.keys(doc.hooks).length === 0 && Object.keys(doc).every((k) => k === 'hooks');
}
