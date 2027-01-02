import {Constants} from '@babylonjs/core/Engines/constants';
import {BaseTexture} from '@babylonjs/core/Materials/Textures/baseTexture';
import {Texture} from '@babylonjs/core/Materials/Textures/texture';
import {Scene} from '@babylonjs/core/scene';
import type {Color4Like, ColorInput, ValueInput, Vector2Like, Vector3Like} from 'quarks.core';
import {
    AxisAngleGenerator,
    Behavior,
    BehaviorFromJSON,
    ColorGenerator,
    colorGeneratorFrom,
    ConstantValue,
    createSeededRandom,
    EmissionState,
    EmitSubParticleSystem,
    EmitterShape,
    FunctionColorGenerator,
    FunctionValueGenerator,
    FusionStep,
    GeneratorMemory,
    IParticleSystem,
    Matrix3,
    Matrix4,
    Noise,
    Particle,
    ParticlePlay,
    ParticleStore,
    ParticleSystemEvent,
    ParticleSystemEventType,
    RandomSource,
    readFormatPart,
    RendererEmitterSettings,
    RotationGenerator,
    setRandomSource,
    SphereEmitter,
    StretchedBillBoardSettings,
    TrailParticle,
    TrailSettings,
    TurbulenceField,
    ValueGenerator,
    valueGeneratorFrom,
    Vector3,
    Vector3Generator,
    Vector4,
} from 'quarks.core';
import {BatchedRenderer, VFXBatchSettings} from './BatchedRenderer';
import {blendsTiles} from './batchKey';
import {ensureEnvAtlasFromCube, getCachedEnvAtlas} from './envAtlas';
import {ensureTriangleIndices} from './geometryUtil';
import {SimulationHost} from './gpu/SimulationHost';
import {meanScale} from './lineOfSight';
import {disposeEmitterForSystem, ParticleEmitter} from './ParticleEmitter';
import {BehaviorPlan} from './system/BehaviorPlan';
import {BoundsTracker} from './system/BoundsTracker';
import {burstInterval, burstWaveCount, EmissionController} from './system/EmissionController';
import {EmitQueue} from './system/EmitQueue';
import {EmitterMotion} from './system/EmitterMotion';
import {EventDispatcher} from './system/EventDispatcher';
import {
    DEFAULT_INDICES,
    DEFAULT_POSITIONS,
    DEFAULT_UVS,
    fallbackNormalsForPositions,
    fallbackUVsForPositions,
    isFallbackNormals,
    isFallbackUVs,
} from './system/geometry';
import {
    collapseTrailNewborns,
    integrateSprites,
    moveTrails,
    recordTrailHistory,
    removeDeadTrails,
    removeEnded,
    RingBufferStep,
    runBehaviorSteps,
    snapshotPreviousState,
    tellDeaths,
    type PlayParts,
} from './system/integrate';
import {liveAtlas, MaterialOverrides, ParticleMaterialSource, resolveMaterialSettings} from './system/materialResolve';
import {
    DEFAULT_SOFT_FAR_FADE,
    finiteOr0,
    nonZeroFlip,
    nonZeroPivot,
    normalizeBurst,
    normalizeBursts,
    validAlphaTest,
    validCullingMode,
    validLighting,
    validLoopRange,
    validMaterialColor,
    validMaterialColorScale,
    validMaxParticles,
    validRenderAlignment,
    validRenderFace,
    validRingBufferMode,
    validRotationAxis,
    validScalingMode,
    validSimulationTarget,
    validSoftFade,
    validSortMode,
    validStopAction,
    validTileCount,
    WHITE_MATERIAL_COLOR,
} from './system/normalize';
import {ParticleRibbons} from './system/ParticleRibbons';
import {ParticleSpawner, SpawnOverrides} from './system/ParticleSpawner';
import {cloneTrails, normalizeTrails} from './system/particleTrails';
import {
    BIRTH_DUE,
    isMotion,
    NO_BIRTH,
    PlayEmission,
    PlaySorter,
    type Births,
    type HostedPlay,
} from './system/PlayEmission';
import {
    particleSystemParametersFromJSON,
    particleSystemToJSON,
    trailCurve,
    trailFlags,
    trailSampling,
} from './system/serialization';
import {settingsForClone} from './system/settingsSchema';
import {mergedSteps, SIMULATION_STEP, SimulationClock} from './system/SimulationClock';
import {
    MeshLighting,
    MeshRim,
    normalizeErosion,
    normalizeGradientMap,
    normalizeMapUV,
    normalizeMeshRim,
    normalizeSurfaceLayer,
    normalizeSurfaceLayers,
    normalizeUVDistortion,
    ParticleErosion,
    ParticleErosionOptions,
    ParticleGradientMap,
    ParticleMask,
    ParticleMaskOptions,
    ParticleUVDistortion,
    ParticleUVDistortionOptions,
    RenderAlignment,
    RenderFace,
    RenderMode,
    SortMode,
    STRETCHED_LENGTH_FACTOR,
    surfaceLayersOf,
    TextureUV,
} from './VFXBatch';

import type {
    BabylonMetaData,
    BeamEnd,
    BurstParameters,
    CullingMode,
    EmitParams,
    ParticleSystemJSONParameters,
    ParticleSystemParameters,
    ParticleTrails,
    ParticleTrailsParameters,
    RingBufferMode,
    RotationAxis,
    ScalingMode,
    SimulationTarget,
    StopAction,
} from './system/types';

export type {
    BabylonMetaData,
    BeamEnd,
    BurstOptions,
    BurstParameters,
    BurstParametersJSON,
    CullingMode,
    EmitParams,
    ParticleSystemJSONParameters,
    ParticleSystemParameters,
    RingBufferMode,
    RotationAxis,
    ScalingMode,
    SimulationTarget,
    StopAction,
} from './system/types';

/** The settings of a system that hold a generator and take plain values too. */
type GeneratorSettings = Pick<
    ParticleSystem,
    | 'startDelay'
    | 'startLife'
    | 'startSpeed'
    | 'startRotation'
    | 'startSize'
    | 'startColor'
    | 'startTileIndex'
    | 'emissionOverTime'
    | 'emissionOverDistance'
>;

// The settings that hold a generator and take plain values too: accessors, defined below the class.
// Declared in an interface and not in the class, they let a subclass make one of them a field of its
// own, as it could when they were fields; over an accessor of a class TypeScript refuses that.
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging -- every member is defined below the class
export interface ParticleSystem {
    /** Seconds before the system first emits, rolled on each restart. Default 0. */
    get startDelay(): ValueGenerator | FunctionValueGenerator;
    set startDelay(value: ValueInput);
    /** Seconds each particle lives, rolled at birth. Default 5. */
    get startLife(): ValueGenerator | FunctionValueGenerator;
    set startLife(value: ValueInput);
    /** Speed each particle starts with along the direction its shape gives it, in units per second. Default 0. */
    get startSpeed(): ValueGenerator | FunctionValueGenerator;
    set startSpeed(value: ValueInput);
    /**
     * Rotation each particle starts with. An angle in radians turns a billboard in its plane and a
     * mesh about its {@link rotationAxis}. A rotation generator (`EulerGenerator`,
     * `AxisAngleGenerator`, `RandomQuatGenerator`) is the mesh's full rotation; on a billboard,
     * stretched, horizontal or vertical billboard or beam it contributes only the turn about Z
     * (an Euler generator's Z angle, or the twist about Z of the others), and X and Y are ignored.
     * Default 0.
     */
    get startRotation(): ValueGenerator | FunctionValueGenerator | RotationGenerator;
    set startRotation(value: ValueInput<ValueGenerator | FunctionValueGenerator | RotationGenerator>);
    /** Size each particle starts with in world units; a `Vector3Generator` sizes each axis (Unity's 3D Start Size). Default 1. */
    get startSize(): ValueGenerator | FunctionValueGenerator | Vector3Generator;
    set startSize(value: ValueInput<ValueGenerator | FunctionValueGenerator | Vector3Generator>);
    /** Colour and alpha each particle starts with, multiplied with the texture. Default opaque white. */
    get startColor(): ColorGenerator | FunctionColorGenerator;
    set startColor(value: ColorInput);
    /** Flipbook cell each particle starts on, counted across rows, see {@link uTileCount}; `[0, 4]` picks one of the first four. Default 0. */
    get startTileIndex(): ValueGenerator;
    set startTileIndex(value: ValueInput<ValueGenerator>);
    /** Particles emitted per second, read over the system's time. Default 10. */
    get emissionOverTime(): ValueGenerator | FunctionValueGenerator;
    set emissionOverTime(value: ValueInput);
    /** Particles emitted per world unit the emitter moves (Unity's Rate over Distance). Default 0. */
    get emissionOverDistance(): ValueGenerator | FunctionValueGenerator;
    set emissionOverDistance(value: ValueInput);
}

/**
 * A particle system, the counterpart of a Unity Shuriken system or a Niagara emitter: it spawns
 * particles from an {@link emitterShape}, gives them start values, runs its {@link behaviors} on
 * them every step and hands them to a {@link BatchedRenderer} to draw.
 *
 * The system lives at its {@link emitter}, a Babylon node: move, parent or disable that to place
 * the effect. Add the system to a renderer with `renderer.addSystem(system)`; the renderer
 * advances it every frame on a fixed 60 Hz step and batches it with systems that draw alike.
 *
 * Curves and random values are quarks.core generators (`ConstantValue`, `IntervalValue`,
 * `PiecewiseBezier`, `Gradient`, ...); a curve's x is the system's time over its duration for
 * start values and emission, and the particle's age over its life inside behaviors. Where one is
 * taken, a plain number or colour is a constant and `[a, b]` is random between the two: rolled for
 * each particle in the start values, and once a play in the start delay, the emission rates and the
 * burst counts. A setting given one reads back as the generator, and throws a `TypeError` that names
 * it when given something else.
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging -- see the interface above
export class ParticleSystem implements IParticleSystem {
    /**
     * What the system does once it has finished (Unity's Stop Action): nothing, disable its
     * emitter, or dispose it; see {@link StopAction}. `'none'` by default.
     *
     * As in Unity, the action waits for the system's sub emitters: it runs once the system has
     * finished and none of the systems it emits into, nor theirs, has a particle left (see
     * {@link isAlive}), so disabling or disposing a parent does not cut its sub emitters'
     * particles short. A sub emitter target ({@link onlyUsedByOther}) takes no stop action of its
     * own: it is empty between its parent's bursts, and its parent decides when the effect is done.
     */
    stopAction: StopAction;

    /**
     * Skips the {@link stopAction} while true, so a tool can play an effect over and over (an
     * editor's preview, a gallery, a pool of reused copies) and still save the stop action it
     * was authored with, as Unity applies stop actions only in Play mode. The `finished` event
     * fires either way. False by default; never saved, cloned or loaded.
     */
    ignoreStopAction = false;

    /**
     * Start a looping system as if it had already run one full cycle (Unity's Prewarm), so a fire
     * or a mist is full from its first frame. Default false.
     */
    prewarm: boolean;

    /**
     * How much of the cycle {@link prewarm} simulates before the first frame, in seconds
     * (Niagara's Warmup Time), on a looping system like `prewarm` itself. 0, the default, warms up a whole cycle, as Unity's Prewarm does; a
     * shorter time warms up the cycle's last part only, with the bursts before it counted as
     * fired, which is enough for an effect whose particles live shorter than its cycle and keeps
     * a long cycle's first frame cheap. Longer than the cycle or than
     * {@link maxPrewarmSeconds}, it is cut to them. Kept at 0 or above.
     */
    get prewarmTime(): number {
        return this.prewarmTimeValue;
    }

    set prewarmTime(seconds: number) {
        this.prewarmTimeValue = seconds > 0 ? seconds : 0;
    }

    private prewarmTimeValue = 0;
    /** Start the cycle again when {@link duration} ends instead of stopping emission. Default true. */
    looping: boolean;
    /**
     * Length of one emission cycle in seconds; curves over the system's time run over it. Default
     * 1, and never shorter than one simulation step: a zero, negative or NaN duration is read as
     * one step, so bursts at time 0 fire and the cycle ends.
     */
    get duration(): number {
        return this.durationValue;
    }

    set duration(seconds: number) {
        this.durationValue = seconds > SIMULATION_STEP ? seconds : SIMULATION_STEP;
    }

    private durationValue = 1;
    /**
     * The render mode's own settings: `TrailSettings` for a trail (`startLength` and the trail
     * flags), `StretchedBillBoardSettings` for a stretched billboard (`speedFactor`,
     * `lengthFactor`), `MeshSettings` or nothing otherwise. Setting {@link renderMode} replaces it
     * with that mode's defaults.
     *
     * An object assigned here needs a generator for `startLength`, which TypeScript does not check;
     * only the constructor takes a number or `[min, max]` there.
     */
    rendererEmitterSettings: RendererEmitterSettings;
    /**
     * Fraction of billboard particles mirrored along U (x) and V (y), each
     * picked at random when the particle is born — Unity's renderer Flip.
     * Undefined: nothing is mirrored. Meshes ignore it. Set it from any `{x, y}`, such as a
     * Babylon `Vector2`; the value is copied, and (0, 0) reads back as undefined.
     */
    get flip(): Vector2Like | undefined {
        return this._flip;
    }

    set flip(value: Vector2Like | undefined) {
        this._flip = nonZeroFlip(value);
    }

    private _flip?: Vector2Like;
    /**
     * Bursts of particles at set times in each cycle. Default none. A burst added or changed here
     * needs every field, and a generator for its `count`; the constructor also takes
     * {@link BurstOptions}.
     */
    emissionBursts: Array<BurstParameters>;
    /**
     * Most particles alive at once (Unity's Max Particles); emission past it is dropped. A particle
     * that dies of age in a step leaves its place to one that the system itself emits in that step,
     * except in Trail render mode, where it keeps it until its trail is gone. What a parent system
     * or {@link emitParticles} emits has to find room beside it. Undefined means no limit, as does a
     * negative or NaN count given to the constructor; a fraction is rounded down. With a
     * {@link ringBufferMode}, new particles replace the oldest instead.
     */
    maxParticles?: number;
    /**
     * What a full system does with new particles (Unity's Ring Buffer Mode): drop them, or
     * replace the oldest, which wait frozen or looping until then; see {@link RingBufferMode}.
     * `'disabled'` by default. Takes effect only with {@link maxParticles}.
     */
    ringBufferMode: RingBufferMode;
    /**
     * The part of its life a particle plays again in `'loopUntilReplaced'` (Unity's Loop Range):
     * at the end of its life it goes back to `x` and plays to `y`, as fractions of its life, 0 to
     * 1. (0, 1), the default, replays its whole life. Both ends are read clamped into 0..1 and in
     * order, however the vector was set. A range of no length, such as (0.5, 0.5), holds the
     * particle still at that point of its life; behaviors that act by age stop with it, those
     * that act per second (rotation speed, forces) still run. Set it from any `{x, y}`, such as a
     * Babylon `Vector2`; the value is copied clamped and in order.
     */
    get ringBufferLoopRange(): Vector2Like {
        return this._ringBufferLoopRange;
    }

    set ringBufferLoopRange(value: Vector2Like) {
        this._ringBufferLoopRange = validLoopRange(value);
    }

    private _ringBufferLoopRange: Vector2Like = {x: 0, y: 1};
    /**
     * The system emits nothing of its own and only spawns what an `EmitSubParticleSystem` on
     * another system sends it (a Unity sub emitter). Default false.
     */
    onlyUsedByOther: boolean;
    /**
     * Simulate in world space (Unity's Simulation Space: World): particles stay where they were
     * born when the emitter moves. False keeps them in the emitter's space, so they move with it.
     * Default false.
     */
    worldSpace: boolean;
    /** How many of {@link particles} are alive. */
    get particleNum(): number {
        return this.liveCount;
    }
    /** The live particle count behind {@link particleNum}, which the spawner and the step keep. @internal */
    liveCount = 0;
    /**
     * What the emission into the system has come to since its last step. In a step in which nothing
     * is born and something is due in the next, a particle that dies of age stays as it is at the end
     * of its life until then, so that a glow whose particles follow one another is there in every
     * frame. Of a `SharedEffect`'s play, its emission has it.
     * @internal
     */
    _births: Births = NO_BIRTH;
    /** Whether the last step held particles so; {@link _removeEnded} removes them. @internal */
    _holdsEnded = false;
    /** Set by {@link pause}: the renderer skips the system's simulation while true. */
    paused: boolean;
    /** The particle pool; the first {@link particleNum} are alive. Empty while the system runs on the GPU, see {@link simulationTarget}. */
    readonly particles: Array<Particle>;
    /**
     * Column storage shared by this system's particles.
     *
     * @internal The simulation's columns. A behavior uses {@link Particle}.
     */
    readonly store: ParticleStore = new ParticleStore(0);
    /** Where particles are born and which way they start (Unity's Shape module). Default a `SphereEmitter`. */
    emitterShape: EmitterShape;
    /**
     * The node the system lives at; move, parent or disable it to place or hide the effect. After
     * putting another node here, add the system to its renderer again.
     */
    emitter: ParticleEmitter;
    /** What the renderer batches on; read it with {@link getRendererSettings}. @internal */
    rendererSettings: VFXBatchSettings;
    /**
     * Set when a render setting changed, so the renderer moves the system to a matching batch.
     * The system's setters set it; set it yourself after changing {@link getRendererSettings} directly.
     */
    neededToUpdateRender: boolean;
    /** Modules run on every particle each step, in order (`ColorOverLife`, `SizeOverLife`, forces, ...). */
    behaviors: Array<Behavior>;
    /** Emission progress: time in the cycle, burst and distance counters. */
    readonly emissionState: EmissionState;
    /** The emitter's velocity over the last step, which `InheritVelocity` reads. */
    emitterVelocity: Vector3 = new Vector3();

    private prewarmed: boolean;
    private emitEnded: boolean;
    /**
     * Whether `finished` fired for this play; the spawner clears it when a sub emission refills an
     * empty target.
     * @internal
     */
    finishedEventFired = false;
    /** The fixed-step clock: whole steps per frame, start delay and catch-up time. */
    private readonly clock = new SimulationClock();
    private previousEmitterPos?: Vector3;
    private tempEmitterPos: Vector3 = new Vector3();
    private readonly motion = new EmitterMotion();
    /** What it emits in place of its own emission while a `SharedEffect` plays it, else null. */
    private plays: PlayEmission[] | null = null;
    private playParts?: PlayParts;
    /** Makes the newborn particles, see {@link ParticleSpawner}. */
    private readonly spawner = new ParticleSpawner(this);
    /** Decides how many particles each step owes, see {@link EmissionController}. */
    private readonly emission = new EmissionController(this, this.spawner);
    private readonly events = new EventDispatcher();
    private readonly layerMaskProxy: {mask: number};
    private materialRef: ParticleMaterialSource | null = null;
    private sceneRef: Scene | undefined;
    private qualityFactor = 1;
    private destroyed = false;
    /** What the settings that take plain values hold, see {@link generatorSettings}. */
    private readonly generators = {} as GeneratorSettings;
    /** How the behaviors run each step, rebuilt when the list changes. */
    private readonly behaviorPlan = new BehaviorPlan();
    /** @internal **/
    _renderer?: BatchedRenderer;
    /** The {@link trails} and their ribbons, once the system was given any. @internal */
    _ribbons?: ParticleRibbons;
    /** Whether the system runs on the CPU or the GPU, and its simulation there. @internal */
    readonly _simulation = new SimulationHost(this);
    /**
     * Where the particles are simulated (Niagara's Sim Target): `'cpu'`; `'gpu'`, in compute
     * shaders, which carries hundreds of thousands of particles where the CPU carries thousands; or
     * `'auto'`, the GPU when the system's emission makes it faster there. Unset, the default, takes
     * {@link BatchedRenderer.simulationTarget}, which is `'cpu'`.
     *
     * `'auto'` goes by how many particles the rate and the bursts keep alive at once. It chooses when
     * the system starts and at each {@link restart}, and stays with that in between. Particles that
     * come by distance, from {@link emitParticles} or from a parent system are not known beforehand
     * and count as none: tell a system that lives on those `'gpu'`. How many it takes, more for a
     * system with a {@link sortMode}, may change between versions of the library.
     *
     * The effect looks the same on either: the same behaviors, shapes, generators and render modes
     * run on the GPU, on Babylon's WebGPU engine. What cannot run there is simulated on the CPU
     * whatever this says; {@link activeSimulationTarget} tells which it is and
     * {@link simulationFallbackReasons} why. Those are the engines without compute shaders, the
     * Trail render mode, {@link trails} behind the particles, a `particleDied` listener, and behaviors, shapes and
     * generators from outside the library whose class has no WGSL (see {@link BehaviorWGSL}) or, for a
     * generator, that give a start value; also an `ApplyCollision` that asks a physics resolver
     * (its planes run on the GPU), a system that starts sub emitters or moves its particles onto
     * points (`ApplySequences`), a sub emitter simulated in local space, and the systems of an
     * effect a `SharedEffect` holds, or that such an effect emits into unless they are ring
     * buffers, until it is disposed. A world-space sub emitter does run on the GPU, and its parent on the CPU. A system told `'gpu'`
     * here, not by its renderer, that stays on the CPU for any other reason than the engine says so
     * in the console, once. It moves to the GPU when what kept it on the CPU is gone and no
     * particles are lost for good by that: at once if it loops and emits at a rate, or else once
     * it has no particles or starts over. One on `'auto'` moves when it next starts.
     *
     * On the GPU, {@link particles} is empty: the particles are never read back. {@link particleNum}
     * counts them all the same, exactly, except that one a collision's `lifetimeLoss` or a custom
     * behavior's WGSL ends early is counted to the end of its full life. The bounds culling reads are measured on the GPU and a
     * few frames old. Without a {@link sortMode}, particles are drawn in no particular order within
     * the system. A {@link seed} replays the same effect there each time, though not the one it plays
     * on the CPU.
     *
     * Can be changed at any time; the particles alive when the system moves are dropped. Behaviors,
     * shapes and generators can be swapped and edited there as on the CPU, and the particles alive
     * go on with the new ones; only a ring buffer that starts or ends (see
     * {@link RingBufferMode}) drops them, or an edit that has each take more memory when the system
     * is too large for the GPU's buffers then. Other types than before compile new shaders, which the
     * page waits for, a few tenths of a second at most as a rule; the particles stand still meanwhile,
     * or are out of sight if a render setting changed what is drawn of each. To change one every
     * frame, edit it in place rather than replace it: a new object has the shaders written, if not
     * compiled, again. A speed of `VelocityOverLife`, an amount of `Noise` or a {@link cameraOffset}
     * that leaves 0 compiles others too, so animate it from a tiny value.
     *
     * While its first shaders compile a system that goes on emitting runs unseen, for about a second
     * at most; then it stands still until they are there, and emits nothing, not from
     * {@link emitParticles} or a parent system either. A prewarmed system does so from the start. A
     * burst could be over before it was seen, so the page waits for its shaders. Should they not
     * compile, the system plays on the CPU: anew when nothing of it had been seen or, if
     * {@link clear}, {@link endEmit} or a set {@link time} changed it meanwhile, on from there
     * without the particles of its own emission; what {@link emitParticles} had given it since the
     * last {@link clear} is emitted again. {@link BatchedRenderer.warmUp} compiles them ahead, in
     * the background, and spares the first play all of this.
     *
     * It is a choice of the host, not a part of the effect, and is not saved in the effect JSON;
     * `clone()` copies it.
     */
    simulationTarget?: SimulationTarget;

    /**
     * Seconds into the current emission cycle. Setting it jumps emission to that point, as Unity's
     * `Simulate(t)` does for the emission clock: the bursts before it count as fired, the ones
     * after are due again; particles alive stay, and behaviors are not reset. A value that is not
     * a finite, non-negative number is 0; one past the duration wraps on a looping system and is
     * the duration otherwise. A system whose emission has ended stays ended: {@link restart} plays
     * it again.
     */
    set time(time: number) {
        const duration = this.duration;
        let seconds = Number.isFinite(time) && time > 0 ? time : 0;
        if (seconds >= duration) {
            seconds = this.looping ? seconds % duration : duration;
        }
        const state = this.emissionState;
        state.time = seconds;
        state.isBursting = false;
        state.burstIndex = 0;
        state.burstWaveIndex = 0;
        state.burstWaves = undefined;
        this.markBurstsBefore(state, seconds);
        this._simulation.steered();
    }

    get time(): number {
        return this.emissionState.time;
    }

    /** Whether {@link endEmit} ran, or a non-looping system reached the end of its duration. */
    get isEmitEnded(): boolean {
        return this.emitEnded;
    }

    /**
     * Whether continuous or queued emission can still spawn particles before the system is done:
     * its own, or with `state` one a sub emitter runs into this system for a parent particle.
     */
    hasPendingEmission(state?: EmissionState): boolean {
        return this.emission.hasPendingEmission(state);
    }

    /**
     * No particles left and nothing left to emit: a non-looping system that
     * ran its course, or a looping one whose emission was ended with
     * {@link endEmit} and whose last particle has died. Not before the last of the {@link trails}
     * that outlive their particles is gone.
     */
    isFinished(): boolean {
        if (this.hasAnyAlive || this.plays !== null || this.hasPendingSubEmission()) {
            return false;
        }
        // A sub emitter target emits nothing of its own: empty is finished,
        // looping or not. Its parent decides when the effect is done.
        if (this.onlyUsedByOther) {
            return true;
        }
        if (this.looping) {
            return this.emitEnded;
        }
        return !this.hasPendingEmission();
    }

    /**
     * The camera layer mask the particles draw for (Babylon's `mesh.layerMask`), as
     * `system.layers.mask`. Default `0x0fffffff`, every camera's default mask. Systems that differ
     * are batched apart.
     */
    get layers(): {
        /** The mask; setting it moves the system to a matching batch. */
        mask: number;
    } {
        return this.layerMaskProxy;
    }

    /**
     * The particles' main texture, multiplied with their colour; a flipbook when
     * {@link uTileCount} or {@link vTileCount} is above 1. Null draws the colour alone. Systems
     * with different textures are batched apart.
     */
    get texture(): Texture | null {
        return this.rendererSettings.texture;
    }

    set texture(texture: Texture | null) {
        this.rendererSettings.texture = texture;
        this.neededToUpdateRender = true;
    }

    /**
     * A Babylon material the system takes its draw settings from (on a loaded system, the material
     * record of its file): its texture (`albedoTexture`,
     * `diffuseTexture`, `emissiveTexture` or `opacityTexture`), alpha mode, depth flags, alpha test
     * and reflection texture. The material itself
     * is not drawn with; particles always use quarks' own shaders. Null leaves the settings as they
     * are.
     */
    get material(): ParticleMaterialSource | null {
        return this.materialRef;
    }

    set material(material: ParticleMaterialSource | null) {
        this.materialRef = material;
        this.applyMaterialSettings(material);
    }

    /**
     * Columns of the flipbook in {@link texture} (Unity's Texture Sheet Animation tiles). With
     * {@link vTileCount}, a particle draws one cell, picked by {@link startTileIndex} and
     * `FrameOverLife`. A whole number of at least 1; anything else is 1. Default 1. Trails take
     * their cell on the CPU, so a trail's texture is cut the same way.
     */
    get uTileCount(): number {
        return this.rendererSettings.uTileCount;
    }

    set uTileCount(u: number) {
        this.rendererSettings.uTileCount = validTileCount(u);
        this.neededToUpdateRender = true;
    }

    /** Rows of the flipbook in {@link texture}, see {@link uTileCount}. Default 1. */
    get vTileCount(): number {
        return this.rendererSettings.vTileCount;
    }

    set vTileCount(v: number) {
        this.rendererSettings.vTileCount = validTileCount(v);
        this.neededToUpdateRender = true;
    }

    /**
     * Cross-fade between a flipbook's cells instead of cutting from one to the next (Unity's
     * Flip-Book Blending). The last frame that `FrameOverLife` plays fades into the first where the
     * animation goes round: at a frame rate, from one of its `cycles` to the next and, with its
     * `loop`, at the end of the life, where it stays otherwise. Default false. Needs a sheet
     * (`uTileCount` or `vTileCount` above 1); trails cut their cell on the CPU and do not blend.
     */
    get blendTiles(): boolean {
        return this.rendererSettings.blendTiles;
    }

    set blendTiles(v: boolean) {
        this.rendererSettings.blendTiles = v;
        this.neededToUpdateRender = true;
    }

    /**
     * Whether the texture's colour is already multiplied by its alpha (Unity's Alpha Blended
     * Premultiply takes its texture so), and may carry light where its alpha is 0, such as a soft
     * glow. With premultiplied blending the colour is then drawn times the vertex colour and alpha
     * only, as Unity draws it, and the texture's alpha only lets the frame through; other blend
     * modes ignore it. False by default.
     */
    get premultipliedMap(): boolean {
        return this.rendererSettings.premultipliedMap === true;
    }

    set premultipliedMap(premultiplied: boolean) {
        this.rendererSettings.premultipliedMap = premultiplied === true;
        this.neededToUpdateRender = true;
    }

    /**
     * Whether the particle's colour (its start colour, Color over Life and the like, alpha
     * included, times a mesh's vertex colours) is drawn, as a shader that reads the vertex colour
     * draws it: Unity's particle and sprite shaders, Unreal's Particle Color node. Off, a particle
     * is drawn in the texture times the material colour alone, its alpha too, which the alpha test
     * and the blend then read, as Unity's mesh shaders draw one (Legacy Diffuse and its family,
     * Mobile, Unlit and Standard, measured in Unity 6: a particle tinted or faded draws as a white
     * one). Every render mode. True by default.
     */
    get particleColor(): boolean {
        return this.rendererSettings.particleColor !== false;
    }

    set particleColor(particleColor: boolean) {
        this.rendererSettings.particleColor = particleColor !== false;
        this.neededToUpdateRender = true;
    }

    /**
     * The material's colour (Unity's material Color and Tint Color): it multiplies every
     * particle's colour, alpha included, as it is drawn. Given in gamma space like the particles'
     * colours, it is brought into the shader's working space on its own, so under the scene's
     * image processing it multiplies in linear space, as Unity's Linear colour space does. Unlike
     * {@link tint} it belongs to the effect: saved in the effect JSON, and systems with different
     * material colours draw from different batches, though with the same shader. Default white.
     * Set it from any `Color4Like`, such as a Babylon `Color4`; the value is copied, and the one
     * returned is a copy.
     */
    get materialColor(): Color4Like {
        const [r, g, b, a] = this.rendererSettings.materialColor ?? WHITE_MATERIAL_COLOR;
        return {r, g, b, a};
    }

    set materialColor(color: Color4Like) {
        this.rendererSettings.materialColor = validMaterialColor(color);
        this.neededToUpdateRender = true;
    }

    /**
     * How much farther away than it is the system is sorted, in world units: Unity's renderer
     * Sorting Fudge. The renderer draws its transparent systems back to front by the distance from
     * the camera to the centre of each one's bounds, and this is added to that distance: a positive
     * fudge draws the system earlier, under those up to that much farther away, and a negative one
     * later, over those up to that much nearer. An author uses it to keep a glow under the smoke and
     * the smoke over the sparks whichever way the camera turns. Systems with different fudges draw
     * from different batches. Default 0: by distance alone.
     *
     * It decides among systems of one {@link renderOrder}, and among transparent meshes of the scene
     * where their `alphaIndex` equals it. A mesh that was given none has 0 with
     * {@link BatchedRenderer.sortWithSceneMeshes} on; without it Babylon draws such a mesh after
     * every system, whatever the fudge. For a transparent compare of your own, see
     * {@link quarksTransparentSortCompare}.
     */
    get sortingFudge(): number {
        return this.rendererSettings.sortingFudge ?? 0;
    }

    set sortingFudge(fudge: number) {
        this.rendererSettings.sortingFudge = finiteOr0(fudge);
        this.neededToUpdateRender = true;
    }

    /**
     * How much nearer to the camera than it is each particle is drawn, along the line between them,
     * as by Unreal Niagara's Camera Offset; negative draws it farther away. In the emitter's units:
     * the distance scales with the emitter, as the particles' sizes do. Keeps a glow behind a
     * figure, or a flash in front of it, whichever way the camera turns, where a glow placed at the
     * figure is cut by it along a line. Only the picture moves: the simulation, sub emitters and the
     * order among other systems go by where the particles are. Applies in every render mode, to both
     * ends of a beam, by the camera the scene draws first, and is taken in with each update: while
     * nothing updates the renderer and the camera moves, call `BatchedRenderer.refreshBatches`.
     * Default 0.
     */
    get cameraOffset(): number {
        return this.cameraOffsetValue;
    }

    set cameraOffset(offset: number) {
        this.cameraOffsetValue = finiteOr0(offset);
    }

    private cameraOffsetValue = 0;

    /**
     * What {@link materialColor} is multiplied by, alpha included, once it is in the shader's
     * working space: an intensity that brightens the material in linear space under the scene's
     * image processing, where a colour above 1 in gamma space would grow by its power curve.
     * Unity's legacy particle shaders double their Tint Color in linear space: a material colour
     * of that tint with a scale of 2. At least 0; default 1.
     */
    get materialColorScale(): number {
        return this.rendererSettings.materialColorScale ?? 1;
    }

    set materialColorScale(scale: number) {
        this.rendererSettings.materialColorScale = validMaterialColorScale(scale);
        this.neededToUpdateRender = true;
    }

    /**
     * Fade particles out as they near the scene behind them (Unity's Soft Particles, Unreal's
     * Depth Fade), between {@link softNearFade} and {@link softFarFade}. Needs a depth texture on
     * the renderer, see `BatchedRenderer.setDepthTexture`; without one particles draw hard.
     * Default false.
     */
    get softParticles(): boolean {
        return this.rendererSettings.softParticles;
    }

    set softParticles(v: boolean) {
        this.rendererSettings.softParticles = v;
        this.neededToUpdateRender = true;
    }

    /**
     * The order this system's particles are drawn in (Unity's Sort Mode), `'none'` by default. Alpha
     * blended smoke wants `'distance'`; additive effects need nothing. Each system's particles are
     * sorted among themselves, on the CPU or on the GPU, wherever they are simulated. Systems with
     * different modes are batched apart. See {@link SortMode}.
     */
    get sortMode(): SortMode {
        return this.rendererSettings.sortMode ?? 'none';
    }

    set sortMode(mode: SortMode) {
        this.rendererSettings.sortMode = validSortMode(mode);
        this.neededToUpdateRender = true;
    }

    /**
     * Which faces of a mesh particle are drawn (Unity's Render Face): `'both'` by default,
     * `'front'` to cull the back faces of a closed mesh, `'back'` to see only its inside. Applies
     * to the Mesh render mode; the other modes draw both faces. See {@link RenderFace}. Saved in
     * the effect JSON only when not `'both'`.
     */
    get renderFace(): RenderFace {
        return this.rendererSettings.renderFace ?? 'both';
    }

    set renderFace(face: RenderFace) {
        this.rendererSettings.renderFace = validRenderFace(face);
        this.neededToUpdateRender = true;
    }

    /**
     * The axes a mesh particle's rotation is measured in and a billboard's quad is laid along
     * (Unity's renderer Render Alignment): `'simulation'` by default (the system's simulation
     * space, as quarks always drew meshes; billboards face the camera), `'view'` to lay each mesh
     * along the camera's axes so a flat quad faces the camera, `'world'` for the world axes,
     * `'local'` for the emitter's axes even in a world-space system. A `'world'` or `'local'`
     * billboard lies in those axes' XY plane instead of facing the camera. Applies to the Mesh and
     * BillBoard render modes; the other modes ignore it. Systems that differ are batched apart. See
     * {@link RenderAlignment}. Saved in the effect JSON only when not `'simulation'`.
     */
    get renderAlignment(): RenderAlignment {
        return this.rendererSettings.renderAlignment ?? 'simulation';
    }

    set renderAlignment(alignment: RenderAlignment) {
        this.rendererSettings.renderAlignment = validRenderAlignment(alignment);
        this.neededToUpdateRender = true;
    }

    /**
     * Smallest size a billboard or stretched particle is drawn at, as a
     * fraction of the viewport height (Unity's Min Particle Size); 0 by
     * default. Keeps distant sparks from vanishing. Meshes and trails ignore it.
     */
    get minParticleSize(): number {
        return this.rendererSettings.minParticleSize ?? 0;
    }

    set minParticleSize(size: number) {
        this.rendererSettings.minParticleSize = Math.max(0, size);
        this.neededToUpdateRender = true;
    }

    /**
     * Largest size a billboard or stretched particle is drawn at, as a fraction
     * of the viewport height (Unity's Max Particle Size, 0.5 there); unlimited
     * by default. Keeps a close particle from filling the screen. Meshes and
     * trails ignore it.
     */
    get maxParticleSize(): number {
        return this.rendererSettings.maxParticleSize ?? Infinity;
    }

    set maxParticleSize(size: number) {
        this.rendererSettings.maxParticleSize = size > 0 ? size : Infinity;
        this.neededToUpdateRender = true;
    }

    /**
     * Billboard pivot in particle-size units (Unity's renderer Pivot), see
     * {@link VFXBatchSettings.pivot}. Assign a new vector to change it: editing
     * the returned one in place does not reach the renderer.
     */
    get pivot(): Vector3Like | undefined {
        return this.rendererSettings.pivot;
    }

    set pivot(v: Vector3Like | undefined) {
        this.rendererSettings.pivot = nonZeroPivot(v);
        this.neededToUpdateRender = true;
    }

    /**
     * How mesh particles are lit: `'fixed'` (the default — the renderer's
     * light, see {@link BatchedRenderer.setMeshLighting}), `'unlit'` (texture
     * times colour, for emissive meshes) or `'scene'` (the scene's first
     * directional or hemispheric light). Saved with the material in the effect
     * JSON. Other render modes ignore it.
     */
    get lighting(): MeshLighting {
        return this.rendererSettings.lighting ?? 'fixed';
    }

    set lighting(lighting: MeshLighting) {
        this.rendererSettings.lighting = validLighting(lighting);
        this.neededToUpdateRender = true;
    }

    /**
     * Rim (Fresnel) term on mesh particles — a glowing edge (`mode: 'add'`) or
     * an outline (`'mix'`), see {@link MeshRim}. Undefined (the default) draws
     * none. Fields left out of an assigned rim take their defaults; assign a
     * new object to change it, editing the returned one does not reach the
     * renderer. Saved with the material in the effect JSON. Other render modes
     * ignore it.
     */
    get rim(): MeshRim | undefined {
        return this.rendererSettings.rim;
    }

    set rim(rim: Partial<MeshRim> | undefined) {
        this.rendererSettings.rim = normalizeMeshRim(rim);
        this.neededToUpdateRender = true;
    }

    /**
     * Trails behind the particles, which are drawn as well (Unity's Trails module in Particles
     * mode, Niagara's Ribbon Renderer next to a Sprite Renderer): sparks, embers or meshes that
     * draw their way, with a material of the trails' own. Undefined (the default): none. Settings left
     * out take their defaults, see {@link ParticleTrailsParameters}; what is given is copied, so
     * assign a new object to change one, `system.trails = {...system.trails, ratio: 0.5}`. The copy has
     * every setting as it was, `depthWrite` too, which no longer follows `transparent` then: give both. The
     * trails there are go on with it; one of another `worldSpace` starts them over. Saved in the effect JSON.
     *
     * Applies in every render mode but Trail, which draws nothing but trails and ignores this. The
     * trails take from the system what is not theirs to set: {@link renderOrder},
     * {@link renderingGroupId}, {@link layers}, {@link sortingFudge}, {@link cameraOffset},
     * {@link tint}, fog, image processing, the soft particle settings, {@link cullingMode} and
     * {@link rendererEnabled}. They are drawn just before the particles, so under them where both blend.
     *
     * {@link particles} and {@link particleNum} count particles only. Where the trails outlive those
     * (`dieWithParticles: false`), the system finishes once the last has run out.
     *
     * A system with trails is simulated on the CPU, whatever its {@link simulationTarget}, which matters for one of
     * tens of thousands of particles. The trails cost about what as many particles of the Trail render
     * mode do: several milliseconds a frame for a thousand trails of 30 points each. Raise
     * `minVertexDistance`, or lower `ratio` or `lifetime`, for fewer points. They are a draw of their
     * own, and transparent systems that would share a draw no longer do, as each one's trails come
     * between. In {@link BatchedRenderer.batches}, the `systems` of a trail batch hold a stand-in for
     * them, which has the particles and the emitter of a system but not all of its members.
     *
     * @example
     * ```ts
     * sparks.trails = {
     *     lifetime: new ConstantValue(0.3),
     *     widthOverTrail: new PiecewiseBezier([[new Bezier(1, 0.66, 0.33, 0), 0]]),
     *     texture: glow,
     * };
     * ```
     */
    get trails(): ParticleTrails | undefined {
        return this._ribbons?.settings;
    }

    set trails(trails: ParticleTrailsParameters | undefined) {
        const settings = normalizeTrails(trails);
        if (settings !== undefined || this._ribbons !== undefined) {
            (this._ribbons ??= new ParticleRibbons(this)).assign(settings);
            this.neededToUpdateRender = true;
        }
    }

    /** Whether trails go behind the particles: they are set, and it is not trails alone that are drawn. @internal */
    get _hasTrails(): boolean {
        return this.trails !== undefined && this.rendererSettings.renderMode !== RenderMode.Trail;
    }

    /** Whether there is a particle, or a trail of one that died. */
    private get hasAnyAlive(): boolean {
        return this.liveCount > 0 || (this._ribbons !== undefined && this._ribbons.particleNum > 0);
    }

    /**
     * How the main map is laid over the particle, see {@link TextureUV}: its
     * UV channel, tiling and offset (Unity's Tiling / Offset) and a scroll on
     * the renderer's clock (Unreal's Panner), for flowing energy, lava or a
     * smear running along a mesh. A scrolled or tiled map should repeat. On a
     * sprite sheet (UV channel 0) the layout applies to the sheet's UV, so a
     * scroll or tiling there runs into the neighbouring cells. Undefined (the
     * default), or the identity: the map as drawn. Fields left out take their
     * defaults; assign a new object to change it. Saved with the material in
     * the effect JSON.
     */
    get mapUV(): TextureUV | undefined {
        return this.rendererSettings.mapUV;
    }

    set mapUV(uv: Partial<TextureUV> | undefined) {
        this.rendererSettings.mapUV = normalizeMapUV(uv);
        this.neededToUpdateRender = true;
    }

    /**
     * Colour ramp the map is recoloured through (a gradient map), see
     * {@link ParticleGradientMap}: a channel of the map, or its luminance,
     * picks a colour along U of the ramp; the particle colour still tints the
     * result. One greyscale or channel-packed texture then serves every
     * palette. Undefined (the default), or without a ramp: none. Assign a new
     * object to change it. Saved with the material in the effect JSON.
     */
    get gradientMap(): ParticleGradientMap | undefined {
        return this.rendererSettings.gradientMap;
    }

    set gradientMap(gradientMap: Partial<ParticleGradientMap> | undefined) {
        this.rendererSettings.gradientMap = normalizeGradientMap(gradientMap);
        this.neededToUpdateRender = true;
    }

    /**
     * Alpha erosion, see {@link ParticleErosion}: the particle's alpha decides
     * how much of the shape is left rather than how transparent it is, so a
     * `ColorOverLife` alpha curve dissolves the shape through a noise mask or
     * wipes it through a gradient one — and an effect told to stop can fade
     * out that way. Bound to custom data (`bind.level`, see
     * {@link ParticleErosion.bind}), each particle erodes on its own curve
     * and its alpha stays a transparency. Undefined (the default): alpha is
     * plain transparency. Fields left out take their defaults; assign a new
     * object to change it.
     * Saved with the material in the effect JSON.
     */
    get erosion(): ParticleErosion | undefined {
        return this.rendererSettings.erosion;
    }

    set erosion(erosion: ParticleErosionOptions | undefined) {
        this.rendererSettings.erosion = normalizeErosion(erosion);
        this.neededToUpdateRender = true;
    }

    /**
     * Map UV distortion, see {@link ParticleUVDistortion}: a scrolling noise
     * texture pushes the map's UV about, for heat shimmer and licking,
     * breathing shapes. Undefined (the default), or without a map: none.
     * Fields left out take their defaults; assign a new object to change it.
     * Saved with the material in the effect JSON.
     */
    get uvDistortion(): ParticleUVDistortion | undefined {
        return this.rendererSettings.uvDistortion;
    }

    set uvDistortion(distortion: ParticleUVDistortionOptions | undefined) {
        this.rendererSettings.uvDistortion = normalizeUVDistortion(distortion);
        this.neededToUpdateRender = true;
    }

    /**
     * Texture mask, see {@link ParticleMask}: one channel of a second texture, laid by its own
     * {@link TextureUV}, scales the map's alpha before the gradient map and erosion read it, so a
     * scrolling, distorted map runs through a still shape (Shader Graph's mask, Unreal's masked
     * panner). Undefined (the default), or without a map: none. Every render mode. Fields left
     * out take their defaults; assign a new object to change it. Saved with the material in the
     * effect JSON (format 4).
     */
    get mask(): ParticleMask | undefined {
        return this.rendererSettings.mask;
    }

    set mask(mask: ParticleMaskOptions | undefined) {
        this.rendererSettings.mask = normalizeSurfaceLayer('mask', mask);
        this.neededToUpdateRender = true;
    }

    /** The mean scale of the emitter's matrix for a world-space system, else 1. */
    private measureMotionScale(emitterMatrix: Matrix4): number {
        return this.worldSpace ? meanScale(emitterMatrix) : 1;
    }

    /**
     * Distance in world units in front of the scene at which a soft particle is fully faded out,
     * at least 0. Default 0. A live parameter: changing it on a system alone in its batch keeps
     * the batch and its material (see {@link VFXBatchSettings}).
     */
    get softNearFade(): number {
        return this.rendererSettings.softNearFade;
    }

    set softNearFade(v: number) {
        this.rendererSettings.softNearFade = validSoftFade(v, 0);
        this.neededToUpdateRender = true;
    }

    /**
     * Distance in world units in front of the scene at which a soft particle is fully opaque, at
     * least 0. Default 1 (Unreal's Depth Fade distance): the particle fades over the last unit
     * before the scene. A value at or below {@link softNearFade} cuts the particle off at that
     * distance instead of fading it. A live parameter, like `softNearFade`.
     */
    get softFarFade(): number {
        return this.rendererSettings.softFarFade;
    }

    set softFarFade(v: number) {
        this.rendererSettings.softFarFade = validSoftFade(v, DEFAULT_SOFT_FAR_FADE);
        this.neededToUpdateRender = true;
    }

    /**
     * The mesh particles' positions, three values per vertex.
     * Setting it restarts the system. A new geometry with a different vertex
     * count drops UV sets, normals, vertex colours and indices that no longer fit it: the first
     * UV set falls back to zeros, the second to none, the normals to +Z, the colours to none, the
     * indices to the vertex sequence. Assign {@link instancingUVs}, {@link instancingUVs2},
     * {@link instancingColors} and {@link instancingIndices} after it.
     */
    get instancingGeometry(): Float32Array {
        return this.rendererSettings.instancingGeometry;
    }

    set instancingGeometry(geometry: Float32Array) {
        this.restartKeepingPause();
        const settings = this.rendererSettings;
        const uvLength = (geometry.length / 3) * 2;
        const previous = settings.instancingGeometry;
        settings.instancingGeometry = geometry;
        // The indices belong to the geometry they were set with: a geometry with another vertex
        // count, or one the indices point past, takes its own sequence. Assign
        // {@link instancingIndices} after it for an indexed mesh.
        if (geometry.length !== previous.length || !indicesFit(settings.instancingIndices, geometry.length / 3)) {
            settings.instancingIndices = ensureTriangleIndices(geometry);
        }
        // Sets that no longer fit, or that were the old geometry's fallbacks, move to the new one's.
        if (settings.instancingUVs?.length !== uvLength || isFallbackUVs(settings.instancingUVs, previous)) {
            settings.instancingUVs = fallbackUVsForPositions(geometry);
        }
        if (
            settings.instancingNormals &&
            (settings.instancingNormals.length !== geometry.length ||
                isFallbackNormals(settings.instancingNormals, previous))
        ) {
            settings.instancingNormals = fallbackNormalsForPositions(geometry);
        }
        if (settings.instancingUVs2 && settings.instancingUVs2.length !== uvLength) {
            settings.instancingUVs2 = undefined;
        }
        if (settings.instancingColors && settings.instancingColors.length !== (geometry.length / 3) * 4) {
            settings.instancingColors = undefined;
        }
        this.ensureMeshNormals();
        this.neededToUpdateRender = true;
    }

    /**
     * Gives a mesh system normals when it has none, +Z per vertex, so the mesh shader always has
     * the attribute it reads. Called on construction and when the render mode or geometry changes.
     */
    private ensureMeshNormals(): void {
        const settings = this.rendererSettings;
        if (settings.renderMode === RenderMode.Mesh && !settings.instancingNormals) {
            settings.instancingNormals = fallbackNormalsForPositions(settings.instancingGeometry);
        }
    }

    /**
     * {@link restart} for a setting that rebuilds the particles: the system is cleared and rewound,
     * but a paused system stays paused, and a stopped one stays stopped.
     */
    private restartKeepingPause(): void {
        const paused = this.paused;
        this.restart();
        this.particles.length = 0;
        this.paused = paused;
    }

    /**
     * The mesh particles' triangle indices into {@link instancingGeometry}. Mesh systems that share
     * positions but not indices (sub-meshes of one vertex buffer) are batched apart.
     */
    get instancingIndices(): Uint32Array | Uint16Array {
        return this.rendererSettings.instancingIndices;
    }

    set instancingIndices(indices: Uint32Array | Uint16Array) {
        this.rendererSettings.instancingIndices = indices;
        this.neededToUpdateRender = true;
    }

    /** The mesh particles' first UV set, two values per vertex. */
    get instancingUVs(): Float32Array {
        return this.rendererSettings.instancingUVs ?? fallbackUVsForPositions(this.rendererSettings.instancingGeometry);
    }

    set instancingUVs(uvs: Float32Array) {
        this.rendererSettings.instancingUVs = uvs;
        this.neededToUpdateRender = true;
    }

    /** The mesh particles' second UV set, read by textures on UV channel 1; see `UVChannel`. */
    get instancingUVs2(): Float32Array | undefined {
        return this.rendererSettings.instancingUVs2;
    }

    set instancingUVs2(uvs: Float32Array | undefined) {
        this.rendererSettings.instancingUVs2 = uvs;
        this.neededToUpdateRender = true;
    }

    /**
     * The mesh particles' vertex colours, `r, g, b, a` per vertex from 0 to 1, or none. A mesh
     * particle's colour at a vertex is its own times the vertex's, as Unity draws a particle mesh
     * that has vertex colours, so a mesh can fade out toward its ends. The values are linear and
     * taken as they are: unlike the particle colour, given in gamma space, they are not converted,
     * as Unity takes them in its Linear colour space and glTF stores `COLOR_0`. A set that does
     * not hold four values per vertex is left out, with a warning. Systems whose colours are not
     * the same array are batched apart.
     */
    get instancingColors(): Float32Array | undefined {
        return this.rendererSettings.instancingColors;
    }

    set instancingColors(colors: Float32Array | undefined) {
        this.rendererSettings.instancingColors = colors;
        this.neededToUpdateRender = true;
    }

    /**
     * Babylon alpha mode the particles blend with: `Constants.ALPHA_ADD` (the default) for glows,
     * `Constants.ALPHA_COMBINE` for smoke and anything alpha blended. Systems that differ are
     * batched apart.
     */
    get blending(): number {
        return this.rendererSettings.materialBlendMode;
    }

    set blending(blending: number) {
        this.rendererSettings.materialBlendMode = blending;
        this.neededToUpdateRender = true;
    }

    /**
     * Whether the particles draw in the transparent pass, blended by {@link blending}; false
     * draws them opaque, with blending off. Default true, or the material's `needAlphaBlending`.
     * Systems that differ are batched apart.
     */
    get transparent(): boolean {
        return this.rendererSettings.materialTransparent;
    }

    set transparent(transparent: boolean) {
        this.rendererSettings.materialTransparent = transparent;
        if (!this.depthWriteChosen) {
            this.rendererSettings.materialDepthWrite = !transparent;
        }
        this.neededToUpdateRender = true;
    }

    /**
     * Whether particles are hidden behind nearer geometry; false draws them over everything
     * (Unity's `ZTest Always`), for overlays and effects seen through walls. Default true, or the
     * material's `disableDepthTest` inverted. Systems that differ are batched apart.
     */
    get depthTest(): boolean {
        return this.rendererSettings.materialDepthTest;
    }

    set depthTest(depthTest: boolean) {
        this.rendererSettings.materialDepthTest = depthTest;
        this.neededToUpdateRender = true;
    }

    /**
     * Whether particles write depth, so later draws are hidden behind them. Until it is set (here,
     * as a parameter or by a material's `disableDepthWrite`), it follows {@link transparent}, as a
     * Unity particle material's ZWrite follows its surface type: an opaque or cutout system writes
     * depth, so a mesh's far faces never show through its near ones and cut-out leaves stand in
     * front of each other; a transparent one does not. Systems that differ are batched apart.
     */
    get depthWrite(): boolean {
        return this.rendererSettings.materialDepthWrite;
    }

    set depthWrite(depthWrite: boolean) {
        this.depthWriteChosen = true;
        this.rendererSettings.materialDepthWrite = depthWrite;
        this.neededToUpdateRender = true;
    }

    /** Whether {@link depthWrite} has been set; until it is, it follows {@link transparent}. */
    private depthWriteChosen = false;

    /**
     * Alpha below which a fragment is discarded (Unity's Alpha Clip Threshold), 0…1; 0 (the
     * default, or the material's `alphaCutOff`) discards nothing but fragments under 0.01, which no
     * blend mode can show except additive ones with a bright colour. Switching it on or off
     * rebuilds the batch's material; a change between non-zero cutoffs on a system alone in its
     * batch is written to the material in place.
     */
    get alphaTest(): number {
        return this.rendererSettings.materialAlphaTest;
    }

    set alphaTest(cutoff: number) {
        this.rendererSettings.materialAlphaTest = validAlphaTest(cutoff);
        this.neededToUpdateRender = true;
    }

    /**
     * How each particle is drawn (Unity's Render Mode): a camera-facing billboard, a stretched
     * billboard, a horizontal or vertical billboard, a mesh, a trail or a beam, see
     * {@link RenderMode}. Changing it gives {@link rendererEmitterSettings} the new mode's
     * defaults, and switching to or from a trail restarts the system. Switching to a mesh makes
     * {@link startRotation} an `AxisAngleGenerator` about Y, and switching away from one sets it to 0.
     */
    get renderMode(): RenderMode {
        return this.rendererSettings.renderMode;
    }

    set renderMode(renderMode: RenderMode) {
        if (this.rendererSettings.renderMode !== renderMode) {
            let needRestart = false;
            if (this.rendererSettings.renderMode === RenderMode.Trail) {
                needRestart = true;
            }
            if (this.rendererSettings.renderMode === RenderMode.Mesh) {
                this.startRotation = new ConstantValue(0);
            }
            switch (renderMode) {
                case RenderMode.Trail:
                    this.rendererEmitterSettings = {startLength: new ConstantValue(30), followLocalOrigin: false};
                    needRestart = true;
                    break;
                case RenderMode.Mesh:
                    this.rendererEmitterSettings = {};
                    this.startRotation = new AxisAngleGenerator(new Vector3(0, 1, 0), new ConstantValue(0));
                    break;
                case RenderMode.StretchedBillBoard:
                    this.rendererEmitterSettings = {speedFactor: 0, lengthFactor: STRETCHED_LENGTH_FACTOR};
                    break;
                case RenderMode.BillBoard:
                case RenderMode.VerticalBillBoard:
                case RenderMode.HorizontalBillBoard:
                case RenderMode.Beam:
                    this.rendererEmitterSettings = {};
                    break;
            }
            this.rendererSettings.renderMode = renderMode;
            if (needRestart) {
                this.restartKeepingPause();
            }
            this.ensureMeshNormals();
            this.neededToUpdateRender = true;
        }
    }

    /**
     * The batch mesh's `alphaIndex`: among the transparent meshes of one rendering group, lower
     * draws first, whatever the distance (Unity's Order in Layer). Default 0. Systems that differ
     * are batched apart.
     *
     * An order for each layer of an effect also saves draw calls where many copies of it play: the
     * smoke of them all is drawn in one call and then all their flames, where by distance alone the
     * layers of near and far copies alternate, a call for each stretch.
     *
     * A transparent mesh of the scene, such as water or glass, has the highest `alphaIndex` there is
     * until it is given one, so it is drawn after the particles and over them, those in front of it
     * too. With {@link BatchedRenderer.sortWithSceneMeshes} on it has 0 instead and is sorted by
     * distance with the systems of order 0, and those of a higher order are drawn over it. Without
     * the option, giving the mesh the systems' order (`water.alphaIndex = 0`) sorts it with them too,
     * but systems that share a batch stay in one draw, on one side of it.
     */
    get renderOrder(): number {
        return this.rendererSettings.renderOrder;
    }

    set renderOrder(renderOrder: number) {
        this.rendererSettings.renderOrder = renderOrder;
        this.neededToUpdateRender = true;
    }

    /**
     * Babylon rendering group the particles draw in (`mesh.renderingGroupId`),
     * 0 by default. Use it to draw an effect after the scene's other transparent
     * meshes, or before an overlay group.
     */
    get renderingGroupId(): number {
        return this.rendererSettings.renderingGroupId;
    }

    set renderingGroupId(group: number) {
        this.rendererSettings.renderingGroupId = group;
        this.neededToUpdateRender = true;
    }

    /**
     * Whether the scene's fog applies to the particles, as it does to any other
     * mesh; true by default. Additive particles fade toward black rather than
     * the fog colour. Saved in the effect JSON only when switched off.
     */
    get applyFog(): boolean {
        return this.rendererSettings.applyFog;
    }

    set applyFog(apply: boolean) {
        this.rendererSettings.applyFog = apply;
        this.neededToUpdateRender = true;
    }

    /**
     * Whether the particles' material applies the scene's image processing (exposure, contrast,
     * tone mapping, vignette, colour curves, colour grading, dithering of
     * `scene.imageProcessingConfiguration`), as Babylon's own particle systems and materials do;
     * true by default. A scene whose configuration does nothing leaves the colour as it is, and
     * one applied by a post process gets the colour in linear space. Particles that multiply the
     * frame (`ALPHA_MULTIPLY`) are a factor rather than light and are not tone mapped.
     *
     * As in Babylon, the processing runs on each particle before it is blended: tone mapping
     * clamps an HDR colour to the displayable range, and an additive particle picks up what the
     * configuration does to black (a contrast below 1, colour curves or an
     * opaque vignette lift it). The configuration is the scene's;
     * there is no per-system one.
     *
     * Switched off, the material writes its colour as authored, and leaves it in gamma space under
     * a post process, which still processes the frame the particles are in. To keep particles out
     * of a post process, draw them with a camera the pipeline is not attached to. Saved in the
     * effect JSON only when switched off.
     */
    get applyImageProcessing(): boolean {
        return this.rendererSettings.applyImageProcessing !== false;
    }

    set applyImageProcessing(apply: boolean) {
        this.rendererSettings.applyImageProcessing = apply;
        this.neededToUpdateRender = true;
    }

    /**
     * Multiplier on the time this system is advanced by (Unity's Simulation
     * Speed): 2 runs the effect twice as fast, 0 freezes it without pausing the
     * renderer. 1 by default; saved in the effect JSON only when it differs. A
     * negative or NaN speed is read as 0, and the clock does not run backwards. From 0 the system
     * goes on as after a {@link pause}: from where its emitter is by then.
     */
    get playbackSpeed(): number {
        return this.playbackSpeedValue;
    }

    set playbackSpeed(speed: number) {
        this.runAt(speed > 0 && speed < Infinity ? speed : 0, this.timeDilationValue);
    }

    private playbackSpeedValue = 1;

    /**
     * A runtime multiplier on {@link playbackSpeed} that is not part of the effect: what a
     * timeline, a slow-motion moment or a game's pause menu sets on a system it plays, like
     * Unreal's Custom Time Dilation or Unity's `VisualEffect.playRate`. The system runs at
     * `playbackSpeed * timeDilation`. 1 by default; never saved, cloned or loaded. A negative,
     * NaN or infinite value is read as 0, which freezes the system as a {@link playbackSpeed} of 0
     * does. A `QuarksPrefab` sets it to its `timeScale` on the systems of its tracks.
     */
    get timeDilation(): number {
        return this.timeDilationValue;
    }

    set timeDilation(dilation: number) {
        this.runAt(this.playbackSpeedValue, dilation > 0 && dilation < Infinity ? dilation : 0);
    }

    private timeDilationValue = 1;

    private runAt(playbackSpeed: number, timeDilation: number): void {
        const stoodStill = this.playbackSpeedValue * this.timeDilationValue === 0;
        this.playbackSpeedValue = playbackSpeed;
        this.timeDilationValue = timeDilation;
        if (stoodStill && playbackSpeed * timeDilation > 0) {
            this.forgetWay();
        }
    }

    /**
     * Runtime multiplier on how many particles the system emits: bursts,
     * emission over time and over distance alike. Unlike
     * {@link setQualityFactor}, which only ever thins an effect, it may go
     * above 1 to make a stronger version of the same effect. The two multiply.
     * 1 by default; a negative or NaN value counts as 0. Not saved in the effect JSON; copied by
     * {@link clone}.
     */
    get emissionMultiplier(): number {
        return this.emissionMultiplierValue;
    }

    set emissionMultiplier(multiplier: number) {
        this.emissionMultiplierValue = Number.isFinite(multiplier) && multiplier >= 0 ? multiplier : 0;
    }

    private emissionMultiplierValue = 1;

    /** What this system does while off screen, see {@link CullingMode}. `'always'` by default. */
    cullingMode: CullingMode = 'always';

    /**
     * Whether the system draws its particles, as Unity's `ParticleSystemRenderer.enabled`; true by
     * default. A system that does not still simulates in its renderer: its particles live, move,
     * run their behaviors, fire their sub emitters and events, and keep it alive, but it holds no
     * batch, material or buffers and costs no draw call. Off screen it is never paused, whatever its
     * {@link cullingMode}, as there is nothing of it to see, and a warm-up compiles nothing for it.
     * A driver whose particles only start sub emitters is the use: one system that places hits,
     * each hit the targets' whole effect.
     */
    get rendererEnabled(): boolean {
        return this.rendererEnabledValue;
    }

    set rendererEnabled(enabled: boolean) {
        const value = enabled !== false;
        if (value === this.rendererEnabledValue) {
            return;
        }
        this.rendererEnabledValue = value;
        // At once rather than at the next step: a paused or frozen system leaves its batch too.
        if (!this.destroyed) {
            this._renderer?.updateSystem(this);
        }
    }

    private rendererEnabledValue = true;

    /** What the emitter's scale does to the system, see {@link ScalingMode}. `'local'` by default. */
    scalingMode: ScalingMode = 'local';

    /**
     * What world-space forces are multiplied by this step: the mean of the axes
     * of the scale the {@link scalingMode} applies (the emitter's own in `'local'`, its world scale
     * in `'hierarchy'`, 1 in `'shape'`) in a world-space system, 1 in a local-space one, whose
     * emitter matrix scales them already. Updated before every simulation step.
     */
    motionScale = 1;

    /**
     * Whether each particle starts turned along the direction its shape sends
     * it (Unity's Align To Direction): a mesh particle's +Z is pointed along
     * the velocity, a billboard's top is turned toward it in the emitter's XY
     * plane. The start rotation is applied on top. A particle with no speed is
     * left as it is. False by default.
     */
    alignToDirection = false;

    /**
     * The axis a number rotation turns a mesh particle about, see {@link RotationAxis}. `'z'` by
     * default; `'emission'` picks it per particle at birth, as Unity does for a mesh particle when
     * its Shape module is on.
     */
    rotationAxis: RotationAxis = 'z';

    private seedValue?: number;
    /** The system's own generator while it steps, when seeded; see {@link seed}. */
    private rng?: RandomSource;

    /**
     * Seed for this system's own random generator. Set, every roll the system
     * makes while it steps (spawn positions, interval values, random colours
     * and rotations, burst probability) comes from a generator started from
     * this seed, and restarted with it on {@link restart}: the effect plays out
     * identically every time, on every machine running the same minor version —
     * for replays, lock-step multiplayer and reproducible tests. A minor may draw
     * in a different order (see STABILITY.md). That holds for the CPU: simulated on the GPU
     * (see {@link simulationTarget}) the same seed gives another play than on the CPU, the same one
     * each time on one device but rounded differently on another, so keep replays and lock-step
     * peers on `simulationTarget: 'cpu'`. Systems this one emits into roll on
     * its generator too. Unset (the default), rolls come from the global source
     * (`setRandomSource` in quarks.core). Saved in the effect JSON when set.
     * The behaviors roll on the same generator, and the ones with their own
     * randomness (a `TurbulenceField`'s noise) are built from their own seed,
     * so the whole effect is covered. A sub emitter simulated on the GPU does not roll on its
     * parent's generator: give it a seed of its own and restart it together with the parent.
     */
    get seed(): number | undefined {
        return this.seedValue;
    }

    set seed(seed: number | undefined) {
        this.seedValue = seed;
        this.rng = seed === undefined ? undefined : createSeededRandom(seed);
        // Seeded before it has played: roll the system-level values on the new generator, so the
        // first play matches every restart. (The constructor sets the seed before they exist.)
        if (this.emissionState !== undefined && this.emissionState.time === 0 && this.particleNum === 0) {
            this.emission.memory.length = 0;
            this.initSystemGenerators();
        }
        this._simulation.reseed();
    }

    /**
     * Set by the renderer each frame: true while no active camera sees the
     * system's bounds and its {@link cullingMode} is not `'always'`.
     * @internal
     */
    culled = false;

    /**
     * Time per frame a system coming back into view may spend on the steps it
     * missed, in milliseconds, when it is advanced without a renderer. The
     * {@link BatchedRenderer} shares its own budget among all its systems
     * instead. Steps that do not fit are dropped, not deferred.
     */
    static catchUpBudgetMs = 2;

    /**
     * A performance guard on {@link prewarm}, for every system: the most of a cycle it simulates
     * before the first frame, in seconds. A longer cycle is warmed up over its last
     * `maxPrewarmSeconds` only, with the burst waves before that counted as fired, so a long
     * looping effect does not stall its first frame. 10 by default; raise it in an app whose
     * effects have longer cycles and particles that live longer than that. It is not an effect's
     * own warm-up time, which is {@link prewarmTime}, and is not saved with one.
     */
    static maxPrewarmSeconds = 10;

    /** What the system draws covers, for culling. See {@link getWorldBounds}. @internal */
    readonly bounds = new BoundsTracker();

    constructor(parameters: ParticleSystemParameters) {
        this.sceneRef = parameters.scene;
        this.layerMaskProxy = {mask: parameters.layerMask ?? 0x0fffffff};
        Object.defineProperty(this.layerMaskProxy, 'mask', {
            enumerable: true,
            get: () => this.rendererSettings.layerMask,
            set: (mask: number) => {
                this.rendererSettings.layerMask = mask;
                this.neededToUpdateRender = true;
            },
        });

        this.stopAction = validStopAction(parameters.stopAction);
        this.duration = parameters.duration ?? 1;
        this.startDelay = parameters.startDelay ?? 0;
        this.looping = parameters.looping ?? true;
        this.prewarm = parameters.prewarm ?? false;
        this.prewarmTime = parameters.prewarmTime ?? 0;
        this.startLife = parameters.startLife ?? 5;
        this.startSpeed = parameters.startSpeed ?? 0;
        this.startRotation = parameters.startRotation ?? 0;
        this.startSize = parameters.startSize ?? 1;
        this.startColor = parameters.startColor ?? {r: 1, g: 1, b: 1, a: 1};
        this.emissionOverTime = parameters.emissionOverTime ?? 10;
        this.emissionOverDistance = parameters.emissionOverDistance ?? 0;
        this.emissionBursts = normalizeBursts(parameters.emissionBursts);
        this.maxParticles = validMaxParticles(parameters.maxParticles);
        this.ringBufferMode = validRingBufferMode(parameters.ringBufferMode);
        this.ringBufferLoopRange = validLoopRange(parameters.ringBufferLoopRange);
        this.onlyUsedByOther = parameters.onlyUsedByOther ?? false;
        this.emitterShape = parameters.shape ?? new SphereEmitter();
        this.behaviors = parameters.behaviors ?? [];
        this.worldSpace = parameters.worldSpace ?? false;
        this.rendererEmitterSettings = parameters.rendererEmitterSettings ?? {};
        const sideAxis = (this.rendererEmitterSettings as TrailSettings).sideAxis;
        if (sideAxis !== undefined) {
            // A copy, as for every vector the API takes: the caller keeps their own object.
            this.rendererEmitterSettings = {
                ...this.rendererEmitterSettings,
                sideAxis: {x: sideAxis.x, y: sideAxis.y, z: sideAxis.z},
            } as TrailSettings;
        }

        if (parameters.renderMode === RenderMode.Trail) {
            // The defaults the renderMode setter gives a trail, for settings left out, on a copy so
            // the caller's object is left as it was.
            const settings = {...this.rendererEmitterSettings} as TrailSettings;
            this.rendererEmitterSettings = settings;
            settings.startLength = valueGeneratorFrom(settings.startLength ?? 30, 'startLength');
            settings.followLocalOrigin = settings.followLocalOrigin ?? false;
        }
        if (parameters.renderMode === RenderMode.StretchedBillBoard) {
            const settings = {...this.rendererEmitterSettings} as StretchedBillBoardSettings;
            this.rendererEmitterSettings = settings;
            settings.speedFactor = settings.speedFactor ?? 0;
            // The same default the renderMode setter applies, Unity's Length Scale. A file or a
            // caller that sets 0 keeps 0: that draws no length from the size.
            settings.lengthFactor = settings.lengthFactor ?? STRETCHED_LENGTH_FACTOR;
        }

        this.rendererSettings = {
            instancingGeometry: parameters.instancingGeometry ?? DEFAULT_POSITIONS,
            instancingIndices: parameters.instancingIndices ?? DEFAULT_INDICES,
            instancingUVs:
                parameters.instancingUVs ??
                (parameters.instancingGeometry ? fallbackUVsForPositions(parameters.instancingGeometry) : DEFAULT_UVS),
            instancingUVs2: parameters.instancingUVs2,
            instancingNormals: parameters.instancingNormals,
            instancingColors: parameters.instancingColors,
            renderMode: parameters.renderMode ?? RenderMode.BillBoard,
            renderOrder: parameters.renderOrder ?? 0,
            uTileCount: validTileCount(parameters.uTileCount),
            vTileCount: validTileCount(parameters.vTileCount),
            blendTiles: parameters.blendTiles ?? false,
            softParticles: parameters.softParticles ?? false,
            premultipliedMap: parameters.premultipliedMap === true,
            particleColor: parameters.particleColor !== false,
            materialColor: validMaterialColor(parameters.materialColor),
            materialColorScale: validMaterialColorScale(parameters.materialColorScale),
            sortingFudge: finiteOr0(parameters.sortingFudge),
            softNearFade: validSoftFade(parameters.softNearFade, 0),
            softFarFade: validSoftFade(parameters.softFarFade, DEFAULT_SOFT_FAR_FADE),
            materialBlendMode: parameters.blendMode ?? Constants.ALPHA_ADD,
            materialTransparent: parameters.transparent ?? true,
            materialDepthTest: parameters.depthTest ?? true,
            // Until it is chosen, depth writing follows the surface: opaque writes, transparent does not.
            materialDepthWrite: parameters.depthWrite ?? !(parameters.transparent ?? true),
            materialAlphaTest: validAlphaTest(parameters.alphaTest),
            texture: parameters.texture ?? null,
            reflectionTexture: null,
            reflectionLevel: 1,
            reflectionAtlas: null,
            layerMask: parameters.layerMask ?? 0x0fffffff,
            pivot: nonZeroPivot(parameters.pivot),
            sortMode: validSortMode(parameters.sortMode),
            renderFace: validRenderFace(parameters.renderFace),
            renderAlignment: validRenderAlignment(parameters.renderAlignment),
            minParticleSize: Math.max(0, parameters.minParticleSize ?? 0),
            maxParticleSize: parameters.maxParticleSize ?? Infinity,
            renderingGroupId: parameters.renderingGroupId ?? 0,
            applyFog: parameters.applyFog ?? true,
            applyImageProcessing: parameters.applyImageProcessing ?? true,
            lighting: validLighting(parameters.lighting),
            rim: normalizeMeshRim(parameters.rim),
            ...normalizeSurfaceLayers(parameters),
        };
        this.flip = parameters.flip;
        this.playbackSpeed = parameters.playbackSpeed ?? 1;
        this.cullingMode = validCullingMode(parameters.cullingMode);
        this.rendererEnabledValue = parameters.rendererEnabled !== false;
        this.scalingMode = validScalingMode(parameters.scalingMode);
        this.rotationAxis = validRotationAxis(parameters.rotationAxis);
        this.alignToDirection = parameters.alignToDirection === true;
        this.seed = parameters.seed;
        this.simulationTarget = validSimulationTarget(parameters.simulationTarget);
        this.ensureMeshNormals();

        this.materialRef = parameters.material ?? null;
        this.applyMaterialSettings(this.materialRef, {
            blendMode: parameters.blendMode,
            transparent: parameters.transparent,
            depthTest: parameters.depthTest,
            depthWrite: parameters.depthWrite,
            alphaTest: parameters.alphaTest,
            texture: parameters.texture,
            layerMask: parameters.layerMask,
        });
        this.neededToUpdateRender = true;

        this.cameraOffset = parameters.cameraOffset ?? 0;
        this.trails = parameters.trails;
        this.particles = [];
        this.startTileIndex = parameters.startTileIndex ?? 0;
        this.emitter = new ParticleEmitter(this, parameters.scene);

        this.paused = false;
        this.liveCount = 0;
        this.emissionState = {
            isBursting: false,
            burstParticleIndex: 0,
            burstParticleCount: 0,
            burstIndex: 0,
            burstWaveIndex: 0,
            time: 0,
            waitEmiting: 0,
            travelDistance: 0,
        };

        this.initSystemGenerators();

        this.emitEnded = false;
        this.prewarmed = false;
    }

    /**
     * When the env atlas this system draws with is disposed (its cube was, or `disposeEnvAtlas`
     * ran) while the system still uses it, drops it and builds a new one if the cube is still alive,
     * so the batch never samples a disposed texture.
     */
    private watchEnvAtlas(atlas: BaseTexture | null, material: ParticleMaterialSource | null): void {
        atlas?.onDisposeObservable.addOnce(() => {
            if (this.destroyed || this.rendererSettings.reflectionAtlas !== atlas) {
                return;
            }
            this.rendererSettings.reflectionAtlas = null;
            if (material?.reflectionAtlas === atlas) {
                material.reflectionAtlas = null;
            }
            this.neededToUpdateRender = true;
            const cube = this.rendererSettings.reflectionTexture;
            if (cube?.isCube && cube.getScene() && this.sceneRef) {
                ensureEnvAtlasFromCube(cube, this.sceneRef, (rebuilt) => {
                    if (this.destroyed || this.rendererSettings.reflectionTexture !== cube) {
                        return;
                    }
                    this.rendererSettings.reflectionAtlas = rebuilt;
                    if (material && material.reflectionAtlas == null) {
                        material.reflectionAtlas = rebuilt;
                    }
                    this.watchEnvAtlas(rebuilt, material);
                    this.neededToUpdateRender = true;
                });
            }
        });
    }

    private applyMaterialSettings(material: ParticleMaterialSource | null, overrides: MaterialOverrides = {}) {
        /* istanbul ignore if -- rendererSettings is always assigned in the constructor before any code path can call this private method */
        if (!this.rendererSettings) {
            return;
        }
        const resolved = resolveMaterialSettings(material, overrides, this.rendererSettings);
        // A depth write given, or one the material has, is chosen; otherwise it follows the surface.
        if (
            overrides.depthWrite !== undefined ||
            typeof material?.disableDepthWrite === 'boolean' ||
            typeof material?.forceDepthWrite === 'boolean'
        ) {
            this.depthWriteChosen = true;
        }

        this.rendererSettings.texture = resolved.texture;
        this.rendererSettings.reflectionTexture = resolved.reflectionTexture;
        this.rendererSettings.reflectionLevel = resolved.reflectionLevel;
        // Prefer an explicit atlas; otherwise build a 3×2 atlas from CubeTexture
        // face URLs (iOS-safe single sampler2D — not samplerCube / six faces).
        let resolvedAtlas = resolved.reflectionAtlas;
        const resolvedReflection = resolved.reflectionTexture;
        if (!resolvedAtlas && resolvedReflection?.isCube) {
            resolvedAtlas = getCachedEnvAtlas(resolvedReflection, this.sceneRef);
            if (!resolvedAtlas && this.sceneRef) {
                ensureEnvAtlasFromCube(resolvedReflection, this.sceneRef, (atlas) => {
                    if (this.rendererSettings.reflectionAtlas === atlas) {
                        return;
                    }
                    this.rendererSettings.reflectionAtlas = atlas;
                    if (material && !liveAtlas(material.reflectionAtlas)) {
                        material.reflectionAtlas = atlas;
                    }
                    this.watchEnvAtlas(atlas, material);
                    this.neededToUpdateRender = true;
                });
                resolvedAtlas = getCachedEnvAtlas(resolvedReflection, this.sceneRef);
            }
        }
        this.rendererSettings.reflectionAtlas = resolvedAtlas;
        this.watchEnvAtlas(resolvedAtlas, material);
        this.rendererSettings.materialBlendMode = resolved.blendMode;
        this.rendererSettings.materialTransparent = resolved.transparent;
        this.rendererSettings.materialDepthTest = resolved.depthTest;
        this.rendererSettings.materialDepthWrite = this.depthWriteChosen ? resolved.depthWrite : !resolved.transparent;
        this.rendererSettings.materialAlphaTest = validAlphaTest(resolved.alphaTest);
        if (overrides.layerMask !== undefined) {
            this.rendererSettings.layerMask = overrides.layerMask;
        }
        this.neededToUpdateRender = true;
    }

    /**
     * Freezes the system where it is: particles stay and nothing is simulated until {@link play}.
     * Where its emitter goes meanwhile is not motion: no particles are laid along the way
     * ({@link emissionOverDistance}), and none inherits its speed.
     */
    pause(): void {
        this.paused = true;
    }

    /**
     * Plays the system, like Unity's `Play`: a paused or stopped system resumes from where it is,
     * and one that has finished ({@link isFinished}) starts over from the beginning, as
     * {@link restart} does. A playing system that has not finished is left as it is. To undo a
     * {@link pause} without replaying a system that had finished, use {@link resume}.
     */
    play(): void {
        if (this.destroyed) {
            return;
        }
        if (this.isFinished()) {
            this.restart();
        }
        this.resume();
    }

    /**
     * Undoes {@link pause}: the system goes on from where it is, and one that has finished stays
     * finished. For a pause button over a whole scene, where {@link play} would replay the
     * effects that had already ended.
     */
    resume(): void {
        if (this.destroyed) {
            return;
        }
        if (this.paused) {
            this.paused = false;
            this.forgetWay();
        }
    }

    /**
     * Has the next frame take the emitter, and each play of a `SharedEffect`, for placed where it
     * finds it, not moved there: no steps are spread over the way, no particles are owed to it and
     * none inherits its speed. The speed known last holds until a frame has measured the next.
     */
    private forgetWay(): void {
        this.forgetMotion();
        this.emissionState.previousWorldPos = undefined;
        this.plays?.forEach((emission) => emission.forgetWay());
        this.placedAnew = true;
    }

    /** Whether what the emitter carries has yet to be placed with it, see {@link settle}. */
    private placedAnew = false;

    /** Places what the emitter carries, before a step that comes after {@link forgetWay}. */
    private settle(): void {
        if (this.placedAnew) {
            this.placedAnew = false;
            this.placeCarried();
        }
    }

    /** {@link forgetWay} but for the particles owed to the way. */
    private forgetMotion(): void {
        this.motion.forget();
        this.previousEmitterPos = undefined;
    }

    /**
     * Has the sub emissions on the particles that came along with the emitter, placed anew, those of
     * `play` or all, take these for placed too, and so on down a chain of sub emitters.
     */
    private placeCarried(play?: ParticlePlay): void {
        const {rendererSettings, rendererEmitterSettings, worldSpace} = this;
        if (worldSpace) {
            const {followLocalOrigin} = rendererEmitterSettings as TrailSettings;
            if (rendererSettings.renderMode !== RenderMode.Trail || !followLocalOrigin) {
                // The particles, and with them the places of their sub emissions, stayed.
                return;
            }
            for (let i = 0; i < this.liveCount; i++) {
                const trail = this.particles[i] as TrailParticle;
                if (trail.localPosition && !trail.died && (play === undefined || trail.play === play)) {
                    // Here, as a step does so only after its behaviors, which would find them where they were.
                    trail.position
                        .copy(trail.localPosition)
                        .applyMatrix4(trail.parentMatrix ?? this.emitter.matrixWorld);
                }
            }
        }
        this.placesCarried = true;
        this.forSubEmitters((behavior) => {
            behavior._forgetWay(play);
            const target = behavior.targetSystem;
            // One that emits into itself, through others maybe, is on its way through here already.
            if (target instanceof ParticleSystem && !target.worldSpace && !target.placesCarried) {
                target.placeCarried(play);
            }
        });
        this.placesCarried = false;
    }

    private placesCarried = false;

    /** Goes on where its emitter, enabled again, is now, from a standstill as at a start. @internal */
    _wake(): void {
        this.forgetWay();
        this.emitterVelocity.set(0, 0, 0);
        this.plays?.forEach(({velocity}) => velocity.set(0, 0, 0));
    }

    /** Clears every particle, rewinds to the start ({@link restart}) and pauses until {@link play}. */
    stop(): void {
        this.restart();
        this.pause();
    }

    /**
     * Removes every particle alive and nothing else (Unity's `Clear`): emission goes on from where
     * it is, paused stays paused, and the bursts and the random generator are not rewound. The
     * sub emissions the removed particles were driving end with them; the child systems' own
     * particles stay, and `particleDied` is not fired.
     */
    clear(): void {
        this.spawner.dropAll();
        this.bounds.forget();
        this._simulation.simulation?.clear();
        this._simulation.steered();
        this._unseenEmits.clear();
        this.forSubEmitters((behavior) => behavior.clearEmissions());
    }

    /**
     * Drops every trail's recorded samples and keeps the particles (Unity's `TrailRenderer.Clear`):
     * each ribbon starts over from where its particle is now. For a teleport: {@link pause}, move
     * the emitter, {@link play} (so the move is no motion, which would lay particles along it)
     * and call this, and no ribbon is drawn across the jump. On the other render modes it does so with
     * the {@link trails}, and drops those whose particles have died.
     */
    clearTrails(): void {
        this._ribbons?.startOver();
        if (this.rendererSettings.renderMode !== RenderMode.Trail) {
            return;
        }
        for (let i = 0; i < this.particleNum; i++) {
            (this.particles[i] as TrailParticle).resetHistory();
        }
        for (const particle of this.spawner.allHeld()) {
            (particle as TrailParticle).resetHistory();
        }
    }

    /**
     * Scales how many particles the system emits, from 0.1 to 1 (values outside are clamped), for
     * lower quality settings or a crowded frame; the renderer's adaptive performance sets it. It
     * multiplies with {@link emissionMultiplier}. Default 1.
     */
    setQualityFactor(qualityFactor: number): void {
        this.qualityFactor = Math.max(0.1, Math.min(1, qualityFactor));
    }

    /**
     * Quality factor times {@link emissionMultiplier}: what emission counts are scaled by.
     * @internal
     */
    emissionFactor(): number {
        return this.qualityFactor * this.emissionMultiplierValue;
    }

    /**
     * Stops emission and lets the particles alive die out (Unity's `Stop` with
     * `StopEmitting`). The system fires `emitEnd`, then `finished` when the last particle has
     * died, and then does what its {@link stopAction} says. {@link restart} starts it again.
     */
    endEmit(): void {
        this.emitEnded = true;
        if (this.looping || this.emissionState.time <= this.duration) {
            // Before its time: it is the user's wish, not the end of the play.
            this._simulation.steered(true);
        }
        this.events.fire({type: 'emitEnd', particleSystem: this});
    }

    /**
     * Emits `count` particles now, as Unity's `ParticleSystem.Emit(EmitParams, count)`: from the
     * emitter where it stands at the call, on the system's start settings and shape, with what
     * `params` sets in their place (see {@link EmitParams}). They are particles like any other:
     * behaviors run on them, their sub emitters fire, they count toward {@link maxParticles} (a full
     * system emits only what it has room for beside those alive) and keep the system alive until they die. Nothing of
     * the system's own emission changes, and neither the quality factor nor
     * {@link emissionMultiplier} scales `count`, which is rounded down; one that is not a finite
     * number of at least 1 emits nothing. A paused system holds them
     * where they start until it plays; a disposed one emits nothing. A system paused off screen
     * looks again whether it is seen, and one that catches up first runs the time it owes, so the
     * new particles start at age 0. Called while the system steps, from its `particleDied`
     * listener or from the `particleDied` of a behavior, the particles are born once the step has
     * ended, where the emitter was at the call.
     * A system simulated on the GPU emits nothing while it stands still for its shaders, see
     * {@link simulationTarget}.
     *
     * For particles placed from code: one where each hit lands, or a driver system whose
     * particles start sub emitters at chosen points and times.
     */
    emitParticles(count: number, params?: EmitParams): void {
        if (this.destroyed || !Number.isFinite(count) || count < 1) {
            return;
        }
        const whole = Math.floor(count);
        this.emitter.computeWorldMatrix(true);
        if (this._integrating) {
            // The passes telling of the dead and removing them hold the live count and the store's
            // arrays: a row added now would be dropped when the count is written back.
            const matrix = this.emitter.matrixWorld;
            const overrides = params === undefined ? undefined : this.overridesFor(params, matrix);
            this.deferredEmits.add(whole, matrix, overrides);
            return;
        }
        if (this.clock.owesCatchUp) {
            // Owed time belongs to the particles alive before this call, not to the new ones; a
            // system in a renderer runs it on the renderer's budget, as its update would.
            this.settle();
            this.catchUp(performance.now() + (this._renderer?.catchUpBudgetMs ?? ParticleSystem.catchUpBudgetMs));
            if (this.destroyed) {
                return;
            }
        }
        if (this.finishedEventFired && this.particleNum === 0) {
            // Done, and put where these are wanted: placed there, not moved. It has the speed it was last seen at.
            this.forgetMotion();
        }
        const matrix = this.emitter.matrixWorld;
        const overrides = params === undefined ? undefined : this.overridesFor(params, matrix);
        this.spawnFromCode(whole, matrix, overrides);
    }

    /** Spawns what {@link emitParticles} asked for, on its own emission state. */
    private spawnFromCode(count: number, matrix: Matrix4, overrides: SpawnOverrides | undefined): void {
        const state = this.manualEmissionState;
        state.time = this.emissionState.time;
        state.burstParticleIndex = 0;
        state.burstParticleCount = 0;
        const simulation = this._simulation.current();
        if (simulation === undefined) {
            // Bounds measured before these particles would keep a system that pauses off screen
            // paused while they are in view. On the GPU they are extended by where these start.
            this.bounds.outdate();
        } else if (!simulation.started && !simulation.standsStill && simulation.poll() !== 'ready') {
            this._unseenEmits.add(count, matrix, overrides);
        }
        this.spawner.spawn(count, state, matrix, overrides);
    }

    /** Makes a queued {@link emitParticles} call. */
    private readonly spawnQueued = (count: number, matrix: Matrix4, overrides: SpawnOverrides | undefined): void => {
        if (!this.destroyed) {
            this.spawnFromCode(count, matrix, overrides);
        }
    };

    /** Makes the {@link emitParticles} calls again that went to the GPU and never got there. @internal */
    _emitUnseen(): void {
        this._unseenEmits.flush(this.spawnQueued);
    }

    /** Whether a step is telling of the dead or removing them, see {@link emitParticles}. @internal */
    _integrating = false;

    /** Whether a step is running the behaviors on the particles. @internal */
    _runsBehaviors = false;

    /** {@link emitParticles} calls made while a step removed the dead, for its end. */
    private readonly deferredEmits = new EmitQueue();

    /** The ones of this play that wait for kernels which may turn out not to compile. @internal */
    readonly _unseenEmits = new EmitQueue();

    /** What {@link emitParticles} hands the spawner, in the emitter's axes. */
    private overridesFor(params: EmitParams, matrix: Matrix4): SpawnOverrides {
        const scratch = (this.emitScratch ??= {
            overrides: {
                position: undefined,
                addShapePosition: false,
                velocity: undefined,
                worldPosition: undefined,
                worldVelocity: undefined,
                life: undefined,
                size: undefined,
                color: undefined,
            },
            position: new Vector3(),
            velocity: new Vector3(),
            worldPosition: new Vector3(),
            worldVelocity: new Vector3(),
            color: new Vector4(),
            inverse: new Matrix4(),
            inverseLinear: new Matrix3(),
        });
        const overrides = scratch.overrides;
        const add = params.applyShapeToPosition === true;
        overrides.addShapePosition = add;
        overrides.position = undefined;
        overrides.velocity = undefined;
        overrides.worldPosition = undefined;
        overrides.worldVelocity = undefined;
        const position = finiteVector(params.position)
            ? scratch.position.set(params.position.x, params.position.y, params.position.z)
            : undefined;
        const velocity = finiteVector(params.velocity)
            ? scratch.velocity.set(params.velocity.x, params.velocity.y, params.velocity.z)
            : undefined;
        if (!this.worldSpace) {
            overrides.position = position;
            overrides.velocity = velocity;
        } else {
            // The spawner writes the world values once the particle is in the world. The ones in the
            // emitter's axes are what the shape's own steps read before: the rotation axis, the turn
            // to the direction, a trail's local origin.
            if (position !== undefined) {
                if (add) {
                    // An offset in the emitter's axes, added before the particle is carried into
                    // the world, so a trail's local origin holds it too.
                    overrides.position = position.applyMatrix3(scratch.inverseLinear.setFromMatrix4(matrix).invert());
                } else {
                    overrides.worldPosition = scratch.worldPosition.copy(position);
                    overrides.position = position.applyMatrix4(scratch.inverse.copy(matrix).invert());
                }
            }
            if (velocity !== undefined) {
                overrides.worldVelocity = scratch.worldVelocity.copy(velocity);
                overrides.velocity = velocity.applyMatrix3(scratch.inverseLinear.setFromMatrix4(matrix).invert());
            }
        }
        const life = params.startLifetime;
        overrides.life = life !== undefined && Number.isFinite(life) && life > 0 ? life : undefined;
        const size = params.startSize;
        overrides.size = size !== undefined && Number.isFinite(size) && size >= 0 ? size : undefined;
        const color = params.startColor;
        overrides.color =
            color !== undefined &&
            Number.isFinite(color.r) &&
            Number.isFinite(color.g) &&
            Number.isFinite(color.b) &&
            Number.isFinite(color.a)
                ? scratch.color.set(color.r, color.g, color.b, color.a)
                : undefined;
        return overrides;
    }

    /** Scratch {@link emitParticles} reuses, made on its first call. */
    private emitScratch:
        | {
              overrides: SpawnOverrides;
              position: Vector3;
              velocity: Vector3;
              worldPosition: Vector3;
              worldVelocity: Vector3;
              color: Vector4;
              inverse: Matrix4;
              inverseLinear: Matrix3;
          }
        | undefined;

    /** The emission {@link emitParticles} spawns on: no parent, at the system's own time. */
    private readonly manualEmissionState: EmissionState = {
        isBursting: false,
        burstParticleIndex: 0,
        burstParticleCount: 0,
        burstIndex: 0,
        burstWaveIndex: 0,
        time: 0,
        waitEmiting: 0,
        travelDistance: 0,
    };

    /** Whether {@link dispose} has run. A disposed system emits nothing and cannot be restarted. */
    get isDisposed(): boolean {
        return this.destroyed;
    }

    /**
     * Removes the system from its renderer, disposes its emitter node (and the nodes under it) and
     * fires `destroy`. A disposed system cannot be played again. Calling it twice is harmless.
     */
    dispose(): void {
        if (this.destroyed) {
            return;
        }
        this.destroyed = true;
        // Nothing updates a disposed system again, so its particles would never die, and the plays
        // of a `SharedEffect` would wait for them, its sub emissions and what it has yet to emit.
        this.spawner.dropAll();
        this.forSubEmitters((behavior) => behavior.clearEmissions());
        this.endPlays();
        this._simulation.dispose();
        if (this._renderer) this._renderer.deleteSystem(this);
        disposeEmitterForSystem(this.emitter);
        this.events.fire({type: 'destroy', particleSystem: this});
    }

    /**
     * Rolls the system-level generators into the system's memory. Called on construction and on
     * every restart, which empties the memory: a generator that keeps a slot index into it, such
     * as `IntervalValue`, would otherwise read past the end and return NaN. A seeded system rolls
     * them on its own generator, so a restart replays the same rates, counts and delay.
     */
    private initSystemGenerators(): void {
        // A play rolls its own; the system's would shift a seeded one.
        this.clock.setStartDelay(this.plays === null ? this.rollGenerators() : 0);
    }

    private rollGenerators(memory?: GeneratorMemory, rng = this.rng): number {
        const previous = rng === undefined ? undefined : setRandomSource(rng);
        try {
            return this.emission.rollGenerators(memory);
        } finally {
            if (rng !== undefined) {
                setRandomSource(previous ?? null);
            }
        }
    }

    /**
     * Has a `SharedEffect` drive the system: it emits for the plays it is given and not for itself.
     * @internal
     */
    _share(): void {
        this.plays = [];
        this.restart();
        // Off the GPU before the first play, which cannot run there.
        this._simulation.current();
    }

    /** Gives the system back to its own emission, at its start. @internal */
    _unshare(): void {
        this.plays = null;
        this.emitter._standIn = null;
        this.emitterVelocity = new Vector3();
        this.restart();
    }

    /** Whether a `SharedEffect` drives the system. @internal */
    get _isShared(): boolean {
        return this.plays !== null;
    }

    /**
     * Its place among systems at one distance: the number of the batch it was put in and its place
     * there. It keeps them when it goes from the CPU to the GPU or back, which takes it to another
     * batch and is not to change what covers what. @internal
     */
    _drawRank = 0;
    /** See {@link _drawRank}. @internal */
    _drawPlace = 0;

    /** How many `SharedEffect`s have a system that emits into this one without it being in the effect. */
    private playSources = 0;

    /** Counts a `SharedEffect` whose sub emissions the system takes in, or with -1 one that is gone. @internal */
    _takePlaysOf(sources: 1 | -1): void {
        this.playSources += sources;
        if (sources > 0) {
            // As in _share: a play knows its particles here, and waits for the last of them.
            this._simulation.current();
        }
    }

    /** Whether the system takes sub emissions of plays though no `SharedEffect` drives it. @internal */
    get _takesPlays(): boolean {
        return this.playSources > 0;
    }

    /** Rolls `emission` for a play about to start; {@link _addPlay} starts it. @internal */
    _rollPlay(emission: PlayEmission, play: ParticlePlay): void {
        emission.random = this.seedValue === undefined ? undefined : createSeededRandom(this.seedValue);
        const delay = this.rollGenerators(emission.memory, emission.random);
        // A sub emitter's target emits for its parents' particles alone, by what it rolls here.
        emission.begin(play, this.prewarm && this.looping ? 0 : delay, !this.onlyUsedByOther && !this.destroyed);
    }

    /** @internal */
    _addPlay(emission: PlayEmission): void {
        this.plays!.push(emission);
        this.standIn(emission);
        if (this.destroyed) {
            this.endPlays();
        }
    }

    private endPlays(): void {
        for (const emission of this.plays ?? []) {
            emission.ended = true;
        }
    }

    /** Emits no more for the play of `emission`, which is over. @internal */
    _removePlay(emission: PlayEmission): void {
        const play = emission.play!;
        if (this._heldOf(play) !== undefined) {
            this.forSubEmitters((behavior) => behavior._endEmissions(play));
            this.spawner.letGo(play);
        }
        this.takeOff(emission);
    }

    private takeOff(emission: PlayEmission): void {
        const plays = this.plays!;
        const index = plays.indexOf(emission);
        if (index !== -1) {
            plays.splice(index, 1);
        }
        if (plays.length > 0) {
            this.standIn(plays[plays.length - 1]);
        }
    }

    /**
     * Has the plays of `emissions` stand still while their nodes are disabled: takes their particles
     * and the sub emissions these run out of the system as they are, until {@link _wakePlay}. @internal
     */
    _holdPlays(emissions: readonly PlayEmission[]): void {
        const plays = new Set(emissions.map(({play}) => play!));
        emissions.forEach((emission) => this.takeOff(emission));
        this.spawner.hold(plays, this.behaviorPlan.behaviors);
        this.boundTheRest();
        this.forSubEmitters((behavior) => behavior._hold(plays));
    }

    /** Has the bounds, as particles were taken out, go by what is left: out of date, or none. */
    private boundTheRest(): void {
        if (this.particleNum > 0) {
            this.bounds.outdate();
        } else {
            this.bounds.forget();
        }
    }

    /**
     * Has the play of `emission`, its node enabled again, go on where that is now, from a standstill
     * as at a start. @internal
     */
    _wakePlay(emission: PlayEmission): void {
        const play = emission.play!;
        if (this._heldOf(play) !== undefined) {
            this.spawner.resume(play, this.behaviorPlan);
            this.bounds.outdate();
            this.forSubEmitters((behavior) => behavior._resume(play));
            this._addPlay(emission);
        }
        emission.forgetWay();
        emission.velocity.set(0, 0, 0);
        this.placeCarried(play);
    }

    /** The particles that {@link _holdPlays} took out for `play`; undefined for one that does not stand still. @internal */
    _heldOf(play: ParticlePlay): ReadonlyArray<Particle> | undefined {
        return this.spawner.heldOf(play);
    }

    /** How many particles {@link _holdPlays} took out, which {@link particleNum} leaves out. @internal */
    get _heldNum(): number {
        return this.spawner.heldCount;
    }

    /** Removes the particles and the running sub emissions of `play`, as {@link clear} does all. @internal */
    _clearPlay(play: ParticlePlay): void {
        this.spawner.dropPlay(play);
        this.boundTheRest();
        this.forSubEmitters((behavior) => behavior._endEmissions(play));
    }

    private forSubEmitters(act: (behavior: EmitSubParticleSystem) => void): void {
        for (const behavior of this.behaviors) {
            if (behavior instanceof EmitSubParticleSystem) {
                act(behavior);
            }
        }
    }

    /**
     * Whether particles are carried each by a frame of its own (`Particle.parentMatrix`), a parent
     * particle's or a play's, rather than all by the emitter's.
     * @internal
     */
    get _ownFrames(): boolean {
        return this.onlyUsedByOther || this.plays !== null;
    }

    /** The system's part in `play`. @internal */
    _partIn(play: ParticlePlay | undefined): PlayEmission | undefined {
        return play && this.plays?.find((emission) => emission.play === play);
    }

    /**
     * The frames of the plays whose scale mirrors the system, see `ParticleEmitter.mirrored`; null
     * while there are none.
     * @internal
     */
    _mirroredFrames(): ReadonlyArray<Matrix4 | undefined> | null {
        const mirrored = (emission: PlayEmission): boolean => emission.placed.mirrored;
        return this.plays?.some(mirrored) ? this.plays.filter(mirrored).map(({frame}) => frame) : null;
    }

    /** Puts the emitter where the play of `emission` has it. */
    private standIn(emission: PlayEmission): void {
        this.emitter._standIn = emission.placed;
        this.emitterVelocity = emission.velocity;
    }

    /**
     * Clears every particle and starts the system from the beginning: emission time 0, bursts and
     * the start delay rolled again, behaviors reset, and a seeded system's generator restarted, so
     * it replays the same effect. Also unpauses it.
     */
    restart(): void {
        if (this.destroyed) {
            return;
        }
        this.paused = false;
        this.spawner.dropAll();
        this.bounds.forget();
        this.clock.reset();
        if (this.seedValue !== undefined) {
            // The same seed again, so a restart replays the same effect.
            this.rng = createSeededRandom(this.seedValue);
        }
        this.emissionState.isBursting = false;
        this.emissionState.burstIndex = 0;
        this.emissionState.burstWaveIndex = 0;
        this.emissionState.burstWaves = undefined;
        this.emissionState.time = 0;
        this.emissionState.waitEmiting = 0;
        this.emissionState.travelDistance = 0;
        this.emissionState.burstParticleIndex = 0;
        this.emissionState.burstParticleCount = 0;
        this._births = NO_BIRTH;
        // Bursts edited in place since the last play are put back in time order and in range.
        this.emissionBursts.forEach((burst) => Object.assign(burst, normalizeBurst(burst)));
        this.emissionBursts.sort((a, b) => a.time - b.time);
        this.behaviors.forEach((behavior) => behavior.reset());
        // A sweeping shape (Loop, PingPong) starts its arc over, so the replay is the same.
        this.emitterShape.reset?.();
        this.emitEnded = false;
        this.finishedEventFired = false;
        this.stopActionPending = false;
        this.prewarmed = false;
        this.initSystemGenerators();
        // A restarted system may have been moved to its new place, from a pool say.
        this.forgetWay();
        this.emitterVelocity.set(0, 0, 0);
        this._simulation.restart();
    }

    private firstTimeUpdate = true;

    /** Whether the system has yet to run its {@link prewarm}. @internal */
    get _awaitsPrewarm(): boolean {
        return this.looping && this.prewarm && !this.prewarmed;
    }

    /**
     * Advances the system by `delta` seconds of host time.
     *
     * `stepDeadline` is a `performance.now()` time after which no further
     * catch-up step of this frame is run: a frame long enough to need several
     * steps gets at least one, and the time the rest would have covered is
     * dropped rather than carried, so one slow frame does not grow the next.
     * `catchUpDeadline` bounds the steps a `'pauseAndCatchUp'` system runs on
     * coming back into view; unset, the system allows itself
     * {@link catchUpBudgetMs}. The renderer supplies both from its budgets.
     * `longestStep` is the renderer's `maxSimulationStep`.
     * @internal
     */
    update(delta: number, stepDeadline = Infinity, catchUpDeadline?: number, longestStep = SIMULATION_STEP) {
        if (this.destroyed) return;
        if (this.paused) {
            this._simulation.leaveFailed();
            return;
        }
        const speed = this.playbackSpeed * this.timeDilationValue;
        // What the emitter's way since the last frame took, all of which a long frame does not simulate.
        const passed = delta > 0 ? delta * speed : 0;
        delta = SimulationClock.frameSeconds(delta, speed);

        if (this.culled) {
            // Out of every camera's view. A paused system holds its particles
            // where they are; a catching-up one also remembers the time it missed,
            // and the way, which is owed its particles.
            if (this.cullingMode === 'pauseAndCatchUp') {
                this.clock.deferCatchUp(delta);
                this.forgetMotion();
            } else {
                this.forgetWay();
            }
            return;
        }
        const gpu = this._simulation.beginFrame();
        if (gpu !== undefined && !gpu.makeRoom()) {
            // Its kernels are still compiling and as many steps wait for them as may: time stops.
            this.forgetWay();
            return;
        }
        this.settle();
        if (this.clock.owesCatchUp) {
            this.catchUp(catchUpDeadline ?? performance.now() + ParticleSystem.catchUpBudgetMs);
            if (this.paused || this.destroyed) return;
            // The caught-up steps ran where the emitter is now; so does this frame.
            this.motion.startAt(this.emitter.matrixWorld);
        }

        if (this.firstTimeUpdate) {
            this.firstTimeUpdate = false;
            this.emitter.computeWorldMatrix(true);
        }

        const plays = this.plays;
        if (plays !== null ? this.playsRest(plays) : this.finishedEventFired && !this.looping && !this.hasAnyAlive) {
            if (plays !== null) {
                // Those with nothing to emit, or nothing to emit into any more: no step ends them.
                this.forSubEmitters((behavior) => behavior._endEmissions());
            }
            this.rest(plays, passed);
            // Finished; the stop action may still be waiting for the sub emitters' particles. Last, as
            // what hears of it may start the system over elsewhere.
            this.applyStopAction();
            if (this.destroyed) return;
            // Still tick the fixed-step clock. A sub-emitter target
            // (onlyUsedByOther) goes empty between parent bursts; skipping the
            // accumulator here desyncs it from the parent, so the next particles
            // the parent emits into it sit at age 0 / startColor until the phase
            // catches up — white flashes scattered wherever the parent was.
            this.clock.accrue(delta, speed);
            return;
        }

        if (this.looping && this.prewarm) {
            if (plays !== null) {
                this.prewarmPlays(plays);
            } else if (!this.prewarmed) {
                if (gpu !== undefined && gpu.poll() !== 'ready') {
                    // More steps than can wait for the kernels.
                    return;
                }
                this.runPrewarm(this.emissionState);
            }
            if (this.paused || this.destroyed) return;
        }

        this._applyRenderSettings();

        // The GPU's kernels know no other step, and a trail's length is counted in them.
        if (gpu !== undefined || this.rendererSettings.renderMode === RenderMode.Trail) {
            longestStep = SIMULATION_STEP;
        }
        if (plays !== null) {
            this.stepPlays(plays, passed, this.clock.accrue(delta, speed), stepDeadline, longestStep);
            return;
        }

        this.measureVelocity(passed);

        // Start delay holds back emission once per play/restart (ignored with
        // prewarm, matching Unity). The clock carries the remainder of the
        // frame that ends it, so a large frame does not lose time.
        if (this.clock.delaying && !(this.prewarm && this.looping)) {
            delta = this.clock.consumeStartDelay(delta);
            if (delta === 0) return;
        }

        const stepsOwed = this.clock.accrue(delta, speed);
        if (stepsOwed === 0) return;
        const stepsToRun = mergedSteps(stepsOwed, longestStep);
        const step = (stepsOwed / stepsToRun) * SIMULATION_STEP;
        this.motion.beginFrame(this.emitter.matrixWorld, stepsToRun);
        for (let i = 0; i < stepsToRun; i++) {
            this.simulateStep(step, this.motion.atStep(i));
            if (this.stopsAfter(i, stepsToRun, stepDeadline)) break;
        }
        if (!this.destroyed) {
            this.motion.endFrame();
        }
    }

    /**
     * Goes with the emitter, or with those of `plays`, through a frame that runs no step: what the
     * system is given next is born where that is by then, and inherits its speed. Where no behavior
     * asks for the speed, it is not worth the emitter's matrix each frame.
     */
    private rest(plays: readonly PlayEmission[] | null, passed: number): void {
        const {inheritsVelocity} = this.behaviorPlan;
        if (plays !== null) {
            for (let p = 0; p < plays.length; p++) {
                if (inheritsVelocity) {
                    plays[p].rest(passed);
                } else {
                    plays[p].forgetWay();
                }
            }
        } else if (inheritsVelocity) {
            this.measureVelocity(passed);
            this.motion.startAt(this.emitter.matrixWorld);
        } else {
            this.forgetMotion();
        }
    }

    /**
     * Takes {@link emitterVelocity} from the way since the last frame, `passed` seconds ago. A system
     * done and empty may be put where it is wanted next some frames before it is given particles: the
     * way it sets off with from a standstill counts as motion only once it goes on.
     */
    private measureVelocity(passed: number): void {
        const {emitterVelocity, tempEmitterPos} = this;
        const {elements} = this.emitter.matrixWorld;
        tempEmitterPos.set(elements[12], elements[13], elements[14]);
        if (this.previousEmitterPos !== undefined && passed > 0) {
            emitterVelocity.copy(tempEmitterPos).sub(this.previousEmitterPos).divideScalar(passed);
            const went = this.emitterGoes;
            this.emitterGoes = isMotion(emitterVelocity);
            if (!went && this.finishedEventFired && this.particleNum === 0) {
                emitterVelocity.set(0, 0, 0);
            }
        }
        (this.previousEmitterPos ??= new Vector3()).copy(tempEmitterPos);
    }

    /** Whether the emitter moved in the last frame measured. */
    private emitterGoes = false;

    /** Whether the frame's step `step` is the last it runs of `steps`. */
    private stopsAfter(step: number, steps: number, deadline: number): boolean {
        // A listener (finished, particleDied) may have stopped, paused or disposed the system
        // mid-frame; the remaining steps would emit into a stopped system.
        if (this.paused || this.destroyed) return true;
        // Over the frame's simulation budget: the remaining steps' time was taken off the clock
        // without being simulated.
        return deadline !== Infinity && step + 1 < steps && performance.now() >= deadline;
    }

    /** Whether no play has a particle here, or one to come. */
    private playsRest(plays: readonly PlayEmission[]): boolean {
        if (this.hasAnyAlive) {
            return false;
        }
        for (let i = 0; i < plays.length; i++) {
            if (!plays[i].ended) {
                return false;
            }
        }
        return !this.hasPendingSubEmission();
    }

    /**
     * The steps of a frame `passed` seconds after the last that owes `owed` of them, with each play
     * where it is at each of them.
     */
    private stepPlays(
        plays: readonly PlayEmission[],
        passed: number,
        owed: number,
        deadline: number,
        longestStep: number
    ): void {
        const steps = mergedSteps(owed, longestStep);
        const step = (owed / steps) * SIMULATION_STEP;
        for (let p = 0; p < plays.length; p++) {
            plays[p].beginFrame(passed, steps);
        }
        for (let i = 0; i < steps; i++) {
            for (let p = 0; p < plays.length; p++) {
                plays[p].toStep(i);
            }
            this.simulateStep(step);
            if (this.stopsAfter(i, steps, deadline)) break;
        }
        for (let p = 0; steps > 0 && p < plays.length; p++) {
            plays[p].endFrame();
        }
    }

    private emitForPlays(plays: readonly PlayEmission[], delta: number): void {
        for (let p = 0; p < plays.length; p++) {
            const emission = plays[p];
            if (emission.waits(delta)) {
                continue;
            }
            const {random} = emission;
            if (random === undefined) {
                this.emitForPlay(emission, delta);
                continue;
            }
            const previous = setRandomSource(random);
            try {
                this.emitForPlay(emission, delta);
            } finally {
                setRandomSource(previous);
            }
        }
        if (plays.length > 0) {
            this.standIn(plays[plays.length - 1]);
        }
    }

    /** Has the simulation and the renderer take up render settings changed since they last did. @internal */
    _applyRenderSettings(): void {
        if (this.neededToUpdateRender) {
            this._simulation.renderSettingsChanged();
            this._renderer?.updateSystem(this);
            this.neededToUpdateRender = false;
        }
    }

    /** Whether other code than the flipbook's own may have set the frames, as the last step ran. @internal */
    get _changesFrames(): boolean {
        return this.behaviorPlan.changesFrames;
    }

    private advanceShape(emission: PlayEmission, delta: number): void {
        const {shapeProgress} = emission;
        const before = shapeProgress.value;
        this.emitterShape.advance?.(emission, this, delta);
        // A sub emitter's target rests while no play has particles of it: those of another play,
        // which keep it running, must not move the shape on for one that has none.
        if (shapeProgress.value !== before && this.onlyUsedByOther && !this.holdsAny(emission.play)) {
            shapeProgress.value = before;
        }
    }

    private holdsAny(play: ParticlePlay | undefined): boolean {
        for (let i = 0; i < this.liveCount; i++) {
            if (this.particles[i].play === play) {
                return true;
            }
        }
        return false;
    }

    private emitForPlay(emission: PlayEmission, delta: number): void {
        if (!emission.ended) {
            this.standIn(emission);
            this.emission.emit(delta, emission, emission.frame);
            emission.ended ||= !this.emission.hasPendingEmission(emission);
        }
        this.advanceShape(emission, delta);
    }

    /** The live particles by play, for the behaviors that go by where the emitter is; none for a single play. */
    private gatherPlays(): PlayParts | undefined {
        const plays = this.plays;
        if (plays === null || plays.length < 2) {
            return undefined;
        }
        return (this.playParts ??= this.partsOfPlays());
    }

    private partsOfPlays(): PlayParts {
        const sorter = new PlaySorter();
        const scaleOf = (emission: PlayEmission) => this.measureMotionScale(emission.placed.matrix);
        const goTo = (emission: PlayEmission) => {
            this.standIn(emission);
            this.motionScale = scaleOf(emission);
        };
        return {
            sort: (count, byScale) => sorter.sort(this.plays!, this.particles, count, byScale ? scaleOf : undefined),
            enter: (index) => {
                goTo(this.plays![sorter.first(index)]);
                return sorter.at(index);
            },
            leave: () => {
                const plays = this.plays!;
                // A behavior may have ended them all.
                if (plays.length > 0) {
                    goTo(plays[plays.length - 1]);
                }
            },
        };
    }

    /** Runs the steps a system missed while culled, as many as fit before `deadline`. */
    private catchUp(deadline: number): void {
        let steps = this.clock.takeCatchUpSteps();
        while (steps-- > 0) {
            this.simulateStep(SIMULATION_STEP);
            if (this.paused || this.destroyed) break;
            if (steps > 0 && (performance.now() >= deadline || this._simulation.simulation?.makeRoom() === false)) {
                break;
            }
        }
    }

    /**
     * Counts the bursts, and the waves of the one in progress, due before `time` seconds into the
     * cycle as fired, so a jump of the emission clock does not fire them late. The waves are
     * counted with the arithmetic the emission uses, so none is lost to rounding.
     */
    private markBurstsBefore(state: EmissionState, time: number): void {
        const bursts = this.emissionBursts;
        const waves = (state.burstWaves ??= []);
        while (state.burstIndex < bursts.length && bursts[state.burstIndex].time < time) {
            const burst = bursts[state.burstIndex];
            const cycles = burstWaveCount(burst);
            const interval = burstInterval(burst);
            let wave = 0;
            if (interval > 0) {
                while (wave < cycles && burst.time + wave * interval < time) {
                    wave++;
                }
            } else {
                wave = cycles;
            }
            waves[state.burstIndex] = wave;
            state.burstIndex++;
        }
    }

    /**
     * Simulates the end of a cycle before the first frame, on the fixed step directly: no frame
     * clamp, culling or emitter velocity in the way. The cycle's last {@link prewarmTime} seconds
     * (the whole cycle when that is 0), and at most {@link maxPrewarmSeconds}, with the bursts
     * before that counted as fired.
     */
    private runPrewarm(state: EmissionState): void {
        this.prewarmed = true;
        const warm = this.prewarmSeconds();
        const steps = Math.round(warm / SIMULATION_STEP);
        if (warm < this.duration) {
            state.time = this.duration - steps * SIMULATION_STEP;
            // The waves due before the warm-up count as fired, so the first step does not fire
            // them late; the waves inside it still fire as the time comes.
            this.markBurstsBefore(state, state.time);
        }
        for (let i = 0; i < steps; i++) {
            this.simulateStep(SIMULATION_STEP);
            if (this.paused || this.destroyed) return;
        }
    }

    private prewarmSeconds(): number {
        const wanted = this.prewarmTime > 0 ? this.prewarmTime : this.duration;
        return Math.min(this.duration, wanted, Math.max(0, ParticleSystem.maxPrewarmSeconds));
    }

    /** How the behaviors there are now run, once a change of the list is seen to on the particles. */
    private planSteps(): FusionStep[] {
        const isMesh = this.rendererSettings.renderMode === RenderMode.Mesh;
        return this.behaviorPlan.steps(this.behaviors, isMesh, this.store, this.particles, this.particleNum);
    }

    /** Runs the {@link runPrewarm} of each play that has just started, as if it was alone in the system. */
    private prewarmPlays(plays: PlayEmission[]): void {
        for (let p = 0; p < plays.length; p++) {
            const emission = plays[p];
            // The plays share the one ring of a ring buffer, whose particles never die.
            if (!emission.cold || this.ringBufferActive) {
                continue;
            }
            emission.cold = false;
            emission.previousWorldPos = undefined;
            // The others' clocks are at now, which the steps have to end at rather than go past.
            const steps = Math.round(this.prewarmSeconds() / SIMULATION_STEP);
            const past = this.particleNum > 0 ? steps * SIMULATION_STEP : 0;
            for (const behavior of this.behaviors) {
                if (behavior instanceof EmitSubParticleSystem) {
                    behavior._onlyPlay = emission.play;
                } else if (behavior instanceof Noise) {
                    behavior._rewind(past);
                } else if (behavior instanceof TurbulenceField) {
                    behavior._rewind(past, this);
                }
            }
            // A step sees to a change of the list on the particles it finds, and in there it finds the play's own.
            this.planSteps();
            const {behaviors} = this.behaviorPlan;
            this.plays = [emission];
            try {
                this.spawner.runApart(() => this.runPrewarm(emission));
            } finally {
                this.plays = plays;
                // A listener may have changed it meanwhile.
                this.behaviorPlan.seeTo(behaviors, this.store, this.particles, this.particleNum);
                this.bounds.outdate();
                for (const behavior of this.behaviors) {
                    if (behavior instanceof EmitSubParticleSystem) {
                        behavior._onlyPlay = undefined;
                    }
                }
            }
            if (this.destroyed) {
                this.spawner.dropAll();
                this.endPlays();
            }
            if (this.paused || this.destroyed) return;
        }
    }

    /**
     * World-space axis-aligned bounds of everything this system draws, padded
     * for particle size and {@link cameraOffset}, into `min` and `max`. False when the system has no
     * particles, or none have been measured yet; the caller should then treat
     * it as visible. Measured in full every few simulated steps and carried,
     * padded for the motion since, in between: conservative, and at most a
     * frame behind the display. On the GPU (see {@link simulationTarget}) the
     * measurement is a few frames old when it arrives, and padded for those too.
     */
    getWorldBounds(min: Vector3Like, max: Vector3Like): boolean {
        const ribbons = this.drawnRibbons();
        const measured = this.bounds.valid || (ribbons !== undefined && this.liveCount === 0);
        return measured && (ribbons === undefined || ribbons.bounds.valid) && this._lastWorldBounds(min, max);
    }

    /** The {@link trails}' ribbons while there are any drawn, which the renderer measures. */
    private drawnRibbons(): ParticleRibbons | undefined {
        const ribbons = this._ribbons;
        return ribbons?.batch !== undefined && ribbons.drawn ? ribbons : undefined;
    }

    /**
     * {@link getWorldBounds}, or, where particles came or went since these were measured, the ones
     * before: the renderer sorts the system by them, and it is not to change places for a frame.
     * @internal
     */
    _lastWorldBounds(min: Vector3Like, max: Vector3Like): boolean {
        const known = this.particleBounds(min, max);
        const ribbons = this.drawnRibbons();
        if (ribbons === undefined) {
            return known;
        }
        const {ribbonsMin, ribbonsMax} = this;
        if (!ribbons.getWorldBounds(ribbonsMin, ribbonsMax)) {
            return known;
        }
        min.x = known ? Math.min(min.x, ribbonsMin.x) : ribbonsMin.x;
        min.y = known ? Math.min(min.y, ribbonsMin.y) : ribbonsMin.y;
        min.z = known ? Math.min(min.z, ribbonsMin.z) : ribbonsMin.z;
        max.x = known ? Math.max(max.x, ribbonsMax.x) : ribbonsMax.x;
        max.y = known ? Math.max(max.y, ribbonsMax.y) : ribbonsMax.y;
        max.z = known ? Math.max(max.z, ribbonsMax.z) : ribbonsMax.z;
        return true;
    }

    /** Where the particles are, without the {@link trails}: the last bounds measured. */
    private particleBounds(min: Vector3Like, max: Vector3Like): boolean {
        if (!this.bounds.toWorld(min, max, this.emitter)) {
            return false;
        }
        const pulled = this.cameraReach();
        if (pulled > 0) {
            min.x -= pulled;
            min.y -= pulled;
            min.z -= pulled;
            max.x += pulled;
            max.y += pulled;
            max.z += pulled;
        }
        if (this.rendererSettings.renderMode === RenderMode.Beam) {
            // The quads reach the beam's end, which moves on its own. Without
            // one a beam draws nothing beyond its particles.
            const end = this.beamEndScratch;
            if (!this.getBeamEnd(end)) {
                return true;
            }
            const pad = this.bounds.worldPadding(this.emitter) + pulled;
            min.x = Math.min(min.x, end.x - pad);
            min.y = Math.min(min.y, end.y - pad);
            min.z = Math.min(min.z, end.z - pad);
            max.x = Math.max(max.x, end.x + pad);
            max.y = Math.max(max.y, end.y + pad);
            max.z = Math.max(max.z, end.z + pad);
        }
        return true;
    }

    /** How far {@link cameraOffset} draws from bounds measured here; a renderer's own take it in. */
    private cameraReach(): number {
        const measuredHere =
            this.rendererSettings.renderMode !== RenderMode.Trail && (this.worldSpace || !this._ownFrames);
        if (this.cameraOffsetValue === 0 || !measuredHere) {
            return 0;
        }
        let scale = meanScale(this.emitter.matrixWorld);
        for (const {frame} of this.plays ?? []) {
            scale = Math.max(scale, meanScale(frame));
        }
        return Math.abs(this.cameraOffsetValue) * scale;
    }

    /**
     * Where a {@link RenderMode.Beam} system's quads end, see {@link BeamEnd}.
     * Unset (the default), a beam has no length and draws nothing. Not saved
     * in the effect JSON: it is where this instance is aimed at runtime. Copied by
     * {@link clone}: a point as a copy, a node as the same node.
     */
    beamEnd?: BeamEnd;

    /**
     * Multiplies every particle's colour, alpha included, as it is drawn:
     * a colour or a fade driven from code for this instance (Unity's custom
     * per-instance data, Unreal's user parameters). With {@link erosion},
     * alpha is the erosion level, so this wipes the shape in and out. The
     * particles' own colours are untouched, so clearing it restores them, and
     * systems with different tints still batch together. Its alpha fades the
     * particles in every blend mode that blends by coverage (see
     * {@link blendCategory}). Unset (the default): none.
     * Not saved in the effect JSON; copied by {@link clone}.
     * Set it from any `Color4Like`, such as a Babylon `Color4`; the value is copied, so later
     * edits to the object passed in do not reach the system until it is set again.
     */
    get tint(): Color4Like | undefined {
        return this._tint;
    }

    set tint(value: Color4Like | undefined) {
        this._tint = value === undefined ? undefined : {r: value.r, g: value.g, b: value.b, a: value.a};
    }

    private _tint?: Color4Like;

    private readonly beamEndScratch = new Vector3();
    private readonly ribbonsMin = new Vector3();
    private readonly ribbonsMax = new Vector3();

    /** The world position of {@link beamEnd} into `out`; false when it is unset. */
    getBeamEnd(out: Vector3Like): boolean {
        const end = this.beamEnd;
        if (end === undefined) {
            return false;
        }
        const node = end as {getAbsolutePosition?: () => {x: number; y: number; z: number}};
        if (typeof node.getAbsolutePosition === 'function') {
            const position = node.getAbsolutePosition();
            out.x = position.x;
            out.y = position.y;
            out.z = position.z;
        } else {
            // Any point: quarks' Vector3, or a Babylon one passed from plain JavaScript.
            const point = end as {x: number; y: number; z: number};
            out.x = point.x;
            out.y = point.y;
            out.z = point.z;
        }
        return true;
    }

    /**
     * Records bounds a renderer measured in world space, for systems whose
     * drawn extent the store does not hold (trail ribbons). `followsEmitter` says
     * what was measured is drawn through the emitter (samples kept in its space), so
     * the bounds go with the emitter until they are measured again: a paused system
     * whose emitter comes back into view is seen there.
     * @internal
     */
    setWorldBounds(
        minX: number,
        minY: number,
        minZ: number,
        maxX: number,
        maxY: number,
        maxZ: number,
        padding: number,
        followsEmitter = false
    ) {
        this.bounds.setWorld(minX, minY, minZ, maxX, maxY, maxZ, padding, followsEmitter ? this.emitter : undefined);
    }

    /** Where the system runs now: {@link simulationTarget}, once the system can run there. */
    get activeSimulationTarget(): 'cpu' | 'gpu' {
        return this._simulation.simulation === undefined ? 'cpu' : 'gpu';
    }

    /**
     * Why a system told to run on the GPU runs on the CPU, one phrase for each thing in the way;
     * empty for one that runs where it was told. Read it once the system has been updated; an edit,
     * or shaders that turn out not to compile, may change it later. Written for people to read: the
     * wording may change between versions.
     */
    get simulationFallbackReasons(): readonly string[] {
        return this._simulation.reasons;
    }

    /** Whether something listens for each particle's death. @internal */
    get _reportsDeaths(): boolean {
        return this.events.has('particleDied');
    }

    /** Particles alive at once at the height of the system's own emission, roughly. @internal */
    _expectedParticles(): number {
        return this.emission.expectedParticles();
    }

    /** Whether the system goes on emitting at a rate, so that others follow particles it loses. @internal */
    _refills(): boolean {
        return this.emission.refills();
    }

    /**
     * Records the box a renderer measured, in world space, of particles carried each by a frame of
     * its own, the largest of them scaled by `scale`; see {@link _ownFrames}.
     * @internal
     */
    _setFramesBounds(min: Vector3Like, max: Vector3Like, scale: number): void {
        const padding = (this.bounds.framePadding + Math.abs(this.cameraOffsetValue)) * scale;
        this.bounds.setWorld(min.x, min.y, min.z, max.x, max.y, max.z, padding);
    }

    /** Length of the last simulation step, in seconds. See {@link simulationResidual}. */
    get simulationStep(): number {
        return this.lastStep;
    }

    private lastStep = SIMULATION_STEP;

    /**
     * Time the display is ahead of (positive) or still ahead of the simulation
     * (negative: the simulation ran a hair early), in seconds; 0 while paused.
     * Its magnitude never exceeds one step.
     *
     * The simulation runs on a fixed grid of 1/60 s so that emission and lifetimes
     * stay in phase; without it a slow emitter flickers when the frame rate
     * wobbles. But frames do not arrive on that grid: a display running at
     * anything other than exactly 60 Hz leaves some frames with no step at all
     * (half of them at 120 Hz, three in five at 144 Hz) and others with two, so
     * the particles would be drawn stuttering even while the frame rate is
     * perfect. Renderers close the gap by advancing what they draw along each
     * particle's velocity by this much. That reproduces the straight-line part
     * of the motion exactly, the same term the next step would integrate, so
     * the simulation stays fixed-step while the picture moves continuously.
     */
    get simulationResidual(): number {
        return this.paused ? 0 : this.clock.residual;
    }

    private updateShape(delta: number): void {
        if (this.plays === null || this.rng === undefined) {
            this.emitterShape.update(this, delta);
            return;
        }
        // This moves what no play emits, so the step of a play alone, on the play's own random
        // generator, must not take a roll from that.
        const previous = setRandomSource(this.rng);
        try {
            this.emitterShape.update(this, delta);
        } finally {
            setRandomSource(previous);
        }
    }

    /**
     * Advances emission, behaviors, motion and culling by one fixed timestep, on the system's own
     * random generator when it has a {@link seed}, with the emitter at `emitterMatrix`: the
     * current one, unless a frame interpolates (see {@link update}).
     */
    private simulateStep(delta: number, emitterMatrix: Matrix4 = this.emitter.matrixWorld): void {
        // A play alone rolls all on its own, as a copy would.
        const rng = this.plays?.length === 1 ? this.plays[0].random : this.rng;
        if (rng === undefined) {
            this.stepOnce(delta, emitterMatrix);
            return;
        }
        const previous = setRandomSource(rng);
        try {
            this.stepOnce(delta, emitterMatrix);
        } finally {
            setRandomSource(previous);
        }
    }

    private stepOnce(delta: number, emitterMatrix: Matrix4): void {
        if (this.destroyed) return;
        const simulation = this._simulation.current();
        if (simulation === undefined) {
            if (this._holdsEnded) {
                this._removeEnded();
                // A listener told of one may have stopped the system, as after a step.
                if (this.paused || this.destroyed) return;
            }
            // What such a listener emits, in here or in a parent's step since the last one.
            this.deferredEmits.flush(this.spawnQueued);
            this.spawner.fitRing();
        } else if (simulation.standsStill || !simulation.makeRoom()) {
            // Time stops, in the middle of a frame too: what this step emits would be lost.
            return;
        }
        this.lastStep = delta;
        this.motionScale = this.measureMotionScale(emitterMatrix);
        if (this.plays !== null) {
            this.emitForPlays(this.plays, delta);
        } else if (!this.onlyUsedByOther) {
            this.emission.emit(delta, this.emissionState, emitterMatrix);
        }
        // Asked again: a listener of the emission's events may have changed what the system runs on.
        const gpu = this._simulation.current();
        if (gpu !== undefined) {
            this.emitterShape.update(this, delta);
            gpu.step(delta);
            this.forgetBirths();
            this.deferredEmits.flush(this.spawnQueued);
            this.notifyFinished();
            return;
        }

        const particles = this.particles;
        const behaviors = this.behaviors;
        const particleCount = this.particleNum;
        const store = this.store;
        const renderMode = this.rendererSettings.renderMode;
        const isTrailMode = renderMode === RenderMode.Trail;

        // Taken after emission on purpose: a particle born this step then starts from where it
        // was born rather than from whatever the row held before, and so is drawn at the emitter
        // instead of jumping.
        const steps = this.planSteps();
        const {toldOfDeaths} = this.behaviorPlan;
        const tells = toldOfDeaths.length > 0 && !this.ringBufferActive;
        const snapshotSize = this.behaviorPlan.changesSize;
        const snapshotColor = this.behaviorPlan.changesColor;
        snapshotPreviousState(
            store,
            particleCount,
            snapshotSize,
            snapshotColor,
            renderMode === RenderMode.StretchedBillBoard,
            renderMode === RenderMode.StretchedBillBoard && this.behaviorPlan.animatesVelocity,
            this.rebindParticles
        );

        this.updateShape(delta);
        this._runsBehaviors = true;
        try {
            runBehaviorSteps(this, steps, behaviors, particles, particleCount, delta, store, this.gatherPlays());
            if (tells) {
                this._integrating = true;
                // A trail emitted by the behaviors, a sub emitter aimed at this system say, ages from the next step on.
                const aging = isTrailMode ? Math.min(particleCount, this.particleNum) : this.particleNum;
                tellDeaths(this, toldOfDeaths, particles, aging, delta, store);
            }
        } finally {
            this._runsBehaviors = false;
            this._integrating = false;
        }

        const onDied = this._reportsDeaths ? this.fireParticleDied : undefined;
        // Read again: a behavior (a sub emitter aimed at this system) may have spawned more.
        let liveParticleCount = this.particleNum;
        this._integrating = true;
        try {
            if (!isTrailMode) {
                liveParticleCount = integrateSprites(
                    delta,
                    particles,
                    store,
                    liveParticleCount,
                    snapshotSize,
                    snapshotColor,
                    this.bounds,
                    this,
                    onDied,
                    tells,
                    this._ringBufferStep(),
                    this.awaitsBirth() ? this.staysOn : undefined
                );
            } else {
                // Trails: the newborn collapse, then motion, then the trail history,
                // then removal, each over the particle objects the history lives on.
                const trailSettings = this.rendererEmitterSettings as TrailSettings;
                collapseTrailNewborns(store, particleCount, snapshotSize, snapshotColor);
                moveTrails(
                    delta,
                    particles,
                    store,
                    particleCount,
                    Boolean(trailSettings.followLocalOrigin),
                    this.worldSpace,
                    emitterMatrix
                );
                recordTrailHistory(delta, particles, particleCount, trailSettings, this.worldSpace, emitterMatrix);
                liveParticleCount = removeDeadTrails(particles, store, liveParticleCount, onDied, tells);
                if (liveParticleCount === 0) {
                    // The renderer measures ribbons, and has none to measure: culled by where the
                    // last of them were, the system would never emit another.
                    this.bounds.forget();
                }
            }
            // A particleDied listener may have disposed the system, which drops every particle.
            this.liveCount = this.destroyed ? 0 : liveParticleCount;
        } finally {
            // A listener that throws must not leave every later emitParticles() waiting for a step's end.
            this._integrating = false;
            this.spawner.recount();
        }
        this.forgetBirths();
        if (this._hasTrails && !this.destroyed) {
            this._ribbons!.step(delta, emitterMatrix);
        }
        this.deferredEmits.flush(this.spawnQueued);
        this.notifyFinished();
    }

    /** Whether a birth is due in the next step, and none was in this one, for the system or some play in it. */
    private awaitsBirth(): boolean {
        let due = this._births === BIRTH_DUE;
        for (let p = 0; this.plays !== null && p < this.plays.length; p++) {
            due ||= this.plays[p]._births === BIRTH_DUE;
        }
        return due;
    }

    private readonly staysOn = (particle: Particle): boolean => {
        const stays = (this._partIn(particle.play) ?? this)._births === BIRTH_DUE;
        this._holdsEnded ||= stays;
        return stays;
    };

    /**
     * Whether the particles that die in the coming step leave their room under {@link maxParticles}
     * to what `state` emits: only to the system's own emission, which is part of that step. What
     * {@link emitParticles} or a parent system emits may be drawn before it, beside the dying.
     * @internal
     */
    _endingMakeRoom(state: EmissionState): boolean {
        return state === this.emissionState || state instanceof PlayEmission;
    }

    private forgetBirths(): void {
        this._births = NO_BIRTH;
        for (let p = 0; this.plays !== null && p < this.plays.length; p++) {
            this.plays[p]._births = NO_BIRTH;
        }
    }

    /** Keeps the particles of `plays`, which no longer wait for them, as particles of none. @internal */
    _leavePlays(plays: readonly ParticlePlay[]): void {
        this.spawner.leavePlays(plays);
    }

    /**
     * Removes the particles the last step held for the births of this one, before any of these: they
     * find the rows, the room and the random numbers they would have found without.
     * @internal
     */
    _removeEnded(): void {
        if (!this._holdsEnded) {
            return;
        }
        this._holdsEnded = false;
        if (this.rendererSettings.renderMode === RenderMode.Trail) {
            // Its particles are at their end for as long as their ribbons fade.
            return;
        }
        this._integrating = true;
        try {
            const tells = this.behaviorPlan.toldOfDeaths.length > 0 && !this.ringBufferActive;
            removeEnded(this, tells, this._reportsDeaths ? this.fireParticleDied : undefined);
        } finally {
            this._integrating = false;
            this.spawner.recount();
        }
    }

    /** Whether a sub emitter of this system still has an emission running into its target. */
    private hasPendingSubEmission(): boolean {
        for (const behavior of this.behaviors) {
            if (behavior instanceof EmitSubParticleSystem && behavior.hasPendingEmission()) {
                return true;
            }
        }
        return false;
    }

    /**
     * Whether the system still has particles or emission to come (Unity's `IsAlive`): not
     * {@link isFinished}, or, with `withSubEmitters` (the default), any system it emits into
     * through an `EmitSubParticleSystem`, and theirs, still has particles.
     */
    isAlive(withSubEmitters = true): boolean {
        if (!this.isFinished()) {
            return true;
        }
        return withSubEmitters && this.subEmittersAlive(new Set<ParticleSystem>([this]));
    }

    /** Whether a system this one emits into has particles, or one of theirs; `seen` stops a cycle. */
    private subEmittersAlive(seen: Set<ParticleSystem>): boolean {
        for (const behavior of this.behaviors) {
            if (!(behavior instanceof EmitSubParticleSystem)) {
                continue;
            }
            const target = behavior.targetSystem;
            if (!(target instanceof ParticleSystem) || seen.has(target)) {
                continue;
            }
            seen.add(target);
            if (target.hasAnyAlive || target.hasPendingSubEmission() || target.subEmittersAlive(seen)) {
                return true;
            }
        }
        return false;
    }

    /**
     * Whether particles outlive their lifetime, held or looped until replaced: a {@link ringBufferMode}
     * on a system with {@link maxParticles}, outside the Trail render mode.
     */
    get ringBufferActive(): boolean {
        return (
            this.ringBufferMode !== 'disabled' &&
            this.maxParticles !== undefined &&
            this.rendererSettings.renderMode !== RenderMode.Trail
        );
    }

    /** Re-points every particle at the store, for {@link snapshotPreviousState}. */
    private readonly rebindParticles = (): void => this.spawner.rebind();

    /** The one `particleDied` event, filled in for each death so a death allocates nothing. */
    private readonly particleDiedEvent: ParticleSystemEvent = {type: 'particleDied', particleSystem: this};

    /** Fires `particleDied` for a particle the step retired. */
    private readonly fireParticleDied = (particle: Particle): void => {
        const event = this.particleDiedEvent;
        event.particle = particle;
        this.events.fire(event);
        event.particle = undefined;
    };

    /** The ring buffer step for {@link integrateSprites}, or undefined when particles die by age. @internal */
    _ringBufferStep(): RingBufferStep | undefined {
        if (!this.ringBufferActive) {
            return undefined;
        }
        const step = this.ringStep;
        step.pause = this.ringBufferMode === 'pauseUntilReplaced';
        // Read through the same clamp as the constructor: the field can be assigned anything.
        const {x, y} = this.ringBufferLoopRange;
        const start = Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0;
        const end = Number.isFinite(y) ? Math.min(1, Math.max(0, y)) : 1;
        step.loopStart = Math.min(start, end);
        step.loopEnd = Math.max(start, end);
        return step;
    }

    private readonly ringStep: RingBufferStep = {pause: true, loopStart: 0, loopEnd: 1};

    /** Whether the renderer fades the cells of the sheet into one another. @internal */
    _blendsTiles(): boolean {
        return blendsTiles(this.rendererSettings);
    }

    /** Set on each finish until the {@link stopAction} has run, which waits for the sub emitters. */
    private stopActionPending = false;

    private notifyFinished(): void {
        if (!this.isFinished()) {
            return;
        }
        if (!this.finishedEventFired) {
            this.finishedEventFired = true;
            // Once per finish, so an emitter enabled again from a listener or later stays enabled.
            this.stopActionPending = true;
            this.events.fire({type: 'finished', particleSystem: this});
        }
        this.applyStopAction();
    }

    /** Runs a pending {@link stopAction} once no system this one emits into has particles left. */
    private applyStopAction(): void {
        if (!this.stopActionPending) {
            return;
        }
        if (this.stopAction === 'none' || this.ignoreStopAction || this.onlyUsedByOther || this.destroyed) {
            this.stopActionPending = false;
            return;
        }
        if (this.subEmittersAlive(new Set<ParticleSystem>([this]))) {
            return;
        }
        this.stopActionPending = false;
        if (this.stopAction === 'disable') {
            this.emitter.setEnabled(false);
        } else {
            this.dispose();
        }
    }

    /**
     * Spawns what this step's emission calls for. Called by the simulation step, and by
     * `EmitSubParticleSystem` on a sub emitter target with the parent particle's state and matrix.
     */
    emit(delta: number, emissionState: EmissionState, emitterMatrix: Matrix4): void {
        const {play} = emissionState;
        if (play !== undefined && this._heldOf(play) !== undefined) {
            // From a system outside the effect, which goes on while the play stands still here.
            return;
        }
        const part = this._partIn(play);
        if (part === undefined) {
            (play as Partial<HostedPlay> | undefined)?.reaches?.(this);
            this.emission.emit(delta, emissionState, emitterMatrix);
            return;
        }
        const {_standIn} = this.emitter;
        const {emitterVelocity} = this;
        this.standIn(part);
        emissionState.shapeProgress = part.shapeProgress;
        try {
            this.emission.emit(delta, emissionState, emitterMatrix);
        } finally {
            emissionState.shapeProgress = undefined;
            this.emitter._standIn = _standIn;
            this.emitterVelocity = emitterVelocity;
        }
    }

    /**
     * Writes this system's settings. Its geometry, material and textures go into `metaData` as
     * entries the result names by uuid; give the same `metaData` to every system of a document so
     * shared ones are written once. The material entry holds live Babylon objects, so to write a
     * file use `serializeEffect`, which turns them into plain data. Runtime-only state
     * (`tint`, `beamEnd`, `simulationTarget`, the playing time) is not written.
     */
    toJSON(metaData?: BabylonMetaData | string): ParticleSystemJSONParameters {
        return particleSystemToJSON(this, metaData);
    }

    /**
     * Builds a system from {@link toJSON} output, resolving its geometry, material and texture
     * uuids through `meta`. A setting the file leaves out takes the constructor's default; an
     * unknown shape, behavior or curve type warns and takes its default, and so does a value or curve
     * point without its number, which reads as 0. Sub emitter targets stay uuids until `QuarksLoader`
     * links them. `json` is read with today's meaning: the upgrades a file of an older format needs
     * are applied by `QuarksLoader` to the whole document, not here.
     */
    static fromJSON(json: ParticleSystemJSONParameters, meta: BabylonMetaData, scene?: Scene): ParticleSystem {
        const ps = new ParticleSystem(particleSystemParametersFromJSON(json, meta, scene));
        ps.behaviors = (json.behaviors ?? [])
            .map((behaviorJson, index) => {
                return readFormatPart(`behaviors[${index}]`, () => BehaviorFromJSON(behaviorJson, ps));
            })
            .filter((behavior) => behavior !== null) as Behavior[];
        return ps;
    }

    /**
     * Appends a behavior to {@link behaviors}; it runs on existing particles from the next step.
     * Random ranges are rolled at a particle's birth, so the existing ones take the middle of them
     * and the particles born from now on roll their own. On the GPU (see {@link simulationTarget})
     * the existing ones have a number of their own too.
     */
    addBehavior(behavior: Behavior): void {
        this.behaviors.push(behavior);
        // A sub emitter added here changes which system has to update first.
        this._renderer?._invalidateUpdateOrder(this);
    }

    /**
     * The settings the renderer batches this system on. Prefer the system's setters, which move it
     * to a matching batch; after changing a field here directly, set {@link neededToUpdateRender}.
     */
    getRendererSettings(): VFXBatchSettings {
        return this.rendererSettings;
    }

    /**
     * Calls `callback` on each `event`: `'emitEnd'` when emission ends, `'finished'` when the last
     * particle of an ended system dies, `'particleDied'` per particle (with `event.particle`), and
     * `'destroy'` on dispose.
     *
     * A `'particleDied'` event and the particle on it are reused: read what you need inside the
     * callback and keep neither, since the particle's slot goes to the next one spawned. In trail
     * mode the event comes when the particle's trail is gone: after the head stopped, once the last
     * sample has run out (see `TrailSettings.dieWithParticle`). A particle that dies of age while nothing is
     * born and the next one is due a step later is drawn until then, at the end of its life, and the
     * event comes in that step, before the birth.
     *
     * A callback added or removed while an event is firing takes effect from the next event; the
     * callbacks of the one firing are all called.
     */
    addEventListener(event: ParticleSystemEventType, callback: (event: ParticleSystemEvent) => void): void {
        this.events.add(event, callback);
    }

    /** Removes every callback registered for `event`, or every callback of every event when it is left out. */
    removeAllEventListeners(event?: ParticleSystemEventType): void {
        this.events.removeAll(event);
    }

    /** Removes one callback added with {@link addEventListener}. */
    removeEventListener(event: ParticleSystemEventType, callback: (event: ParticleSystemEvent) => void): void {
        this.events.remove(event, callback);
    }

    /**
     * A new system with the same settings, behaviors and generators (copied, so the two roll
     * independently), on a new emitter node with no parent. It shares the texture, material and
     * geometry. It is not added to a renderer: call `renderer.addSystem` on it, or use
     * `QuarksUtil.instantiate` to copy a whole effect tree.
     */
    clone(): ParticleSystem {
        const newBehaviors: Array<Behavior> = this.behaviors.map((b) => b.clone());
        let rendererEmitterSettings: RendererEmitterSettings;

        if (this.renderMode === RenderMode.Trail) {
            const settings = this.rendererEmitterSettings as TrailSettings;
            rendererEmitterSettings = {
                startLength: settings.startLength.clone(),
                followLocalOrigin: Boolean(settings.followLocalOrigin),
                ...trailFlags(settings),
                ...trailCurve(settings),
                ...trailSampling(settings),
                ...(settings.sideAxis
                    ? {sideAxis: {x: settings.sideAxis.x, y: settings.sideAxis.y, z: settings.sideAxis.z}}
                    : {}),
            };
        } else if (this.renderMode === RenderMode.StretchedBillBoard) {
            rendererEmitterSettings = {
                lengthFactor: (this.rendererEmitterSettings as StretchedBillBoardSettings).lengthFactor,
                speedFactor: (this.rendererEmitterSettings as StretchedBillBoardSettings).speedFactor,
            };
        } else {
            rendererEmitterSettings = {};
        }

        const copy = new ParticleSystem({
            ...settingsForClone(this),
            shape: this.emitterShape.clone(),
            instancingGeometry: this.rendererSettings.instancingGeometry,
            instancingIndices: this.rendererSettings.instancingIndices,
            instancingUVs: this.rendererSettings.instancingUVs,
            instancingUVs2: this.rendererSettings.instancingUVs2,
            instancingNormals: this.rendererSettings.instancingNormals,
            instancingColors: this.rendererSettings.instancingColors,
            rendererEmitterSettings,
            material: this.materialRef,
            texture: this.rendererSettings.texture,
            behaviors: newBehaviors,
            lighting: this.lighting,
            rim: this.rim,
            trails: this.trails && cloneTrails(this.trails),
            ...surfaceLayersOf(this.rendererSettings),
            scene: this.emitter.getScene(),
        });
        // A sub emitter behavior transforms by its parent system's emitter;
        // the cloned behaviors still pointed at this one.
        for (const behavior of newBehaviors) {
            if (behavior instanceof EmitSubParticleSystem) {
                behavior.particleSystem = copy;
            }
        }
        if (this.tint) {
            copy.tint = this.tint;
        }
        copy.emissionMultiplier = this.emissionMultiplier;
        copy.simulationTarget = this.simulationTarget;
        const beamEnd = this.beamEnd;
        if (beamEnd) {
            // A node the beam follows stays the same node. A point is copied by value: a Babylon
            // Vector3 keeps x/y/z behind getters, which a spread would drop.
            copy.beamEnd =
                typeof (beamEnd as {getAbsolutePosition?: unknown}).getAbsolutePosition === 'function'
                    ? beamEnd
                    : {x: (beamEnd as Vector3).x, y: (beamEnd as Vector3).y, z: (beamEnd as Vector3).z};
        }
        return copy;
    }
}

// Each accessor is written out: the spawner reads some of them for every particle, and one pair of
// functions shared by all nine reads some thirty times slower.
const generatorSettings: ThisType<ParticleSystem> = {
    get startDelay() {
        return this['generators'].startDelay;
    },
    set startDelay(value: ValueInput) {
        this['generators'].startDelay = valueGeneratorFrom(value, 'startDelay');
    },
    get startLife() {
        return this['generators'].startLife;
    },
    set startLife(value: ValueInput) {
        this['generators'].startLife = valueGeneratorFrom(value, 'startLife');
    },
    get startSpeed() {
        return this['generators'].startSpeed;
    },
    set startSpeed(value: ValueInput) {
        this['generators'].startSpeed = valueGeneratorFrom(value, 'startSpeed');
    },
    get startRotation() {
        return this['generators'].startRotation;
    },
    set startRotation(value: ValueInput<ValueGenerator | FunctionValueGenerator | RotationGenerator>) {
        this['generators'].startRotation = valueGeneratorFrom(value, 'startRotation');
    },
    get startSize() {
        return this['generators'].startSize;
    },
    set startSize(value: ValueInput<ValueGenerator | FunctionValueGenerator | Vector3Generator>) {
        this['generators'].startSize = valueGeneratorFrom(value, 'startSize');
    },
    get startColor() {
        return this['generators'].startColor;
    },
    set startColor(value: ColorInput) {
        this['generators'].startColor = colorGeneratorFrom(value, 'startColor');
    },
    get startTileIndex() {
        return this['generators'].startTileIndex;
    },
    set startTileIndex(value: ValueInput<ValueGenerator>) {
        this['generators'].startTileIndex = valueGeneratorFrom(value, 'startTileIndex');
    },
    get emissionOverTime() {
        return this['generators'].emissionOverTime;
    },
    set emissionOverTime(value: ValueInput) {
        this['generators'].emissionOverTime = valueGeneratorFrom(value, 'emissionOverTime');
    },
    get emissionOverDistance() {
        return this['generators'].emissionOverDistance;
    },
    set emissionOverDistance(value: ValueInput) {
        this['generators'].emissionOverDistance = valueGeneratorFrom(value, 'emissionOverDistance');
    },
};
Object.defineProperties(ParticleSystem.prototype, Object.getOwnPropertyDescriptors(generatorSettings));

/** Whether every index points at one of `vertexCount` vertices. */
function indicesFit(indices: Uint32Array | Uint16Array, vertexCount: number): boolean {
    for (let i = 0; i < indices.length; i++) {
        if (indices[i] >= vertexCount) {
            return false;
        }
    }
    return true;
}

/** Whether `v` is set and its three components are finite numbers. */
function finiteVector(v: Vector3Like | undefined): v is Vector3Like {
    return v !== undefined && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
}
