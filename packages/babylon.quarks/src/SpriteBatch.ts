import {Buffer, VertexBuffer} from '@babylonjs/core/Buffers/buffer';
import {Constants} from '@babylonjs/core/Engines/constants';
import type {Effect} from '@babylonjs/core/Materials/effect';
import {ShaderMaterial} from '@babylonjs/core/Materials/shaderMaterial';
import {RawTexture} from '@babylonjs/core/Materials/Textures/rawTexture';
import {Vector2 as BVector2, Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {Mesh} from '@babylonjs/core/Meshes/mesh';
import {Scene} from '@babylonjs/core/scene';
import type {Color4Like, IParticleSystem} from 'quarks.core';
import {
    IParticle,
    Matrix3,
    Matrix4,
    ParticleStore,
    Quaternion,
    SpriteParticle,
    StretchedBillBoardSettings,
    Vector3,
} from 'quarks.core';
import {VFXBatchSettings} from './BatchedRenderer';
import {alignsBillboards, blendsTiles, hasSizeLimits, takesPivotAndSizeLimits, tilesSheet} from './batchKey';
import {STRETCHED_LENGTH_FACTOR} from './batchSettings';
import {disposeDrawMesh, joinFrozenDraws} from './frozenScene';
import {
    CUSTOM_DATA_ATTRIBUTE,
    InstanceAttribute,
    InstancePack,
    sameLayout,
    spread1,
    spread3,
    spread4,
    STRETCH_ATTRIBUTE,
} from './instancePack';
import {gather, sortByKey, SortScratch} from './instanceSort';
import {firstCamera, LineOfSight} from './lineOfSight';
import type {ParticleEmitter} from './ParticleEmitter';
import type {ParticleSystem} from './ParticleSystem';
import {copyRange} from './prefixViews';
import {drawsAlongVelocity, shaderProgram} from './shaderProgram';
import {registerShaders, shaderLanguageFor} from './shaders/shaderLanguageSupport';
import type {DepthBinding} from './softDepth';
import {surfaceReadsCustomData} from './surface/shader';
import {writeTileSteps} from './tileSteps';
import {defaultMeshLighting, MeshLightingSettings, RenderMode, VFXBatch} from './VFXBatch';

/** What decides an instance's layout: a batch's settings, stored or as a system gives them. */
type InstanceSettings = Parameters<typeof alignsBillboards>[0] &
    Parameters<typeof surfaceReadsCustomData>[0] &
    Parameters<typeof blendsTiles>[0];

/** Whether each instance turns by a quaternion rather than an angle; see `SpriteBatch.turnsByQuaternion`. */
function turnsByQuaternion(settings: InstanceSettings): boolean {
    return settings.renderMode === RenderMode.Mesh || alignsBillboards(settings);
}

/** Where in an instance its size, its colour and its frame lie, past its position; see {@link instanceLayoutOf}. */
const SIZE_AT = 3;
const COLOR_AT = 6;
const TILE_AT = 10;

/** What an instance of a batch with `settings` holds, in order: a mesh draws along no velocity. @internal */
export function instanceLayoutOf(settings: InstanceSettings): readonly InstanceAttribute[] {
    const layout: InstanceAttribute[] = [
        ['offset', 3],
        ['size', 3],
        ['color', 4],
        // The frame, and where cells blend the step to the one it fades into, see `writeTiles`.
        ['uvTile', blendsTiles(settings) ? 2 : 1],
        ['rotation', turnsByQuaternion(settings) ? 4 : 1],
    ];
    if (drawsAlongVelocity(settings.renderMode)) {
        layout.push(['velocity', 4]);
    }
    if (settings.renderMode === RenderMode.Mesh) {
        layout.push(STRETCH_ATTRIBUTE);
    }
    if (surfaceReadsCustomData(settings)) {
        layout.push(CUSTOM_DATA_ATTRIBUTE);
    }
    return layout;
}

/** The speed factor a stretched billboard with a speed factor of 0 is drawn with, see `update`. @internal */
export const STRETCH_DIRECTION_ONLY = 1e-4;

/** How far toward its geometry a mesh system's sorting centre moves, see `sortCentre`. */
const SORT_NUDGE = 1e-3;

/** How a mesh lies that nothing has turned. */
const UNTURNED: Readonly<Quaternion> = new Quaternion();

/** The batch of billboard, stretched, mesh and beam particles. @internal */
export class SpriteBatch extends VFXBatch {
    private static whiteTextureByScene = new WeakMap<Scene, RawTexture>();

    /** 1×1 white map so mesh batches always have a sampler2D (iOS WebKit). */
    private static whiteTexture(scene: Scene): RawTexture {
        let texture = SpriteBatch.whiteTextureByScene.get(scene);
        if (!texture) {
            texture = RawTexture.CreateRGBATexture(new Uint8Array([255, 255, 255, 255]), 1, 1, scene);
            texture.name = 'quarksMeshWhite';
            SpriteBatch.whiteTextureByScene.set(scene, texture);
            // Disposed from outside (a scene-wide texture sweep): the next batch makes a new one.
            const made = texture;
            texture.onDisposeObservable.addOnce(() => {
                if (SpriteBatch.whiteTextureByScene.get(scene) === made) {
                    SpriteBatch.whiteTextureByScene.delete(scene);
                }
            });
        }
        return texture;
    }
    /**
     * The batch's instances as the GPU reads them, interleaved by {@link instanceLayout}: each system's
     * particles are written where they are drawn from, {@link stride} floats apart.
     */
    private instances!: Float32Array;
    /** As long as {@link instances}: what the sort gathers into, before the two change places. */
    private sorted?: Float32Array;
    /** Floats from one instance to the next. */
    private stride = 0;
    /** Where in an instance its turn lies, an angle or a quaternion. */
    private turnAt = 0;
    /** Where the velocity it is drawn along lies; -1 in a batch without. */
    private alongAt = -1;
    /**
     * Where a mesh's stretch lies, its three columns one after another (see {@link meshStretch}):
     * what the vertex shader applies after the particle's turn. -1 for other render modes.
     */
    private stretchAt = -1;
    /**
     * Where the custom data lies, its two streams one after the other: -1 unless a surface layer of
     * the batch is bound to it.
     */
    private customDataAt = -1;
    /** The centre of the mesh's bounds in its own space; zero for a mesh centred on its pivot. */
    private readonly meshCenter = new Vector3();

    /** Concretely typed handle on the batch material, for the lighting and live-parameter writes. */
    private shaderMaterial: ShaderMaterial | null = null;
    /** The `'fixed'` mesh light, as shader uniforms; see applyMeshLighting. */
    private readonly fixedLightDirection = new BVector3();
    private readonly fixedLightColor = new BVector3();
    private readonly fixedAmbientColor = new BVector3();

    /** The batch mesh's instances, on the GPU; see {@link InstancePack}. */
    private pack?: InstancePack;
    /** The batch's geometry, interleaved; see {@link setupBuffers}. */
    private geometryBuffer?: Buffer;
    /** The geometry's vertex buffers in {@link geometryBuffer}: kind, offset and size in floats. */
    private readonly geometryLayout: Array<[kind: string, offset: number, size: number]> = [];
    private vertexCount = 0;
    /** The instance attributes, in order. */
    protected instanceLayout: readonly InstanceAttribute[] = [];
    /** The meshes of the runs after the first (see `runCount`), kept while the geometry is. */
    private readonly runs: InstancePack[] = [];
    /** Where each filled system's instances start, and past the last one where they end. */
    private readonly systemStarts: number[] = [];
    /** Instances the last fill wrote, over all runs. */
    private filledInstances = 0;
    /**
     * For a batch of meshes that lie off their pivot, where each system's meshes were drawn on
     * average in the last fill, in the world; see {@link sortCentre}.
     */
    private readonly geometryCentres = new Map<IParticleSystem, Vector3>();

    constructor(settings: VFXBatchSettings, scene: Scene, depth: DepthBinding | null = null) {
        super(settings, scene, depth);
        this.storeFixedLighting(defaultMeshLighting());
        this.maxParticles = this.initialCapacity;
        this.setupBuffers();
        this.rebuildMaterial();
    }

    /**
     * Whether each instance turns by a quaternion rather than an angle: a mesh, or a billboard
     * laid along the world's or the emitter's axes (see `RenderAlignment`).
     */
    private turnsByQuaternion(): boolean {
        return turnsByQuaternion(this.settings);
    }

    /** Sets {@link meshCenter} from the mesh's vertices. */
    private measureMeshCenter(positions: ArrayLike<number>, vertexCount: number): void {
        if (this.settings.renderMode !== RenderMode.Mesh || vertexCount === 0) {
            this.meshCenter.set(0, 0, 0);
            return;
        }
        let minX = Infinity,
            minY = Infinity,
            minZ = Infinity;
        let maxX = -Infinity,
            maxY = -Infinity,
            maxZ = -Infinity;
        for (let v = 0; v < vertexCount; v++) {
            const x = positions[v * 3],
                y = positions[v * 3 + 1],
                z = positions[v * 3 + 2];
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
            if (z < minZ) minZ = z;
            if (z > maxZ) maxZ = z;
        }
        this.meshCenter.set((minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2);
        // A centre within a thousandth of the mesh's size of its pivot counts as on it.
        const extent = Math.max(maxX - minX, maxY - minY, maxZ - minZ);
        if (this.meshCenter.length() <= extent * 1e-3) {
            this.meshCenter.set(0, 0, 0);
        }
    }

    /**
     * The mean of where the instances from `first` to `end` draw their mesh's centre, in the
     * world, into `out`: each one's offset plus its mesh centre scaled by its size, turned by its
     * rotation and stretched by its stretch, as the vertex shader places it.
     */
    private meanGeometryCenter(first: number, end: number, out: Vector3): Vector3 {
        const c = this.meshCenter;
        const {instances: data, stride, turnAt, stretchAt} = this;
        let sx = 0,
            sy = 0,
            sz = 0;
        for (let i = first; i < end; i++) {
            const o = i * stride;
            const q = o + turnAt;
            const m = o + stretchAt;
            const vx = c.x * data[o + SIZE_AT],
                vy = c.y * data[o + SIZE_AT + 1],
                vz = c.z * data[o + SIZE_AT + 2];
            const qx = data[q],
                qy = data[q + 1],
                qz = data[q + 2],
                qw = data[q + 3];
            // v + 2w(u × v) + 2u × (u × v), u the vector part.
            const tx = 2 * (qy * vz - qz * vy),
                ty = 2 * (qz * vx - qx * vz),
                tz = 2 * (qx * vy - qy * vx);
            const rx = vx + qw * tx + (qy * tz - qz * ty);
            const ry = vy + qw * ty + (qz * tx - qx * tz);
            const rz = vz + qw * tz + (qx * ty - qy * tx);
            sx += data[o] + data[m] * rx + data[m + 3] * ry + data[m + 6] * rz;
            sy += data[o + 1] + data[m + 1] * rx + data[m + 4] * ry + data[m + 7] * rz;
            sz += data[o + 2] + data[m + 2] * rx + data[m + 5] * ry + data[m + 8] * rz;
        }
        const count = end - first;
        return out.set(sx / count, sy / count, sz / count);
    }

    /**
     * Records each filled system's {@link geometryCentres} entry, for a batch of meshes that lie
     * off their pivot and are not turned to face the camera.
     */
    private measureGeometryCentres(systems: IParticleSystem[]): void {
        if (this.settings.renderAlignment === 'view' || this.meshCenter.lengthSq() === 0) {
            this.geometryCentres.clear();
            return;
        }
        const starts = this.systemStarts;
        for (let s = 0; s < systems.length; s++) {
            const first = starts[s];
            const end = starts[s + 1];
            if (end === first) {
                continue;
            }
            const system = systems[s];
            let centre = this.geometryCentres.get(system);
            if (centre === undefined) {
                centre = new Vector3();
                this.geometryCentres.set(system, centre);
            }
            this.meanGeometryCenter(first, end, centre);
        }
    }

    /**
     * The centre of `system`'s bounds, moved a thousandth of the way toward where its meshes are
     * drawn when they lie off their pivot. Unity sorts renderers by the centre of their bounds,
     * which for mesh particles is where the particles are. Two systems emitting at one point tie,
     * and Unity breaks the tie by internal ids, so a dark copy laid behind a light one could
     * be drawn over it. Moving the centre
     * toward the geometry breaks the tie by it, the farther drawn first, also as the meshes turn,
     * and changes no order that is not a tie.
     */
    protected override sortCentre(system: ParticleSystem, out: Vector3): Vector3 {
        super.sortCentre(system, out);
        const geometry = this.geometryCentres.get(system);
        if (geometry !== undefined) {
            out.x += (geometry.x - out.x) * SORT_NUDGE;
            out.y += (geometry.y - out.y) * SORT_NUDGE;
            out.z += (geometry.z - out.z) * SORT_NUDGE;
        }
        return out;
    }

    /** @internal */
    override removeSystem(system: IParticleSystem): void {
        super.removeSystem(system);
        this.geometryCentres.delete(system);
    }

    /** @internal */
    setupBuffers(): void {
        this.disposeRuns();
        this.mesh?.dispose();
        this.pack?.dispose();
        this.geometryBuffer?.dispose();
        this.mesh = new Mesh('spriteBatch', this.scene);
        this.pack = new InstancePack(this.mesh);
        this.configureMesh();

        const positions = this.settings.instancingGeometry;
        const vertexCount = positions.length / 3;
        this.measureMeshCenter(positions, vertexCount);
        const uvs = this.settings.instancingUVs;
        const normals = this.settings.instancingNormals;
        const uvs2 = this.meshUV2() ? this.settings.instancingUVs2! : null;
        const colors = this.meshColors() ? this.settings.instancingColors! : null;
        // The geometry goes up as one interleaved buffer, position, uv, then normal, the second
        // UV set and the vertex colours when the batch has them: one vertex buffer binding instead
        // of up to five. WebGPU allows 8 by default, and a batch also binds five per-instance
        // buffers (six drawn along velocity); four geometry buffers took a mesh with a second UV
        // set to 9, and no pipeline could be made for it.
        const parts: Array<[string, ArrayLike<number> | null, number]> = [
            [VertexBuffer.PositionKind, positions, 3],
            // WebGL (especially iOS) raises INVALID_OPERATION if the shader reads
            // `attribute vec2 uv` but the buffer is missing or shorter than vertices.
            [VertexBuffer.UVKind, uvs && uvs.length >= vertexCount * 2 ? uvs : null, 2],
        ];
        if (normals) {
            parts.push([VertexBuffer.NormalKind, normals, 3]);
        }
        if (uvs2) {
            parts.push([VertexBuffer.UV2Kind, uvs2, 2]);
        }
        if (colors) {
            parts.push(['meshColor', colors, 4]);
        }
        const stride = parts.reduce((sum, [, , size]) => sum + size, 0);
        const data = new Float32Array(vertexCount * stride);
        let offset = 0;
        for (const [, values, size] of parts) {
            if (values) {
                for (let v = 0; v < vertexCount; v++) {
                    for (let c = 0; c < size; c++) {
                        data[v * stride + offset + c] = values[v * size + c] ?? 0;
                    }
                }
            }
            offset += size;
        }
        const engine = this.scene.getEngine();
        this.geometryBuffer = new Buffer(engine, data, false, stride);
        this.geometryLayout.length = 0;
        this.vertexCount = vertexCount;
        offset = 0;
        for (const [kind, , size] of parts) {
            this.geometryLayout.push([kind, offset, size]);
            offset += size;
        }
        this.bindGeometry(this.mesh);

        this.buildExpandableBuffers();
    }

    /** Binds the batch's geometry, its shared vertex buffer and its indices, to `mesh`. */
    private bindGeometry(mesh: Mesh): void {
        for (const [kind, offset, size] of this.geometryLayout) {
            mesh.setVerticesBuffer(this.geometryBuffer!.createVertexBuffer(kind, offset, size), true, this.vertexCount);
        }
        mesh.setIndices(this.settings.instancingIndices, this.vertexCount);
    }

    /** The mesh of the `index`th run after the first, made over the batch's geometry the first time. */
    private runAt(index: number): InstancePack {
        let run = this.runs[index];
        if (run === undefined) {
            const mesh = new Mesh('spriteBatchRun', this.scene);
            this.configureDrawMesh(mesh);
            this.bindGeometry(mesh);
            run = new InstancePack(mesh);
            this.runs[index] = run;
        }
        return run;
    }

    /** @internal */
    override restoreBuffers(): void {
        this.pack?.restore();
        for (const run of this.runs) {
            run.restore();
        }
    }

    private disposeRuns(): void {
        for (const run of this.runs) {
            disposeDrawMesh(run.mesh);
            run.dispose();
        }
        this.runs.length = 0;
    }

    /** @internal */
    protected override drawsInstanced(): boolean {
        return true;
    }

    /**
     * True when a mesh batch reads UV channel 1 and has a second UV set to
     * read it from, two values per vertex. A set of any other length is left
     * out with a warning, and channel 1 then reads the first set.
     */
    private warnedUV2 = false;

    private meshUV2(): boolean {
        const uvs2 = this.settings.instancingUVs2;
        if (this.settings.renderMode !== RenderMode.Mesh || !uvs2 || !this.usesUV1()) {
            return false;
        }
        const expected = (this.settings.instancingGeometry.length / 3) * 2;
        if (uvs2.length !== expected) {
            if (this.warnedUV2) {
                return false;
            }
            this.warnedUV2 = true;
            console.warn(
                `[babylon.quarks] instancingUVs2 has ${uvs2.length} values for ${expected / 2} vertices ` +
                    '(two per vertex expected); UV channel 1 reads the first UV set instead.'
            );
            return false;
        }
        return true;
    }

    private warnedColors = false;

    /**
     * True when a mesh batch has vertex colours, four values per vertex. A set of any other length
     * is left out with a warning, and the mesh is drawn without them.
     */
    private meshColors(): boolean {
        const colors = this.settings.instancingColors;
        if (this.settings.renderMode !== RenderMode.Mesh || !colors) {
            return false;
        }
        const expected = (this.settings.instancingGeometry.length / 3) * 4;
        if (colors.length !== expected) {
            if (!this.warnedColors) {
                this.warnedColors = true;
                console.warn(
                    `[babylon.quarks] instancingColors has ${colors.length} values for ${expected / 4} vertices ` +
                        '(four per vertex expected); the mesh is drawn without vertex colours.'
                );
            }
            return false;
        }
        return true;
    }

    /** Makes the array the batch fills, for {@link maxParticles} instances. @internal */
    protected allocateInstances(): void {
        this.instances = new Float32Array(this.maxParticles * this.stride);
    }

    /** Takes `layout` as that of the batch's instances. */
    private layOut(layout: readonly InstanceAttribute[]): void {
        this.instanceLayout = layout;
        this.turnAt = this.alongAt = this.stretchAt = this.customDataAt = -1;
        let at = 0;
        for (const [kind, size] of layout) {
            if (kind === 'rotation') this.turnAt = at;
            else if (kind === 'velocity') this.alongAt = at;
            else if (kind === 'stretch') this.stretchAt = at;
            else if (kind === 'customData') this.customDataAt = at;
            at += size;
        }
        this.stride = at;
    }

    private buildExpandableBuffers(): void {
        const layout = instanceLayoutOf(this.settings);
        // A layout that changed lays the packs out anew; one as before keeps them as they are.
        if (!sameLayout(layout, this.instanceLayout)) {
            this.layOut(layout);
        }
        this.allocateInstances();
        this.pack!.fit(this.maxParticles, this.instanceLayout);

        this.mesh.forcedInstanceCount = 0;
        this.mesh.doNotSyncBoundingInfo = true;
    }

    /** @internal */
    protected readonly initialCapacity = 1000;

    /** @internal */
    expandBuffers(target: number): void {
        while (target >= this.maxParticles) {
            this.maxParticles *= 2;
        }
        this.resizeBuffers();
    }

    /** @internal */
    protected resizeBuffers(): void {
        this.buildExpandableBuffers();
        this.sortScratch = undefined;
        this.sorted = undefined;
    }

    /** The screen-size limits as a uniform value, or null when the batch has none that apply. */
    private sizeLimits(): BVector2 | null {
        const {minParticleSize, maxParticleSize} = this.settings;
        if (!takesPivotAndSizeLimits(this.settings.renderMode) || !hasSizeLimits(this.settings)) {
            return null;
        }
        // The shader clamps; an unlimited maximum is just a very large one.
        return new BVector2(Math.max(0, minParticleSize), Math.min(maxParticleSize, 1e9));
    }

    private sortScratch?: SortScratch;

    /**
     * Reorders each filled system's instances by the batch's sort mode, so that the later
     * (covering) draws are the nearer or the chosen-age particles. Unity sorts the particles of
     * each system among themselves; the systems are drawn in the renderer's order. Each order is
     * computed as a permutation and the instances are gathered through it into a spare array, which
     * then takes their place.
     */
    private sortInstances(systems: IParticleSystem[], count: number): void {
        if (count < 2) {
            return;
        }
        const byDistance = this.settings.sortMode === 'distance';
        const camera = byDistance ? firstCamera(this.scene) : undefined;
        if (byDistance && !camera) {
            return;
        }
        const scratch = (this.sortScratch ??= new SortScratch(this.maxParticles));
        scratch.ensure(count);
        const {instances, stride, systemStarts: starts} = this;
        let target: Float32Array | undefined;
        for (let s = 0; s < systems.length; s++) {
            const first = starts[s];
            const n = starts[s + 1] - first;
            if (n === 0) {
                continue;
            }
            let order: Uint32Array | undefined;
            if (n > 1) {
                if (camera) {
                    this.distanceKeys(camera.globalPosition, first, n, scratch.keys);
                    order = sortByKey(scratch, n);
                } else if (this.ageKeys(systems[s], n, scratch.keys)) {
                    order = sortByKey(scratch, n);
                }
            }
            if (order !== undefined) {
                if (target === undefined) {
                    target = this.sorted ??= new Float32Array(instances.length);
                    copyRange(target, 0, instances, 0, first * stride);
                }
                gather(instances, target, order, n, stride, first);
            } else if (target !== undefined) {
                copyRange(target, first * stride, instances, first * stride, (first + n) * stride);
            }
        }
        // With every system in order already, the instances stay where they are.
        if (target !== undefined) {
            this.instances = target;
            this.sorted = instances;
        }
    }

    /**
     * Writes the sort keys of the `n` instances from `first` on by their distance from `eye`, the
     * farthest first: the nearer particle is drawn last and covers.
     */
    private distanceKeys(eye: BVector3, first: number, n: number, keys: Float32Array): void {
        const {instances, stride} = this;
        const ex = eye.x;
        const ey = eye.y;
        const ez = eye.z;
        for (let i = 0, o = first * stride; i < n; i++, o += stride) {
            const dx = instances[o] - ex;
            const dy = instances[o + 1] - ey;
            const dz = instances[o + 2] - ez;
            keys[i] = -(dx * dx + dy * dy + dz * dz);
        }
    }

    /**
     * Writes the sort keys of `system`'s `n` particles by age, in the order the fill wrote them,
     * which is the store's. False when the fill wrote a different count, which leaves them as is.
     */
    private ageKeys(system: IParticleSystem, n: number, keys: Float32Array): boolean {
        if (system.particleNum !== n) {
            return false;
        }
        // The last drawn is in front.
        const sign = this.settings.sortMode === 'youngestInFront' ? -1 : 1;
        const store = system.store;
        if (store === undefined) {
            const particles = system.particles;
            for (let j = 0; j < n; j++) {
                keys[j] = sign * particles[j].age;
            }
            return true;
        }
        const scalars = store.scalars;
        const stride = ParticleStore.SCALAR_STRIDE;
        for (let j = 0, a = ParticleStore.AGE; j < n; j++, a += stride) {
            keys[j] = sign * scalars[a];
        }
        return true;
    }

    /** @internal */
    rebuildMaterial(): void {
        const isMesh = this.settings.renderMode === RenderMode.Mesh;
        // Mesh batches without a diffuse map still need a sampler2D on iOS WebKit —
        // a zero-sampler particle mesh effect often never becomes drawable there.
        const mapTexture = this.settings.texture ?? (isMesh ? SpriteBatch.whiteTexture(this.scene) : null);
        const atlas = this.settings.reflectionAtlas;
        this.unwatchLoads();
        this.rebuildOnColorSpaces();
        if (isMesh) {
            this.rebuildOnLoad(atlas, () => true);
        }
        const useEnvAtlas = this.usesEnvAtlas();
        const imageProcessing = this.imageProcessing();
        const program = shaderProgram(this.settings, {
            depth: this.depth,
            envAtlasReady: useEnvAtlas,
            meshUV2: this.meshUV2(),
            meshColors: this.meshColors(),
            imageProcessing,
        });
        const {defines, attributes, uniforms, samplers} = program;
        const shaderName = program.name;
        const lighting = this.settings.lighting ?? 'fixed';
        const lit = isMesh && lighting !== 'unlit';
        const rim = isMesh ? this.settings.rim : undefined;
        const needsEyePosition = useEnvAtlas || !!rim;

        const shaderLanguage = shaderLanguageFor(this.scene.getEngine());
        registerShaders(shaderName, program.vertex, program.fragment, shaderLanguage);

        const mat = new ShaderMaterial(
            shaderName,
            this.scene,
            {vertex: shaderName, fragment: shaderName},
            {
                attributes,
                uniforms,
                samplers,
                defines,
                needAlphaBlending: this.settings.materialTransparent,
                shaderLanguage,
            }
        );
        this.watchPrograms(mat);

        if (mapTexture) {
            mat.setTexture('map', mapTexture);
        }
        if (useEnvAtlas && atlas) {
            mat.setTexture('envAtlas', atlas);
        }
        if (needsEyePosition) {
            const eyePosition = new BVector3();
            mat.setVector3('eyePosition', eyePosition);
            mat.onBindObservable.add(() => {
                const camera = this.scene.activeCamera;
                if (!camera) {
                    return;
                }
                eyePosition.copyFrom(camera.globalPosition);
                VFXBatch.writeBound(mat, (target) => target.setVector3('eyePosition', eyePosition));
            });
        }
        if (tilesSheet(this.settings)) {
            mat.setFloat('tileCountX', this.settings.uTileCount);
            mat.setFloat('tileCountY', this.settings.vTileCount);
        }
        this.bindSoft(mat);
        this.writeSpriteParams(mat, useEnvAtlas);
        if (lit) {
            this.writeFixedLighting(mat);
            if (lighting === 'scene') {
                const direction = new BVector3();
                const color = new BVector3();
                const ambient = new BVector3();
                mat.onBindObservable.add(() => {
                    const found = SpriteBatch.readSceneLight(this.scene, direction, color, ambient);
                    VFXBatch.writeBound(mat, (target) =>
                        found
                            ? target
                                  .setVector3('lightDirection', direction)
                                  .setVector3('lightColor', color)
                                  .setVector3('ambientColor', ambient)
                            : this.writeFixedLighting(target)
                    );
                });
            }
        }

        this.bindFog(mat);
        this.bindImageProcessing(mat, imageProcessing);
        this.bindSurface(mat);
        // Billboards, beams and the like are flat sheets: both faces, whatever the setting says.
        mat.backFaceCulling = this.settings.renderFace !== 'both';
        mat.cullBackFaces = this.settings.renderFace !== 'back';

        if (this.settings.materialTransparent) {
            mat.alphaMode = this.settings.materialBlendMode;
        } else {
            mat.alphaMode = Constants.ALPHA_DISABLE;
        }
        // A transparent surface that writes depth is drawn into the depth buffer first, so its own
        // overlapping pieces do not fight; an opaque one writes depth as it draws.
        mat.needDepthPrePass = this.settings.materialDepthWrite && this.settings.materialTransparent;
        mat.forceDepthWrite = this.settings.materialDepthWrite;
        mat.disableDepthWrite = !this.settings.materialDepthWrite;
        // 0 keeps the engine's depth function (LEQUAL); ALWAYS draws over everything, like ZTest Always.
        mat.depthFunction = this.settings.materialDepthTest ? 0 : Constants.ALWAYS;

        // A rebuild (an env atlas that finished loading) replaces the material; the old one and its
        // bind observers go with it. Textures belong to the settings, so they stay.
        this.shaderMaterial?.dispose(false, false);
        this.mesh.material = mat;
        this.shaderMaterial = mat;
    }

    /** Writes the live parameters only sprite and mesh batches have: reflection level, rim, pivot and size limits. */
    private writeSpriteParams(material: ShaderMaterial, envAtlas: boolean): void {
        if (envAtlas) {
            material.setFloat('reflectionLevel', this.settings.reflectionLevel);
        }
        const rim = this.settings.renderMode === RenderMode.Mesh ? this.settings.rim : undefined;
        if (rim) {
            material.setVector3('rimColor', new BVector3(rim.color[0], rim.color[1], rim.color[2]));
            material.setVector2('rimParams', new BVector2(rim.power, rim.strength));
        }
        const pivot = takesPivotAndSizeLimits(this.settings.renderMode) ? this.settings.pivot : undefined;
        if (pivot) {
            material.setVector3('pivot', new BVector3(pivot.x, pivot.y, pivot.z));
        }
        const sizeLimits = this.sizeLimits();
        if (sizeLimits) {
            material.setVector2('sizeLimits', sizeLimits);
        }
    }

    protected override writeLiveUniforms(material: ShaderMaterial): void {
        super.writeLiveUniforms(material);
        this.writeSpriteParams(material, this.usesEnvAtlas());
    }

    /** True when the material samples the env atlas: a mesh batch whose atlas has loaded. */
    private usesEnvAtlas(): boolean {
        const atlas = this.settings.reflectionAtlas;
        return this.settings.renderMode === RenderMode.Mesh && !!atlas && atlas.isReady();
    }

    applyMeshLighting(lighting: MeshLightingSettings): void {
        this.storeFixedLighting(lighting);
        const material = this.shaderMaterial;
        if (material !== null && this.settings.renderMode === RenderMode.Mesh && this.settings.lighting !== 'unlit') {
            this.writeFixedLighting(material);
        }
    }

    private storeFixedLighting(lighting: MeshLightingSettings): void {
        this.fixedLightDirection.copyFrom(lighting.direction);
        this.fixedLightColor.set(lighting.color.r, lighting.color.g, lighting.color.b);
        this.fixedAmbientColor.set(lighting.ambient.r, lighting.ambient.g, lighting.ambient.b);
    }

    private writeFixedLighting(material: ShaderMaterial | Effect): void {
        material.setVector3('lightDirection', this.fixedLightDirection);
        material.setVector3('lightColor', this.fixedLightColor);
        material.setVector3('ambientColor', this.fixedAmbientColor);
    }

    /**
     * Reads the scene's key light for `'scene'` mesh lighting: the first
     * enabled directional or hemispheric light, its diffuse colour times its
     * intensity, plus the scene's ambient colour. A hemispheric light lights
     * from its `direction` (which points at the sky) and adds its ground colour
     * to the ambient, which approximates its sky-to-ground blend with the one
     * directional term the shader has. False when there is no such light.
     */
    static readSceneLight(scene: Scene, direction: BVector3, color: BVector3, ambient: BVector3): boolean {
        const lights = scene.lights;
        for (let i = 0; i < lights.length; i++) {
            const light = lights[i];
            const kind = light.getClassName();
            if ((kind !== 'DirectionalLight' && kind !== 'HemisphericLight') || !light.isEnabled()) {
                continue;
            }
            const intensity = light.intensity;
            const diffuse = light.diffuse;
            const sceneAmbient = scene.ambientColor;
            color.set(diffuse.r * intensity, diffuse.g * intensity, diffuse.b * intensity);
            ambient.set(sceneAmbient.r, sceneAmbient.g, sceneAmbient.b);
            const lightDirection = (light as unknown as {direction: BVector3}).direction;
            if (kind === 'DirectionalLight') {
                direction.copyFrom(lightDirection);
            } else {
                direction.copyFrom(lightDirection).scaleInPlace(-1);
                const ground = (light as unknown as {groundColor?: {r: number; g: number; b: number}}).groundColor;
                if (ground) {
                    ambient.x += ground.r * intensity;
                    ambient.y += ground.g * intensity;
                    ambient.z += ground.b * intensity;
                }
            }
            return true;
        }
        return false;
    }

    private vector_ = new Vector3();
    private vector2_ = new Vector3();
    private vector3_ = new Vector3();
    private quaternion_ = new Quaternion();
    private quaternion2_ = new Quaternion();
    private quaternion3_ = new Quaternion();
    private quaternion4_ = new Quaternion();
    private quaternion5_ = new Quaternion();
    private quaternion6_ = new Quaternion();
    private rotationMat_ = new Matrix3();
    private rotationMat2_ = new Matrix3();
    private readonly lineOfSight_ = new LineOfSight();
    /** Slot 0 holds the zero-alpha instance since the batch last went empty. */
    private clearedInstanceUploaded = false;
    /** The stretch of the system being filled, three columns; see {@link meshStretch}. */
    private readonly stretch_ = new Float64Array(9);
    /**
     * What was last read of a sub emitted particle's parent frame, each with the matrix it was
     * read from: neighbours in the batch often share one, and a mesh or an aligned quad reads its
     * turn where a billboard reads only its scale. Reset per system, as the stretch depends on
     * its alignment.
     */
    private frameScaleOf_: Matrix4 | null = null;
    /** The frame's scale along its own axes, unsigned. */
    private readonly frameScale_ = new Vector3();
    private frameTurnOf_: Matrix4 | null = null;
    private readonly frameTurn_ = new Quaternion();
    private readonly frameTranslation_ = new Vector3();
    private readonly frameDecomposedScale_ = new Vector3();
    private frameStretchOf_: Matrix4 | null = null;
    private readonly frameStretch_ = new Float64Array(9);

    /** @internal */
    update(): void {
        let index = 0;
        let particleCount = 0;
        const renderMode = this.settings.renderMode;
        const isMeshRender = renderMode === RenderMode.Mesh;
        const isStretchedRender = renderMode === RenderMode.StretchedBillBoard;
        const isBeamRender = renderMode === RenderMode.Beam;
        const flipsSprites = takesPivotAndSizeLimits(renderMode);
        const alignment = this.settings.renderAlignment;
        // Billboards laid along the world's or the emitter's axes turn by a quaternion, as meshes.
        const alignsQuads = alignsBillboards(this.settings);

        const visibleSystems = this.systemsToFill();
        for (let i = 0; i < visibleSystems.length; i++) {
            particleCount += visibleSystems[i].particleNum;
        }
        this.fitBuffers(particleCount);
        const starts = this.systemStarts;
        const {instances, stride, turnAt, alongAt} = this;

        for (let s = 0; s < visibleSystems.length; s++) {
            const system = visibleSystems[s];
            const particleNum = system.particleNum;
            starts[s] = index;
            // A finished or between-bursts system adds nothing to the batch. With many effects
            // loaded most systems are idle at any moment, so skip their per-system setup.
            if (particleNum === 0) {
                continue;
            }
            const particles = system.particles;
            this.frameScaleOf_ = null;
            this.frameTurnOf_ = null;
            this.frameStretchOf_ = null;
            const rotation = this.quaternion2_;
            const translation = this.vector2_;
            const scale = this.vector3_;
            const systemWorldSpace = system.worldSpace;
            const emitterMatrix = system.emitter.matrixWorld;
            // Particles only carry their own parent transform when the system
            // emits through another one, or for the plays of a shared effect.
            const ownFrames = (system as ParticleSystem)._ownFrames === true;
            // Whether a mesh's rotation is measured in the emitter's axes (see RenderAlignment):
            // always for 'local', and for 'simulation' when the system simulates in local space.
            // 'world' and 'view' write the particle's own turn; the shader turns 'view' to the camera.
            const turnsWithEmitter = alignment === 'local' || (alignment === 'simulation' && !systemWorldSpace);
            // Only a mesh that turns with the emitter, or a billboard laid along its axes, needs the
            // emitter's turn as a quaternion, and only a local-space stretched billboard its
            // rotation matrix. Everything else needs at most the scale, which the basis column
            // lengths give without a full decompose.
            const quadsTurnWithEmitter = alignsQuads && alignment === 'local';
            if ((isMeshRender && turnsWithEmitter) || quadsTurnWithEmitter) {
                emitterMatrix.decompose(translation, rotation, scale);
                // A skewed matrix's columns are not square to each other, and the turn read from
                // them not quite of length 1; a mesh's stretch makes up the rest (meshStretch).
                rotation.normalize();
            } else {
                const e = emitterMatrix.elements;
                scale.set(
                    Math.sqrt(e[0] * e[0] + e[1] * e[1] + e[2] * e[2]),
                    Math.sqrt(e[4] * e[4] + e[5] * e[5] + e[6] * e[6]),
                    Math.sqrt(e[8] * e[8] + e[9] * e[9] + e[10] * e[10])
                );
            }
            if (isStretchedRender && !systemWorldSpace) {
                this.rotationMat_.setFromMatrix4(emitterMatrix);
            }
            // Unity draws a mesh mirrored when the scale of its scaling mode mirrors the system
            // (see ParticleEmitter.mirrored): one turning with the emitter is laid by the emitter's
            // whole matrix, its mirror included, with the particle's own turn inside the mirror, so
            // a spin turns the other way on screen (measured in Unity 6). The emitter's turn comes
            // from `decompose`, which leaves the mirror on the X scale: the particle's turn is
            // mirrored along X (mirrorTurn) and the X size made negative. Particles that carry
            // their own parent transform are laid by that instead: mirrored in a play that is, not
            // by a parent particle's.
            const turnsMeshes = isMeshRender && turnsWithEmitter;
            const mirrorsMeshes =
                turnsMeshes && !ownFrames && (system.emitter as {mirrored?: boolean}).mirrored === true;
            const mirroredFrames = turnsMeshes && ownFrames ? (system as ParticleSystem)._mirroredFrames() : null;
            const absScaleX = Math.abs(scale.x);
            const absScaleY = Math.abs(scale.y);
            const absScaleZ = Math.abs(scale.z);
            // A mesh of a local-space system takes the emitter's scale after its turn, as its
            // stretch, and keeps its own size; see meshStretch.
            const stretchesMesh = isMeshRender && !systemWorldSpace;
            if (isMeshRender) {
                SpriteBatch.meshStretch(
                    stretchesMesh ? emitterMatrix : null,
                    turnsWithEmitter ? rotation : null,
                    turnsWithEmitter || !stretchesMesh
                        ? null
                        : ((system.emitter as Partial<ParticleEmitter>).alignedScale ?? null),
                    this.stretch_
                );
            }
            // Stretched-billboard settings are per system, not per particle.
            const stretchedSettings = isStretchedRender
                ? (system.rendererEmitterSettings as StretchedBillBoardSettings)
                : undefined;
            // A speed factor of 0 adds no length but still points the streak along the velocity:
            // the shader takes its direction from what it is sent, so it is sent a tiny one,
            // whose length (a ten-thousandth of the speed) does not show.
            const speedFactor =
                stretchedSettings === undefined || stretchedSettings.speedFactor === 0
                    ? STRETCH_DIRECTION_ONLY
                    : stretchedSettings.speedFactor;
            // The shader takes the streak's way from the velocity it is sent, which a negative speed
            // factor turns round; the length factor is sent turned round with it, so the length
            // still runs along the particle's own way, as Unity's.
            const lengthFactor =
                (stretchedSettings?.lengthFactor ?? STRETCHED_LENGTH_FACTOR) * (speedFactor < 0 ? -1 : 1);

            // Live particles occupy store rows [0, particleNum) in the same order
            // this loop writes them, so attributes that need no per-particle
            // transform can be copied as one range instead of gathered.
            const store = system.store;
            const base = index * stride;
            const copiedColor = store !== undefined;
            // Without a frame of their own to be laid by, the whole range shares the
            // emitter's matrix and can be transformed in place after the copy.
            const sharedTransform = store !== undefined && (!ownFrames || (systemWorldSpace && !turnsWithEmitter));
            // The simulation runs on a fixed step that the display does not
            // share, so the last step is usually in the past by the time the
            // frame is drawn. Continuing the motion that step produced puts each
            // particle where it belongs now; without it they visibly stutter on
            // any display that is not exactly 60Hz and in phase.
            //
            // The motion is measured, not predicted from velocity: plenty of
            // behaviors move a particle by writing its position — orbits, noise,
            // turbulence, anything a plugin does — and a velocity based guess
            // leaves every one of those stuttering exactly as before.
            const residual = system.simulationResidual ?? 0;
            const stepFraction = residual === 0 ? 0 : residual / (system.simulationStep ?? residual);
            if (copiedColor) {
                // An aliased previous column means nothing changed since the
                // step; the copy is then the carried value.
                if (stepFraction !== 0 && particleNum > 0 && store!.previousColor !== store!.color) {
                    SpriteBatch.continueColor(instances, base + COLOR_AT, stride, store!, particleNum, stepFraction);
                } else {
                    spread4(instances, base + COLOR_AT, stride, store!.color, particleNum);
                }
            }
            let copiedPositionAndSize = false;
            if (store !== undefined && systemWorldSpace) {
                if (stepFraction !== 0 && particleNum > 0) {
                    SpriteBatch.extrapolate(instances, base, stride, store, particleNum, stepFraction);
                } else {
                    spread3(instances, base, stride, store.position, particleNum);
                }
                if (stepFraction !== 0 && particleNum > 0 && store.previousSize !== store.size) {
                    SpriteBatch.continueSize(instances, base + SIZE_AT, stride, store, particleNum, stepFraction);
                } else {
                    spread3(instances, base + SIZE_AT, stride, store.size, particleNum);
                }
                copiedPositionAndSize = true;
            } else if (sharedTransform && particleNum > 0) {
                const end = base + particleNum * stride;
                if (stepFraction !== 0) {
                    SpriteBatch.extrapolate(instances, base, stride, store!, particleNum, stepFraction);
                } else {
                    spread3(instances, base, stride, store!.position, particleNum);
                }
                const me = emitterMatrix.elements;
                const m00 = me[0],
                    m01 = me[1],
                    m02 = me[2],
                    m03 = me[3];
                const m10 = me[4],
                    m11 = me[5],
                    m12 = me[6],
                    m13 = me[7];
                const m20 = me[8],
                    m21 = me[9],
                    m22 = me[10],
                    m23 = me[11];
                const m30 = me[12],
                    m31 = me[13],
                    m32 = me[14],
                    m33 = me[15];
                for (let o = base; o < end; o += stride) {
                    const px = instances[o];
                    const py = instances[o + 1];
                    const pz = instances[o + 2];
                    const w = 1 / (m03 * px + m13 * py + m23 * pz + m33);
                    instances[o] = (m00 * px + m10 * py + m20 * pz + m30) * w;
                    instances[o + 1] = (m01 * px + m11 * py + m21 * pz + m31) * w;
                    instances[o + 2] = (m02 * px + m12 * py + m22 * pz + m32) * w;
                }
                if (stepFraction !== 0 && store!.previousSize !== store!.size) {
                    SpriteBatch.continueSize(instances, base + SIZE_AT, stride, store!, particleNum, stepFraction);
                } else {
                    spread3(instances, base + SIZE_AT, stride, store!.size, particleNum);
                }
                if (!stretchesMesh) {
                    for (let o = base + SIZE_AT; o < end; o += stride) {
                        instances[o] *= absScaleX;
                        instances[o + 1] *= absScaleY;
                        instances[o + 2] *= absScaleZ;
                    }
                }
                copiedPositionAndSize = true;
            }

            const firstIndex = index;
            // Every particle of a system that emits for itself shares the emitter's transform and,
            // outside mesh mode, rotates by an angle: its scalar attributes are then store columns
            // and go to the buffers as ranges. Only meshes (quaternion rotations) and particles that
            // carry their own parent transform still need to be visited one by one.
            if (sharedTransform && !isMeshRender) {
                const columns = store!;
                if (alignsQuads) {
                    SpriteBatch.writeQuadTurns(
                        instances,
                        base + turnAt,
                        stride,
                        columns,
                        particleNum,
                        residual,
                        quadsTurnWithEmitter ? rotation : null
                    );
                } else {
                    spread1(instances, base + turnAt, stride, columns.rotation, particleNum);
                }
                if (residual !== 0 && !alignsQuads) {
                    // Carry the spin on by the time since the last step, as the
                    // per-particle path does.
                    const rates = columns.angularVelocity;
                    for (let j = 0, o = base + turnAt; j < particleNum; j++, o += stride) {
                        instances[o] += rates[j] * residual;
                    }
                }
                if (isStretchedRender) {
                    SpriteBatch.writeVelocities(
                        instances,
                        base + alongAt,
                        stride,
                        columns,
                        particleNum,
                        stepFraction,
                        systemWorldSpace ? null : this.rotationMat_,
                        speedFactor,
                        lengthFactor
                    );
                }
                index += particleNum;
            } else if (sharedTransform && store!.rotationQuaternion.length > 0) {
                // Meshes rotate by quaternion, kept in the store too: turn them in
                // bulk, by the emitter's rotation when they turn with it.
                SpriteBatch.writeQuaternions(
                    instances,
                    base + turnAt,
                    stride,
                    store!,
                    particleNum,
                    stepFraction,
                    turnsWithEmitter ? rotation : null,
                    mirrorsMeshes
                );
                index += particleNum;
            } else {
                for (let j = 0; j < particleNum; j++, index++) {
                    const particle = particles[j] as SpriteParticle;
                    const at = index * stride;

                    if (isMeshRender) {
                        // One born while the system drew no meshes turns by an angle, which
                        // says nothing of how a mesh lies.
                        const turned = particle.rotation;
                        // Turning behaviors leave the last step's turn on the
                        // particle; a fraction of it carries the mesh the rest of
                        // the way to now.
                        let own = typeof turned === 'number' ? UNTURNED : turned;
                        const step = particle.angularVelocity;
                        if (stepFraction !== 0 && step instanceof Quaternion) {
                            own = this.quaternion4_
                                .copy(own)
                                .multiply(SpriteBatch.partialTurn(step, stepFraction, this.quaternion5_));
                        }
                        if (mirrorsMeshes || mirroredFrames?.includes(particle.parentMatrix)) {
                            own = SpriteBatch.mirrorTurn(own, this.quaternion6_);
                        }
                        let q: Quaternion;
                        if (!turnsWithEmitter) {
                            q = own;
                        } else {
                            let parentQ: Quaternion;
                            if (particle.parentMatrix) {
                                parentQ = this.frameTurn(particle.parentMatrix);
                            } else {
                                parentQ = rotation;
                            }
                            q = this.quaternion_;
                            q.copy(parentQ).multiply(own);
                        }
                        const ri = at + turnAt;
                        instances[ri] = q.x;
                        instances[ri + 1] = q.y;
                        instances[ri + 2] = q.z;
                        instances[ri + 3] = q.w;
                    } else {
                        const spin = particle.angularVelocity;
                        const turned = particle.rotation;
                        // One born as a mesh has no angle.
                        const angle =
                            (typeof turned === 'number' ? turned : 0) +
                            (typeof spin === 'number' ? spin * residual : 0);
                        if (alignsQuads) {
                            let frame: Quaternion | null = null;
                            if (quadsTurnWithEmitter) {
                                frame = particle.parentMatrix ? this.frameTurn(particle.parentMatrix) : rotation;
                            }
                            SpriteBatch.writeQuadTurn(instances, at + turnAt, angle, frame);
                        } else {
                            instances[at + turnAt] = angle;
                        }
                    }

                    if (!copiedPositionAndSize) {
                        const position = particle.position;
                        const previous = particle.previousPosition;
                        let px = position.x + (position.x - previous.x) * stepFraction;
                        let py = position.y + (position.y - previous.y) * stepFraction;
                        let pz = position.z + (position.z - previous.z) * stepFraction;
                        if (!systemWorldSpace) {
                            // Inlined point transform: this is the default (local space)
                            // path and runs for every particle every frame.
                            const me = (particle.parentMatrix ?? emitterMatrix).elements;
                            const w = 1 / (me[3] * px + me[7] * py + me[11] * pz + me[15]);
                            const tx = (me[0] * px + me[4] * py + me[8] * pz + me[12]) * w;
                            const ty = (me[1] * px + me[5] * py + me[9] * pz + me[13]) * w;
                            pz = (me[2] * px + me[6] * py + me[10] * pz + me[14]) * w;
                            px = tx;
                            py = ty;
                        }

                        instances[at] = px;
                        instances[at + 1] = py;
                        instances[at + 2] = pz;

                        const size = particle.size;
                        const si = at + SIZE_AT;
                        // A world-space particle took its scale into its size at birth, and a mesh
                        // takes it as its stretch. A local one born in a parent particle's frame
                        // takes that frame's, as the world-space one takes it at birth.
                        if (systemWorldSpace || isMeshRender) {
                            instances[si] = size.x;
                            instances[si + 1] = size.y;
                            instances[si + 2] = size.z;
                        } else if (particle.parentMatrix) {
                            const frameScale = this.frameScale(particle.parentMatrix);
                            instances[si] = size.x * frameScale.x;
                            instances[si + 1] = size.y * frameScale.y;
                            instances[si + 2] = size.z * frameScale.z;
                        } else {
                            instances[si] = size.x * absScaleX;
                            instances[si + 1] = size.y * absScaleY;
                            instances[si + 2] = size.z * absScaleZ;
                        }
                    }

                    if (!copiedColor) {
                        const color = particle.color;
                        const ci = at + COLOR_AT;
                        instances[ci] = color.x;
                        instances[ci + 1] = color.y;
                        instances[ci + 2] = color.z;
                        instances[ci + 3] = color.w;
                    }

                    if (isStretchedRender) {
                        // The streak points along the velocity and is as long as it,
                        // so a velocity frozen between steps makes the sprite's
                        // outline pop at the step rate while its position glides.
                        const velocity = particle.velocity;
                        const previousVelocity = particle.previousVelocity;
                        const vx = velocity.x + (velocity.x - previousVelocity.x) * stepFraction;
                        const vy = velocity.y + (velocity.y - previousVelocity.y) * stepFraction;
                        const vz = velocity.z + (velocity.z - previousVelocity.z) * stepFraction;
                        const vel: Vector3 = this.vector_;
                        vel.set(vx, vy, vz);
                        // Drawn along the total velocity, as Unity draws along totalVelocity, the
                        // behaviors' direct moves carried on between steps as the velocity is.
                        if (particle.animatedVelocity !== undefined) {
                            const animated = particle.store.animatedVelocity;
                            const previous = particle.store.previousAnimatedVelocity;
                            const o = particle.storeIndex * 3;
                            vel.x += animated[o] + (animated[o] - previous[o]) * stepFraction;
                            vel.y += animated[o + 1] + (animated[o + 1] - previous[o + 1]) * stepFraction;
                            vel.z += animated[o + 2] + (animated[o + 2] - previous[o + 2]) * stepFraction;
                        }
                        if (!systemWorldSpace) {
                            if (particle.parentMatrix) {
                                this.rotationMat2_.setFromMatrix4(particle.parentMatrix);
                                vel.applyMatrix3(this.rotationMat2_);
                            } else {
                                vel.applyMatrix3(this.rotationMat_);
                            }
                        }
                        const vi = at + alongAt;
                        instances[vi] = vel.x * speedFactor;
                        instances[vi + 1] = vel.y * speedFactor;
                        instances[vi + 2] = vel.z * speedFactor;
                        instances[vi + 3] = lengthFactor;
                    }
                }
                if (ownFrames && !systemWorldSpace) {
                    this.measureOwnFrames(system as ParticleSystem, firstIndex, index);
                }
            }

            this.writeTiles(system, firstIndex, particleNum);
            if (isMeshRender) {
                this.writeMeshStretch(
                    firstIndex,
                    index,
                    sharedTransform || systemWorldSpace ? null : particles,
                    turnsWithEmitter
                );
            }
            const tint = (system as ParticleSystem).tint;
            if (tint !== undefined && index > firstIndex) {
                SpriteBatch.applyTint(instances, base + COLOR_AT, stride, index - firstIndex, tint);
            }
            if (this.customDataAt >= 0 && index > firstIndex) {
                SpriteBatch.writeCustomData(
                    instances,
                    base + this.customDataAt,
                    stride,
                    index - firstIndex,
                    index - firstIndex === particleNum ? store : undefined,
                    stepFraction
                );
            }
            if (flipsSprites && system.flip !== undefined) {
                if (store !== undefined) {
                    SpriteBatch.applyFlip(instances, base + SIZE_AT, stride, store.flip, particleNum);
                } else {
                    SpriteBatch.applyFlipFromParticles(instances, base + SIZE_AT, stride, particles, particleNum);
                }
            }
            if (mirrorsMeshes || mirroredFrames !== null) {
                for (let i = firstIndex, o = base + SIZE_AT; i < index; i++, o += stride) {
                    if (
                        mirrorsMeshes ||
                        mirroredFrames!.includes((particles[i - firstIndex] as SpriteParticle).parentMatrix)
                    ) {
                        instances[o] = -instances[o];
                    }
                }
            }
            const {cameraOffset} = system as ParticleSystem;
            const pulls = Boolean(cameraOffset) && this.lineOfSight_.look(this.scene);
            if (pulls) {
                this.pullToCamera(system, firstIndex, index, cameraOffset, ownFrames);
            }
            if (isBeamRender) {
                this.writeBeams(system as ParticleSystem, firstIndex, index, pulls ? cameraOffset : 0);
            }
        }

        starts[visibleSystems.length] = index;
        starts.length = visibleSystems.length + 1;
        this.filledInstances = index;
        if (isMeshRender) {
            this.measureGeometryCentres(visibleSystems);
        }

        this.drawsWhile(index > 0);
        if (index === 0) {
            this.mesh.forcedInstanceCount = 0;
            this.hideRunsFrom(0);
            // Slot 0 only needs clearing once per stretch of empty frames; re-uploading it every
            // frame cost five buffer uploads per idle batch per frame.
            if (!this.clearedInstanceUploaded) {
                this.uploadClearedInstance();
                this.clearedInstanceUploaded = true;
            }
            return;
        }
        this.clearedInstanceUploaded = false;

        if (this.settings.sortMode !== 'none') {
            this.sortInstances(visibleSystems, index);
        }
        this.drawRuns();
    }

    /**
     * Draws each run of the filled systems that has instances (see `runCount`): the first with
     * the batch mesh, from the start of the buffers, each later one with a run mesh of its own,
     * and gives each draw the run's bounds and its place in the renderer's order.
     */
    private drawRuns(): void {
        const starts = this.systemStarts;
        let draws = 0;
        let fromSystem = 0;
        for (let r = 0; r < this.runCount; r++) {
            const toSystem = this.runEnds[r];
            const first = starts[fromSystem];
            const end = starts[toSystem];
            const runFrom = fromSystem;
            fromSystem = toSystem;
            if (end === first) {
                continue;
            }
            let mesh: Mesh;
            if (draws === 0) {
                // Every run before this one is empty, so this one starts at instance 0.
                mesh = this.mesh;
                mesh.forcedInstanceCount = end;
                this.pack!.upload(this.instances, this.instanceLayout, end);
            } else {
                const run = this.runAt(draws - 1);
                mesh = run.mesh;
                mesh.forcedInstanceCount = end - first;
                run.uploadFrom(this.instances, this.instanceLayout, first, end - first);
                this.syncDrawMesh(mesh);
                mesh.isVisible = true;
            }
            this.placeDraw(mesh, r, runFrom, toSystem);
            draws++;
        }
        this.hideRunsFrom(Math.max(0, draws - 1));
    }

    /**
     * Gives `mesh`, which draws run `run` with the visible systems from `from` to `to`, their
     * bounds and its place in the renderer's order and among the draws of a frozen scene.
     * @internal
     */
    protected placeDraw(mesh: Mesh, run: number, from: number, to: number): void {
        this.refreshBoundingInfo(mesh, from, to);
        const subMesh = mesh.subMeshes[0];
        this.orderDraw(subMesh, run);
        joinFrozenDraws(mesh, subMesh);
    }

    /** Stops drawing the run meshes from `index` on. */
    private hideRunsFrom(index: number): void {
        for (let i = index; i < this.runs.length; i++) {
            this.runs[i].mesh.isVisible = false;
        }
    }

    /** @internal */
    override drawnInstances(): number {
        return this.filledInstances;
    }

    private readonly beamEnd_ = new Vector3();
    private readonly drawnBeamEnd_ = new Float32Array(3);

    /**
     * Writes, for the instances from `first` up to `end`, the world vector from
     * each one's drawn position to the system's beam end into the velocity
     * buffer, which the stretched shader under `BEAM` lays the quad along. A
     * beam without an end gets no length. `cameraOffset` draws the end nearer to
     * the camera as it does the start, so the beam keeps its line on screen.
     */
    private writeBeams(system: ParticleSystem, first: number, end: number, cameraOffset: number): void {
        const {instances, stride, alongAt} = this;
        const beamEnd = this.beamEnd_;
        const drawnEnd = this.drawnBeamEnd_;
        const hasEnd = typeof system.getBeamEnd === 'function' && system.getBeamEnd(beamEnd);
        for (let i = first; i < end; i++) {
            const o = i * stride;
            const v = o + alongAt;
            drawnEnd[0] = beamEnd.x;
            drawnEnd[1] = beamEnd.y;
            drawnEnd[2] = beamEnd.z;
            if (cameraOffset !== 0) {
                const scale = this.lineOfSight_.scaleOf(this.frameOf(system, i - first));
                this.lineOfSight_.pull(drawnEnd, 0, 1, cameraOffset * scale);
            }
            instances[v] = hasEnd ? drawnEnd[0] - instances[o] : 0;
            instances[v + 1] = hasEnd ? drawnEnd[1] - instances[o + 1] : 0;
            instances[v + 2] = hasEnd ? drawnEnd[2] - instances[o + 2] : 0;
            instances[v + 3] = 0;
        }
    }

    /** What carries a system's particle at `index`: a frame of its own, or the emitter's. */
    private frameOf(system: IParticleSystem, index: number): Matrix4 {
        return (system.particles[index] as SpriteParticle).parentMatrix ?? system.emitter.matrixWorld;
    }

    /** Draws a system's instances nearer to the camera by its {@link ParticleSystem.cameraOffset}. */
    private pullToCamera(
        system: IParticleSystem,
        first: number,
        end: number,
        offset: number,
        ownFrames: boolean
    ): void {
        const sight = this.lineOfSight_;
        const {instances, stride} = this;
        if (!ownFrames) {
            sight.pull(instances, first, end, offset * sight.scaleOf(system.emitter.matrixWorld), stride);
            return;
        }
        for (let i = first; i < end; i++) {
            sight.pull(instances, i, i + 1, offset * sight.scaleOf(this.frameOf(system, i - first)), stride);
        }
    }

    /**
     * Writes the frames of a system's `count` particles, each with the step from its cell to the one
     * it fades into where the cells blend: to the next of the sheet, but for the last frame of a
     * flipbook that plays a row or a part of it.
     */
    private writeTiles(system: IParticleSystem, first: number, count: number): void {
        const {instances: tiles, stride} = this;
        const at = first * stride + TILE_AT;
        const {particles, store} = system;
        if (this.settings.blendTiles) {
            const frames = store?.uvTile;
            for (let i = 0, o = at; i < count; i++, o += stride) {
                tiles[o] = frames !== undefined ? frames[i] : (particles[i] as SpriteParticle).uvTile;
                tiles[o + 1] = 1;
            }
            writeTileSteps(system, tiles, at, count, stride);
        } else if (store !== undefined) {
            spread1(tiles, at, stride, store.uvTile, count);
        } else {
            for (let i = 0, o = at; i < count; i++, o += stride) {
                tiles[o] = (particles[i] as SpriteParticle).uvTile;
            }
        }
    }

    /** Multiplies `count` RGBA colours starting at `base` by a system's {@link ParticleSystem.tint}. */
    private static applyTint(
        colors: Float32Array,
        base: number,
        stride: number,
        count: number,
        tint: Color4Like
    ): void {
        for (let j = 0, o = base; j < count; j++, o += stride) {
            colors[o] *= tint.r;
            colors[o + 1] *= tint.g;
            colors[o + 2] *= tint.b;
            colors[o + 3] *= tint.a;
        }
    }

    /**
     * Negates the size of each flipped particle along the axes it flips on,
     * starting at `base` in `sizes`, `stride` apart. The billboard shader scales the quad by
     * the size, so a negative one mirrors it — and with it the texture, the
     * quad being centred — the way Unity's renderer Flip mirrors U and V. The
     * stretched shader reads the sign and mirrors the texture coordinates.
     */
    private static applyFlip(
        sizes: Float32Array,
        base: number,
        stride: number,
        flips: Uint8Array,
        count: number
    ): void {
        for (let j = 0, o = base; j < count; j++, o += stride) {
            const flip = flips[j];
            if (flip !== 0) {
                if (flip & 1) sizes[o] = -sizes[o];
                if (flip & 2) sizes[o + 1] = -sizes[o + 1];
            }
        }
    }

    /** The same for a system without a store, read off the particles. */
    private static applyFlipFromParticles(
        sizes: Float32Array,
        base: number,
        stride: number,
        particles: IParticle[],
        count: number
    ): void {
        for (let j = 0, o = base; j < count; j++, o += stride) {
            const flip = (particles[j] as SpriteParticle).flip;
            if (flip !== 0) {
                if (flip & 1) sizes[o] = -sizes[o];
                if (flip & 2) sizes[o + 1] = -sizes[o + 1];
            }
        }
    }

    /**
     * Writes the turns of rows `[0, count)` of a store's aligned billboards from `base` on, one
     * quaternion each (see {@link writeQuadTurn}): each row's angle carried on by its spin over
     * the `residual` seconds since the last step, as a camera-facing billboard's angle is.
     */
    private static writeQuadTurns(
        target: Float32Array,
        base: number,
        stride: number,
        store: ParticleStore,
        count: number,
        residual: number,
        frame: Quaternion | null
    ): void {
        const angles = store.rotation;
        const rates = store.angularVelocity;
        for (let i = 0, t = base; i < count; i++, t += stride) {
            SpriteBatch.writeQuadTurn(target, t, residual === 0 ? angles[i] : angles[i] + rates[i] * residual, frame);
        }
    }

    /**
     * Writes the turn of an aligned billboard's quad at `target[base]`, as a quaternion: `frame`,
     * the emitter's turn for `'local'` (null for `'world'`, the world's axes), times a spin of
     * `angle` about Z, which turns the quad in its plane as a camera-facing billboard's angle does.
     */
    private static writeQuadTurn(target: Float32Array, base: number, angle: number, frame: Quaternion | null): void {
        const sz = Math.sin(angle / 2);
        const sw = Math.cos(angle / 2);
        if (frame === null) {
            target[base] = 0;
            target[base + 1] = 0;
            target[base + 2] = sz;
            target[base + 3] = sw;
            return;
        }
        // frame * (0, 0, sz, sw)
        target[base] = frame.x * sw + frame.y * sz;
        target[base + 1] = frame.y * sw - frame.x * sz;
        target[base + 2] = frame.z * sw + frame.w * sz;
        target[base + 3] = frame.w * sw - frame.z * sz;
    }

    /**
     * A particle's turn `q` as it shows in a frame mirrored along its X axis: the
     * same turn seen in a mirror, X·q·X, which keeps the axis's X and turns the
     * other way, into `out`. A mesh in a mirrored emitter is drawn as Unity
     * draws it, its own turn inside the mirror: the emitter's turn, then this,
     * then the mirror on the X size (see `mirrorsMeshes`).
     */
    private static mirrorTurn(q: Quaternion, out: Quaternion): Quaternion {
        return out.set(q.x, -q.y, -q.z, q.w);
    }

    /**
     * Writes the mesh rotations for rows `[0, count)` of a store: each
     * particle's quaternion, carried on by `fraction` of its last turn (see
     * {@link partialTurn}), mirrored by {@link mirrorTurn} when `mirror` is
     * set and, for a local-space system, turned by the emitter's rotation
     * `parent`.
     */
    /**
     * The stretch of a system's mesh particles, into `out` as three columns: the linear map the
     * vertex shader applies to a mesh after its size and its rotation (the emitter's turn and the
     * particle's own, or its own alone). Unity applies the emitter's scale outside the particle's
     * rotation, along the axes of the render alignment: a mesh turned 30, 40 and 50 degrees under
     * an emitter scaled 2, 2 and 1 is stretched along the emitter's axes, not its own (measured in
     * Unity 6 with `BakeMesh`, every scaling mode, both simulation spaces). A flat ring spun about
     * its Z under an emitter squashed in Y then stays an upright ellipse as it turns, where scaling
     * its size would spin the ellipse with it.
     *
     * - `matrix` and `turn`, a mesh that turns with the emitter (`'local'`, or `'simulation'` in a
     *   local-space system): the emitter's matrix times the inverse of the turn its rotation already
     *   carries, `L·Qᵀ`, so the mesh is drawn by `L·R`, as Unity's Local alignment, skew and all. A
     *   mirrored emitter does not mirror its meshes, as before.
     * - `matrix` and `scale` (`'world'` and `'view'`): the emitter's scale along the world's or the
     *   camera's axes, `diag(scale)`, as Unity's World and View alignments, `scale` the emitter's
     *   {@link ParticleEmitter.alignedScale}.
     * - neither: none, for a world-space system, whose particles took the emitter's scale in their
     *   size at birth.
     * @internal
     */
    static meshStretch(
        matrix: Matrix4 | null,
        turn: Quaternion | null,
        scale: Vector3 | null,
        out: Float64Array
    ): void {
        out.fill(0);
        if (matrix === null) {
            out[0] = out[4] = out[8] = 1;
            return;
        }
        const e = matrix.elements;
        if (turn === null) {
            // An emitter that does not give it: the lengths of the matrix's axes, which it is
            // unless the matrix is skewed.
            out[0] = scale ? scale.x : Math.sqrt(e[0] * e[0] + e[1] * e[1] + e[2] * e[2]);
            out[4] = scale ? scale.y : Math.sqrt(e[4] * e[4] + e[5] * e[5] + e[6] * e[6]);
            out[8] = scale ? scale.z : Math.sqrt(e[8] * e[8] + e[9] * e[9] + e[10] * e[10]);
            return;
        }
        const {x, y, z, w} = turn;
        // The turn as a matrix, row by row.
        const rows = SpriteBatch.turnRows;
        rows[0] = 1 - 2 * (y * y + z * z);
        rows[1] = 2 * (x * y - z * w);
        rows[2] = 2 * (x * z + y * w);
        rows[3] = 2 * (x * y + z * w);
        rows[4] = 1 - 2 * (x * x + z * z);
        rows[5] = 2 * (y * z - x * w);
        rows[6] = 2 * (x * z - y * w);
        rows[7] = 2 * (y * z + x * w);
        rows[8] = 1 - 2 * (x * x + y * y);
        // Column j of L·Qᵀ is L times row j of Q.
        for (let j = 0; j < 3; j++) {
            const a = rows[j * 3],
                b = rows[j * 3 + 1],
                c = rows[j * 3 + 2];
            for (let r = 0; r < 3; r++) {
                out[j * 3 + r] = e[r] * a + e[4 + r] * b + e[8 + r] * c;
            }
        }
        const det =
            out[0] * (out[4] * out[8] - out[5] * out[7]) -
            out[3] * (out[1] * out[8] - out[2] * out[7]) +
            out[6] * (out[1] * out[5] - out[2] * out[4]);
        if (det < 0) {
            // Mirrored along the turn's X, where the decomposition puts a negative scale: reflect
            // it back, S·(I − 2aaᵀ) with a that axis, the turn's first column.
            const ax = rows[0],
                ay = rows[3],
                az = rows[6];
            for (let r = 0; r < 3; r++) {
                const sa = out[r] * ax + out[3 + r] * ay + out[6 + r] * az;
                out[r] -= 2 * sa * ax;
                out[3 + r] -= 2 * sa * ay;
                out[6 + r] -= 2 * sa * az;
            }
        }
    }

    /** Scratch for {@link meshStretch}: a turn's matrix, row by row. */
    private static readonly turnRows = new Float64Array(9);

    /**
     * Writes the stretch {@link meshStretch} left in {@link stretch_} to the instances from `first`
     * to `end`; one whose particle carries its own parent frame takes that frame's instead.
     * `particles` is null when none of them can.
     */
    private writeMeshStretch(
        first: number,
        end: number,
        particles: ReadonlyArray<IParticle> | null,
        turnsWithEmitter: boolean
    ): void {
        const {instances, stride} = this;
        for (let i = first, o = first * stride + this.stretchAt; i < end; i++, o += stride) {
            const frame = particles !== null ? (particles[i - first] as SpriteParticle).parentMatrix : undefined;
            const m = frame !== undefined ? this.frameStretch(frame, turnsWithEmitter) : this.stretch_;
            for (let k = 0; k < 9; k++) {
                instances[o + k] = m[k];
            }
        }
    }

    /**
     * Records the world box of the particles just written from instance `first` to `end`, each
     * brought there by a frame of its own: the store holds them each in its frame, so their system
     * cannot.
     */
    private measureOwnFrames(system: ParticleSystem, first: number, end: number): void {
        const {particles} = system;
        const {instances, stride} = this;
        const min = this.boundsMin_.set(Infinity, Infinity, Infinity);
        const max = this.boundsMax_.set(-Infinity, -Infinity, -Infinity);
        let scale = 0;
        let last: Matrix4 | null = null;
        for (let i = first, o = first * stride; i < end; i++, o += stride) {
            min.x = Math.min(min.x, instances[o]);
            min.y = Math.min(min.y, instances[o + 1]);
            min.z = Math.min(min.z, instances[o + 2]);
            max.x = Math.max(max.x, instances[o]);
            max.y = Math.max(max.y, instances[o + 1]);
            max.z = Math.max(max.z, instances[o + 2]);
            const frame = particles[i - first].parentMatrix ?? system.emitter.matrixWorld;
            if (frame !== last) {
                last = frame;
                const axes = this.frameScale(frame);
                scale = Math.max(scale, axes.x, axes.y, axes.z);
            }
        }
        system._setFramesBounds(min, max, scale);
    }

    /** The unsigned lengths of a parent frame's axes, as an emitter's scale is read. */
    private frameScale(frame: Matrix4): Vector3 {
        if (this.frameScaleOf_ !== frame) {
            this.frameScaleOf_ = frame;
            const e = frame.elements;
            this.frameScale_.set(
                Math.sqrt(e[0] * e[0] + e[1] * e[1] + e[2] * e[2]),
                Math.sqrt(e[4] * e[4] + e[5] * e[5] + e[6] * e[6]),
                Math.sqrt(e[8] * e[8] + e[9] * e[9] + e[10] * e[10])
            );
        }
        return this.frameScale_;
    }

    /** A parent frame's turn, of length 1 whatever its scale, as an emitter's is read. */
    private frameTurn(frame: Matrix4): Quaternion {
        if (this.frameTurnOf_ !== frame) {
            this.frameTurnOf_ = frame;
            frame.decompose(this.frameTranslation_, this.frameTurn_, this.frameDecomposedScale_);
            this.frameTurn_.normalize();
        }
        return this.frameTurn_;
    }

    /** A mesh's stretch in a parent frame, as {@link meshStretch} gives an emitter's. */
    private frameStretch(frame: Matrix4, turnsWithEmitter: boolean): Float64Array {
        if (this.frameStretchOf_ !== frame) {
            this.frameStretchOf_ = frame;
            SpriteBatch.meshStretch(frame, turnsWithEmitter ? this.frameTurn(frame) : null, null, this.frameStretch_);
        }
        return this.frameStretch_;
    }

    private static writeQuaternions(
        target: Float32Array,
        base: number,
        stride: number,
        store: ParticleStore,
        count: number,
        fraction: number,
        parent: Quaternion | null,
        mirror = false
    ): void {
        const rotations = store.rotationQuaternion;
        const turns = store.angularVelocityQuaternion;
        const hasParent = parent !== null;
        const px = hasParent ? parent.x : 0;
        const py = hasParent ? parent.y : 0;
        const pz = hasParent ? parent.z : 0;
        const pw = hasParent ? parent.w : 1;
        for (let i = 0, o = 0, t = base; i < count; i++, o += 4, t += stride) {
            let x = rotations[o];
            let y = rotations[o + 1];
            let z = rotations[o + 2];
            let w = rotations[o + 3];
            if (fraction !== 0) {
                // The fraction of the step's turn, as a normalised lerp from no
                // rotation, then own = own * turn.
                const sx = turns[o] * fraction;
                const sy = turns[o + 1] * fraction;
                const sz = turns[o + 2] * fraction;
                const sw = 1 + (turns[o + 3] - 1) * fraction;
                const inverseLength = 1 / Math.sqrt(sx * sx + sy * sy + sz * sz + sw * sw);
                const tx = sx * inverseLength;
                const ty = sy * inverseLength;
                const tz = sz * inverseLength;
                const tw = sw * inverseLength;
                const nx = x * tw + w * tx + y * tz - z * ty;
                const ny = y * tw + w * ty + z * tx - x * tz;
                const nz = z * tw + w * tz + x * ty - y * tx;
                w = w * tw - x * tx - y * ty - z * tz;
                x = nx;
                y = ny;
                z = nz;
            }
            if (mirror) {
                y = -y;
                z = -z;
            }
            if (hasParent) {
                // q = parent * own
                const nx = px * w + pw * x + py * z - pz * y;
                const ny = py * w + pw * y + pz * x - px * z;
                const nz = pz * w + pw * z + px * y - py * x;
                w = pw * w - px * x - py * y - pz * z;
                x = nx;
                y = ny;
                z = nz;
            }
            target[t] = x;
            target[t + 1] = y;
            target[t + 2] = z;
            target[t + 3] = w;
        }
    }

    /**
     * Writes the stretched billboards' velocity attribute for rows `[0, count)`
     * of a store: the velocity carried on by `fraction` of the last step (see
     * {@link extrapolate}), turned into world space by `rotation` when the
     * system simulates locally, scaled by the speed factor, with the length
     * factor in `w`.
     */
    private static writeVelocities(
        target: Float32Array,
        base: number,
        stride: number,
        store: ParticleStore,
        count: number,
        fraction: number,
        rotation: Matrix3 | null,
        speedFactor: number,
        lengthFactor: number
    ): void {
        const velocities = store.velocity;
        // Empty until the first stretched step has run; the velocity then has no history yet.
        const previous = store.previousVelocity.length >= count * 3 ? store.previousVelocity : velocities;
        // The velocity of the behaviors' direct moves, added as Unity adds animatedVelocity.
        const animated = store.animatedVelocity.length >= count * 3 ? store.animatedVelocity : null;
        const previousAnimated = store.previousAnimatedVelocity;
        const e = rotation !== null ? rotation.elements : null;
        for (let i = 0, o = 0, t = base; i < count; i++, o += 3, t += stride) {
            let vx = velocities[o];
            let vy = velocities[o + 1];
            let vz = velocities[o + 2];
            if (fraction !== 0) {
                vx += (vx - previous[o]) * fraction;
                vy += (vy - previous[o + 1]) * fraction;
                vz += (vz - previous[o + 2]) * fraction;
            }
            if (animated !== null) {
                vx += animated[o] + (animated[o] - previousAnimated[o]) * fraction;
                vy += animated[o + 1] + (animated[o + 1] - previousAnimated[o + 1]) * fraction;
                vz += animated[o + 2] + (animated[o + 2] - previousAnimated[o + 2]) * fraction;
            }
            if (e !== null) {
                const x = e[0] * vx + e[3] * vy + e[6] * vz;
                const y = e[1] * vx + e[4] * vy + e[7] * vz;
                vz = e[2] * vx + e[5] * vy + e[8] * vz;
                vx = x;
                vy = y;
            }
            target[t] = vx * speedFactor;
            target[t + 1] = vy * speedFactor;
            target[t + 2] = vz * speedFactor;
            target[t + 3] = lengthFactor;
        }
    }

    /**
     * The fraction `f` of a turn, as a normalised lerp from no rotation toward
     * `step`, written into `out`.
     *
     * A true slerp would be exact, but `step` is one simulation step of turning
     * and `f` is below 1, so the arc being split is small enough that the lerp
     * is within a rounding error of it and costs a fraction as much.
     */
    private static partialTurn(step: Quaternion, f: number, out: Quaternion): Quaternion {
        const x = step.x * f;
        const y = step.y * f;
        const z = step.z * f;
        const w = 1 + (step.w - 1) * f;
        const inverseLength = 1 / Math.sqrt(x * x + y * y + z * z + w * w);
        out.x = x * inverseLength;
        out.y = y * inverseLength;
        out.z = z * inverseLength;
        out.w = w * inverseLength;
        return out;
    }

    /**
     * Continues the sizes by `fraction` of the step they just took, never past zero. A frame that
     * falls before the end of that step has a negative one, and a size on the way there.
     *
     * Size fades to nothing at the end of a life, so the last step before death can point past
     * zero, and a size on the other side of it turns a sprite inside out. One that is below zero
     * already was put there on purpose, by a start size or a custom behavior, and stays there.
     */
    private static continueSize(
        target: Float32Array,
        base: number,
        stride: number,
        store: ParticleStore,
        count: number,
        fraction: number
    ): void {
        const {size: current, previousSize: previous} = store;
        const between = fraction < 0;
        for (let i = 0, o = 0, t = base; i < count; i++, o += 3, t += stride) {
            const x = current[o];
            const y = current[o + 1];
            const z = current[o + 2];
            const nextX = x + (x - previous[o]) * fraction;
            const nextY = y + (y - previous[o + 1]) * fraction;
            const nextZ = z + (z - previous[o + 2]) * fraction;
            target[t] = between || nextX * x > 0 ? nextX : 0;
            target[t + 1] = between || nextY * y > 0 ? nextY : 0;
            target[t + 2] = between || nextZ * z > 0 ? nextZ : 0;
        }
    }

    /**
     * Writes `count` instances' custom data from `base` on, `stride` apart: the store's rows `[0, count)`,
     * carried on by `fraction` of the step as the colour is, or zero when the system keeps none
     * (`store` undefined or without the column), as a stream nothing fills reads in Unity.
     */
    private static writeCustomData(
        target: Float32Array,
        base: number,
        stride: number,
        count: number,
        store: ParticleStore | undefined,
        fraction: number
    ): void {
        const width = ParticleStore.CUSTOM_DATA_STRIDE;
        const current = store?.customData;
        const filled = current !== undefined && current.length > 0;
        const previous = store?.previousCustomData;
        for (let i = 0, o = 0, t = base; i < count; i++, o += width, t += stride) {
            for (let c = 0; c < width; c++) {
                const value = filled ? current[o + c] : 0;
                target[t + c] = filled && fraction !== 0 ? value + (value - previous![o + c]) * fraction : value;
            }
        }
    }

    /** The same for colour, whose alpha runs out at the end of a life too. */
    private static continueColor(
        target: Float32Array,
        base: number,
        stride: number,
        store: ParticleStore,
        count: number,
        fraction: number
    ): void {
        const current = store.color;
        const previous = store.previousColor;
        const between = fraction < 0;
        for (let i = 0, o = 0, t = base; i < count; i++, o += 4, t += stride) {
            const r = current[o];
            const g = current[o + 1];
            const b = current[o + 2];
            const a = current[o + 3];
            const nextR = r + (r - previous[o]) * fraction;
            const nextG = g + (g - previous[o + 1]) * fraction;
            const nextB = b + (b - previous[o + 2]) * fraction;
            const nextA = a + (a - previous[o + 3]) * fraction;
            target[t] = between || nextR * r > 0 ? nextR : 0;
            target[t + 1] = between || nextG * g > 0 ? nextG : 0;
            target[t + 2] = between || nextB * b > 0 ? nextB : 0;
            target[t + 3] = between || nextA * a > 0 ? nextA : 0;
        }
    }

    /**
     * Writes rows `[0, count)` of the store's positions into `target` at `base`,
     * each carried on by `fraction` of the step it just took.
     *
     * Continuing the measured last step covers every way a particle can move —
     * velocity integration, an orbit, noise, a plugin's own behavior — because
     * it reads what happened rather than predicting from one term of it. Over
     * less than a step it is a straight line through a path that may curve,
     * which for a sixtieth of a second is well under a pixel.
     *
     * A particle born during the step has the same position on both sides and
     * so does not move at all, which is what puts it at the emitter rather than
     * a step's travel away from it.
     */
    private static extrapolate(
        target: Float32Array,
        base: number,
        stride: number,
        store: ParticleStore,
        count: number,
        fraction: number
    ): void {
        const positions = store.position;
        const previous = store.previousPosition;
        for (let i = 0, o = 0, t = base; i < count; i++, o += 3, t += stride) {
            const x = positions[o];
            const y = positions[o + 1];
            const z = positions[o + 2];
            target[t] = x + (x - previous[o]) * fraction;
            target[t + 1] = y + (y - previous[o + 1]) * fraction;
            target[t + 2] = z + (z - previous[o + 2]) * fraction;
        }
    }

    /** Pushes a zero-alpha instance so stale instancing data cannot linger on screen. */
    private uploadClearedInstance(): void {
        this.instances.fill(0, SIZE_AT, TILE_AT);
        this.pack!.upload(this.instances, this.instanceLayout, 1);
    }

    /** @internal */
    dispose(): void {
        if (this.mesh.material) {
            this.mesh.material.dispose();
        }
        this.disposeRuns();
        super.dispose();
        // The mesh's vertex buffers are views of these and do not own them.
        this.geometryBuffer?.dispose();
        this.geometryBuffer = undefined;
        this.pack?.dispose();
    }
}
