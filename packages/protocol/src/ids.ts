/**
 * Identifiers shared by every component.
 */

export const PRODUCT_NAME = 'Hyper AI Terminal';

/** Stream Deck plugin UUID. The plugin folder is `${PLUGIN_UUID}.sdPlugin`. */
export const PLUGIN_UUID = 'pl.nieprzecietny.hyper-ai-terminal';
export const SD_PLUGIN_DIR = `${PLUGIN_UUID}.sdPlugin`;

/** Stream Deck SDK `DeviceType` of the Stream Deck +. */
export const DEVICE_TYPE_STREAM_DECK_PLUS = 7;

/** Actions placed on keys (`Controllers: ["Keypad"]`). */
export const KEY_ACTION_IDS = [
	'session-slot',
	'next-attention',
	'approve',
	'deny',
	'interrupt',
	'push-to-talk',
	'cycle-mode',
	'send-prompt',
	'send-keys',
	'new-session',
	'terminal-nav',
	'overview',
	'usage',
] as const;

/** Actions placed on dials (`Controllers: ["Encoder"]`); each draws one touch strip segment. */
export const DIAL_ACTION_IDS = ['session-dial', 'terminal-dial', 'answer-dial', 'activity-dial'] as const;

export const ACTION_IDS = [...KEY_ACTION_IDS, ...DIAL_ACTION_IDS] as const;

export type KeyActionId = (typeof KEY_ACTION_IDS)[number];
export type DialActionId = (typeof DIAL_ACTION_IDS)[number];
export type ActionId = (typeof ACTION_IDS)[number];

/** Full Stream Deck action UUID, e.g. `pl.nieprzecietny.hyper-ai-terminal.session-slot`. */
export function actionUuid(id: ActionId): string {
	return `${PLUGIN_UUID}.${id}`;
}

/** Names of the bundled Stream Deck + profiles. */
export const PROFILE_NAMES = {
	deck: 'Agent Deck',
	focus: 'Agent Focus',
} as const;

// ---------------------------------------------------------------------------
// Ingest pipe (see docs/ARCHITECTURE.md section 5.1)
// ---------------------------------------------------------------------------

export const PIPE_PREFIX = '\\\\.\\pipe\\';
export const PIPE_BASENAME = 'hyper-ai-terminal.v1';
/** Environment variable that overrides the pipe name (without the `\\.\pipe\` prefix). */
export const PIPE_ENV_OVERRIDE = 'HAT_PIPE';
/** Longest accepted line on the pipe, in bytes. */
export const MAX_ENVELOPE_BYTES = 8 * 1024 * 1024;

/** Pipe name (without prefix) for a Windows user name. The native emitter implements the same rule. */
export function pipeNameFor(username: string): string {
	const safe = username.toLowerCase().replace(/[^a-z0-9]/g, '_');
	return `${PIPE_BASENAME}.${safe || 'user'}`;
}

/** Full pipe path for the given environment (`HAT_PIPE` wins, otherwise derived from `USERNAME`). */
export function resolvePipePath(env: Record<string, string | undefined>): string {
	const override = env[PIPE_ENV_OVERRIDE];
	const name = override && override.trim() !== '' ? override.trim() : pipeNameFor(env['USERNAME'] ?? '');
	return name.startsWith(PIPE_PREFIX) ? name : `${PIPE_PREFIX}${name}`;
}
