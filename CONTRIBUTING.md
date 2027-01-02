# Contributing to babylon.quarks

Thanks for your interest in improving `babylon.quarks`! Issues, bug reports, demos and pull
requests are all welcome.

## Repository layout

- `packages/babylon.quarks` — the publishable npm package (source, tests, build config).
- `packages/babylon.quarks-editor` — the in-house Shuriken-style effect editor (headless core +
  React UI); see its own README for install/usage.
- `packages/quarks.core` — the underlying particle simulation engine.
- `tools/unity-quarks-exporter` — a Unity Editor tool that exports Shuriken effects to Quarks
  JSON, built into a `.unitypackage` via `npm run build:unitypackage`.
- `examples` — Vite app with the demo gallery, effect editor page (`editor.html`), benchmark page
  and API docs entry; deployed to GitHub Pages.
- `starters/vite` — a standalone Vite project with one effect, opened on StackBlitz from the READMEs;
  `npm run typecheck` compiles it against the workspace build, as long as the folder has no
  `node_modules` of its own: delete it after trying the starter with `npm install`.
- `scripts` — repo tooling (preview capture, tarball checks, Unity package build).
- `ROADMAP.md` — planned work; a good place to find something to pick up.

## Getting started

Requirements: Node.js 22.20 or later, or 24.12 or later; npm >= 10. CI runs the version in `.nvmrc`.

`package.json` overrides two dependencies of the test toolchain whose own ranges still pull in
deprecated packages: `test-exclude` (through Jest's coverage) gets a current `glob`, and
`jest-environment-jsdom` gets a jsdom that no longer needs `whatwg-encoding`. Jest supports both.
Drop an override once Jest's own range moves past it.

```bash
npm install
npm run build        # build the package (ESM + CJS + UMD + types)
npm run build:editor  # build the babylon.quarks-editor package
npm run dev          # start the examples app at http://localhost:3010 (open editor.html for the effect editor)
```

Building the Unity exporter's `.unitypackage` is separate and only needed when touching
`tools/unity-quarks-exporter`: `npm run build:unitypackage`.

The exporter's tests need no Unity: `npm run test:exporter` compiles its scripts under the
[.NET SDK](https://dotnet.microsoft.com/download) (8 or later) against stand-ins for the Unity API
in `tools/unity-quarks-exporter/Tests~/Stubs`, exports the effects in `Tests~/Fixtures.cs` and
compares them with the golden files in `Tests~/golden`. After a change to what the exporter writes,
`npm run test:exporter -- --update` rewrites the golden files; review their diff, since the
`babylon.quarks` suite loads them with a strict `QuarksLoader` and checks what they carry. A Unity
API the exporter starts using needs a stand-in with Unity's exact signature (C# 8, as Unity 2020.3
compiles); the scripts are also compiled against .NET Standard 2.0, the library Unity gives them.
`npm run check` does not run these tests, since it needs no .NET SDK; run `npm run test:exporter`
yourself after touching `tools/unity-quarks-exporter` (CI runs it on every pull request).

The examples app aliases `babylon.quarks` to the package **source** (`src/index.ts`), so
changes to the library show up in demos without rebuilding.

## Quality checks

Run the full suite before opening a PR:

```bash
npm run check        # format, lint, build, API reports, API docs, typecheck, tests with coverage gate, smoothness sweep, examples build, tarball check
```

Individual pieces:

```bash
npm run test                                   # jest suites: quarks.core, babylon.quarks, babylon.quarks-editor
npm run typecheck                              # tsc over sources, tests, the examples and the starter (jest only transpiles them; needs `npm run build`)
npm run test:coverage                          # the same suites with the coverage gate (what CI runs)
npm run docs                                   # TypeDoc API docs
npm run docs:check                             # renders the API docs of quarks.core and babylon.quarks; fails on a missing TSDoc or broken {@link} (CI runs it)
npm run check:demos                            # every demo in headless Chromium, fails on errors, an empty canvas or a missing gallery preview
npm run validate:shaders                       # every shader variant, GLSL and WGSL, and the compute kernels, through a real compiler (CI runs it)
npm run validate:gpu                           # effects simulated on the CPU and in compute shaders, compared by what they draw (CI runs it)
npm run check:allocations                      # what a steady frame allocates, per render mode and behavior; nothing per particle (CI runs it)
npm run check:pack                             # tarball contents, a consumer project importing and bundling them, and each bundle's gzipped size budget (scripts/size-budget.json)
```

CI also runs the build, typecheck, tests and shader compile against the lowest Babylon.js release
the `@babylonjs/core` peer range admits and against the latest one. To do the same locally, run
`node scripts/use-babylon.mjs lowest` (or `latest`, or a version) and the checks; the script
rewrites the package files and the lockfile, so restore them with `git checkout` afterwards. When a
change needs a newer Babylon.js, raise the peer ranges of babylon.quarks and the editor with it.

`check:demos`, `validate:shaders` and `validate:gpu` need the examples served on port 3010
(`npm run dev -w examples`, or `npm run build:examples && npm run preview -w examples` for what CI
runs) and a Chromium: Playwright's own (`npx playwright install chromium`) or one named in
`CHROMIUM_PATH`. `validate:shaders` needs no GPU: Chromium's software adapter compiles GLSL and WGSL
like any other, which is how CI runs it (`--lang=glsl`, `--lang=wgsl` or `--lang=compute` compiles one
language). `check:demos --webgpu` also opens every demo under WebGPU, on the machine's own GPU, and fails
without one: software adapters crash on texture uploads. `check:demos --shard=1/2` opens every other
demo, which is how CI splits them over two machines.

Two checks guard the simulation in compute shaders (`simulationTarget: 'gpu'`). Both take WebGPU, as
`check:demos --webgpu` does, which Playwright's own Chromium does not have on Windows: name an
installed browser there, as in `CHROMIUM_CHANNEL=msedge npm run validate:gpu`.

- `validate:shaders` compiles the kernels (`--lang=compute`). A kernel is written from a system's
  settings, so `examples/src/shaderValidate.ts` sets up systems that together have all the code there
  is: each behavior alone and with all the others, each shape, each kind of generator, each render
  setup. A stock behavior or shape that no system there has fails the check. Add a form of a behavior
  or a shape that writes other code to the lists in that file. The WGSL an author gives a class of his
  own is among them too (`examples/src/gpuCustomCode.ts`), and is compiled once with a mistake in it:
  the system has to name the class, which it reads from what Babylon reports.
- `validate:gpu` plays the effects of `examples/src/gpuParityCases.ts` on the CPU and on the GPU at
  once and compares what each would draw, in which order too where a case has a `sortMode`. A change to
  what a behavior, a shape or a render mode does goes into both simulations, with a case there. Run it
  on a real GPU, and with `--software` on Chromium's software adapter, as CI does, whose trigonometry
  is coarser; every case holds on both, but for those marked `precise`, which are left out there: they
  need a finer sine than WGSL promises.
  The software run draws only the frames it compares, and takes some five minutes. Since that adapter
  changes with the browser, up to 5% of its cases may be a little further off than allowed without
  failing it; they are listed. A case that is far off or does not end fails either run, as does an
  error on the page or on the GPU.
  `--only=text` plays the cases whose name has the text in it. The Jest tests hold the kernels to the
  CPU's numbers closer than either, running them in JavaScript
  (`packages/babylon.quarks/test/gpuTestUtils.ts`), alone and on what the engine hands them
  (`gpuKernelsInEngine.test.ts`).

Jest transpiles TypeScript without checking types (`isolatedModules` in each package's
`tsconfig.test.json`), which keeps the suites fast; `npm run typecheck` is where type errors in
sources and tests fail. Run it after `npm run build`, since tests import the built packages' types.

Tests live in each package's `test/` folder. `npm run test:coverage` enforces a coverage floor per
package, set in the root `jest.config.json` under `coverageThreshold`. The floors are a ratchet: they
sit one point under what the suites reach today, since random paths move coverage a little. A change
may not lower them, and a PR that raises coverage raises the matching floor. Every file under each
package's sources counts, whether a test loads it or not, so a new untested module lowers the
number. The editor has two floors: `src/core` (the headless edit model) and `src/react` (the
components, driven through jsdom in `test/react`), whose floor is lower and rises as components gain
tests. The gate needs the full suite: run on a subset of tests it fails
for the packages that subset does not reach. New runtime code needs tests.

Formatting is Prettier: `npm run format` writes it and `npm run format:check`, part of
`npm run check` and CI, fails on a file it would change. Code has a 4-space indent and single
quotes; Markdown lists indent 2 spaces, and code blocks in Markdown are left as written.

`npm run lint` runs ESLint (`eslint.config.mjs`, typescript-eslint's recommended rules and React's
hook rules for the editor) and is part of `npm run check` and CI. It allows no warnings, and an
explicit `any` is an error: JSON from a file is `unknown` and narrowed as it is read, and a test
reaches a private member with `obj['member']` (or the helpers in `test/internals.ts`) instead of a
cast where it can. An `eslint-disable` comment names its rule and says why. The three packages and the examples
compile with `strict: true`.

Everything `babylon.quarks` exports carries TSDoc, the simulation core it re-exports from
`quarks.core` included: `npm run docs:check`, part of `npm run check` and CI, runs TypeDoc over both
packages and fails on an exported class, function, type, member or accessor without a comment, and on
a `{@link}` that does not resolve. A member that is public in TypeScript only so other files of the
package can reach it is tagged `@internal`, which keeps it out of the docs and out of the contract;
users should not rely on it.

The public API of every published entry point is recorded in `packages/<package>/api/*.api.md`,
written by API Extractor from the built declarations. `npm run api:check`, part of `npm run check`
and CI, fails when the build's API differs from the committed report, so every change to the
public surface shows in review as a diff of the report. After an intended change, run
`npm run build && npm run build:editor && npm run api` and commit the reports with it. A type the
API reaches but no entry point exports is listed in the report as `ae-forgotten-export`; export
it, or keep it out of the public signature. The reports list `@internal` members too, marked as
such, so a change to one also needs `npm run api`; they are still no promise to users.

One exception is accepted on purpose: quarks.core's own math (`Vector2`, `Vector3`, `Vector4`,
`Quaternion`, `Matrix3`, `Matrix4`) is internal, and shows as `ae-forgotten-export` where the
extension contract reaches it (particle state, the `gen*` methods of generators, scratch members of
behaviors). Public inputs take the structural types in `quarks.core/src/Like.ts` (`Vector3Like`,
`Color4Like` and the rest), never the math classes, and `test/coreReexports.test.ts` keeps the math
out of `babylon.quarks`' exports.

## Commit and PR conventions

- Commit messages follow the conventional prefix style used in the history:
  `feat:`, `fix:`, `perf:`, `test:`, `docs:`, `chore:`, `ci:`, `refactor:`.
- Keep PRs focused on one topic. Describe what changed and how it was validated.
- If your change affects the package (not just demos), add an entry to
  `packages/babylon.quarks/CHANGELOG.md` under the upcoming version.

## Adding a demo

1. Create a module in `examples/src/demos/` whose `init(ctx)` builds the demo and returns its
   `update(delta)` and, when it needs clean-up, `dispose()` (`DemoRun` in `examples/src/types.ts`).
   Keep the demo's state in that closure, add systems with `ctx.add` (or a whole effect with
   `ctx.addEffect`), name what a feature demo compares with `addCaption` (a title and the setting
   as code) or `addLabel` (`shared/labels.ts`), and offer switches with `ctx.controls`. A feature
   demo with several topics builds each under its own node and shows them as a bar of numbered
   tabs over the scene with `showTopics` (`shared/topics.ts`; digits and Up/Down switch them, and
   `#Key/Topic` opens a demo on a topic). Draw with the base texture set and the Kenney set
   (`baseTexture` and `kenneyTexture` in `shared/textures.ts`, greyscale sheets and shapes tinted by
   the particles' colour, made outside this repository, most of them from Kenney's CC0 particle
   packs) and stand the demo on `addGround` (`shared/stage.ts`, a floor fading into a sky), mid-dark so additive
   light and alpha-blended smoke both read. Time comes only from `update`'s `delta`: it pauses,
   slows down and steps with the viewer. `shared/timing.ts` replays one-shot effects.
2. Register it in `examples/src/demoManifest.ts`: its section (`showcase` for a finished effect,
   `features` for a demo of one part of the library), category, description (the viewer's panel
   shows it), tags and `captureAt`, the second of the demo's time its preview shows.
3. Run `npm run dev`, verify it works, then capture the gallery preview:
   `npm run capture:previews -- --only=YourDemo` (requires the dev server running; `CHROMIUM_PATH`
   as above). The gallery shows `examples/public/previews/<key>.png`.
4. Run `npm run docs:demos`: it writes the demo tables and counts of the READMEs and the landing
   page from the manifest; CI fails when they are out of date.

The effect files the Loading Effects demo loads, `examples/public/effects/*.json`, are written from
`examples/src/shared/sampleEffects.ts` by `npx tsx scripts/write-sample-effects.mts`, with the
library built; run it after changing a sample effect.

`npm run check:demos` opens every demo and fails on a page or console error, a demo whose `init`
does not finish, one that never has a particle alive or leaves the canvas empty, and one without
its preview.

## Landing page

The site's front page is `examples/index.html`, styled by `examples/src/landing/landing.css` and
driven by `examples/src/landing/main.ts`. Its live stage (`landing/heroStage.ts`) runs on the
library itself: WebGPU when the browser has a hardware adapter, WebGL otherwise (`?engine=webgl`
or `?engine=webgpu` force one), and it renders only while on screen. The stage's tabs load the
landing-only vortex (`landing/vortex.ts`) or a demo module from `examples/src/demos/`.

Its still images, the stage poster shown before the stage starts (and to visitors who prefer
reduced motion) and the editor screenshot, are captured with `npm run capture:previews -- --landing`
into `examples/public/landing/`. Recapture them when the vortex or the editor changes visibly.
`npm run check:demos` also opens the landing page and fails if the stage does not start or the
gallery misses a demo.

## Authoring guide screenshots

The screenshots in `docs/AUTHORING.md` are captured from the editor with `npm run capture:guide`
into `docs/images/authoring/`, with the examples served (`npm run dev`, or set
`EXAMPLES_BASE_URL` to a preview of the built site; `CHROMIUM_PATH` as above). The script makes a
new project and opens the modules the guide shows. Recapture them when those modules change
visibly.

## Releases (maintainers)

1. `npm run check` from the repo root.
2. Update `packages/babylon.quarks/CHANGELOG.md` and bump the version in
   `packages/babylon.quarks/package.json` (`quarks.core` takes the same version). If the
   editor changed too, do the same for `packages/babylon.quarks-editor/CHANGELOG.md` and
   `package.json`.
   - **The editor's peer follows the library.** The editor imports the library's newest API, so
     its peer dependency on `babylon.quarks` is the library's own minor line, `~X.Y.0`, or the
     prerelease itself (`~1.0.0-rc.2`); when the library moves to a new minor or a new
     prerelease, move the peer with it and publish the editor in the same release.
     `npm run check:pack` fails when the peer is out of step.
   - **The editor keeps its own 0.x line**, versioned by what a project that depends on it with
     `^0.Y.0` would get. On 0.x, `^` takes patches only, so a patch reaches every such project on
     its next install and must not be able to break one:

     | The editor's change                                       | Its version                           |
     | --------------------------------------------------------- | ------------------------------------- |
     | Fixes only, the peer range unchanged                      | patch (0.31.0 → 0.31.1)               |
     | The peer range widened (it accepts more library versions) | patch                                 |
     | New features                                              | minor (0.31 → 0.32)                   |
     | The peer range narrowed (it needs a newer library)        | minor                                 |
     | A breaking change to its own API                          | minor (on 0.x the minor is the major) |

     A narrower peer is a minor even with no code change: a project still on the older library
     would take it as a patch and fail to install (npm's peer conflict). So the editor of
     babylon.quarks 1.0.0-rc.2 is 0.32.0, and the editor of 1.0.0 (`~1.0.0` leaves the release
     candidates out) is a new minor too. The editor takes semver's 1.0.0 once its own API is
     settled; npm cannot republish a version, so any change at all is a new one.

   - **The Unity exporter takes every version.** Set the library's version in
     `tools/unity-quarks-exporter/package.json` and `ExporterInfo.Version`
     (`tools/unity-quarks-exporter/Editor/ExporterInfo.cs`), and add a
     `tools/unity-quarks-exporter/CHANGELOG.md` entry. `npm run check:pack` fails when they differ.
   - **The starter follows the release:** `starters/vite/package.json` depends on
     `babylon.quarks@next` while the release is a prerelease and on `^<major>.0.0` once it is
     not.
3. Check WebGPU on real hardware: `npm run check:demos -- --webgpu` on a machine with a GPU
   (headless software adapters cannot run it), as STABILITY.md promises. Open the built site for it,
   as CI does, not the dev server: what goes wrong in the bundle shows only there.
4. Verify the tarballs: `npm run check:pack` (validates both `babylon.quarks` and
   `babylon.quarks-editor`).
5. Publish a GitHub release — the `publish.yml` workflow publishes both `babylon.quarks` and
   `babylon.quarks-editor` to npm via trusted publishing (OIDC). It can also be run manually
   from the Actions tab. When babylon.quarks is a prerelease (`1.0.0-rc.1`), both go out on the
   `next` dist-tag, so `latest` stays on the last release; mark the GitHub release as a
   pre-release too.

## Questions

Open an [issue](https://github.com/Soullnik/babylon.quarks-standalone/issues) or start a
thread on the [Babylon.js forum](https://forum.babylonjs.com/).
