/**
 * Writer for `.streamDeckProfile` archives (the undocumented format; see plugin/docs/profile-format.md).
 * Output is deterministic: identifiers are derived from the layout, timestamps are fixed.
 */
import { createHash } from 'node:crypto';
import { zipSync, type Zippable } from 'fflate';
import { DEVICE_TYPE_STREAM_DECK_PLUS, PLUGIN_UUID, actionUuid } from '@hat/protocol';
import type { PageLayout, Placed, ProfileLayout } from './layouts';

/** Hardware model string of the Stream Deck + (SDK DeviceType 7). */
export const STREAM_DECK_PLUS_MODEL = '20GBD9901';
export const STREAM_DECK_PLUS = { deviceType: DEVICE_TYPE_STREAM_DECK_PLUS, model: STREAM_DECK_PLUS_MODEL, columns: 4, rows: 2, dials: 4 };

/** Export format written by Stream Deck 7.3+ (`package.json` FormatVersion 1, profile Version "3.0"). */
export const FORMAT_VERSION = 1;
export const PROFILE_VERSION = '3.0';
export const NIL_UUID = '00000000-0000-0000-0000-000000000000';

export interface ProfileBuildOptions {
	pluginName: string;
	/** Plugin version from the manifest, `major.minor.patch.build`. */
	pluginVersion: string;
	/** Recorded in package.json; the oldest app version the plugin supports. */
	appVersion?: string;
}

/** Deterministic RFC 4122 version-5-style UUID (lower case) from a seed string. */
export function stableUuid(seed: string): string {
	const h = createHash('sha1').update(`${PLUGIN_UUID}/${seed}`).digest();
	h[6] = ((h[6] as number) & 0x0f) | 0x50;
	h[8] = ((h[8] as number) & 0x3f) | 0x80;
	const hex = h.subarray(0, 16).toString('hex');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Folder/file name encoding of the older "2.0" export format: the 16 UUID bytes in base32 with the
 * alphabet 0-9 A-T V W, then "Z". Not used for writing; documented and tested for reference.
 */
export function legacyPageFolderName(uuid: string): string {
	const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTVW';
	const bytes = Buffer.from(uuid.replace(/-/g, ''), 'hex');
	let bits = 0;
	let value = 0;
	let out = '';
	for (const b of bytes) {
		value = (value << 8) | b;
		bits += 8;
		while (bits >= 5) {
			out += alphabet[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
	return `${out}Z`;
}

export interface ProfileActionEntry {
	ActionID: string;
	LinkedTitle: boolean;
	Name: string;
	Plugin: { Name: string; UUID: string; Version: string };
	Resources: null;
	Settings: Record<string, string | number | boolean>;
	State: number;
	States: Record<string, unknown>[];
	UUID: string;
}

export interface ProfilePageManifest {
	Controllers: { Actions: Record<string, ProfileActionEntry> | null; Type: 'Keypad' | 'Encoder' }[];
	Icon: string;
	Name: string;
}

export interface ProfileRootManifest {
	Device: { Model: string; UUID: string };
	Name: string;
	Pages: { Current: string; Default: string; Pages: string[] };
	Version: string;
}

export interface ProfilePackageJson {
	AppVersion: string;
	DeviceModel: string;
	DeviceSettings: null;
	FormatVersion: number;
	OSType: string;
	OSVersion: string;
	RequiredPlugins: string[];
}

/** Display names of the actions, as in the manifest (the app shows them in the profile editor). */
export type ActionNames = Partial<Record<string, string>>;

export interface ProfileDocument {
	profileId: string;
	packageJson: ProfilePackageJson;
	root: ProfileRootManifest;
	defaultPageId: string;
	pages: { id: string; manifest: ProfilePageManifest }[];
}

function entry(placed: Placed, seed: string, opts: ProfileBuildOptions, names: ActionNames): ProfileActionEntry {
	return {
		ActionID: stableUuid(`action/${seed}`),
		LinkedTitle: true,
		Name: names[placed.action] ?? placed.action,
		Plugin: { Name: opts.pluginName, UUID: PLUGIN_UUID, Version: opts.pluginVersion },
		Resources: null,
		Settings: { ...(placed.settings ?? {}) },
		State: 0,
		States: [{}],
		UUID: actionUuid(placed.action),
	};
}

function pageManifest(page: PageLayout, seed: string, opts: ProfileBuildOptions, names: ActionNames): ProfilePageManifest {
	const keypad: Record<string, ProfileActionEntry> = {};
	page.keys.forEach((row, r) =>
		row.forEach((placed, c) => {
			if (placed) keypad[`${c},${r}`] = entry(placed, `${seed}/key/${c},${r}`, opts, names);
		}),
	);
	const encoder: Record<string, ProfileActionEntry> = {};
	page.dials.forEach((placed, c) => {
		if (placed) encoder[`${c},0`] = entry(placed, `${seed}/dial/${c}`, opts, names);
	});
	return {
		Controllers: [
			{ Actions: keypad, Type: 'Keypad' },
			{ Actions: encoder, Type: 'Encoder' },
		],
		Icon: '',
		Name: page.name,
	};
}

export function buildProfileDocument(layout: ProfileLayout, opts: ProfileBuildOptions, names: ActionNames = {}): ProfileDocument {
	const seed = `profile/${layout.name}`;
	const profileId = stableUuid(seed);
	const defaultPageId = stableUuid(`${seed}/default-page`);
	const pages = layout.pages.map((page, i) => ({
		id: stableUuid(`${seed}/page/${i}`),
		manifest: pageManifest(page, `${seed}/page/${i}`, opts, names),
	}));
	return {
		profileId,
		defaultPageId,
		pages,
		packageJson: {
			AppVersion: opts.appVersion ?? '7.1.0.0',
			DeviceModel: STREAM_DECK_PLUS_MODEL,
			DeviceSettings: null,
			FormatVersion: FORMAT_VERSION,
			OSType: 'Windows',
			OSVersion: '10.0',
			RequiredPlugins: [PLUGIN_UUID],
		},
		root: {
			Device: { Model: STREAM_DECK_PLUS_MODEL, UUID: '' },
			Name: layout.name,
			// Current ("last selected page") must name a page that exists. With the nil UUID that
			// Elgato's 7.3+ exports use, Stream Deck 7.6.1 substitutes the first page during import and
			// then fails to resolve it ("Failed to find last selected page ... for umbrella ...").
			Pages: { Current: pages[0]?.id ?? defaultPageId, Default: defaultPageId, Pages: pages.map((p) => p.id) },
			Version: PROFILE_VERSION,
		},
	};
}

/** The empty page every profile carries as `Pages.Default` (not listed in `Pages.Pages`). */
export const DEFAULT_PAGE_MANIFEST: ProfilePageManifest = {
	Controllers: [
		{ Actions: null, Type: 'Keypad' },
		{ Actions: null, Type: 'Encoder' },
	],
	Icon: '',
	Name: '',
};

const FIXED_MTIME = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));

function json(value: unknown): Uint8Array {
	return new TextEncoder().encode(JSON.stringify(value));
}

/** Archive entries, path -> bytes ("" bytes plus a trailing "/" marks a directory). */
export function profileArchiveEntries(doc: ProfileDocument): Map<string, Uint8Array> {
	const files = new Map<string, Uint8Array>();
	const dir = (path: string): void => void files.set(`${path}/`, new Uint8Array(0));
	const base = `Profiles/${doc.profileId.toUpperCase()}.sdProfile`;
	files.set('package.json', json(doc.packageJson));
	dir('Profiles');
	dir(base);
	dir(`${base}/Images`);
	files.set(`${base}/manifest.json`, json(doc.root));
	dir(`${base}/Profiles`);
	const allPages = [{ id: doc.defaultPageId, manifest: DEFAULT_PAGE_MANIFEST }, ...doc.pages];
	for (const page of allPages) {
		const p = `${base}/Profiles/${page.id.toUpperCase()}`;
		dir(p);
		dir(`${p}/Images`);
		files.set(`${p}/manifest.json`, json(page.manifest));
	}
	return files;
}

export function buildProfileArchive(layout: ProfileLayout, opts: ProfileBuildOptions, names: ActionNames = {}): Uint8Array {
	const entries = profileArchiveEntries(buildProfileDocument(layout, opts, names));
	const zippable: Zippable = {};
	for (const [path, data] of entries) {
		// Directories as the app writes them: stored, DOS directory attribute (0x10).
		zippable[path] = path.endsWith('/') ? [data, { mtime: FIXED_MTIME, level: 0, attrs: 0x10 }] : [data, { mtime: FIXED_MTIME }];
	}
	return zipSync(zippable, { level: 6 });
}
