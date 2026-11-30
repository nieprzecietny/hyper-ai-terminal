import {
	NULL_LOGGER,
	TerminalError,
	formatKeyChord,
	isModifierOnlyChord,
	parseKeyChord,
	type FocusResult,
	type KeyChord,
	type Logger,
	type OpenTerminalRequest,
	type TerminalController,
	type TerminalInput,
	type TerminalTab,
	type TerminalTarget,
	type TerminalWindow,
	type WindowsTerminalControllerOptions,
} from '@hat/protocol';
import { BridgeProcess, type BridgeProcessOptions } from './bridge-process';

/** Tuning knobs beyond the protocol's options; used by tests. */
export interface WindowsTerminalControllerTuning {
	/** Executable and arguments to start instead of `<bridgePath> serve` (tests use a fake bridge). */
	command?: string;
	args?: string[];
	startupTimeoutMs?: number;
	initialBackoffMs?: number;
	maxBackoffMs?: number;
	stableAfterMs?: number;
	timeoutGraceMs?: number;
	stopTimeoutMs?: number;
}

/** Facts about a process, for detecting a reused pid (not part of the protocol). */
export interface ProcessFacts {
	alive: boolean;
	/** Lower-cased image file name, e.g. "claude.exe"; null when unknown or not alive. */
	name: string | null;
	/** Creation time as a Windows FILETIME (100 ns since 1601-01-01 UTC), decimal string; null when unknown or not alive. */
	startedAtFileTime: string | null;
}

/** One running process with a given image name (not part of the protocol). */
export interface FoundProcess {
	pid: number;
	parentPid: number;
	/** Creation time as a Windows FILETIME, decimal string; null when unknown. */
	startedAtFileTime: string | null;
	/** Current directory; null when the process cannot be read (it runs elevated, or just ended). */
	cwd: string | null;
	/** Full command line; null when the process cannot be read. */
	commandLine: string | null;
	/**
	 * Whether the process is attached to a console. False for a windowed program with the same
	 * image name and for a detached background process; null when the process cannot be read.
	 */
	hasConsole: boolean | null;
}

/** TerminalController plus bridge-specific extras. */
export interface WindowsTerminalController extends TerminalController {
	/** Liveness, image name and creation time of a pid; works from medium integrity against elevated processes. */
	processInfo(pid: number): Promise<ProcessFacts>;
	/**
	 * Every process with this image file name, e.g. "codex.exe", with its current directory,
	 * command line and whether it has a console. An agent adapter uses it to find the terminal
	 * process of a session whose events come from another process, and the agent's windows that
	 * have reported nothing yet. Rejects when the bridge is not running.
	 */
	findProcesses(name: string): Promise<FoundProcess[]>;
}

/** Longest single delay accepted in sendInput (the bridge clamps to the same value). */
export const MAX_DELAY_MS = 10_000;

/** Wire form of TerminalInput: chords in canonical text form. */
type WireInput =
	| { kind: 'keys'; keys: string[] }
	| { kind: 'text'; text: string }
	| { kind: 'paste'; text: string }
	| { kind: 'delay'; ms: number };

function invalid(message: string): TerminalError {
	return new TerminalError('failed', message);
}

function checkPid(pid: unknown): number {
	if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) throw invalid(`Invalid pid ${String(pid)}`);
	return pid;
}

/**
 * Validates a chord list with the protocol's parser; returns canonical chords. global allows what only
 * system-wide input can press: the win modifier and modifier-only chords such as "ctrl+win".
 */
export function canonicalChords(keys: readonly KeyChord[], global: boolean): string[] {
	if (!Array.isArray(keys)) throw invalid('keys must be an array of key chords');
	return keys.map((chord) => {
		let parsed;
		try {
			parsed = parseKeyChord(chord);
		} catch (err) {
			throw invalid((err as Error).message);
		}
		if (!global && isModifierOnlyChord(parsed)) {
			throw new TerminalError('not-supported', `"${chord}": a modifier-only chord cannot be typed into a console; use sendGlobalKeys`);
		}
		if (!global && parsed.modifiers.includes('win')) {
			throw new TerminalError('not-supported', `"${chord}": the win modifier cannot be typed into a console; use sendGlobalKeys`);
		}
		return formatKeyChord(parsed);
	});
}

/** Validates and converts TerminalInput[] to the wire form. Returns the total delay. */
export function encodeInput(input: readonly TerminalInput[]): { items: WireInput[]; delayMs: number; chars: number } {
	if (!Array.isArray(input)) throw invalid('input must be an array');
	const items: WireInput[] = [];
	let delayMs = 0;
	let chars = 0;
	for (const item of input) {
		switch (item?.kind) {
			case 'keys':
				items.push({ kind: 'keys', keys: canonicalChords(item.keys, false) });
				chars += item.keys.length;
				break;
			case 'text':
				if (typeof item.text !== 'string') throw invalid('text must be a string');
				if (/[\r\n]/.test(item.text)) throw invalid('text must not contain line breaks; use keys ["enter"] or paste');
				items.push({ kind: 'text', text: item.text });
				chars += item.text.length;
				break;
			case 'paste':
				if (typeof item.text !== 'string') throw invalid('paste text must be a string');
				items.push({ kind: 'paste', text: item.text });
				chars += item.text.length;
				break;
			case 'delay': {
				const ms = item.ms;
				if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) throw invalid('delay ms must be a non-negative number');
				const clamped = Math.min(Math.round(ms), MAX_DELAY_MS);
				items.push({ kind: 'delay', ms: clamped });
				delayMs += clamped;
				break;
			}
			default:
				throw invalid(`Unknown input kind "${String((item as { kind?: unknown })?.kind)}"`);
		}
	}
	return { items, delayMs, chars };
}

interface WireWindow {
	id: string;
	title: string;
	isForeground: boolean;
	tabs: TerminalTab[];
}

function toWindow(w: WireWindow | null | undefined): TerminalWindow | null {
	if (!w || typeof w !== 'object') return null;
	return {
		id: String(w.id),
		title: String(w.title ?? ''),
		isForeground: w.isForeground === true,
		tabs: Array.isArray(w.tabs)
			? w.tabs.map((t) => ({ index: Number(t.index), title: String(t.title ?? ''), isSelected: t.isSelected === true }))
			: [],
	};
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === 'EPERM';
	}
}

class WindowsTerminalControllerImpl implements WindowsTerminalController {
	private readonly bridge: BridgeProcess;
	private readonly logger: Logger;
	/** Serializes sendInput so the segments of two calls never interleave. */
	private inputChain: Promise<unknown> = Promise.resolve();
	/** Global chords pressed with phase "down" and not yet released, to release after a bridge crash. */
	private readonly held = new Set<string>();

	constructor(options: WindowsTerminalControllerOptions & WindowsTerminalControllerTuning) {
		this.logger = options.logger ?? NULL_LOGGER;
		const bridgeOptions: BridgeProcessOptions = {
			command: options.command ?? options.bridgePath,
			args: options.args ?? ['serve'],
			logger: this.logger,
			startupTimeoutMs: options.startupTimeoutMs,
			initialBackoffMs: options.initialBackoffMs,
			maxBackoffMs: options.maxBackoffMs,
			stableAfterMs: options.stableAfterMs,
			timeoutGraceMs: options.timeoutGraceMs,
			stopTimeoutMs: options.stopTimeoutMs,
			onReady: () => this.afterRestart(),
		};
		this.bridge = new BridgeProcess(bridgeOptions);
	}

	get available(): boolean {
		return this.bridge.available;
	}

	async start(): Promise<void> {
		await this.bridge.start();
	}

	async stop(): Promise<void> {
		this.held.clear();
		await this.bridge.stop();
	}

	sendInput(target: TerminalTarget, input: TerminalInput[]): Promise<void> {
		let pid: number;
		let encoded: ReturnType<typeof encodeInput>;
		try {
			pid = checkPid(target?.pid);
			encoded = encodeInput(input);
		} catch (err) {
			return Promise.reject(err);
		}
		if (encoded.items.length === 0) return Promise.resolve();
		const timeoutMs = 4000 + encoded.delayMs + Math.ceil(encoded.chars / 50);
		const run = () => this.bridge.request('sendInput', { pid, input: encoded.items }, timeoutMs).then(() => undefined);
		const result = this.inputChain.then(run, run);
		this.inputChain = result.catch(() => undefined);
		return result;
	}

	async readScreen(target: TerminalTarget): Promise<string[]> {
		const rows = await this.bridge.request<unknown>('readScreen', { pid: checkPid(target.pid) }, 2000);
		if (!Array.isArray(rows) || !rows.every((row) => typeof row === 'string')) throw invalid('invalid screen response');
		return rows;
	}

	async focus(target: TerminalTarget): Promise<FocusResult> {
		const pid = checkPid(target?.pid);
		const r = await this.bridge.request<Record<string, unknown>>('focus', { pid }, 8000);
		const result: FocusResult = { windowFocused: r['windowFocused'] === true, tabSelected: r['tabSelected'] === true };
		if (typeof r['windowId'] === 'string') result.windowId = r['windowId'];
		if (typeof r['tabIndex'] === 'number') result.tabIndex = r['tabIndex'];
		this.logger.debug(`[terminal] focus ${pid}: ${String(r['method'])} in ${String(r['elapsedMs'])} ms`);
		return result;
	}

	async listWindows(): Promise<TerminalWindow[]> {
		const r = await this.bridge.request<WireWindow[]>('listWindows', {}, 6000);
		return (Array.isArray(r) ? r : []).map((w) => toWindow(w)).filter((w): w is TerminalWindow => w !== null);
	}

	async cycleTab(delta: number): Promise<TerminalWindow | null> {
		if (!Number.isInteger(delta)) throw invalid('delta must be an integer');
		return toWindow(await this.bridge.request<WireWindow | null>('cycleTab', { delta }, 5000));
	}

	async cycleWindow(delta: number): Promise<TerminalWindow | null> {
		if (!Number.isInteger(delta)) throw invalid('delta must be an integer');
		return toWindow(await this.bridge.request<WireWindow | null>('cycleWindow', { delta }, 4000));
	}

	async selectTab(windowId: string, tabIndex: number): Promise<void> {
		if (typeof windowId !== 'string' || windowId === '') throw invalid('windowId is required');
		if (!Number.isInteger(tabIndex) || tabIndex < 0) throw invalid('tabIndex must be a non-negative integer');
		await this.bridge.request('selectTab', { windowId, tabIndex }, 4000);
	}

	async focusWindow(windowId: string): Promise<void> {
		if (typeof windowId !== 'string' || windowId === '') throw invalid('windowId is required');
		await this.bridge.request('focusWindow', { windowId }, 3000);
	}

	async open(request: OpenTerminalRequest): Promise<void> {
		if (!request || (request.placement !== 'tab' && request.placement !== 'window')) throw invalid('placement must be "tab" or "window"');
		if (typeof request.command !== 'string') throw invalid('command must be a string');
		await this.bridge.request(
			'open',
			{ command: request.command, cwd: request.cwd, placement: request.placement, profile: request.profile, title: request.title },
			6000,
		);
	}

	async scroll(target: TerminalTarget | null, direction: 'up' | 'down', amount: 'line' | 'page' | 'end'): Promise<void> {
		if (direction !== 'up' && direction !== 'down') throw invalid('direction must be "up" or "down"');
		if (amount !== 'line' && amount !== 'page' && amount !== 'end') throw invalid('amount must be "line", "page" or "end"');
		const params: Record<string, unknown> = { direction, amount };
		if (target) params['pid'] = checkPid(target.pid);
		await this.bridge.request('scroll', params, 4000);
	}

	async sendGlobalKeys(keys: KeyChord[], phase: 'tap' | 'down' | 'up' = 'tap'): Promise<void> {
		if (phase !== 'tap' && phase !== 'down' && phase !== 'up') throw invalid('phase must be "tap", "down" or "up"');
		const chords = canonicalChords(keys, true);
		if (chords.length === 0) return;
		await this.bridge.request('globalKeys', { keys: chords, phase }, 2000);
		if (phase === 'down') for (const c of chords) this.held.add(c);
		if (phase === 'up') for (const c of chords) this.held.delete(c);
	}

	async isAlive(pid: number): Promise<boolean> {
		return (await this.processInfo(pid)).alive;
	}

	async processInfo(pid: number): Promise<ProcessFacts> {
		checkPid(pid);
		const fallback = (): ProcessFacts => ({ alive: processAlive(pid), name: null, startedAtFileTime: null });
		if (!this.bridge.available) return fallback();
		let r: unknown;
		try {
			r = await this.bridge.request<unknown>('isAlive', { pid }, 1000);
		} catch (err) {
			if (err instanceof TerminalError && (err.code === 'unavailable' || err.code === 'timeout')) return fallback();
			throw err;
		}
		// Older bridges answered with a bare boolean.
		if (typeof r === 'boolean') return { alive: r, name: null, startedAtFileTime: null };
		const o = (r ?? {}) as Record<string, unknown>;
		return {
			alive: o['alive'] === true,
			name: typeof o['name'] === 'string' ? o['name'] : null,
			startedAtFileTime: typeof o['startedAtFileTime'] === 'string' ? o['startedAtFileTime'] : null,
		};
	}

	async findProcesses(name: string): Promise<FoundProcess[]> {
		if (typeof name !== 'string' || !/^[\w.-]{1,260}$/.test(name)) throw new TerminalError('failed', `invalid image name "${String(name)}"`);
		const r = await this.bridge.request<unknown>('findProcesses', { name }, 2000);
		if (!Array.isArray(r)) return [];
		const out: FoundProcess[] = [];
		for (const item of r) {
			const o = (item ?? {}) as Record<string, unknown>;
			const pid = o['pid'];
			if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) continue;
			out.push({
				pid,
				parentPid: typeof o['parentPid'] === 'number' ? o['parentPid'] : 0,
				startedAtFileTime: typeof o['startedAtFileTime'] === 'string' ? o['startedAtFileTime'] : null,
				cwd: typeof o['cwd'] === 'string' ? o['cwd'] : null,
				commandLine: typeof o['commandLine'] === 'string' ? o['commandLine'] : null,
				hasConsole: typeof o['hasConsole'] === 'boolean' ? o['hasConsole'] : null,
			});
		}
		return out;
	}

	/** A restarted bridge does not know which keys its predecessor held down: release them. */
	private afterRestart(): void {
		if (this.held.size === 0 || this.bridge.launches <= 1) return;
		const keys = [...this.held];
		this.held.clear();
		this.logger.warn(`[terminal] releasing ${keys.length} global key(s) held when the bridge died`);
		this.bridge.request('globalKeys', { keys, phase: 'up' }, 2000).catch((err) => {
			this.logger.warn(`[terminal] could not release held keys: ${(err as Error).message}`);
		});
	}
}

export function createController(options: WindowsTerminalControllerOptions & WindowsTerminalControllerTuning): WindowsTerminalController {
	return new WindowsTerminalControllerImpl(options);
}
