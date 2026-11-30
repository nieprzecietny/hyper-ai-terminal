import { beforeAll, describe, expect, it } from 'vitest';

interface ViewModel {
	agent: string;
	title: string;
	headline: string;
	tone: string;
	details: string[];
	progress: string | null;
	buttons: { op: string; label: string; primary: boolean }[];
	explain: string | null;
	outcome: { ok: boolean; text: string; details: string[] } | null;
}
interface HatIntegrationView {
	viewModel(v: unknown): ViewModel;
	ignoredText(i: unknown): string | null;
}

let api: HatIntegrationView;

beforeAll(async () => {
	// The inspector script is a plain browser script that registers itself on globalThis.
	const script: string = new URL('../pl.nieprzecietny.hyper-ai-terminal.sdPlugin/ui/integration-view.js', import.meta.url).href;
	await import(script);
	api = (globalThis as unknown as { HatIntegrationView: HatIntegrationView }).HatIntegrationView;
});

const base = { agent: 'claude-code', displayName: 'Claude Code', supported: true, details: [], busy: null, outcome: null };
const ops = (vm: ViewModel) => vm.buttons.map((b) => b.op);

describe('inspector hooks view model', () => {
	it('missing: Install with an explanation', () => {
		const vm = api.viewModel({ ...base, status: 'missing' });
		expect(vm).toMatchObject({ title: 'Claude Code hooks', headline: 'Not installed', tone: 'warn', progress: null });
		expect(ops(vm)).toEqual(['install', 'check']);
		expect(vm.buttons[0]).toMatchObject({ label: 'Install', primary: true });
		expect(vm.explain).toContain('~/.claude/skills');
		expect(vm.explain).toContain('/reload-plugins');
		expect(vm.explain).toContain('Nothing is uploaded');
	});

	it('Codex gets its own block, and the explanation names the trust step Codex requires', () => {
		const vm = api.viewModel({ ...base, agent: 'codex', displayName: 'Codex', status: 'missing' });
		expect(vm).toMatchObject({ agent: 'codex', title: 'Codex hooks', headline: 'Not installed', tone: 'warn' });
		expect(ops(vm)).toEqual(['install', 'check']);
		expect(vm.explain).toContain('~/.codex/hooks.json');
		expect(vm.explain).toContain('/hooks');
		expect(vm.explain).toContain('Nothing is uploaded');
	});

	it('outdated: Update, Remove', () => {
		const vm = api.viewModel({ ...base, status: 'outdated', details: ['version 1 installed, 2 available'] });
		expect(vm.headline).toBe('Update available');
		expect(ops(vm)).toEqual(['update', 'remove', 'check']);
		expect(vm.details).toEqual(['version 1 installed, 2 available']);
		expect(vm.explain).not.toBeNull();
	});

	it('installed: Remove, no explanation', () => {
		const vm = api.viewModel({ ...base, status: 'installed' });
		expect(vm).toMatchObject({ headline: 'Installed', tone: 'ok', explain: null });
		expect(ops(vm)).toEqual(['remove', 'check']);
	});

	it('unknown or not yet checked: only check again', () => {
		expect(ops(api.viewModel({ ...base, status: 'unknown' }))).toEqual(['check']);
		const vm = api.viewModel({ ...base, status: null });
		expect(vm.headline).toBe('Not checked yet');
		expect(ops(vm)).toEqual(['check']);
	});

	it('busy: progress text and no buttons', () => {
		for (const [busy, text] of [
			['install', 'Installing…'],
			['update', 'Updating…'],
			['remove', 'Removing…'],
			['check', 'Checking…'],
		]) {
			const vm = api.viewModel({ ...base, status: 'missing', busy });
			expect(vm.progress).toBe(text);
			expect(vm.buttons).toEqual([]);
		}
	});

	it('outcome: result or error text, kept as plain strings', () => {
		const ok = api.viewModel({ ...base, status: 'installed', outcome: { op: 'install', ok: true, message: 'Installed.', details: ['wrote x'] } });
		expect(ok.outcome).toEqual({ ok: true, text: 'Installed.', details: ['wrote x'] });
		const err = api.viewModel({ ...base, status: 'missing', outcome: { op: 'install', ok: false, message: '<b>EACCES</b>', details: [] } });
		expect(err.outcome).toEqual({ ok: false, text: '<b>EACCES</b>', details: [] });
	});

	it('unsupported agents and garbage input', () => {
		expect(api.viewModel({ ...base, supported: false })).toMatchObject({ headline: 'Not available', buttons: [] });
		expect(api.viewModel(null)).toMatchObject({ headline: 'Not available', buttons: [] });
		expect(ops(api.viewModel({ ...base, status: 'bogus' }))).toEqual(['check']);
		expect(api.viewModel({ ...base, agent: 'codex', displayName: 'Codex', status: 'missing' }).explain).not.toContain('Claude');
	});

	it('explains ignored requests', () => {
		expect(api.ignoredText({ reason: 'busy' })).toContain('still running');
		expect(api.ignoredText(undefined)).toBeNull();
	});
});
