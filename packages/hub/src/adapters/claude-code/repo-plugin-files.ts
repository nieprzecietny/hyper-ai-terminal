/**
 * Keeps integrations/claude-code/plugin identical to the embedded definitions (plugin-files.ts).
 * Repository tooling only (CLI `integration write-plugin-files` and the drift test); not used by
 * the installer and not part of what the Stream Deck plugin needs at run time.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { embeddedPluginFiles } from './plugin-files';

export function repoPluginDir(): string {
	// packages/hub/src/adapters/claude-code -> repo root
	return join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..', 'integrations', 'claude-code', 'plugin');
}

/** Files of the repository copy that differ from the embedded definitions (empty: in sync). */
export function repoPluginDrift(dir = repoPluginDir()): string[] {
	const drift: string[] = [];
	for (const f of embeddedPluginFiles()) {
		let current: Buffer | null = null;
		try {
			current = readFileSync(join(dir, ...f.rel.split('/')));
		} catch {
			current = null;
		}
		// A git checkout may convert line endings; the installer always writes the embedded bytes.
		const norm = (b: Buffer): string => b.toString('utf8').replace(/\r\n/g, '\n');
		if (!current || norm(current) !== norm(f.data)) drift.push(f.rel);
	}
	return drift;
}

export function writeRepoPluginFiles(dir = repoPluginDir()): string[] {
	const written: string[] = [];
	for (const f of embeddedPluginFiles()) {
		const dest = join(dir, ...f.rel.split('/'));
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, f.data);
		written.push(dest);
	}
	return written;
}
