# Shader warm-up: compile what an effect will draw before it draws, and keep it compiled

**Kind:** feature · **Package:** `babylon.quarks` (`BatchedRenderer`, `VFXBatch`) · **Version:** 1.0.0 (`31ac632`), `@babylonjs/core` 9.37.1

**Status:** done in 1.1.0 (`BatchedRenderer.warmUp`, `QuarksUtil.warmUp`, `releasePrograms`, `onProgramCompiledObservable`)

## Summary

An application has no way to ask quarks for the shader programs an effect will need, so the first
time an effect plays, and again whenever its batch has been gone a while, the program compiles in
the frame that draws it. Compiling a program on WebGL through ANGLE/D3D11 takes from a few to a few
tens of milliseconds, a visible hitch on a desktop and a long one on a phone.

Greedbound works around it from the outside (see the end): it creates the batches by playing every
effect once out of sight, sets the private `mesh.forcedInstanceCount` to get both the instanced and
the plain program, and raises the private `Effect._refCount` so the programs survive the
rehearsal's batches. It still sees **13–20 particle programs compile during every 5×5 battle**.
That is the number the bench measures (`tools/perf/run-bench.mjs` in greedbound-server,
seed 7, desktop and the throttled phone tiers).

Programs compiled in battle, keys as Babylon caches them, cut at 160 characters:

```
quarksParticle_0 FOG USE_MAP MAP_LINEAR UV_TILE SOFT_PARTICLES SIZE_LIMITS GRADIENT_MAP …
quarksParticle_0 FOG USE_MAP MAP_LINEAR UV_TILE SOFT_PARTICLES IMAGEPROCESSING VIGNETTE …
quarksParticle_0 USE_MAP MAP_LINEAR UV_TILE GRADIENT_MAP IMAGEPROCESSING VIGNETTE …
quarksParticle_1 BLEND_PREMULTIPLY FOG FOG_ADDITIVE USE_MAP MAP_LINEAR UV_TILE SOFT_PAR…
quarksParticle_2 FOG USE_MAP MAP_LINEAR MESH_UNLIT IMAGEPROCESSING VIGNETTE VIGNETTEBLE…
quarksParticle_2 NO_PARTICLE_COLOR FOG USE_MAP MAP_LINEAR UV_TILE MESH_UNLIT GRADIENT_M…
```

Several keys share their first 160 characters. With the full keys they differ in Babylon's own
`INSTANCES THIN_INSTANCES`: an empty batch and a full one draw with different programs.
`VERTEXCOLOR` is always there, and Babylon's `ALPHATEST`, `FOG` and clip planes never are.

## Cause

What the full keys and the code showed:

1. **Programs are built only by drawing.** `SpriteBatch.rebuildMaterial` and
   `TrailBatch.rebuildMaterial` create a `ShaderMaterial`, and the program compiles when Babylon
   first asks `isReady` for a draw, with `INSTANCES THIN_INSTANCES` added when the batch has
   particles. Nothing public compiled them without a draw. `shaderVariants()` lists every program
   the library can build, but it is a validator's list, not "what this effect needs".
2. **The outside workaround read the wrong program.** With `storeEffectOnSubMeshes` (the default
   for `ShaderMaterial`), `isReady(mesh, useInstances, subMesh)` puts the program on the sub
   mesh's draw wrapper, and `material.getEffect()` returns the one set by the last `bind()`, that
   is the last drawn. Greedbound's `compileParticlePrograms` held that one, or none, and its wait
   ended at once. Most of the 13–20 are this: a library warm-up has to read `subMesh.effect`.
3. **An empty batch gives its program back.** After `EMPTY_BATCH_GRACE_FRAMES` (120) an empty
   batch is disposed with its material, and Babylon reference-counts effects. In practice
   Babylon's `DrawWrapper.setEffect` does not release the effect it replaces, so a batch that
   switched programs leaks a reference and the program often survives. Not something to rely on:
   a batch that drew one program only does free it.
4. **Greedbound's own list missed effects.** Stands were rehearsed but their programs not held,
   and nested stages and the stands of an effect laid on in another element were not collected.
   That is the game's part, below.
5. **A batch made before its map loaded keeps the wrong program.** Found by the bench once 1–4
   were fixed: the 12 programs still compiled in battle differed from the warmed ones only by
   `MAP_LINEAR`. A KTX2 in an sRGB format turns its `gammaSpace` false only once loaded, so a batch
   built while its map loaded, as a warm-up's are, read it as gamma-space. The batch now rebuilds
   when the map or the gradient ramp loads and the program changes, as it did for the reflection
   atlas; the effect also no longer draws too light when it plays before its texture is in.

The context a program depends on (depth texture, image processing, an environment atlas) did not
change between Greedbound's warm-up and the battle, the textures' colour spaces aside (5); a warm-up still has to run after the scene is
set up, and the docs say so.

## Reference engines

- **Unity:** a `ShaderVariantCollection` lists the variants a scene uses, and
  `ShaderVariantCollection.WarmUp()` compiles them up front; `Shader.WarmupAllShaders()` does it
  for everything loaded. In Unity 6, `GraphicsStateCollection` records the pipeline states a run
  used and `WarmUp()` precompiles them. A compiled variant stays alive with its shader, not with
  the material that first used it.
- **Unreal:** PSO precaching (`r.PSOPrecaching`) compiles the pipeline states a component can
  need when the component loads, before it draws. Niagara emitters precache their renderers'
  materials that way. A bundled PSO cache covers the rest.
- **Babylon:** `Material.forceCompilationAsync(mesh, {useInstances})` and `scene.whenReadyAsync()`
  exist for ordinary materials. quarks' batches are created only when a system is added, so an
  application cannot reach them before that.

The concept these share: **a warm-up list built from the content, compiled before use, and kept
alive by the cache rather than by the first user.**

## Proposal

### 1. Warm up systems before they play

```ts
/**
 * Compiles every program the given systems will draw with in this renderer: each one's batch
 * empty and full (with and without instances), under the renderer's current depth texture,
 * mesh lighting and the scene's image processing. The systems are not added and nothing is drawn.
 * Resolves when the programs are ready (asynchronously, with KHR_parallel_shader_compile).
 */
renderer.warmUp(systems: Iterable<IParticleSystem>): Promise<WarmUpReport>;

interface WarmUpReport {
    /** Programs compiled by this call. */
    compiled: number;
    /** Programs that were already compiled. */
    cached: number;
}
```

- It takes systems, not prefab names: an application loads an effect with `QuarksLoader` (or
  builds it in code), warms it, and can dispose the root after. quarks knows nothing about
  prefabs or the game. A root-level helper next to `QuarksUtil.addToBatchRenderer`, say
  `QuarksUtil.warmUp(root, renderer)`, collects the systems with `runOnAllParticleEmitters`.
- Inside, it builds the same program a batch would build: `storedBatchSettings`, then
  `shaderProgram(settings, context)` with the renderer's depth, the geometry's UV2 and colours,
  and an atlas only when it is ready. Then it asks Babylon for both instance states the way a draw
  would, so Babylon's own defines are included. It should share this path with `rebuildMaterial`,
  so a warmed program and a drawn one cannot drift apart.
- An optional `renderer.warmUp()` with no arguments warms the batches that exist now. That is the
  part Greedbound does today with `forcedInstanceCount`.

### 2. The renderer keeps what it compiled

The renderer holds a reference to every program it compiled, through a warm-up or a draw, and
releases them on `dispose()` or `releasePrograms()`. A disposed empty batch then gives back its
mesh and buffers but not its program. `engine.createEffect` with the same key returns the cached
effect and raises its count (`thinEngine.pure.js:1699`, `webgpuEngine.pure.js:1667`), which is a
public way to hold one. That drops Greedbound's `_refCount++`.

Decided: kept by default, Unity's behaviour. It costs driver memory for every variant an app ever
drew, a few kilobytes each; `releasePrograms()` gives it back. Babylon's `createEffect` needs the
sources and options to rebuild the key, and a rebuilt key that differs would compile a copy, so
the renderer raises the effect's count itself, in one place (`programCache.ts`).

### 3. Say when a program compiles late

```ts
/** Raised when a batch compiles a program, with what it was compiled for. */
renderer.onProgramCompiledObservable: Observable<{
    name: string;                // quarksParticle_N
    defines: readonly string[];
    renderMode: RenderMode;
    systems: readonly string[];  // the names of the systems in the batch
    warmUp: boolean;             // compiled by warmUp(), not by a draw
}>;
```

An application can mark "loaded" and count what compiles after that mark. A bench can then name
the effect that compiled late instead of an opaque Babylon key.

### WebGPU

On WebGPU a draw also needs a render pipeline, keyed by the blend and depth states and the
render target's formats as well as by the program. Compiling the shader module alone still
leaves a pipeline creation in the first frame. `warmUp` should create the pipeline for the
scene's main render target too, or document that it warms shaders only on WebGPU.

## Done when

- A system warmed with `warmUp` then added and drawn, with zero particles and with many, creates
  no effect (spy on `engine.createEffect` or count `engine._compiledEffects`). Covered in every
  render mode: billboard, stretched, mesh, trail and beam.
- A batch disposed after the grace frames and created again compiles nothing while its program is
  kept.
- After a depth texture is attached or the image processing changes, `warmUp` warms the new
  programs. Documented: warm up after the scene is set up.
- GLSL and WGSL; `npm run validate:shaders` unchanged.
- Changelog, TSDoc, and a short "Warming up shaders" section in the docs.
- Greedbound check: `lateShaderCompiles` 0 in the bench, desktop and phone tiers, seed 7.

## Workaround (Greedbound)

- `apps/client/src/graphics/vfx/sceneParticles.ts:69` `compileParticlePrograms`: for every batch,
  sets `mesh.forcedInstanceCount` to 0 and to ≥1, asks `material.isReady(mesh, instanced,
  subMesh)` for each, and holds the effect.
- `apps/client/src/graphics/rendering/warmup.ts:98` `keepProgram`: `program._refCount++` so the
  program outlives the rehearsal's batches.
- `vfxService.rehearse` plays every prefab of the battle once out of sight so its batches exist.

The game still owes its own part, whatever the library does: the list of effects to warm.
`collectBattlePrefabNames` reads the skills and the effects on a fighter when the battle opens.
Effects laid on during the battle and a fighter's death are not in it.
