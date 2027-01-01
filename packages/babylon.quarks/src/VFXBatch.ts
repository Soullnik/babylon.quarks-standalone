import {BoundingInfo} from '@babylonjs/core/Culling/boundingInfo';
import {BaseTexture} from '@babylonjs/core/Materials/Textures/baseTexture';
import type {Effect} from '@babylonjs/core/Materials/effect';
import type {ImageProcessingConfiguration} from '@babylonjs/core/Materials/imageProcessingConfiguration';
import {ShaderMaterial} from '@babylonjs/core/Materials/shaderMaterial';
import {Vector2 as BVector2, Vector3 as BVector3, Vector4 as BVector4, Matrix} from '@babylonjs/core/Maths/math.vector';
import type {AbstractMesh} from '@babylonjs/core/Meshes/abstractMesh';
import {Mesh} from '@babylonjs/core/Meshes/mesh';
import {SubMesh} from '@babylonjs/core/Meshes/subMesh';
import type {Observable, Observer} from '@babylonjs/core/Misc/observable';
import type {Node} from '@babylonjs/core/node';
import {Scene} from '@babylonjs/core/scene';
import {IParticleSystem, Vector3} from 'quarks.core';
import {VFXBatchSettings} from './BatchedRenderer';
import type {ParticleSystem} from './ParticleSystem';
import {storedBatchSettings} from './batchKey';
import {MeshLightingSettings, readsUV1, StoredBatchSettings} from './batchSettings';
import {disposeDrawMesh, neverFreeze} from './frozenScene';
import {distance} from './lineOfSight';
import {OrderedSubset} from './orderedSubset';
import type {ProgramCache, ProgramRequest, WarmUpReport} from './programCache';
import {imageProcessingParts, ShaderImageProcessing} from './shaderProgram';
import {DepthBinding, softDepthParams} from './softDepth';
import {bindSurfaceTextures, surfaceBindWriter, surfaceColorTextures, writeSurfaceUniforms} from './surface/shader';
import {linearTexture} from './surface/textureUV';
import {clearDrawOrder, installTransparentSort, setDrawOrder, setSortingFudge} from './transparentSort';

export * from './batchSettings';

/**
 * One draw call of a {@link BatchedRenderer}: the systems that share a material, texture and
 * geometry, drawn together from one instanced mesh. The renderer makes and frees batches as
 * systems are added and their settings change; read them through `renderer.batches` to inspect
 * what is drawn, not to change it.
 */
export abstract class VFXBatch {
    /**
     * The Babylon mesh the batch draws with. Its world matrix is frozen at identity: the instance
     * data is already in world space, so no parent's transform moves the particles again.
     */
    mesh!: Mesh;
    /** The node the batch mesh lives under, kept across the meshes the batch rebuilds. */
    private parentNode: Node | null = null;
    /** The systems drawn by this batch. */
    systems: Set<IParticleSystem>;
    /** Those of {@link systems} whose emitters are enabled, in the same order; see {@link enabledSystems}. */
    private readonly enabled = new OrderedSubset<IParticleSystem>(
        (a, b) => this.placeOf.get(a)! - this.placeOf.get(b)!
    );
    /** Each system's place in the order of {@link systems}. */
    private readonly placeOf = new Map<IParticleSystem, number>();
    private nextPlace = 0;
    /** Its number in the order the renderer made its batches in. @internal */
    _made = 0;
    /** Consecutive frames it has held no system. @internal */
    _emptyFrames = 0;
    /** The settings every system in the batch shares, with what the render mode ignores at its default. */
    settings: StoredBatchSettings;
    /** @internal */
    protected maxParticles: number;
    /** @internal */
    protected scene: Scene;
    /** @internal */
    protected readonly visibleSystems: IParticleSystem[] = [];
    /**
     * Frames in a row with nothing to draw past which the mesh is taken out of the frame. A gap
     * between the particles of a playing effect is shorter, so it never toggles; a pooled
     * effect's batch, kept for its next play, stops costing a draw call a frame.
     * @internal
     */
    static readonly IDLE_FRAMES_BEFORE_HIDING = 30;
    private idleFrames = 0;
    /**
     * The depth texture soft particles read, from {@link BatchedRenderer.setDepthTexture}.
     * @internal
     */
    protected depth: DepthBinding | null;

    /**
     * Each frame, whether the batch has anything to draw. `isVisible`, not `setEnabled`: a mesh
     * enabled again is drawn a frame late, while a visible one is drawn the frame it is set.
     * @internal
     */
    protected drawsWhile(filled: boolean): void {
        if (filled) {
            this.idleFrames = 0;
            this.mesh.isVisible = true;
        } else if (++this.idleFrames > VFXBatch.IDLE_FRAMES_BEFORE_HIDING) {
            this.mesh.isVisible = false;
        }
    }

    /** Takes the mesh out of the frame now: the batch has no system left to fill it. @internal */
    hide(): void {
        this.mesh.isVisible = false;
    }

    /** @internal */
    protected constructor(settings: VFXBatchSettings, scene: Scene, depth: DepthBinding | null = null) {
        this.scene = scene;
        this.depth = depth;
        this.maxParticles = 0;
        this.systems = new Set<IParticleSystem>();
        this.settings = storedBatchSettings(settings);
        // The subclass builds the mesh, in setupBuffers.
    }

    /**
     * Puts the batch mesh under `node` (the renderer), for the scene graph and the node's enabled
     * state; the node's transform does not reach the particles.
     * @internal
     */
    attachTo(node: Node | null): void {
        this.parentNode = node;
        this.mesh.parent = node;
    }

    /**
     * Applies the batch-level scene settings to {@link mesh}. Called on every
     * mesh the batch creates, since the buffers rebuild it.
     *
     * `alphaIndex` from the system's render order puts the batch where the
     * author said among the renderer's other batches, and among the scene's
     * transparent meshes that were given an alpha index: Babylon's default is
     * `Number.MAX_VALUE`, which draws after every batch.
     */
    protected configureMesh(): void {
        this.configureDrawMesh(this.mesh);
        this.applySortingFudge();
    }

    /**
     * Sets up `mesh`, the batch mesh or a mesh drawing a later run of the batch's systems (see
     * {@link runCount}), as a draw of world-space instance data.
     * @internal
     */
    protected configureDrawMesh(mesh: Mesh): void {
        // Until the first fill measures the particles, the batch has no bounds
        // to cull by and is drawn regardless. The instance data is already in
        // world space, so the bounds never need the mesh's own matrix.
        mesh.alwaysSelectAsActiveMesh = true;
        mesh.doNotSyncBoundingInfo = true;
        mesh.parent = this.parentNode;
        // World-space instance data: the parent's transform must not apply, nor the bounds move
        // with it. Frozen at identity, and kept there: a parent's markAsDirty would otherwise make
        // the frozen mesh recompute from its parents once.
        mesh.freezeWorldMatrix(Matrix.Identity());
        const world = mesh.getWorldMatrix();
        mesh.computeWorldMatrix = () => world;
        neverFreeze(mesh);
        mesh.setBoundingInfo(new BoundingInfo(BVector3.Zero(), BVector3.Zero()));
        mesh.layerMask = this.settings.layerMask;
        mesh.renderingGroupId = this.settings.renderingGroupId;
        mesh.alphaIndex = this.settings.renderOrder;
        // The shaders fog themselves; Babylon's own fog pass does not apply to a ShaderMaterial.
        mesh.applyFog = false;
        // Its geometry is one quad or mesh at the origin, not the particles, so a pick or a
        // collision against it would hit nothing that is drawn. The renderer rebuilds batches
        // from its systems, so a scene serializer has nothing to write either.
        mesh.isPickable = false;
        mesh.checkCollisions = false;
        mesh.doNotSerialize = true;
    }

    /**
     * Gives `mesh`, a mesh drawing a later run of the batch's systems, the batch mesh's place in
     * the scene and its material, which the batch mesh may have changed since. Called each frame
     * the run is drawn.
     * @internal
     */
    protected syncDrawMesh(mesh: Mesh): void {
        const batchMesh = this.mesh;
        if (mesh.parent !== batchMesh.parent) {
            mesh.parent = batchMesh.parent;
        }
        mesh.layerMask = batchMesh.layerMask;
        mesh.renderingGroupId = batchMesh.renderingGroupId;
        mesh.alphaIndex = batchMesh.alphaIndex;
        if (mesh.material !== batchMesh.material) {
            mesh.material = batchMesh.material;
        }
    }

    /**
     * Sorts the batch mesh with its systems' sorting fudge (see `ParticleSystem.sortingFudge`)
     * until the renderer orders it, and sets the renderer's transparent compare on the rendering
     * group of a transparent batch, which is drawn in the order of its systems.
     */
    private applySortingFudge(): void {
        setSortingFudge(this.mesh, this.settings.sortingFudge);
        if (this.settings.materialTransparent) {
            installTransparentSort(this.mesh.getScene(), this.settings.renderingGroupId);
        }
    }

    /** Scratch bounds, and what {@link measureSystems} measured. @internal */
    protected readonly boundsMin_ = new Vector3();
    /** See {@link boundsMin_}. @internal */
    protected readonly boundsMax_ = new Vector3();

    /**
     * Sets `mesh`'s bounds to the union of the world bounds of the systems from `from` to `to` among
     * those the batch draws this frame, so Babylon skips the draw when none of them is in view: the
     * batch mesh over the systems it draws, a run's mesh over its own. Called after each fill. A
     * draw whose systems have no measured bounds stays always drawn.
     */
    protected refreshBoundingInfo(
        mesh: AbstractMesh = this.mesh,
        from = 0,
        to: number = this.visibleSystems.length
    ): void {
        const measured = this.measureSystems(from, to);
        if (measured === 'unmeasured') {
            // Drawn but not measured: the mesh cannot be culled this frame.
            mesh.alwaysSelectAsActiveMesh = true;
            return;
        }
        if (measured === 'empty') {
            return;
        }
        this.writeBounds(mesh.getBoundingInfo());
        mesh.alwaysSelectAsActiveMesh = false;
    }

    /**
     * Measures the union of the world bounds of the drawing systems from `from` to `to` in
     * {@link visibleSystems} into {@link boundsMin_} and {@link boundsMax_}: `'empty'` when none
     * draws, `'unmeasured'` when one has no bounds yet.
     * @internal
     */
    protected measureSystems(from: number, to: number): 'measured' | 'empty' | 'unmeasured' {
        const min = this.boundsMin_;
        const max = this.boundsMax_;
        let minX = Infinity;
        let minY = Infinity;
        let minZ = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        let maxZ = -Infinity;
        let any = false;
        const systems = this.visibleSystems;
        for (let i = from; i < to; i++) {
            const system = systems[i] as ParticleSystem;
            if (system.particleNum === 0 || typeof system.getWorldBounds !== 'function') {
                continue;
            }
            if (!system.getWorldBounds(min, max)) {
                return 'unmeasured';
            }
            any = true;
            if (min.x < minX) minX = min.x;
            if (min.y < minY) minY = min.y;
            if (min.z < minZ) minZ = min.z;
            if (max.x > maxX) maxX = max.x;
            if (max.y > maxY) maxY = max.y;
            if (max.z > maxZ) maxZ = max.z;
        }
        if (!any) {
            return 'empty';
        }
        min.set(minX, minY, minZ);
        max.set(maxX, maxY, maxZ);
        return 'measured';
    }

    /** Writes the bounds {@link measureSystems} measured into `info`, when they changed. @internal */
    protected writeBounds(info: BoundingInfo): void {
        const min = this.boundsMin_;
        const max = this.boundsMax_;
        const bmin = info.minimum;
        const bmax = info.maximum;
        if (
            bmin.x !== min.x ||
            bmin.y !== min.y ||
            bmin.z !== min.z ||
            bmax.x !== max.x ||
            bmax.y !== max.y ||
            bmax.z !== max.z
        ) {
            bmin.set(min.x, min.y, min.z);
            bmax.set(max.x, max.y, max.z);
            info.reConstruct(bmin, bmax);
        }
    }

    /**
     * Writes a uniform that changes per bind, such as one read off the active camera, to the
     * material for the next bind and to its bound effect for this one: ShaderMaterial uploads its
     * stored values before the bind observers run, so a value written only to the material would
     * reach the GPU one draw late, and with two cameras it would always be the other camera's.
     */
    protected static writeBound(material: ShaderMaterial, write: (target: ShaderMaterial | Effect) => void): void {
        write(material);
        // An effect still compiling has no pipeline context to write to; it gets the stored value
        // when it is first bound. A sub mesh's effect override is not reached here.
        const effect = material.getEffect();
        if (effect?.isReady()) {
            write(effect);
        }
    }

    /**
     * The per-bind upload of the scene's current fog. Mode 0 (none) when the scene has fog
     * disabled, so toggling fog at runtime needs no recompile.
     * @internal
     */
    protected bindFog(material: ShaderMaterial): void {
        if (!this.settings.applyFog) {
            return;
        }
        const scene = this.scene;
        material.onBindObservable.add(() => {
            const effect = material.getEffect();
            if (!effect) {
                return;
            }
            const mode = scene.fogEnabled ? scene.fogMode : Scene.FOGMODE_NONE;
            effect.setFloat4('vFogInfos', mode, scene.fogStart, scene.fogEnd, scene.fogDensity);
            effect.setColor3('vFogColor', scene.fogColor);
        });
    }

    /** The observer of the scene's image processing that rebuilds the material when its defines change. */
    private imageProcessingObserver: Observer<ImageProcessingConfiguration> | null = null;

    /**
     * The scene's image processing as the material compiles it, see {@link ShaderContext.imageProcessing}:
     * null when the batch does not apply it.
     * @internal
     */
    protected imageProcessing(): ShaderImageProcessing | null {
        if (this.settings.applyImageProcessing === false) {
            return null;
        }
        const defines: ShaderImageProcessing = {
            IMAGEPROCESSING: false,
            WHITEBALANCE: false,
            VIGNETTE: false,
            VIGNETTEBLENDMODEMULTIPLY: false,
            VIGNETTEBLENDMODEOPAQUE: false,
            TONEMAPPING: 0,
            CONTRAST: false,
            EXPOSURE: false,
            COLORCURVES: false,
            COLORGRADING: false,
            COLORGRADING3D: false,
            SAMPLER3DGREENDEPTH: false,
            SAMPLER3DBGRMAP: false,
            DITHER: false,
            IMAGEPROCESSINGPOSTPROCESS: false,
            SKIPFINALCOLORCLAMP: false,
        };
        this.scene.imageProcessingConfiguration.prepareDefines(defines);
        return defines;
    }

    /**
     * Binds the scene's image processing to a material compiled with `compiled`: its values on every
     * bind, unless a post process applies them, and the material's defines, uniforms and samplers
     * swapped in place whenever the configuration changes what it has to compile (tone mapping
     * switched on, a vignette, a colour grading texture, a post process taking over). The material
     * stays the same one: a configuration that flips back and forth within a frame, as a reflection
     * probe rendering in linear space does, only switches between the effects the engine has
     * cached for each set of defines. A colour grading texture is set on the material too, so
     * that the batch, like Babylon's own materials, is not drawn before it has loaded.
     * @internal
     */
    protected bindImageProcessing(material: ShaderMaterial, compiled: ShaderImageProcessing | null): void {
        this.releaseImageProcessing();
        if (this.settings.applyImageProcessing === false) {
            return;
        }
        const config = this.scene.imageProcessingConfiguration;
        let current = compiled;
        let parts = imageProcessingParts(this.settings, current);
        let key = parts.defines.join('\n');
        const grading = () => {
            if (parts.samplers.includes('txColorTransform') && config.colorGradingTexture) {
                material.setTexture('txColorTransform', config.colorGradingTexture);
            } else {
                material.removeTexture('txColorTransform');
            }
        };
        grading();
        this.imageProcessingObserver = config.onUpdateParameters.add(() => {
            const next = this.imageProcessing();
            const nextParts = imageProcessingParts(this.settings, next);
            const nextKey = nextParts.defines.join('\n');
            if (nextKey !== key) {
                const options = material.options;
                swapEntries(options.defines as string[], parts.defines, nextParts.defines);
                swapEntries(options.uniforms, parts.uniforms, nextParts.uniforms);
                swapEntries(options.samplers, parts.samplers, nextParts.samplers);
                current = next;
                parts = nextParts;
                key = nextKey;
            }
            grading();
        });
        material.onBindObservable.add(() => {
            if (!current?.IMAGEPROCESSING || current.IMAGEPROCESSINGPOSTPROCESS || parts.defines.length === 0) {
                return;
            }
            const effect = material.getEffect();
            if (effect) {
                config.bind(effect);
            }
        });
    }

    /** Stops following the scene's image processing. @internal */
    protected releaseImageProcessing(): void {
        this.imageProcessingObserver?.remove();
        this.imageProcessingObserver = null;
    }

    /**
     * Seconds of renderer time, set by the renderer before each fill; what UV
     * and erosion mask scrolling advance by.
     */
    time = 0;

    /** True when a texture effect of this batch samples UV channel 1, see {@link UVChannel}. */
    protected usesUV1(): boolean {
        return readsUV1(this.settings);
    }

    /**
     * Sets the material colour, the surface layers' textures and constants, and advances their
     * scrolling on every bind.
     */
    protected bindSurface(material: ShaderMaterial): void {
        this.writeMaterialColor(material);
        bindSurfaceTextures(this.settings, material);
        this.writeSurfaceParams(material);
        // Written to the material for the next bind and to the bound effect for this one:
        // ShaderMaterial uploads its values before the bind observers run. The layers are read off
        // the settings on every bind, so a live change to a tiling or scroll reaches the next draw.
        const write = surfaceBindWriter(() => this.settings);
        if (!write) {
            return;
        }
        // One array for every bind: the observer runs each draw.
        const targets: [ShaderMaterial, Effect | null] = [material, null];
        const bind = () => {
            targets[1] = material.getEffect();
            write(this.time, targets);
        };
        bind();
        material.onBindObservable.add(bind);
    }

    /** Writes the material colour and its scale, see {@link VFXBatchSettings.materialColor}. */
    private writeMaterialColor(material: ShaderMaterial): void {
        const [r, g, b, a] = this.settings.materialColor;
        material.setVector4('materialColor', new BVector4(r, g, b, a));
        material.setFloat('materialColorScale', this.settings.materialColorScale);
    }

    /** Writes the surface layers' constants (the uniforms their live parameters set). */
    private writeSurfaceParams(material: ShaderMaterial): void {
        writeSurfaceUniforms(this.settings, material);
    }

    /**
     * Takes new live parameters (see {@link BatchedRenderer.updateSystem}): settings with the same
     * shader key as the batch's, whose uniform values differ. They are copied into the batch's
     * settings and written to its material, which is kept.
     * @internal
     */
    applyLiveSettings(settings: StoredBatchSettings): void {
        Object.assign(this.settings, settings);
        this.applySortingFudge();
        const material = this.mesh.material;
        if (material instanceof ShaderMaterial) {
            this.writeLiveUniforms(material);
        }
    }

    /**
     * Writes every uniform a live parameter sets, from the batch's settings. The base writes the
     * ones every render mode has; a mode adds its own.
     * @internal
     */
    protected writeLiveUniforms(material: ShaderMaterial): void {
        this.writeMaterialColor(material);
        this.writeSoftParams(material);
        this.writeSurfaceParams(material);
    }

    /** @internal */
    addSystem(system: IParticleSystem): void {
        if (!this.systems.has(system)) {
            const place = this._takePlace();
            this.systems.add(system);
            this.placeOf.set(system, place);
            (system as ParticleSystem)._drawRank = this._made;
            (system as ParticleSystem)._drawPlace = place;
        }
        this.setSystemEnabled(system, system.emitter.visible);
    }

    /** The place in the order of {@link systems} after all others. @internal */
    _takePlace(): number {
        return this.nextPlace++;
    }

    /** @internal */
    removeSystem(system: IParticleSystem): void {
        if (!this.systems.has(system)) {
            return;
        }
        this.setSystemEnabled(system, false);
        this.systems.delete(system);
        this.placeOf.delete(system);
    }

    /** Called when the emitter of one of the batch's systems is enabled or disabled. @internal */
    setSystemEnabled(system: IParticleSystem, enabled: boolean): void {
        this.enabled.set(system, enabled);
    }

    /**
     * The systems whose emitters are enabled: walked each frame in place of all of them, most of
     * which are parked when effects are pooled. @internal
     */
    enabledSystems(): readonly IParticleSystem[] {
        return this.enabled.items;
    }

    /**
     * Visible systems of this batch, written into a buffer owned by the batch.
     * Called once per frame per batch, so the result is reused rather than
     * reallocated; treat it as valid only until the next call.
     */
    getVisibleSystems(): IParticleSystem[] {
        const visibleSystems = this.visibleSystems;
        let count = 0;
        for (const system of this.enabledSystems()) {
            // A culled system's particles are off every camera's screen; filling
            // them in would only cost the copy and widen the batch's bounds.
            if ((system as ParticleSystem).culled !== true) {
                visibleSystems[count++] = system;
            }
        }
        visibleSystems.length = count;
        return visibleSystems;
    }

    /**
     * Whether another fill with no emitter enabled would change nothing: fills have taken the mesh
     * out of the frame, and the buffers are back at the size they started with.
     * @internal
     */
    isSettled(): boolean {
        return this.idleFrames > VFXBatch.IDLE_FRAMES_BEFORE_HIDING && this.maxParticles <= this.initialCapacity;
    }

    /** Stands in for the fill of a settled batch: lets go of the systems the last one drew. @internal */
    rest(): void {
        this.visibleSystems.length = 0;
    }

    /**
     * How many draws the coming fill makes: the runs of {@link visibleSystems} that the renderer's
     * back-to-front order of all its transparent systems puts one after another. Unity draws each
     * particle system as a renderer of its own, sorted back to front by the distance from the
     * camera to the centre of its bounds plus its sorting fudge, and draws consecutive renderers
     * of one material together. When a system of another batch comes between two of this batch's,
     * the batch draws twice: once under the other batch's system and once over it. A batch the
     * renderer has not ordered (it is not transparent, or there is no camera) is one run.
     * @internal
     */
    protected runCount = 0;
    /** For each run, the index into {@link visibleSystems} past its last system. @internal */
    protected readonly runEnds: number[] = [];
    /**
     * For each run, the sort key of its first system (see {@link drawKey}); NaN when the renderer
     * did not order the batch. @internal
     */
    private readonly runKeys: number[] = [];
    /** For each run, its place in the renderer's order of draws this frame. @internal */
    private readonly runSequences: number[] = [];
    /** For each run, the point its first system is sorted by. @internal */
    private readonly runCentres: Vector3[] = [];
    /** Whether the renderer has set this frame's order, for the coming fill. */
    private ordered = false;

    /** Starts the renderer's order for the coming fill: no systems, no runs. @internal */
    beginDrawOrder(): void {
        this.visibleSystems.length = 0;
        this.runCount = 0;
        this.ordered = true;
    }

    /** Starts a run that comes `sequence`th in the renderer's order, its first system `first` at `key`. @internal */
    startRun(first: IParticleSystem, key: number, sequence: number): void {
        const run = this.runCount++;
        this.runKeys[run] = key;
        this.runSequences[run] = sequence;
        this.sortCentre(first as ParticleSystem, (this.runCentres[run] ??= new Vector3()));
        this.runEnds[run] = this.visibleSystems.length;
    }

    /** Gives `subMesh`, which draws run `run`, its place in the renderer's order. @internal */
    protected orderDraw(subMesh: SubMesh, run: number): void {
        const key = this.runKeys[run];
        if (Number.isNaN(key)) {
            clearDrawOrder(subMesh);
        } else {
            setDrawOrder(subMesh, key, this.runSequences[run], this.runCentres[run]);
        }
    }

    /** Adds `system` to the run last started. @internal */
    addToRun(system: IParticleSystem): void {
        this.visibleSystems.push(system);
        this.runEnds[this.runCount - 1] = this.visibleSystems.length;
    }

    /** Adds a visible system with no particles, which draws nothing, after the runs. @internal */
    addIdle(system: IParticleSystem): void {
        this.visibleSystems.push(system);
    }

    /**
     * The systems to fill, in {@link visibleSystems}, with the runs they are drawn in: the
     * renderer's order when it set one for this fill, else every visible system as one run.
     * @internal
     */
    protected systemsToFill(): IParticleSystem[] {
        if (!this.ordered) {
            this.getVisibleSystems();
            this.runCount = 0;
        }
        this.ordered = false;
        const systems = this.visibleSystems;
        if (this.runCount === 0) {
            this.runCount = 1;
            this.runKeys[0] = NaN;
            this.runSequences[0] = 0;
        }
        // Systems without particles come after the last run's and draw nothing.
        this.runEnds[this.runCount - 1] = systems.length;
        return systems;
    }

    /**
     * The key `system` is sorted by among the renderer's transparent systems, back to front: the
     * distance from `eye` to the centre of its world bounds, the last measured (where its emitter is
     * until it has any), plus the batch's sorting fudge.
     * @internal
     */
    drawKey(system: IParticleSystem, eye: BVector3): number {
        const centre = this.sortCentre(system as ParticleSystem, this.sortCentre_);
        return distance(centre, eye) + this.settings.sortingFudge;
    }

    private readonly sortCentre_ = new Vector3();

    /** The point `system` is sorted by, into `out`: the centre of its world bounds. @internal */
    protected sortCentre(system: ParticleSystem, out: Vector3): Vector3 {
        const min = this.boundsMin_;
        const max = this.boundsMax_;
        if (typeof system._lastWorldBounds === 'function' && system._lastWorldBounds(min, max)) {
            return out.set((min.x + max.x) / 2, (min.y + max.y) / 2, (min.z + max.z) / 2);
        }
        const e = system.emitter.matrixWorld.elements;
        return out.set(e[12], e[13], e[14]);
    }

    /**
     * Sets the depth texture soft particles read. Soft particles are compiled in only while there
     * is one, as Unity turns them off for a camera without a depth texture, so attaching or
     * removing it, or changing how it is packed, rebuilds a soft batch's material.
     *
     * @param depth - The binding, or a bare texture, read as `'linear'` and unpacked.
     * @internal Use {@link BatchedRenderer.setDepthTexture}.
     */
    applyDepthTexture(depth: DepthBinding | BaseTexture | null): void {
        if (depth instanceof BaseTexture) {
            depth = {texture: depth, encoding: 'linear', packed: false};
        }
        const previous = this.depth;
        this.depth = depth;
        if (!this.settings.softParticles) {
            return;
        }
        if (!previous !== !depth || previous?.packed !== depth?.packed) {
            this.rebuildMaterial();
            return;
        }
        const material = this.mesh.material;
        if (depth && material instanceof ShaderMaterial) {
            material.setTexture('depthTexture', depth.texture);
        }
    }

    /**
     * Sets the soft-particle and alpha-test values on a material, and decodes the depth for the
     * camera of each draw.
     */
    protected bindSoft(material: ShaderMaterial): void {
        this.writeSoftParams(material);
        if (this.drawsSoft()) {
            material.setTexture('depthTexture', this.depth!.texture);
            // Reused across binds: this runs on every draw call.
            const projParams = new BVector4(1, 0, 0, 1);
            material.onBindObservable.add(() => {
                const camera = this.scene.activeCamera;
                if (camera && this.depth) {
                    softDepthParams(camera, this.depth.encoding, projParams);
                    VFXBatch.writeBound(material, (target) => target.setVector4('projParams', projParams));
                }
            });
        }
    }

    /** Writes the soft-particle fade and the alpha cutoff, the live parameters every mode shares. */
    private writeSoftParams(material: ShaderMaterial): void {
        if (this.drawsSoft()) {
            material.setVector2(
                'softParams',
                new BVector2(
                    this.settings.softNearFade,
                    1.0 / Math.max(this.settings.softFarFade - this.settings.softNearFade, 0.0001)
                )
            );
        }
        if (this.settings.materialAlphaTest > 0) {
            material.setFloat('alphaTest', this.settings.materialAlphaTest);
        }
    }

    /** True when this batch draws soft particles: they are on and a depth texture is attached. */
    protected drawsSoft(): boolean {
        return this.settings.softParticles && this.depth !== null;
    }

    /**
     * Sets the light `'fixed'` mesh particles are lit by. Batches that draw no meshes ignore it.
     * @internal Use {@link BatchedRenderer.setMeshLighting}.
     */
    applyMeshLighting(_lighting: MeshLightingSettings): void {}

    /** @internal */
    abstract setupBuffers(): void;
    /** @internal */
    abstract expandBuffers(target: number): void;

    /** Rebuilds the instance buffers at the current {@link maxParticles}, after a shrink. @internal */
    protected abstract resizeBuffers(): void;

    /**
     * Builds the buffers again at their capacity once a lost context is back: Babylon remade each
     * from its last upload, a view of its start too short for a fuller frame. @internal
     */
    restoreBuffers(): void {
        this.resizeBuffers();
    }

    /** The capacity a batch starts with and never shrinks below. @internal */
    protected abstract readonly initialCapacity: number;

    /** Fills in a row that used under a quarter of the buffers. */
    private underusedFills = 0;

    /**
     * How many fills in a row a batch may use under a quarter of its buffers before it halves
     * them: about five seconds at 60 frames per second. A burst that grew the buffers does not
     * hold that memory for the rest of the session, and a batch whose count swings does not
     * reallocate every few frames.
     */
    static readonly SHRINK_AFTER_FILLS = 300;

    /**
     * Grows the buffers to hold `count`, or halves them once the batch has used under a quarter of
     * them for {@link SHRINK_AFTER_FILLS} fills, never below {@link initialCapacity}. Called by each
     * fill with what it is about to write. @internal
     */
    protected fitBuffers(count: number): void {
        if (count > this.maxParticles) {
            this.underusedFills = 0;
            this.expandBuffers(count);
            return;
        }
        if (this.maxParticles > this.initialCapacity && count < this.maxParticles / 4) {
            if (++this.underusedFills >= VFXBatch.SHRINK_AFTER_FILLS) {
                this.underusedFills = 0;
                this.maxParticles = Math.max(this.initialCapacity, this.maxParticles / 2);
                this.resizeBuffers();
            }
            return;
        }
        this.underusedFills = 0;
    }

    /** Instances the last fill drew, over all its draws; 0 for a batch that draws no instances. @internal */
    drawnInstances(): number {
        return this.mesh.forcedInstanceCount ?? 0;
    }

    /** The renderer's programs, which this batch's materials add theirs to. */
    private programs: ProgramCache | null = null;
    private drawRequest: ProgramRequest | null = null;

    /** Adds every program this batch's materials compile to `programs`. @internal */
    attachPrograms(programs: ProgramCache): void {
        this.programs = programs;
        this.drawRequest = {renderMode: this.settings.renderMode, systems: () => this.systemNames(), warmUp: null};
    }

    private systemNames(): string[] {
        const names: string[] = [];
        for (const system of this.systems) {
            names.push((system as ParticleSystem).emitter.name);
        }
        return names;
    }

    /**
     * Hands each program `material` creates or takes from the engine's cache, for a draw or a
     * warm-up, to the renderer's programs, in the same call: a new program's only reference is
     * then still the material's.
     * @internal
     */
    protected watchPrograms(material: ShaderMaterial): void {
        material.onEffectCreatedObservable.add(({effect}) => {
            // A draw while a warm-up waits on this batch compiles what the warm-up asked for.
            const request = this.warmUps[this.warmUps.length - 1] ?? this.drawRequest;
            if (request) {
                this.programs?.hold(effect, request, material.name);
            }
        });
    }

    /** The warm-ups waiting on this batch, latest last. */
    private readonly warmUps: ProgramRequest[] = [];
    private readonly loadWatches = new Map<
        BaseTexture,
        {rebuilds: (() => boolean)[]; loaded: () => void; cancel: () => void}
    >();

    /** From now until {@link endWarmUp}, the batch is kept however long it stays empty. @internal */
    beginWarmUp(report: WarmUpReport, systems: () => readonly string[]): ProgramRequest {
        const request: ProgramRequest = {renderMode: this.settings.renderMode, systems, warmUp: report};
        this.warmUps.push(request);
        return request;
    }

    /** @internal */
    endWarmUp(request: ProgramRequest): void {
        const index = this.warmUps.indexOf(request);
        if (index >= 0) {
            this.warmUps.splice(index, 1);
        }
    }

    /** @internal */
    isWarmingUp(): boolean {
        return this.warmUps.length > 0;
    }

    /**
     * Whether the mesh is drawn instanced while it holds particles and plainly while it holds none.
     * Babylon compiles a material once for each, so both are warmed up. @internal
     */
    protected drawsInstanced(): boolean {
        return false;
    }

    /**
     * Whether the material waits for a texture to load and may be rebuilt then. A texture can be
     * ready without having told its load observers (one shared from the cache), so those settle
     * here, as do those that failed to load.
     * @internal
     */
    protected waitsForLoads(): boolean {
        for (const [texture, watch] of [...this.loadWatches]) {
            if (this.loadWatches.get(texture) !== watch) {
                continue;
            }
            if (texture.isReady()) {
                watch.loaded();
            } else if (neverReady(texture)) {
                this.unwatchLoad(texture);
            }
        }
        return this.loadWatches.size > 0;
    }

    /** Settles the loads {@link waitsForLoads} would, for a batch drawn without a warm-up. @internal */
    settleLoads(): void {
        if (this.loadWatches.size > 0) {
            this.waitsForLoads();
        }
    }

    /**
     * Rebuilds the material when `texture`, not loaded yet, loads and `rebuilds` then says the
     * program has changed. Called while building it; {@link unwatchLoads} first. @internal
     */
    protected rebuildOnLoad(texture: BaseTexture | null | undefined, rebuilds: () => boolean): void {
        if (!texture || texture.isReady() || neverReady(texture)) {
            return;
        }
        const watch = this.loadWatches.get(texture);
        if (watch) {
            watch.rebuilds.push(rebuilds);
            return;
        }
        const onLoad = (texture as {onLoadObservable?: Observable<unknown>}).onLoadObservable;
        if (!onLoad) {
            return;
        }
        const checks = [rebuilds];
        const settle = (): void => {
            this.unwatchLoad(texture);
            if (!this.mesh.isDisposed() && checks.some((check) => check())) {
                this.rebuildMaterial();
            }
        };
        const loaded = onLoad.addOnce(settle);
        // Disposing a texture clears its load observers: nothing would rebuild, and a warm-up
        // waiting for the rebuild (`waitsForLoads`) would wait for ever.
        const disposed = texture.onDisposeObservable.addOnce(() => this.unwatchLoad(texture));
        this.loadWatches.set(texture, {
            rebuilds: checks,
            loaded: settle,
            cancel: () => {
                onLoad.remove(loaded);
                texture.onDisposeObservable.remove(disposed);
            },
        });
    }

    /**
     * Waits for the map and the surface layers' colour textures (the gradient ramp): a KTX2 in an
     * sRGB format turns its `gammaSpace` false only once loaded, and the program reads its texels
     * by it (`MAP_LINEAR`). @internal
     */
    protected rebuildOnColorSpaces(): void {
        for (const texture of [this.settings.texture, ...surfaceColorTextures(this.settings)]) {
            const linear = linearTexture(texture);
            this.rebuildOnLoad(texture, () => linearTexture(texture) !== linear);
        }
    }

    /** @internal */
    protected unwatchLoads(): void {
        for (const watch of this.loadWatches.values()) {
            watch.cancel();
        }
        this.loadWatches.clear();
    }

    private unwatchLoad(texture: BaseTexture): void {
        this.loadWatches.get(texture)?.cancel();
        this.loadWatches.delete(texture);
    }

    /**
     * Compiles every program a draw of this batch can ask for (with particles and without, see
     * {@link drawsInstanced}) and returns them, or null while the material cannot compile yet
     * because a texture it samples has not loaded or it is still to be rebuilt. Draws nothing.
     * @internal
     */
    compilePrograms(request: ProgramRequest): Effect[] | null {
        if (this.mesh.isDisposed()) {
            return [];
        }
        // First: settling a load may rebuild the material.
        if (this.waitsForLoads()) {
            return null;
        }
        const material = this.mesh.material;
        if (!(material instanceof ShaderMaterial)) {
            return [];
        }
        const mesh = this.mesh;
        const instanced = this.drawsInstanced();
        const count = mesh.forcedInstanceCount;
        const effects: Effect[] = [];
        let waiting = false;
        this.warmUps.push(request);
        try {
            for (const withInstances of instanced ? WITH_AND_WITHOUT_INSTANCES : WITHOUT_INSTANCES) {
                if (instanced) {
                    // Babylon reads "has instances" off the count, as a draw does.
                    mesh.forcedInstanceCount = withInstances ? Math.max(1, count) : 0;
                }
                // A sub mesh of its own: the draw's sub mesh remembers the defines it was last
                // drawn with and would skip asking for a program it already has.
                const probe = new SubMesh(
                    0,
                    0,
                    mesh.getTotalVertices(),
                    0,
                    mesh.getTotalIndices(),
                    mesh,
                    undefined,
                    false,
                    false
                );
                material.isReadyForSubMesh(mesh, probe, withInstances);
                const effect = probe.effect;
                if (effect) {
                    this.programs?.hold(effect, request, material.name);
                    effects.push(effect);
                } else if (!material.getActiveTextures().some(neverReady)) {
                    // Nor is such a material ever drawn.
                    waiting = true;
                }
                // Not probe.dispose(): it was never added to the mesh's list, and dispose removes
                // whatever sits at the index it does not find.
                probe.resetDrawCache(undefined, true);
            }
        } finally {
            this.warmUps.splice(this.warmUps.lastIndexOf(request), 1);
            if (instanced) {
                mesh.forcedInstanceCount = count;
            }
        }
        return waiting ? null : effects;
    }

    /** @internal */
    abstract rebuildMaterial(): void;
    /** @internal */
    abstract update(): void;

    /** @internal */
    dispose(): void {
        this.unwatchLoads();
        this.releaseImageProcessing();
        disposeDrawMesh(this.mesh);
    }
}

/**
 * A texture that failed to load, or was disposed: it has lost its scene and its internal texture
 * (one made with an engine has no scene from the start). It never becomes ready.
 */
function neverReady(texture: BaseTexture): boolean {
    return texture.loadingError || (texture.getScene() === null && texture.getInternalTexture() === null);
}

const WITHOUT_INSTANCES: readonly boolean[] = [false];
const WITH_AND_WITHOUT_INSTANCES: readonly boolean[] = [false, true];

/**
 * Replaces, in a material option list, the entries `previous` added with those of `next`: one
 * occurrence each, so an entry the rest of the program also lists is kept.
 */
function swapEntries(list: string[], previous: readonly string[], next: readonly string[]): void {
    for (const entry of previous) {
        const at = list.lastIndexOf(entry);
        if (at !== -1) {
            list.splice(at, 1);
        }
    }
    list.push(...next);
}
