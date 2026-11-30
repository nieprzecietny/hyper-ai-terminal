import { currentFollowUp, TerminalError, type FollowUpQuestion, type Session, type SessionCommand, type TerminalController } from '@hat/protocol';
import { isRecord, LIMITS, short, str } from '../../text';

export const ASYNC_QUESTION = 'request_user_input_async';

export function offeredQuestions(input: unknown, call: string | undefined, at: number): FollowUpQuestion[] {
	if (!call || !isRecord(input) || !Array.isArray(input.questions)) return [];
	return input.questions.slice(0, 64).flatMap((q: unknown, i: number) => {
		if (!isRecord(q)) return [];
		const summary = short(str(q.title), LIMITS.summary);
		if (!summary) return [];
		const options = Array.isArray(q.options) ? q.options.map((o) => short(str(o), 80)).filter((o): o is string => !!o).slice(0, 16) : [];
		return [{ kind: 'question', id: JSON.stringify([ASYNC_QUESTION, call, i]), summary, options, since: at }];
	});
}

export function answeredQuestions(prompt: unknown): string[] {
	if (typeof prompt !== 'string') return [];
	const match = /^<send_user_message_question_reply>\s*([\s\S]+?)\s*<\/send_user_message_question_reply>$/.exec(prompt.trim());
	if (!match) return [];
	try {
		const replies: unknown = JSON.parse(match[1]!);
		return Array.isArray(replies) ? replies.flatMap((r: unknown) => isRecord(r) && typeof r.questionItemId === 'string' ? [r.questionItemId] : []) : [];
	} catch {
		return [];
	}
}

/** Only the currently displayed input panel matters. A question in the transcript can outlive its picker. */
function panel(rows: string[]) {
	const heading = rows.findLastIndex((row) => row.trim() === '• Queued follow-up inputs');
	const body = heading < 0 ? [] : rows.slice(heading + 1).map((row) => row.trim()).filter(Boolean);
	const footer = body.at(-1) ?? '';
	const focused = /\benter submit\b/i.test(footer) && /shift\+[←→] (?:main prompt|prev question|next question|queued messages)/i.test(footer);
	const firstOption = body.findIndex((line) => /^(?:›\s+)?\d+\.\s/.test(line));
	const position = /^(\d+) of (\d+)$/.exec(body[0] ?? '');
	const option = /^›\s+(\d+)\.\s+(.+)$/.exec(body.find((line) => /^›\s+\d+\.\s/.test(line)) ?? '');
	const titleLines = body.slice(0, firstOption < 0 ? -1 : firstOption).filter((line) => !/^\d+ of \d+$/.test(line));
	return {
		collapsed: !focused && body.some((line) => /shift\+← to answer/i.test(line)),
		focused,
		position: position ? { index: Number(position[1]) - 1, total: Number(position[2]) } : undefined,
		footer,
		title: titleLines.join(' ').replace(/\s+/g, ' '),
		option: option ? { index: Number(option[1]) - 1, label: option[2]! } : undefined,
	};
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 40));

/** Shift+Left opens this picker. Enter in the composer would submit the user's draft. */
export async function answerFollowUp(command: SessionCommand, session: Session, terminal: TerminalController, isCurrent: () => boolean) {
	const pid = session.terminal?.pid;
	const question = currentFollowUp(session);
	if (!pid || !terminal.readScreen || !question?.summary) throw new TerminalError('not-supported', 'cannot inspect the follow-up question');
	if (!['navigate', 'openFollowUp', 'confirm', 'approve'].includes(command.type) || (command.type === 'approve' && command.scope === 'session')) {
		throw new TerminalError('not-supported', 'turn the Answer dial to choose an option and press to submit');
	}
	const target = { pid };
	const read = async () => panel(await terminal.readScreen!(target));
	const match = (view: ReturnType<typeof panel>) => {
		if (!view.focused) return undefined;
		const questions = session.followUpQuestions ?? [];
		const matches = questions.filter((q) => q.summary &&
			(q.summary.endsWith('…') ? view.title.startsWith(q.summary.slice(0, -1)) : view.title === q.summary));
		if (matches.length === 1) return matches[0];
		const positioned = view.position?.total === questions.length ? questions[view.position.index] : undefined;
		return positioned && matches.includes(positioned) ? positioned : undefined;
	};
	const send = async (keys: string[]) => {
		if (!isCurrent()) throw new TerminalError('failed', 'the pending question changed');
		await terminal.sendInput(target, [{ kind: 'keys', keys }]);
	};
	let opened = false;
	let view = await read();
	// The reply hook can precede the repaint that brings the next question forward.
	for (let i = 0; i < 12; i++) {
		const active = match(view);
		if (active?.id === question.id || (command.type === 'openFollowUp' && active)) break;
		if (!isCurrent()) throw new TerminalError('failed', 'the pending question changed');
		if (!opened && view.collapsed) {
			await send(['shift+left']);
			opened = true;
		}
		await settle();
		view = await read();
	}
	let active = match(view);
	if (!active || (active.id !== question.id && command.type !== 'openFollowUp')) throw new TerminalError('failed', 'tap Answer to focus the queued question');
	const selection = (q: FollowUpQuestion) => {
		if (!view.option) return undefined;
		const label = short(view.option.label, 80);
		const offered = q.options?.[view.option.index];
		return label && offered?.startsWith(label) ? offered : label;
	};
	if (command.type === 'approve' || command.type === 'confirm') {
		const expected = active.selectedOption ?? active.options?.[0];
		if (!expected) throw new TerminalError('not-supported', 'enter a free-text answer in the terminal');
		if (selection(active) !== expected) throw new TerminalError('failed', 'the highlighted answer changed; tap Answer to refresh');
		await send(['enter']);
		return;
	}
	if (command.type === 'navigate') {
		const n = Math.min(20, Math.max(1, Math.trunc(command.count ?? 1) || 1));
		if (command.direction === 'left' || command.direction === 'right') {
			// In the native picker Shift+Left advances and Shift+Right goes back.
			const forward = command.direction === 'right';
			for (let i = 0; i < n && view.footer.includes(forward ? 'next question' : 'prev question'); i++) {
				await send([forward ? 'shift+left' : 'shift+right']);
				await settle();
				view = await read();
			}
		} else {
			await send(Array<string>(n).fill(command.direction));
			await settle();
			view = await read();
		}
		active = match(view);
	}
	if (!active) throw new TerminalError('failed', 'the question picker changed');
	const selected = selection(active);
	return { id: active.id, ...(selected ? { selected } : {}) };
}
