/**
 * Simulator: emulates Claude Code sessions by writing hook and status line envelopes to the pipe,
 * with the same payload shapes as Claude Code 2.1.332. No real session is involved.
 *
 * Simulated sessions have no terminal process unless `pid` is given, so deck commands on them
 * return "no-terminal" instead of typing anywhere.
 */
import { randomUUID } from 'node:crypto';
import type { ProcessRef } from '@hat/protocol';
import { envelopeLine, makeEnvelope, sendLine } from './envelope';

export interface SimOptions {
	pipePath: string;
	/** Time scale: 2 runs twice as fast. */
	speed?: number;
	/** Stop after this many ms (0: until stopped). */
	durationMs?: number;
	/** Number of sessions for scenarios that take one. */
	sessions?: number;
	/** Bind every simulated session to this process id (only a terminal you started yourself). */
	pid?: number;
	seed?: number;
	log?: (line: string) => void;
}

const PROJECTS = ['webshop', 'billing-api', 'deck-plugin', 'data-pipeline', 'docs-site', 'mobile-app', 'infra', 'ml-lab', 'auth-service', 'cli-tools', 'search', 'payments'];
const PROMPTS = [
	'Fix the failing unit tests in the cart module',
	'Add pagination to the invoices endpoint',
	'Refactor the renderer to cache SVG fragments',
	'Explain why the nightly job is slow',
	'Write a migration for the new audit table',
	'Update the README with setup steps',
];
const COMMANDS = ['npm test', 'git status', 'npx tsc --noEmit', 'pytest -q tests/unit', 'cargo build', 'docker compose up -d db'];
const FILES = ['src/cart.ts', 'src/api/invoices.ts', 'README.md', 'migrations/0042_audit.sql', 'render/svg.ts', 'pipeline/job.py'];

/** Small deterministic PRNG so runs are repeatable. */
function rng(seed: number): () => number {
	let s = seed >>> 0 || 1;
	return () => {
		s ^= s << 13;
		s ^= s >>> 17;
		s ^= s << 5;
		return ((s >>> 0) % 1_000_000) / 1_000_000;
	};
}

export class SimSession {
	readonly id = randomUUID();
	readonly cwd: string;
	readonly wtSession = randomUUID();
	private mode = 'default';
	private cost = 0;
	private ctxPct = 3;
	private toolSeq = 0;

	constructor(
		private readonly sim: Simulator,
		readonly project: string,
		readonly name: string | undefined,
	) {
		this.cwd = `C:\\Users\\dev\\src\\${project}`;
	}

	private common(event: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
		return {
			session_id: this.id,
			transcript_path: `C:\\Users\\dev\\.claude\\projects\\sim\\${this.id}.jsonl`,
			cwd: this.cwd,
			permission_mode: this.mode,
			hook_event_name: event,
			...extra,
		};
	}

	hook(event: string, extra: Record<string, unknown> = {}): Promise<void> {
		return this.sim.send(this, 'hook', this.common(event, extra));
	}

	start(source = 'startup'): Promise<void> {
		return this.hook('SessionStart', { source, model: 'claude-sim-1', ...(this.name ? { session_title: this.name } : {}) });
	}
	prompt(text: string): Promise<void> {
		return this.hook('UserPromptSubmit', { prompt_id: randomUUID(), prompt: text, ...(this.name ? { session_title: this.name } : {}) });
	}
	nextToolId(): string {
		return `toolu_sim_${this.id.slice(0, 6)}_${++this.toolSeq}`;
	}
	preTool(tool: string, input: Record<string, unknown>, id: string, agentId?: string): Promise<void> {
		return this.hook('PreToolUse', { tool_name: tool, tool_input: input, tool_use_id: id, ...(agentId ? { agent_id: agentId, agent_type: 'general-purpose' } : {}) });
	}
	postTool(tool: string, input: Record<string, unknown>, id: string, ok = true, agentId?: string): Promise<void> {
		const sub = agentId ? { agent_id: agentId, agent_type: 'general-purpose' } : {};
		if (ok) return this.hook('PostToolUse', { tool_name: tool, tool_input: input, tool_use_id: id, tool_response: { stdout: '' }, duration_ms: 120, ...sub });
		return this.hook('PostToolUseFailure', { tool_name: tool, tool_input: input, tool_use_id: id, error: 'Exit code 1', is_interrupt: false, duration_ms: 80, ...sub });
	}
	permission(tool: string, input: Record<string, unknown>, agentId?: string): Promise<void> {
		return this.hook('PermissionRequest', {
			tool_name: tool,
			tool_input: input,
			permission_suggestions: [{ type: 'addRules', rules: [{ toolName: tool }], behavior: 'allow', destination: 'session' }],
			...(agentId ? { agent_id: agentId, agent_type: 'general-purpose' } : {}),
		});
	}
	stop(message: string): Promise<void> {
		return this.hook('Stop', { stop_hook_active: false, last_assistant_message: message, background_tasks: [], session_crons: [] });
	}
	fail(error: string): Promise<void> {
		return this.hook('StopFailure', { error, error_type: 'rate_limit' });
	}
	notify(type: string, message: string): Promise<void> {
		return this.hook('Notification', { message, notification_type: type });
	}
	subagentStart(agentId: string, type = 'general-purpose'): Promise<void> {
		return this.hook('SubagentStart', { agent_id: agentId, agent_type: type });
	}
	subagentStop(agentId: string, type = 'general-purpose'): Promise<void> {
		return this.hook('SubagentStop', { agent_id: agentId, agent_type: type, stop_hook_active: false, last_assistant_message: 'done' });
	}
	compact(): Promise<void> {
		return this.hook('PreCompact', { trigger: 'auto', custom_instructions: '' });
	}
	compacted(): Promise<void> {
		return this.hook('PostCompact', { trigger: 'auto', compact_summary: 'summary' });
	}
	end(reason = 'prompt_input_exit'): Promise<void> {
		return this.hook('SessionEnd', { reason });
	}
	setMode(mode: string): void {
		this.mode = mode;
	}
	statusLine(): Promise<void> {
		this.cost += 0.01 + Math.random() * 0.05;
		this.ctxPct = Math.min(95, this.ctxPct + Math.random() * 4);
		return this.sim.send(this, 'statusline', {
			session_id: this.id,
			...(this.name ? { session_name: this.name } : {}),
			cwd: this.cwd,
			model: { id: 'claude-sim-1', display_name: 'Sim 1' },
			workspace: { current_dir: this.cwd, project_dir: this.cwd },
			version: '2.1.332',
			cost: { total_cost_usd: this.cost, total_duration_ms: 1000, total_lines_added: 12, total_lines_removed: 3 },
			context_window: { context_window_size: 200000, used_percentage: Math.round(this.ctxPct), remaining_percentage: 100 - Math.round(this.ctxPct) },
			rate_limits: { five_hour: { used_percentage: 21, resets_at: Math.floor(Date.now() / 1000) + 3600 }, seven_day: { used_percentage: 9 } },
		});
	}
}

export class Simulator {
	readonly sessions = new Set<SimSession>();
	running = true;
	readonly random: () => number;
	private readonly speed: number;
	private sleeps = new Set<() => void>();
	sent = 0;
	failed = 0;

	constructor(readonly options: SimOptions) {
		this.speed = options.speed && options.speed > 0 ? options.speed : 1;
		this.random = rng(options.seed ?? 42);
	}

	log(line: string): void {
		this.options.log?.(line);
	}

	pick<T>(list: readonly T[]): T {
		return list[Math.floor(this.random() * list.length)]!;
	}

	newSession(project?: string, name?: string): SimSession {
		const s = new SimSession(this, project ?? this.pick(PROJECTS), name);
		this.sessions.add(s);
		return s;
	}

	async send(session: SimSession, kind: string, payload: Record<string, unknown>): Promise<void> {
		const ancestors: ProcessRef[] = this.options.pid ? [{ pid: this.options.pid, name: 'claude.exe' }] : [];
		const envelope = makeEnvelope({ kind, payload, wtSession: session.wtSession, termProgram: 'hat-simulator', ancestors });
		const reply = await sendLine(this.options.pipePath, envelopeLine(envelope), { connectTimeoutMs: 1000 });
		if (reply) this.sent++;
		else this.failed++;
		if (payload['hook_event_name'] === 'SessionEnd') this.sessions.delete(session);
	}

	/** Sleeps for `ms` scaled by speed; resolves early when the simulator stops. */
	sleep(ms: number): Promise<void> {
		if (!this.running) return Promise.resolve();
		return new Promise((resolve) => {
			const done = (): void => {
				clearTimeout(t);
				this.sleeps.delete(done);
				resolve();
			};
			const t = setTimeout(done, ms / this.speed);
			this.sleeps.add(done);
		});
	}

	jitter(base: number): number {
		return base * (0.6 + this.random() * 0.8);
	}

	async stop(): Promise<void> {
		this.running = false;
		for (const wake of [...this.sleeps]) wake();
		await Promise.all([...this.sessions].map((s) => s.end('other')));
	}
}

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------

async function toolCall(sim: Simulator, s: SimSession, tool: string, input: Record<string, unknown>, opts: { ok?: boolean; ms?: number; agentId?: string } = {}): Promise<void> {
	const id = s.nextToolId();
	await s.preTool(tool, input, id, opts.agentId);
	await sim.sleep(sim.jitter(opts.ms ?? 900));
	await s.postTool(tool, input, id, opts.ok ?? true, opts.agentId);
}

function randomTool(sim: Simulator): [string, Record<string, unknown>] {
	const r = sim.random();
	if (r < 0.35) return ['Bash', { command: sim.pick(COMMANDS), description: 'Run a command' }];
	if (r < 0.6) return ['Read', { file_path: `C:\\Users\\dev\\src\\${sim.pick(FILES)}` }];
	if (r < 0.75) return ['Edit', { file_path: `C:\\Users\\dev\\src\\${sim.pick(FILES)}`, old_string: 'a', new_string: 'b' }];
	if (r < 0.9) return ['Grep', { pattern: sim.pick(['TODO', 'invoice', 'render\\(', 'auth']), path: 'src' }];
	return ['mcp__github__search_issues', { query: 'flaky test' }];
}

async function permissionTurn(sim: Simulator, s: SimSession, waitMs: number): Promise<void> {
	const input = { command: `rm -rf build && ${sim.pick(COMMANDS)}`, description: 'Clean and rebuild' };
	const id = s.nextToolId();
	await s.preTool('Bash', input, id);
	await sim.sleep(60);
	await s.permission('Bash', input);
	await sim.sleep(Math.min(waitMs, 6_000));
	if (waitMs > 6_000) {
		await s.notify('permission_prompt', 'Claude needs your permission to use Bash');
		await sim.sleep(waitMs - 6_000);
	}
	// "Approved": the tool runs, which is how Claude Code reports a resolved dialog.
	await sim.sleep(sim.jitter(1_500));
	await s.postTool('Bash', input, id, true);
}

async function questionTurn(sim: Simulator, s: SimSession, waitMs: number): Promise<void> {
	const input = {
		questions: [
			{
				question: 'Which database should the new service use?',
				header: 'Database',
				options: [
					{ label: 'PostgreSQL', description: 'Relational' },
					{ label: 'SQLite', description: 'Embedded' },
					{ label: 'DynamoDB', description: 'Managed' },
				],
				multiSelect: false,
			},
		],
	};
	const id = s.nextToolId();
	await s.preTool('AskUserQuestion', input, id);
	await s.permission('AskUserQuestion', input);
	await sim.sleep(waitMs);
	await s.postTool('AskUserQuestion', input, id, true);
}

async function planTurn(sim: Simulator, s: SimSession, waitMs: number): Promise<void> {
	const input = { plan: '1. Add the audit table\n2. Write the migration\n3. Backfill existing rows', planFilePath: 'C:\\Users\\dev\\.claude\\plans\\sim.md' };
	const id = s.nextToolId();
	s.setMode('plan');
	await s.preTool('ExitPlanMode', input, id);
	await s.permission('ExitPlanMode', input);
	await sim.sleep(waitMs);
	s.setMode('acceptEdits');
	await s.postTool('ExitPlanMode', input, id, true);
}

async function subagentBurst(sim: Simulator, s: SimSession, count: number): Promise<void> {
	const ids = Array.from({ length: count }, (_, i) => `a${s.id.slice(0, 6)}${i}${Math.floor(sim.random() * 1e6)}`);
	const agentInput = { description: 'Research the codebase', prompt: 'Find all callers', subagent_type: 'general-purpose' };
	const agentToolId = s.nextToolId();
	await s.preTool('Agent', agentInput, agentToolId);
	for (const id of ids) await s.subagentStart(id);
	for (let i = 0; i < 3; i++) {
		for (const id of ids) {
			const [tool, input] = randomTool(sim);
			await toolCall(sim, s, tool, input, { ms: 300, agentId: id });
		}
	}
	for (const id of ids) await s.subagentStop(id);
	await s.postTool('Agent', agentInput, agentToolId, true);
}

async function normalTurn(sim: Simulator, s: SimSession, tools: number): Promise<void> {
	await s.prompt(sim.pick(PROMPTS));
	await sim.sleep(sim.jitter(1_200));
	for (let i = 0; i < tools && sim.running; i++) {
		const [tool, input] = randomTool(sim);
		await toolCall(sim, s, tool, input, { ok: sim.random() > 0.1 });
		if (i % 2 === 0) await s.statusLine();
	}
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

/** One session's life in the demo: cycles through every phase and attention reason. */
async function demoLoop(sim: Simulator, s: SimSession, index: number, offsetMs: number): Promise<void> {
	await sim.sleep(offsetMs);
	await s.start();
	await s.statusLine();
	await sim.sleep(sim.jitter(2_000));
	let round = index % 5; // sessions start at different steps, so every state is on screen early
	while (sim.running) {
		const step = round++ % 5;
		await normalTurn(sim, s, 2 + Math.floor(sim.random() * 3));
		if (!sim.running) break;
		if (step === 0) await permissionTurn(sim, s, sim.jitter(8_000));
		else if (step === 1) await questionTurn(sim, s, sim.jitter(7_000));
		else if (step === 2) await subagentBurst(sim, s, 2);
		else if (step === 3) {
			await s.fail('API Error: 429 rate_limit_error');
			await sim.sleep(sim.jitter(8_000));
			continue;
		} else {
			await planTurn(sim, s, sim.jitter(6_000));
			await s.compact();
			await sim.sleep(1_500);
			await s.compacted();
		}
		if (!sim.running) break;
		await toolCall(sim, s, 'Bash', { command: 'npm test' }, { ms: 1_500 });
		await s.stop('All tests pass. I updated the module and added a regression test.');
		await s.statusLine();
		await sim.sleep(sim.jitter(9_000));
	}
}

export const SCENARIOS: Record<string, { description: string; run(sim: Simulator): Promise<void> }> = {
	demo: {
		description: 'several sessions cycling through every phase and attention reason (default 4 sessions)',
		async run(sim) {
			const n = sim.options.sessions ?? 4;
			const names = ['checkout-fix', undefined, 'api-pagination', undefined, 'renderer-cache', undefined];
			const loops = Array.from({ length: n }, (_, i) => demoLoop(sim, sim.newSession(PROJECTS[i % PROJECTS.length], names[i % names.length]), i, i * 1_700));
			// Session churn: one short-lived session comes and goes.
			loops.push(
				(async () => {
					while (sim.running) {
						await sim.sleep(25_000);
						if (!sim.running) break;
						const s = sim.newSession('scratch');
						await s.start();
						await normalTurn(sim, s, 2);
						await s.stop('Done.');
						await sim.sleep(6_000);
						await s.end();
					}
				})(),
			);
			await Promise.all(loops);
		},
	},
	permission: {
		description: 'one session that keeps asking for permission (waits 20 s each time)',
		async run(sim) {
			const s = sim.newSession('webshop', 'needs-permission');
			await s.start();
			while (sim.running) {
				await normalTurn(sim, s, 1);
				await permissionTurn(sim, s, 20_000);
				await s.stop('Rebuilt.');
				await sim.sleep(5_000);
			}
		},
	},
	question: {
		description: 'questions with options and plan approvals',
		async run(sim) {
			const s = sim.newSession('docs-site', 'asks-questions');
			await s.start();
			let i = 0;
			while (sim.running) {
				await normalTurn(sim, s, 1);
				if (i++ % 2 === 0) await questionTurn(sim, s, 15_000);
				else await planTurn(sim, s, 15_000);
				await s.stop('Thanks, continuing with that.');
				await sim.sleep(5_000);
			}
		},
	},
	error: {
		description: 'turns that fail (rate limit, server error) and tools that fail',
		async run(sim) {
			const s = sim.newSession('billing-api', 'flaky');
			await s.start();
			while (sim.running) {
				await s.prompt('Run the integration tests');
				await toolCall(sim, s, 'Bash', { command: 'npm run test:integration' }, { ok: false, ms: 2_000 });
				await s.fail(sim.random() > 0.5 ? 'API Error: 429 rate_limit_error' : 'API Error: 500 Internal server error');
				await sim.sleep(12_000);
			}
		},
	},
	subagents: {
		description: 'a main permission dialog while sub-agents keep working (must stay pending)',
		async run(sim) {
			const s = sim.newSession('search', 'parallel-agents');
			await s.start();
			while (sim.running) {
				await s.prompt('Investigate the search ranking regression');
				const ids = ['asubA' + Math.floor(sim.random() * 1e6), 'asubB' + Math.floor(sim.random() * 1e6)];
				for (const id of ids) await s.subagentStart(id);
				const input = { command: 'git push origin HEAD', description: 'Push' };
				const toolId = s.nextToolId();
				await s.preTool('Bash', input, toolId);
				await s.permission('Bash', input);
				for (let k = 0; k < 6 && sim.running; k++) {
					for (const id of ids) {
						const [tool, ti] = randomTool(sim);
						await toolCall(sim, s, tool, ti, { ms: 400, agentId: id });
					}
				}
				for (const id of ids) await s.subagentStop(id);
				await s.postTool('Bash', input, toolId, true);
				await s.stop('Pushed and verified.');
				await sim.sleep(6_000);
			}
		},
	},
	many: {
		description: 'many sessions (default 12) with staggered activity',
		async run(sim) {
			const n = sim.options.sessions ?? 12;
			await Promise.all(Array.from({ length: n }, (_, i) => demoLoop(sim, sim.newSession(PROJECTS[i % PROJECTS.length]), i, i * 600)));
		},
	},
};

/** Starts a scenario. `done` resolves after every simulated session was ended. */
export function startScenario(name: string, options: SimOptions): { sim: Simulator; done: Promise<void> } {
	const scenario = SCENARIOS[name];
	if (!scenario) throw new Error(`unknown scenario "${name}"; available: ${Object.keys(SCENARIOS).join(', ')}`);
	const sim = new Simulator(options);
	let timer: NodeJS.Timeout | null = null;
	if (options.durationMs && options.durationMs > 0) timer = setTimeout(() => void sim.stop(), options.durationMs);
	const done = (async () => {
		try {
			await scenario.run(sim);
		} finally {
			if (timer) clearTimeout(timer);
			if (sim.running) await sim.stop();
			// Loops that were mid-turn may have re-registered nothing, but make sure all are ended.
			await Promise.all([...sim.sessions].map((s) => s.end('other')));
		}
	})();
	return { sim, done };
}

export async function runScenario(name: string, options: SimOptions): Promise<Simulator> {
	const { sim, done } = startScenario(name, options);
	await done;
	return sim;
}
