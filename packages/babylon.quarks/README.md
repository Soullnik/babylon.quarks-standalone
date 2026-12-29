# babylon.quarks

[![npm version](https://img.shields.io/npm/v/babylon.quarks)](https://www.npmjs.com/package/babylon.quarks)
[![CI](https://github.com/Soullnik/babylon.quarks-standalone/actions/workflows/ci.yml/badge.svg)](https://github.com/Soullnik/babylon.quarks-standalone/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/Soullnik/babylon.quarks-standalone/blob/main/LICENSE)

High-performance particle system for [Babylon.js](https://www.babylonjs.com/). Built on `quarks.core` (historically derived from [quarks.art](https://quarks.art/) / three.quarks).

[**Live demos**](https://soullnik.github.io/babylon.quarks-standalone/)

<!-- demos:table -->

|                                                                                                                                                                                                                         |                                                                                                                                                                                                                                  |                                                                                                                                                                                                                   |                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [![Black Hole](https://raw.githubusercontent.com/Soullnik/babylon.quarks-standalone/main/examples/public/previews/black-hole.png)](https://soullnik.github.io/babylon.quarks-standalone/babylonDemo.html#BlackHoleDemo) | [![Electric Ball](https://raw.githubusercontent.com/Soullnik/babylon.quarks-standalone/main/examples/public/previews/electric-ball.png)](https://soullnik.github.io/babylon.quarks-standalone/babylonDemo.html#ElectricBallDemo) | [![Level-Up](https://raw.githubusercontent.com/Soullnik/babylon.quarks-standalone/main/examples/public/previews/level-up.png)](https://soullnik.github.io/babylon.quarks-standalone/babylonDemo.html#LevelUpDemo) | [![GPU Simulation](https://raw.githubusercontent.com/Soullnik/babylon.quarks-standalone/main/examples/public/previews/gpu-simulation.png)](https://soullnik.github.io/babylon.quarks-standalone/babylonDemo.html#GpuSimulationDemo) |

<!-- /demos:table -->

## Features

- **Batched rendering** — heterogeneous particle systems share draw calls via `BatchedRenderer`.
- **Render modes** — billboard, vertical/horizontal billboard, stretched billboard, mesh particles, **trails** and **beams** (not available in Babylon's built-in particle systems).
- **Sub-emitters** and a rich set of composable behaviors (color/size/speed over life, noise turbulence, forces, attractors, collision, and more from `quarks.core`).
- **Texture effects** — per-texture UV layout (UV channel, tiling, offset, scroll), texture masks, gradient maps, alpha erosion, UV distortion, per-particle parameters from Custom Data, flip, texture tile animation with blending, soft particles, custom blend functions, rim lighting on mesh particles, smoothed trails with curve tension.
- **Trails** — texture modes (stretch, tile, per segment) with a texture scale, a minimum vertex distance and a lifetime (Unity's TrailRenderer settings), swept weapon trails along an emitter axis, world-space recording behind a moving emitter, and `clearTrails()` for teleports.
- **Scene integration** — render order and rendering groups, layer masks, fog, bounds and frustum culling with Unity's culling modes, sort modes, screen-size limits, a camera offset, an `EffectPool` that plays one-shot effects without allocating, and a `SharedEffect` that plays one effect in many places with the systems of one.
- **Visual authoring** — design effects in our own [effect editor](https://soullnik.github.io/babylon.quarks-standalone/editor.html) or export them from Unity, then load with `QuarksLoader` (quarks.art-exported JSON also works — same format).
- **Open effect format** — documented JSON with a [JSON Schema](https://github.com/Soullnik/babylon.quarks-standalone/blob/main/docs/FORMAT.md#schema); files from three.quarks and older releases load, upgraded as they are read.
- **GPU simulation** — on WebGPU a system can run in compute shaders, with hundreds of thousands of particles and the same behaviors; see [GPU simulation](#gpu-simulation).
- **Adaptive performance** — optional frame-budget quality scaling built into `BatchedRenderer`.
- **Garbage-free frames** — a steady frame allocates nothing per particle, in every render mode and with every behavior, checked in CI. The bundle is about 165 kB gzipped, with a size budget in CI.
- **WebGL and WebGPU** — runs on both Babylon engines with native GLSL and WGSL shaders; nothing is transpiled or downloaded at run time.

## Install

```bash
npm install babylon.quarks @babylonjs/core
```

Peer dependency: `@babylonjs/core` 9.24 or later in 9.x. CI builds, tests and compiles every
shader against 9.24.0 and against the latest release. The package ships ES module and CommonJS builds;
`@babylonjs/core` is ES modules only, so `require('babylon.quarks')` needs a Node that can
`require` ES modules (20.19 or 22.12 and later). Bundlers and `import` work everywhere.

### Browsers

quarks draws with WebGL2, or with WebGPU where the browser has it (see [WebGPU](#webgpu)): current
Chrome, Edge, Firefox and Safari (15 and later) all have WebGL2. WebGL1, which Babylon.js falls back
to where WebGL2 is missing, is not supported or tested. CI compiles
every shader variant in Chromium, in GLSL on WebGL2 and in WGSL on WebGPU, and opens every demo in
Chromium on WebGL2.

## Quick start

```ts
import {Constants} from '@babylonjs/core/Engines/constants';
import {
    BatchedRenderer,
    ParticleSystem,
    PointEmitter,
    RenderMode,
    ConstantValue,
    IntervalValue,
    ConstantColor,
} from 'babylon.quarks';
import {Color4} from '@babylonjs/core/Maths/math.color';

// One renderer per scene; it batches all systems added to it.
const batchRenderer = new BatchedRenderer('particles', scene);

const system = new ParticleSystem({
    scene,
    duration: 5,
    looping: true,
    startLife: new IntervalValue(4, 5),
    startSpeed: new ConstantValue(1),
    startSize: new IntervalValue(1, 2),
    startColor: new ConstantColor(new Color4(1, 1, 1, 1)),
    emissionOverTime: new ConstantValue(20),
    shape: new PointEmitter(),
    renderMode: RenderMode.BillBoard,
    texture: myParticleTexture,
    transparent: true,
    blendMode: Constants.ALPHA_COMBINE,
});
batchRenderer.addSystem(system);

// Advance the simulation every frame:
scene.onBeforeRenderObservable.add(() => {
    batchRenderer.update(scene.getEngine().getDeltaTime() / 1000);
});
```

## Start from a template

[`starters/vite`](https://github.com/Soullnik/babylon.quarks-standalone/tree/main/starters/vite) is
a Vite + TypeScript project with one effect in a Babylon.js scene.
[Open it in StackBlitz](https://stackblitz.com/github/Soullnik/babylon.quarks-standalone/tree/main/starters/vite?file=src%2Fmain.ts)
to edit it in the browser, or copy the folder and run `npm install && npm run dev`.

## Use in the Babylon.js Playground

The package ships a UMD bundle (`dist/babylon.quarks.umd.min.js`, exposed as the `BabylonQuarks` global) that can be loaded straight from a CDN — no build step needed. Paste this into the [Playground](https://playground.babylonjs.com/):

```js
var createScene = async function () {
    var scene = new BABYLON.Scene(engine);
    var camera = new BABYLON.ArcRotateCamera('cam', -Math.PI / 2, 1.2, 10, BABYLON.Vector3.Zero(), scene);
    camera.attachControl(canvas, true);

    await BABYLON.Tools.LoadScriptAsync('https://cdn.jsdelivr.net/npm/babylon.quarks/dist/babylon.quarks.umd.min.js');
    const Q = BabylonQuarks;

    const batchRenderer = new Q.BatchedRenderer('particles', scene);
    const system = new Q.ParticleSystem({
        scene,
        duration: 5,
        looping: true,
        startLife: new Q.IntervalValue(2, 3),
        startSpeed: new Q.ConstantValue(2),
        startSize: new Q.IntervalValue(0.5, 1),
        startColor: new Q.ConstantColor(new BABYLON.Color4(1, 0.6, 0.2, 1)),
        emissionOverTime: new Q.ConstantValue(60),
        shape: new Q.ConeEmitter({radius: 0.3, angle: 0.4}),
        renderMode: Q.RenderMode.BillBoard,
        texture: new BABYLON.Texture('textures/flare.png', scene),
        transparent: true,
        blendMode: BABYLON.Constants.ALPHA_ADD,
    });
    batchRenderer.addSystem(system);

    scene.onBeforeRenderObservable.add(() => {
        batchRenderer.update(engine.getDeltaTime() / 1000);
    });

    return scene;
};
```

The same bundle works in any plain `<script>` setup alongside the global `babylon.js` build:

```html
<script src="https://cdn.babylonjs.com/babylon.js"></script>
<script src="https://cdn.jsdelivr.net/npm/babylon.quarks/dist/babylon.quarks.umd.min.js"></script>
```

## WebGPU

The library runs on Babylon's `WebGPUEngine` with its own WGSL shaders: every GLSL shader has a WGSL twin that is picked when the engine is WebGPU, so Babylon never fetches a GLSL-to-WGSL transpiler (glslang/twgsl) for it, and a Content-Security-Policy that blocks `cdn.babylonjs.com` is no obstacle. Everything except engine creation stays the same:

```ts
import {WebGPUEngine} from '@babylonjs/core/Engines/webgpuEngine';
import '@babylonjs/core/Engines/WebGPU/Extensions/index';

const engine = new WebGPUEngine(canvas, {antialias: true});
await engine.initAsync();
// Scene + BatchedRenderer setup is identical to WebGL.
```

Every render mode (billboard, stretched billboard, mesh, trail, beam) and every shader variant (`shaderVariants()`) compiles under a real GLSL and a real WGSL compiler with zero errors, and so does every compute kernel of the [GPU simulation](#gpu-simulation) (`npm run validate:shaders` in the monorepo, run in CI). The [live demos](https://soullnik.github.io/babylon.quarks-standalone/) and the [benchmark page](https://soullnik.github.io/babylon.quarks-standalone/benchmark.html) accept `?engine=webgpu` in the URL to switch engines.

## GPU simulation

On a WebGPU engine a system can be simulated in compute shaders instead of on the CPU, as with
Niagara's Sim Target. It is worth it for many particles in one system: tens of thousands and up,
where the CPU's time per particle starts to show. The effect is built the same way and looks the
same.

```ts
// Every system of the renderer:
batchRenderer.simulationTarget = 'auto';

// Or one system, whatever the renderer says:
const galaxy = new ParticleSystem({
    scene,
    simulationTarget: 'gpu',
    startLife: new ConstantValue(6),
    emissionOverTime: new ConstantValue(50000), // 300,000 alive
    // ...
});
batchRenderer.addSystem(galaxy);
console.log(galaxy.activeSimulationTarget, galaxy.simulationFallbackReasons);
```

- `'cpu'` is the renderer's default. A system that leaves `simulationTarget` unset takes the
  renderer's.
- `'gpu'` runs a system on the GPU if it can run there.
- `'auto'` does so when the system's own rate and bursts give it about 1,000 particles or more at a
  time. It decides when the system starts and again at each `restart()`. Particles that come by
  distance, from `emitParticles()` or from a parent system count as none: tell a system that lives on
  those `'gpu'`.

The target is a choice of the application, not a part of the effect: it is not saved in the effect
JSON, `clone()` copies it, and it can change at any time, which drops the particles alive.

The compute shaders compile when a system first runs, which takes up to a few tenths of a second. A
system that goes on emitting does not hold the page up for that: its particles show once the shaders
have compiled, as far along as if they had been there from the start. A burst could be over by then,
so there the page waits. If compiling takes longer than about a second, the system stands still until
it is done, and a prewarmed one does from the start: its clock and bursts wait, and what
`emitParticles()` or a parent system would give it meanwhile is not emitted. `warmUp()` compiles the
shaders ahead, in the background and with the others, and avoids all of that; once it has resolved,
`activeSimulationTarget` is where the system plays.

Should they not compile at all, the system plays on the CPU, from its start if nothing of it had been
seen. One that `endEmit()`, `clear()` or a set `time` changed meanwhile goes on from there instead,
without the particles of its own emission; what `emitParticles()` had given it since the last
`clear()` is emitted again.

Everything about the system can be edited while it plays, and the particles alive go on with it, with
three exceptions that drop them: a ring buffer that starts or ends (`ringBufferMode` turned on or off,
or `maxParticles` set or cleared with one on), an edit that brings something from the table below,
which moves the system to the CPU, and one that has each particle take more memory when the system is
too large for the device then ([a limit from the device](#what-differs)).

Numbers and curves edited in place cost nothing. A behavior, shape or generator put in the place of
another has the shaders written again, and a kind that was not there before has them compiled, which
the page waits for: the particles stand still meanwhile, or are out of sight if a render setting
changed what is drawn of each. So do numbers that switch something on: a speed of `VelocityOverLife`,
an amount of `Noise` (`positionAmount`, `rotationAmount`) or a `cameraOffset` that leaves 0, and
`fps`, `frameCount` or `rowLength` of `FrameOverLife` going to or from 0, or its `cycles` to or from 1.
Start one you animate from a tiny value instead of 0 to have its shaders from the start.

Babylon's compute classes are imported on demand, so an application on WebGL that is built with code
splitting does not load them. One bundled into a single file has them in it, and with them parts of
Babylon's WebGPU engine, about 60 kB gzipped.

Measured on a desktop with an NVIDIA GPU, one system of small additive billboards with a colour
gradient and as many alive in each, the frames run back to back without waiting for the display
(JavaScript time per frame / the whole frame):

| Particles |              CPU |             GPU | Babylon `GPUParticleSystem` |
| --------: | ---------------: | --------------: | --------------------------: |
|    10,000 |  1.4 ms / 2.5 ms | 0.3 ms / 1.8 ms |             0.2 ms / 1.8 ms |
|   100,000 | 9.8 ms / 11.6 ms | 0.4 ms / 1.8 ms |             0.3 ms / 1.9 ms |
|   300,000 |                — | 0.3 ms / 1.9 ms |             0.2 ms / 1.9 ms |
| 1,000,000 |                — | 0.4 ms / 3.8 ms |             0.2 ms / 3.3 ms |

Babylon's own system is a little ahead at a million: it keeps less for each particle, as it has a
fixed set of effects to run.

### What stays on the CPU

The library's own behaviors, emitter shapes and value generators run on the GPU, in every render
mode but Trail. A system with something in the table below is simulated on the CPU, whatever its
target. `activeSimulationTarget` tells where a system runs (`'cpu'` or `'gpu'`) and
`simulationFallbackReasons` why it is not on the GPU, one phrase for each reason. Read them once the
system has been updated; an edit, or shaders that turn out not to compile, may change them later. A
system whose own `simulationTarget` is `'gpu'` says it in the console too, once, except where the
engine has no compute shaders; one that takes the renderer's `'gpu'` does not.

| On the CPU                                                           | Because                                                          |
| -------------------------------------------------------------------- | ---------------------------------------------------------------- |
| every system on a WebGL engine                                       | WebGL has no compute shaders                                     |
| the Trail render mode                                                | a trail's history is kept on the CPU                             |
| a `sortMode`                                                         | sorting reads every particle's position                          |
| a `particleDied` listener                                            | it is handed the particle                                        |
| behaviors, shapes and generators of your own (not the emission's)    | they are JavaScript                                              |
| `ApplyCollision` with a physics resolver (its planes run on the GPU) | the resolver is your code                                        |
| a system that starts sub emitters (`EmitSubParticleSystem`)          | they are started from its particles                              |
| a sub emitter simulated in local space                               | its particles follow their parents (world space runs on the GPU) |
| `ApplySequences`                                                     | its sequencers are JavaScript that places the particles          |
| an effect a `SharedEffect` holds, and the systems it emits into      | its plays track their particles, save in ring buffers outside it |

### What differs

- **`system.particles` is empty.** The particles are never read back. Set `simulationTarget: 'cpu'` on
  a system whose particles your code reads: which systems go to the GPU by themselves may change
  between versions. `particleNum` counts them all the same, and exactly, except that a particle a
  collision's `lifetimeLoss` ends early counts until its full life is over.
- **A draw call for each system.** Systems on the CPU share batches; one on the GPU draws alone. A
  scene of many small systems is better left on the CPU, or on `'auto'`, which does that.
- **Another draw order within the system.** Particles are drawn in the order of the slots they took in
  the buffer, neither oldest first nor as on the CPU. Additive blending does not show it;
  alpha-blended particles overlap differently.
- **Other random numbers.** The particles are spread alike but not the same ones; a `seed` replays
  the same play on the GPU each time, though not the one it gives on the CPU. A generator that
  several behaviors share makes one choice for them all on either, but a `ForceOverLife` that is
  `randomized` rolls it anew each step for itself alone, where on the CPU the others follow. A sub
  emitter on the GPU does not roll on its parent's generator: give it a `seed` of its own and restart
  it together with the parent.
- **Edits reach the particles alive.** On the CPU some things are settled at a particle's birth: a
  `Noise` added while the system plays leaves those alive out, an `'angles'` rotation added then turns
  them about their own axes, as `'turn'` does, a changed `flip`, or a `rotationAxis` taken from
  `'emission'` to `'z'`, leaves them as they are, and a look or a speed factor whose behavior is
  removed stays as it was last. A random range that joins the system then gives them the middle. One
  set in place of another does until the next particle is born, then the same place in it as they
  had. On the GPU all of this applies to them at once, and either range gives each of them a number
  of its own. Particles born since look the same on either.
- **A collision listed before a size behavior.** An `ApplyCollision` that stands before a
  `SizeOverLife` or `SizeBySpeed` takes the radius from the size the particle is drawn at, where the
  CPU takes the size of the step before and, on a newborn's first step, its start size. One born nearer
  to a plane than its start radius then bounces at once on the CPU and later on the GPU. List the
  size behavior first to have both agree.
- **Bounds a few frames old.** `getWorldBounds()` and culling read what the GPU measured, padded for
  the way the particles can have gone since.
- **Meshes built far off their pivot sort by the pivot.** Between systems, transparent meshes are
  drawn from the farthest to the nearest; on the CPU the middle of the drawn geometry counts, on the
  GPU the middle of the particles' positions. Set `renderOrder` where two such systems overlap.
- **A ring buffer's particle that a collision ends** (`ringBufferMode` with `lifetimeLoss`) is held as
  it looks at the end of its life, where the CPU holds it as it looked just before the hit.
- **A limit from the device.** A system holds as many particles as fit in one of the device's
  buffers: about a million with the default limits, more or fewer by how much its behaviors keep for
  each. Particles born together keep their places until the last of them has died, so with lives of
  different lengths fewer are alive than that. A full system logs a warning and spawns no more or, with
  a ring buffer, replaces its oldest particles sooner than `maxParticles` says. A behavior added to one
  that is, or shortly before was, nearly full can leave fewer places than its particles are spread
  over: a ring buffer keeps its newest, any other system starts over empty, with a warning.
  `new WebGPUEngine(canvas, {setMaximumLimits: true})` asks for all the adapter has.

The [GPU Simulation demo](https://soullnik.github.io/babylon.quarks-standalone/babylonDemo.html?engine=webgpu#GpuSimulationDemo) is a galaxy of 300,000 stars; the [benchmark page](https://soullnik.github.io/babylon.quarks-standalone/benchmark.html?engine=webgpu) compares both targets with Babylon's own particle systems.

## Unity-style emitter options

A few optional settings mirror Shuriken so Unity exports look the same; all are off by default and
only written to the effect JSON when set.

```ts
import {Quaternion, Vector2, Vector3} from '@babylonjs/core/Maths/math.vector';
import {ConeEmitter, ShapeTransform} from 'babylon.quarks';

const system = new ParticleSystem({
    // Shape module Position / Rotation / Scale: spawn points and start directions go through it.
    shape: new ConeEmitter({
        radius: 0.5,
        transform: new ShapeTransform(new Vector3(0, 1, 0), Quaternion.Identity(), new Vector3(2, 1, 1)),
    }),
    // Renderer Pivot, in particle-size units (billboards and stretched billboards).
    pivot: new Vector3(0, 0.5, 0),
    // Renderer Flip: mirror the texture of 50% of particles along U.
    flip: new Vector2(0.5, 0),
    // ...
});
```

## Texture effects

A particle's surface is built by a fixed pipeline of layers, the same in every render mode
(billboard, stretched, mesh, trail and beam) and in both GLSL and WGSL. Each layer is a setting of
the system, off until set, and each of its textures has its own UV layout (`TextureUV`: UV channel,
Tiling / Offset, and a scroll like Unreal's Panner).

| Stage      | Setting         | What it does                                         | Reads the distorted UV        |
| ---------- | --------------- | ---------------------------------------------------- | ----------------------------- |
| UV         | `mapUV`         | lays the main map                                    | —                             |
| Distortion | `uvDistortion`  | a noise texture pushes the main map's UV             | no (its noise is undistorted) |
| —          | the map         | sampled, sprite sheet cell and tile blend applied    | yes                           |
| Mask       | `mask`          | one channel of a second texture scales the alpha     | when `distorted` is set       |
| Gradient   | `gradientMap`   | a channel of the map picks a colour along a ramp     | the map's texel               |
| —          | particle colour | multiplies the texel                                 | —                             |
| Erosion    | `erosion`       | its level (the alpha) cuts a mask, with an edge band | no (its mask is undistorted)  |

```ts
const system = new ParticleSystem({
    texture,
    uvDistortion: {map: noise, strength: 0.05, mapUV: {scroll: [0, 0.5]}},
    mask: {map: shape, channel: 'a'},
    gradientMap: {ramp, channel: 'r'},
    erosion: {mask: dissolve, maskUV: {channel: 1}, edgeWidth: 0.05, edgeColor: [3, 1.5, 0.5]},
});
```

`SURFACE_LAYERS` describes every layer, its fields, defaults and ranges, for tools and editors.

### Custom Data

A layer's parameter can be read per particle instead of from its constant, as a Shader Graph reads
Unity's custom vertex streams and an Unreal material its Dynamic Parameter. The `CustomData`
behavior fills two streams per particle, each component a constant, a random, or a curve over life;
a layer's `bind` names the component it reads (`'custom1.x'` … `'custom2.w'`), and a texture's
`TextureUV.bind.offset` a pair (`'custom2.xy'`). A stream nothing fills reads 0.

```ts
const system = new ParticleSystem({
    texture,
    // Each particle dissolves on its own curve while ColorOverLife fades it,
    erosion: {mask: dissolve, edgeWidth: 0.05, bind: {level: 'custom1.x'}},
    // and shows its own part of the texture.
    mapUV: {bind: {offset: 'custom2.xy'}},
    behaviors: [
        new CustomData({
            custom1: {x: new PiecewiseBezier([[new Bezier(1, 0.8, 0.3, 0), 0]])},
            custom2: {x: new IntervalValue(0, 1), y: new IntervalValue(0, 1)},
        }),
    ],
});
```

Bindable: `erosion.level`, `erosion.softness`, `erosion.edgeWidth`, `uvDistortion.strength`,
`gradientMap.offset`, and the offset of every texture's `TextureUV`. With nothing bound, nothing is
allocated or compiled in.

## Author & load effects

Design an effect with one of these tools, then load the exported JSON with `QuarksLoader`. [Authoring an effect](https://github.com/Soullnik/babylon.quarks-standalone/blob/main/docs/AUTHORING.md) walks through the editor step by step:

- **[Effect editor](https://soullnik.github.io/babylon.quarks-standalone/editor.html)** — our in-house Shuriken-style editor ([`babylon.quarks-editor`](https://www.npmjs.com/package/babylon.quarks-editor), embeddable in your own app).
- **[Unity exporter](https://github.com/Soullnik/babylon.quarks-standalone/tree/main/tools/unity-quarks-exporter)** — a Unity Editor tool that exports Shuriken Particle Systems to the same JSON format.
- **quarks.art** — effects exported from the [quarks.art](https://quarks.art/) editor also load fine, since it's the same JSON envelope.

```ts
import {BatchedRenderer, QuarksLoader, QuarksUtil} from 'babylon.quarks';

const batchRenderer = new BatchedRenderer('particles', scene);
const loader = new QuarksLoader(scene);
const effect = await loader.load('effects/explosion.json');
// Or preload a battle pack — shared textures/geometries fetch once:
// const roots = await loader.loadAll(['fx/hit.json', 'fx/explosion.json'], { concurrency: 6 });
QuarksUtil.addToBatchRenderer(effect, batchRenderer);
QuarksUtil.play(effect);
```

Effect files are described by a JSON Schema, shipped as `babylon.quarks/schema/effect.schema.json` and published at <https://soullnik.github.io/babylon.quarks-standalone/schema/effect-5.schema.json>; point a file's `$schema` at it for completion and checks in your editor. The [format reference](https://github.com/Soullnik/babylon.quarks-standalone/blob/main/docs/FORMAT.md) has the details.

See the [examples app](https://github.com/Soullnik/babylon.quarks-standalone/tree/main/examples) in the monorepo for <!-- demos:count -->34<!-- /demos:count --> interactive demos and usage patterns.

## Custom behaviors and shapes

Write your own behaviors and emitter shapes, and register them with `loadPlugin` so effect files
can save and load them: see [Extending babylon.quarks](https://github.com/Soullnik/babylon.quarks-standalone/blob/main/docs/EXTENDING.md).

## Links

- [API documentation](https://soullnik.github.io/babylon.quarks-standalone/docs/)
- [Changelog](https://github.com/Soullnik/babylon.quarks-standalone/blob/main/packages/babylon.quarks/CHANGELOG.md)
- [Stability: what 1.x promises](https://github.com/Soullnik/babylon.quarks-standalone/blob/main/STABILITY.md)
- [Upgrading to 1.0](https://github.com/Soullnik/babylon.quarks-standalone/blob/main/docs/MIGRATING-1.0.md)
- [Contributing](https://github.com/Soullnik/babylon.quarks-standalone/blob/main/CONTRIBUTING.md)
- [npm package](https://www.npmjs.com/package/babylon.quarks)
- [Source (monorepo)](https://github.com/Soullnik/babylon.quarks-standalone/tree/main/packages/babylon.quarks)
- [Roadmap](https://github.com/Soullnik/babylon.quarks-standalone/blob/main/ROADMAP.md)
- [Issues](https://github.com/Soullnik/babylon.quarks-standalone/issues)

## License

MIT
