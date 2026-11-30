// Property inspector behaviour shared by every action of the plugin.
// - Shows only the sections that apply to the current action (data-actions="id id ...").
// - Shows a live status panel. Everything in it that comes from a session is untrusted text:
//   it is only ever written with textContent, never as HTML.
(function () {
	'use strict';
	const { streamDeckClient } = window.SDPIComponents;
	const PREFIX = 'pl.nieprzecietny.hyper-ai-terminal.';
	const PHASES = {
		starting: 'starting',
		idle: 'idle',
		working: 'working',
		awaiting_permission: 'needs permission',
		awaiting_answer: 'asks a question',
		error: 'error',
		ended: 'ended',
	};

	let actionId = '';
	let target = 'selected';
	let operation = 'chords';

	function applyVisibility() {
		for (const el of document.querySelectorAll('[data-actions]')) {
			const ids = el.getAttribute('data-actions').split(/\s+/);
			const when = el.getAttribute('data-when-target');
			const whenOperation = el.getAttribute('data-when-operation');
			el.hidden = !ids.includes(actionId) || (when !== null && when !== target) || (whenOperation !== null && whenOperation !== operation);
		}
	}

	function text(el, value) {
		el.textContent = value == null ? '' : String(value);
	}

	function renderStatus(status) {
		const box = document.getElementById('status');
		box.hidden = false;
		const health = status.health || {};
		const hub = health.ingest === 'listening' ? 'running' : health.ingest === 'error' ? 'not running' : String(health.ingest || 'unknown');
		const term = health.terminal === 'ok' ? 'terminal bridge ok' : 'terminal bridge unavailable';
		text(document.getElementById('status-hub'), hub + ', ' + term);

		const targetRow = document.getElementById('status-target-row');
		targetRow.hidden = !status.target;
		if (status.target) {
			text(document.getElementById('status-target'), status.target.title + ' (' + (PHASES[status.target.phase] || status.target.phase) + ')');
		}

		const list = document.getElementById('status-sessions');
		list.replaceChildren();
		for (const s of Array.isArray(status.sessions) ? status.sessions.slice(0, 16) : []) {
			const li = document.createElement('li');
			if (s.selected) li.className = 'selected';
			const title = document.createElement('span');
			text(title, s.title);
			const phase = document.createElement('span');
			phase.className = 'phase';
			text(phase, PHASES[s.phase] || s.phase);
			li.append(title, phase);
			list.append(li);
		}
	}

	function requestStatus() {
		streamDeckClient.send('sendToPlugin', { event: 'hat.status' }).catch(function () {});
	}

	// -- agent hooks (install / update / remove) ---------------------------------------------
	const HOOKS_EVENT = 'hat.integration';

	function el(tag, className, value) {
		const node = document.createElement(tag);
		if (className) node.className = className;
		if (value !== undefined) text(node, value);
		return node;
	}

	function list(className, values) {
		const ul = el('ul', className);
		for (const v of values) ul.append(el('li', '', v));
		return ul;
	}

	function sendHooks(agent, op) {
		const message = { event: HOOKS_EVENT, op: op };
		if (agent) message.agent = agent;
		return streamDeckClient.send('sendToPlugin', message).catch(function () {});
	}

	function renderHooks(reply) {
		const box = document.getElementById('integrations');
		if (!box) return;
		const views = Array.isArray(reply.agents) ? reply.agents : [];
		box.replaceChildren();
		for (const v of views) {
			const vm = window.HatIntegrationView.viewModel(v);
			const section = el('div', 'hooks');
			section.append(el('div', 'hooks-title', vm.title));
			section.append(el('div', 'hooks-state tone-' + vm.tone, vm.headline));
			if (vm.details.length) section.append(list('hooks-details', vm.details));
			if (vm.progress) section.append(el('div', 'hooks-progress', vm.progress));
			if (vm.outcome) {
				section.append(el('div', 'hooks-outcome ' + (vm.outcome.ok ? 'ok' : 'err'), vm.outcome.text));
				if (vm.outcome.details.length) section.append(list('hooks-details', vm.outcome.details));
			}
			if (vm.explain) section.append(el('p', 'hooks-explain', vm.explain));
			if (vm.buttons.length) {
				const row = el('div', 'hooks-buttons');
				for (const b of vm.buttons) {
					const button = el('button', b.primary ? 'hat-btn primary' : 'hat-btn', b.label);
					button.type = 'button';
					button.addEventListener('click', function () {
						for (const other of row.querySelectorAll('button')) other.disabled = true;
						row.append(el('span', 'hooks-progress', 'Sending…'));
						sendHooks(vm.agent, b.op);
					});
					row.append(button);
				}
				section.append(row);
			}
			// Only on the reply that carried it: the next update (e.g. the running operation finishing) clears it.
			const note = reply.ignored && reply.ignored.agent === vm.agent ? window.HatIntegrationView.ignoredText(reply.ignored) : null;
			if (note) section.append(el('div', 'hooks-note', note));
			box.append(section);
		}
	}

	streamDeckClient.sendToPropertyInspector.subscribe(function (ev) {
		if (!ev || !ev.payload) return;
		if (ev.payload.event === 'hat.status') renderStatus(ev.payload);
		else if (ev.payload.event === HOOKS_EVENT) renderHooks(ev.payload);
	});

	function applySettings(settings) {
		target = typeof settings.target === 'string' ? settings.target : 'selected';
		operation = settings.operation === 'transcript' ? 'transcript' : 'chords';
		applyVisibility();
	}

	streamDeckClient.didReceiveSettings.subscribe(function (ev) {
		applySettings((ev && ev.payload && ev.payload.settings) || {});
	});

	streamDeckClient.getConnectionInfo().then(function (info) {
		const uuid = (info && info.actionInfo && info.actionInfo.action) || '';
		actionId = uuid.startsWith(PREFIX) ? uuid.slice(PREFIX.length) : '';
		const settings = (info && info.actionInfo && info.actionInfo.payload && info.actionInfo.payload.settings) || {};
		applySettings(settings);
		requestStatus();
		setInterval(requestStatus, 2000);
		// Hooks state once per opening (the plugin checks the files only when asked).
		sendHooks(null, 'get');
	});

	applyVisibility();
})();
