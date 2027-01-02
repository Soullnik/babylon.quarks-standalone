import type {BaseTexture} from '@babylonjs/core/Materials/Textures/baseTexture';
import type {Texture} from '@babylonjs/core/Materials/Textures/texture';
import type {Scene} from '@babylonjs/core/scene';
import type {
    Behavior,
    BehaviorJSON,
    Color4Like,
    ColorGenerator,
    ColorGeneratorJSON,
    ColorInput,
    EmitterShape,
    FunctionColorGenerator,
    FunctionValueGenerator,
    RendererEmitterSettings,
    RotationGenerator,
    RotationGeneratorJSON,
    ShapeJSON,
    StretchedBillBoardSettings,
    TrailTextureMode,
    ValueGenerator,
    ValueGeneratorJSON,
    ValueInput,
    Vector2Like,
    Vector3ArrayJSON,
    Vector3Generator,
    Vector3GeneratorJSON,
    Vector3JSON,
    Vector3Like,
} from 'quarks.core';
import type {
    MeshLighting,
    MeshRim,
    RenderAlignment,
    RenderFace,
    RenderMode,
    SortMode,
    SurfaceLayerParameters,
} from '../VFXBatch';
import type {GeometryEntry, QuarksMaterialJSON} from '../effectDocumentJSON';
import type {TrailOptions} from '../trailSettings';
import type {ParticleMaterialSource} from './materialResolve';

/**
 * Trails behind a system's particles (Unity's Trails module in Particles mode, Niagara's Ribbon
 * Renderer next to a Sprite Renderer), see {@link ParticleSystem.trails}. Every setting is optional;
 * the surface layers (`mapUV`, `uvDistortion`, `mask`, `gradientMap`, `erosion`) are the trails' own.
 */
export interface ParticleTrailsParameters extends SurfaceLayerParameters {
    /** The share of the particles that have a trail, from 0 to 1, rolled for each at its birth. Default 1. */
    ratio?: number;
    /**
     * How long each point of a trail lives, as a fraction of its particle's life, read at the
     * particle's age: 0.25 behind a particle of 2 seconds is half a second of its way. Not in seconds,
     * as `TrailSettings.lifetime` of the Trail render mode is. 0 or less draws no trail. Default 1: the
     * whole way.
     */
    lifetime?: ValueInput;
    /**
     * How far a particle goes before its trail gets another point; until then the last point goes
     * with it. Measured in the space the trail is kept in: world units with {@link worldSpace} or in a
     * world-space system, else units of the emitter, which its scale makes longer. A trail costs by
     * the number of its points, so raise it before anything else for speed. 0 adds a point each step.
     * Default 0.2.
     */
    minVertexDistance?: number;
    /** Whether the trails stay where they were laid when the emitter of a local-space system moves. Default false. */
    worldSpace?: boolean;
    /** Whether a trail is gone at once with its particle, rather than running out behind it. Default true. */
    dieWithParticles?: boolean;
    /**
     * Whether the width is multiplied by the particle's size (on X, as it is now), rather than
     * being {@link widthOverTrail} as it is, in the units of the space the system simulates in: in a
     * local-space system the emitter's scale widens the trail either way. Default true.
     */
    sizeAffectsWidth?: boolean;
    /** Whether {@link lifetime} is multiplied by the particle's size too. Default false. */
    sizeAffectsLifetime?: boolean;
    /** Whether the trail's colour is multiplied by the particle's. Default true. */
    inheritParticleColor?: boolean;
    /**
     * The colour of the whole trail, read at the particle's age. `[a, b]` is refused here and in the two
     * settings below, since it would give each trail one random value where it reads as going from the
     * one to the other: give a gradient or a curve, or a `ColorRange` or an `IntervalValue` for a random
     * one. Default white.
     */
    colorOverLifetime?: Color4Like | ColorGenerator | FunctionColorGenerator;
    /** The colour along the trail, from the head (0) to the tail (1). Default white. */
    colorOverTrail?: Color4Like | ColorGenerator | FunctionColorGenerator;
    /** The width along the trail, from the head (0) to the tail (1). Default 1. */
    widthOverTrail?: number | ValueGenerator | FunctionValueGenerator;
    /** How the texture runs along the trail, see `TrailTextureMode`. Default `'stretch'`. */
    textureMode?: TrailTextureMode;
    /** Tiles of the texture along the trail, see `TrailSettings.textureScale`. Default 1. */
    textureScale?: number;
    /** Extra segments drawn as a curve between two points, see `TrailSettings.tessellation`. Default 0. */
    tessellation?: number;
    /** How straight those are, from 0 to 1, see `TrailSettings.curveTension`. Default 0. */
    curveTension?: number;
    /**
     * A material the trails' own draw settings are taken from, as {@link ParticleSystemParameters.material};
     * one given below wins. It is read when the trails are set and not kept. Default none.
     */
    material?: ParticleMaterialSource | null;
    /** The trails' texture. Unset takes the material's; null draws the colour alone. */
    texture?: Texture | null;
    /** Babylon alpha mode the trails blend with. Default `Constants.ALPHA_ADD`. */
    blendMode?: number;
    /** Whether the trails draw in the transparent pass. Default true. */
    transparent?: boolean;
    /** Whether the trails are hidden behind nearer geometry. Default true. */
    depthTest?: boolean;
    /**
     * Whether the trails write depth. Default `!transparent`, taken when the trails are set: a copy of
     * {@link ParticleSystem.trails} gives it as it was, so change it with `transparent`.
     */
    depthWrite?: boolean;
    /** Alpha below which a fragment of the trails is discarded, 0 to 1. Default 0: nothing is. */
    alphaTest?: number;
    /** Whether the trails' texture is premultiplied, see {@link ParticleSystem.premultipliedMap}. Default false. */
    premultipliedMap?: boolean;
    /** The trails' material colour, see {@link ParticleSystem.materialColor}. Default white. */
    materialColor?: Color4Like;
    /** What that is multiplied by, see {@link ParticleSystem.materialColorScale}. Default 1. */
    materialColorScale?: number;
}

/**
 * The trails of a system as {@link ParticleSystem.trails} gives them back: every setting filled in and
 * in range, plain values as their generators, what a `material` gave among them, the surface layers
 * that are off undefined.
 */
export type ParticleTrails = Readonly<
    Required<
        Omit<
            ParticleTrailsParameters,
            | 'material'
            | 'lifetime'
            | 'colorOverLifetime'
            | 'colorOverTrail'
            | 'widthOverTrail'
            | keyof SurfaceLayerParameters
        >
    > &
        Pick<ParticleTrailsParameters, keyof SurfaceLayerParameters> &
        Record<'lifetime' | 'widthOverTrail', ValueGenerator | FunctionValueGenerator> &
        Record<'colorOverLifetime' | 'colorOverTrail', ColorGenerator | FunctionColorGenerator>
>;

/**
 * {@link ParticleTrailsParameters} in an effect file, each setting only when not its default. The
 * texture, blend mode, depth flags, alpha test and surface layers are in the material entry.
 */
export interface ParticleTrailsJSON {
    /** See {@link ParticleTrailsParameters.ratio}. */
    ratio?: number;
    /** See {@link ParticleTrailsParameters.lifetime}; a plain number is read as a constant. */
    lifetime?: ValueGeneratorJSON | number;
    /** See {@link ParticleTrailsParameters.minVertexDistance}. */
    minVertexDistance?: number;
    /** See {@link ParticleTrailsParameters.worldSpace}. */
    worldSpace?: boolean;
    /** See {@link ParticleTrailsParameters.dieWithParticles}. */
    dieWithParticles?: boolean;
    /** See {@link ParticleTrailsParameters.sizeAffectsWidth}. */
    sizeAffectsWidth?: boolean;
    /** See {@link ParticleTrailsParameters.sizeAffectsLifetime}. */
    sizeAffectsLifetime?: boolean;
    /** See {@link ParticleTrailsParameters.inheritParticleColor}. */
    inheritParticleColor?: boolean;
    /** See {@link ParticleTrailsParameters.colorOverLifetime}. */
    colorOverLifetime?: ColorGeneratorJSON;
    /** See {@link ParticleTrailsParameters.colorOverTrail}. */
    colorOverTrail?: ColorGeneratorJSON;
    /** See {@link ParticleTrailsParameters.widthOverTrail}; a plain number is read as a constant. */
    widthOverTrail?: ValueGeneratorJSON | number;
    /** See {@link ParticleTrailsParameters.textureMode}. */
    textureMode?: TrailTextureMode;
    /** See {@link ParticleTrailsParameters.textureScale}. */
    textureScale?: number;
    /** See {@link ParticleTrailsParameters.tessellation}. */
    tessellation?: number;
    /** See {@link ParticleTrailsParameters.curveTension}. */
    curveTension?: number;
    /** Uuid of the trails' material entry. */
    material?: string;
    /** See {@link ParticleTrailsParameters.premultipliedMap}. */
    premultipliedMap?: boolean;
    /** `[r, g, b, a]`, see {@link ParticleTrailsParameters.materialColor}. */
    materialColor?: [number, number, number, number];
    /** See {@link ParticleTrailsParameters.materialColorScale}. */
    materialColorScale?: number;
}

/** A trail's settings in JSON, each only when not its default: the start length as a generator's JSON, the side axis as `[x, y, z]`. */
export type TrailSettingsJSON = Partial<TrailOptions> & {
    /** See `TrailSettings.startLength`. */
    startLength?: ValueGeneratorJSON;
    /** See `TrailSettings.sideAxis`; files may hold it as `{x, y, z}`. */
    sideAxis?: Vector3ArrayJSON | Vector3JSON;
};

/**
 * A render mode's own settings in JSON, see {@link RendererEmitterSettings}: a trail's or a
 * stretched billboard's. The other render modes have none, and their systems leave the field out.
 */
export type RendererEmitterSettingsJSON = TrailSettingsJSON | StretchedBillBoardSettings;

/**
 * One burst of a system's emission (Unity's Emission Bursts): `count` particles at `time` seconds
 * into each loop, repeated `cycle` times `interval` seconds apart, each wave with the chance
 * `probability`. A burst given to the constructor or read from a file is normalised (a missing
 * `interval` is 0.1 s, `probability` is kept to 0..1, `cycle` to at least 1) and the bursts are
 * kept in time order.
 */
export interface BurstParameters {
    /** Seconds into the system's duration the first wave fires at. */
    time: number;
    /**
     * Particles each wave spawns. The generator is rolled when the system plays or restarts, so
     * a random count is the same for every loop of one play; a curve is read at the wave's time
     * as a fraction of the duration, 0 to 1, like the start curves.
     */
    count: ValueGenerator | FunctionValueGenerator;
    /** How many waves the burst fires, at least 1. */
    cycle: number;
    /** Seconds between waves; 0 fires them all at once. 0.1 when left out. */
    interval: number;
    /** Chance from 0 to 1 that a wave spawns at all, rolled per wave. */
    probability: number;
}

/**
 * A burst as the constructor of a {@link ParticleSystem} takes it: `count` alone is enough, a number,
 * `[min, max]` or a generator. The rest takes its default: a single wave at time 0 that always fires.
 */
export interface BurstOptions extends Partial<Omit<BurstParameters, 'count'>> {
    /** See {@link BurstParameters.count}. */
    count: ValueInput;
}

/**
 * What a system does while no camera can see its particles (Unity's Culling
 * Mode). The {@link BatchedRenderer} tests each system's bounds against the
 * active cameras' frusta every frame.
 *
 * - `'always'` keeps simulating off screen, so an effect is exactly where it
 *   would have been when it comes back into view. The default, and the only
 *   safe choice for an emitter whose particles reach the screen from off it.
 * - `'pause'` freezes the system off screen and resumes it where it left off. The
 *   way its emitter goes meanwhile lays no particles (`emissionOverDistance`).
 * - `'pauseAndCatchUp'` freezes it too, then runs the missed time (up to a few
 *   seconds) within the renderer's catch-up budget when it is seen again, with
 *   the particles its emitter's way is owed.
 *
 * An empty system is never culled, so it can start emitting and grow the
 * bounds that decide its visibility. A system another one emits into is never
 * culled either; its parent decides.
 *
 * The cameras tested are the scene's active cameras (`scene.activeCameras`, or
 * `scene.activeCamera`), each only for the systems on a layer it renders
 * (`camera.layerMask & system.layers.mask`). A camera that renders into a
 * render target texture (a mirror, a minimap, a portal) is not one of them: a
 * system seen only through one should keep `'always'`.
 */
export type CullingMode = 'always' | 'pause' | 'pauseAndCatchUp';

/**
 * What a system does once it has finished, its emission over and its last particle dead (Unity's
 * Stop Action):
 *
 * - `'none'` (the default): nothing; {@link ParticleSystem.restart} plays it again.
 * - `'disable'`: disables its emitter node (`setEnabled(false)`), and with it the nodes under it.
 *   A disabled system is not advanced or drawn; enable the emitter again before playing it.
 * - `'destroy'`: disposes the system and its emitter, as `ParticleSystem.dispose()` does.
 *
 * Unity's Callback is the system's `finished` event, which fires whatever the stop action. The
 * action waits for the system's sub emitters, see {@link ParticleSystem.stopAction}. A disabled
 * emitter is state like any other: saved as not visible, and copied disabled by `clone`.
 */
export type StopAction = 'none' | 'disable' | 'destroy';

/**
 * What a full system does with the particles it emits next (Unity's Ring Buffer Mode). It needs
 * {@link ParticleSystemParameters.maxParticles}; without a limit it is ignored.
 *
 * - `'disabled'` (the default): particles die at the end of their life, and a full system drops
 *   what it would emit.
 * - `'pauseUntilReplaced'`: a particle at the end of its life stays where and as it is, frozen,
 *   until a new particle replaces it, the oldest first. For footprints, decals and bullet holes.
 * - `'loopUntilReplaced'`: a particle at the end of its life goes back to an earlier point of it
 *   and plays that part again, over and over, until a new particle replaces it; see
 *   {@link ParticleSystem.ringBufferLoopRange}.
 *
 * Particles are never killed by age, so a system in either mode keeps its particles and does not
 * finish while it has any: a non-looping ring effect never fires `finished`, and an
 * `EffectPool` copy of it returns to the pool only when it is released. A replaced particle
 * does not fire `particleDied`, nor Death sub emitters, which never fire in either mode since
 * no particle dies. Lowering `maxParticles` drops the oldest particles over the new limit, also
 * without `particleDied`. Particles are replaced oldest first in the order they were emitted;
 * switching a mode on in a system whose particles have already died in a different order
 * replaces them in row order the first time round. `'oldestInFront'` and `'youngestInFront'`
 * sorting reads age, so a looping particle sorts by its age in the loop. In a system simulated
 * on the GPU, switching a mode on or off, or setting or clearing `maxParticles` with one on, drops
 * the particles alive. Applies in every render mode but Trail, whose particles always die at the
 * end of their life.
 */
export type RingBufferMode = 'disabled' | 'pauseUntilReplaced' | 'loopUntilReplaced';

/**
 * Where a system's particles are simulated (Niagara's Sim Target): `'cpu'`, `'gpu'`, or `'auto'`,
 * the GPU for a system whose emission gives it enough particles to be faster there.
 */
export type SimulationTarget = 'cpu' | 'gpu' | 'auto';

/**
 * What the emitter's scale does to the system, as Unity's Scaling Mode, in world and local space
 * alike. The scale reaches the emission shape, the particles' size, their start velocity (along
 * each axis, in world space too, as Unity's: an emitter at half scale starts them at half speed,
 * measured in Unity 6), their speed limits in local space (where the emitter's whole frame scales
 * them) and, in world space, `ForceOverLife` and `ApplyForce` (by the mean of the axes), so a
 * scaled effect looks and moves like a scaled model, except where a mode leaves it out:
 *
 * - `'local'` (default, as in Unity): only the emitter's own `scaling`; its parents' scale is left
 *   out, so an effect keeps its size under a scaled character or prop.
 * - `'hierarchy'`: the emitter's whole world scale, its parents' included.
 * - `'shape'`: the world scale sizes the emission shape alone; the particles keep their size and
 *   speed, so a bigger emitter spreads the same particles over a larger area.
 *
 * Under every mode the emitter's position comes from the whole hierarchy, and its turn is Unity's
 * `transform.rotation`, which stays a rotation under a mirrored parent: `'hierarchy'` mirrors the
 * system as its world matrix does, `'local'` by the node's own scale alone, and `'shape'` only its
 * shape (see `ParticleEmitter.matrixWorld`). A sub emission starts in its parent particle's frame
 * and takes its size and speed from that, not from the sub emitter's scale; `'shape'` still scales
 * its shape by the sub emitter's world scale. With a non-uniform scale `'shape'` stretches where
 * particles start and turns the way it sends them, keeping their speed.
 *
 * Known differences from Unity: a world force (`ForceOverLife`, `ApplyForce`, and so the gravity
 * the Unity exporter writes) is scaled with the motion in `'local'` and `'hierarchy'`, where
 * Unity's gravity is not.
 */
export type ScalingMode = 'local' | 'hierarchy' | 'shape';

/**
 * The axis a number rotation turns a mesh particle about: its start rotation and
 * `RotationOverLife`'s turn. Billboards turn in their own plane whatever it says.
 *
 * - `'z'` (the default): the mesh's own Z.
 * - `'emission'`: an axis picked per particle at birth, as Unity picks a mesh particle's
 *   `axisOfRotation` when its Shape module is on: square to the Z axis and to the direction the
 *   shape sends the particle; for a particle sent along Z (a box, a cone with no angle), square to
 *   Z and to where it starts; for one that starts near the Z axis too, Y. A mesh laid in the XZ
 *   plane, such as a ring on a box or a narrow cone, then spins about its own normal and stays
 *   level. Taken in the emitter's axes, from the particle's start velocity, or where it starts
 *   when it has none.
 */
export type RotationAxis = 'z' | 'emission';

/**
 * Start values for the particles of one {@link ParticleSystem.emitParticles} call, as Unity's
 * `ParticleSystem.EmitParams`: each one set replaces what the system's start settings would roll
 * for it, and each one left out is rolled as for any other particle. A value that is not a finite
 * number, or a lifetime that is not above 0, or a size below 0, counts as left out.
 */
export interface EmitParams {
    /**
     * Where the particles start, in the space the system simulates in: the world for a
     * {@link ParticleSystem.worldSpace} system, the emitter's own axes for a local one. Left out,
     * the shape places them.
     */
    position?: Vector3Like;
    /**
     * Adds {@link position} to where the shape places each particle instead of replacing it, as
     * Unity's `applyShapeToPosition`. Default false.
     */
    applyShapeToPosition?: boolean;
    /**
     * The start velocity in units per second, in the same space as {@link position}; it replaces
     * the shape's direction times the start speed, and is the start speed the speed behaviors
     * scale. A particle that {@link ParticleSystem.alignToDirection} turns faces this way.
     */
    velocity?: Vector3Like;
    /** The lifetime in seconds, in place of `startLife`. */
    startLifetime?: number;
    /** The start size on every axis, in place of `startSize`; the emitter's scale still applies. */
    startSize?: number;
    /** The start colour, in place of `startColor`. */
    startColor?: Color4Like;
}

/**
 * Where a {@link RenderMode.Beam} system's quads end: a point in world space,
 * or anything with a world position, such as a Babylon `TransformNode`, read
 * every frame.
 */
export type BeamEnd =
    | {
          /** World x. */
          x: number;
          /** World y. */
          y: number;
          /** World z. */
          z: number;
      }
    | {
          /** The world position, read every frame. */
          getAbsolutePosition(): {
              /** World x. */
              x: number;
              /** World y. */
              y: number;
              /** World z. */
              z: number;
          };
      };

/**
 * Settings for a new {@link ParticleSystem}. Every one is optional: a setting left out takes the
 * default named on it, the same default `fromJSON` gives a file that leaves it out. A number
 * setting that takes a generator takes a plain number and `[min, max]` too, and a colour setting a
 * plain colour and `[a, b]`, see {@link ValueInput} and {@link ColorInput}. The surface
 * layers (`mapUV`, `uvDistortion`, `mask`, `gradientMap`, `erosion`, see {@link SURFACE_LAYERS}) are given
 * each partial, or left out for none.
 */
export interface ParticleSystemParameters extends SurfaceLayerParameters {
    /** What the system does once it has finished, see {@link StopAction}. Default `'none'`. */
    stopAction?: StopAction;
    /** See {@link ParticleSystem.looping}. Default true. */
    looping?: boolean;
    /** See {@link ParticleSystem.prewarm}. Default false. */
    prewarm?: boolean;
    /** See {@link ParticleSystem.prewarmTime}. Default 0: a whole cycle; only with `prewarm` on a looping system. */
    prewarmTime?: number;
    /** See {@link ParticleSystem.duration}. Default 1 second. */
    duration?: number;
    /** See {@link ParticleSystem.startDelay}. Default 0. */
    startDelay?: ValueInput;
    /** Where particles are born and which way they start, see {@link ParticleSystem.emitterShape}. Default a `SphereEmitter`. */
    shape?: EmitterShape;
    /** See {@link ParticleSystem.startLife}. Default 5 seconds. */
    startLife?: ValueInput;
    /** See {@link ParticleSystem.startSpeed}. Default 0. */
    startSpeed?: ValueInput;
    /** See {@link ParticleSystem.startRotation}. Default 0. */
    startRotation?: ValueInput<ValueGenerator | FunctionValueGenerator | RotationGenerator>;
    /** See {@link ParticleSystem.startSize}. Default 1. */
    startSize?: ValueInput<ValueGenerator | FunctionValueGenerator | Vector3Generator>;
    /** See {@link ParticleSystem.startColor}. Default opaque white. */
    startColor?: ColorInput;
    /** See {@link ParticleSystem.emissionOverTime}. Default 10 per second. */
    emissionOverTime?: ValueInput;
    /** See {@link ParticleSystem.emissionOverDistance}. Default 0. */
    emissionOverDistance?: ValueInput;
    /** See {@link ParticleSystem.emissionBursts}; `[{count: 30}]` is enough. Default none. */
    emissionBursts?: Array<BurstParameters | BurstOptions>;
    /** Most particles alive at once; emission past it is dropped. Leave unset for no limit. */
    maxParticles?: number;
    /** What a full system does with new particles, see {@link RingBufferMode}. Default `'disabled'`. */
    ringBufferMode?: RingBufferMode;
    /** See {@link ParticleSystem.ringBufferLoopRange}. Default the whole life, (0, 1). */
    ringBufferLoopRange?: Vector2Like;
    /** See {@link ParticleSystem.onlyUsedByOther}. Default false. */
    onlyUsedByOther?: boolean;
    /** See {@link ParticleSystem.behaviors}. Default none. */
    behaviors?: Array<Behavior>;
    /** Mesh particles' vertex positions, three values per vertex. Default a unit quad in XY. */
    instancingGeometry?: Float32Array;
    /** Triangle indices into {@link instancingGeometry}. Default the unit quad's two triangles. */
    instancingIndices?: Uint32Array | Uint16Array;
    /** Mesh particles' first UV set, two values per vertex. Default the quad's UVs, or zeros for another geometry. */
    instancingUVs?: Float32Array;
    /**
     * A second UV set for the mesh (glTF `TEXCOORD_1`, Unity's `uv2`), what
     * textures on UV channel 1 read on a mesh particle; see `UVChannel`.
     * Default none: channel 1 reads the first set.
     */
    instancingUVs2?: Float32Array;
    /** Mesh particles' vertex normals, three values per vertex. Default +Z for every vertex. */
    instancingNormals?: Float32Array;
    /** See {@link ParticleSystem.instancingColors}. Default none. */
    instancingColors?: Float32Array;
    /** See {@link ParticleSystem.renderMode}. Default `RenderMode.BillBoard`. */
    renderMode?: RenderMode;
    /**
     * See {@link ParticleSystem.rendererEmitterSettings}. A trail's `startLength` may be a number or
     * `[min, max]` here. Default the render mode's own.
     */
    rendererEmitterSettings?: RendererEmitterSettings;
    /** Trails behind the particles, see {@link ParticleSystem.trails}. Default none. */
    trails?: ParticleTrailsParameters;
    /** See {@link ParticleSystem.material}. Default none. */
    material?: ParticleMaterialSource | null;
    /** See {@link ParticleSystem.texture}. Unset takes the material's texture; null draws without one. */
    texture?: Texture | null;
    /** See {@link ParticleSystem.startTileIndex}. Default 0. */
    startTileIndex?: ValueInput<ValueGenerator>;
    /** See {@link ParticleSystem.uTileCount}. Default 1. */
    uTileCount?: number;
    /** See {@link ParticleSystem.vTileCount}. Default 1. */
    vTileCount?: number;
    /** See {@link ParticleSystem.blendTiles}. Default false. */
    blendTiles?: boolean;
    /**
     * Fade particles out as they near the scene behind them, like Unity's Soft Particles and
     * Unreal's Depth Fade, between `softNearFade` and `softFarFade` world units. Needs a depth
     * texture, see `BatchedRenderer.setDepthTexture`; without one particles draw hard. Applies to
     * every render mode: billboard, stretched, mesh, beam and trail.
     */
    softParticles?: boolean;
    /** Whether the texture's colour is already premultiplied, see {@link ParticleSystem.premultipliedMap}. Default false. */
    premultipliedMap?: boolean;
    /** Whether the particle's colour is drawn, see {@link ParticleSystem.particleColor}. Default true. */
    particleColor?: boolean;
    /** The material's colour, see {@link ParticleSystem.materialColor}. Default white. */
    materialColor?: Color4Like;
    /** What the material's colour is multiplied by in linear space, see {@link ParticleSystem.materialColorScale}. Default 1. */
    materialColorScale?: number;
    /** How far the system sorts behind or in front of others, see {@link ParticleSystem.sortingFudge}. Default 0. */
    sortingFudge?: number;
    /** How much nearer to the camera the particles are drawn, see {@link ParticleSystem.cameraOffset}. Default 0. */
    cameraOffset?: number;
    /** See {@link ParticleSystem.softFarFade}. Default 1. */
    softFarFade?: number;
    /** See {@link ParticleSystem.softNearFade}. Default 0. */
    softNearFade?: number;
    /** See {@link ParticleSystem.renderOrder}. Default 0. */
    renderOrder?: number;
    /** See {@link ParticleSystem.worldSpace}. Default false. */
    worldSpace?: boolean;
    /** Babylon alpha mode the batch blends with, see {@link ParticleSystem.blending}. Default `Constants.ALPHA_ADD`. */
    blendMode?: number;
    /** Whether the batch draws in the transparent pass. Default true. */
    transparent?: boolean;
    /**
     * Whether particles are hidden behind nearer geometry. `false` draws them over everything
     * (Unity's `ZTest Always`), in every render mode. Default `true`.
     */
    depthTest?: boolean;
    /**
     * Whether the particles write depth. Default: as the surface, `!transparent` (opaque and
     * cutout systems write depth, transparent ones do not), as Unity's particle materials do.
     */
    depthWrite?: boolean;
    /** Alpha below which a fragment is discarded, 0 to 1. Default 0: nothing is. */
    alphaTest?: number;
    /** Camera layer mask the batch draws for, see {@link ParticleSystem.layers}. Default `0x0fffffff`. */
    layerMask?: number;
    /** Billboard pivot in particle-size units, see {@link VFXBatchSettings.pivot}. */
    pivot?: Vector3Like;
    /** Fraction of billboard particles mirrored along U (x) and V (y), see {@link ParticleSystem.flip}. */
    flip?: Vector2Like;
    /** How mesh particles are lit, see {@link ParticleSystem.lighting}. Default `'fixed'`. */
    lighting?: MeshLighting;
    /** Rim (Fresnel) term on mesh particles, see {@link ParticleSystem.rim}. Default none. */
    rim?: Partial<MeshRim>;
    /** Multiplier on the time the system is advanced by, see {@link ParticleSystem.playbackSpeed}. Default 1. */
    playbackSpeed?: number;
    /** What the system does while off screen, see {@link CullingMode}. Default `'always'`. */
    cullingMode?: CullingMode;
    /** Whether the system draws its particles, see {@link ParticleSystem.rendererEnabled}. Default true. */
    rendererEnabled?: boolean;
    /** What the emitter's scale does to the system, see {@link ScalingMode}. Default `'local'`. */
    scalingMode?: ScalingMode;
    /** The axis a number rotation turns a mesh about, see {@link RotationAxis}. Default `'z'`. */
    rotationAxis?: RotationAxis;
    /** Seed for this system's own random generator, see {@link ParticleSystem.seed}. Default none. */
    seed?: number;
    /** Where the particles are simulated, see {@link ParticleSystem.simulationTarget}. Default the renderer's. */
    simulationTarget?: SimulationTarget;
    /** Draw order of the system's particles, see {@link ParticleSystem.sortMode}. Default `'none'`. */
    sortMode?: SortMode;
    /** Which faces a mesh particle draws, see {@link ParticleSystem.renderFace}. Default `'both'`. */
    renderFace?: RenderFace;
    /** The axes a mesh particle's rotation is measured in and a billboard is laid along, see {@link ParticleSystem.renderAlignment}. Default `'simulation'`. */
    renderAlignment?: RenderAlignment;
    /** Whether particles start turned along their direction of travel, see {@link ParticleSystem.alignToDirection}. Default false. */
    alignToDirection?: boolean;
    /** Smallest on-screen size, as a fraction of the viewport height, see {@link ParticleSystem.minParticleSize}. Default 0. */
    minParticleSize?: number;
    /** Largest on-screen size, as a fraction of the viewport height, see {@link ParticleSystem.maxParticleSize}. Default unlimited. */
    maxParticleSize?: number;
    /** Babylon rendering group of the batch, see {@link ParticleSystem.renderingGroupId}. Default 0. */
    renderingGroupId?: number;
    /** Whether the scene's fog applies, see {@link ParticleSystem.applyFog}. Default true. */
    applyFog?: boolean;
    /** Whether the scene's image processing applies, see {@link ParticleSystem.applyImageProcessing}. Default true. */
    applyImageProcessing?: boolean;
    /** Scene the emitter node is created in. Default Babylon's last created scene. */
    scene?: Scene;
}

/** A {@link BurstParameters} in an effect file. A plain number `count` is read as a constant. */
export interface BurstParametersJSON {
    /** See {@link BurstParameters.time}. */
    time: number;
    /** See {@link BurstParameters.count}. */
    count: ValueGeneratorJSON | number;
    /** See {@link BurstParameters.cycle}. */
    cycle: number;
    /** See {@link BurstParameters.interval}. */
    interval: number;
    /** See {@link BurstParameters.probability}. */
    probability: number;
    /** `cycle`, as files before it was named wrote it; read when there is no `cycle`. */
    cycleCount?: number;
}

/**
 * A particle system in an effect file, as {@link ParticleSystem.toJSON} writes it and
 * {@link ParticleSystem.fromJSON} reads it; `docs/FORMAT.md` describes the document around it.
 * Each field mirrors the {@link ParticleSystem} member of the same name. Curves and generators
 * are written as quarks.core's `FunctionJSON`; textures, materials and geometries as uuids into
 * the document. A setting is written only when it differs from its default, and a field that is
 * missing reads as the default, so every field is optional. The shape, `instancingGeometry` and
 * `material` are always written.
 */
export interface ParticleSystemJSONParameters {
    /** The three.quarks version line, which files before format 3 wrote. Read by nothing. */
    version?: string;
    /** Written only when not `'none'`. */
    stopAction?: StopAction;
    /** Read from older files: `true` is `stopAction: 'destroy'`. No longer written. */
    autoDestroy?: boolean;
    /** See {@link ParticleSystem.looping}. */
    looping?: boolean;
    /** See {@link ParticleSystem.prewarm}. */
    prewarm?: boolean;
    /** See {@link ParticleSystem.prewarmTime}. */
    prewarmTime?: number;
    /** See {@link ParticleSystem.duration}. */
    duration?: number;
    /** See {@link ParticleSystem.startDelay}. */
    startDelay?: ValueGeneratorJSON;
    /** The emitter shape, as its `toJSON` writes it. */
    shape?: ShapeJSON;
    /** See {@link ParticleSystem.startLife}. */
    startLife?: ValueGeneratorJSON;
    /** See {@link ParticleSystem.startSpeed}. */
    startSpeed?: ValueGeneratorJSON;
    /** See {@link ParticleSystem.startRotation}. */
    startRotation?: ValueGeneratorJSON | RotationGeneratorJSON;
    /** See {@link ParticleSystem.startSize}. */
    startSize?: ValueGeneratorJSON | Vector3GeneratorJSON;
    /** See {@link ParticleSystem.startColor}. */
    startColor?: ColorGeneratorJSON;
    /** See {@link ParticleSystem.emissionOverTime}. */
    emissionOverTime?: ValueGeneratorJSON;
    /** See {@link ParticleSystem.emissionOverDistance}. */
    emissionOverDistance?: ValueGeneratorJSON;
    /** See {@link ParticleSystem.emissionBursts}. */
    emissionBursts?: Array<BurstParametersJSON>;
    /** See {@link ParticleSystem.maxParticles}. */
    maxParticles?: number;
    /** Written only when not `'disabled'`. */
    ringBufferMode?: RingBufferMode;
    /** `[start, end]`; written only when not `[0, 1]`. */
    ringBufferLoopRange?: [number, number];
    /** See {@link ParticleSystem.onlyUsedByOther}. */
    onlyUsedByOther?: boolean;
    /**
     * Trail, stretched or mesh settings; a trail's `startLength` as `ValueGeneratorJSON`. Left out when
     * the render mode has none.
     */
    rendererEmitterSettings?: RendererEmitterSettingsJSON;
    /** Written only when set, see {@link ParticleTrailsJSON}. */
    trails?: ParticleTrailsJSON;
    /** Uuid of the mesh particles' geometry entry; a document made in code may hold the entry itself. */
    instancingGeometry?: string | GeometryEntry;
    /** A {@link RenderMode} value. */
    renderMode?: number;
    /** See {@link ParticleSystem.renderOrder}. */
    renderOrder?: number;
    /** Written only when not 0. */
    renderingGroupId?: number;
    /** Written only when false. */
    applyFog?: boolean;
    /** Written only when false. */
    applyImageProcessing?: boolean;
    /** Written only when not 1. */
    playbackSpeed?: number;
    /** Written only when not `'always'`. */
    cullingMode?: CullingMode;
    /** Written only when false. */
    rendererEnabled?: boolean;
    /** Written only when not `'local'`. */
    scalingMode?: ScalingMode;
    /** Written only when not `'z'`. */
    rotationAxis?: RotationAxis;
    /** Written only when set. */
    seed?: number;
    /** Written only when not `'none'`. */
    sortMode?: SortMode;
    /** Written only when not `'both'`. */
    renderFace?: RenderFace;
    /** Written only when not `'simulation'`. */
    renderAlignment?: RenderAlignment;
    /** Written only when true. */
    alignToDirection?: boolean;
    /** Written only when not 0. */
    minParticleSize?: number;
    /** Written only when limited. */
    maxParticleSize?: number;
    /** A stretched billboard's speed factor, as older files wrote it outside `rendererEmitterSettings`. */
    speedFactor?: number;
    /** Uuid of the texture entry. */
    texture?: string;
    /** Uuid of the material entry. */
    material?: string;
    /** The camera layer mask. */
    layers?: number;
    /** See {@link ParticleSystem.startTileIndex}. */
    startTileIndex?: ValueGeneratorJSON | number;
    /** See {@link ParticleSystem.uTileCount}. */
    uTileCount?: number;
    /** See {@link ParticleSystem.vTileCount}. */
    vTileCount?: number;
    /** See {@link ParticleSystem.blendTiles}. */
    blendTiles?: boolean;
    /** See {@link ParticleSystem.softParticles}. */
    softParticles?: boolean;
    /** Written only when true. */
    premultipliedMap?: boolean;
    /** Written only when false. */
    particleColor?: boolean;
    /** `[r, g, b, a]`, written only when not white. */
    materialColor?: [number, number, number, number];
    /** Written only when not 1. */
    materialColorScale?: number;
    /** Written only when not 0. */
    sortingFudge?: number;
    /** Written only when not 0. */
    cameraOffset?: number;
    /** See {@link ParticleSystem.softFarFade}. */
    softFarFade?: number;
    /** See {@link ParticleSystem.softNearFade}. */
    softNearFade?: number;
    /** See {@link ParticleSystem.blending}. */
    blending?: number;
    /** See {@link ParticleSystemParameters.transparent}. */
    transparent?: boolean;
    /** See {@link ParticleSystemParameters.depthTest}. */
    depthTest?: boolean;
    /** See {@link ParticleSystemParameters.depthWrite}. */
    depthWrite?: boolean;
    /** See {@link ParticleSystemParameters.alphaTest}. */
    alphaTest?: number;
    /** Each behavior as its `toJSON` writes it. */
    behaviors?: BehaviorJSON[];
    /** See {@link ParticleSystem.worldSpace}. */
    worldSpace?: boolean;
    /** `[x, y, z]`; written only when non-zero. */
    pivot?: number[];
    /** `[u, v]`; written only when non-zero. */
    flip?: number[];
}

/**
 * The resources of one effect document, by uuid: what {@link ParticleSystem.toJSON} writes a
 * system's geometry, material and texture into, and what {@link ParticleSystem.fromJSON} resolves
 * them from. While writing, entries hold live Babylon objects; `serializeEffect` turns them into
 * plain data.
 */
export interface BabylonMetaData {
    /** Textures by uuid; null for one that could not be made. */
    textures: {[uuid: string]: BaseTexture | null};
    /** Material entries by uuid. */
    materials: {[uuid: string]: QuarksMaterialJSON};
    /** Geometry entries by uuid. */
    geometries: {[uuid: string]: GeometryEntry};
    /** Not used by babylon.quarks; kept for three.js-shaped documents. */
    images?: {[uuid: string]: unknown};
    /** Not used by babylon.quarks; kept for three.js-shaped documents. */
    shapes?: {[uuid: string]: unknown};
    /** Not used by babylon.quarks; kept for three.js-shaped documents. */
    skeletons?: {[uuid: string]: unknown};
    /** Not used by babylon.quarks; kept for three.js-shaped documents. */
    animations?: {[uuid: string]: unknown};
    /** Not used by babylon.quarks; kept for three.js-shaped documents. */
    nodes?: {[uuid: string]: unknown};
}
