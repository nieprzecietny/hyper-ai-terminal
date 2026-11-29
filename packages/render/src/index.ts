/**
 * @hat/render: view model + time -> SVG, for Stream Deck + keys (144 x 144) and touch strip
 * segments (200 x 100). Pure and deterministic: the output depends only on the view and ctx.
 */
import {
	KEY_SIZE,
	SEGMENT_HEIGHT,
	SEGMENT_WIDTH,
	type KeyView,
	type RenderContext,
	type RenderResult,
	type Renderer,
	type SegmentView,
} from '@hat/protocol';
import { Frame } from './frame';
import { glyph } from './glyphs';
import { keyBody } from './keys';
import { BG_DEF, feedbackOverlay } from './parts';
import { stripLayers } from './strip';
import { segmentBody } from './segments';
import { doc, rect } from './svg';
import { C } from './theme';

function fallback(width: number, height: number): RenderResult {
	const body =
		rect(0, 0, width, height, 0, { fill: C.bg0 }) +
		glyph('alert', width / 2, height / 2, Math.min(width, height) * 0.4, C.textDim, 2);
	return { svg: doc(width, height, '', body), nextFrameAt: null };
}

export function renderKey(view: KeyView, ctx: RenderContext): RenderResult {
	try {
		const f = new Frame(ctx);
		const { body } = keyBody(f, view);
		const fb = feedbackOverlay(f, view.feedback, KEY_SIZE, KEY_SIZE, 20);
		return { svg: doc(KEY_SIZE, KEY_SIZE, BG_DEF, body + fb), nextFrameAt: f.next };
	} catch {
		return fallback(KEY_SIZE, KEY_SIZE);
	}
}

export function renderSegment(view: SegmentView, ctx: RenderContext): RenderResult {
	try {
		const f = new Frame(ctx);
		const strip = stripLayers(f, view.strip, view.column);
		const seg = segmentBody(f, view);
		let body = rect(0, 0, SEGMENT_WIDTH, SEGMENT_HEIGHT, 0, { fill: 'url(#bg)' });
		if (seg.tint && seg.tint.opacity > 0) body += rect(0, 0, SEGMENT_WIDTH, SEGMENT_HEIGHT, 0, { fill: seg.tint.color, fo: seg.tint.opacity });
		body += strip.under + seg.body + strip.over;
		body += feedbackOverlay(f, view.feedback, SEGMENT_WIDTH, SEGMENT_HEIGHT, 12);
		return { svg: doc(SEGMENT_WIDTH, SEGMENT_HEIGHT, BG_DEF + strip.defs, body), nextFrameAt: f.next };
	} catch {
		return fallback(SEGMENT_WIDTH, SEGMENT_HEIGHT);
	}
}

export function createRenderer(): Renderer {
	return { renderKey, renderSegment };
}
