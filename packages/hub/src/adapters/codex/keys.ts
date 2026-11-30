/**
 * Codex CLI key map (v0.172.0, Windows terminal UI). Verified by injecting console input into
 * sessions started for the purpose and reading their screens (docs/research/codex.md):
 *   - approval dialog ("Would you like to run the following command?"): "y" is "Yes, proceed";
 *     Enter confirms the highlighted option (Yes by default); "p" is "Yes, and don't ask again
 *     for commands that start with ...", which Codex offers only for some commands and ignores
 *     otherwise; Esc is "No, and tell Codex what to do differently" and interrupts the turn
 *     (Codex then fires its Interrupt hook).
 *   - question dialog (request_user_input, seen in Plan mode): Up/Down move, Enter submits the
 *     highlighted answer, Esc interrupts the turn.
 *   - Esc while a turn runs interrupts it (Interrupt hook).
 *   - Shift+Tab at the prompt switches between Default and Plan mode.
 *   - typed text followed by Enter: see SUBMIT_DELAY_MS; bracketed paste is not understood.
 *   - Ctrl+T opens the transcript and a second press closes it.
 * Not covered: the "Implement this plan?" menu that follows a proposed plan. No hook reports it
 * (the turn has already stopped), so the session shows as finished.
 */
import type { AgentEvent, KeyChord, Session, SessionCommand, TerminalInput } from '@hat/protocol';
import { isConsoleChord } from '../../chords';

const MAX_REPEAT = 20;
/** "New line" in Codex's composer. */
const NEW_LINE_KEY: KeyChord = 'ctrl+j';
/**
 * Codex takes characters that arrive in a rapid burst for a paste, and an Enter that follows
 * closely for a line break of that paste. Measured: Enter 60 ms after typed text is swallowed,
 * 120 ms and more submits. 300 ms leaves room for a busy machine.
 */
const SUBMIT_DELAY_MS = 300;

function keys(...k: KeyChord[]): TerminalInput[] {
	return [{ kind: 'keys', keys: k }];
}

function permissionOpen(session: Session): boolean {
	const kind = session.pending?.kind;
	return kind === 'permission' || (kind === undefined && session.phase === 'awaiting_permission');
}

export function encodeCodexCommand(command: SessionCommand, session: Session): TerminalInput[] | null {
	switch (command.type) {
		case 'approve': {
			if (permissionOpen(session)) return keys(command.scope === 'session' ? 'p' : 'y');
			// Questions: submit the highlighted (first, recommended) answer.
			if (command.scope === 'session') return null;
			return keys('enter');
		}
		case 'deny':
			return keys('esc');
		case 'interrupt':
			return keys('esc');
		case 'confirm':
			return keys('enter');
		case 'cancel':
			return keys('esc');
		case 'navigate': {
			const n = Math.min(MAX_REPEAT, Math.max(1, Math.trunc(command.count ?? 1) || 1));
			const dir = command.direction;
			if (dir !== 'up' && dir !== 'down' && dir !== 'left' && dir !== 'right') return null;
			return keys(...Array.from({ length: n }, () => dir));
		}
		case 'cycleMode':
			return keys('shift+tab');
		case 'scroll':
			// Left to the hub, which scrolls the terminal itself.
			return null;
		case 'toggleTranscript':
			return keys('ctrl+t');
		case 'sendText': {
			const text = typeof command.text === 'string' ? command.text : '';
			const out: TerminalInput[] = [];
			// No bracketed paste: Codex on Windows reads key events, so the paste markers would arrive
			// as literal "[200~" text. Line breaks are typed with Codex's own new-line key instead.
			text.replace(/\r\n?/g, '\n')
				.split('\n')
				.forEach((line, i) => {
					if (i > 0) out.push({ kind: 'keys', keys: [NEW_LINE_KEY] });
					if (line !== '') out.push({ kind: 'text', text: line });
				});
			if (command.submit) {
				if (out.length > 0) out.push({ kind: 'delay', ms: SUBMIT_DELAY_MS });
				out.push({ kind: 'keys', keys: ['enter'] });
			}
			return out.length > 0 ? out : null;
		}
		case 'sendKeys': {
			const list = Array.isArray(command.keys) ? command.keys.filter((k) => typeof k === 'string') : [];
			// Modifier-only chords ("ctrl+win") are for global hotkeys; they cannot be typed into a console.
			if (list.length === 0 || !list.every((k) => isConsoleChord(k))) return null;
			return keys(...list);
		}
		case 'focus':
		case 'voice':
		default:
			return null;
	}
}

/**
 * Optimistic state changes after a command was delivered, so the deck reacts at once. Codex
 * confirms most of them itself a moment later (PostToolUse after an approval, Interrupt after Esc).
 */
export function codexCommandEffects(command: SessionCommand, session: Session, at: number): AgentEvent[] {
	const base = { agent: session.agent, agentSessionId: session.agentSessionId, at };
	switch (command.type) {
		case 'approve':
			if (session.phase === 'awaiting_permission') {
				// "p" does nothing when the dialog does not offer it: wait for Codex to report.
				if (command.scope === 'session') return [];
				return [{ ...base, type: 'permission.resolved', outcome: 'allowed' }];
			}
			// Enter may advance to another field. The PostToolUse hook confirms final submission.
			return [];
		case 'deny':
			if (session.phase === 'awaiting_permission') {
				return [
					{ ...base, type: 'permission.resolved', outcome: 'denied' },
					{ ...base, type: 'turn.interrupted' },
				];
			}
			if (session.phase === 'awaiting_answer') return [{ ...base, type: 'question.answered' }, { ...base, type: 'turn.interrupted' }];
			return [];
		case 'interrupt':
			return session.phase === 'working' ? [{ ...base, type: 'turn.interrupted' }] : [];
		default:
			return [];
	}
}
