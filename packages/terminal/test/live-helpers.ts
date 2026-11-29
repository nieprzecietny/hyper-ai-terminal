/**
 * Helpers for the live tests: they spawn their own Windows Terminal windows running
 * `hat-bridge readkeys` (a test reader that logs every console input record to a file) and only
 * ever act on those processes.
 */
import { execFile, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const repoRoot = resolve(import.meta.dirname, '../../..');
export const distExe = join(repoRoot, 'native/bridge/dist/hat-bridge.exe');
export const scratchRoot = join(repoRoot, '.tmp/bridge/live');

export interface LogEntry {
	event: string;
	[key: string]: unknown;
}

export interface KeyRecord {
	event: 'key';
	down: boolean;
	vk: number;
	scan: number;
	ch: number;
	state: number;
}

/** A private copy of the exe for readers, so dist/ stays rebuildable while tests run. */
export function prepareScratch(): { dir: string; readerExe: string } {
	const dir = join(scratchRoot, `${process.pid}-${Date.now()}`);
	mkdirSync(dir, { recursive: true });
	const readerExe = join(dir, 'hat-bridge.exe');
	copyFileSync(distExe, readerExe);
	return { dir, readerExe };
}

export function readLog(file: string): LogEntry[] {
	if (!existsSync(file)) return [];
	return readFileSync(file, 'utf8')
		.split('\n')
		.filter((l) => l.trim() !== '')
		.flatMap((l) => {
			try {
				return [JSON.parse(l) as LogEntry];
			} catch {
				return [];
			}
		});
}

export async function waitFor<T>(fn: () => T | undefined | null | false, ms = 4000, what = 'condition'): Promise<T> {
	const start = Date.now();
	for (;;) {
		const v = fn();
		if (v) return v;
		if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 25));
	}
}

/** Runs a one-shot debug command of the bridge and returns its JSON result. */
export function debugCommand(args: string[]): unknown {
	const out = execFileSync(distExe, args, { encoding: 'utf8', windowsHide: true });
	const parsed = JSON.parse(out.trim().split('\n').at(-1) ?? '{}') as { ok: boolean; result?: unknown; error?: unknown };
	if (!parsed.ok) throw new Error(`hat-bridge ${args[0]} failed: ${JSON.stringify(parsed.error)}`);
	return parsed.result;
}

export function foregroundWindow(): string | null {
	const r = debugCommand(['foreground']) as { id: string | null };
	return r.id;
}

export function restoreForeground(id: string | null): void {
	if (!id) return;
	try {
		debugCommand(['activate', '--window', id]);
	} catch {
		// the window may be gone
	}
}

export interface Reader {
	pid: number;
	file: string;
	title: string;
	mode: string;
	cwd: string;
}

function wt(args: string[]): Promise<void> {
	return new Promise((resolvePromise, reject) => {
		execFile('wt.exe', args, { windowsHide: true }, (err) => (err ? reject(err) : resolvePromise()));
	});
}

/** Opens a reader in a new tab (or split pane) of the named test window and waits until it is ready. */
export async function spawnReader(
	scratch: { dir: string; readerExe: string },
	windowName: string,
	opts: { mode: string; title: string; split?: boolean; seconds?: number },
): Promise<Reader> {
	const file = join(scratch.dir, `reader-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jsonl`);
	const readerArgs = [scratch.readerExe, 'readkeys', '--out', file, '--mode', opts.mode, '--title', opts.title, '--seconds', String(opts.seconds ?? 300)];
	const verb = opts.split ? ['sp', '-V'] : ['nt'];
	await wt(['-w', windowName, ...verb, '--title', opts.title, '--', ...readerArgs]);
	const ready = await waitFor(() => readLog(file).find((e) => e.event === 'ready'), 10_000, `reader ${opts.title}`);
	return { pid: Number(ready['pid']), file, title: opts.title, mode: opts.mode, cwd: String(ready['cwd']) };
}

export function keyDowns(file: string): KeyRecord[] {
	return readLog(file).filter((e): e is LogEntry & KeyRecord => e.event === 'key' && e['down'] === true) as unknown as KeyRecord[];
}

export function keyRecords(file: string): KeyRecord[] {
	return readLog(file).filter((e) => e.event === 'key') as unknown as KeyRecord[];
}

export function charsText(file: string): string {
	return readLog(file)
		.filter((e) => e.event === 'chars')
		.map((e) => String(e['text']))
		.join('');
}
