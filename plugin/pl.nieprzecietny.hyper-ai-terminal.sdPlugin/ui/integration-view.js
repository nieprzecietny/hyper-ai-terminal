// Pure view model for the "hooks" block of the property inspector: plugin state in, words and
// buttons out. No DOM here, so it is unit tested (plugin/test/integration-view.test.ts).
// Every string taken from the state is untrusted and is rendered with textContent by pi.js.
(function (root) {
	'use strict';

	const HEADLINES = {
		installed: 'Installed',
		missing: 'Not installed',
		outdated: 'Update available',
		unknown: 'Unknown',
	};

	const PROGRESS = {
		check: 'Checking…',
		install: 'Installing…',
		update: 'Updating…',
		remove: 'Removing…',
	};

	const BUTTONS = {
		install: { op: 'install', label: 'Install', primary: true },
		update: { op: 'update', label: 'Update', primary: true },
		remove: { op: 'remove', label: 'Remove', primary: false },
		check: { op: 'check', label: 'Check again', primary: false },
	};

	const EXPLAIN = {
		'claude-code':
			'Installing adds one folder under ~/.claude/skills, so that new Claude Code sessions report to the deck. ' +
			'Sessions already running need /reload-plugins or a restart. Nothing is uploaded.',
		codex:
			'Installing adds one folder under ~/.codex and entries in ~/.codex/hooks.json (your own hooks there are kept), ' +
			'so that Codex sessions report to the deck. Codex runs new hooks only after you trust them: start Codex and run /hooks once. ' +
			'Nothing is uploaded.',
	};
	const EXPLAIN_GENERIC = 'Installing adds the hooks of this agent, so that new sessions report to the deck. Nothing is uploaded.';

	const IGNORED = {
		busy: 'Another hooks operation is still running. Wait for it to finish.',
		unsupported: 'This agent has no hooks to install.',
		'unknown-agent': 'Unknown agent.',
		'bad-request': 'The request was not understood.',
	};

	function lines(value) {
		return Array.isArray(value) ? value.map((l) => String(l)) : [];
	}

	/**
	 * @param {object} v one entry of reply.agents
	 * @returns {{agent: string, title: string, headline: string, tone: string, details: string[],
	 *   progress: string|null, buttons: {op: string, label: string, primary: boolean}[],
	 *   explain: string|null, outcome: {ok: boolean, text: string, details: string[]}|null}}
	 */
	function viewModel(v) {
		const agent = String((v && v.agent) || '');
		const title = String((v && v.displayName) || agent || 'Agent') + ' hooks';
		const base = { agent, title, details: [], progress: null, buttons: [], explain: null, outcome: null };
		if (!v || v.supported === false) {
			return Object.assign(base, { headline: 'Not available', tone: 'muted' });
		}
		const status = typeof v.status === 'string' && HEADLINES[v.status] ? v.status : null;
		const out = Object.assign(base, {
			headline: status ? HEADLINES[status] : 'Not checked yet',
			tone: status === 'installed' ? 'ok' : status === 'missing' || status === 'outdated' ? 'warn' : 'muted',
			details: lines(v.details),
		});
		if (v.outcome && typeof v.outcome === 'object') {
			out.outcome = { ok: v.outcome.ok === true, text: String(v.outcome.message || ''), details: lines(v.outcome.details) };
		}
		if (typeof v.busy === 'string' && PROGRESS[v.busy]) {
			out.progress = PROGRESS[v.busy];
			return out; // no buttons while an operation runs
		}
		const explain = EXPLAIN[agent] || EXPLAIN_GENERIC;
		if (status === 'missing') {
			out.buttons = [BUTTONS.install, BUTTONS.check];
			out.explain = explain;
		} else if (status === 'outdated') {
			out.buttons = [BUTTONS.update, BUTTONS.remove, BUTTONS.check];
			out.explain = explain;
		} else if (status === 'installed') {
			out.buttons = [BUTTONS.remove, BUTTONS.check];
		} else {
			out.buttons = [BUTTONS.check];
		}
		return out;
	}

	function ignoredText(ignored) {
		return ignored && IGNORED[ignored.reason] ? IGNORED[ignored.reason] : null;
	}

	root.HatIntegrationView = { viewModel, ignoredText, HEADLINES, PROGRESS };
})(globalThis);
