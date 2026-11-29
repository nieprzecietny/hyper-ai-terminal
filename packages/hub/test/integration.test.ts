import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync as realRename, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createClaudeCodeAdapter } from '../src/adapters/claude-code';
import { createClaudeIntegration, PLUGIN_NAME } from '../src/adapters/claude-code/integration';
import { embeddedPluginFiles, PLUGIN_VERSION } from '../src/adapters/claude-code/plugin-files';
import { repoPluginDrift } from '../src/adapters/claude-code/repo-plugin-files';
import { createHubInternal } from '../src/hub';
import { fakeTerminal, REPO_ROOT } from './helpers';

const ROOT = join(REPO_ROOT, '.tmp', 'hub', 'test-homes', `run-${process.pid}-${Date.now()}`);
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
	try {
		rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	} catch {
		/* scratch space under .tmp */
	}
});

let clock = Date.UTC(2026, 10, 29, 12, 0, 0);
/** Embedded definitions plus a fake bridge folder: what the packaged Stream Deck plugin does. */
const integ = (extra: Partial<Parameters<typeof createClaudeIntegration>[0]> = {}) =>
	createClaudeIntegration({ claudeHome: home, bridgeDir: bridge, now: () => (clock += 1000), ...extra });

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
		for (const f of embeddedPluginFiles()) expect(readFileSync(join(i.targetDir, ...f.rel.split('/'))).equals(f.data), f.rel).toBe(true);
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
		expect(st.details.join('\n')).toMatch(/installed hat-bridge.exe differs from the bundled bridge/);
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
		expect(dry.details.join('\n')).toContain('would move');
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
		// Explicit pluginSourceDir (CLI --source, tests): a folder from disk instead of the embedded files.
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

describe('embedded plugin definitions', () => {
	it('integrations/claude-code/plugin is identical to the embedded definitions (regenerate: cli.ts integration write-plugin-files)', () => {
		expect(repoPluginDrift()).toEqual([]);
	});

	it('the packaged case: no plugin source on disk, only a bridge folder with hat-bridge.exe', async () => {
		const packagedBridge = join(ROOT, `packaged-bin-bridge-${k}`);
		mkdirSync(packagedBridge, { recursive: true });
		writeFileSync(join(packagedBridge, 'hat-bridge.exe'), 'MZ packaged bridge');
		writeFileSync(join(packagedBridge, 'unrelated.log'), 'not copied');
		// The call shape the Stream Deck plugin uses.
		const adapter = createClaudeCodeAdapter({ integration: { bridgeDir: packagedBridge, claudeHome: home }, discover: false });
		const r = await adapter.integration!.install();
		expect(r.status).toBe('installed');
		const target = join(home, 'skills', PLUGIN_NAME);
		expect(Object.keys(hashTree(target)).sort()).toEqual(['.claude-plugin/plugin.json', '.hat-install.json', 'bin/hat-bridge.exe', 'hooks/hooks.json']);
		expect(JSON.parse(readFileSync(join(target, '.hat-install.json'), 'utf8')).version).toBe(PLUGIN_VERSION);
		expect((await adapter.integration!.status()).status).toBe('installed');
	});

	it('refuses without the bridge executable', async () => {
		const empty = join(ROOT, `empty-bridge-${k}`);
		mkdirSync(empty, { recursive: true });
		const r = await integ({ bridgeDir: empty }).install();
		expect(r.status).toBe('missing');
		expect(r.details.join('\n')).toContain('hat-bridge.exe not found');
	});
});

describe('version awareness: outdated detection and in-place update', () => {
	it('a newer bundled bridge makes the install outdated; install updates it in place and keeps the old one', async () => {
		const i = integ();
		await i.install();
		writeFileSync(join(bridge, 'hat-bridge.exe'), 'MZ newer bridge');
		const st = await i.status();
		expect(st.status).toBe('outdated');
		expect(st.details).toContain('the installed hat-bridge.exe differs from the bundled bridge');
		expect(st.details).toContain('run install to update it in place');
		const r = await i.install();
		expect(r.status).toBe('installed');
		expect(readFileSync(join(i.targetDir, 'bin', 'hat-bridge.exe'), 'utf8')).toBe('MZ newer bridge');
		const kept = readdirSync(join(home, 'backups', PLUGIN_NAME)).filter((n) => n.endsWith('before-install'));
		expect(kept).toHaveLength(1);
		expect(readFileSync(join(home, 'backups', PLUGIN_NAME, kept[0]!, 'bin', 'hat-bridge.exe'), 'utf8')).toBe('MZ fake bridge');
		expect((await i.status()).status).toBe('installed');
	});

	it('older hooks and an older plugin version are reported with clear details', async () => {
		const i = integ();
		await i.install();
		writeFileSync(join(i.targetDir, 'hooks', 'hooks.json'), '{"hooks":{}}\n');
		const manifest = JSON.parse(readFileSync(join(i.targetDir, '.claude-plugin', 'plugin.json'), 'utf8'));
		writeFileSync(join(i.targetDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ ...manifest, version: '0.1.0' }));
		const st = await i.status();
		expect(st.status).toBe('outdated');
		expect(st.details).toContain(`installed plugin version 0.1.0, this version installs ${PLUGIN_VERSION}`);
		expect(st.details).toContain('the installed hooks (hooks/hooks.json) differ from this version');
		expect((await i.install()).status).toBe('installed');
		expect((await i.status()).status).toBe('installed');
	});

	it('a locked folder is retried briefly; if it stays locked nothing is changed and the error is clear', async () => {
		const i0 = integ();
		await i0.install();
		writeFileSync(join(bridge, 'hat-bridge.exe'), 'MZ newer bridge');
		const before = hashTree(i0.targetDir);
		const busy = (): never => {
			throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
		};
		// Locked for two attempts, then free: the update goes through.
		let failures = 2;
		const flaky = integ({
			retry: { attempts: 5, delayMs: 1 },
			fsOps: {
				renameSync: (a, b) => {
					if (failures-- > 0) busy();
					realRename(a, b);
				},
			},
		});
		// Always locked: a clear error, the installed folder untouched, no staging left behind.
		const locked = integ({ retry: { attempts: 3, delayMs: 1 }, fsOps: { renameSync: busy } });
		const r = await locked.install();
		expect(r.status).toBe('outdated');
		expect(r.details.join('\n')).toMatch(/could not update: the installed folder is in use \(EBUSY\); nothing was changed/);
		expect(hashTree(i0.targetDir)).toEqual(before);
		expect(readdirSync(join(home, 'backups', PLUGIN_NAME)).filter((n) => n.startsWith('staging-'))).toEqual([]);
		expect((await flaky.install()).status).toBe('installed');
		expect(readFileSync(join(i0.targetDir, 'bin', 'hat-bridge.exe'), 'utf8')).toBe('MZ newer bridge');
	});

	it.runIf(process.platform === 'win32')('updates while the installed exe is actually running (a hook in flight)', async () => {
		const realBridge = join(ROOT, `real-exe-bridge-${k}`);
		mkdirSync(realBridge, { recursive: true });
		cpSync('C:\\Windows\\System32\\PING.EXE', join(realBridge, 'hat-bridge.exe'));
		const i = integ({ bridgeDir: realBridge });
		await i.install();
		const running = spawn(join(i.targetDir, 'bin', 'hat-bridge.exe'), ['-n', '4', '127.0.0.1'], { stdio: 'ignore', windowsHide: true });
		try {
			await new Promise((r) => setTimeout(r, 300));
			writeFileSync(join(realBridge, 'hat-bridge.exe'), 'MZ newer bridge');
			const r = await i.install();
			expect(r.status).toBe('installed');
			expect(readFileSync(join(i.targetDir, 'bin', 'hat-bridge.exe'), 'utf8')).toBe('MZ newer bridge');
		} finally {
			running.kill();
		}
	});
});

describe('hub health reflects install, update and removal done through adapter.integration', () => {
	it('updates health.integrations without anyone calling the hub, and notices out-of-band changes on its timer', async () => {
		const adapter = createClaudeCodeAdapter({ integration: { claudeHome: home, bridgeDir: bridge }, discover: false });
		const hub = createHubInternal({ terminal: fakeTerminal(), adapters: [adapter], noPipe: true, integrationRefreshMs: 50, settings: { discoverIntervalMs: 0 } });
		const health = () => hub.getSnapshot().health.integrations['claude-code'];
		const until = async (want: string) => {
			for (let t = 0; t < 100 && health() !== want; t++) await new Promise((r) => setTimeout(r, 10));
			return health();
		};
		await hub.start();
		expect(await until('missing')).toBe('missing');
		await adapter.integration!.install(); // what the settings UI does
		expect(health()).toBe('installed'); // immediately, through the wrapped method
		writeFileSync(join(bridge, 'hat-bridge.exe'), 'MZ newer bridge'); // a plugin update ships a new bridge
		expect(await until('outdated')).toBe('outdated'); // the timer
		await adapter.integration!.install();
		expect(health()).toBe('installed');
		await adapter.integration!.uninstall();
		expect(health()).toBe('missing');
		await hub.stop();
	});
});
