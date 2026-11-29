# Stream Deck SDK facts for the plugin (digest)

Collected 2026-11-29 from docs.elgato.com (SDK docs version 3.0.6) and from this machine
(Stream Deck 7.6.1). Items marked NOT FOUND are undocumented: verify them empirically.

## Tooling

- Node.js 24+, Stream Deck 7.1+. Stream Deck 7.6 runs plugins on its own Node.js (20.20, 24.22 or 26.12).
- `@elgato/streamdeck` 3.0.6 (SDK), `@elgato/cli` 1.10.5 (installed locally: `npx streamdeck ...`).
- CLI: `streamdeck validate [path]`, `streamdeck pack [path] -o dist/`, `streamdeck link [path]`,
  `streamdeck restart <uuid>`, `streamdeck stop <uuid>`, `streamdeck dev`.
  `link` and `restart` are integration steps (see ARCHITECTURE.md section 9).
- Plugin folder must be named `<UUID>.sdPlugin`: `manifest.json`, `bin/`, `imgs/`, `ui/`, `logs/`.
- Logging: `streamDeck.logger` writes `<sdPlugin>/logs/<UUID>.<n>.log`. App logs:
  `%APPDATA%\Elgato\StreamDeck\logs\StreamDeck0.log`.

## Manifest

Top level: `$schema` (`https://schemas.elgato.com/streamdeck/plugins/manifest.json`), `UUID`,
`Name`, `Version` (`major.minor.patch.build`), `Author`, `Description`, `Icon`, `Category`,
`CategoryIcon`, `CodePath` (`bin/plugin.js`), `SDKVersion` (2 | 3, use 3), `Software.MinimumVersion`
(`"7.1"`), `OS` (`[{"Platform":"windows","MinimumVersion":"10"}]`), `Nodejs` (`{"Version":"24","Debug":"enabled"}`,
Version is `"20"` | `"24"`), `Actions`, `Profiles`, `PropertyInspectorPath`, `ApplicationsToMonitor`, `URL`, `SupportURL`.

Action: `UUID` (prefixed with the plugin UUID; lowercase a-z, 0-9, `-`, `.`), `Name`, `Icon`,
`Tooltip`, `Controllers` (`"Keypad"`, `"Encoder"`), `States` (required; `Image`, `TitleAlignment`,
`ShowTitle`, ...), `Encoder`, `PropertyInspectorPath`, `UserTitleEnabled` (false lets the plugin own
the title), `DisableAutomaticStates`, `SupportedInMultiActions`, `VisibleInActionsList`.

Encoder: `layout` (`$X1`, `$A0`, `$A1`, `$B1`, `$B2`, `$C1` or a custom `layouts/x.json`),
`TriggerDescription` (`Rotate`, `Push`, `Touch`, `LongTouch`), `Icon`, `StackColor`, `background`.

Image paths in the manifest omit the extension. Sizes: plugin `Icon` PNG 256 and 512 (@2x);
`CategoryIcon` 28/56 white on transparent; action `Icon` 20/40 white on transparent; key state
image 72/144 (GIF, PNG, SVG); encoder icon 72/144; encoder background 200x100 / 400x200.

Profiles entry: `Name` (path to the `.streamDeckProfile` without extension, relative to the
manifest), `DeviceType` (Stream Deck + is 7), `AutoInstall` (default true), `DontAutoSwitchWhenInstalled`
(default false), `Readonly` (default false). Switch from code:
`streamDeck.profiles.switchToProfile(deviceId, name)`. Plugins can only switch to their own profiles.

## Profile file format (undocumented)

Elgato documents only "export from the Stream Deck app". The format has to be derived from
real files:

- Installed profiles on this machine: `%APPDATA%\Elgato\StreamDeck\ProfilesV3\<UUID>.sdProfile\`.
  Top `manifest.json`:
  `{"Device":{"Model":"20GBD9901","UUID":"..."},"Name":"...","Pages":{"Current":"<page id>","Default":"<page id>","Pages":["<page id>", ...]},"Version":"3.0"}`.
  Each page is `Profiles/<PAGE-UUID-UPPERCASE>/manifest.json`:
  `{"Controllers":[{"Type":"Encoder","Actions":{"0,0":{...}},"Background":"Images/x.png"},{"Type":"Keypad","Actions":{"0,0":{...},"1,0":{...}}}]}`.
  An action entry: `{"ActionID":"<uuid>","LinkedTitle":true,"Name":"...","Plugin":{"Name":"...","UUID":"...","Version":"..."},"Resources":null,"Settings":{...},"State":0,"States":[{...}],"UUID":"<action uuid>"}`.
  Keys are `"column,row"`.
- Plugins already installed under `%APPDATA%\Elgato\StreamDeck\Plugins` may bundle
  `.streamDeckProfile` files (zip archives): unpack one that targets a dial device into a
  scratch folder to see the exported layout.

## Runtime API (Node SDK v3)

```ts
import streamDeck, { action, SingletonAction, type KeyDownEvent } from "@elgato/streamdeck";

@action({ UUID: "com.example.plugin.thing" })
export class Thing extends SingletonAction<Settings> {
  override onKeyDown(ev: KeyDownEvent<Settings>) { ... }
}
streamDeck.actions.registerAction(new Thing());
streamDeck.connect();   // last
```

Handlers: `onWillAppear`, `onWillDisappear`, `onKeyDown`, `onKeyUp`, `onDialRotate`
(`payload.ticks`, `payload.pressed`), `onDialDown`, `onDialUp`, `onTouchTap` (`payload.tapPos`,
`payload.hold`), `onDidReceiveSettings`, `onSendToPlugin`, `onPropertyInspectorDidAppear`.
Payloads carry `settings`, `coordinates {column,row}`, `controller`. No built-in long press on
keys: time `onKeyDown`/`onKeyUp`. One `SingletonAction` instance serves every placed copy of
the action; `this.actions` iterates the visible ones; `ev.action.id` identifies one.

Commands: `setImage(image?, options?)` (file path, base64 data URL, or SVG, e.g.
`data:image/svg+xml,${encodeURIComponent(svg)}`; SVG is the recommended format; no animated
formats), `setTitle`, `setState`, `showAlert`, `showOk`, `setSettings`, `getSettings`;
dials: `setFeedback(payload)`, `setFeedbackLayout(layout)`, `setTriggerDescription`, `setImage`.
A user-set image or title overrides runtime values.

Settings: per action (`ev.payload.settings`, `action.setSettings`), global
(`streamDeck.settings.getGlobalSettings/setGlobalSettings/onDidReceiveGlobalSettings`).
In v3 `onDidReceiveSettings` fires only when the property inspector changes settings.

Devices: `streamDeck.devices`, each `{id, name, type, size{columns,rows}, isConnected}`;
Stream Deck + is `type === 7`.

## Touch strip

- Each dial owns a 200x100 segment. "Plugins cannot render across the entire touch strip."
- Custom layout JSON (`https://schemas.elgato.com/streamdeck/plugins/layout.json`): `id`, `items[]`
  with `key`, `type` (`text` | `pixmap` | `bar` | `gbar`), `rect [x,y,w,h]`, `zOrder`, `enabled`,
  `opacity`, `background`. A `pixmap` value is a file path, base64 data URL or SVG string.
  Items must fit 200x100 and must not overlap at the same `zOrder`, or the layout does not render.
- Built-in `$A0` exposes `full-canvas` (pixmap, `[0,0,200,100]`), `title`, `canvas`.
- `setFeedback({ key: value })` updates items; `setFeedbackLayout("layouts/x.json")` swaps layouts.

## Property inspector

HTML in `ui/`, referenced by `PropertyInspectorPath`. Use sdpi-components v4 referenced
locally (`https://sdpi-components.dev/releases/v4/sdpi-components.js` downloaded next to the
HTML). `<sdpi-item label="Name"><sdpi-textfield setting="name"></sdpi-textfield></sdpi-item>`;
the `setting` attribute binds to the action's settings. Global settings and plugin messaging
go through `SDPIComponents.streamDeckClient` (see sdpi-components.dev docs).

## Not documented

- Any rate limit for `setImage` / `setFeedback`. Stay at or below 10 updates per second per
  key or segment and never re-send an identical image.
- Key pixel size at runtime. Render 144x144.
- Which SVG features the app's renderer supports. Assume a conservative subset: basic shapes,
  paths, linear and radial gradients, opacity, transforms, `<text>` with `font-family`,
  `font-size`, `font-weight`, `text-anchor`. Avoid `<style>`, CSS classes, filters, masks,
  `foreignObject`, `dominant-baseline`, external references.
- The `.streamDeckProfile` format (see above).
