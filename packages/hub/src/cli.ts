/**
 * Developer CLI for the hub. Run from the repo root:
 *
 *   $env:HAT_PIPE = 'hat-dev-me'                      # a private pipe name (required, see below)
 *   npx tsx packages/hub/src/cli.ts monitor [--no-discover] [--plain] [--trace] [--duration <s>]
 *   npx tsx packages/hub/src/cli.ts simulate <scenario> [--sessions n] [--speed x] [--duration <s>] [--pid <n>]
 *   npx tsx packages/hub/src/cli.ts scenarios
 *   npx tsx packages/hub/src/cli.ts integration status|install|uninstall [--dry-run] [--claude-home <dir>] [--bridge-dir <dir>] [--source <dir>] [--confirm]
 *   npx tsx packages/hub/src/cli.ts integration write-plugin-files   (regenerates integrations/claude-code/plugin from the embedded definitions)
 *   npx tsx packages/hub/src/cli.ts integration statusline-status|statusline-install|statusline-uninstall [...same flags]   (optional)
 *   npx tsx packages/hub/src/cli.ts integration status|install|uninstall --agent codex [--dry-run] [--codex-home <dir>] [--bridge-dir <dir>] [--confirm]
 *   <json> | npx tsx packages/hub/src/cli.ts emit --agent claude-code --kind hook [--wait <ms>]
 *
 * Pipe: HAT_PIPE or --pipe <name>. Using the real per-user pipe (the Stream Deck plugin's hub)
 * needs the explicit flag --default-pipe.
 * integration install/uninstall against the real Claude home (no --claude-home) needs --confirm.
 */
import { execFile } from 'node:child_process';
import type { ProcessRef } from '@hat/protocol';
import { PIPE_ENV_OVERRIDE, resolvePipePath } from '@hat/protocol';
import { createClaudeIntegration, defaultClaudeHome } from './adapters/claude-code/integration';
import { createCodexIntegration, defaultCodexHome } from './adapters/codex/integration';
import { writeRepoPluginFiles } from './adapters/claude-code/repo-plugin-files';
import { envelopeLine, makeEnvelope, sendLine } from './dev/envelope';
import { runMonitor } from './dev/monitor';
import { SCENARIOS, startScenario } from './dev/simulate';

interface Args {
	positional: string[];
	flags: Map<string, string | true>;
}

function parseArgs(argv: string[]): Args {
	const positional: string[] = [];
	const flags = new Map<string, string | true>();
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		if (a.startsWith('--')) {
			const [k, v] = a.slice(2).split('=', 2) as [string, string | undefined];
			if (v !== undefined) flags.set(k, v);
			else if (i + 1 < argv.length && !argv[i + 1]!.startsWith('--')) flags.set(k, argv[++i]!);
			else flags.set(k, true);
		} else positional.push(a);
	}
	return { positional, flags };
}

function flagNum(args: Args, name: string): number | undefined {
	const v = args.flags.get(name);
	if (typeof v !== 'string') return undefined;
	const n = Number(v);
	return Number.isFinite(n) ? n : undefined;
}

function pipeFor(args: Args): string {
	const explicit = args.flags.get('pipe');
	if (typeof explicit === 'string') return resolvePipePath({ [PIPE_ENV_OVERRIDE]: explicit });
	if (process.env[PIPE_ENV_OVERRIDE]) return resolvePipePath(process.env);
	if (args.flags.get('default-pipe') === true) return resolvePipePath({ ...process.env, [PIPE_ENV_OVERRIDE]: '' });
	throw new Error(`set ${PIPE_ENV_OVERRIDE} (or --pipe <name>) to a private pipe name; use --default-pipe to target the real hub`);
}

function readStdin(): Promise<string> {
	return new Promise((resolve) => {
		let data = '';
		process.stdin.setEncoding('utf8');
		process.stdin.on('data', (c) => (data += c));
		process.stdin.on('end', () => resolve(data));
		process.stdin.on('error', () => resolve(data));
	});
}

/** Ancestors of this process, nearest first (slow: asks CIM; dev use only). */
function ancestors(): Promise<ProcessRef[]> {
	return new Promise((resolve) => {
		execFile(
			'powershell.exe',
			['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress'],
			{ windowsHide: true, timeout: 8_000, maxBuffer: 16 * 1024 * 1024 },
			(err, stdout) => {
				if (err) return resolve([]);
				try {
					const rows = JSON.parse(stdout) as { ProcessId: number; ParentProcessId: number; Name: string }[];
					const byPid = new Map(rows.map((r) => [r.ProcessId, r]));
					const out: ProcessRef[] = [];
					let cur = byPid.get(process.pid);
					while (cur && out.length < 8) {
						const parent = byPid.get(cur.ParentProcessId);
						if (!parent || parent.ProcessId === 0) break;
						out.push({ pid: parent.ProcessId, name: String(parent.Name).toLowerCase() });
						cur = parent;
					}
					resolve(out);
				} catch {
					resolve([]);
				}
			},
		);
	});
}

async function cmdEmit(args: Args): Promise<void> {
	// Mirrors hat-bridge.exe emit: never fails, prints nothing unless --wait.
	try {
		const raw = (await readStdin()).trim();
		const pipe = pipeFor(args);
		const env: Record<string, string> = {};
		if (process.env['WT_SESSION']) env['wtSession'] = process.env['WT_SESSION'];
		const envelope = makeEnvelope({
			agent: String(args.flags.get('agent') ?? 'claude-code'),
			kind: String(args.flags.get('kind') ?? 'hook'),
			payload: null,
			...(process.env['WT_SESSION'] ? { wtSession: process.env['WT_SESSION'] } : {}),
			...(process.env['WT_PROFILE_ID'] ? { wtProfileId: process.env['WT_PROFILE_ID'] } : {}),
			...(process.env['TERM_PROGRAM'] ? { termProgram: process.env['TERM_PROGRAM'] } : {}),
			ancestors: args.flags.get('no-ancestors') ? [] : await ancestors(),
		});
		const wait = flagNum(args, 'wait');
		const reply = await sendLine(pipe, envelopeLine(envelope, raw || 'null'), wait ? { waitMs: wait } : {});
		if (wait && reply?.stdout) process.stdout.write(reply.stdout);
	} catch {
		/* silent, exit 0 */
	}
}

async function cmdSimulate(args: Args): Promise<void> {
	const name = args.positional[1] ?? 'demo';
	const pipePath = pipeFor(args);
	const duration = flagNum(args, 'duration');
	console.log(`simulate ${name} -> ${pipePath}${duration ? ` for ${duration}s` : ' (Ctrl+C to stop)'}`);
	const pid = flagNum(args, 'pid');
	const { sim, done } = startScenario(name, {
		pipePath,
		...(flagNum(args, 'speed') !== undefined ? { speed: flagNum(args, 'speed')! } : {}),
		...(flagNum(args, 'sessions') !== undefined ? { sessions: flagNum(args, 'sessions')! } : {}),
		...(flagNum(args, 'seed') !== undefined ? { seed: flagNum(args, 'seed')! } : {}),
		...(pid !== undefined ? { pid } : {}),
		durationMs: (duration ?? 0) * 1000,
	});
	process.once('SIGINT', () => {
		console.log('stopping: ending simulated sessions');
		setTimeout(() => process.exit(0), 3_000).unref();
		void sim.stop();
	});
	await done;
	console.log(`done: ${sim.sent} envelopes delivered, ${sim.failed} not delivered`);
}

async function cmdMonitor(args: Args): Promise<void> {
	const pipePath = pipeFor(args);
	await runMonitor({
		pipePath,
		discover: args.flags.get('no-discover') !== true,
		plain: args.flags.get('plain') === true,
		trace: args.flags.get('trace') === true,
		durationMs: (flagNum(args, 'duration') ?? 0) * 1000,
	});
}

/** `integration ... --agent codex`: the Codex side (hooks.json entries and the emitter folder). */
async function cmdCodexIntegration(args: Args): Promise<void> {
	const action = args.positional[1] ?? 'status';
	const home = args.flags.get('codex-home');
	const dryRun = args.flags.get('dry-run') === true;
	const codexHome = typeof home === 'string' ? home : defaultCodexHome();
	if ((action === 'install' || action === 'uninstall') && typeof home !== 'string' && !dryRun && args.flags.get('confirm') !== true) {
		throw new Error(`${action} into the real Codex home (${codexHome}) needs --confirm (or use --dry-run / --codex-home <dir>)`);
	}
	const bridgeDir = args.flags.get('bridge-dir');
	const integration = createCodexIntegration({ codexHome, ...(typeof bridgeDir === 'string' ? { bridgeDir } : {}) });
	const actions: Record<string, () => Promise<{ status: string; details: string[] }>> = {
		status: () => integration.status(),
		install: () => integration.install({ dryRun }),
		uninstall: () => integration.uninstall({ dryRun }),
	};
	const run = actions[action];
	if (!run) throw new Error(`unknown integration action "${action}" for codex (${Object.keys(actions).join(' | ')})`);
	const report = await run();
	console.log(`codex integration: ${report.status}${dryRun ? ' (dry run)' : ''}`);
	for (const d of report.details) console.log(`  ${d}`);
}

async function cmdIntegration(args: Args): Promise<void> {
	if (args.flags.get('agent') === 'codex') return cmdCodexIntegration(args);
	const action = args.positional[1] ?? 'status';
	const home = args.flags.get('claude-home');
	const dryRun = args.flags.get('dry-run') === true;
	const claudeHome = typeof home === 'string' ? home : defaultClaudeHome();
	if ((action === 'install' || action === 'uninstall') && typeof home !== 'string' && !dryRun && args.flags.get('confirm') !== true) {
		throw new Error(`${action} into the real Claude home (${claudeHome}) needs --confirm (or use --dry-run / --claude-home <dir>)`);
	}
	// (the plugin definitions are embedded; --source <dir> installs a folder from disk instead)
	if (action === 'write-plugin-files') {
		const written = writeRepoPluginFiles();
		for (const w of written) console.log(`wrote ${w}`);
		return;
	}
	const bridgeDir = args.flags.get('bridge-dir');
	const source = args.flags.get('source');
	const integration = createClaudeIntegration({
		claudeHome,
		...(typeof bridgeDir === 'string' ? { bridgeDir } : {}),
		...(typeof source === 'string' ? { pluginSourceDir: source } : {}),
	});
	if ((action === 'statusline-install' || action === 'statusline-uninstall') && typeof home !== 'string' && !dryRun && args.flags.get('confirm') !== true) {
		throw new Error(`${action} edits ${claudeHome}\\settings.json; it needs --confirm (or use --dry-run / --claude-home <dir>)`);
	}
	const actions: Record<string, () => Promise<{ status: string; details: string[] }>> = {
		status: async () => {
			const r = await integration.status();
			const sl = await integration.statusLineStatus();
			return { status: r.status, details: [...r.details, ...sl.details.slice(1).map((d) => `status line: ${d}`)] };
		},
		install: () => integration.install({ dryRun }),
		uninstall: () => integration.uninstall({ dryRun }),
		'statusline-status': () => integration.statusLineStatus(),
		'statusline-install': () => integration.installStatusLine({ dryRun }),
		'statusline-uninstall': () => integration.uninstallStatusLine({ dryRun }),
	};
	const run = actions[action];
	if (!run) throw new Error(`unknown integration action "${action}" (${Object.keys(actions).join(' | ')})`);
	const report = await run();
	console.log(`claude-code integration: ${report.status}${dryRun ? ' (dry run)' : ''}`);
	for (const d of report.details) console.log(`  ${d}`);
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	const cmd = args.positional[0];
	switch (cmd) {
		case 'simulate':
			return cmdSimulate(args);
		case 'scenarios':
			for (const [k, v] of Object.entries(SCENARIOS)) console.log(`${k.padEnd(10)} ${v.description}`);
			return;
		case 'monitor':
			return cmdMonitor(args);
		case 'integration':
			return cmdIntegration(args);
		case 'emit':
			return cmdEmit(args);
		default:
			console.log('usage: cli.ts simulate <scenario> | scenarios | monitor | integration status|install|uninstall | emit');
			console.log('see the header of packages/hub/src/cli.ts for options');
			if (cmd) process.exitCode = 2;
	}
}

main().catch((err: unknown) => {
	console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
	process.exitCode = 1;
});
