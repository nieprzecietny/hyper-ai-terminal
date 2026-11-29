// Property inspector behaviour shared by every action of the plugin.
// - Shows only the sections that apply to the current action (data-actions="id id ...").
// - Shows a live status panel. Everything in it that comes from a session is untrusted text:
//   it is only ever written with textContent, never as HTML.
(function () {
	'use strict';
	const { streamDeckClient } = window.SDPIComponents;
	const PREFIX = 'com.hyperai.terminal.';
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

	function applyVisibility() {
		for (const el of document.querySelectorAll('[data-actions]')) {
			const ids = el.getAttribute('data-actions').split(/\s+/);
			const when = el.getAttribute('data-when-target');
			el.hidden = !ids.includes(actionId) || (when !== null && when !== target);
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

	streamDeckClient.sendToPropertyInspector.subscribe(function (ev) {
		if (ev && ev.payload && ev.payload.event === 'hat.status') renderStatus(ev.payload);
	});

	streamDeckClient.didReceiveSettings.subscribe(function (ev) {
		const settings = (ev && ev.payload && ev.payload.settings) || {};
		target = typeof settings.target === 'string' ? settings.target : 'selected';
		applyVisibility();
	});

	streamDeckClient.getConnectionInfo().then(function (info) {
		const uuid = (info && info.actionInfo && info.actionInfo.action) || '';
		actionId = uuid.startsWith(PREFIX) ? uuid.slice(PREFIX.length) : '';
		const settings = (info && info.actionInfo && info.actionInfo.payload && info.actionInfo.payload.settings) || {};
		target = typeof settings.target === 'string' ? settings.target : 'selected';
		applyVisibility();
		requestStatus();
		setInterval(requestStatus, 2000);
	});

	applyVisibility();
})();
