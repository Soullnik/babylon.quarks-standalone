# babylon.quarks

[![npm version](https://img.shields.io/npm/v/babylon.quarks)](https://www.npmjs.com/package/babylon.quarks)
[![CI](https://github.com/Soullnik/babylon.quarks-standalone/actions/workflows/ci.yml/badge.svg)](https://github.com/Soullnik/babylon.quarks-standalone/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/Soullnik/babylon.quarks-standalone/blob/main/LICENSE)

High-performance particle system for [Babylon.js](https://www.babylonjs.com/). Built on `quarks.core` (historically derived from [quarks.art](https://quarks.art/) / three.quarks).

[**Live demos**](https://soullnik.github.io/babylon.quarks-standalone/)

<!-- demos:table -->

|                                                                                                                                                                                                                                                   |                                                                                                                                                                                                                         |                                                                                                                                                                                                                                  |                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [![Dark Spells](https://raw.githubusercontent.com/Soullnik/babylon.quarks-standalone/main/examples/public/previews/dark-spells.png)](https://soullnik.github.io/babylon.quarks-standalone/babylonDemo.html#DarkSpellsDemo)                        | [![Black Hole](https://raw.githubusercontent.com/Soullnik/babylon.quarks-standalone/main/examples/public/previews/black-hole.png)](https://soullnik.github.io/babylon.quarks-standalone/babylonDemo.html#BlackHoleDemo) | [![Electric Ball](https://raw.githubusercontent.com/Soullnik/babylon.quarks-standalone/main/examples/public/previews/electric-ball.png)](https://soullnik.github.io/babylon.quarks-standalone/babylonDemo.html#ElectricBallDemo) | [![Level-Up](https://raw.githubusercontent.com/Soullnik/babylon.quarks-standalone/main/examples/public/previews/level-up.png)](https://soullnik.github.io/babylon.quarks-standalone/babylonDemo.html#LevelUpDemo) |
| [![GPU Simulation](https://raw.githubusercontent.com/Soullnik/babylon.quarks-standalone/main/examples/public/previews/gpu-simulation.png)](https://soullnik.github.io/babylon.quarks-standalone/babylonDemo.html?engine=webgpu#GpuSimulationDemo) |                                                                                                                                                                                                                         |                                                                                                                                                                                                                                  |                                                                                                                                                                                                                   |

<!-- /demos:table -->

## Features

- **Batched rendering** — one `BatchedRenderer` draws every system of the scene, those that share a material together, in Unity's back-to-front order.
- **Render modes** — billboard, vertical/horizontal billboard, stretched billboard, mesh particles, **trails** and **beams** (not available in Babylon's built-in particle systems).
- **Sub-emitters** and a rich set of composable behaviors (color/size/speed over life, noise turbulence, forces, attractors, collision, and more from `quarks.core`).
- **Texture effects** — per-texture UV layout (UV channel, tiling, offset, scroll), texture masks, gradient maps, alpha erosion, UV distortion, per-particle parameters from Custom Data, flip, texture tile animation with blending, soft particles, custom blend functions, rim lighting on mesh particles, smoothed trails with curve tension.
- **Trails** — behind the particles of any other render mode (`trails`, Unity's Trails module), or as a render mode of their own: texture modes (stretch, tile, per segment) with a texture scale, a minimum vertex distance and a lifetime (Unity's TrailRenderer settings), swept weapon trails along an emitter axis, world-space recording behind a moving emitter, and `clearTrails()` for teleports.
- **Scene integration** — render order and rendering groups, layer masks, fog, bounds and frustum culling with Unity's culling modes, sort modes, screen-size limits, a camera offset, an `EffectPool` that plays one-shot effects without allocating, and a `SharedEffect` that plays one effect in many places with the systems of one.
- **Visual authoring** — design effects in our own [effect editor](https://soullnik.github.io/babylon.quarks-standalone/editor.html) or export them from Unity, then load with `QuarksLoader` (quarks.art-exported JSON also works — same format).
- **Open effect format** — documented JSON with a [JSON Schema](https://github.com/Soullnik/babylon.quarks-standalone/blob/main/docs/FORMAT.md#schema); files from three.quarks and older releases load, upgraded as they are read.
- **GPU simulation** — on WebGPU a system can run in compute shaders, with hundreds of thousands of particles and the same behaviors, your own too once they have WGSL; see [GPU simulation](#gpu-simulation).
- **Adaptive performance** — optional frame-budget quality scaling built into `BatchedRenderer`.
- **Garbage-free frames** — a steady frame allocates nothing per particle, in every render mode and with every behavior, checked in CI. The bundle is about 198 kB gzipped, with a size budget in CI.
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
import {Texture} from '@babylonjs/core/Materials/Textures/texture';
import {Color3} from '@babylonjs/core/Maths/math.color';
import {
    BatchedRenderer,
    ColorOverLife,
    ConeEmitter,
    Gradient,
    ParticleSystem,
} from 'babylon.quarks';

// One renderer per scene: it draws every system added to it.
const batchRenderer = new BatchedRenderer('particles', scene);

// A small fire of soft white spots, coloured over their lives.
const fire = new ParticleSystem({
    scene,
    looping: true,
    startLife: [0.8, 1.4], // random between the two, in seconds
    startSpeed: [1, 2.5],
    startSize: [0.5, 1],
    emissionOverTime: 60,
    shape: new ConeEmitter({radius: 0.3, angle: 0.15}),
    texture: new Texture('textures/glow.png', scene),
});
fire.addBehavior(
    new ColorOverLife(
        new Gradient(
            [
                [new Color3(1, 0.9, 0.4), 0],
                [new Color3(1, 0.45, 0.1), 0.5],
                [new Color3(0.6, 0.1, 0.05), 1],
            ],
            // Alpha: fade in, then out.
            [
                [0, 0],
                [1, 0.15],
                [0, 1],
            ]
        )
    )
);
// A cone emits along its local Z: turn it upwards.
fire.emitter.rotation.x = -Math.PI / 2;
batchRenderer.addSystem(fire);

// Advance the simulation every frame, in seconds:
scene.onBeforeRenderObservable.add(() => {
    batchRenderer.update(scene.getEngine().getDeltaTime() / 1000);
});
```

The texture is a white picture with its shape in the alpha channel:
[`glow.png`](https://github.com/Soullnik/babylon.quarks-standalone/blob/main/examples/public/textures/base/glow.png)
and [others](https://github.com/Soullnik/babylon.quarks-standalone/tree/main/examples/public/textures/base)
come with the examples. Blending is additive by default, which suits fire, sparks and magic; smoke
and dust take `blendMode: Constants.ALPHA_COMBINE` (`Constants` of `@babylonjs/core/Engines/constants`).

An effect made in the [editor](#author--load-effects) or exported from Unity loads from a file
instead of being written in code.

### Numbers, ranges and curves

A setting that changes over time or from particle to particle holds a generator, as Unity's holds a
MinMaxCurve or a MinMaxGradient. The common ones have a short form (since 1.6):

| You write                    | It is                     | Meaning                   |
| ---------------------------- | ------------------------- | ------------------------- |
| `2`                          | `new ConstantValue(2)`    | always 2                  |
| `[1, 3]`                     | `new IntervalValue(1, 3)` | random between 1 and 3    |
| `new Color4(1, 0.6, 0.2, 1)` | `new ConstantColor(...)`  | always that colour        |
| `[colorA, colorB]`           | `new ColorRange(...)`     | a random blend of the two |

Curves (`PiecewiseBezier`), gradients (`Gradient`) and the other generators are written out as they
are.

```ts
const sparks = new ParticleSystem({
    scene,
    startLife: [0.3, 0.6],
    startSpeed: 6,
    startColor: [new Color4(1, 0.8, 0.3, 1), new Color4(1, 0.4, 0.1, 1)],
    emissionOverTime: 0,
    emissionBursts: [{count: [20, 30]}],
    behaviors: [new ForceOverLife(0, -9.8, 0), new RotationOverLife([-3, 3])],
});
sparks.startSpeed = 8; // reads back as a ConstantValue
```

- The start values, the start delay and the emission rates of a system take the short forms in the
  constructor and when they are set later, and so do the `trails`. Bursts, a trail's `startLength`, and the settings of
  behaviors, shapes and generators take them in the constructor only: put a generator there
  afterwards.
- A random start value is rolled for each particle; a random rate, delay or burst count once each time
  the system plays.
- `startTileIndex: [0, 4]` starts each particle on one of the first four cells of its sheet.
- What plays along a curve takes no pair, since `[1, 0]` would read as "from 1 to 0" and mean a random
  number: `SizeOverLife`, `SpeedOverLife`, `WidthOverLength`, `ColorOverLife` and `ColorOverLength`
  take curves, and `FrameOverLife` a number, a curve or an `IntervalValue`. Of the `trails`, `lifetime`
  takes a pair; `widthOverTrail`, `colorOverTrail` and `colorOverLifetime` take a number or a colour, or
  any generator.
- `speedRange` of `ColorBySpeed`, `SizeBySpeed` and `RotationBySpeed` takes `[min, max]` as the span of
  speeds the curve covers. Nothing is random there.
- A colour needs its alpha: a `Color3` is refused.
- A setting that takes the short forms refuses a string, a `NaN`, a missing value and the like at once,
  with an error that starts with the setting's name:
  `startLife: expected a number, [min, max] or a generator, got "2"`. It also tells number and colour
  generators apart. That a vector or rotation generator is in the wrong place, or that a setting which
  needs a curve was given something else, only TypeScript reports; in plain JavaScript it fails when the
  first particle is born.
- In TypeScript an array kept in a variable first needs `as const`, or the type of what it is for, such
  as `ParticleSystemParameters`: `const life = [1, 2]` alone is a `number[]` of any length.

## Recipes

The classes are imported from `babylon.quarks`, `Color4` from `@babylonjs/core/Maths/math.color`, and
`batchRenderer` is the scene's one renderer, as in the [quick start](#quick-start).

### A hit, many times over

`EffectPool` keeps copies of a one-shot effect. A copy goes back by itself once its last particle is
gone, so playing one allocates nothing. `warmUp` compiles the shaders before the first hit needs them.

```ts
const hit = await new QuarksLoader(scene).load('effects/hit.json');
const hits = new EffectPool(hit, {renderer: batchRenderer, prewarm: 8});
await QuarksUtil.warmUp(hit, batchRenderer);

// on every hit:
hits.acquire({position: target.position});
```

### One effect in many places

`SharedEffect` plays an effect any number of times on the systems of one copy, so fire on a hundred
tiles steps and draws as many systems as fire on one.

```ts
const fire = await new QuarksLoader(scene).load('effects/fire.json');
QuarksUtil.addToBatchRenderer(fire, batchRenderer);
const fires = new SharedEffect(fire);

const burning = tiles.map((tile) => fires.play({position: tile.position}));
burning[0].root.position.y += 1; // each play has a node of its own to move, turn and scale
burning[0].stop(); // and ends on its own
```

What is set on a system, such as its `tint`, holds for all the plays. Copies that differ in it, or
that have to be sorted by distance one by one, take an `EffectPool`.

### A trail behind a moving object

In the Trail render mode each particle draws a ribbon through where it has been. One particle that
never dies and stays on the emitter draws the trail of whatever the emitter is parented to:

```ts
const trail = new ParticleSystem({
    scene,
    looping: false,
    startLife: 1e6,
    startSize: 0.3, // the ribbon's width
    startColor: new Color4(0.3, 0.7, 1, 1),
    emissionOverTime: 0,
    emissionBursts: [{count: 1}],
    shape: new PointEmitter(),
    renderMode: RenderMode.Trail,
    rendererEmitterSettings: {
        startLength: 60, // how far back it reaches, in steps of 1/60 s
        followLocalOrigin: true, // the particle stays on the emitter
        recordWorldSpace: true, // and the ribbon where the emitter was
    },
});
trail.addBehavior(new WidthOverLength(new PiecewiseBezier([[new Bezier(1, 1, 0.5, 0), 0]])));
trail.emitter.parent = ball;
batchRenderer.addSystem(trail);

// when the ball is put somewhere else at once, so that no ribbon spans the jump:
trail.pause();
ball.position.copyFrom(there);
trail.play();
trail.clearTrails();
```

### Particles with trails

`trails` has a system draw a ribbon behind each of its particles, next to the billboards, meshes or beams
it draws, as Unity's Trails module does in Particles mode:

```ts
const sparks = new ParticleSystem({
    // ...
    trails: {
        lifetime: 0.25, // how long each point lasts, as a share of the particle's life
        widthOverTrail: new PiecewiseBezier([[new Bezier(0.5, 0.35, 0.15, 0), 0]]), // times the particle's size
        dieWithParticles: false, // runs out behind the last place, rather than vanishing
        texture: ribbonTexture, // the trails have a material of their own
    },
});
sparks.trails = {...sparks.trails, ratio: 0.5}; // change one by assigning a copy
sparks.trails = undefined; // none, at no cost
```

Trails cost a point for each `minVertexDistance` a particle covers (0.2 units unless set, 0: one each step)
within its trail's life, and draw calls: a transparent system's are drawn just before its particles, so
under them, and systems that would share a call no longer do. They are not in the Trail render mode,
which is trails alone, and keep a system simulated on the CPU.

### Many systems, few draw calls

Systems are drawn in one call while they share the material: the same `Texture` object (the loader
hands the same one to every effect that names the same image), blend mode, render mode, sprite sheet
layout and the other renderer settings. Transparent systems are also drawn from the farthest to the
nearest, as in Unity, so a system of another material between two of one material splits their call.
Where many copies of a layered effect stand behind one another the layers alternate, and that is what
costs: 250 torches of four layers took 857 calls and 17 ms of JavaScript a frame on a desktop.

- **A `renderOrder` for each layer** (glow 0, smoke 1, flames 2, sparks 3) draws all the glows, then
  all the smoke, whatever their distances. The same torches then took 4 calls and 8 ms. The smoke of a
  near torch no longer covers the flames of a far one, which additive layers do not show at all.
- **`SharedEffect`** does the same and has four systems to step instead of a thousand.
- **One sprite sheet for several layers** of one blend mode puts them in one call, each on cells of its
  own (`uTileCount`, `vTileCount`, `startTileIndex`).
- **`cullingMode: 'pause'`** stops the systems no camera sees; `'pauseAndCatchUp'` also makes up for
  the time they missed.
- **Leave small systems on the CPU.** One simulated on the GPU is always a call of its own;
  `simulationTarget: 'auto'` moves only the large ones there.

A scene of many meshes that stand still can freeze them (`scene.freezeActiveMeshes()`, or the
Aggressive performance priority): its effects play on, those that start later too.

### Water and glass

Babylon draws a transparent mesh of the scene after the particles, and so over them, those in front
of it too. Have the renderer sort its systems among such meshes by distance, as Unity and Unreal do:

```ts
renderer.sortWithSceneMeshes = true;
```

- **What it costs:** systems of one material on either side of the glass go in two calls, one before it
  and one after. That is up to one call more for each mesh between the systems of a batch.
- **Order comes before distance.** A mesh whose `alphaIndex` was never set counts as 0, the
  `renderOrder` of a system that sets none. Systems with a higher `renderOrder` are always drawn over it,
  those with a lower one under it. So near water and glass leave the layers of an effect at one order, or
  the upper ones are drawn over the glass that they stand behind.
- **Everything is sorted as a whole**, by the centre of its bounds. Effects over the far part of a wide
  sheet of water can be drawn under it: `water.alphaIndex = -1` draws the water before every particle,
  if nothing is under it.
- **It holds for the whole scene**, as soon as one of its renderers has it on. The scene's own meshes
  without an `alphaIndex` are then also drawn before those with one above 0.
- **A mesh that comes into view** parts a batch from the next frame on.
- **With several active cameras** each view sorts by the distance from its own camera, but the batches
  are parted once, as the first camera sees it. In the other views a batch with systems on either side of
  the glass may be drawn whole, on one side of it.
- **Mirrors, other render targets and frame graphs** sort in lists of their own, which it does not reach.

It is off by default, since it changes the look of a scene. Without it, `water.alphaIndex = 0` sorts the
mesh with the systems of order 0, but two of them that share a material stay in one call, on one side of
the mesh, unless a small `sortingFudge` (0.001) on one of them parts them.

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
        startLife: [2, 3],
        startSpeed: 2,
        startSize: [0.5, 1],
        startColor: new BABYLON.Color4(1, 0.6, 0.2, 1),
        emissionOverTime: 60,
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
    startLife: 6,
    emissionOverTime: 50000, // 300,000 alive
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
  those `'gpu'`. One with a `sortMode` goes there from about 5,000 on, as the sort takes
  [a number of dispatches](#what-differs) however few the particles are.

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
`clear()` is emitted again. A burst the page waited for may learn only as it runs that the driver
refuses its shaders: that play is lost, and the next one is on the CPU.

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
`fps`, `frameCount` or `rowLength` of `FrameOverLife` going to or from 0, its `cycles` to or from 1, or
one of its switches (`random`, `randomRow`, and `loop` at a frame rate). With `blendTiles`, so does a
row or a part of the sheet that starts to come round, as `loop` or a second cycle has it do. Start one
you animate from a tiny value instead of 0 to have its shaders from the start.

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

A `sortMode` adds this to the GPU's time per frame, measured with the timers of a GeForce GTX 1070, one
system of alpha-blended billboards:

| Particles | `'distance'` | by age |
| --------: | -----------: | -----: |
|    10,000 |       0.2 ms | 0.1 ms |
|   100,000 |       0.8 ms | 0.6 ms |
|   300,000 |         3 ms | 1.4 ms |
| 1,000,000 |        10 ms |   3 ms |

About 0.2 ms of that, and 0.1 ms of JavaScript, is the price of each system sorted by distance, however
few its particles are: as much as the CPU takes for some 2,500 to 3,000 of them.

### What stays on the CPU

The library's own behaviors, emitter shapes and value generators run on the GPU, in every render
mode but Trail, and so do yours once their class says in WGSL what its JavaScript does:

```ts
class Drag implements Behavior {
    static readonly wgsl: BehaviorWGSL<Drag> = {
        inputs: {drag: {type: 'f32', value: (behavior) => behavior.drag}},
        update: 'particle.velocity *= max(0.0, 1.0 - input.drag * delta);',
    };
    // ... and the behavior as it is without
}
```

[Extending babylon.quarks](https://github.com/Soullnik/babylon.quarks-standalone/blob/main/docs/EXTENDING.md#gpu-simulation)
has the whole of it. A system with something in the table below is simulated on the CPU, whatever its
target. `activeSimulationTarget` tells where a system runs (`'cpu'` or `'gpu'`) and
`simulationFallbackReasons` why it is not on the GPU, one phrase for each reason. Read them once the
system has been updated; an edit, or shaders that turn out not to compile, may change them later. A
system whose own `simulationTarget` is `'gpu'` says it in the console too, once, except where the
engine has no compute shaders; one that takes the renderer's `'gpu'` does not.

| On the CPU                                                                                | Because                                                          |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| every system on a WebGL engine                                                            | WebGL has no compute shaders                                     |
| the Trail render mode                                                                     | a trail's history is kept on the CPU                             |
| `trails` behind the particles                                                             | they are kept with a trail's history, on the CPU                 |
| a `particleDied` listener                                                                 | it is handed the particle                                        |
| behaviors, shapes and generators of your own without a static `wgsl` (not the emission's) | they are JavaScript                                              |
| a start value from a generator of your own                                                | it is read on the CPU, as a particle is born                     |
| `ApplyCollision` with a physics resolver (its planes run on the GPU)                      | the resolver is your code                                        |
| a system that starts sub emitters (`EmitSubParticleSystem`)                               | they are started from its particles                              |
| a sub emitter simulated in local space                                                    | its particles follow their parents (world space runs on the GPU) |
| `ApplySequences`                                                                          | its sequencers are JavaScript that places the particles          |
| an effect a `SharedEffect` holds, and the systems it emits into                           | its plays track their particles, save in ring buffers outside it |

### What differs

- **`system.particles` is empty.** The particles are never read back. Set `simulationTarget: 'cpu'` on
  a system whose particles your code reads: which systems go to the GPU by themselves may change
  between versions. `particleNum` counts them all the same, and exactly, except that a particle a
  collision's `lifetimeLoss` or WGSL of your own (`particle.alive = false`) ends early counts until
  its full life is over. It counts towards `maxParticles` as well: a system full of such emits nothing
  until then, where the CPU has the next ones born. Give them a shorter life, or the system more room.
- **A draw call for each system.** Systems on the CPU share batches; one on the GPU draws alone. A
  scene of many small systems is better left on the CPU, or on `'auto'`, which does that.
- **Another draw order within a system without a `sortMode`.** Its particles are drawn in the order of
  the slots they took in the buffer, neither oldest first nor as on the CPU. Additive blending does not
  show it; alpha-blended particles overlap differently. With a `sortMode` they are drawn in the same
  order on either. Only among particles equally old, or equally far away, is there none to keep: on the
  GPU those stay as their slots are for as long as they live, on the CPU they may change places when
  another dies.
- **A `sortMode` costs each system memory and time.** Its particles are sorted in compute shaders, in
  25 dispatches a frame by `'distance'` and in 13 or 25 by age, however few they are, and each place in
  its buffers takes about 64 bytes more for a billboard, and more where a particle has more drawn of
  it. That suits one system with many particles. Fifty small ones sorted by distance take a GPU of 2016
  some 11 ms a frame: leave such on the CPU, or on `'auto'`. While a system is paused and the camera stands still, nothing is sorted.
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
  the way the particles can have gone since. A system with a shape of your own, or a behavior of your own
  whose WGSL has an `initialize` that names the position, velocity or size, has none while it emits, and is
  drawn whatever the camera sees.
- **Meshes built far off their pivot sort by the pivot.** Between systems, transparent meshes are
  drawn from the farthest to the nearest; on the CPU the middle of the drawn geometry counts, on the
  GPU the middle of the particles' positions. Set `renderOrder` where two such systems overlap.
- **A ring buffer's particle that is ended early** (`ringBufferMode` with a collision's `lifetimeLoss`, or
  with WGSL of your own that sets `particle.alive = false`) is held as the library's behaviors have it
  look at the end of its life, where the CPU holds it as it looked just before. A size or a colour that
  WGSL of your own names is kept as it was on either.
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
            custom2: {x: [0, 1], y: [0, 1]},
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

Effect files are described by a JSON Schema, shipped as `babylon.quarks/schema/effect.schema.json` and published at <https://soullnik.github.io/babylon.quarks-standalone/schema/effect-6.schema.json>; point a file's `$schema` at it for completion and checks in your editor. The [format reference](https://github.com/Soullnik/babylon.quarks-standalone/blob/main/docs/FORMAT.md) has the details.

See the [examples app](https://github.com/Soullnik/babylon.quarks-standalone/tree/main/examples) in the monorepo for <!-- demos:count -->36<!-- /demos:count --> interactive demos and usage patterns.

## Custom behaviors and shapes

Write your own behaviors and emitter shapes, and register them with `loadPlugin` so effect files
can save and load them. Given a WGSL version of their work, they run in the [GPU simulation](#gpu-simulation)
as well: see [Extending babylon.quarks](https://github.com/Soullnik/babylon.quarks-standalone/blob/main/docs/EXTENDING.md).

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
