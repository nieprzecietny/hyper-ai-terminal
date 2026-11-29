# The `.streamDeckProfile` format (as observed, Stream Deck 7.6.1, Windows)

Elgato documents only "export the profile from the app". Everything below was derived on
2026-11-29 from files on this machine, without modifying any of them:

| Source | What it is | Format seen |
| --- | --- | --- |
| `C:\Program Files\Elgato\StreamDeck\DefaultProfiles\*.streamDeckProfile` | Elgato's own default profiles shipped with the app (not user data) | all three generations below |
| `%APPDATA%\Elgato\StreamDeck\Plugins\com.elgato.tutorial.sdPlugin\profiles\*.streamDeckProfile` | profiles bundled by an installed plugin | generation 1 |
| `%APPDATA%\Elgato\StreamDeck\ProfilesV3\` | the user's installed profiles; **structure only** was read (key names and types), no values were copied | installed layout |
| `%APPDATA%\Elgato\StreamDeck\BackupV3\*.streamDeckProfilesBackup` | app backups; only entry-name patterns were read | installed layout, zipped |

Copies were unpacked in `.tmp/plugin/` (scratch, never shipped). No user profile content is in this repository.

A `.streamDeckProfile` is a plain zip archive (deflate). JSON files are UTF-8, compact, with keys in
alphabetical order (the app writes them that way; it is not known to matter when reading).

## Generation 3: `FormatVersion` 1 (written by Stream Deck 7.3 and later) — what the plugin generates

Seen in `StreamDeckPlusXL_winDefault` (AppVersion 7.3.0), `CorsairNightsword_winDefault` (7.4.2),
`Galleon100SD_winDefault` and others. It mirrors the installed `ProfilesV3` layout exactly.

```
package.json
Profiles/
Profiles/<PROFILE-UUID>.sdProfile/                      upper-case UUID
Profiles/<PROFILE-UUID>.sdProfile/manifest.json         profile manifest
Profiles/<PROFILE-UUID>.sdProfile/Images/               (may be empty)
Profiles/<PROFILE-UUID>.sdProfile/Profiles/
Profiles/<PROFILE-UUID>.sdProfile/Profiles/<PAGE-UUID>/manifest.json     one folder per page, upper-case UUID
Profiles/<PROFILE-UUID>.sdProfile/Profiles/<PAGE-UUID>/Images/           custom images of that page
Resources/manifest.json, Resources/<uuid>/<file>        optional: sound files etc. ({"resources":{"<uuid>":{"file":"<uuid>/<name>"}}})
```

Directory entries (`Images/`, ...) are present as explicit zero-length entries in Elgato's archives.

### `package.json`

```json
{"AppVersion":"7.3.0.22513","DeviceModel":"20GBX9901","DeviceSettings":null,"FormatVersion":1,
 "OSType":"Windows","OSVersion":"10.0.26200","RequiredPlugins":["com.elgato.weather", "..."]}
```

`DeviceModel` is the hardware model (Stream Deck + = `20GBD9901`, the SDK `DeviceType` 7).
`RequiredPlugins` lists the plugin UUIDs (and built-in action plugin ids) the actions use.

### Profile manifest (`<PROFILE-UUID>.sdProfile/manifest.json`)

```json
{"Device":{"Model":"20GBD9901","UUID":"..."},"Name":"Default Profile",
 "Pages":{"Current":"00000000-0000-0000-0000-000000000000","Default":"<page uuid>","Pages":["<page uuid>", "..."]},
 "Version":"3.0"}
```

- `Pages.Pages`: the pages in order (lower-case UUIDs; the folder names are the same UUIDs upper-cased).
- `Pages.Default`: an extra, **empty** page that has a folder but is not listed in `Pages.Pages`.
  Every profile observed (exported and installed) has one.
- `Pages.Current`: the "last selected page". Every Elgato FormatVersion 1 export uses the nil UUID;
  Elgato's older "2.0" Stream Deck + default profile and every installed profile name a listed page.
  **Do not use the nil UUID**: Stream Deck 7.6.1 then substitutes the first page during import and
  fails to resolve it, logging
  `esd::dom::profile::v30::import_umbrella  Failed to find last selected page '<first page>' for umbrella '<new umbrella id>'`
  (seen twice when our first generated profile was imported). The import still completes and falls
  back to the first page. The importer gives the umbrella a new id (`29D6…` in the archive became
  `41163b06…`), so the substituted id is evidently not remapped. The importer also checks
  `Pages.Default` (`Failed to find default page`, `Failed to map default page ... (duplicate)`, from
  strings next to this message in `StreamDeck.exe`), so both references must name page folders in the archive.
- `Device.UUID`: an id of the exporting device in exports; empty (`""`) in the older Stream Deck +
  default profile. The installed copy holds the real device id.

### Page manifest (`Profiles/<PAGE-UUID>/manifest.json`)

```json
{"Controllers":[{"Actions":{"0,0":{...},"1,0":{...}},"Type":"Keypad"},
                {"Actions":{"0,0":{...}},"Background":"Images/<name>.png","Type":"Encoder"}],
 "Icon":"","Name":""}
```

- One controller object per controller type of the device: `Keypad` (keys) and, on dial devices,
  `Encoder` (dials + touch strip). Order varies; `Actions` is `null` when empty.
- Keys are addressed `"column,row"`; dials `"column,0"` (Stream Deck +: keys `0,0`..`3,1`, dials `0,0`..`3,0`).
- `Background` (encoder only, optional): a touch strip image for the whole page.
- `Name`/`Icon`: page name and icon (newer app versions show named pages); empty strings otherwise.

### Action entry

```json
{"ActionID":"c932c31e-...","LinkedTitle":true,"Name":"Channel Level",
 "Plugin":{"Name":"Wave Link 3 (Beta)","UUID":"com.elgato.wave-link","Version":"3.0.0.197"},
 "Resources":null,"Settings":{},"State":0,"States":[{},{}],"UUID":"com.elgato.wave-link.channellevel"}
```

- `UUID` is the action UUID from the plugin manifest; `Plugin` names the plugin and its version.
- `ActionID` is a per-placement random UUID (unique within the profile).
- `Settings` is exactly what the action receives as `payload.settings`.
- `States` has one object per manifest state. `{}` means "manifest defaults"; user overrides appear as
  `Title`, `ShowTitle`, `TitleAlignment`, `TitleColor`, `FontFamily`, `FontSize`, `FontStyle`,
  `FontUnderline`, `OutlineThickness`, `Image` (`Images/<file>` in the page folder).
- Optional: `Encoder` (`{"Icon": ..., "background": ..., "IconVisible": false}`) for per-dial
  overrides; `Actions` (array of nested entries) for multi-actions and dial stacks.

## Generation 2: profile `Version` "2.0" (older exports)

Seen in `StreamDeckPlus_winDefault`, `StreamDeck_winDefault`, `XLRDock_winDefault`. No `package.json`;
the archive root is `<PROFILE-UUID>.sdProfile/` directly. Same manifests as above (`Version` "2.0"),
but page folders and image files are named with an encoded UUID instead of the UUID text:

```
name = base32(16 UUID bytes in RFC order, alphabet "0123456789ABCDEFGHIJKLMNOPQRSTVW", no padding) + "Z"
fca9bcac-ff0f-4ccd-8811-9af6dc361030  ->  WIKRPB7W1T6CR20HJBRDODGG60Z
```

(Verified against all 8 page folders of `StreamDeckPlus_winDefault`; implemented as
`legacyPageFolderName` in `src/profiles/format.ts` and tested.) Some archives still contain
`manifest.json.bak` files. Action entries may omit `Plugin` and `Resources`.

## Generation 1: profile `Version` "1.0" (single page)

Seen in the tutorial plugin's bundled profiles. `<UUID>.sdProfile/manifest.json` holds
`{"Actions":{"col,row":{...}},"DeviceModel":"20GBA9901","InstalledByPluginUUID":"...","Name":"...","PreconfiguredName":"...","Version":"1.0"}`
plus per-key folders `col,row/CustomImages/state0.gif`. No pages, no encoders: unusable for the Stream Deck +.

## Installed layout (`ProfilesV3`)

`ProfilesV3/<PROFILE-UUID>.sdProfile/{manifest.json, Images/, Profiles/<PAGE-UUID>/{manifest.json, Images/}}`
with profile `Version` "3.0", i.e. the generation-3 archive without `package.json`. Backups
(`*.streamDeckProfilesBackup`) zip the same tree under `Profiles/` plus `Resources/manifest.json`.

## What the plugin writes

`npm run profiles -w @hat/plugin` (also part of `npm run build`) turns `src/profiles/layouts.ts`
into `pl.nieprzecietny.hyper-ai-terminal.sdPlugin/profiles/<Name>.streamDeckProfile`, generation 3:

- `package.json`: `AppVersion` `7.1.0.0` (the plugin's minimum app version), `DeviceModel` `20GBD9901`,
  `FormatVersion` 1, `OSType` `Windows`, `OSVersion` `10.0`, `RequiredPlugins` `["pl.nieprzecietny.hyper-ai-terminal"]`.
- profile manifest: `Device` `{"Model":"20GBD9901","UUID":""}`, `Version` "3.0", `Current` = the first
  page (an existing, listed page; see `Pages.Current` above), an empty `Default` page (folder present,
  not listed), then the layout's pages in order, each with `Name` set.
- action entries: all keys above, `Plugin` = manifest `Name`/`UUID`/`Version`, `States` `[{}]`
  (every action has one state; images and titles come from the plugin at runtime), settings from the layout.
- Identifiers are UUIDs derived from SHA-1 of the layout position (stable across builds, version-5
  style); zip timestamps are fixed, so the build is reproducible.

The manifest declares them with `DeviceType` 7, `AutoInstall` true, `DontAutoSwitchWhenInstalled` true
(install without switching the user's current profile), `Readonly` false.

## Verified on the live app (Stream Deck 7.6.1, 2026-11-29)

- The generated "Agent Deck" (generation 3, `AppVersion` 7.1.0.0, `OSVersion` 10.0, empty
  `Device.UUID`) imported correctly when the file was opened: both pages, all keys and dials,
  the right action UUIDs.
- Bundled profiles are **not** auto-installed for a plugin added with `streamdeck link`; opening the
  `.streamDeckProfile` file imports it.
- The nil `Pages.Current` warning is described above. The generator now writes the first page's id.
  Re-importing to confirm the warning is gone is still to be done.

## Still unknown

- Whether page `Name` values are shown for plugin-installed profiles.
- Whether auto-install (manifest `Profiles`, `AutoInstall` true) behaves the same for a packaged
  `.streamDeckPlugin` install.

Zip details matched to Elgato's archives: directory entries are stored (method 0) with external
attribute `0x10` (DOS directory); files are deflated (Elgato uses both stored and deflated files).
