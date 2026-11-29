import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createClaudeIntegration, PLUGIN_NAME } from '../src/adapters/claude-code/integration';
import { REPO_ROOT } from './helpers';

const ROOT = join(REPO_ROOT, '.tmp', 'hub', 'test-homes', `run-${process.pid}`);
const REAL_SOURCE = join(REPO_ROOT, 'integrations', 'claude-code', 'plugin');
/** The shipped manifest and hooks, without bin/ (which may or may not hold a built bridge). */
const SOURCE = join(ROOT, 'plugin-source');
rmSync(SOURCE, { recursive: true, force: true });
cpSync(join(REAL_SOURCE, '.claude-plugin'), join(SOURCE, '.claude-plugin'), { recursive: true });
cpSync(join(REAL_SOURCE, 'hooks'), join(SOURCE, 'hooks'), { recursive: true });
let home: string;
let bridge: string;
let k = 0;

function hashTree(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (d: string, rel: string): void => {
		for (const name of readdirSync(d, { withFileTypes: true })) {
			const full = join(d, name.name);
			if (name.isDirectory()) walk(full, rel + name.name + '/');
			else out[rel + name.name] = createHash('sha256').update(readFileSync(full)).digest('hex');
		}
	};
	if (existsSync(dir)) walk(dir, '');
	return out;
}

beforeEach(() => {
	home = join(ROOT, `home-${++k}`);
	bridge = join(ROOT, `bridge-${k}`);
	rmSync(home, { recursive: true, force: true });
	mkdirSync(join(home, 'skills', 'someone-elses-skill'), { recursive: true });
	writeFileSync(join(home, 'skills', 'someone-elses-skill', 'SKILL.md'), '---\nname: x\n---\n');
	writeFileSync(join(home, 'settings.json'), JSON.stringify({ model: 'opus', hooks: { Stop: [] }, statusLine: { type: 'command', command: 'my-line' } }, null, 2));
	mkdirSync(bridge, { recursive: true });
	writeFileSync(join(bridge, 'hat-bridge.exe'), 'MZ fake bridge');
	writeFileSync(join(bridge, 'hat-bridge.exe.config'), '<configuration/>');
});

afterAll(() => {
	rmSync(ROOT, { recursive: true, force: true });
});

let clock = Date.UTC(2026, 10, 29, 12, 0, 0);
const integ = (extra: Partial<Parameters<typeof createClaudeIntegration>[0]> = {}) =>
	createClaudeIntegration({ claudeHome: home, pluginSourceDir: SOURCE, bridgeDir: bridge, now: () => (clock += 1000), ...extra });

describe('claude-code integration installer (skills-dir plugin)', () => {
	it('installs idempotently, reports status, and leaves unrelated configuration untouched', async () => {
		const unrelatedBefore = { settings: readFileSync(join(home, 'settings.json'), 'utf8'), other: hashTree(join(home, 'skills', 'someone-elses-skill')) };
		const i = integ();
		expect((await i.status()).status).toBe('missing');

		const dry = await i.install({ dryRun: true });
		expect(dry.status).toBe('missing');
		expect(dry.details.join('\n')).toContain('would create');
		expect(existsSync(i.targetDir)).toBe(false);

		const done = await i.install();
		expect(done.status).toBe('installed');
		expect(i.targetDir).toBe(join(home, 'skills', PLUGIN_NAME));
		const installed = hashTree(i.targetDir);
		expect(Object.keys(installed).sort()).toEqual(
			['.claude-plugin/plugin.json', '.hat-install.json', 'bin/hat-bridge.exe', 'bin/hat-bridge.exe.config', 'hooks/hooks.json'].sort(),
		);
		expect(readFileSync(join(i.targetDir, 'hooks', 'hooks.json'), 'utf8')).toBe(readFileSync(join(REAL_SOURCE, 'hooks', 'hooks.json'), 'utf8'));
		expect((await i.status()).status).toBe('installed');

		const again = await i.install();
		expect(again.status).toBe('installed');
		expect(again.details.join('\n')).toContain('nothing to do');
		expect(existsSync(join(home, 'backups', PLUGIN_NAME))).toBe(false);

		expect(readFileSync(join(home, 'settings.json'), 'utf8')).toBe(unrelatedBefore.settings);
		expect(hashTree(join(home, 'skills', 'someone-elses-skill'))).toEqual(unrelatedBefore.other);
		expect(readdirSync(join(home, 'skills')).sort()).toEqual([PLUGIN_NAME, 'someone-elses-skill']);
	});

	it('detects an outdated install and backs it up before replacing it', async () => {
		const i = integ();
		await i.install();
		writeFileSync(join(i.targetDir, 'bin', 'hat-bridge.exe'), 'old bridge');
		writeFileSync(join(i.targetDir, 'stray.txt'), 'left over');
		const st = await i.status();
		expect(st.status).toBe('outdated');
		expect(st.details.join('\n')).toMatch(/changed: bin\/hat-bridge.exe/);
		expect(st.details.join('\n')).toMatch(/stray.txt/);
		const r = await i.install();
		expect(r.status).toBe('installed');
		const backups = readdirSync(join(home, 'backups', PLUGIN_NAME));
		expect(backups).toHaveLength(1);
		expect(backups[0]).toMatch(/before-install$/);
		expect(readFileSync(join(home, 'backups', PLUGIN_NAME, backups[0]!, 'bin', 'hat-bridge.exe'), 'utf8')).toBe('old bridge');
		expect(existsSync(join(i.targetDir, 'stray.txt'))).toBe(false);
		expect((await i.status()).status).toBe('installed');
	});

	it('uninstalls reversibly (backup) and idempotently', async () => {
		const i = integ();
		await i.install();
		const dry = await i.uninstall({ dryRun: true });
		expect(dry.details.join('\n')).toContain('would remove');
		expect(existsSync(i.targetDir)).toBe(true);
		const r = await i.uninstall();
		expect(r.status).toBe('missing');
		expect(existsSync(i.targetDir)).toBe(false);
		const backups = readdirSync(join(home, 'backups', PLUGIN_NAME));
		expect(backups.some((b) => b.endsWith('before-uninstall'))).toBe(true);
		expect((await i.uninstall()).details.join('\n')).toContain('nothing to do');
		expect((await i.status()).status).toBe('missing');
		// Reinstall from the backup state works.
		expect((await i.install()).status).toBe('installed');
	});

	it('refuses to touch a folder of the same name that is not ours', async () => {
		const target = join(home, 'skills', PLUGIN_NAME);
		mkdirSync(join(target, '.claude-plugin'), { recursive: true });
		writeFileSync(join(target, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'something-else' }));
		const before = hashTree(target);
		const i = integ();
		expect((await i.status()).status).toBe('unknown');
		expect((await i.install()).status).toBe('unknown');
		expect((await i.uninstall()).status).toBe('unknown');
		expect(hashTree(target)).toEqual(before);
	});

	it('refuses to install without the bridge executable', async () => {
		const i = integ({ bridgeDir: join(ROOT, 'no-such-bridge') });
		const r = await i.install();
		expect(r.status).toBe('missing');
		expect(r.details.join('\n')).toContain('hat-bridge.exe not found');
		expect(existsSync(i.targetDir)).toBe(false);
	});

	it('status line (opt-in): wraps the existing command, is idempotent, and restores it exactly', async () => {
		const i = integ();
		expect((await i.installStatusLine()).status).toBe('missing'); // plugin not installed yet
		await i.install();
		const original = readFileSync(join(home, 'settings.json'), 'utf8');
		expect((await i.installStatusLine({ dryRun: true })).status).toBe('missing');
		expect(readFileSync(join(home, 'settings.json'), 'utf8')).toBe(original);

		expect((await i.installStatusLine()).status).toBe('installed');
		const wired = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'));
		expect(wired.model).toBe('opus');
		expect(wired.hooks).toEqual({ Stop: [] });
		expect(wired.statusLine.type).toBe('command');
		expect(wired.statusLine.command).toContain('/skills/hyper-ai-terminal/bin/hat-bridge.exe');
		expect(wired.statusLine.command).toContain('statusline --agent claude-code');
		expect(wired.statusLine.command).toContain('( my-line )');
		expect((await i.statusLineStatus()).status).toBe('installed');
		expect((await i.installStatusLine()).details.join('\n')).toContain('nothing to do');

		expect((await i.uninstallStatusLine()).status).toBe('missing');
		expect(JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'))).toEqual(JSON.parse(original));
		expect((await i.uninstallStatusLine()).details.join('\n')).toContain('nothing to restore');
	});

	it('status line: uninstalling the plugin restores it; a user edit in between is respected', async () => {
		writeFileSync(join(home, 'settings.json'), '{\n\t"theme": "dark"\n}\n');
		const i = integ();
		await i.install();
		await i.installStatusLine();
		expect(JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8')).statusLine.command).not.toContain('(');
		await i.uninstall();
		expect(JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'))).toEqual({ theme: 'dark' });
		expect(readFileSync(join(home, 'settings.json'), 'utf8')).toContain('\t"theme"');

		await i.install();
		await i.installStatusLine();
		const edited = { theme: 'dark', statusLine: { type: 'command', command: 'user-changed-it' } };
		writeFileSync(join(home, 'settings.json'), JSON.stringify(edited));
		expect((await i.uninstallStatusLine()).status).toBe('unknown');
		expect(JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'))).toEqual(edited);
	});

	it('status line: refuses to edit an invalid settings.json', async () => {
		writeFileSync(join(home, 'settings.json'), '{ "broken": ');
		const i = integ();
		await i.install();
		expect((await i.installStatusLine()).status).toBe('unknown');
		expect(readFileSync(join(home, 'settings.json'), 'utf8')).toBe('{ "broken": ');
	});

	it('uses a bridge already present in the plugin bin/ (after copy-bridge.mjs)', async () => {
		const withBin = join(ROOT, `plugin-with-bin-${k}`);
		cpSync(SOURCE, withBin, { recursive: true });
		mkdirSync(join(withBin, 'bin'), { recursive: true });
		writeFileSync(join(withBin, 'bin', 'hat-bridge.exe'), 'MZ copied bridge');
		writeFileSync(join(withBin, 'bin', '.gitkeep'), '');
		const i = integ({ pluginSourceDir: withBin, bridgeDir: join(ROOT, 'no-such-bridge') });
		expect((await i.install()).status).toBe('installed');
		expect(readFileSync(join(i.targetDir, 'bin', 'hat-bridge.exe'), 'utf8')).toBe('MZ copied bridge');
		expect(existsSync(join(i.targetDir, 'bin', '.gitkeep'))).toBe(false);
	});

	it('reports when the user disabled the plugin', async () => {
		const i = integ();
		await i.install();
		writeFileSync(join(home, 'settings.json'), JSON.stringify({ enabledPlugins: { [`${PLUGIN_NAME}@skills-dir`]: false } }));
		const st = await i.status();
		expect(st.status).toBe('installed');
		expect(st.details.join('\n')).toContain('disabled');
	});
});
