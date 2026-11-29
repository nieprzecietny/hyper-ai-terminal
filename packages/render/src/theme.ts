/**
 * The visual system: palette, type scale, spacing. Hex colours only (no rgba, no CSS),
 * so that conservative SVG renderers agree on them.
 */

export const FONT = 'Segoe UI, Arial, sans-serif';

export const C = {
	/** Deepest background. Also the "ink" drawn on bright floods. */
	bg0: '#0A0D11',
	bgTop: '#151B23',
	bgBottom: '#0A0D11',
	/** Tracks, empty outlines. */
	line: '#2A3440',
	lineSoft: '#1D252F',

	text: '#F3F6F9',
	text2: '#AAB5C0',
	text3: '#6E7985',
	textDim: '#4A545F',

	/** working */
	cyan: '#2CD4F0',
	/** waiting for permission */
	amber: '#FFB21E',
	/** question / plan */
	violet: '#B794FF',
	/** turn complete, approve */
	green: '#3FE09A',
	/** error, deny */
	red: '#FF4D5E',
	/** listening */
	pink: '#FF5BD0',
	/** selection, neutral highlights */
	white: '#FFFFFF',
	ink: '#0A0D11',
} as const;

/** Type scale (px at 144 px key size). */
export const T = {
	display: 46,
	title: 22,
	label: 20,
	body: 16,
	small: 14,
	caption: 12,
	micro: 11,
} as const;

/** Key layout grid. */
export const K = {
	size: 144,
	pad: 10,
	/** Usable text width. */
	textW: 124,
	/** Baselines. */
	line1: 104,
	line2: 127,
	/** Emblem centre. */
	emblemY: 50,
} as const;

/** Segment layout grid. */
export const S = {
	w: 200,
	h: 100,
	pad: 10,
	/** Content lives between these y values; the strip band owns the edges. */
	top: 8,
	bottom: 92,
	edge: 5,
} as const;
