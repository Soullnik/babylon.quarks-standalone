import {Camera} from '@babylonjs/core/Cameras/camera';
import type {AbstractEngine} from '@babylonjs/core/Engines/abstractEngine';
import type {Effect} from '@babylonjs/core/Materials/effect';
import {BaseTexture} from '@babylonjs/core/Materials/Textures/baseTexture';
import {Texture} from '@babylonjs/core/Materials/Textures/texture';
import {Frustum} from '@babylonjs/core/Maths/math.frustum';
import {Plane} from '@babylonjs/core/Maths/math.plane';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import type {Observable, Observer} from '@babylonjs/core/Misc/observable';
import type {DepthRenderer} from '@babylonjs/core/Rendering/depthRenderer';
import {Scene} from '@babylonjs/core/scene';
import type {Vector3Like} from 'quarks.core';
import {IParticleSystem, Vector3} from 'quarks.core';
import {batchLookupKey, batchSettingsEqual, shaderKeyEqual, storedBatchSettings} from './batchKey';
import type {StoredBatchSettings} from './batchSettings';
import {DrawOrder} from './drawOrder';
import {envAtlasPending} from './envAtlas';
import type {GpuSimulation} from './gpu/GpuSimulation';
import {GpuSpriteBatch} from './gpu/GpuSpriteBatch';
import {firstCamera} from './lineOfSight';
import {OrderedSubset} from './orderedSubset';
import type {ParticleEmitter} from './ParticleEmitter';
import {ParticleSystem} from './ParticleSystem';
import {ProgramCache, ProgramCompiledInfo, ProgramRequest, WarmUpOptions, WarmUpReport} from './programCache';
import {depthBinding, DepthBinding, DepthTextureOptions, SoftDepthEncoding} from './softDepth';
import {SpriteBatch} from './SpriteBatch';
import {ParticleRibbons} from './system/ParticleRibbons';
import {SIMULATION_STEP, validLongestStep} from './system/SimulationClock';
import type {SimulationTarget} from './system/types';
import {TrailBatch} from './TrailBatch';
import {sceneMeshesOf, setSceneSorting} from './transparentSort';
import {compareSteps, UpdateOrder, type UpdateSlot} from './updateOrder';
import {
    defaultMeshLighting,
    MeshLighting,
    MeshLightingSettings,
    MeshRim,
    RenderAlignment,
    RenderFace,
    RenderMode,
    SortMode,
    SurfaceLayerSettings,
    VFXBatch,
} from './VFXBatch';

/**
 * Everything about a system that decides how it is drawn: {@link ParticleSystem.getRendererSettings}
 * returns it, and the renderer draws systems whose settings match from one batch. Only the
 * settings a render mode reads count: two billboards that differ in a mesh-only setting, such as
 * `rim`, share a batch.
 *
 * A batch is one draw with one material, so its settings fall into two groups, as a Unity
 * material's keywords and texture slots against its MaterialPropertyBlock values, or an Unreal
 * material against a dynamic material instance's parameters. The shader key (render mode,
 * geometry, textures, blend and depth state, and which effects are on) decides the material.
 * The live parameters (the fade distances, alpha cutoff, pivot, size limits, reflection level,
 * rim colour, each effect's numbers, and each texture's tiling, offset and scroll) are uniforms:
 * changing one on a system that is alone in its batch writes the material in place, with no new
 * batch or material. A texture's UV channel is part of the shader key, so changing it rebuilds.
 *
 * Prefer the system's own setters, which also move it to a matching batch; after changing a
 * field directly, set {@link ParticleSystem.neededToUpdateRender}.
 */
export interface VFXBatchSettings extends SurfaceLayerSettings {
    /** Mesh particles' vertex positions, see {@link ParticleSystem.instancingGeometry}. A quad for other modes. */
    instancingGeometry: Float32Array;
    /** Triangle indices into {@link instancingGeometry}. */
    instancingIndices: Uint32Array | Uint16Array;
    /** The mesh's first UV set, two values per vertex. */
    instancingUVs?: Float32Array;
    /** The mesh's second UV set, see {@link UVChannel}. */
    instancingUVs2?: Float32Array;
    /** The mesh's vertex normals; mesh particles fall back to +Z. */
    instancingNormals?: Float32Array;
    /** The mesh's vertex colours, see {@link ParticleSystem.instancingColors}. */
    instancingColors?: Float32Array;
    /** See {@link ParticleSystem.renderMode}. */
    renderMode: RenderMode;
    /** See {@link ParticleSystem.renderOrder}. */
    renderOrder: number;
    /** See {@link ParticleSystem.uTileCount}. */
    uTileCount: number;
    /** See {@link ParticleSystem.vTileCount}. */
    vTileCount: number;
    /** See {@link ParticleSystem.blendTiles}; read with a sheet, and not by trails. */
    blendTiles: boolean;
    /** See {@link ParticleSystem.softParticles}. */
    softParticles: boolean;
    /** See {@link ParticleSystem.premultipliedMap}. Unset is false. */
    premultipliedMap?: boolean;
    /** See {@link ParticleSystem.particleColor}. Unset is true. */
    particleColor?: boolean;
    /** See {@link ParticleSystem.materialColor}, `[r, g, b, a]`. Unset is white. */
    materialColor?: readonly [number, number, number, number];
    /** See {@link ParticleSystem.materialColorScale}. Unset is 1. */
    materialColorScale?: number;
    /** See {@link ParticleSystem.sortingFudge}. Unset is 0. */
    sortingFudge?: number;
    /** See {@link ParticleSystem.softNearFade}. */
    softNearFade: number;
    /** See {@link ParticleSystem.softFarFade}. */
    softFarFade: number;
    /** Babylon alpha mode, see {@link ParticleSystem.blending}. */
    materialBlendMode: number;
    /** Whether the batch draws in the transparent pass. */
    materialTransparent: boolean;
    /** Whether particles are hidden behind nearer geometry. */
    materialDepthTest: boolean;
    /** Whether particles write depth. */
    materialDepthWrite: boolean;
    /** Alpha below which a fragment is discarded; 0 discards nothing. */
    materialAlphaTest: number;
    /** See {@link ParticleSystem.texture}. */
    texture: Texture | null;
    /**
     * The reflection a mesh particle's material carries (a Babylon material's `reflectionTexture`
     * or `environmentTexture`). It is not sampled itself: a cube texture is unfolded into
     * {@link reflectionAtlas} once it has loaded and sampled from there; anything else is kept
     * only to tell materials apart. Other render modes ignore it.
     */
    reflectionTexture: BaseTexture | null;
    /** Multiplier for the reflection sample — mirrors `texture.level`. */
    reflectionLevel: number;
    /**
     * A 3×2 atlas of cube faces (+X +Y +Z over -X -Y -Z) that mesh particles reflect, through one
     * `sampler2D`: the path that stays valid on iOS WebKit ShaderMaterial draws, where a
     * `samplerCube` or six face samplers raise GL_INVALID_OPERATION. Built from
     * {@link reflectionTexture} when that is a cube texture. Other render modes ignore it.
     */
    reflectionAtlas: BaseTexture | null;
    /** Camera layer mask of the batch mesh, see {@link ParticleSystem.layers}. */
    layerMask: number;
    /**
     * Babylon rendering group (`mesh.renderingGroupId`) the batch draws in,
     * 0 by default. Systems with different groups are batched apart.
     */
    renderingGroupId: number;
    /**
     * Whether the scene's fog applies to the particles, as it does to any other
     * mesh; true by default. Particles that lay over the frame (`ALPHA_COMBINE`,
     * `ALPHA_PREMULTIPLIED`, opaque ones) mix toward the fog colour; particles
     * that add to it or subtract from it (`ALPHA_ADD`, `ALPHA_ONEONE`,
     * `ALPHA_SCREENMODE`, `ALPHA_SUBTRACT`, …) fade toward black, since the fog
     * colour would fog the whole screen; particles that multiply it
     * (`ALPHA_MULTIPLY`) fade toward white. See {@link blendCategory}. Systems
     * that differ are batched apart.
     */
    applyFog: boolean;
    /**
     * Whether the material applies the scene's image processing (`scene.imageProcessingConfiguration`:
     * exposure, contrast, tone mapping, vignette, colour curves, colour grading, dithering), as
     * Babylon's own `ParticleSystem` and its standard and PBR materials do; unset reads as true.
     * When the configuration is applied by a post process (a `DefaultRenderingPipeline` with image
     * processing on), the material leaves its colour in linear space for it, as those materials do.
     * Off, the material does neither: its colour is written as authored. That does not keep the
     * particles out of a post process, which processes the whole frame; particles that must reach
     * the screen untouched are drawn by a camera the pipeline is not attached to. Systems that
     * differ are batched apart. See {@link ParticleSystem.applyImageProcessing}.
     */
    applyImageProcessing?: boolean;
    /**
     * Offset of billboard quads from their particle, in particle-size units
     * (Unity's renderer Pivot). On billboards x/y move the quad in its own plane
     * before it is rotated and z moves it toward the camera (up for horizontal
     * billboards). On stretched billboards x runs from the head to the tail and
     * y across, and z is unused. Absent or zero: no offset. Meshes ignore it.
     */
    pivot?: Vector3Like;
    /** Draw order within each system, see {@link SortMode}. Unset is `'none'`. Systems that differ are batched apart. */
    sortMode?: SortMode;
    /**
     * Which faces a mesh particle draws, see {@link RenderFace}. Unset is `'both'`. Mesh systems
     * that differ are batched apart; other render modes ignore it.
     */
    renderFace?: RenderFace;
    /**
     * The axes a mesh particle's rotation is measured in and a billboard's quad is laid along, see
     * {@link RenderAlignment}. Unset is `'simulation'`. Mesh systems that differ are batched apart,
     * and billboards laid along other axes than the camera's; other render modes ignore it.
     */
    renderAlignment?: RenderAlignment;
    /**
     * Smallest size a billboard or stretched particle may have on screen, as a
     * fraction of the viewport height (Unity's Min Particle Size); 0 by default.
     * Meshes and trails ignore it. Systems that differ are batched apart.
     */
    minParticleSize?: number;
    /**
     * Largest size a billboard or stretched particle may have on screen, as a
     * fraction of the viewport height (Unity's Max Particle Size); unlimited by
     * default. Meshes and trails ignore it. Systems that differ are batched apart.
     */
    maxParticleSize?: number;
    /**
     * How mesh particles are lit (`'unlit'`, `'fixed'` or `'scene'`); unset is
     * `'fixed'`. See {@link MeshLighting}. Other render modes ignore it.
     */
    lighting?: MeshLighting;
    /** Rim (Fresnel) term on mesh particles; unset draws none. See {@link MeshRim}. */
    rim?: MeshRim;
}

/**
 * How {@link BatchedRenderer.configureAdaptivePerformance} trades particles for frame time: each
 * update that runs over `targetFrameMs` lowers every system's quality factor (see
 * {@link ParticleSystem.setQualityFactor}) by `decreaseStep`, each one under it raises the factor
 * by `increaseStep`, within `minQuality` and `maxQuality`.
 */
export interface AdaptivePerformanceOptions {
    /** CPU time in milliseconds the renderer's update may take before quality drops. Default 16.7. */
    targetFrameMs: number;
    /** Lowest quality factor, 0.1 to 1 ({@link ParticleSystem.setQualityFactor} clamps lower values). Default 0.35. */
    minQuality: number;
    /** Highest quality factor, `minQuality` to 1. Default 1. */
    maxQuality: number;
    /** Quality lost per update over budget. Default 0.08. */
    decreaseStep: number;
    /** Quality regained per update within budget. Default 0.02. */
    increaseStep: number;
}

/** A snapshot of the renderer's adaptive performance, from {@link BatchedRenderer.getAdaptivePerformanceState}. */
export interface AdaptivePerformanceState extends AdaptivePerformanceOptions {
    /** Whether adaptive performance is on. */
    enabled: boolean;
    /** The quality factor the systems run at now. */
    currentQuality: number;
    /** CPU time the last measured update took, in milliseconds; kept from the last update while off. */
    lastFrameCpuMs: number;
}

/** Something with a part in each {@link BatchedRenderer.update}. @internal */
export interface FramePart {
    /** Before the systems step, and before it is settled which of them do. */
    beforeSteps(): void;
    /** After they have, before the batches are filled. */
    afterSteps(): void;
    /** Before the batches are filled by {@link BatchedRenderer.refreshBatches}, with no step taken. */
    beforeRefresh(): void;
}

/** A system the renderer steps. */
interface SystemSlot extends UpdateSlot {
    /** The emitter {@link awake} is kept for. */
    emitter: IParticleSystem['emitter'] | null;
    /** Stops keeping {@link awake}. */
    unwatch: () => void;
}

/**
 * Draws particle systems, batching the ones that draw alike into one instanced mesh each, and
 * advances them every frame. It is a node in the scene; make one per scene, add each system with
 * {@link addSystem}, and call {@link update} once per frame:
 *
 * ```ts
 * const renderer = new BatchedRenderer('particles', scene);
 * renderer.addSystem(system);
 * scene.onBeforeRenderObservable.add(() => renderer.update(scene.getEngine().getDeltaTime() / 1000));
 * ```
 *
 * Systems step on a fixed 60 Hz clock, so an effect plays out the same at any frame rate.
 *
 * The renderer is a node so the batches have a parent to live under: disabling it hides them,
 * disposing it disposes them. Its transform moves nothing: particles are placed in the world by
 * their emitters, and the batch meshes draw them there whatever the renderer's position, rotation
 * or scale. A system belongs to one renderer at a time: adding it to another takes it out of the
 * first.
 */
export class BatchedRenderer extends TransformNode {
    private readonly batchList: Array<VFXBatch> = [];
    private readonly batchIndexOf = new Map<IParticleSystem, number>();

    /** The batches, one draw each, to inspect what is drawn; the renderer makes and frees them. */
    get batches(): ReadonlyArray<VFXBatch> {
        return this.batchList;
    }

    /** Index into {@link batches} of each system's batch, to inspect; the renderer keeps it. */
    get systemToBatchIndex(): ReadonlyMap<IParticleSystem, number> {
        return this.batchIndexOf;
    }
    /** Seconds this renderer has been updated for; the clock UV and erosion scrolling run on. */
    private elapsed = 0;
    private depth: DepthBinding | null = null;
    /** The batches by {@link batchLookupKey}, each key's in the order they were made. */
    private readonly batchesByKey = new Map<string, VFXBatch[]>();
    /** The systems, in the order they were added. */
    private readonly slotOf = new Map<IParticleSystem, SystemSlot>();
    private systemsAdded = 0;
    private readonly updateOrder = new UpdateOrder(this.slotOf);
    private readonly frameParts = new Set<FramePart>();
    private batchesMade = 0;
    /**
     * The batches a frame has to look at: those with an emitter enabled, with a last fill to take
     * off the screen, or with no system left. The others wait for {@link setAwake} or a new system.
     */
    private readonly runningBatches = new OrderedSubset<VFXBatch>((a, b) => a._made - b._made);
    /**
     * How long an empty batch is kept before it is disposed. Systems that toggle
     * a setting back and forth reuse the batch within this window instead of
     * rebuilding a mesh and material every time.
     */
    private static readonly EMPTY_BATCH_GRACE_FRAMES = 120;
    private adaptivePerformanceState: AdaptivePerformanceState = {
        enabled: false,
        targetFrameMs: 16.7,
        minQuality: 0.35,
        maxQuality: 1,
        decreaseStep: 0.08,
        increaseStep: 0.02,
        currentQuality: 1,
        lastFrameCpuMs: 0,
    };
    private lastAppliedQuality = Number.NaN;
    private meshLighting: MeshLightingSettings = defaultMeshLighting();
    private readonly programs = new ProgramCache();

    /**
     * Where the systems that leave {@link ParticleSystem.simulationTarget} unset are simulated:
     * `'cpu'`, the default, `'gpu'` or `'auto'`. One switch for a whole scene; a system that cannot
     * run on the GPU stays on the CPU, tells why in {@link ParticleSystem.simulationFallbackReasons},
     * and says nothing in the console, as it was not asked for by itself. Can be changed at any
     * time; the particles alive in the systems that move are dropped. A system that has particles
     * from {@link ParticleSystem.emitParticles} when it is added simulated them on the CPU, for want
     * of a renderer, and stays there until they are gone, unless it goes on emitting others: add it
     * first, or give it a target of its own.
     */
    simulationTarget: SimulationTarget = 'cpu';

    /**
     * Whether systems whose {@link ParticleSystem.cullingMode} is not
     * `'always'` are tested against the active cameras each frame and paused
     * while unseen. Off, every system simulates every frame; the batches' own
     * frustum culling of the draw stays on either way.
     */
    cullingEnabled = true;

    /**
     * Time per frame, in milliseconds, that systems coming back into view may
     * spend together on the steps they missed while culled (`'pauseAndCatchUp'`).
     * Steps that do not fit are dropped, not deferred, so a crowd of effects
     * reappearing at once costs at most this. 2 by default.
     */
    catchUpBudgetMs = 2;

    /**
     * Time per frame, in milliseconds, after which the systems still to be
     * advanced run one step instead of catching up on a long frame. The time
     * the skipped steps would have covered is dropped, so a frame that already
     * ran long cannot make the next one longer still. Unlimited by default;
     * {@link configureAdaptivePerformance} does not set it.
     */
    simulationBudgetMs = Infinity;

    private sortsWithScene = false;

    /**
     * Whether the systems are sorted by distance among the scene's own transparent meshes, such as
     * water and glass, as Unity and Unreal sort them. Such a mesh then has order 0, the default
     * {@link ParticleSystem.renderOrder}, until its `alphaIndex` is set, where Babylon draws it after
     * every system, those in front of it too. Systems that share a batch and stand on either side of a
     * mesh are drawn in two calls, one before it and one after it: up to one call more for each mesh
     * that comes between them.
     *
     * An `alphaIndex` or a `renderOrder` that was set means what it did and comes before distance: a
     * system with a higher one is drawn over the glass it stands behind. A mesh and a system are each
     * sorted as a whole, by the centre of their bounds, so a wide sheet of water may want
     * `alphaIndex = -1`, drawn before every system. A mesh that comes into view parts a batch from the
     * next frame on.
     *
     * With several active cameras, each view sorts the meshes and the draws of the systems by the
     * distance from its own camera. The batches are parted once for all of them, as the first active
     * camera sees it: in the other views, a batch whose systems stand on either side of a mesh may be
     * drawn whole, on one side of it.
     *
     * It holds for the whole scene, in the rendering groups where transparent systems are drawn, while
     * any renderer of the scene has it on: for the systems of the other renderers, and for the scene's
     * meshes among each other, where one without an `alphaIndex` is now drawn before one whose index
     * is above 0; give it a large one of its own to keep it last. Mirrors and other render targets, and
     * a scene drawn by a frame graph, sort in lists of their own and are left as they are.
     *
     * A setting of the application, which effect files do not carry. It can be changed at any time.
     * Default false: Babylon's order.
     */
    get sortWithSceneMeshes(): boolean {
        return this.sortsWithScene;
    }

    set sortWithSceneMeshes(sort: boolean) {
        const on = Boolean(sort) && !this.isDisposed();
        if (on !== this.sortsWithScene) {
            this.sortsWithScene = on;
            setSceneSorting(this.getScene(), on);
        }
    }

    private longestStep = SIMULATION_STEP;

    /**
     * Longest step of the simulation, in seconds: 1/60 by default, at most 0.1. A frame that took
     * longer than 1/60 s runs several steps of that, each of which costs as much as a whole frame
     * at 60 fps: a frame that was late makes the next one late too, and a slow device pays most.
     * With a longer step allowed such a frame runs fewer and longer ones, one where it fits, as
     * Unity's particles do up to `Time.maximumParticleDeltaTime` (0.03 s). A frame that owes one
     * step runs it as before: each at 60 fps and above, unless `playbackSpeed` is over 1.
     *
     * Curves over life are the same at any step, and so are the bursts, how many particles a
     * steady rate emits and where along the way of a moving emitter. The rest is followed more
     * coarsely the longer a step is: its particles are all of one age, one that lives no longer
     * than it is never seen, and a rate that changes, a force, a noise field and a collision are
     * taken once for the whole of it.
     *
     * Systems in the Trail render mode, whose length is counted in steps, and systems simulated on
     * the GPU keep steps of 1/60 s, and so does the time a culled system catches up on.
     */
    get maxSimulationStep(): number {
        return this.longestStep;
    }

    set maxSimulationStep(seconds: number) {
        this.longestStep = validLongestStep(seconds);
    }

    /** Frustum planes of each active camera, six per camera, reused across updates. */
    private readonly cameraPlanes: Plane[][] = [];
    /** Each active camera's `layerMask`, parallel to {@link cameraPlanes}. */
    private readonly cameraMasks: number[] = [];
    /** How many cameras {@link cameraPlanes} holds this update. */
    private cameraCount = 0;
    private readonly boundsMin = new Vector3();
    private readonly boundsMax = new Vector3();

    private readonly contextRestored: Observer<AbstractEngine>;

    constructor(name: string, scene: Scene) {
        super(name, scene);
        // Babylon remakes the batches' buffers from their last upload, only their filled start: built
        // whole again and refilled from the particles as they are, a paused scene keeps its picture.
        this.contextRestored = scene.getEngine().onContextRestoredObservable.add(() => {
            for (const batch of this.batchList) {
                batch.restoreBuffers();
            }
            this.refreshBatches();
        });
    }

    /**
     * Gathers the frustum planes and layer masks of the cameras the scene renders with, and returns
     * how many. 0 when there is no camera yet; systems are then never culled. Allocates only when a
     * camera is added.
     */
    private collectCameras(): number {
        const scene = this.getScene();
        const activeCameras = scene.activeCameras;
        const activeCamera = scene.activeCamera;
        const cameras: readonly Camera[] =
            activeCameras && activeCameras.length > 0 ? activeCameras : activeCamera ? [activeCamera] : [];
        for (let c = 0; c < cameras.length; c++) {
            const camera = cameras[c];
            // Both matrices are recomputed only on demand: a camera moved since
            // the last render would otherwise be tested where it was, and one
            // that has not rendered yet has no projection at all.
            camera.getViewMatrix();
            camera.getProjectionMatrix();
            const planes = (this.cameraPlanes[c] ??= [0, 1, 2, 3, 4, 5].map(() => new Plane(0, 0, 0, 0)));
            Frustum.GetPlanesToRef(camera.getTransformationMatrix(), planes);
            this.cameraMasks[c] = camera.layerMask;
        }
        this.cameraCount = cameras.length;
        return cameras.length;
    }

    /**
     * True when `system`'s world bounds reach into the frustum of at least one camera whose
     * `layerMask` shares a bit with the system's (a camera that does not render the system's layer
     * does not see it), or when it has no bounds to test (empty, or not yet measured).
     */
    private isSystemInView(system: ParticleSystem): boolean {
        const min = this.boundsMin;
        const max = this.boundsMax;
        if (!system.getWorldBounds(min, max)) {
            return true;
        }
        const layerMask = system.layers.mask;
        for (let c = 0; c < this.cameraCount; c++) {
            if ((this.cameraMasks[c] & layerMask) === 0) {
                continue;
            }
            const planes = this.cameraPlanes[c];
            let inside = true;
            for (let p = 0; p < 6; p++) {
                const plane = planes[p];
                const n = plane.normal;
                // The box corner farthest along the plane's normal: if even it
                // is behind the plane, the whole box is.
                const x = n.x >= 0 ? max.x : min.x;
                const y = n.y >= 0 ? max.y : min.y;
                const z = n.z >= 0 ? max.z : min.z;
                if (n.x * x + n.y * y + n.z * z + plane.d < 0) {
                    inside = false;
                    break;
                }
            }
            if (inside) {
                return true;
            }
        }
        return false;
    }

    private static clamp(value: number, min: number, max: number): number {
        return Math.max(min, Math.min(max, value));
    }

    /**
     * Starts drawing and updating `system`, in the batch whose settings match its own (a new one if
     * none does). Add each system of an effect, or use `QuarksUtil.addToBatchRenderer` on its root.
     */
    addSystem(system: IParticleSystem): void {
        if (this.isDisposed()) {
            throw new Error('BatchedRenderer.addSystem: the renderer has been disposed');
        }
        const particleSystem = system as ParticleSystem;
        if (particleSystem.emitter.getScene() !== this.getScene()) {
            // Its batch would hold meshes and materials of two scenes.
            throw new Error('BatchedRenderer.addSystem: the system belongs to another scene');
        }
        const previous = particleSystem._renderer;
        if (previous !== undefined && previous !== this) {
            // One renderer at a time, or two would step and draw it.
            previous.deleteSystem(system);
        }
        particleSystem._renderer = this;
        particleSystem._simulation.joins(previous === undefined);
        // Added again after its settings changed: out of the old batch first, so it lands in the
        // one that matches now rather than in both.
        this.removeFromBatch(system);
        let slot = this.slotOf.get(system);
        const joins = !slot;
        if (!slot) {
            slot = {
                system,
                awake: false,
                emitter: null,
                unwatch: () => {},
                added: this.systemsAdded++,
                targets: [],
                place: null,
            };
            this.slotOf.set(system, slot);
            this.updateOrder.relink(slot);
        }
        if (slot.emitter !== system.emitter) {
            this.watchEmitter(slot);
        }
        if (this.adaptivePerformanceState.enabled) {
            particleSystem.setQualityFactor(this.adaptivePerformanceState.currentQuality);
        }
        this.assignToBatch(particleSystem, joins);
        this.placeTrails(particleSystem);
    }

    /** Follows the emitter's enabled state, its parents' included, instead of asking for it each frame. */
    private watchEmitter(slot: SystemSlot): void {
        slot.unwatch();
        const emitter = slot.system.emitter as ParticleEmitter;
        slot.emitter = emitter;
        const changed = emitter.onEffectiveEnabledStateChangedObservable;
        // Asked, not told: when another observer sets it back, the calls come in reverse order.
        const sync = (): void => {
            this.setAwake(slot, emitter.isEnabled());
        };
        // Last, never first: an observer that adds the system would be moved along by it, and called without end.
        const watch = changed.add(sync);
        // Not `watch.remove()`, which leaves the observable counting one observer too many.
        slot.unwatch = () => changed.remove(watch);
        sync();
    }

    private setAwake(slot: SystemSlot, awake: boolean): void {
        if (slot.awake !== awake) {
            slot.awake = awake;
            this.updateOrder.wokenOrAsleep(slot);
            if (awake) {
                (slot.system as ParticleSystem)._wake();
            }
        }
        // Even when that is no news: the system may have joined its batch in between, before the calls came.
        const batchIndex = this.batchIndexOf.get(slot.system);
        if (batchIndex !== undefined) {
            const batch = this.batchList[batchIndex];
            batch.setSystemEnabled(slot.system, awake);
            if (awake) {
                this.runningBatches.set(batch, true);
            }
        }
        const ribbons = (slot.system as ParticleSystem)._ribbons;
        if (ribbons?.batch !== undefined) {
            ribbons.batch.setSystemEnabled(standIn(ribbons), awake);
            if (awake) {
                this.runningBatches.set(ribbons.batch, true);
            }
        }
    }

    /**
     * Follows the emitter of `system` again: a node disposed under a system that plays on has
     * dropped its observers, and can still be disabled and enabled.
     * @internal
     */
    _rewatchEmitter(system: IParticleSystem): void {
        const slot = this.slotOf.get(system);
        if (slot) {
            this.watchEmitter(slot);
        }
    }

    /**
     * Places a system into a compatible batch, creating one when none matches. A system that does
     * not draw (see {@link ParticleSystem.rendererEnabled}) stays in none. One that `joins` the
     * renderer chooses between the CPU and the GPU now. Any other on the CPU stays there for this:
     * its particles do not come along, and a paused one, which may not play on soon, would lose them.
     */
    private assignToBatch(particleSystem: ParticleSystem, joins: boolean) {
        if (!particleSystem.rendererEnabled) {
            return;
        }
        const system = particleSystem as IParticleSystem;
        const {_simulation} = particleSystem;
        const onGpu = (joins || _simulation.simulation !== undefined) && _simulation.current() !== undefined;
        const index = this.batchIndexFor(particleSystem.getRendererSettings(), onGpu);
        const batch = this.batchList[index];
        batch.addSystem(system);
        this.runningBatches.set(batch, true);
        this.batchIndexOf.set(system, index);
    }

    /**
     * Has the {@link ParticleSystem.trails} of a system drawn by the trail batch their settings
     * match, or by none when it draws none.
     */
    private placeTrails(system: ParticleSystem): void {
        const ribbons = system._ribbons;
        if (ribbons === undefined) {
            return;
        }
        if (!system._hasTrails || !system.rendererEnabled) {
            this.takeTrailsOut(ribbons);
            return;
        }
        const settings = ribbons.batchSettings();
        const stored = storedBatchSettings(settings);
        const {batch} = ribbons;
        if (batch !== undefined) {
            if (batchSettingsEqual(batch.settings, stored)) {
                return;
            }
            if (
                batch.systems.size === 1 &&
                shaderKeyEqual(batch.settings, stored) &&
                this.findBatch(stored, false) === undefined
            ) {
                batch.applyLiveSettings(stored);
                return;
            }
        }
        this.takeTrailsOut(ribbons);
        const next = this.batchList[this.batchIndexFor(settings, false)];
        next.addSystem(standIn(ribbons));
        this.runningBatches.set(next, true);
        ribbons.batch = next;
    }

    private takeTrailsOut(ribbons: ParticleRibbons): void {
        if (ribbons.batch !== undefined) {
            ribbons.batch.removeSystem(standIn(ribbons));
            this.runningBatches.set(ribbons.batch, true);
            ribbons.batch = undefined;
        }
    }

    /** The index of the batch that draws `settings`, created when none does. */
    private batchIndexFor(settings: VFXBatchSettings, onGpu: boolean): number {
        const stored = storedBatchSettings(settings);
        const existing = this.findBatch(stored, onGpu);
        if (existing) {
            return this.batchList.indexOf(existing);
        }
        let batch: VFXBatch;
        const scene = this.getScene();
        switch (settings.renderMode) {
            case RenderMode.Trail:
                batch = new TrailBatch(settings, scene, this.depth);
                break;
            case RenderMode.Mesh:
            case RenderMode.BillBoard:
            case RenderMode.VerticalBillBoard:
            case RenderMode.HorizontalBillBoard:
            case RenderMode.StretchedBillBoard:
            case RenderMode.Beam:
                batch = new (onGpu ? GpuSpriteBatch : SpriteBatch)(settings, scene, this.depth);
                break;
            default:
                throw new Error(`Unsupported render mode: ${settings.renderMode}`);
        }
        batch.attachTo(this);
        batch.attachPrograms(this.programs);
        batch.applyMeshLighting(this.meshLighting);
        batch._made = this.batchesMade++;
        this.batchList.push(batch);
        this.runningBatches.set(batch, true);
        const key = batchLookupKey(stored);
        const alike = this.batchesByKey.get(key);
        if (alike) {
            alike.push(batch);
        } else {
            this.batchesByKey.set(key, [batch]);
        }
        return this.batchList.length - 1;
    }

    /** The batch that can take another system of `stored`, or undefined when there is none yet. */
    private findBatch(stored: StoredBatchSettings, onGpu: boolean): VFXBatch | undefined {
        return this.batchesByKey
            .get(batchLookupKey(stored))
            ?.find(
                (batch) =>
                    (batch instanceof GpuSpriteBatch ? onGpu && batch.vacant : !onGpu) &&
                    batchSettingsEqual(batch.settings, stored)
            );
    }

    /**
     * Compiles every shader program the given systems will draw with in this renderer, before
     * they draw, under the depth texture and the scene's image processing set now, so call it once
     * the scene is set up. The systems are not added, and a batch made for them is not
     * drawn until a system is; an effect can be loaded, warmed up and disposed, and played later.
     * Without systems, it warms up the batches the renderer has now. Unity's
     * `ShaderVariantCollection.WarmUp` does the same for its shaders.
     *
     * What is compiled is the batch's own material for the settings the systems have now. A system
     * whose render settings change later (texture, blending, render mode, soft particles) lands in
     * another batch and needs warming up again, as does every batch after the depth texture or the
     * image processing changes. Passes that draw a batch's mesh with programs of their own (a glow
     * layer, a depth renderer, a shadow map, clip planes) compile them at their first draw. The
     * targets of a sub-emitter are warmed up when passed; `QuarksUtil.warmUp` finds those
     * under the root it is given.
     *
     * Resolves once the programs have compiled. A program waits for the textures its material
     * samples, and a mesh batch for its reflection atlas, so the promise waits for them too, and
     * keeps their batches while it does: a texture still loading keeps it waiting until
     * `options.signal` aborts. A mesh system whose atlas is still being built from its cube map
     * draws from another batch once it is, so that batch is warmed up too. A batch whose texture
     * failed to load is skipped, as Babylon never draws it. A program that fails to compile is not
     * waited for. Rejects when the renderer is disposed first. The programs are kept compiled until
     * the renderer is disposed or {@link releasePrograms} is called, as every program its batches
     * compile is.
     *
     * On WebGPU this compiles the shaders; the render pipeline is still made by the first draw. The
     * compute shaders of a system simulated on the GPU are compiled whole, in the background. A
     * system whose compute shaders fail is on the CPU by the end, so
     * {@link ParticleSystem.activeSimulationTarget} is then where each one plays.
     *
     * @example
     * ```ts
     * const fire = await new QuarksLoader(scene).load('fire.json');
     * await QuarksUtil.warmUp(fire, renderer);
     * ```
     */
    async warmUp(systems?: Iterable<IParticleSystem>, options: WarmUpOptions = {}): Promise<WarmUpReport> {
        if (this.isDisposed()) {
            throw new Error('BatchedRenderer.warmUp: the renderer has been disposed');
        }
        const {signal} = options;
        checkWarmUp(signal);
        const given: ParticleSystem[] = [];
        if (systems !== undefined) {
            for (const system of systems) {
                const particleSystem = system as ParticleSystem;
                if (particleSystem.emitter.getScene() !== this.getScene()) {
                    throw new Error('BatchedRenderer.warmUp: the system belongs to another scene');
                }
                if (particleSystem.rendererEnabled) {
                    given.push(particleSystem);
                }
            }
        }

        const report: WarmUpReport = {compiled: 0, cached: 0};
        const effects = new Set<Effect>();
        const keptWhileWarming = this.programs.keepWhileWarming(effects);
        const requests = new Map<VFXBatch, {request: ProgramRequest; names: string[]}>();
        let waiting: VFXBatch[] = [];
        const ask = (batch: VFXBatch): string[] => {
            let asked = requests.get(batch);
            if (!asked) {
                const names: string[] = [];
                asked = {request: batch.beginWarmUp(report, () => names), names};
                requests.set(batch, asked);
                waiting.push(batch);
            }
            return asked.names;
        };
        const simulating = new Map<GpuSimulation, ParticleSystem>();
        const askFor = (system: ParticleSystem): void => {
            if (!this._holds(system)) {
                // One in no renderer yet is warmed up for where it will run in this one.
                system._simulation.warmsUp(this);
            }
            if (system.neededToUpdateRender) {
                // The next update takes them up; kernels that write other instances have to compile too.
                system._simulation.renderSettingsChanged();
            }
            const simulation = system._simulation.current();
            if (simulation !== undefined) {
                simulating.set(simulation, system);
            }
            const batch = this.nextBatchOf(system, simulation !== undefined);
            if (batch.systems.size === 0) {
                batch.hide();
            }
            ask(batch).push(system.emitter.name);
            if (system._hasTrails) {
                const trails = this.batchList[this.batchIndexFor(system._ribbons!.batchSettings(), false)];
                if (trails.systems.size === 0) {
                    trails.hide();
                }
                ask(trails).push(system.emitter.name);
            }
        };
        try {
            if (systems === undefined) {
                for (const batch of [...this.batchList]) {
                    const names = ask(batch);
                    for (const system of batch.systems) {
                        names.push((system as ParticleSystem).emitter.name);
                        if ((system as unknown) instanceof ParticleRibbons) {
                            // The trails of a system, which is in a batch of its own.
                            continue;
                        }
                        given.push(system as ParticleSystem);
                        const simulation = (system as ParticleSystem)._simulation.current();
                        if (simulation !== undefined) {
                            simulating.set(simulation, system as ParticleSystem);
                        }
                    }
                }
            } else {
                for (const system of given) {
                    askFor(system);
                }
            }
            // A system whose atlas is still being built moves to another batch once it is.
            let awaitingAtlas = given.filter((system) => this.awaitsEnvAtlas(system));
            for (;;) {
                const stillAwaiting: ParticleSystem[] = [];
                for (const system of awaitingAtlas) {
                    if (this.awaitsEnvAtlas(system)) {
                        stillAwaiting.push(system);
                    } else if (!system.isDisposed) {
                        askFor(system);
                    }
                }
                awaitingAtlas = stillAwaiting;
                const stillWaiting: VFXBatch[] = [];
                for (const batch of waiting) {
                    const compiled = batch.compilePrograms(requests.get(batch)!.request);
                    if (compiled === null) {
                        stillWaiting.push(batch);
                        continue;
                    }
                    for (const effect of compiled) {
                        effects.add(effect);
                    }
                }
                waiting = stillWaiting;
                // Every one is asked, so that they all compile at once.
                for (const [simulation, system] of simulating) {
                    if (simulation.poll(true) !== 'loading') {
                        simulating.delete(simulation);
                        if (system._simulation.leaveFailed()) {
                            askFor(system);
                        }
                    }
                }
                if (
                    waiting.length === 0 &&
                    awaitingAtlas.length === 0 &&
                    simulating.size === 0 &&
                    allCompiled(effects)
                ) {
                    break;
                }
                // A timer rather than frames: a hidden page draws none and would never finish.
                await pause(WARM_UP_POLL_MS, signal);
                checkWarmUp(signal);
                if (this.isDisposed()) {
                    throw new Error('BatchedRenderer.warmUp: the renderer was disposed during the warm-up');
                }
            }
        } finally {
            keptWhileWarming();
            for (const [batch, {request}] of requests) {
                batch.endWarmUp(request);
            }
        }
        report.cached = Math.max(0, effects.size - report.compiled);
        return report;
    }

    /**
     * The batch `system` draws from once its render settings of now are taken up, see
     * {@link updateSystem}: one drawn from the GPU has its batch alone, and keeps it for as long as
     * its shader is the same.
     */
    private nextBatchOf(system: ParticleSystem, onGpu: boolean): VFXBatch {
        const settings = system.getRendererSettings();
        const index = onGpu ? this.batchIndexOf.get(system) : undefined;
        if (index !== undefined && shaderKeyEqual(this.batchList[index].settings, storedBatchSettings(settings))) {
            return this.batchList[index];
        }
        return this.batchList[this.batchIndexFor(settings, onGpu)];
    }

    private awaitsEnvAtlas(system: ParticleSystem): boolean {
        const settings = system.getRendererSettings();
        const cube = settings.reflectionTexture;
        return (
            settings.renderMode === RenderMode.Mesh &&
            !settings.reflectionAtlas &&
            !!cube?.isCube &&
            envAtlasPending(cube, this.getScene())
        );
    }

    /**
     * Raised when one of the renderer's batches compiles a shader program, for a draw or for
     * {@link warmUp}: counted from the point an application expects every effect to be compiled
     * (a loading screen closed, a pool filled, a scene switched), it names the effects it did not
     * warm up. A program taken from the engine's cache is not reported.
     */
    get onProgramCompiledObservable(): Observable<ProgramCompiledInfo> {
        return this.programs.onProgramCompiled;
    }

    /**
     * Lets go of the shader programs the renderer keeps compiled (see {@link warmUp}). The ones a
     * batch draws with stay, and so may those a batch switched between: Babylon keeps a reference
     * of its own each time a material changes program. The others are freed, and compile again
     * when an effect needs them. Those a running {@link warmUp} has compiled or is compiling stay
     * kept. For an editor or a gallery that goes through many effects; an application that plays
     * its effects again keeps them. Under Babylon's `Effect.PersistentMode` nothing is freed.
     */
    releasePrograms(): void {
        this.programs.release();
    }

    /**
     * Stops drawing and updating `system`; disposing the system calls it. Its particles are left as they are.
     * @returns Whether the system was in one of this renderer's batches.
     */
    deleteSystem(system: IParticleSystem): boolean {
        const removed = this.removeFromBatch(system);
        const ribbons = (system as ParticleSystem)._ribbons;
        const slot = this.slotOf.get(system);
        if (slot === undefined) {
            return removed;
        }
        if (ribbons !== undefined) {
            this.takeTrailsOut(ribbons);
        }
        slot.unwatch();
        this.slotOf.delete(system);
        this.updateOrder.remove(slot);
        return removed;
    }

    /** Whether `system` is one of the renderer's: it knows its last renderer when it is in none. @internal */
    _holds(system: IParticleSystem): boolean {
        return this.slotOf.has(system);
    }

    /** Detaches a system from its batch, leaving the renderer's system list alone. */
    private removeFromBatch(system: IParticleSystem): boolean {
        const batchIndex = this.batchIndexOf.get(system);
        if (batchIndex === undefined) {
            return false;
        }
        const batch = this.batchList[batchIndex];
        batch.removeSystem(system);
        this.runningBatches.set(batch, true);
        this.batchIndexOf.delete(system);
        return true;
    }

    /**
     * Has a system that moved between the CPU and the GPU drawn by a batch for where it is now. At
     * once, as a paused system goes through no update that would. One in no batch gets the right
     * one when it is put in one. Among systems at one distance it keeps its place.
     * @internal
     */
    _simulationMoved(system: ParticleSystem): void {
        if (!this.batchIndexOf.has(system)) {
            return;
        }
        const {_drawRank, _drawPlace} = system;
        this.updateSystem(system);
        system._drawRank = _drawRank;
        system._drawPlace = _drawPlace;
    }

    /**
     * Takes a system's changed render settings. When only live parameters changed (see
     * {@link VFXBatchSettings}) and the system is alone in its batch, the batch's material is
     * written in place. Otherwise the system moves to the batch its settings now match, or leaves
     * its batch when it no longer draws (see {@link ParticleSystem.rendererEnabled}). The system
     * keeps its place in the update order, so this is safe to call mid-frame. A system the
     * renderer does not hold is left alone.
     */
    updateSystem(system: IParticleSystem) {
        if (!this.slotOf.has(system)) {
            // Removed (or never added): it stays out until addSystem brings it back.
            return;
        }
        this.placeSystem(system);
        this.placeTrails(system as ParticleSystem);
    }

    private placeSystem(system: IParticleSystem): void {
        if (!(system as ParticleSystem).rendererEnabled) {
            this.removeFromBatch(system);
            return;
        }
        const batchIndex = this.batchIndexOf.get(system);
        if (batchIndex !== undefined) {
            const batch = this.batchList[batchIndex];
            const settings = storedBatchSettings((system as ParticleSystem).getRendererSettings());
            const onGpu = (system as ParticleSystem)._simulation.simulation !== undefined;
            // Among others it moves even to its own batch: the last to take its settings is drawn last.
            if (
                batch.systems.size === 1 &&
                shaderKeyEqual(batch.settings, settings) &&
                batch instanceof GpuSpriteBatch === onGpu
            ) {
                // A batch that already draws with these values takes the system instead, so two
                // batches never hold the same settings. One drawn from the GPU has its batch alone.
                const matching = onGpu ? undefined : this.findBatch(settings, false);
                if (matching === undefined || matching === batch) {
                    batch.applyLiveSettings(settings);
                    this.placeLast(system as ParticleSystem, batch);
                    return;
                }
            }
            if (
                batch._made !== (system as ParticleSystem)._drawRank &&
                batch instanceof GpuSpriteBatch === onGpu &&
                batchSettingsEqual(batch.settings, settings)
            ) {
                // It came here from the GPU or the CPU: added again, it would lose the place it has kept.
                return;
            }
        }
        this.removeFromBatch(system);
        this.addSystem(system);
    }

    /**
     * Places `system`, which has taken its settings in `batch`, after the others of the batch its
     * place is in: there too, the last to take its settings is drawn last, wherever each of them
     * runs. One whose settings are others now keeps the place it has.
     */
    private placeLast(system: ParticleSystem, batch: VFXBatch): void {
        const rank = system._drawRank;
        const home = batch._made === rank ? batch : this.batchList.find(({_made}) => _made === rank);
        if (home === undefined || home instanceof GpuSpriteBatch) {
            return;
        }
        if (home === batch || batchSettingsEqual(home.settings, batch.settings)) {
            system._drawPlace = home._takePlace();
        }
    }

    /**
     * Sets the scene depth that soft particles fade against. Without one, soft particles are not
     * compiled in and draw hard, as Unity does for a camera with no depth texture.
     *
     * Pass the `DepthRenderer` itself to have its encoding read off it, for example
     * `renderer.setDepthTexture(scene.enableDepthRenderer(camera))`. A bare texture is read as
     * Babylon's default `'linear'` metric unless `options.encoding` says otherwise; see
     * {@link SoftDepthEncoding}. The depth should be drawn by the camera that draws the particles.
     * The texture is held, not the renderer: set it again if the `DepthRenderer` is disposed or
     * replaced.
     *
     * @param depth - A depth texture, a Babylon `DepthRenderer`, or null to turn soft particles off.
     * @param options - What the texture stores, when it cannot be read off a `DepthRenderer`.
     */
    setDepthTexture(depth: BaseTexture | DepthRenderer | null, options: DepthTextureOptions = {}) {
        this.depth = depth ? depthBinding(depth, options) : null;
        for (const batch of this.batchList) {
            batch.applyDepthTexture(this.depth);
        }
    }

    /** The depth texture soft particles fade against, see {@link setDepthTexture}. */
    get depthTexture(): BaseTexture | null {
        return this.depth?.texture ?? null;
    }

    set depthTexture(texture: BaseTexture | null) {
        this.setDepthTexture(texture);
    }

    /** What the depth texture stores, see {@link setDepthTexture}. */
    get depthEncoding(): SoftDepthEncoding | null {
        return this.depth?.encoding ?? null;
    }

    /**
     * Sets the light mesh particles with `lighting: 'fixed'` (the default) are
     * lit by, for every mesh batch of this renderer, including ones created
     * later. Fields left out keep their current value. Also the fallback for
     * `'scene'` lighting when the scene has no directional or hemispheric light.
     *
     * @example
     * ```ts
     * renderer.setMeshLighting({direction: new Vector3(-0.3, -1, 0.2), color: new Color3(1, 0.9, 0.75)});
     * ```
     */
    setMeshLighting(lighting: Partial<MeshLightingSettings>): void {
        const current = this.meshLighting;
        if (lighting.direction) {
            current.direction = lighting.direction.clone();
        }
        if (lighting.color) {
            current.color = lighting.color.clone();
        }
        if (lighting.ambient) {
            current.ambient = lighting.ambient.clone();
        }
        for (const batch of this.batchList) {
            batch.applyMeshLighting(current);
        }
    }

    /** A copy of the light set with {@link setMeshLighting}. */
    getMeshLighting(): MeshLightingSettings {
        const current = this.meshLighting;
        return {
            direction: current.direction.clone(),
            color: current.color.clone(),
            ambient: current.ambient.clone(),
        };
    }

    /**
     * Turns on adaptive performance: the renderer measures its own update and thins every system's
     * emission while it runs over budget, see {@link AdaptivePerformanceOptions}. Options left out
     * keep their current values.
     */
    configureAdaptivePerformance(options: Partial<AdaptivePerformanceOptions> = {}): void {
        const state = this.adaptivePerformanceState;
        const minQuality = BatchedRenderer.clamp(options.minQuality ?? state.minQuality, 0.1, 1);
        const maxQuality = BatchedRenderer.clamp(options.maxQuality ?? state.maxQuality, minQuality, 1);
        state.targetFrameMs = Math.max(options.targetFrameMs ?? state.targetFrameMs, 0.1);
        state.minQuality = minQuality;
        state.maxQuality = maxQuality;
        state.decreaseStep = Math.max(options.decreaseStep ?? state.decreaseStep, 0.001);
        state.increaseStep = Math.max(options.increaseStep ?? state.increaseStep, 0.001);
        state.currentQuality = BatchedRenderer.clamp(state.currentQuality, state.minQuality, state.maxQuality);
        state.enabled = true;
        this.lastAppliedQuality = Number.NaN;
    }

    /** Turns adaptive performance off, and by default puts every system back at `maxQuality`. */
    disableAdaptivePerformance(resetQuality = true): void {
        this.adaptivePerformanceState.enabled = false;
        if (resetQuality) {
            this.adaptivePerformanceState.currentQuality = this.adaptivePerformanceState.maxQuality;
            this.applyAdaptiveQuality();
        }
    }

    /** A copy of the adaptive performance settings and the current quality. */
    getAdaptivePerformanceState(): AdaptivePerformanceState {
        return {...this.adaptivePerformanceState};
    }

    private applyAdaptiveQuality() {
        const quality = this.adaptivePerformanceState.currentQuality;
        if (quality === this.lastAppliedQuality) {
            return;
        }
        for (const system of this.slotOf.keys()) {
            (system as ParticleSystem).setQualityFactor(quality);
        }
        this.lastAppliedQuality = quality;
    }

    /** @internal */
    _addFramePart(part: FramePart): void {
        this.frameParts.add(part);
    }

    /** @internal */
    _removeFramePart(part: FramePart): void {
        this.frameParts.delete(part);
    }

    /** @internal Called when a system's behaviors change, which can add a sub emitter. */
    _invalidateUpdateOrder(system: IParticleSystem): void {
        const slot = this.slotOf.get(system);
        if (slot) {
            this.updateOrder.relink(slot);
        }
    }

    /**
     * Advances every visible system by `delta` seconds and refills the batches. Call it once per
     * frame. A system whose emitter is disabled is frozen; one no camera sees pauses if its
     * {@link ParticleSystem.cullingMode} says so.
     */
    update(delta: number): void {
        this.elapsed += delta;
        const adaptiveState = this.adaptivePerformanceState;
        const frameStart = adaptiveState.enabled ? performance.now() : 0;
        if (adaptiveState.enabled) {
            this.applyAdaptiveQuality();
        }
        for (const part of this.frameParts) {
            part.beforeSteps();
        }
        this.updateOrder.settle();
        const cameraCount = this.cullingEnabled ? this.collectCameras() : 0;
        const budgetStart =
            this.simulationBudgetMs !== Infinity || this.catchUpBudgetMs !== Infinity ? performance.now() : 0;
        const stepDeadline = this.simulationBudgetMs === Infinity ? Infinity : budgetStart + this.simulationBudgetMs;
        const catchUpDeadline = this.catchUpBudgetMs === Infinity ? Infinity : budgetStart + this.catchUpBudgetMs;
        // A disabled emitter holds its particles frozen instead of simulating
        // them unseen, matching how Unity treats a disabled ParticleSystem.
        // Pooled effects parked with setEnabled(false) then cost nothing.
        for (let slot = this.updateOrder.first(); slot; slot = this.updateOrder.after(slot)) {
            const system = slot.system as ParticleSystem;
            // A system no camera sees pauses, by its own choice. One that
            // only serves as a sub emitter target follows its parent, a shared
            // one its plays; one that draws nothing has nothing to be seen.
            system.culled =
                cameraCount > 0 &&
                system.cullingMode !== 'always' &&
                !system._ownFrames &&
                system.rendererEnabled &&
                !this.isSystemInView(system);
            system.update(delta, stepDeadline, catchUpDeadline, this.longestStep);
        }
        for (const part of this.frameParts) {
            part.afterSteps();
        }
        this.fillBatches();
        if (!adaptiveState.enabled) {
            return;
        }

        adaptiveState.lastFrameCpuMs = performance.now() - frameStart;
        if (adaptiveState.lastFrameCpuMs > adaptiveState.targetFrameMs) {
            adaptiveState.currentQuality = BatchedRenderer.clamp(
                adaptiveState.currentQuality - adaptiveState.decreaseStep,
                adaptiveState.minQuality,
                adaptiveState.maxQuality
            );
        } else {
            adaptiveState.currentQuality = BatchedRenderer.clamp(
                adaptiveState.currentQuality + adaptiveState.increaseStep,
                adaptiveState.minQuality,
                adaptiveState.maxQuality
            );
        }
    }

    private readonly drawOrder = new DrawOrder();

    /**
     * Fills the batches again from the particles as they are, without advancing the simulation: for a
     * paused scene whose camera moves, which sorting and {@link ParticleSystem.cameraOffset} go by, or
     * whose systems had render settings changed.
     */
    refreshBatches(): void {
        for (const part of this.frameParts) {
            part.beforeRefresh();
        }
        this.fillBatches();
    }

    /**
     * Has the systems about to be drawn take up render settings that no update of theirs has: a
     * paused one runs none, and a listener may change one that has had its own. New particles are made
     * for the settings of now, which another batch may have to draw.
     */
    private applyRenderSettings(): void {
        // Before any of them moves, which changes the lists walked here.
        let edited: ParticleSystem[] | undefined;
        for (const batch of this.runningBatches.items) {
            const systems = batch.enabledSystems() as readonly ParticleSystem[];
            for (let i = 0; i < systems.length; i++) {
                if (systems[i].neededToUpdateRender && !systems[i].culled) {
                    (edited ??= []).push(systems[i]);
                }
            }
        }
        // As their updates would have it: of systems at one distance, the last to move is drawn last.
        edited?.sort((a, b) => compareSteps(this.slotOf.get(a)!, this.slotOf.get(b)!));
        edited?.forEach((system) => system._applyRenderSettings());
    }

    private fillBatches(): void {
        // Before any batch is filled, as a system may go to one that comes earlier.
        this.applyRenderSettings();
        const running = this.runningBatches;
        // Unity's order of transparent systems, from the camera the scene draws first; see DrawOrder.
        const camera = firstCamera(this.getScene());
        if (camera) {
            const sceneMeshes = sceneMeshesOf(this.getScene());
            if (sceneMeshes) {
                // Their distance is measured as they are drawn, from where the camera is moved to by now.
                camera.getViewMatrix();
            }
            this.drawOrder.order(running.items, camera.globalPosition, sceneMeshes);
        }
        // By `after`, as a fill may call out to the application, which may add and remove systems.
        for (let batch: VFXBatch | undefined = running.items[0]; batch; batch = running.after(batch)) {
            batch.time = this.elapsed;
            if (batch.systems.size > 0) {
                batch._emptyFrames = 0;
                batch.settleLoads();
                if (batch.enabledSystems().length > 0 || !batch.isSettled()) {
                    batch.update();
                } else {
                    batch.rest();
                    running.set(batch, false);
                }
                continue;
            }
            const framesEmpty = ++batch._emptyFrames;
            if (framesEmpty === 1) {
                // One last update hides all of its meshes and lets go of the systems.
                batch.update();
                batch.hide();
            } else if (framesEmpty > BatchedRenderer.EMPTY_BATCH_GRACE_FRAMES && !batch.isWarmingUp()) {
                // Nothing has used these settings for a while: give the mesh,
                // material and GPU buffers back.
                this.removeBatch(batch);
            }
        }
    }

    /** Disposes `batch` and repairs the system→batch mapping. */
    private removeBatch(batch: VFXBatch): void {
        const index = this.batchList.indexOf(batch);
        batch.dispose();
        this.batchList.splice(index, 1);
        this.runningBatches.set(batch, false);
        const key = batchLookupKey(batch.settings);
        const alike = this.batchesByKey.get(key)!;
        if (alike.length === 1) {
            this.batchesByKey.delete(key);
        } else {
            alike.splice(alike.indexOf(batch), 1);
        }
        for (const [system, batchIndex] of this.batchIndexOf) {
            if (batchIndex > index) {
                this.batchIndexOf.set(system, batchIndex - 1);
            }
        }
    }

    /**
     * The live particles of every system the renderer holds, paused or hidden ones included: what
     * a game reads before it starts another effect, to keep the scene under a particle budget of
     * its own. A trail counts as one particle however many points its ribbon has. Counted when
     * read, so read it once a frame at most.
     */
    get liveParticleCount(): number {
        let count = 0;
        for (const system of this.slotOf.keys()) {
            count += system.particleNum + (system as ParticleSystem)._heldNum;
        }
        return count;
    }

    /** Per-batch particle vs GPU instance counts — for diagnosing stale render state. */
    getBatchRenderStats(): Array<{
        /** Index into {@link batches}. */
        batchIndex: number;
        /** The batch's render mode. */
        renderMode: RenderMode;
        /** Instances the batch mesh draws. */
        instanceCount: number;
        /** Live particles of the batch's systems. */
        particleCount: number;
        /** The emitter names of the batch's systems. */
        systemNames: string[];
    }> {
        return this.batchList.map((batch, batchIndex) => {
            let particleCount = 0;
            const systemNames: string[] = [];
            for (const system of batch.systems) {
                const ps = system as ParticleSystem;
                particleCount += ps.particleNum;
                systemNames.push(ps.emitter.name);
            }
            return {
                batchIndex,
                renderMode: batch.settings.renderMode,
                instanceCount: batch.drawnInstances(),
                particleCount,
                systemNames,
            };
        });
    }

    /**
     * Disposes the batches and their meshes and materials, and lets the systems go: they keep
     * their particles and can be added to another renderer. The renderer cannot be used again.
     */
    dispose(): void {
        for (const batch of this.batchList) {
            batch.dispose();
        }
        this.batchList.length = 0;
        this.runningBatches.items.length = 0;
        this.batchesByKey.clear();
        for (const [system, slot] of this.slotOf) {
            if ((system as ParticleSystem)._renderer === this) {
                (system as ParticleSystem)._renderer = undefined;
            }
            const ribbons = (system as ParticleSystem)._ribbons;
            if (ribbons !== undefined) {
                ribbons.batch = undefined;
            }
            slot.unwatch();
        }
        this.slotOf.clear();
        this.updateOrder.clear();
        this.batchIndexOf.clear();
        this.contextRestored.remove();
        this.sortWithSceneMeshes = false;
        this.programs.dispose();
        super.dispose();
    }
}

/** The ribbons as the batches take them, which read no more of a system than those have. */
function standIn(ribbons: ParticleRibbons): IParticleSystem {
    return ribbons as unknown as IParticleSystem;
}

const WARM_UP_POLL_MS = 16;

function checkWarmUp(signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
        throw signal.reason ?? new Error('BatchedRenderer.warmUp: the warm-up was aborted');
    }
}

/** Ends early when `signal` aborts. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve) => {
        const done = (): void => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        signal?.addEventListener('abort', done, {once: true});
    });
}

/** True when every program has compiled or failed to: a failed one never becomes ready. */
function allCompiled(effects: Set<Effect>): boolean {
    for (const effect of effects) {
        if (!effect.isReady() && effect.getCompilationError() === '' && !effect.isDisposed) {
            return false;
        }
    }
    return true;
}
