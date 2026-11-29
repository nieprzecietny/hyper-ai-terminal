/**
 * The Claude Code plugin that the integration installs, embedded in the code so that a packaged
 * Stream Deck plugin (which has no repository on disk) can install it. This module is the single
 * source of truth: integrations/claude-code/plugin/.claude-plugin/plugin.json and
 * integrations/claude-code/plugin/hooks/hooks.json are generated from it
 * (`npx tsx packages/hub/src/cli.ts integration write-plugin-files`) and a test fails when they drift.
 * hat-bridge.exe is not embedded: it comes from the bridge folder (the Stream Deck plugin's
 * bin/bridge, or native/bridge/dist in the repository).
 */

export const PLUGIN_VERSION = '0.2.0';

export const PLUGIN_MANIFEST = {
	name: 'hyper-ai-terminal',
	version: PLUGIN_VERSION,
	description:
		'Reports Claude Code session state (prompts, tools, permission dialogs, questions, turn ends) to the Hyper AI Terminal Stream Deck plugin over a local named pipe. Asynchronous, prints nothing, never blocks or alters Claude Code.',
	author: { name: 'Hyper AI Terminal' },
	homepage: 'https://github.com/nieprzecietny/hyper-ai-terminal',
	license: 'Apache-2.0',
} as const;

/** Hook events forwarded to the hub. Verified on Claude Code 2.1.332 (docs/research/claude-code.md). */
export const HOOK_EVENTS = [
	'SessionStart',
	'SessionEnd',
	'UserPromptSubmit',
	'PreToolUse',
	'PostToolUse',
	'PostToolUseFailure',
	'PermissionRequest',
	'PermissionDenied',
	'Notification',
	'Stop',
	'StopFailure',
	'SubagentStart',
	'SubagentStop',
	'PreCompact',
	'PostCompact',
	'Elicitation',
	'ElicitationResult',
	'CwdChanged',
] as const;

/**
 * Exec form (no shell) with `${CLAUDE_PLUGIN_ROOT}`. Asynchronous with a 10 s timeout, except
 * SessionEnd: an async SessionEnd hook can be cut off when Claude Code exits, so it runs
 * synchronously (the emitter exits within about 70 ms).
 */
export function hooksConfig(): { hooks: Record<string, { hooks: Record<string, unknown>[] }[]> } {
	const hooks: Record<string, { hooks: Record<string, unknown>[] }[]> = {};
	for (const event of HOOK_EVENTS) {
		const hook: Record<string, unknown> = {
			type: 'command',
			command: '${CLAUDE_PLUGIN_ROOT}/bin/hat-bridge.exe',
			args: ['emit', '--agent', 'claude-code', '--kind', 'hook'],
		};
		if (event === 'SessionEnd') hook['timeout'] = 5;
		else {
			hook['async'] = true;
			hook['timeout'] = 10;
		}
		hooks[event] = [{ hooks: [hook] }];
	}
	return { hooks };
}

export interface EmbeddedFile {
	/** Path inside the plugin folder, with forward slashes. */
	rel: string;
	data: Buffer;
}

/** The files of the plugin folder except bin/, byte for byte. */
export function embeddedPluginFiles(): EmbeddedFile[] {
	const json = (v: unknown): Buffer => Buffer.from(JSON.stringify(v, null, 2) + '\n', 'utf8');
	return [
		{ rel: '.claude-plugin/plugin.json', data: json(PLUGIN_MANIFEST) },
		{ rel: 'hooks/hooks.json', data: json(hooksConfig()) },
	];
}
