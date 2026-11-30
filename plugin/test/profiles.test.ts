import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { ACTION_IDS, DIAL_ACTION_IDS, KEY_ACTION_IDS, PLUGIN_UUID, PROFILE_NAMES, SD_PLUGIN_DIR, actionUuid } from '@hat/protocol';
import {
	NIL_UUID,
	STREAM_DECK_PLUS_MODEL,
	buildProfileArchive,
	legacyPageFolderName,
	stableUuid,
	type ProfilePageManifest,
	type ProfileRootManifest,
} from '../src/profiles/format';
import { PROFILES } from '../src/profiles/layouts';

const sdPlugin = join(import.meta.dirname, '..', SD_PLUGIN_DIR);
const manifest = JSON.parse(readFileSync(join(sdPlugin, 'manifest.json'), 'utf8'));
const opts = { pluginName: manifest.Name as string, pluginVersion: manifest.Version as string };
const UUID_UPPER = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;

function unpack(name: string) {
	const layout = PROFILES.find((p) => p.name === name)!;
	const files = unzipSync(buildProfileArchive(layout, opts));
	const read = (p: string) => JSON.parse(strFromU8(files[p]!));
	const rootPath = Object.keys(files).find((p) => /^Profiles\/[^/]+\.sdProfile\/manifest\.json$/.test(p))!;
	const base = rootPath.replace(/\/manifest\.json$/, '');
	const root = read(rootPath) as ProfileRootManifest;
	const page = (id: string) => read(`${base}/Profiles/${id.toUpperCase()}/manifest.json`) as ProfilePageManifest;
	return { layout, files, read, base, root, page };
}

/** Grid of action ids ("." for empty) from a page manifest. */
function grid(page: ProfilePageManifest) {
	const keypad = page.Controllers.find((c) => c.Type === 'Keypad')!.Actions ?? {};
	const encoder = page.Controllers.find((c) => c.Type === 'Encoder')!.Actions ?? {};
	const id = (e: { UUID: string } | undefined) => (e ? e.UUID.slice(PLUGIN_UUID.length + 1) : '.');
	return {
		keys: [0, 1].map((r) => [0, 1, 2, 3].map((c) => id(keypad[`${c},${r}`]))),
		dials: [0, 1, 2, 3].map((c) => id(encoder[`${c},0`])),
	};
}

describe('bundled profiles', () => {
	it('are declared in the manifest for the Stream Deck + without switching profiles', () => {
		expect(manifest.Profiles).toEqual(
			PROFILES.map((p) => ({ Name: p.file, DeviceType: 7, AutoInstall: true, DontAutoSwitchWhenInstalled: true, Readonly: false })),
		);
		expect(PROFILES.map((p) => p.name)).toEqual([PROFILE_NAMES.deck, PROFILE_NAMES.focus]);
	});

	it('use the FormatVersion 1 package layout', () => {
		const { files, read, base, root } = unpack(PROFILE_NAMES.deck);
		expect(read('package.json')).toEqual({
			AppVersion: '7.1.0.0',
			DeviceModel: STREAM_DECK_PLUS_MODEL,
			DeviceSettings: null,
			FormatVersion: 1,
			OSType: 'Windows',
			OSVersion: '10.0',
			RequiredPlugins: [PLUGIN_UUID],
		});
		expect(base).toMatch(/^Profiles\/[0-9A-F-]{36}\.sdProfile$/);
		expect(UUID_UPPER.test(base.slice('Profiles/'.length, -'.sdProfile'.length))).toBe(true);
		expect(root).toMatchObject({ Device: { Model: STREAM_DECK_PLUS_MODEL, UUID: '' }, Name: 'Agent Deck', Version: '3.0' });
		// The last selected page must resolve to a page in the archive (not the nil UUID).
		expect(root.Pages.Current).not.toBe(NIL_UUID);
		expect(root.Pages.Current).toBe(root.Pages.Pages[0]);
		expect(files[`${base}/Profiles/${root.Pages.Current.toUpperCase()}/manifest.json`]).toBeDefined();
		expect(root.Pages.Pages).toHaveLength(2);
		expect(root.Pages.Pages).not.toContain(root.Pages.Default);
		// one folder per page plus the default page, each with an Images folder
		const pageDirs = Object.keys(files).filter((p) => new RegExp(`^${base}/Profiles/[^/]+/$`).test(p));
		expect(pageDirs).toHaveLength(3);
		for (const d of pageDirs) {
			expect(UUID_UPPER.test(d.split('/')[3]!)).toBe(true);
			expect(files[`${d}Images/`]).toBeDefined();
			expect(files[`${d}manifest.json`]).toBeDefined();
		}
		expect(Object.keys(files)).toContain(`${base}/Images/`);
	});

	it('every page reference (Current, Default, Pages) resolves to a page folder', () => {
		for (const layout of PROFILES) {
			const { files, base, root } = unpack(layout.name);
			const refs = [root.Pages.Current, root.Pages.Default, ...root.Pages.Pages];
			for (const id of refs) {
				expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
				expect(files[`${base}/Profiles/${id.toUpperCase()}/manifest.json`]).toBeDefined();
			}
			expect(root.Pages.Pages).toContain(root.Pages.Current);
			expect(root.Pages.Pages).not.toContain(root.Pages.Default);
		}
	});

	it('the default page is empty', () => {
		const { root, page } = unpack(PROFILE_NAMES.deck);
		expect(page(root.Pages.Default)).toEqual({
			Controllers: [
				{ Actions: null, Type: 'Keypad' },
				{ Actions: null, Type: 'Encoder' },
			],
			Icon: '',
			Name: '',
		});
	});

	it('Agent Deck has the layouts of ARCHITECTURE.md 8.2', () => {
		const { root, page } = unpack(PROFILE_NAMES.deck);
		const dials = ['session-dial', 'terminal-dial', 'answer-dial', 'activity-dial'];
		const p1 = page(root.Pages.Pages[0]!);
		const p2 = page(root.Pages.Pages[1]!);
		expect(grid(p1)).toEqual({
			keys: [
				['session-slot', 'session-slot', 'session-slot', 'session-slot'],
				['approve', 'deny', 'interrupt', 'push-to-talk'],
			],
			dials,
		});
		expect(grid(p2)).toEqual({
			keys: [
				['next-attention', 'new-session', 'cycle-mode', 'overview'],
				['send-prompt', 'send-prompt', 'send-prompt', 'send-keys'],
			],
			dials,
		});
		const k2 = p2.Controllers.find((c) => c.Type === 'Keypad')!.Actions!;
		expect(k2['0,1']!.Settings).toMatchObject({ text: 'continue', submit: true });
		expect(k2['1,1']!.Settings).toMatchObject({ text: '/compact' });
		expect(k2['2,1']!.Settings).toMatchObject({ text: '/clear' });
		expect(k2['3,1']!.Settings).toMatchObject({ operation: 'transcript', target: 'selected' });
	});

	it('Agent Focus has the single-session layout', () => {
		const { root, page } = unpack(PROFILE_NAMES.focus);
		expect(root.Pages.Pages).toHaveLength(1);
		const p = page(root.Pages.Pages[0]!);
		expect(grid(p).keys).toEqual([
			['approve', 'approve', 'deny', 'interrupt'],
			['push-to-talk', 'cycle-mode', 'send-prompt', 'next-attention'],
		]);
		const keys = p.Controllers.find((c) => c.Type === 'Keypad')!.Actions!;
		expect(keys['0,0']!.Settings.scope).toBe('once');
		expect(keys['1,0']!.Settings.scope).toBe('session');
	});

	it('action entries carry the plugin reference and unique ids', () => {
		const ids = new Set<string>();
		for (const layout of PROFILES) {
			const { root, page } = unpack(layout.name);
			for (const pid of root.Pages.Pages) {
				for (const c of page(pid).Controllers) {
					for (const [pos, e] of Object.entries(c.Actions ?? {})) {
						expect(pos).toMatch(/^\d,\d$/);
						expect(Object.keys(e).sort()).toEqual(['ActionID', 'LinkedTitle', 'Name', 'Plugin', 'Resources', 'Settings', 'State', 'States', 'UUID']);
						expect(e.Plugin).toEqual({ Name: manifest.Name, UUID: PLUGIN_UUID, Version: manifest.Version });
						expect(e.States).toEqual([{}]);
						const id = e.UUID.slice(PLUGIN_UUID.length + 1);
						expect((c.Type === 'Encoder' ? DIAL_ACTION_IDS : KEY_ACTION_IDS) as readonly string[]).toContain(id);
						expect(ids.has(e.ActionID)).toBe(false);
						ids.add(e.ActionID);
					}
				}
			}
		}
	});

	it('is deterministic', () => {
		const a = buildProfileArchive(PROFILES[0]!, opts);
		const b = buildProfileArchive(PROFILES[0]!, opts);
		expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
		expect(stableUuid('x')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	});

	it('legacy folder-name encoding matches the observed sample', () => {
		// Pair observed in Elgato's StreamDeckPlus_winDefault profile (format "2.0").
		expect(legacyPageFolderName('fca9bcac-ff0f-4ccd-8811-9af6dc361030')).toBe('WIKRPB7W1T6CR20HJBRDODGG60Z');
		expect(legacyPageFolderName('a8d13184-8ab1-4702-8edb-2a7b6951320d')).toBe('L38J314AM53G53MR59TMIK9I1KZ');
	});
});

describe('manifest', () => {
	it('declares all 17 actions with controllers, owned titles and images', () => {
		expect(manifest.Actions.map((a: { UUID: string }) => a.UUID)).toEqual(ACTION_IDS.map(actionUuid));
		for (const a of manifest.Actions) {
			const id = a.UUID.slice(PLUGIN_UUID.length + 1);
			const dial = (DIAL_ACTION_IDS as readonly string[]).includes(id);
			expect(a.Controllers).toEqual([dial ? 'Encoder' : 'Keypad']);
			expect(a.UserTitleEnabled).toBe(false);
			expect(a.Icon).toBe(`imgs/actions/${id}/icon`);
			if (dial) {
				expect(a.Encoder.layout).toBe('layouts/segment.json');
				expect(Object.keys(a.Encoder.TriggerDescription)).toContain('Rotate');
			}
		}
		expect(manifest).toMatchObject({ SDKVersion: 3, Nodejs: { Version: '24' }, Software: { MinimumVersion: '7.1' }, OS: [{ Platform: 'windows' }] });
	});

	it('the touch strip layout gives the dial one full-size pixmap', () => {
		const layout = JSON.parse(readFileSync(join(sdPlugin, 'layouts', 'segment.json'), 'utf8'));
		expect(layout.items).toEqual([{ key: 'segment', type: 'pixmap', rect: [0, 0, 200, 100], zOrder: 0 }]);
	});
});
