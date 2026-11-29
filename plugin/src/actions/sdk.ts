/**
 * Thin bridge between the Stream Deck SDK and the SDK-free controller and display engine.
 * One SingletonAction per action id serves every placed copy of that action.
 */
import streamDeck, {
	action,
	SingletonAction,
	type DialDownEvent,
	type DialRotateEvent,
	type DialUpEvent,
	type DidReceiveSettingsEvent,
	type KeyDownEvent,
	type KeyUpEvent,
	type TouchTapEvent,
	type WillAppearEvent,
	type WillDisappearEvent,
} from '@elgato/streamdeck';
import { ACTION_IDS, actionUuid, type ActionId, type Logger } from '@hat/protocol';
import type { DisplayEngine, ImageSink } from '../display/engine';
import { INTEGRATION_EVENT } from '../integrations';
import type { ActionController, InstanceRef } from './controller';

/** The pixmap item of layouts/segment.json. */
export const SEGMENT_LAYOUT_KEY = 'segment';

export interface SdkBridgeDeps {
	controller: ActionController;
	engine: DisplayEngine;
	logger: Logger;
}

export function svgKeyImage(svg: string): string {
	return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export function svgPixmap(svg: string): string {
	return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

type AnyAction = WillAppearEvent['action'];
type SendToPluginEvent = Parameters<NonNullable<SingletonAction['onSendToPlugin']>>[0];
type PiPayload = Parameters<typeof streamDeck.ui.sendToPropertyInspector>[0];

function sinkFor(a: AnyAction): ImageSink | null {
	if (a.isKey()) return { show: (svg) => a.setImage(svgKeyImage(svg)) };
	if (a.isDial()) return { show: (svg) => a.setFeedback({ [SEGMENT_LAYOUT_KEY]: svgPixmap(svg) }) };
	return null;
}

function defineAction(id: ActionId, deps: SdkBridgeDeps): SingletonAction {
	const { controller, engine, logger } = deps;

	const guard = (what: string, fn: () => void | Promise<void>): void => {
		try {
			const r = fn();
			if (r && typeof r.catch === 'function') r.catch((err: unknown) => logger.error(`${id} ${what} failed: ${String(err)}`));
		} catch (err) {
			logger.error(`${id} ${what} failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
		}
	};

	const ref = (a: { id: string; showAlert(): Promise<void> }, settings: unknown): InstanceRef => ({
		id: a.id,
		actionId: id,
		settings,
		showAlert: () => void a.showAlert().catch(() => undefined),
	});

	@action({ UUID: actionUuid(id) })
	class HatAction extends SingletonAction {
		override onWillAppear(ev: WillAppearEvent): void {
			guard('willAppear', () => {
				if (ev.payload.isInMultiAction) return; // no display inside multi-actions
				const sink = sinkFor(ev.action);
				if (!sink) return;
				engine.add(
					{
						id: ev.action.id,
						actionId: id,
						deviceId: ev.action.device.id,
						coordinates: ev.payload.coordinates ? { column: ev.payload.coordinates.column, row: ev.payload.coordinates.row } : undefined,
						settings: ev.payload.settings,
					},
					sink,
				);
			});
		}

		override onWillDisappear(ev: WillDisappearEvent): void {
			guard('willDisappear', () => {
				engine.remove(ev.action.id);
				controller.forget(ev.action.id);
			});
		}

		override onDidReceiveSettings(ev: DidReceiveSettingsEvent): void {
			guard('didReceiveSettings', async () => {
				engine.updateSettings(ev.action.id, ev.payload.settings);
				if (streamDeck.ui.action?.id === ev.action.id) {
					await streamDeck.ui.sendToPropertyInspector(controller.status(id, ev.payload.settings) as unknown as PiPayload);
				}
			});
		}

		override onKeyDown(ev: KeyDownEvent): void {
			guard('keyDown', () => controller.keyDown(ref(ev.action, ev.payload.settings)));
		}

		override onKeyUp(ev: KeyUpEvent): void {
			guard('keyUp', () => controller.keyUp(ref(ev.action, ev.payload.settings)));
		}

		override onDialRotate(ev: DialRotateEvent): void {
			guard('dialRotate', () =>
				controller.dialRotate(ref(ev.action, ev.payload.settings), ev.payload.ticks, ev.payload.pressed),
			);
		}

		override onDialDown(ev: DialDownEvent): void {
			guard('dialDown', () => controller.dialDown(ref(ev.action, ev.payload.settings)));
		}

		override onDialUp(ev: DialUpEvent): void {
			guard('dialUp', () => controller.dialUp(ref(ev.action, ev.payload.settings)));
		}

		override onTouchTap(ev: TouchTapEvent): void {
			guard('touchTap', () => controller.touchTap(ref(ev.action, ev.payload.settings), ev.payload.hold));
		}

		override onSendToPlugin(ev: SendToPluginEvent): void {
			guard('sendToPlugin', async () => {
				const payload = ev.payload as { event?: unknown } | null;
				if (!payload) return;
				if (payload.event === INTEGRATION_EVENT) {
					// Replies go to whichever inspector is open; every inspector shows the hooks block.
					const send = (reply: unknown): void =>
						void streamDeck.ui.sendToPropertyInspector(reply as PiPayload).catch(() => undefined);
					send(controller.integrationMessage(payload, send));
					return;
				}
				if (payload.event !== 'hat.status') return;
				const settings = engine.info(ev.action.id)?.settings ?? (await ev.action.getSettings());
				await streamDeck.ui.sendToPropertyInspector(controller.status(id, settings) as unknown as PiPayload);
			});
		}
	}

	return new HatAction();
}

export function registerActions(deps: SdkBridgeDeps): void {
	for (const id of ACTION_IDS) streamDeck.actions.registerAction(defineAction(id, deps));
}
