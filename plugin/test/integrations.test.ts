import { describe, expect, it } from 'vitest';
import type { AgentAdapter, AgentIntegration, IntegrationReport } from '@hat/protocol';
import { ActionController } from '../src/actions/controller';
import { systemClock } from '../src/clock';
import { DisplayEngine } from '../src/display/engine';
import { INTEGRATION_EVENT, IntegrationManager, integrationEntriesOf, type IntegrationReply } from '../src/integrations';
import { normalizeGlobalSettings } from '../src/settings/global';
import { TerminalWindowTracker } from '../src/terminal-windows';
import { FakeHub, FakeRenderer, FakeTerminal, recordingLogger } from './fakes';

/** A fake integration whose operations resolve when the test says so. */
class FakeIntegration implements AgentIntegration {
	state: IntegrationReport['status'];
	calls: string[] = [];
	failNext: Error | null = null;
	reportNext: IntegrationReport | null = null;
	gate: Promise<void> | null = null;

	constructor(state: IntegrationReport['status']) {
		this.state = state;
	}

	async #op(name: string, after: IntegrationReport['status'], details: string[]): Promise<IntegrationReport> {
		this.calls.push(name);
		if (this.gate) await this.gate;
		if (this.failNext) {
			const e = this.failNext;
			this.failNext = null;
			throw e;
		}
		if (this.reportNext) {
			const r = this.reportNext;
			this.reportNext = null;
			return r;
		}
		this.state = after;
		return { status: after, details };
	}

	status = (): Promise<IntegrationReport> => this.#op('status', this.state, [`hooks: ${this.state}`]);
	install = (): Promise<IntegrationReport> => this.#op('install', 'installed', ['wrote skills/hyper-ai-terminal']);
	uninstall = (): Promise<IntegrationReport> => this.#op('uninstall', 'missing', ['removed skills/hyper-ai-terminal']);
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => (resolve = r));
	return { promise, resolve };
}

function setup(state: IntegrationReport['status'] = 'missing') {
	const integration = new FakeIntegration(state);
	const logger = recordingLogger();
	const manager = new IntegrationManager([{ agent: 'claude-code', displayName: 'Claude Code', integration }], logger, () => 42);
	const emitted: IntegrationReply[] = [];
	const send = (op: string, agent: string | undefined = 'claude-code') =>
		manager.handle({ event: INTEGRATION_EVENT, op, ...(agent ? { agent } : {}) }, (r) => emitted.push(r));
	const view = (r: IntegrationReply = manager.reply()) => r.agents[0]!;
	return { integration, logger, manager, emitted, send, view };
}

describe('hooks integration messages', () => {
	it.each(['installed', 'missing', 'outdated', 'unknown'] as const)('reports state %s on the first get', async (state) => {
		const { send, manager, view, emitted } = setup(state);
		const first = send('get', undefined);
		expect(view(first)).toMatchObject({ agent: 'claude-code', displayName: 'Claude Code', supported: true, status: null, busy: 'check' });
		await manager.idle();
		expect(view(emitted.at(-1))).toMatchObject({ status: state, details: [`hooks: ${state}`], busy: null, checkedAt: 42, outcome: null });
	});

	it('a cached get does not touch the files again', async () => {
		const { send, manager, integration } = setup('installed');
		send('get');
		await manager.idle();
		send('get');
		send('get', undefined);
		await manager.idle();
		expect(integration.calls).toEqual(['status']);
	});

	it('install: progress, then success, then a fresh status', async () => {
		const { send, manager, view, emitted, integration } = setup('missing');
		const r = send('install');
		expect(view(r).busy).toBe('install');
		await manager.idle();
		expect(integration.calls).toEqual(['install', 'status']);
		expect(view(emitted.at(-1))).toMatchObject({
			status: 'installed',
			busy: null,
			outcome: { op: 'install', ok: true, message: 'Installed.', details: ['wrote skills/hyper-ai-terminal'] },
		});
	});

	it('update installs over an outdated copy; remove uninstalls', async () => {
		const { send, manager, view, integration } = setup('outdated');
		send('update');
		await manager.idle();
		expect(view()).toMatchObject({ status: 'installed', outcome: { op: 'update', ok: true, message: 'Updated.' } });
		send('remove');
		await manager.idle();
		expect(view()).toMatchObject({ status: 'missing', outcome: { op: 'remove', ok: true, message: 'Removed.' } });
		expect(integration.calls).toEqual(['install', 'status', 'uninstall', 'status']);
	});

	it('failure: a thrown error becomes the outcome text', async () => {
		const { send, manager, view, integration } = setup('missing');
		integration.failNext = new Error('EACCES: permission denied, mkdir C:\\Users\\x\\.claude\\skills');
		send('install');
		await manager.idle();
		expect(view()).toMatchObject({
			status: 'missing',
			busy: null,
			outcome: { op: 'install', ok: false, message: 'EACCES: permission denied, mkdir C:\\Users\\x\\.claude\\skills' },
		});
	});

	it('failure: a report that does not reach the wanted state is not a success', async () => {
		const { send, manager, view, integration } = setup('missing');
		integration.reportNext = { status: 'unknown', details: ['failed: bridge exe not found in bin/bridge'] };
		send('install');
		await manager.idle();
		const v = view();
		expect(v.outcome).toMatchObject({ ok: false, message: 'Did not complete: failed: bridge exe not found in bin/bridge' });
	});

	it('a second press while one runs is ignored, not queued', async () => {
		const { send, manager, view, integration } = setup('missing');
		const gate = deferred();
		integration.gate = gate.promise;
		send('install');
		const second = send('remove');
		expect(second.ignored).toEqual({ agent: 'claude-code', op: 'remove', reason: 'busy' });
		expect(view(second).busy).toBe('install');
		const check = send('check');
		expect(check.ignored?.reason).toBe('busy');
		integration.gate = null;
		gate.resolve();
		await manager.idle();
		expect(integration.calls).toEqual(['install', 'status']);
		expect(manager.busy).toBeNull();
	});

	it('check re-reads the state on request', async () => {
		const { send, manager, view, integration } = setup('installed');
		send('get');
		await manager.idle();
		integration.state = 'outdated';
		send('check');
		await manager.idle();
		expect(view().status).toBe('outdated');
	});

	it('rejects malformed or unknown requests without doing anything', () => {
		const { manager, integration } = setup();
		const emit = () => {};
		expect(manager.handle(null, emit).ignored?.reason).toBe('bad-request');
		expect(manager.handle({ op: 'format-disk', agent: 'claude-code' }, emit).ignored?.reason).toBe('bad-request');
		expect(manager.handle({ op: 'install', agent: 'codex' }, emit).ignored?.reason).toBe('unknown-agent');
		expect(integration.calls).toEqual([]);
	});

	it('an adapter without integration is listed as unsupported and refuses operations', () => {
		const adapters = [{ id: 'other', displayName: 'Other agent' } as AgentAdapter];
		const manager = new IntegrationManager(integrationEntriesOf(adapters), recordingLogger());
		const reply = manager.handle({ op: 'get' }, () => {});
		expect(reply.agents).toEqual([
			expect.objectContaining({ agent: 'other', displayName: 'Other agent', supported: false, status: null, busy: null }),
		]);
		expect(manager.handle({ op: 'install', agent: 'other' }, () => {}).ignored?.reason).toBe('unsupported');
		expect(manager.busy).toBeNull();
	});

	it('report text is passed on as data, with control characters and length capped', async () => {
		const { send, manager, view, integration } = setup('missing');
		integration.reportNext = { status: 'installed', details: ['<script>alert(1)</script>\u0007\nnext', 'x'.repeat(1000)] };
		send('install');
		await manager.idle();
		const d = view().outcome!.details;
		expect(d[0]).toBe('<script>alert(1)</script> next');
		expect(d[1]).toHaveLength(300);
	});

	it('startup logs one line saying where to press, and never installs', async () => {
		for (const [state, needle] of [
			['missing', 'press Install'],
			['outdated', 'press Update'],
		] as const) {
			const { manager, logger, integration } = setup(state);
			await manager.checkAtStartup('Plugin settings');
			const lines = logger.lines.filter((l) => l.includes('hooks'));
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain(needle);
			expect(lines[0]).toContain('Plugin settings');
			expect(integration.calls).toEqual(['status']);
		}
	});
});

describe('controller routes hooks messages', () => {
	it('uses the integrations it was given, keyed by agent id', async () => {
		const integration = new FakeIntegration('missing');
		const adapters = [{ id: 'claude-code', displayName: 'Claude Code', integration } as unknown as AgentAdapter];
		const logger = recordingLogger();
		const integrations = new IntegrationManager(integrationEntriesOf(adapters), logger);
		const hub = new FakeHub();
		const terminal = new FakeTerminal();
		const globals = normalizeGlobalSettings({});
		const engine = new DisplayEngine({
			renderer: new FakeRenderer(),
			clock: systemClock,
			logger,
			getGlobals: () => globals,
			getInput: () => ({ snapshot: hub.getSnapshot(), terminal: { window: null, windowCount: 0 }, activity: () => [] }),
		});
		const windows = new TerminalWindowTracker(terminal, systemClock, logger);
		const controller = new ActionController({ hub, terminal, engine, windows, clock: systemClock, logger, globals: () => globals, integrations });
		const emitted: IntegrationReply[] = [];
		controller.integrationMessage({ event: INTEGRATION_EVENT, op: 'install', agent: 'claude-code' }, (r) => emitted.push(r));
		await integrations.idle();
		expect(emitted.at(-1)!.agents[0]).toMatchObject({ status: 'installed', outcome: { ok: true } });
	});

	it('without integrations it answers with an empty list', () => {
		const logger = recordingLogger();
		const hub = new FakeHub();
		const terminal = new FakeTerminal();
		const globals = normalizeGlobalSettings({});
		const engine = new DisplayEngine({
			renderer: new FakeRenderer(),
			clock: systemClock,
			logger,
			getGlobals: () => globals,
			getInput: () => ({ snapshot: hub.getSnapshot(), terminal: { window: null, windowCount: 0 }, activity: () => [] }),
		});
		const windows = new TerminalWindowTracker(terminal, systemClock, logger);
		const controller = new ActionController({ hub, terminal, engine, windows, clock: systemClock, logger, globals: () => globals });
		expect(controller.integrationMessage({ op: 'get' }, () => {})).toEqual({ event: INTEGRATION_EVENT, agents: [] });
	});
});
