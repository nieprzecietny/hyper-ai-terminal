import { join } from 'node:path';
import type { AgentAdapter, AgentIntegration, IntegrationReport, Logger } from '@hat/protocol';
import { AGENT_CLAUDE_CODE, NULL_LOGGER } from '@hat/protocol';
import { createClaudeDiscoverer, type ClaudeDiscovererOptions } from './discover';
import { createClaudeIntegration, defaultClaudeHome, type ClaudeIntegrationOptions } from './integration';
import { claudeCommandEffects, encodeClaudeCommand } from './keys';
import { ClaudeCodeNormalizer } from './normalize';

export interface ClaudeCodeAdapterOptions {
	/** Discovery options (registry dir defaults to `<claude home>/sessions`); false disables discovery. */
	discover?: ClaudeDiscovererOptions | false;
	integration?: ClaudeIntegrationOptions;
	/** Used for discovery source changes (info). Never receives payload contents. */
	logger?: Logger;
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

export function createClaudeCodeAdapter(options: ClaudeCodeAdapterOptions = {}): AgentAdapter {
	const normalizer = new ClaudeCodeNormalizer();
	const adapter: AgentAdapter = {
		id: AGENT_CLAUDE_CODE,
		displayName: 'Claude Code',
		normalize: (envelope) => normalizer.normalize(envelope),
		encodeCommand: (command, session) => {
			try {
				return encodeClaudeCommand(command, session);
			} catch {
				return null;
			}
		},
		commandEffects: (command, session, at) => {
			try {
				return claudeCommandEffects(command, session, at);
			} catch {
				return [];
			}
		},
		integration: guarded(createClaudeIntegration(options.integration)),
	};
	if (options.discover !== false) {
		const d = options.discover ?? {};
		const home = options.integration?.claudeHome ?? defaultClaudeHome();
		const logger = options.logger ?? NULL_LOGGER;
		let lastSummary = '';
		adapter.discover = createClaudeDiscoverer({
			...d,
			registryDir: d.registryDir ?? join(home, 'sessions'),
			onReport: (r) => {
				d.onReport?.(r);
				// Logged when the picture changes, so the log shows which source is in use and why.
				const cli = r.cli ? ('error' in r.cli ? `cli failed (${r.cli.error})` : `cli ${r.cli.sessions}`) : 'cli skipped';
				const summary = `${r.source}: registry ${r.registry.usable ? `${r.registry.sessions} live` : `unusable (${r.registry.reason})`}, ${r.registry.stale} stale, ${r.registry.ignored} ignored; ${cli}`;
				const key = summary.replace(/cli \d+|cli skipped/, 'cli');
				if (key !== lastSummary) {
					lastSummary = key;
					logger.info(`claude-code discovery: ${summary}`);
				}
			},
		});
	}
	return adapter;
}

export { parseAgentsJson, discoverClaudeSessions, createClaudeDiscoverer } from './discover';
export type { ClaudeDiscovererOptions, DiscoverReport } from './discover';
export { readSessionRegistry, parseRegistryEntry } from './registry';
export { createClaudeIntegration, PLUGIN_NAME, defaultClaudeHome } from './integration';
export { encodeClaudeCommand, claudeCommandEffects } from './keys';
export { ClaudeCodeNormalizer, claudePid } from './normalize';
export { summarizeTool, summarizeQuestion } from './summarize';
