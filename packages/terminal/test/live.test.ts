/**
 * Live tests against the real hat-bridge.exe and Windows Terminal. Skipped unless HAT_LIVE=1.
 * Build first: npm run build -w @hat/terminal
 *
 * Safety: everything acts on consoles these tests start in their own, uniquely named Windows Terminal
 * windows. The previous foreground window is restored after every step that changes focus, and global
 * key input is sent only while the test's own window is in the foreground.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TerminalError, type TerminalController, type TerminalWindow } from '@hat/protocol';
import { BridgeProcess, createWindowsTerminalController, type WindowsTerminalController } from '../src/index';
import {
	charsText,
	debugCommand,
	distExe,
	foregroundWindow,
	keyDowns,
	keyRecords,
	prepareScratch,
	readLog,
	restoreForeground,
	spawnReader,
	waitFor,
	type Reader,
} from './live-helpers';

const LIVE = process.env['HAT_LIVE'] === '1';

describe.skipIf(!LIVE)('live: hat-bridge.exe in Windows Terminal', () => {
	const runId = Math.random().toString(36).slice(2, 8);
	const windowName = `hat-live-${runId}`;
	const same = `hat-live-${runId}-same`;
	let scratch: { dir: string; readerExe: string };
	let userForeground: string | null = null;
	let controller: TerminalController;
	let raw: BridgeProcess;
	let classic: Reader, vtrecords: Reader, vt: Reader, line: Reader, splitLeft: Reader, splitRight: Reader;
	const readers: Reader[] = [];
	let ourWindowId = '';

	async function ourWindow(): Promise<TerminalWindow> {
		const w = (await controller.listWindows()).find((x) => x.id === ourWindowId);
		if (!w) throw new Error('test window not found');
		return w;
	}

	async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
		await expect(p).rejects.toBeInstanceOf(TerminalError);
		await p.catch((e: TerminalError) => expect(e.code).toBe(code));
	}

	beforeAll(async () => {
		if (!existsSync(distExe)) throw new Error(`Build the bridge first (npm run build -w @hat/terminal): ${distExe} is missing`);
		scratch = prepareScratch();
		userForeground = foregroundWindow();
		try {
			classic = await spawnReader(scratch, windowName, { mode: 'classic', title: same });
			vtrecords = await spawnReader(scratch, windowName, { mode: 'vtrecords', title: same });
			vt = await spawnReader(scratch, windowName, { mode: 'vt', title: `hat-live-${runId}-vt` });
			line = await spawnReader(scratch, windowName, { mode: 'line', title: `hat-live-${runId}-line` });
			// A fifth tab split into two panes; the right pane is active after the split.
			splitLeft = await spawnReader(scratch, windowName, { mode: 'classic', title: `hat-live-${runId}-left` });
			splitRight = await spawnReader(scratch, windowName, { mode: 'classic', title: `hat-live-${runId}-right`, split: true });
			readers.push(classic, vtrecords, vt, line, splitLeft, splitRight);
		} finally {
			restoreForeground(userForeground);
		}
		controller = createWindowsTerminalController({ bridgePath: distExe });
		await controller.start();
		raw = new BridgeProcess({ command: distExe });
		await raw.start();
		const info = (await raw.request('consoleInfo', { pid: classic.pid })) as { ownerWindow: string };
		ourWindowId = info.ownerWindow;
	}, 90_000);

	afterAll(async () => {
		try {
			for (const r of readers) {
				await controller?.sendInput({ pid: r.pid }, [{ kind: 'text', text: '~~quit~~' }, { kind: 'keys', keys: ['enter'] }]).catch(() => undefined);
			}
			// Safety net: our own readers that did not quit (their windows close with them).
			await new Promise((r) => setTimeout(r, 500));
			for (const r of readers) {
				if (await controller?.isAlive(r.pid).catch(() => false)) {
					try {
						process.kill(r.pid);
					} catch {
						// gone
					}
				}
			}
		} finally {
			await controller?.stop();
			await raw?.stop();
			restoreForeground(userForeground);
		}
	}, 30_000);

	it('the console of a reader is owned by its Windows Terminal window', async () => {
		const info = (await raw.request('consoleInfo', { pid: vt.pid })) as Record<string, unknown>;
		expect(info['consoleWindowClass']).toBe('PseudoConsoleWindow');
		expect(info['ownerWindowClass']).toBe('CASCADIA_HOSTING_WINDOW_CLASS');
		expect(info['ownerWindow']).toBe(ourWindowId);
	});

	it('types named keys with the virtual key, scan code and modifier state of a real key press', async () => {
		const before = keyRecords(classic.file).length;
		await controller.sendInput({ pid: classic.pid }, [
			{ kind: 'keys', keys: ['enter', 'esc', 'up', 'down', 'left', 'right', 'shift+tab', 'ctrl+o', 'pageup', 'pagedown', 'space', 'alt+m', 'f5', 'ctrl+c'] },
		]);
		const recs = await waitFor(() => {
			const r = keyRecords(classic.file).slice(before);
			return r.length >= 36 ? r : null;
		}, 4000, 'key records');
		const downs = recs.filter((r) => r.down && ![0x10, 0x11, 0x12].includes(r.vk));
		const SHIFT = 0x10, LCTRL = 0x08, LALT = 0x02, ENH = 0x100;
		expect(downs.map((r) => [r.vk, r.ch, r.state])).toEqual([
			[0x0d, 13, 0],
			[0x1b, 27, 0],
			[0x26, 0, ENH],
			[0x28, 0, ENH],
			[0x25, 0, ENH],
			[0x27, 0, ENH],
			[0x09, 9, SHIFT],
			[0x4f, 15, LCTRL],
			[0x21, 0, ENH],
			[0x22, 0, ENH],
			[0x20, 32, 0],
			[0x4d, 109, LALT],
			[0x74, 0, 0],
			[0x43, 3, LCTRL],
		]);
		expect(downs.every((r) => r.scan > 0)).toBe(true);
		// Modifier keys are pressed and released around the chord.
		expect(recs.filter((r) => r.vk === 0x10).map((r) => r.down)).toEqual([true, false]);
		// The bridge survived the Ctrl+C it typed while attached, and keeps working.
		expect(controller.available).toBe(true);
		expect(await controller.isAlive(classic.pid)).toBe(true);
	});

	it('types text as Unicode characters, including surrogate pairs', async () => {
		const before = keyDowns(classic.file).length;
		await controller.sendInput({ pid: classic.pid }, [{ kind: 'text', text: 'Aé😀z' }]);
		const downs = await waitFor(() => {
			const d = keyDowns(classic.file).slice(before);
			return d.length >= 5 ? d : null;
		}, 4000, 'text records');
		expect(downs.map((r) => r.ch)).toEqual([0x41, 0xe9, 0xd83d, 0xde00, 0x7a]);
		expect(downs[0]!.state & 0x10).toBe(0x10); // "A" comes with Shift, like a real key press
	});

	it('reaches programs that read in virtual-terminal input mode', async () => {
		await controller.sendInput({ pid: vt.pid }, [
			{ kind: 'keys', keys: ['up', 'shift+tab', 'ctrl+o', 'pageup', 'pagedown', 'esc', 'enter'] },
			{ kind: 'text', text: 'hi😀' },
			{ kind: 'paste', text: 'a\nb' },
		]);
		const expected = '\x1b[A\x1b[Z\x0f\x1b[5~\x1b[6~\x1b\rhi😀\x1b[200~a\rb\x1b[201~';
		const text = await waitFor(() => (charsText(vt.file).includes(expected) ? charsText(vt.file) : null), 4000, 'vt chars');
		expect(text).toContain(expected);

		await controller.sendInput({ pid: vtrecords.pid }, [{ kind: 'keys', keys: ['down', 'shift+tab'] }]);
		const chars = await waitFor(() => {
			const s = keyDowns(vtrecords.file).map((r) => String.fromCharCode(r.ch)).join('');
			return s.includes('\x1b[B\x1b[Z') ? s : null;
		}, 4000, 'vt records');
		expect(chars).toContain('\x1b[B\x1b[Z');
	});

	it('reaches classic line readers, and survives Ctrl+C in a processed-input console', async () => {
		await controller.sendInput({ pid: line.pid }, [{ kind: 'text', text: 'hello line' }, { kind: 'keys', keys: ['enter'] }]);
		await waitFor(() => charsText(line.file).includes('hello line\r\n'), 4000, 'line');
		await controller.sendInput({ pid: line.pid }, [{ kind: 'keys', keys: ['ctrl+c'] }, { kind: 'delay', ms: 100 }, { kind: 'text', text: 'after' }, { kind: 'keys', keys: ['enter'] }]);
		await waitFor(() => charsText(line.file).includes('after\r\n'), 4000, 'line after ctrl+c');
		expect(controller.available).toBe(true);
	});

	it('reports a vanished process and a process without a console', async () => {
		const gone = spawn(process.execPath, ['-e', '0'], { windowsHide: true });
		const pid = gone.pid!;
		await new Promise((r) => gone.once('exit', r));
		for (let i = 0; i < 50 && (await controller.isAlive(pid)); i++) await new Promise((r) => setTimeout(r, 50));
		expect(await controller.isAlive(pid)).toBe(false);
		expect(await (controller as WindowsTerminalController).processInfo(pid)).toEqual({ alive: false, name: null, startedAtFileTime: null });
		await expectCode(controller.sendInput({ pid }, [{ kind: 'keys', keys: ['enter'] }]), 'target-not-found');

		// Process facts of a live process: image name and FILETIME creation time (for stale-pid detection).
		const facts = await (controller as WindowsTerminalController).processInfo(classic.pid);
		expect(facts.alive).toBe(true);
		expect(facts.name).toBe('hat-bridge.exe');
		expect(facts.startedAtFileTime).toMatch(/^\d+$/);
		const startedMs = Number(BigInt(facts.startedAtFileTime!) / 10000n - 11644473600000n);
		expect(Math.abs(startedMs - Date.now())).toBeLessThan(10 * 60_000);
		const self = await (controller as WindowsTerminalController).processInfo(process.pid);
		expect(self.name).toBe('node.exe');
		expect(self.startedAtFileTime).not.toBe(facts.startedAtFileTime);

		const detached = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 20000)'], { detached: true, stdio: 'ignore', windowsHide: true });
		try {
			await expectCode(controller.sendInput({ pid: detached.pid! }, [{ kind: 'keys', keys: ['enter'] }]), 'target-not-found');
			expect(await controller.isAlive(detached.pid!)).toBe(true);
		} finally {
			detached.kill();
		}
	});

	it('lists the test window with its tabs', async () => {
		const w = await ourWindow();
		expect(w.tabs.length).toBe(5);
		expect(w.tabs.filter((t) => t.title === same)).toHaveLength(2);
	});

	it('selects a tab by index', async () => {
		try {
			await controller.selectTab(ourWindowId, 2);
			for (let i = 0; i < 20 && !(await ourWindow()).tabs[2]?.isSelected; i++) await new Promise((r) => setTimeout(r, 50));
			expect((await ourWindow()).tabs[2]!.isSelected).toBe(true);
		} finally {
			// Windows Terminal activates its window when a tab is selected through UI Automation.
			restoreForeground(userForeground);
		}
	});

	it('focus by pid selects the right tab among identically titled tabs', async () => {
		try {
			const r1 = await controller.focus({ pid: vtrecords.pid });
			expect(r1).toMatchObject({ windowFocused: true, tabSelected: true, windowId: ourWindowId, tabIndex: 1 });
			let w = await ourWindow();
			expect(w.tabs[1]!.isSelected).toBe(true);
			expect(w.isForeground).toBe(true);

			const r0 = await controller.focus({ pid: classic.pid });
			expect(r0).toMatchObject({ windowFocused: true, tabSelected: true, tabIndex: 0 });
			w = await ourWindow();
			expect(w.tabs[0]!.isSelected).toBe(true);
			// The console titles were restored.
			const t = (await raw.request('consoleInfo', { pid: classic.pid })) as { title: string };
			expect(t.title).toBe(same);

			// A minimized window is restored.
			expect(debugCommand(['minimize', '--window', ourWindowId])).toBe(true);
			const r2 = await controller.focus({ pid: vtrecords.pid });
			expect(r2).toMatchObject({ windowFocused: true, tabSelected: true, tabIndex: 1 });
			const listed = (await raw.request('listWindows')) as Array<{ id: string; minimized: boolean }>;
			expect(listed.find((x) => x.id === ourWindowId)?.minimized).toBe(false);
		} finally {
			restoreForeground(userForeground);
		}
	});

	it('focus by pid finds a target in an inactive split pane', async () => {
		try {
			const r = await controller.focus({ pid: splitLeft.pid });
			expect(r).toMatchObject({ windowFocused: true, tabSelected: true, tabIndex: 4 });
			const info = (await raw.request('consoleInfo', { pid: splitLeft.pid })) as { title: string };
			expect(info.title).toBe(splitLeft.title);
			const w = await ourWindow();
			expect(w.tabs[4]!.title).toBe(splitLeft.title); // the left pane is now the active one
		} finally {
			restoreForeground(userForeground);
		}
	}, 20_000);

	it('cycles tabs in the foreground terminal window', async () => {
		try {
			await controller.focus({ pid: classic.pid });
			if (foregroundWindow() !== ourWindowId) return; // never cycle someone else's window
			const w1 = await controller.cycleTab(1);
			expect(w1?.id).toBe(ourWindowId);
			expect(w1?.tabs[1]?.isSelected).toBe(true);
			if (foregroundWindow() !== ourWindowId) return;
			const w2 = await controller.cycleTab(-2);
			expect(w2?.tabs[4]?.isSelected).toBe(true);
		} finally {
			restoreForeground(userForeground);
		}
	});

	it('scrolls the viewport through the pane scroll bar', async () => {
		try {
		const count = keyDowns(classic.file).length;
		await controller.sendInput({ pid: classic.pid }, [{ kind: 'text', text: 'x'.repeat(120) }]);
		await waitFor(() => keyDowns(classic.file).length >= count + 120, 4000, 'scrollback lines');
		const up = (await raw.request('scroll', { pid: classic.pid, direction: 'up', amount: 'page' })) as { method: string; value: number; maximum: number };
		expect(up.method).toBe('scrollbar');
		expect(up.value).toBeLessThan(up.maximum);
		await controller.scroll({ pid: classic.pid }, 'up', 'line');
		const end = (await raw.request('scroll', { pid: classic.pid, direction: 'down', amount: 'end' })) as { value: number; maximum: number };
		expect(end.value).toBe(end.maximum);
		} finally {
			// Windows Terminal activates its window when its scroll bar is driven through UI Automation.
			restoreForeground(userForeground);
		}
	});

	it('sends global keys to the foreground window, and releases held keys when the bridge exits', async () => {
		try {
			await controller.focus({ pid: classic.pid });
			await new Promise((r) => setTimeout(r, 150));
			if (foregroundWindow() !== ourWindowId) {
				console.warn('skipping global keys: the test window is not in the foreground');
				return;
			}
			const before = keyRecords(classic.file).length;
			await controller.sendGlobalKeys(['shift+b'], 'tap');
			await waitFor(() => keyDowns(classic.file).some((r) => r.ch === 0x42), 3000, 'global B');

			// A modifier-only chord (hold-to-talk hotkeys) is held by "down" and released by "up".
			if (foregroundWindow() !== ourWindowId) return;
			const beforeHold = keyRecords(classic.file).length;
			await controller.sendGlobalKeys(['ctrl+shift'], 'down');
			await waitFor(() => {
				const r = keyRecords(classic.file).slice(beforeHold);
				return r.some((x) => x.vk === 0x11 && x.down) && r.some((x) => x.vk === 0x10 && x.down);
			}, 3000, 'modifier-only down');
			await new Promise((r) => setTimeout(r, 200));
			expect(keyRecords(classic.file).slice(beforeHold).some((x) => !x.down)).toBe(false); // still held
			await controller.sendGlobalKeys(['ctrl+shift'], 'up');
			await waitFor(() => {
				const r = keyRecords(classic.file).slice(beforeHold);
				return r.some((x) => x.vk === 0x11 && !x.down) && r.some((x) => x.vk === 0x10 && !x.down);
			}, 3000, 'modifier-only up');

			// Exit while chords are held, a modifier-only one included: the bridge must release them.
			if (foregroundWindow() !== ourWindowId) return;
			const beforeExit = keyRecords(classic.file).length;
			await controller.sendGlobalKeys(['ctrl+f13'], 'down');
			await controller.sendGlobalKeys(['shift'], 'down');
			await controller.stop();
			const recs = await waitFor(() => {
				const r = keyRecords(classic.file).slice(beforeExit);
				const f13up = r.some((x) => x.vk === 0x7c && !x.down);
				const ctrlUp = r.some((x) => x.vk === 0x11 && !x.down);
				const shiftUp = r.some((x) => x.vk === 0x10 && !x.down);
				return f13up && ctrlUp && shiftUp ? r : null;
			}, 3000, 'release on exit');
			expect(recs.some((x) => x.vk === 0x7c && x.down)).toBe(true);
			expect(keyRecords(classic.file).length).toBeGreaterThan(before);
		} finally {
			restoreForeground(userForeground);
			controller = createWindowsTerminalController({ bridgePath: distExe });
			await controller.start();
		}
	});

	it('opens a new window running a command with working directory and title', async () => {
		const file = `${scratch.dir}\\opened.jsonl`;
		const title = `hat-live-${runId}-opened`;
		try {
			await controller.open({
				command: `"${scratch.readerExe}" readkeys --out "${file}" --mode classic --seconds 120`,
				cwd: scratch.dir,
				placement: 'window',
				title,
			});
			const ready = await waitFor(() => readLog(file).find((e) => e.event === 'ready'), 10_000, 'opened reader');
			const pid = Number(ready['pid']);
			readers.push({ pid, file, title, mode: 'classic', cwd: String(ready['cwd']) });
			expect(String(ready['cwd']).toLowerCase()).toBe(scratch.dir.toLowerCase());
			const windows = await controller.listWindows();
			const opened = windows.find((w) => w.tabs.some((t) => t.title === title));
			expect(opened).toBeDefined();
			expect(opened!.id).not.toBe(ourWindowId);

			// cycleWindow, only when the step lands on one of our own windows.
			const order = windows.map((w) => w.id);
			const fg = foregroundWindow();
			const current = order.indexOf(fg ?? '');
			if (current >= 0 && (fg === ourWindowId || fg === opened!.id)) {
				const target = fg === ourWindowId ? opened!.id : ourWindowId;
				const delta = order.indexOf(target) - current;
				const w = await controller.cycleWindow(delta);
				expect(w?.id).toBe(target);
			}
		} finally {
			restoreForeground(userForeground);
		}
	}, 30_000);

	it('opens sessions without the Claude Code session markers of the caller', async () => {
		const file = `${scratch.dir}\\env.txt`;
		const fake: Record<string, string> = {
			// Session markers, set explicitly so the test does not depend on running inside Claude Code.
			CLAUDECODE: '1',
			AI_AGENT: 'claude-code',
			CLAUDE_PID: '1',
			CLAUDE_CODE_ENTRYPOINT: 'cli',
			CLAUDE_CODE_CHILD_SESSION: 'x',
			CLAUDE_CODE_SESSION_ID: 'x',
			CLAUDE_CODE_MESSAGING_TOKEN: 'secret',
			CLAUDE_PROJECT_DIR: 'C:\\x',
			CLAUDE_PLUGIN_ROOT: 'C:\\x',
			CLAUDE_PLUGIN_DATA: 'C:\\x',
			CLAUDE_EFFORT: 'high',
			// Tool-shell variables of Claude Code (not in the persistent environment on this machine).
			GIT_EDITOR: 'true',
			GIT_TERMINAL_PROMPT: '0',
			NO_COLOR: '1',
			// The caller's pane identity.
			WT_SESSION: 'caller-pane',
			// Deliberate configuration: kept.
			HAT_PIPE: `hat-live-${runId}-pipe`,
			CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
			CLAUDE_CODE_USE_BEDROCK: '0',
			ANTHROPIC_HAT_LIVE_TEST: 'keep',
		};
		const saved: Record<string, string | undefined> = {};
		for (const [k, v] of Object.entries(fake)) {
			saved[k] = process.env[k];
			process.env[k] = v;
		}
		let opener: TerminalController | null = null;
		try {
			// The bridge inherits the environment when it starts.
			opener = createWindowsTerminalController({ bridgePath: distExe });
			await opener.start();
			await opener.open({ command: `cmd.exe /d /c set > "${file}"`, cwd: scratch.dir, placement: 'window', title: `hat-live-${runId}-env` });
			const text = await waitFor(() => {
				try {
					const t = readFileSync(file, 'utf8');
					return t.includes('PATH') ? t : null;
				} catch {
					return null;
				}
			}, 10_000, 'environment dump');
			const env = new Map(
				text
					.split(/\r?\n/)
					.filter((l) => l.includes('='))
					.map((l) => [l.slice(0, l.indexOf('=')).toUpperCase(), l.slice(l.indexOf('=') + 1)] as const),
			);
			for (const name of ['CLAUDECODE', 'AI_AGENT', 'CLAUDE_PID', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID',
				'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_PROJECT_DIR', 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_EFFORT',
				'GIT_EDITOR', 'GIT_TERMINAL_PROMPT', 'NO_COLOR']) {
				expect(env.has(name), name).toBe(false);
			}
			expect(env.get('HAT_PIPE')).toBe(fake['HAT_PIPE']);
			expect(env.get('CLAUDE_CODE_DISABLE_TERMINAL_TITLE')).toBe('1');
			expect(env.get('CLAUDE_CODE_USE_BEDROCK')).toBe('0');
			expect(env.get('ANTHROPIC_HAT_LIVE_TEST')).toBe('keep');
			// Windows Terminal gives the new pane its own identity.
			expect(env.get('WT_SESSION')).toBeTruthy();
			expect(env.get('WT_SESSION')).not.toBe('caller-pane');
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			await opener?.stop();
			restoreForeground(userForeground);
		}
	}, 30_000);
});
