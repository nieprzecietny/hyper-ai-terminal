/**
 * Agent-side hook installation, driven from the property inspector.
 *
 * Works on any adapter's `integration` (keyed by agent id); nothing here is agent-specific.
 * - Work runs in the plugin process, asynchronously; it never blocks other actions.
 * - One operation at a time across all agents; a request that arrives while one runs is ignored
 *   (the reply says so and carries the current state).
 * - Nothing is installed or updated unless the inspector explicitly asks for it.
 * Report text (details, errors) is untrusted: it is passed on as data and the inspector writes it
 * with textContent only.
 */
import type { AgentAdapter, AgentId, AgentIntegration, IntegrationReport, Logger } from '@hat/protocol';

export type IntegrationStatus = IntegrationReport['status'];
export type IntegrationOp = 'check' | 'install' | 'update' | 'remove';
/** `get` returns the cached state (checking once if nothing is known yet). */
export type IntegrationRequestOp = 'get' | IntegrationOp;

export const INTEGRATION_EVENT = 'hat.integration';
const MAX_LINES = 20;
const MAX_LINE = 300;

export interface IntegrationEntry {
	agent: AgentId;
	displayName: string;
	integration?: AgentIntegration;
}

export interface IntegrationOutcome {
	op: Exclude<IntegrationOp, 'check'>;
	ok: boolean;
	message: string;
	details: string[];
}

export interface IntegrationView {
	[key: string]: unknown;
	agent: AgentId;
	displayName: string;
	/** False when the adapter has no integration. */
	supported: boolean;
	/** null: not checked yet. */
	status: IntegrationStatus | null;
	details: string[];
	busy: IntegrationOp | null;
	outcome: IntegrationOutcome | null;
	checkedAt: number | null;
}

export interface IntegrationReply {
	[key: string]: unknown;
	event: typeof INTEGRATION_EVENT;
	agents: IntegrationView[];
	/** Set when the request was not carried out. */
	ignored?: { agent: string; op: string; reason: 'busy' | 'unknown-agent' | 'unsupported' | 'bad-request' };
}

export function integrationEntriesOf(adapters: readonly AgentAdapter[]): IntegrationEntry[] {
	return adapters.map((a) => ({
		agent: a.id,
		displayName: a.displayName,
		...(a.integration ? { integration: a.integration } : {}),
	}));
}

const OPS: readonly IntegrationRequestOp[] = ['get', 'check', 'install', 'update', 'remove'];
const STATUSES: readonly IntegrationStatus[] = ['installed', 'missing', 'outdated', 'unknown'];

function cleanLines(lines: unknown): string[] {
	if (!Array.isArray(lines)) return [];
	return lines
		.slice(0, MAX_LINES)
		.map((l) => String(l).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, MAX_LINE));
}

function cleanReport(r: unknown): IntegrationReport {
	const rec = r !== null && typeof r === 'object' ? (r as Record<string, unknown>) : {};
	const status = STATUSES.includes(rec.status as IntegrationStatus) ? (rec.status as IntegrationStatus) : 'unknown';
	return { status, details: cleanLines(rec.details) };
}

function describe(err: unknown): string {
	return (err instanceof Error ? err.message : String(err)).slice(0, MAX_LINE);
}

const DONE: Record<IntegrationOutcome['op'], string> = { install: 'Installed.', update: 'Updated.', remove: 'Removed.' };
const LABEL: Record<IntegrationStatus, string> = {
	installed: 'installed',
	missing: 'not installed',
	outdated: 'out of date',
	unknown: 'unknown',
};

interface State {
	entry: IntegrationEntry;
	status: IntegrationStatus | null;
	details: string[];
	outcome: IntegrationOutcome | null;
	checkedAt: number | null;
}

export class IntegrationManager {
	readonly #states = new Map<AgentId, State>();
	#busy: { agent: AgentId; op: IntegrationOp; done: Promise<void> } | null = null;

	constructor(
		entries: readonly IntegrationEntry[],
		private readonly logger: Logger,
		private readonly now: () => number = Date.now,
	) {
		for (const entry of entries) this.#states.set(entry.agent, { entry, status: null, details: [], outcome: null, checkedAt: null });
	}

	get busy(): { agent: AgentId; op: IntegrationOp } | null {
		return this.#busy ? { agent: this.#busy.agent, op: this.#busy.op } : null;
	}

	/** Resolves when the running operation (if any) has finished. For tests and shutdown. */
	idle(): Promise<void> {
		return this.#busy?.done ?? Promise.resolve();
	}

	views(): IntegrationView[] {
		return [...this.#states.values()].map((s) => ({
			agent: s.entry.agent,
			displayName: s.entry.displayName,
			supported: s.entry.integration !== undefined,
			status: s.status,
			details: [...s.details],
			busy: this.#busy?.agent === s.entry.agent ? this.#busy.op : null,
			outcome: s.outcome,
			checkedAt: s.checkedAt,
		}));
	}

	reply(ignored?: IntegrationReply['ignored']): IntegrationReply {
		return { event: INTEGRATION_EVENT, agents: this.views(), ...(ignored ? { ignored } : {}) };
	}

	/**
	 * Handles one inspector message and returns the immediate reply. Work it starts runs in the
	 * background; `emit` then receives every state change (progress, then the result).
	 */
	handle(message: unknown, emit: (reply: IntegrationReply) => void): IntegrationReply {
		const m = message !== null && typeof message === 'object' ? (message as Record<string, unknown>) : {};
		const op = typeof m.op === 'string' && (OPS as readonly string[]).includes(m.op) ? (m.op as IntegrationRequestOp) : null;
		if (!op) return this.reply({ agent: String(m.agent ?? ''), op: String(m.op ?? ''), reason: 'bad-request' });

		if (op === 'get' && m.agent === undefined) {
			// Initial request of an inspector: check every agent that was never checked.
			for (const s of this.#states.values()) {
				if (s.status === null && s.entry.integration && !this.#busy) this.#start(s, 'check', emit);
			}
			return this.reply();
		}

		const agent = typeof m.agent === 'string' ? m.agent : '';
		const state = this.#states.get(agent);
		if (!state) return this.reply({ agent, op, reason: 'unknown-agent' });
		if (!state.entry.integration) return this.reply({ agent, op, reason: 'unsupported' });
		if (op === 'get') {
			if (state.status === null && !this.#busy) this.#start(state, 'check', emit);
			return this.reply();
		}
		if (this.#busy) return this.reply({ agent, op, reason: 'busy' });
		this.#start(state, op, emit);
		return this.reply();
	}

	/**
	 * Startup: read the status of every integration and log one line when action is needed.
	 * `where` says how to reach the plugin settings; the section is named after the agent.
	 */
	async checkAtStartup(where: string): Promise<void> {
		for (const s of this.#states.values()) {
			if (!s.entry.integration || this.#busy) continue;
			this.#start(s, 'check', () => {});
			await this.idle();
			const section = `${where}, section "${s.entry.displayName} hooks"`;
			if (s.status === 'missing') this.logger.warn(`${s.entry.displayName} hooks are not installed, so its sessions report little or nothing to the deck. To install: ${section}, press Install.`);
			else if (s.status === 'outdated') this.logger.warn(`${s.entry.displayName} hooks are out of date. To update: ${section}, press Update.`);
			else if (s.status === 'unknown') this.logger.warn(`${s.entry.displayName} hooks: state unknown (${s.details.join('; ') || 'no details'}).`);
			else this.logger.info(`${s.entry.displayName} hooks are installed.`);
		}
	}

	#start(state: State, op: IntegrationOp, emit: (reply: IntegrationReply) => void): void {
		const integration = state.entry.integration as AgentIntegration;
		let finished!: () => void;
		const done = new Promise<void>((resolve) => (finished = resolve));
		// Busy before anything runs: the reply handle() returns right after this is the progress state.
		this.#busy = { agent: state.entry.agent, op, done };
		const run = async (): Promise<void> => {
			if (op !== 'check') state.outcome = null;
			if (op === 'check') {
				await this.#refresh(state, integration);
			} else {
				state.outcome = await this.#change(state, integration, op);
				await this.#refresh(state, integration);
				this.logger.info(`${state.entry.displayName} hooks ${op}: ${state.outcome.ok ? 'ok' : `failed (${state.outcome.message})`}`);
			}
		};
		void run()
			.catch((err: unknown) => this.logger.error(`integration ${op} crashed: ${describe(err)}`))
			.finally(() => {
				this.#busy = null;
				safeEmit(emit, this.reply());
				finished();
			});
	}

	async #refresh(state: State, integration: AgentIntegration): Promise<void> {
		try {
			const r = cleanReport(await integration.status());
			state.status = r.status;
			state.details = r.details;
		} catch (err) {
			state.status = 'unknown';
			state.details = [`status check failed: ${describe(err)}`];
		}
		state.checkedAt = this.now();
	}

	async #change(state: State, integration: AgentIntegration, op: 'install' | 'update' | 'remove'): Promise<IntegrationOutcome> {
		try {
			const r = cleanReport(op === 'remove' ? await integration.uninstall() : await integration.install());
			const want: IntegrationStatus = op === 'remove' ? 'missing' : 'installed';
			if (r.status === want) return { op, ok: true, message: DONE[op], details: r.details };
			const reason = r.details.find((d) => /fail|error|denied/i.test(d)) ?? `the hooks are now ${LABEL[r.status]}`;
			return { op, ok: false, message: `Did not complete: ${reason}`, details: r.details };
		} catch (err) {
			return { op, ok: false, message: describe(err), details: [] };
		}
	}
}

function safeEmit(emit: (reply: IntegrationReply) => void, reply: IntegrationReply): void {
	try {
		emit(reply);
	} catch {
		// the inspector may be gone
	}
}
