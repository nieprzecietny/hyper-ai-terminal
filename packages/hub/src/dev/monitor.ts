/**
 * Monitor: runs a hub with a do-nothing terminal controller and prints a live table of sessions.
 * Proof that the hub works without Stream Deck. It never sends input anywhere.
 */
import type { ActivityEntry, AgentAdapter, HubSnapshot, Logger, Session } from '@hat/protocol';
import { createClaudeCodeAdapter } from '../adapters/claude-code';
import { createCodexAdapter } from '../adapters/codex';
import { createHubInternal, type HubInternal } from '../hub';
import { createNullTerminalController } from './null-terminal';

export interface MonitorOptions {
	pipePath: string;
	discover: boolean;
	/** Print every change as plain lines instead of redrawing a table. */
	plain: boolean;
	durationMs: number;
	/** Print one metadata line per envelope (kind, event, process chain, WT_SESSION presence). */
	trace?: boolean;
	write?: (text: string) => void;
	logger?: Logger;
}

function pad(text: string, width: number): string {
	const chars = [...text];
	if (chars.length > width) return chars.slice(0, width - 1).join('') + '…';
	return text + ' '.repeat(width - chars.length);
}

function ago(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	return m < 60 ? `${m}m${String(s % 60).padStart(2, '0')}` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
}

function attentionText(s: Session): string {
	const a = s.attention;
	if (!a) return '';
	return `${a.reason}${a.blocking ? '!' : a.acknowledged ? '' : '*'}`;
}

function doing(s: Session): string {
	if (s.pending) return `${s.pending.kind}: ${[s.pending.tool, s.pending.summary].filter(Boolean).join(' ')}`;
	if (s.activity) return `${s.activity.kind}${s.activity.tool ? ' ' + s.activity.tool : ''}${s.activity.summary ? ': ' + s.activity.summary : ''}`;
	if (s.phase === 'error' && s.lastError) return s.lastError;
	if (s.lastMessage && s.phase === 'idle') return `“${s.lastMessage}”`;
	return '';
}

export function renderTable(snap: HubSnapshot, now: number, recent: ActivityEntry[]): string {
	const lines: string[] = [];
	const h = snap.health;
	lines.push(
		`Hyper AI Terminal hub monitor  rev ${snap.revision}  ingest:${h.ingest}  terminal:${h.terminal}  integrations:${Object.entries(h.integrations).map(([k, v]) => `${k}=${v}`).join(',') || '-'}  voice:${snap.voice.active ? 'on' : 'off'}`,
	);
	lines.push(`attention queue: ${snap.attentionQueue.length ? snap.attentionQueue.map((id) => snap.sessions.find((s) => s.id === id)?.title ?? id).join(' > ') : '(empty)'}`);
	lines.push('');
	lines.push(`  #  ${pad('session', 22)} ${pad('phase', 20)} ${pad('attn', 15)} ${pad('tools', 5)} ${pad('sub', 3)} ${pad('mode', 11)} ${pad('ctx', 4)} ${pad('src', 5)} ${pad('pid', 6)} doing`);
	snap.sessions.forEach((s, i) => {
		const sel = s.id === snap.selectedSessionId ? '>' : ' ';
		const phase = `${s.phase} ${ago(now - s.phaseSince)}`;
		const ctx = s.usage?.contextUsedPct !== undefined ? `${Math.round(s.usage.contextUsedPct)}%` : '';
		lines.push(
			`${sel} ${String(i + 1).padStart(2)} ${pad(s.title, 22)} ${pad(phase, 20)} ${pad(attentionText(s), 15)} ${pad(String(s.turnToolCalls), 5)} ${pad(String(s.subagents), 3)} ${pad(s.permissionMode ?? '', 11)} ${pad(ctx, 4)} ${pad(s.discoveredOnly ? 'poll' : 'hooks', 5)} ${pad(String(s.terminal?.pid ?? ''), 6)} ${pad(doing(s), 60)}`,
		);
	});
	if (snap.sessions.length === 0) lines.push('  (no sessions)');
	lines.push('');
	lines.push('recent activity:');
	for (const e of recent.slice(-8)) {
		const title = snap.sessions.find((s) => s.id === e.sessionId)?.title ?? e.sessionId.slice(0, 20);
		lines.push(`  ${new Date(e.at).toLocaleTimeString()}  ${pad(title, 18)} ${pad(e.tone, 9)} ${e.text}`);
	}
	return lines.join('\n');
}

export async function runMonitor(options: MonitorOptions): Promise<HubInternal> {
	const write = options.write ?? ((t: string) => process.stdout.write(t));
	const traceLogger: Logger | undefined = options.trace
		? { debug() {}, info: (m: string) => write(`info  ${m}\n`), warn: (m: string) => write(`warn  ${m}\n`), error: (m: string) => write(`error ${m}\n`) }
		: options.logger;
	const adapters: AgentAdapter[] = [
		createClaudeCodeAdapter({ ...(options.discover ? {} : { discover: false }), ...(traceLogger ? { logger: traceLogger } : {}) }),
		createCodexAdapter(),
	];
	if (options.trace) {
		// Envelope metadata only (never payload contents): source, process chain, terminal.
		for (const adapter of adapters) {
			const normalize = adapter.normalize.bind(adapter);
			adapter.normalize = (envelope) => {
				const events = normalize(envelope);
				const p = (envelope.payload ?? {}) as Record<string, unknown>;
				const chain = envelope.process.ancestors.map((a) => `${a.name}:${a.pid}`).join(' > ');
				write(
					`trace ${envelope.agent} ${envelope.kind}${typeof p['hook_event_name'] === 'string' ? ':' + p['hook_event_name'] : ''}${typeof p['tool_name'] === 'string' ? ':' + p['tool_name'] : ''}` +
						`  emitter=${envelope.process.emitterPid}  ancestors=[${chain}]  WT_SESSION=${envelope.env.wtSession ? 'set' : 'missing'}  -> ${events.map((e) => e.type).join(', ') || '(none)'}\n`,
				);
				return events;
			};
		}
	}
	const hub = createHubInternal({
		terminal: createNullTerminalController(options.logger ? { logger: options.logger } : {}),
		adapters,
		pipePath: options.pipePath,
		settings: { discoverIntervalMs: options.discover ? 5_000 : 0 },
		...(traceLogger ? { logger: traceLogger } : {}),
	});
	const recent: ActivityEntry[] = [];
	hub.onActivity((e) => {
		recent.push(e);
		if (recent.length > 50) recent.shift();
		if (options.plain) {
			const title = hub.getSnapshot().sessions.find((s) => s.id === e.sessionId)?.title ?? e.sessionId.slice(0, 20);
			write(`${new Date(e.at).toLocaleTimeString()}  ${pad(title, 18)} ${pad(e.tone, 9)} ${e.text}\n`);
		}
	});
	let last = 0;
	let pending: NodeJS.Timeout | null = null;
	const draw = (): void => {
		pending = null;
		last = Date.now();
		if (!options.plain) write('\x1b[H\x1b[2J' + renderTable(hub.getSnapshot(), Date.now(), recent) + '\n');
	};
	hub.subscribe(() => {
		if (pending) return;
		pending = setTimeout(draw, Math.max(0, 250 - (Date.now() - last)));
	});
	const ticker = options.plain ? null : setInterval(draw, 1_000);
	await hub.start();
	draw();
	const finish = async (): Promise<void> => {
		if (ticker) clearInterval(ticker);
		if (pending) clearTimeout(pending);
		await hub.stop();
		write('\n' + renderTable(hub.getSnapshot(), Date.now(), recent) + '\n');
	};
	if (options.durationMs > 0) {
		await new Promise((r) => setTimeout(r, options.durationMs));
		await finish();
	} else {
		await new Promise<void>((resolve) => {
			const onSig = (): void => {
				void finish().then(resolve);
			};
			process.once('SIGINT', onSig);
			process.once('SIGTERM', onSig);
		});
	}
	return hub;
}
