/**
 * Builds the Stream Deck plugin folder.
 *
 *   tsx scripts/build.ts                 bundle + assets + bridge + profiles + `streamdeck validate`
 *   tsx scripts/build.ts --strict        missing renderer assets or bridge are errors, not warnings
 *   tsx scripts/build.ts --watch         rebuild the bundle on change (assets and profiles once)
 *   tsx scripts/build.ts --profiles-only regenerate the bundled profiles only
 *   tsx scripts/build.ts --no-validate   skip `streamdeck validate`
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import * as esbuild from 'esbuild';
import { ACTION_IDS, DIAL_ACTION_IDS, SD_PLUGIN_DIR, type ActionId } from '@hat/protocol';
import { buildProfileArchive } from '../src/profiles/format';
import { PROFILES } from '../src/profiles/layouts';

const args = new Set(process.argv.slice(2));
const strict = args.has('--strict');
const watch = args.has('--watch');
const profilesOnly = args.has('--profiles-only');
const validate = !args.has('--no-validate') && !watch;

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(pluginRoot, '..');
const sdPlugin = join(pluginRoot, SD_PLUGIN_DIR);
const renderAssets = join(repoRoot, 'packages', 'render', 'dist', 'assets');
const bridgeDist = join(repoRoot, 'native', 'bridge', 'dist');

let warnings = 0;
function warn(message: string): void {
	if (strict) {
		console.error(`error: ${message}`);
		process.exit(1);
	}
	warnings++;
	console.warn(`warning: ${message}`);
}

interface Manifest {
	Name: string;
	Version: string;
	Actions: { UUID: string; Name: string }[];
}
const manifest = JSON.parse(readFileSync(join(sdPlugin, 'manifest.json'), 'utf8')) as Manifest;

// ---------------------------------------------------------------------------
// Bundle
// ---------------------------------------------------------------------------

const buildOptions: esbuild.BuildOptions = {
	entryPoints: [join(pluginRoot, 'src', 'plugin.ts')],
	outfile: join(sdPlugin, 'bin', 'plugin.js'),
	bundle: true,
	platform: 'node',
	format: 'esm',
	target: 'node24',
	sourcemap: 'linked',
	legalComments: 'none',
	logLevel: 'info',
	// ws (used by the SDK) is CommonJS and requires Node built-ins: give the ESM bundle a require.
	banner: { js: "import { createRequire as __hatCreateRequire } from 'node:module'; const require = __hatCreateRequire(import.meta.url);" },
	// Optional native accelerators of ws; it falls back to JavaScript when they are absent.
	external: ['bufferutil', 'utf-8-validate'],
	absWorkingDir: pluginRoot,
};

// ---------------------------------------------------------------------------
// Assets
// ---------------------------------------------------------------------------

function expectedImages(): string[] {
	const out = ['plugin/marketplace.png', 'plugin/marketplace@2x.png', 'plugin/category.svg'];
	for (const id of ACTION_IDS) {
		out.push(`actions/${id}/icon.svg`);
		out.push((DIAL_ACTION_IDS as readonly string[]).includes(id) ? `actions/${id}/encoder.svg` : `actions/${id}/key.svg`);
	}
	return out;
}

function crc32(buf: Uint8Array): number {
	let c = ~0;
	for (const b of buf) {
		c ^= b;
		for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
	}
	return ~c >>> 0;
}

/** Solid-colour RGBA PNG, used only as a placeholder when the renderer assets are not built. */
function placeholderPng(size: number): Buffer {
	const row = Buffer.alloc(1 + size * 4);
	for (let x = 0; x < size; x++) row.set([0x16, 0x1c, 0x24, 0xff], 1 + x * 4);
	const raw = Buffer.concat(Array.from({ length: size }, () => row));
	const chunk = (type: string, data: Buffer): Buffer => {
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.length);
		const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(td));
		return Buffer.concat([len, td, crc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(size, 0);
	ihdr.writeUInt32BE(size, 4);
	ihdr.set([8, 6, 0, 0, 0], 8);
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk('IHDR', ihdr),
		chunk('IDAT', deflateSync(raw)),
		chunk('IEND', Buffer.alloc(0)),
	]);
}

function placeholderSvg(path: string): string {
	const [w, h] = path.endsWith('icon.svg') ? [20, 20] : path.endsWith('category.svg') ? [28, 28] : path.endsWith('encoder.svg') ? [72, 72] : [144, 144];
	const isMono = path.endsWith('icon.svg') || path.endsWith('category.svg');
	const bg = isMono ? '' : `<rect width="${w}" height="${h}" fill="#161c24"/>`;
	const r = Math.round(Math.min(w, h) * 0.3);
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${bg}<circle cx="${w / 2}" cy="${h / 2}" r="${r}" fill="none" stroke="#ffffff" stroke-width="${Math.max(1.5, w / 12)}"/></svg>`;
}

function copyAssets(): void {
	const imgs = join(sdPlugin, 'imgs');
	if (existsSync(renderAssets)) {
		cpSync(renderAssets, imgs, { recursive: true });
		console.log(`copied renderer assets -> ${imgs}`);
	} else {
		warn(`renderer assets not built (${renderAssets}); run "npm run build:assets -w @hat/render". Writing placeholders.`);
	}
	const missing = expectedImages().filter((p) => !existsSync(join(imgs, p)));
	if (missing.length > 0 && existsSync(renderAssets)) warn(`renderer assets incomplete, placeholders for: ${missing.join(', ')}`);
	for (const p of missing) {
		const file = join(imgs, p);
		mkdirSync(dirname(file), { recursive: true });
		if (p.endsWith('.png')) writeFileSync(file, placeholderPng(p.includes('@2x') ? 512 : 256));
		else writeFileSync(file, placeholderSvg(p));
	}
}

function copyBridge(): void {
	const target = join(sdPlugin, 'bin', 'bridge');
	if (!existsSync(join(bridgeDist, 'hat-bridge.exe'))) {
		warn(`terminal bridge not built (${bridgeDist}); the plugin will run without terminal control`);
		return;
	}
	rmSync(target, { recursive: true, force: true });
	cpSync(bridgeDist, target, { recursive: true });
	console.log(`copied terminal bridge -> ${target}`);
}

function writeProfiles(): void {
	const names: Partial<Record<ActionId, string>> = {};
	for (const a of manifest.Actions) names[a.UUID.slice(a.UUID.lastIndexOf('.') + 1) as ActionId] = a.Name;
	for (const layout of PROFILES) {
		const file = join(sdPlugin, `${layout.file}.streamDeckProfile`);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, buildProfileArchive(layout, { pluginName: manifest.Name, pluginVersion: manifest.Version }, names));
		console.log(`wrote profile ${file}`);
	}
}

function runValidate(): void {
	const require = createRequire(join(pluginRoot, 'package.json'));
	const cliPkg = require.resolve('@elgato/cli/package.json');
	const bin = join(dirname(cliPkg), 'bin', 'streamdeck.mjs');
	const r = spawnSync(process.execPath, [bin, 'validate', '--no-update-check', sdPlugin], { stdio: 'inherit' });
	if (r.status !== 0) {
		console.error('streamdeck validate failed');
		process.exit(r.status ?? 1);
	}
}

async function main(): Promise<void> {
	if (profilesOnly) {
		writeProfiles();
		return;
	}
	copyAssets();
	copyBridge();
	writeProfiles();
	if (watch) {
		const ctx = await esbuild.context(buildOptions);
		await ctx.watch();
		console.log('watching plugin sources (Ctrl+C to stop)');
		return;
	}
	await esbuild.build(buildOptions);
	// A syntax-level error anywhere in the bundle (e.g. an invalid regex in a dependency) would kill
	// the plugin at load, before any runtime guard runs: catch it here.
	const check = spawnSync(process.execPath, ['--check', buildOptions.outfile as string], { stdio: 'inherit' });
	if (check.status !== 0) {
		console.error('bundle does not parse (node --check failed)');
		process.exit(1);
	}
	if (validate) runValidate();
	console.log(warnings > 0 ? `build finished with ${warnings} warning(s)` : 'build finished');
}

main().catch((err: unknown) => {
	console.error(err);
	process.exit(1);
});
