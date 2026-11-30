// Fake `hat-bridge.exe serve` for unit tests. Speaks the serve protocol on stdin/stdout.
// Usage: node fake-bridge.mjs <logFile> [--no-ready] [--ignore-stdin-close] [--garbage]
// Every request is appended to <logFile> as one JSON line, plus {"event":"start"} and {"event":"stdin-closed"}.
// Behaviour by pid: 999 crash (exit 3, no reply), 998 never reply, 997 access-denied, 996 unknown error code,
// 995 reply after 300 ms. Other ops answer with plausible results.
import fs from 'node:fs';
import readline from 'node:readline';

const [logFile, ...flags] = process.argv.slice(2);
const log = (obj) => fs.appendFileSync(logFile, JSON.stringify(obj) + '\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

log({ event: 'start', pid: process.pid });
process.stderr.write('fake bridge diagnostics line\n');
if (flags.includes('--garbage')) process.stdout.write('this is not json\n');
if (!flags.includes('--no-ready')) send({ event: 'ready', version: 'fake', protocol: 1, pid: process.pid });

const windows = [
	{ id: '0x10', title: 'one', isForeground: true, zOrder: 0, minimized: false, elevated: false, tabs: [
		{ index: 0, title: 'a', isSelected: false },
		{ index: 1, title: 'b', isSelected: true },
	] },
];

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
	const req = JSON.parse(line);
	log(req);
	const ok = (result) => send({ id: req.id, ok: true, result });
	const fail = (code, message) => send({ id: req.id, ok: false, error: { code, message } });
	if (req.pid === 999) process.exit(3);
	if (req.pid === 998) return;
	if (req.pid === 997) return fail('access-denied', 'elevated');
	if (req.pid === 996) return fail('bad-request', 'weird');
	if (req.pid === 995) return setTimeout(() => ok({ records: 0, slow: true }), 300);
	switch (req.op) {
		case 'sendInput': return ok({ records: 2 });
		case 'focus': return ok({ windowFocused: true, tabSelected: true, windowId: '0x10', tabIndex: 1, method: 'marker', elapsedMs: 5 });
		case 'listWindows': return ok(windows);
		case 'cycleTab': return ok(req.delta === 0 ? null : windows[0]);
		case 'cycleWindow': return ok(windows[0]);
		case 'isAlive':
			if (req.pid === 4243) return ok(true); // an older bridge answering with a bare boolean
			return ok(req.pid === 4242
				? { alive: true, name: 'claude.exe', startedAtFileTime: '134088000000000000' }
				: { alive: false, name: null, startedAtFileTime: null });
		case 'findProcesses':
			if (req.name === 'old-bridge.exe') return ok(true); // a bridge without this operation
			return ok([
				{ pid: 500, parentPid: 400, name: 'codex.exe', startedAtFileTime: '134088000000000000', cwd: 'C:\\work\\shop', commandLine: 'codex.exe', hasConsole: true },
				{ pid: 501, parentPid: 1, name: 'codex.exe', startedAtFileTime: null, cwd: null, commandLine: null, hasConsole: null }, // elevated: unreadable
				{ pid: 'x', cwd: 'ignored' },
			]);
		default: return ok(true);
	}
});
rl.on('close', () => {
	log({ event: 'stdin-closed' });
	if (flags.includes('--ignore-stdin-close')) setInterval(() => {}, 1000);
	else process.exit(0);
});
