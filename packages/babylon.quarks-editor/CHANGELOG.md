# Changelog

All notable changes to the `babylon.quarks-editor` package are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the editor keeps its own 0.x version line; each release names the babylon.quarks line it
needs in its peer dependency.

## [Unreleased]

## [0.40.0] — 2027-01-02

Released with babylon.quarks 1.7.0.

### Changed

- The peer dependency on babylon.quarks is `~1.7.0`. A narrower peer is a minor, so a project that
  depends on the editor with `^0.39.0` stays on 0.39 with babylon.quarks 1.6. The editor itself is as it
  was.

## [0.39.0] — 2027-01-01

Released with babylon.quarks 1.6.0.

### Added

- **Trails module** (Unity's Trails in Particles mode), babylon.quarks' `ParticleSystem.trails`: a
  ribbon behind each particle of a system that draws something else, with its lifetime, width and
  colours, and a texture and blending of its own. It is not shown in the Trail render mode, where the
  system is its trails already.

### Changed

- The peer dependency on babylon.quarks is `~1.6.0`. A narrower peer is a minor, so a project that
  depends on the editor with `^0.38.0` stays on 0.38 with babylon.quarks 1.5.

## [0.38.0] — 2026-12-29

Released with babylon.quarks 1.5.0.

### Added

- **Renderer module: Camera offset**, babylon.quarks' `ParticleSystem.cameraOffset`: how much nearer
  to the camera, or farther when negative, the particles are drawn.
- **Texture Sheet Animation module: Loop in the Lifetime mode**, once Blend tiles is on. Off, as it
  starts, the last tile stays to the end of the life, as babylon.quarks 1.5 plays a sheet; on, it fades
  into the first there, for a sheet that loops and that one particle hands over to the next.
- **Undo brings a deleted effect back** (Ctrl+Z, or the button), in its place in the Scene list and
  with its own undo steps; redo deletes it again. Steps of the focused effect and removals are undone
  in the order they were made. The last 20 removals are kept, fewer when their pictures are large,
  until the page or the project is closed.
- **Delete works in the curve and gradient editors**: it removes the key or the stop selected there.
  The selected key of a curve is outlined.
- For hosts: `EditorSession.deleteSelection()` is what the Delete key does, `EditorSession.canUndo`
  and `canRedo` count removals too, `HistoryStacks.undoOrder` and `redoOrder` number the steps across
  effects, and `TimelineGroupRow.removable` says whether a group can go.

### Changed

- **Delete deletes what is selected.** With a system or a group selected it removes that, with
  everything under it, and leaves the rest of the effect; it used to remove the whole effect. The
  effect goes when it is itself the selection, picked in the Scene list. Holding the key down deletes
  once, and in Assets, with a menu or a dialog open, it deletes nothing. On a Mac the key marked
  "delete" does the same.
- **Animate frames** gives each tile an equal share of the life: its curve ends on the number of tiles,
  where it ended on the last tile, which on a sheet that does not blend hardly showed. The curve's graph
  reaches as far.
- Undo and redo select the system that they bring back.
- `GroundPlaneResolver` is a ground of the world: effects that simulate in local space land on it
  too, where they met it at their emitter's own height.
- Effects are saved as format 5 (`metadata.quarksFormat`), the format babylon.quarks 1.5 writes.
- The peer dependency on babylon.quarks is `~1.5.0`. A narrower peer is a minor, so a project
  that depends on the editor with `^0.37.0` stays on 0.37 with babylon.quarks 1.4.

### Fixed

- A system added in the editor stays part of its effect once another effect was focused in between. It
  went on playing, but the inspector edited the effect's main system in its place.
- Removing a system or a group removes the systems under it as well. They stayed on screen, out of the
  hierarchy and out of the saved effect, until the effect was opened again.
- A system removed or hidden while the stage is paused leaves the picture at once, not when it plays on.
- A row ticked for grouping in the timeline is forgotten with its system. Grouping it with another
  took the other one out of the effect and of the saved file.
- The timeline's eye shows a hidden system as hidden after an undo and in an effect saved that way.
- A gradient stop added between two others is the one selected, and a stop dragged against its neighbour
  stops there; it took the neighbour's place, and the neighbour was gone.
- `ensurePortableTextureUrl` keeps a texture drawn in code the right way up. Babylon uploads a canvas
  upside down, and the image baked from it was saved as it lay in the GPU's memory, so a ramp or a
  mask came out turned over in the effect that was exported with it.
- `ensurePortableTextureUrl` bakes the image of a texture with a `blob:` URL, a file the user picked
  say. It left the URL as it was, and the effect was then saved without the image.
- **Export** and **Save** say when the file cannot hold a texture's image. The check behind that
  notice looked for a URL that is never written, so an effect was saved without a picture unnoticed.
  `EffectBinding.exportJSON` and `serializeEffectTree` take an optional `onWarning` for it.
- The hint of **Render order** says what it does: a higher order is drawn over a lower one whatever the
  distance. It said that it sorts within the batch.
- Texture Sheet Animation module: the FPS mode starts from the first tile of the curve. It added the
  whole curve of the Lifetime mode to the tiles played, so the sheet ran too fast. Back in the Lifetime
  mode the curve is there again. A flipbook loaded at a frame rate, or that an undo has brought back at
  one, has none: the tiles that it played play once over the life, evenly. Loop goes by the mode with
  each switch. A file saved in the FPS mode by an earlier version holds the whole curve and still runs too
  fast, until it is switched to Lifetime and back.
- Texture Sheet Animation module: the frame count that the FPS mode or Start frame sets to the whole
  sheet goes along when Tiles U or V changes, and is gone once neither is on. It kept to the sheet as it
  was cut when they were turned on. In a flipbook that plays one row it is that of the row, which stood
  on its last tile for as long as the rest of the sheet would have played.

## [0.37.0] — 2026-12-16

Released with babylon.quarks 1.4.0.

### Added

- **Sub Emitters module: Die with parent**, babylon.quarks' `EmitSubParticleSystem.dieWithParent`:
  a local-space sub emitter's particles die when the parent particle that carries them dies.
  Shown for a local-space target with a Birth or Every frame trigger, where it acts.

### Changed

- The peer dependency on babylon.quarks is `~1.4.0`. A narrower peer is a minor, so a project
  that depends on the editor with `^0.36.0` stays on 0.36 with babylon.quarks 1.3.

## [0.36.0] — 2026-12-15

Released with babylon.quarks 1.3.0.

### Added

- The Renderer module has a switch on its header, for `ParticleSystem.rendererEnabled`: untick it
  to keep a system simulating while it draws nothing, a driver whose particles only start sub
  emitters.

### Changed

- The peer dependency on babylon.quarks is `~1.3.0`. A narrower peer is a minor, so a project
  that depends on the editor with `^0.35.0` stays on 0.35 with babylon.quarks 1.2.

## [0.35.0] — 2026-12-04

Released with babylon.quarks 1.2.0. No editor behaviour changes; the texture mask and Custom Data
have no panels yet.

### Changed

- The peer dependency on babylon.quarks is `~1.2.0`. A narrower peer is a minor, so a project
  that depends on the editor with `^0.34.0` stays on 0.34 with babylon.quarks 1.1.

## [0.34.0] — 2026-11-30

Released with babylon.quarks 1.1.0. No editor behaviour changes.

### Changed

- The peer dependency on babylon.quarks is `~1.1.0`. A narrower peer is a minor, so a project
  that depends on the editor with `^0.33.0` stays on 0.33 with babylon.quarks 1.0.

## [0.33.0] — 2026-11-10

Released with babylon.quarks 1.0.0. No editor behaviour changes.

### Changed

- The peer dependency on babylon.quarks is `~1.0.0`. It no longer matches the release candidate
  (`~1.0.0-rc.2` was 0.32.0), so a project that depends on the editor with `^0.32.0` does not take
  this release on its next install.

## [0.32.0] — 2026-11-08

Released with babylon.quarks 1.0.0-rc.2, on npm's `next` tag with it; its peer dependency is
`~1.0.0-rc.2`, for the API the candidate adds (mesh vertex colours).

### Added

- **Mesh vertex colours** in the Mesh render mode's geometry: a host's `geometryOptions` and
  `resolveGeometry` can give `colors`, `r, g, b, a` per vertex and linear, which the particle colour
  is multiplied by (`ParticleSystem.instancingColors`). Picking another geometry clears them. The
  example editor's glTF import reads `COLOR_0`.

### Fixed

- An effect whose root is a group around one emitter, as the Unity exporter writes them, drew
  nothing: the editor makes the emitter the root and disposes the group, and the group held the
  effect's textures, which went with it. The emitter now takes the hold first
  (`QuarksUtil.shareResources`).
- A field row without a label spans the whole inspector width: the min and max of _Random between
  two_, a constant's value, the colour swatch of Start color and the angles of Start rotation. It
  sat in the 110 px label column, which left each number box about 26 px wide and the min and max
  unreadable. `Row` with an empty label now lays its children across the row in one block.

## [0.31.0] — 2026-10-26

Released with babylon.quarks 1.0.0-rc.1, on npm's `next` tag with it. The editor stays on 0.x
while the library reaches 1.0.

### Breaking

- The peer dependency on babylon.quarks is `~1.0.0-rc.1`: this candidate and the 1.0.x releases
  after it. An editor release that names 1.0.0 itself follows with it.
- Peer ranges are `@babylonjs/core` `^9.24.0` and `@babylonjs/materials` `^9.23.0`, the releases
  babylon.quarks now needs and CI tests against.

## [0.30.0] — 2026-10-24

### Breaking

- `EffectEditorHostHandle.importGallery`, deprecated since it was renamed, is removed: call
  `importAssets`.
- `rgbaToVector4` is removed, with quarks' own `Vector4` (see babylon.quarks 0.30): colours are
  plain `{r, g, b, a}`.

### Added

- The `./session` and `./react` entry points export the types their signatures use (`EffectAsset`,
  `ProjectStore`, `EffectBinding`, `EffectHistory`, `SceneEntry`, `PlaybackState`, `CurvePiece`,
  `GradientStop`, `ScalarGenerator`, `TimelineRow`, `ValueFieldBaseProps` and the rest), so a host
  can name them from the entry point it imports. Each entry point's API is recorded in
  `api/*.api.md` and checked in CI.

## [0.29.0] — 2026-10-24

### Changed

- **Renderer module** has an "Image processing" switch beside "Apply fog", for
  `ParticleSystem.applyImageProcessing`.

- **Value fields** offer Random Between Two Curves, with a curve editor for each bound. Switching
  between Curve and Random Between Two Curves keeps every segment.
- **Curve modules** (Size, Speed and Limit Speed over Lifetime, Size by Speed, Width over Trail,
  Texture Sheet frames) have a "Two curves" switch and show both bounds of an imported Random
  Between Two Curves; an edit used to drop the upper one.
- **Stop action** in Main and **Ring buffer** (with its loop range) beside Max particles, as
  Unity's. The editor saves the stop action but does not apply it, so previews replay.
- **Separate axes** in Limit Speed over Lifetime (with its Space), Size over Lifetime and Size by
  Speed: a curve for each of X, Y and Z, as Unity's Separate Axes.
- **Scaling mode** offers Local (the default), Hierarchy and Shape, as Unity's, for world- and
  local-space systems alike.
- **Shape module:** a cone's Emit from (Base, Volume) and Length, shown for Volume only, and a
  grid's Sampling (Random, Sequential).

## [0.28.0] — 2026-10-23

### Breaking

- **Texture callbacks are typed.** `resolveTexture` returns `Texture | null | undefined` instead
  of `unknown` (on `EffectEditorHost`, `QuarksEffectEditor.Show`, `EffectEditor`,
  `RendererModule` and `createDefaultEffect`). `TextureSelect`'s `loadTexture` and `onChange` use
  `Texture`, and `RendererMaterialPatch` types `texture` as `Texture | null` and
  `reflectionAtlas` as `BaseTexture | null`. A resolver that returns a Babylon `Texture` needs no
  change; one typed to return something else must now return a `Texture`.
- **`ValueField` has two prop shapes.** `CurveValueFieldProps` (the default, `curve` unset or
  `true`) calls `onChange` with a `ScalarGenerator`; `ConstantValueFieldProps` (`curve: false`)
  calls it with a `ValueGenerator`. Code that passed `curve={false}` and expected a curve back no
  longer type-checks.

### Added

- A **Render face** field (Both, Front, Back) for mesh systems, editing the library's new
  `renderFace`.
- **`createEditorSession`** and the `EditorSession` interface, in a new
  `babylon.quarks-editor/session` entry: the scene, camera, gizmos, history, scene entries, assets,
  prefab mode and project save/load without React. The host passes only the view callbacks it
  needs; none runs after `dispose()`, which also drops a project load or an import still in
  flight. `EffectEditorHost` is now a view over a session. The session has its own entry because
  it builds the viewport (grid, gizmos, markers), which the UI-free `.` entry does not load.
- **`createEngine`** on `EffectEditorHostProps` (and `Show()`), to draw with a WebGPU or other
  engine instead of the default WebGL `Engine`. It may return a promise, so a `WebGPUEngine` can
  finish `initAsync()` first.
- Exported types that public signatures already used: `AssetLoadProgress`, `EffectAsset`,
  `AssetDragPayload`, `SceneEntry`, `TimelineRow` (`TimelineGroupRow | TimelineSystemRow`),
  `AnyGenerator`, `ModuleProps`, `ConstantValueFieldProps` and `CurveValueFieldProps`, and
  `EditorProject` from `./react`.
- TSDoc on every public export. `npm run docs:check` now builds the editor's API docs and fails on
  an undocumented export or a broken link.

### Fixed

- A mesh from geometry without indices (a preset or a loaded GLB) no longer leaves the system
  with no index buffer: it gets sequential indices, so it draws and exports. A mesh without UVs or
  normals gets the library's fallback ones instead of keeping the previous mesh's.
- Randomize Direction's angle no longer offers a curve. The angle is sampled once per particle,
  so a curve could not apply, and a curve loaded from JSON shows as its starting value.
- `EffectEditorHost` under React StrictMode, or remounted, no longer lets the first mount's project
  load fill the live editor with entries from a disposed scene.
- The transport's play resumes what pause froze and no longer replays effects or bursts that had
  already finished (it uses the library's new `resume()`, now that `play()` replays a finished
  system).
- A node deleted by an undo while selected hands the selection back to its effect's root on the
  next render. The host only checked when the selection or the session changed, so the inspector
  and timeline could keep showing the deleted node.

### Internal

- The asset import checks every field it reads from an effect file, with no `any`.
- The React panels follow the React Compiler's rules (eslint-plugin-react-hooks 7): no ref
  written during render, and state that follows a prop is adjusted during render instead of in an
  effect, which saves a render each time.
- `EffectEditorHost` is split into a session and panel components under `src/react/host/`, and
  every `as never` cast is gone. The session and the host have their own tests, and the React
  code has a coverage floor.

## [0.27.1] — 2026-10-23 (not published)

### Changed

- **Peer ranges:** `@babylonjs/core` and `@babylonjs/materials` are `^9.0.0` instead of
  `>=9.0.0` (no Babylon 10 exists yet, so no install that worked stops working). `babylon.quarks` stays `~0.27.0`: the editor follows the library's minor line, and
  the release check now enforces it.
- The `exports` map lists `types` first and exports `./package.json`. The README says the package
  is ES modules only.

## [0.27.0] — 2026-10-23

A 0.27.0 dated 2026-10-21 was prepared but never published; its entries are folded in here.

### Added

- Main module: "Warm-up time", shown while Prewarm is on, the seconds of the cycle simulated
  before the first frame (`prewarmTime`; 0 warms up a whole cycle).
- **The Renderer module reaches the 0.25–0.26 texture features.** Map layout (UV channel,
  tiling, offset, scroll), Flip, a Gradient map section (ramp and channel), an Erosion section
  (mask with its own layout, softness, edge width and colour) and a UV distortion section (noise
  with its layout, strength). The ramp, mask and noise are picked the way the texture is: from
  the host's presets, a URL or a file.
- Renderer: a swept trail's side axis. A host geometry
  (`GeometryOption`, `resolveGeometry`) may carry a second UV set, `uvs2`, which mesh particles
  read on UV channel 1; the demo's glTF loader passes `TEXCOORD_1` through.
- Main: Scaling mode for world-space systems (shape only, or the hierarchy's motion too).
- Texture Sheet Animation: time mode (lifetime or FPS), FPS, loop or hold, random frame, cycles,
  frame count and a random start frame.
- Attractor module: a point gravity (`GravityForce`) with its centre and strength.
- Emitter shape wireframes for the Box and Edge shapes: the box outline with its +Z emit
  direction, and the edge line with its +Y emit direction.
- `TextureSelect` and `TextureUVField` components, exported from `babylon.quarks-editor/react`.
- Renderer module, trails: "Tessellation" and "Curve tension".

### Changed

- Renderer, trails: "Texture mode" (stretch, distribute per segment, tile, repeat per segment),
  "Texture scale", "Min vertex distance" and "Trail time", each left unset at its default so the
  JSON stays sparse. The "Head width scale" row is gone: it wrote a `headWidthScale` field no
  runtime read (the head's width comes from the Width over Trail module).
- **`TimelinePanelProps` and `TransportBarProps` take `RefObject<HTMLElement | null>` refs**, the
  type `useRef<HTMLElement>(null)` returns, now that the editor compiles with `strict`. Code that
  passed the old type still compiles.

### Fixed

- An imported effect whose images were inlined from the picked files is saved with those inlined
  images; `serializeEffect` writes a texture's source path only while the texture still shows the
  image it was loaded with, and an inlined image has no path. A test covers import → scene → save.
- **Saving lost mesh nodes and texture settings.** The editor now saves through `serializeEffect`:
  mesh nodes keep their geometry (so mesh surface emitters still emit after a save and reload),
  and textures keep their wrap, sampling, repeat, offset and rotation. Textures with no url a file
  can point at are reported instead of written as an empty entry.
- The yellow hover ring stayed on the ground after the hovered effect was removed from the scene.
- **Node ESM and webpack 5 could not import the package.** `dist` was compiled with relative and
  `@babylonjs` deep imports that had no file extension. Every import now ends in `.js`.
- The `babylon.quarks` peer range was `>=0.17.0`, but the editor needs current APIs (beam mode,
  rim fade, culling and sort settings). It is now `~0.27.0`.

### Internal

- Jest tests now cover the whole editor core (`src/core`): systems, material, timeline, scrub,
  playback and transport, groups, collision, effect tree, assets and asset tree, scene entries,
  gallery layout, playback, markers and picker, emitter shape wireframes, texture export and the
  IndexedDB project store. The coverage threshold for the editor is raised to match.
- Editor tests resolve `babylon.quarks` to its sources, so they pick up library changes made in
  the same branch without rebuilding it.
- React modules are tested in jsdom through the DOM, and the whole `EffectEditor` is mounted in
  every render mode.
- The README leads with `QuarksEffectEditor.Show`, lists every peer and every module, and the
  `EffectEditor` snippet carries all of its props.

## [0.26.0] — 2026-10-21

### Added

- Renderer module: rim mode "Fade (faces fade, edges stay)".

## [0.25.0] — 2026-10-20

### Added

- Renderer module: "Beam (end set in code)" render mode. The beam's end is a runtime property
  (`ParticleSystem.beamEnd`), so in the editor a beam has no length and draws nothing.

## [0.24.1] — 2026-10-20

### Fixed

- With Babylon 9.31 the viewport lost its ground grid (the whole plane drew in flat grey) and the
  gizmos, viewport selection and drop-to-place stopped responding: 9.31's grid needs `linesOnly`
  for what opacity below 1 used to do, and `scene.pick` now needs `@babylonjs/core/Culling/ray`
  imported for its side effect, which the editor now does.

## [0.24.0] — 2026-10-20

### Added

- Main module: "Playback speed", "Fixed seed" (the system's random seed, for an effect that plays
  out identically every time) and "Off screen" (the system's culling mode: always simulate, pause,
  pause and catch up). Renderer module: "Rendering group", "Apply fog", "Sort mode" and "Limit
  screen size" (min / max particle size as fractions of the viewport). Shape module: "Align to
  direction". Noise module: "Scroll speed" and "Remap" (with its curve). Velocity module: "Orbital
  offset" and "Radial". Sub Emitters module: "Inherit color / size / rotation / lifetime".
- The editor now reaches everything the runtime can do. Shape module: Box (with emit from
  volume / shell / edges) and Edge shapes. Main module: "Blend between two" start colour
  (`ColorRange`) and "3D (axis + angle)" start rotation (`AxisAngleGenerator`). New modules:
  "Rotation over Lifetime (3D)" for mesh particles (axis + angle, per axis, random) and
  "Sequences" (`ApplySequences`: sequences read from an image's opaque pixels, with time window,
  scale and position). Renderer module: "Layer mask", "Max particles", billboard "Pivot", the
  trail flags (record in world space, UV from head, color from particle, die with particle, head
  width scale) and, for meshes, an environment-map atlas picked from the host's textures with its
  reflection level.
- "Random between two" fields label their min and max inputs. Export and Save warn when the
  effect references `blob:` textures, which do not survive a reload.

## [0.23.0] — 2026-10-18

### Added

- The projects page shows the host's `backLink` (the same one the editor viewport shows), so a
  workspace embedded in a site can be left for the hosting page without the browser's back button.

### Changed

- Version aligned with babylon.quarks 0.23.0, whose simulation now runs on store columns; the
  editor's preview and gallery get the same speed-up with no editor changes.

## [0.22.0] — 2026-10-17

### Added

- Renderer module: a "Lighting" selector for mesh particles (`fixed` / `unlit` / `scene`) and
  rim (Fresnel) controls — colour, power, strength, add or mix.
- Width over Trail module: an "Absolute width" checkbox for `WidthOverLength`'s `absolute`
  flag (the curve as world-unit widths, the pre-0.22 reading).

## [0.21.0] — 2026-10-16

### Changed

- Asset folder import inlines external textures and geometries through
  `QuarksLoader.resolveLinkedResources` and a File-backed `QuarksResourceResolver`, matching the
  runtime loader path instead of a private `resolveExternalGeometries` helper.

## [0.20.0] — 2026-10-16

### Added

- **Projects**: a start page lists the projects saved in IndexedDB (new, rename, duplicate,
  delete), with storage usage and a "make storage persistent" button. `ProjectStore` with an
  `IndexedDbProjectStore` default keeps each texture once per project by content hash. The scene
  is saved explicitly (Save / Ctrl+S, `*` while unsaved), and assets are written as they change.
- **Scene and Assets panels**: the Scene panel lists only the effects placed in the viewport
  (show/hide, solo, delete, "Save as new asset…"), and the Assets drawer holds the library.
- **Prefab mode**: open an asset to edit it on its own, with the scene set aside. Double-clicking
  another asset swaps it in place, asking Save / Don't save / Cancel when there are unsaved edits.
- **Effect tree** in the Scene and prefab panels: each effect unfolds into its group/emitter tree,
  and clicking a node selects it for the inspector and gizmo, sub-emitters included, without
  opening the timeline.

### Changed

- Selecting a node no longer stalls the viewport: the inspector renders after the selection
  instead of in the same frame, cutting main-thread blocking per switch from ~50 ms to ~15–19 ms.

### Fixed

- The camera renders only above the floating Assets drawer, so a focused effect or an opened
  prefab is centred where it can be seen.
- Selection rings rendered nothing under Vite's dev server: the color shaders they use are now
  registered up front instead of being fetched at runtime.

## [0.17.9] — 2026-07-14

### Added

- **Effect gallery** — catalog panel with folder import, virtualized tree, drag-and-drop into
  the viewport, and multi-effect scene layout.
- **Preview set vs focus** — checkbox / Ctrl+click adds effects to stage preview; click selects
  one effect for the inspector and timeline (Unity-style).
- **Stage vs focus playback** — stage Play/Pause drives all preview effects; timeline
  playhead/scrub/restart apply only to the focused effect. One-shot focus parks at the end
  without stopping looping previews.
- `core/playback.ts` — decoupled `stagePlaying`, per-root `focusElapsed`, and `focusFinished`
  state.
- `scrubFocusTo()` — scrubs only the focused binding via `system.update()` without advancing
  other previews through the shared renderer.
- Gallery scene helpers — drop marker, selection marker, emitter-shape wireframes, camera
  focus on select.
- **Inspector tooltips** — info icons on module titles and field labels with English
  descriptions (`inspectorHints.ts`); themed portal tooltips (`Tooltip` / `InspectorInfoIcon`).
- `pickGalleryJsonFiles()` — native folder picker via File System Access API when available.
- `MessageDialog`, Heroicons-based toolbar/gallery icons, `@tanstack/react-virtual` for the
  gallery list.

### Changed

- `EffectEditorHost` — gallery state, preview set, transport counter, render loop wired to
  the new playback model.
- `TimelinePanel` — stage transport controls, focus-only restart/scrub, catalog-only disabled
  state with drop hint.
- `galleryPlayback` — `play()` on all systems in preview entries (including sub-emitters).
- `binding.restart()` — also calls `play()` on sub-emitter systems.
- `RendererModule` — material metadata display and patch helpers; timeline span uses duration
  only (no particle-life tail).
- Burst editor rows in Emission module use shared `Row` layout with tooltips.

### Fixed

- Finishing a one-shot **focused** effect no longer pauses looping effects in the preview set.
- `pickGalleryFiles.ts` — TypeScript typing for directory `entries()` without invalid
  `extends FileSystemDirectoryHandle` override.

### Related: Unity exporter 0.2.0

- Batch **Export Folder of Effects to JSON** pairs with the editor gallery folder import
  (export a tree of prefabs in Unity → import the folder in the effect editor catalog).

## [0.17.7] — 2026-07-09

### Added

- First npm release. Shuriken-style effect editor for `babylon.quarks`: headless edit-model
  core (`.` export) plus an embeddable React UI (`./react` export) — hierarchy panel, stacked
  module inspector, undo/redo, JSON import/export round-tripping through `QuarksLoader`.
