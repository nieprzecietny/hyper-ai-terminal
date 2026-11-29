/** Small text helpers. Everything that reaches a Session is untrusted text, kept short. */

export const LIMITS = {
	summary: 80,
	detail: 400,
	prompt: 200,
	message: 200,
	error: 200,
	title: 60,
} as const;

/** Collapses all whitespace (including line breaks) into single spaces. */
export function oneLine(text: string): string {
	return text.replace(/\s+/g, ' ').trim();
}

/** Cuts text to at most `max` characters (code points), adding an ellipsis when cut. */
export function truncate(text: string, max: number): string {
	const chars = [...text];
	if (chars.length <= max) return text;
	return chars.slice(0, Math.max(0, max - 1)).join('') + '…';
}

/** One short line: whitespace collapsed, truncated. Undefined for empty input. */
export function short(text: unknown, max: number): string | undefined {
	if (typeof text !== 'string') return undefined;
	const line = truncate(oneLine(stripControl(text)), max);
	return line === '' ? undefined : line;
}

/** Longer text: control characters removed (line breaks kept), truncated. Undefined for empty input. */
export function long(text: unknown, max: number): string | undefined {
	if (typeof text !== 'string') return undefined;
	const cleaned = truncate(stripControl(text, true).trim(), max);
	return cleaned === '' ? undefined : cleaned;
}

/** First non-empty line, truncated. */
export function firstLine(text: unknown, max: number): string | undefined {
	if (typeof text !== 'string') return undefined;
	const line = text.split(/\r?\n/).find((l) => l.trim() !== '') ?? '';
	return short(line, max);
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u009b]/g;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(\u0007|\u001b\\)/g;

/** Removes ANSI escape sequences and control characters (keeps \n and \t when `keepBreaks`). */
export function stripControl(text: string, keepBreaks = false): string {
	const noAnsi = text.replace(ANSI, '');
	if (keepBreaks) return noAnsi.replace(/\r\n?/g, '\n').replace(CONTROL, '');
	return noAnsi.replace(/[\r\n\t]/g, ' ').replace(CONTROL, '');
}

/** Last path segment for Windows or POSIX paths. */
export function baseName(path: string): string {
	const trimmed = path.replace(/[\\/]+$/, '');
	const idx = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'));
	const name = idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
	return name === '' ? trimmed : name;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function str(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined;
}

export function num(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
