/**
 * Claude Code key map (v2.1.332, Windows). Verified empirically by injecting console input into a
 * session started for the test (see the HUB report):
 *   - permission dialog: "1" picks "Yes" directly; Down/Up move; Enter confirms the highlighted
 *     option; Esc rejects AND interrupts the turn (no hook fires); option 2 is "Yes, and don't ask
 *     again ..." whenever Claude offers a rule (the PermissionRequest has permission_suggestions).
 *   - Shift+Tab inside a permission dialog toggles the "amend" field; it is NOT "allow for session".
 *   - Shift+Tab at the prompt cycles the permission mode (manual -> accept edits -> plan -> ...).
 *   - Esc while a turn or a tool runs interrupts it (no hook fires).
 *   - AskUserQuestion: Down + Enter picks the second option.
 * Not verified here: Ctrl+O (transcript), PageUp/PageDown (fullscreen rendering only).
 */
import type { AgentEvent, KeyChord, Session, SessionCommand, TerminalInput } from '@hat/protocol';
import { isConsoleChord } from '../../chords';

const MAX_REPEAT = 20;

function keys(...k: KeyChord[]): TerminalInput[] {
	return [{ kind: 'keys', keys: k }];
}

/** True when the pending permission dialog offers "Yes, and don't ask again" as option 2. */
export function offersSessionApproval(session: Session): boolean {
	const p = session.pending;
	if (!p || p.kind !== 'permission' || !p.options || p.options.length < 3) return false;
	return /^yes,? and/i.test(p.options[1] ?? '');
}

export function encodeClaudeCommand(command: SessionCommand, session: Session): TerminalInput[] | null {
	switch (command.type) {
		case 'approve': {
			const kind = session.pending?.kind;
			if (kind === 'permission' || (kind === undefined && session.phase === 'awaiting_permission')) {
				if (command.scope === 'session') return offersSessionApproval(session) ? keys('2') : null;
				return keys('1');
			}
			// Questions, plans, elicitations: accept the highlighted (first by default) option.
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
			// Classic rendering uses the terminal's own scrollback: let the hub scroll the terminal.
			return null;
		case 'toggleTranscript':
			return keys('ctrl+o');
		case 'sendText': {
			const text = typeof command.text === 'string' ? command.text : '';
			const out: TerminalInput[] = [];
			if (text !== '') {
				out.push(/[\r\n]/.test(text) ? { kind: 'paste', text } : { kind: 'text', text });
			}
			if (command.submit) {
				if (out.length > 0) out.push({ kind: 'delay', ms: 60 });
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

/** Optimistic state changes after a command was delivered; discovery confirms them later. */
export function claudeCommandEffects(command: SessionCommand, session: Session, at: number): AgentEvent[] {
	const base = { agent: session.agent, agentSessionId: session.agentSessionId, at };
	const kind = session.pending?.kind;
	switch (command.type) {
		case 'approve':
			if (session.phase === 'awaiting_permission') return [{ ...base, type: 'permission.resolved', outcome: 'allowed' }];
			if (session.phase === 'awaiting_answer') return [{ ...base, type: 'question.answered' }];
			return [];
		case 'deny':
			// Esc on a Claude Code permission dialog rejects the tool and ends the turn; no hook fires.
			if (session.phase === 'awaiting_permission') {
				return [
					{ ...base, type: 'permission.resolved', outcome: 'denied' },
					{ ...base, type: 'turn.interrupted' },
				];
			}
			if (session.phase === 'awaiting_answer' && kind !== 'elicitation') {
				return [{ ...base, type: 'question.answered' }, { ...base, type: 'turn.interrupted' }];
			}
			return [];
		case 'interrupt':
			return session.phase === 'working' ? [{ ...base, type: 'turn.interrupted' }] : [];
		default:
			return [];
	}
}
