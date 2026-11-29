// Copies the native bridge build (native/bridge/dist/*) into the Claude Code plugin's bin/ folder.
// Usage (repo root): node integrations/claude-code/scripts/copy-bridge.mjs [--from <dir>] [--check]
//   --check  only report whether bin/ matches the bridge build (exit 1 when it does not)
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..', '..');
const args = process.argv.slice(2);
const fromIdx = args.indexOf('--from');
const from = fromIdx >= 0 && args[fromIdx + 1] ? args[fromIdx + 1] : join(repo, 'native', 'bridge', 'dist');
const bin = join(here, '..', 'plugin', 'bin');
const check = args.includes('--check');

function walk(dir, base = dir, out = []) {
	for (const name of readdirSync(dir)) {
		if (name === '.gitkeep') continue;
		const full = join(dir, name);
		const st = statSync(full);
		if (st.isDirectory()) walk(full, base, out);
		else out.push(relative(base, full).split(sep).join('/'));
	}
	return out;
}
const hash = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

if (!existsSync(join(from, 'hat-bridge.exe'))) {
	console.error(`hat-bridge.exe not found in ${from}. Build it first (npm run build -w @hat/terminal or native/bridge/build.ps1).`);
	process.exit(1);
}
const files = walk(from);
if (check) {
	const stale = files.filter((f) => !existsSync(join(bin, f)) || hash(join(bin, f)) !== hash(join(from, f)));
	if (stale.length) {
		console.log(`bin/ is out of date: ${stale.join(', ')}`);
		process.exit(1);
	}
	console.log(`bin/ matches ${from} (${files.length} files)`);
	process.exit(0);
}
// Replace the previous copy (keep .gitkeep), then copy the new build.
mkdirSync(bin, { recursive: true });
for (const name of readdirSync(bin)) if (name !== '.gitkeep') rmSync(join(bin, name), { recursive: true, force: true });
for (const f of files) {
	const dest = join(bin, ...f.split('/'));
	mkdirSync(dirname(dest), { recursive: true });
	cpSync(join(from, ...f.split('/')), dest);
}
console.log(`copied ${files.length} files from ${from} to ${bin}`);
