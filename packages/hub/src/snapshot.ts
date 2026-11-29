import type { Session } from '@hat/protocol';
import { needsAttention } from '@hat/protocol';

/** Stable order: by startedAt, oldest first; ties by id. */
export function orderSessions(sessions: Iterable<Session>): Session[] {
	return [...sessions].sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Ids of sessions that need the user: blocking before non-blocking, then oldest attention first. */
export function attentionQueue(ordered: Session[]): string[] {
	return ordered
		.filter((s) => needsAttention(s))
		.sort((a, b) => {
			const ab = a.attention!.blocking ? 0 : 1;
			const bb = b.attention!.blocking ? 0 : 1;
			return ab - bb || a.attention!.since - b.attention!.since || a.startedAt - b.startedAt;
		})
		.map((s) => s.id);
}
