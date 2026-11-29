/**
 * The bundled Stream Deck + profiles (ARCHITECTURE.md section 8.2), as a readable description.
 * `npm run profiles -w @hat/plugin` turns this into `.streamDeckProfile` files.
 *
 *   keys:  two rows of four, left to right       dials: four, left to right (each owns its strip segment)
 */
import { PROFILE_NAMES, type ActionId } from '@hat/protocol';

export interface Placed {
	action: ActionId;
	/** Settings stored in the profile; the property inspector edits the same keys. */
	settings?: Record<string, string | number | boolean>;
}

export interface PageLayout {
	name: string;
	/** keys[row][column]; null leaves the key empty. */
	keys: [Row, Row];
	dials: [Placed | null, Placed | null, Placed | null, Placed | null];
}

type Row = [Placed | null, Placed | null, Placed | null, Placed | null];

export interface ProfileLayout {
	name: string;
	/** Path of the file relative to the .sdPlugin folder, without extension (manifest `Profiles[].Name`). */
	file: string;
	pages: PageLayout[];
}

const slot: Placed = { action: 'session-slot', settings: { slot: 'auto' } };
const approve: Placed = { action: 'approve', settings: { scope: 'once', target: 'selected' } };
const approveSession: Placed = { action: 'approve', settings: { scope: 'session', target: 'selected' } };
const deny: Placed = { action: 'deny', settings: { target: 'selected' } };
const stop: Placed = { action: 'interrupt', settings: { target: 'selected' } };
const mic: Placed = { action: 'push-to-talk', settings: { mode: 'hold', target: 'selected' } };
const nextWaiting: Placed = { action: 'next-attention' };
const newSession: Placed = { action: 'new-session', settings: { label: 'New session' } };
const mode: Placed = { action: 'cycle-mode', settings: { target: 'selected' } };
const overview: Placed = { action: 'overview' };
const prompt = (label: string, text: string, icon: string): Placed => ({
	action: 'send-prompt',
	settings: { label, text, submit: true, icon, target: 'selected' },
});
const keys = (label: string, chords: string, icon: string): Placed => ({
	action: 'send-keys',
	settings: { label, keys: chords, icon, target: 'selected' },
});

const dials: PageLayout['dials'] = [
	{ action: 'session-dial' },
	{ action: 'terminal-dial' },
	{ action: 'answer-dial', settings: { target: 'selected' } },
	{ action: 'activity-dial', settings: { target: 'selected' } },
];

export const PROFILES: ProfileLayout[] = [
	{
		name: PROFILE_NAMES.deck,
		file: `profiles/${PROFILE_NAMES.deck}`,
		pages: [
			{
				// [ Slot 1 ] [ Slot 2 ] [ Slot 3 ] [ Slot 4 ]
				// [ Approve] [  Deny  ] [  Stop  ] [  Mic   ]
				name: 'Monitor',
				keys: [
					[slot, slot, slot, slot],
					[approve, deny, stop, mic],
				],
				dials,
			},
			{
				// [ Next waiting ] [ New session ] [ Mode ] [ Overview ]
				// [ "continue"   ] [ /compact    ] [ /clear ] [ Transcript (ctrl+o) ]
				name: 'Commands',
				keys: [
					[nextWaiting, newSession, mode, overview],
					[
						prompt('continue', 'continue', 'play'),
						prompt('/compact', '/compact', 'compress'),
						prompt('/clear', '/clear', 'broom'),
						keys('Transcript', 'ctrl+o', 'list'),
					],
				],
				dials,
			},
		],
	},
	{
		name: PROFILE_NAMES.focus,
		file: `profiles/${PROFILE_NAMES.focus}`,
		pages: [
			{
				// [ Approve ] [ Approve for session ] [ Deny ] [ Stop ]
				// [ Mic     ] [ Mode ] [ "continue" ] [ Next waiting ]
				name: 'Focus',
				keys: [
					[approve, approveSession, deny, stop],
					[mic, mode, prompt('continue', 'continue', 'play'), nextWaiting],
				],
				dials,
			},
		],
	},
];
