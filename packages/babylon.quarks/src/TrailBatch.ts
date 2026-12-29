import {Buffer, VertexBuffer} from '@babylonjs/core/Buffers/buffer';
import {BoundingInfo} from '@babylonjs/core/Culling/boundingInfo';
import {Constants} from '@babylonjs/core/Engines/constants';
import {ShaderMaterial} from '@babylonjs/core/Materials/shaderMaterial';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {Mesh} from '@babylonjs/core/Meshes/mesh';
import {SubMesh} from '@babylonjs/core/Meshes/subMesh';
import {Scene} from '@babylonjs/core/scene';
import {IParticleSystem, Matrix4, ParticleStore, Quaternion, TrailParticle, TrailSettings, Vector3} from 'quarks.core';
import {VFXBatchSettings} from './BatchedRenderer';
import {LineOfSight} from './lineOfSight';
import type {ParticleSystem} from './ParticleSystem';
import {PointBox} from './PointBox';
import {copyRange, PrefixViews} from './prefixViews';
import {shaderProgram} from './shaderProgram';
import {sheetCell} from './shaders/chunks/sheet';
import {registerShaders, shaderLanguageFor} from './shaders/shaderLanguageSupport';
import type {DepthBinding} from './softDepth';
import {surfaceReadsCustomData} from './surface/shader';
import {
    trailCurveTension,
    trailMinVertexDistance,
    trailTessellation,
    trailTextureMode,
    trailTextureScale,
} from './trailSettings';
import {clearDrawOrder, setDrawOrder} from './transparentSort';
import {VFXBatch} from './VFXBatch';

/** The texture modes as the vertex loop tells them apart, see `TrailSettings.textureMode`. */
const enum TextureMode {
    Stretch,
    Tile,
    DistributePerSegment,
    RepeatPerSegment,
}

/**
 * One trail's points for a frame, in world space: where each lies, its side
 * when the trail is swept, its width, its color and its distance along the
 * trail. Grown as needed and kept, so drawing a trail allocates nothing.
 */
class TrailSamples {
    position = new Float32Array(0);
    side = new Float32Array(0);
    size = new Float32Array(0);
    color = new Float32Array(0);
    /** Distance along the trail, as recorded (`TrailParticle.historyDistances`). */
    distance = new Float32Array(0);

    reserve(count: number): this {
        if (count > this.size.length) {
            const capacity = Math.max(count, this.size.length * 2, 64);
            this.position = new Float32Array(capacity * 3);
            this.side = new Float32Array(capacity * 3);
            this.size = new Float32Array(capacity);
            this.color = new Float32Array(capacity * 4);
            this.distance = new Float32Array(capacity);
        }
        return this;
    }

    /** Sample `i` at the point, carried by the matrix `m` (column-major elements) when given. */
    writePoint(i: number, x: number, y: number, z: number, m: ArrayLike<number> | null): void {
        const o = i * 3;
        if (m) {
            const w = 1 / (m[3] * x + m[7] * y + m[11] * z + m[15]);
            this.position[o] = (m[0] * x + m[4] * y + m[8] * z + m[12]) * w;
            this.position[o + 1] = (m[1] * x + m[5] * y + m[9] * z + m[13]) * w;
            this.position[o + 2] = (m[2] * x + m[6] * y + m[10] * z + m[14]) * w;
        } else {
            this.position[o] = x;
            this.position[o + 1] = y;
            this.position[o + 2] = z;
        }
    }

    /** Sample `i`'s side, a direction turned (and scaled) by `m` when given. */
    writeSide(i: number, x: number, y: number, z: number, m: ArrayLike<number> | null): void {
        const o = i * 3;
        if (m) {
            this.side[o] = m[0] * x + m[4] * y + m[8] * z;
            this.side[o + 1] = m[1] * x + m[5] * y + m[9] * z;
            this.side[o + 2] = m[2] * x + m[6] * y + m[10] * z;
        } else {
            this.side[o] = x;
            this.side[o + 1] = y;
            this.side[o + 2] = z;
        }
    }

    writeColor(i: number, r: number, g: number, b: number, a: number): void {
        const o = i * 4;
        this.color[o] = r;
        this.color[o + 1] = g;
        this.color[o + 2] = b;
        this.color[o + 3] = a;
    }
}

/** Knot spacing of a centripetal spline: the square root of the length between two points of `p`. */
function knot(p: Float32Array, from: number, to: number): number {
    return Math.sqrt(
        Math.sqrt((p[to] - p[from]) ** 2 + (p[to + 1] - p[from + 1]) ** 2 + (p[to + 2] - p[from + 2]) ** 2)
    );
}

/** The batch of trail particles. @internal */
export class TrailBatch extends VFXBatch {
    private positionBuffer!: Float32Array;
    private previousBuffer!: Float32Array;
    private nextBuffer!: Float32Array;
    private uvBuffer!: Float32Array;
    /** UV channel 1: along the trail and across it, without the sheet's cell; only when a texture reads it. */
    private uv1Buffer: Float32Array | null = null;
    /**
     * Each vertex's side of the ribbon (+1 or -1, written once) and width, interleaved: one vertex
     * buffer binding for both, which leaves room under WebGPU's 8 for the custom data.
     */
    private sideWidthBuffer!: Float32Array;
    private colorBuffer!: Float32Array;
    /**
     * Each vertex's custom data, its particle's two streams one after the other: only while a
     * surface layer of the batch is bound to custom data. The whole ribbon takes its particle's
     * current values.
     */
    private customDataBuffer: Float32Array | null = null;
    private indexBuffer!: Uint32Array;
    /** True while the batch is parked on the degenerate draw, see uploadGeometry. */
    private drawsNothing = false;
    /**
     * The sub meshes the runs of the batch's systems (see `runCount`) are drawn with, one each
     * over the run's indices, kept for the mesh's life.
     */
    private readonly runSubMeshes: SubMesh[] = [];
    /** Where each filled system's vertices start, and past the last one where they end. */
    private readonly systemVertices: number[] = [];
    /** Where each filled system's triangles start, and past the last one where they end. */
    private readonly systemTriangles: number[] = [];
    /** The filled start of each geometry buffer, as uploaded; see {@link PrefixViews}. */
    private readonly uploadViews = {
        position: new PrefixViews(),
        uv: new PrefixViews(),
        uv1: new PrefixViews(),
        previous: new PrefixViews(),
        next: new PrefixViews(),
        sideWidth: new PrefixViews(),
        color: new PrefixViews(),
        customData: new PrefixViews(),
        index: new PrefixViews<Uint32Array>(),
    };
    private previousVB!: VertexBuffer;
    private nextVB!: VertexBuffer;
    /** The GPU side of {@link sideWidthBuffer}, which `side` and `width` are views of. */
    private sideWidthGPUBuffer!: Buffer;
    /** The GPU side of {@link customDataBuffer}, which `customData1` and `customData2` are views of. */
    private customDataGPUBuffer: Buffer | null = null;
    /** One particle's custom data, carried on to the frame, written to each of its vertices. */
    private readonly customScratch = new Float32Array(ParticleStore.CUSTOM_DATA_STRIDE);

    constructor(settings: VFXBatchSettings, scene: Scene, depth: DepthBinding | null = null) {
        super(settings, scene, depth);
        // For a trail batch `maxParticles` counts vertices, two per drawn point: the buffers are
        // the largest per-batch allocation in the library, so start small and let expandBuffers
        // grow to whatever the batch actually needs.
        this.maxParticles = this.initialCapacity;
        this.setupBuffers();
        this.rebuildMaterial();
    }

    /** @internal */
    setupBuffers(): void {
        this.mesh?.dispose();
        this.runSubMeshes.length = 0;
        this.mesh = new Mesh('trailBatch', this.scene);
        this.configureMesh();
        this.buildGeometryBuffers();
    }

    private buildGeometryBuffers(): void {
        // `maxParticles` vertices; a ribbon of n points is 2n vertices and 6(n - 1) indices.
        const vertices = this.maxParticles;
        this.positionBuffer = new Float32Array(vertices * 3);
        this.previousBuffer = new Float32Array(vertices * 3);
        this.nextBuffer = new Float32Array(vertices * 3);
        this.uvBuffer = new Float32Array(vertices * 2);
        this.uv1Buffer = this.usesUV1() ? new Float32Array(vertices * 2) : null;
        this.sideWidthBuffer = new Float32Array(vertices * 2);
        this.colorBuffer = new Float32Array(vertices * 4);
        this.customDataBuffer = surfaceReadsCustomData(this.settings)
            ? new Float32Array(vertices * ParticleStore.CUSTOM_DATA_STRIDE)
            : null;
        this.indexBuffer = new Uint32Array(vertices * 3);
        // Vertices come in pairs, one per side of the ribbon, so the side never
        // changes: written once here, and uploaded with the widths.
        for (let i = 0; i < this.sideWidthBuffer.length; i += 4) {
            this.sideWidthBuffer[i] = 1;
            this.sideWidthBuffer[i + 2] = -1;
        }

        // Initialize with full-capacity buffers (updatable) and a dummy triangle
        this.positionBuffer[0] = 0;
        this.positionBuffer[1] = 0;
        this.positionBuffer[2] = 0;
        this.positionBuffer[3] = 1;
        this.positionBuffer[4] = 0;
        this.positionBuffer[5] = 0;
        this.positionBuffer[6] = 0;
        this.positionBuffer[7] = 1;
        this.positionBuffer[8] = 0;
        this.positionBuffer[9] = 1;
        this.positionBuffer[10] = 1;
        this.positionBuffer[11] = 0;
        this.indexBuffer[0] = 0;
        this.indexBuffer[1] = 1;
        this.indexBuffer[2] = 2;
        this.indexBuffer[3] = 1;
        this.indexBuffer[4] = 3;
        this.indexBuffer[5] = 2;

        // Set standard vertex data with full buffer capacity (updatable)
        this.mesh.setVerticesData(VertexBuffer.PositionKind, this.positionBuffer, true);
        this.mesh.setVerticesData(VertexBuffer.UVKind, this.uvBuffer, true);
        if (this.uv1Buffer) {
            this.mesh.setVerticesData(VertexBuffer.UV2Kind, this.uv1Buffer, true);
        }
        this.mesh.setVerticesData(VertexBuffer.ColorKind, this.colorBuffer, true, 4);
        // The whole array, not just the dummy triangle: this call is what sizes
        // the GPU index buffer, and updateIndices later writes into it without
        // resizing it. Handing it six indices here left a 24 byte buffer that
        // every later frame overran — WebGL tolerated it, WebGPU rejects the
        // draw outright ("index range does not fit in index buffer size").
        // The vertex buffers above are already created at full capacity; this
        // was the one that was not.
        this.mesh.setIndices(this.indexBuffer, null, true);
        this.drawsNothing = false;
        if (this.mesh.subMeshes && this.mesh.subMeshes.length > 0) {
            // Until the first update, only the dummy triangle is real.
            this.mesh.subMeshes[0].indexCount = 6;
        }
        const engine = this.scene.getEngine();
        this.previousVB = new VertexBuffer(engine, this.previousBuffer, 'previous', true, false, 3, false);
        this.nextVB = new VertexBuffer(engine, this.nextBuffer, 'next', true, false, 3, false);
        this.sideWidthGPUBuffer = new Buffer(engine, this.sideWidthBuffer, true, 2, false, false);
        this.mesh.setVerticesBuffer(this.previousVB);
        this.mesh.setVerticesBuffer(this.nextVB);
        this.mesh.setVerticesBuffer(this.sideWidthGPUBuffer.createVertexBuffer('side', 0, 1));
        this.mesh.setVerticesBuffer(this.sideWidthGPUBuffer.createVertexBuffer('width', 1, 1));
        if (this.customDataBuffer) {
            const stride = ParticleStore.CUSTOM_DATA_STRIDE;
            this.customDataGPUBuffer = new Buffer(engine, this.customDataBuffer, true, stride, false, false);
            this.mesh.setVerticesBuffer(this.customDataGPUBuffer.createVertexBuffer('customData1', 0, 4));
            this.mesh.setVerticesBuffer(this.customDataGPUBuffer.createVertexBuffer('customData2', 4, 4));
        }

        // The bounds come from the ribbons each fill writes (configureMesh set
        // the placeholder); the sub meshes have to share them.
        if (this.mesh.subMeshes) {
            this.adoptMeshBounds();
        }
    }

    /** @internal */
    protected readonly initialCapacity = 1024;

    /** Grows the buffers to hold more than `target` vertices. @internal */
    expandBuffers(target: number): void {
        while (target >= this.maxParticles) {
            this.maxParticles *= 2;
        }
        this.resizeBuffers();
    }

    /** @internal */
    protected resizeBuffers(): void {
        // `Geometry.setVerticesBuffer` disposes the buffer it replaces; these custom attributes
        // are not in the geometry's map, so they are released here.
        this.previousVB?.dispose();
        this.nextVB?.dispose();
        this.disposeInterleavedBuffers();
        this.buildGeometryBuffers();
    }

    /** The interleaved buffers, which their views (in the mesh's geometry) do not own. */
    private disposeInterleavedBuffers(): void {
        this.sideWidthGPUBuffer?.dispose();
        this.customDataGPUBuffer?.dispose();
        this.customDataGPUBuffer = null;
    }

    /** @internal */
    rebuildMaterial(): void {
        this.unwatchLoads();
        this.rebuildOnColorSpaces();
        const imageProcessing = this.imageProcessing();
        const program = shaderProgram(this.settings, {
            depth: this.depth,
            envAtlasReady: false,
            meshUV2: false,
            imageProcessing,
        });
        const {defines, attributes, uniforms, samplers} = program;
        // Stable name: the trail shader source never varies, so registering it once
        // keeps Effect.ShadersStore bounded and lets Babylon reuse compiled effects.
        const shaderName = program.name;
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

        if (this.settings.texture) {
            mat.setTexture('map', this.settings.texture);
        }
        this.bindFog(mat);
        this.bindImageProcessing(mat, imageProcessing);
        this.bindSoft(mat);
        this.bindSurface(mat);
        mat.backFaceCulling = false;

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

        // A rebuild (a depth texture attached or removed) replaces the material and its bind
        // observers. Textures belong to the settings, so they stay.
        (this.mesh.material as ShaderMaterial | null)?.dispose(false, false);
        this.mesh.material = mat;
    }

    private vector2_ = new Vector3();
    private vector3_ = new Vector3();
    /** The parent frame {@link frameScale_} was last read from. */
    private frameMatrix_: Matrix4 | null = null;
    private frameScale_ = 1;
    private quaternion_ = new Quaternion();

    private readonly samples_ = new TrailSamples();
    private readonly curve_ = new TrailSamples();

    /**
     * The mean scale of a sub emitted particle's parent frame, as `objectScale` is the emitter's,
     * kept for the next trail, which often shares it.
     */
    private frameScale(frame: Matrix4): number {
        if (this.frameMatrix_ !== frame) {
            const e = frame.elements;
            this.frameMatrix_ = frame;
            this.frameScale_ =
                (Math.hypot(e[0], e[1], e[2]) + Math.hypot(e[4], e[5], e[6]) + Math.hypot(e[8], e[9], e[10])) / 3;
        }
        return this.frameScale_;
    }

    /** The scratch a trail's samples are gathered into, room for `count`. */
    private trailSamples(count: number): TrailSamples {
        return this.samples_.reserve(count);
    }

    /**
     * Shortens the last segment of a drawn ribbon to `keep` of its length, along the points already
     * drawn for it, so it stays a prefix of that same curve. Every channel follows.
     */
    private cutLastSegment(drawn: TrailSamples, count: number, perSegment: number, keep: number, swept: boolean): void {
        const first = count - 1 - perSegment;
        const scratch = this.cutScratch_.reserve(perSegment + 1);
        copyRange(scratch.position, 0, drawn.position, first * 3, count * 3);
        copyRange(scratch.side, 0, drawn.side, first * 3, count * 3);
        copyRange(scratch.size, 0, drawn.size, first, count);
        copyRange(scratch.color, 0, drawn.color, first * 4, count * 4);
        copyRange(scratch.distance, 0, drawn.distance, first, count);
        for (let j = 1; j <= perSegment; j++) {
            const at = keep * j;
            const i = Math.min(perSegment - 1, Math.floor(at));
            const t = at - i;
            const d = first + j;
            for (let c = 0; c < 3; c++) {
                drawn.position[d * 3 + c] = scratch.position[i * 3 + c] * (1 - t) + scratch.position[i * 3 + 3 + c] * t;
                if (swept) {
                    drawn.side[d * 3 + c] = scratch.side[i * 3 + c] * (1 - t) + scratch.side[i * 3 + 3 + c] * t;
                }
            }
            drawn.size[d] = scratch.size[i] * (1 - t) + scratch.size[i + 1] * t;
            drawn.distance[d] = scratch.distance[i] * (1 - t) + scratch.distance[i + 1] * t;
            for (let c = 0; c < 4; c++) {
                drawn.color[d * 4 + c] = scratch.color[i * 4 + c] * (1 - t) + scratch.color[i * 4 + 4 + c] * t;
            }
        }
    }

    private readonly cutScratch_ = new TrailSamples();
    private readonly lineOfSight = new LineOfSight();
    private readonly placed = new PointBox();

    /**
     * The curve through a trail's `count` samples, each segment drawn as
     * `steps + 1`: through the first `curved` (the recorded samples) a
     * centripetal cardinal spline (Catmull-Rom at tension 0, straight at 1),
     * the same through the sides of a swept trail with each side's length
     * eased between its ends'; past them (the live tip) a straight segment,
     * so the recorded part does not move as the tip does. Widths, colors and
     * distances are eased along. The curve passes through every sample, so
     * the trail keeps its shape and only loses its corners; centripetal
     * spacing keeps it from overshooting where samples lie unevenly apart.
     */
    private tessellate(
        samples: TrailSamples,
        curved: number,
        count: number,
        steps: number,
        tension: number,
        swept: boolean
    ): TrailSamples {
        const out = this.curve_.reserve((count - 1) * (steps + 1) + 1);
        const p = samples.position;
        const sd = samples.side;
        const op = out.position;
        const os = out.side;
        const tangent = 1 - tension;
        let k = 0;
        for (let i = 0; i + 1 < count; i++) {
            const a = i * 3;
            const b = a + 3;
            // Each end's tangent, as weights of the neighbouring differences
            // (Yuksel et al., parameterization of Catmull-Rom curves).
            let w1a = 0;
            let w1b = 0;
            let w1c = 0;
            let w2a = 0;
            let w2b = 0;
            let w2c = 0;
            let before = a;
            let after = b;
            if (i + 1 < curved) {
                before = (i > 0 ? i - 1 : i) * 3;
                after = (i + 2 < curved ? i + 2 : i + 1) * 3;
                const t12 = knot(p, a, b);
                if (t12 > 1e-6) {
                    const t01 = knot(p, before, a);
                    const t23 = knot(p, b, after);
                    w1c = tangent;
                    w2a = tangent;
                    if (t01 > 1e-6) {
                        w1a = (tangent * t12) / t01;
                        w1b = (-tangent * t12) / (t01 + t12);
                    }
                    if (t23 > 1e-6) {
                        w2b = (-tangent * t12) / (t12 + t23);
                        w2c = (tangent * t12) / t23;
                    }
                }
            }
            // m1 = w1a (A - Before) + w1b (B - Before) + w1c (B - A);
            // m2 = w2a (B - A) + w2b (After - A) + w2c (After - B).
            // With no tangents (the tip's segment, or tension 1) the curve is the straight segment
            // itself: walk it evenly, as the widths, colors and distances are, rather than easing.
            const straight = w1a === 0 && w1b === 0 && w1c === 0 && w2a === 0 && w2b === 0 && w2c === 0;
            const la = swept ? Math.sqrt(sd[a] * sd[a] + sd[a + 1] * sd[a + 1] + sd[a + 2] * sd[a + 2]) : 0;
            const lb = swept ? Math.sqrt(sd[b] * sd[b] + sd[b + 1] * sd[b + 1] + sd[b + 2] * sd[b + 2]) : 0;
            for (let step = 0; step <= steps; step++, k++) {
                const t = step / (steps + 1);
                const t2 = t * t;
                const t3 = t2 * t;
                const h00 = straight ? 1 - t : 2 * t3 - 3 * t2 + 1;
                const h10 = t3 - 2 * t2 + t;
                const h01 = straight ? t : -2 * t3 + 3 * t2;
                const h11 = t3 - t2;
                const o = k * 3;
                for (let c = 0; c < 3; c++) {
                    const A = p[a + c];
                    const B = p[b + c];
                    const m1 = w1a * (A - p[before + c]) + w1b * (B - p[before + c]) + w1c * (B - A);
                    const m2 = w2a * (B - A) + w2b * (p[after + c] - A) + w2c * (p[after + c] - B);
                    op[o + c] = h00 * A + h10 * m1 + h01 * B + h11 * m2;
                }
                if (swept) {
                    let x = 0;
                    let y = 0;
                    let z = 0;
                    for (let c = 0; c < 3; c++) {
                        const A = sd[a + c];
                        const B = sd[b + c];
                        const m1 = w1a * (A - sd[before + c]) + w1b * (B - sd[before + c]) + w1c * (B - A);
                        const m2 = w2a * (B - A) + w2b * (sd[after + c] - A) + w2c * (sd[after + c] - B);
                        const v = h00 * A + h10 * m1 + h01 * B + h11 * m2;
                        if (c === 0) x = v;
                        else if (c === 1) y = v;
                        else z = v;
                    }
                    // A side turning with the blade keeps its length on the way round.
                    let length = Math.sqrt(x * x + y * y + z * z);
                    if (length <= 1e-6 * Math.max(la, lb, 1e-6)) {
                        // Turned half round in one step: no way round to follow, so
                        // hold the nearer end's side rather than pinch to nothing.
                        const from = t < 0.5 ? a : b;
                        x = sd[from];
                        y = sd[from + 1];
                        z = sd[from + 2];
                        length = t < 0.5 ? la : lb;
                    }
                    const fit = length > 0 ? (la + (lb - la) * t) / length : 0;
                    os[o] = x * fit;
                    os[o + 1] = y * fit;
                    os[o + 2] = z * fit;
                }
                out.size[k] = samples.size[i] + (samples.size[i + 1] - samples.size[i]) * t;
                out.distance[k] = samples.distance[i] + (samples.distance[i + 1] - samples.distance[i]) * t;
                const ca = i * 4;
                const co = k * 4;
                for (let c = 0; c < 4; c++) {
                    out.color[co + c] = samples.color[ca + c] + (samples.color[ca + 4 + c] - samples.color[ca + c]) * t;
                }
            }
        }
        // The last sample, as it is.
        const last = (count - 1) * 3;
        const o = k * 3;
        for (let c = 0; c < 3; c++) {
            op[o + c] = p[last + c];
            os[o + c] = sd[last + c];
        }
        out.size[k] = samples.size[count - 1];
        out.distance[k] = samples.distance[count - 1];
        for (let c = 0; c < 4; c++) out.color[k * 4 + c] = samples.color[(count - 1) * 4 + c];
        return out;
    }

    /**
     * Writes a swept ribbon's vertex pair at `pi`: the sample at (x, y, z)
     * pushed `half` widths along its side (sx, sy, sz) one way for the first
     * vertex and the other way for the second.
     */
    private writeSweptPair(
        pi: number,
        x: number,
        y: number,
        z: number,
        sx: number,
        sy: number,
        sz: number,
        half: number
    ): void {
        const positions = this.positionBuffer;
        positions[pi] = x + sx * half;
        positions[pi + 1] = y + sy * half;
        positions[pi + 2] = z + sz * half;
        positions[pi + 3] = x - sx * half;
        positions[pi + 4] = y - sy * half;
        positions[pi + 5] = z - sz * half;
    }

    /**
     * Brings the emitter's world matrix up to date when its transform changed.
     *
     * Babylon only recomputes a world matrix once per render id, so a frame that
     * moves the emitter after that (or a step driven without rendering) would
     * draw the ribbon against the old one. Recomputing unconditionally every
     * frame costs a matrix compose per system; checking the transform cache
     * first makes a still emitter free.
     */
    private static ensureWorldMatrix(system: IParticleSystem): void {
        const emitter = system.emitter as {
            computeWorldMatrix?: (force: boolean) => void;
            isSynchronized?: () => boolean;
        };
        if (emitter.computeWorldMatrix && (!emitter.isSynchronized || !emitter.isSynchronized())) {
            emitter.computeWorldMatrix(true);
        }
    }

    /** @internal */
    update(): void {
        let index = 0;
        let triangles = 0;

        let particleCount = 0;
        const visibleSystems = this.systemsToFill();
        for (let s = 0; s < visibleSystems.length; s++) {
            const system = visibleSystems[s];
            const particles = system.particles;
            const tessellation = trailTessellation(system.rendererEmitterSettings as TrailSettings);
            for (let j = 0; j < system.particleNum; j++) {
                const historyCount = (particles[j] as TrailParticle).historyCount;
                if (historyCount === 0) {
                    continue;
                }
                // +1 reserves the live tip that frames between simulation
                // steps append ahead of the recorded head; a tessellated trail
                // draws each segment as several.
                particleCount += (historyCount * (tessellation + 1) + 1) * 2;
            }
        }
        this.fitBuffers(particleCount);

        const systemVertices = this.systemVertices;
        const systemTriangles = this.systemTriangles;
        // A frame matrix is rewritten in place as its parent particle moves on.
        this.frameMatrix_ = null;
        for (let s = 0; s < visibleSystems.length; s++) {
            const system = visibleSystems[s];
            const firstVertex = index;
            systemVertices[s] = index;
            systemTriangles[s] = triangles;
            TrailBatch.ensureWorldMatrix(system);
            const rotation = this.quaternion_;
            const translation = this.vector2_;
            const scale = this.vector3_;
            const emitterMatrix = system.emitter.matrixWorld;
            emitterMatrix.decompose(translation, rotation, scale);

            const particles = system.particles;
            const particleNum = system.particleNum;
            const uTileCount = this.settings.uTileCount;
            const vTileCount = this.settings.vTileCount;
            const tileWidth = 1 / uTileCount;
            const tileHeight = 1 / vTileCount;
            const systemWorldSpace = system.worldSpace;
            const objectScale = (Math.abs(scale.x) + Math.abs(scale.y) + Math.abs(scale.z)) / 3;
            // A ribbon's samples were recorded at past steps and stay where they
            // were. The particle itself has moved on since the step that wrote
            // the newest sample, so frames that run no step would freeze the
            // whole trail if that head were left behind. Moving the recorded
            // head forward to catch up stretches the last segment from one
            // step of travel to almost two, then snaps it back when the next
            // step lands — a rubber-band the eye reads as lost smoothness,
            // especially at 120Hz where every other frame is between steps.
            // Appending a live tip ahead of the recorded samples keeps the
            // body still and the tip moving without that pulse. A trail pinned
            // to the emitter's origin is driven by the emitter's transform
            // rather than by the particle's velocity, so it is left alone.
            const trailSettings = system.rendererEmitterSettings as TrailSettings;
            const uvFromHead = Boolean(trailSettings.uvFromHead);
            const uv1 = this.uv1Buffer;
            const colorFromParticle = Boolean(trailSettings.colorFromParticle);
            // Recorded samples already sit in world space; the live tip still comes
            // from the particle's own (local) position.
            const samplesInWorld = systemWorldSpace || Boolean(trailSettings.recordWorldSpace);
            // A swept trail spans each sample's recorded side instead of facing
            // the camera: its vertices are laid out here, and a zero width
            // keeps the shader from pushing them.
            const sideAxis = trailSettings.sideAxis;
            const residual = trailSettings.followLocalOrigin ? 0 : (system.simulationResidual ?? 0);
            // Measured from the step the particle just took, not from its
            // velocity: a trail pulled along by an orbit or by a plugin's own
            // behavior has motion no velocity term describes.
            const rawFraction = residual === 0 ? 0 : residual / (system.simulationStep ?? residual);
            // A few ten-thousandths of a step are float noise left in the accumulator, not time: a
            // tip there would sit on the head as a segment of no length.
            const stepFraction = Math.abs(rawFraction) < 1e-4 ? 0 : rawFraction;

            const tessellation = trailTessellation(trailSettings);
            const curveTension = trailCurveTension(trailSettings);
            const textureModeName = trailTextureMode(trailSettings);
            const textureMode =
                textureModeName === 'stretch'
                    ? TextureMode.Stretch
                    : textureModeName === 'tile'
                      ? TextureMode.Tile
                      : textureModeName === 'repeatPerSegment'
                        ? TextureMode.RepeatPerSegment
                        : TextureMode.DistributePerSegment;
            const textureScale = trailTextureScale(trailSettings);
            // With a minimum vertex distance the last recorded segment is not one step of travel.
            const samplesFollow = trailMinVertexDistance(trailSettings) > 0;

            const cameraOffset = (system as ParticleSystem).cameraOffset;
            const sight = cameraOffset && this.lineOfSight.look(this.scene) ? this.lineOfSight : undefined;
            const placed = sight !== undefined ? this.placed.clear() : undefined;

            for (let j = 0; j < particleNum; j++) {
                const particle = particles[j] as TrailParticle;
                const particleHistoryLength = particle.historyCount;
                if (particleHistoryLength === 0) {
                    continue;
                }
                const historyCapacity = particle.historyCapacity;
                const historyPositions = particle.historyPositions;
                const historySizes = particle.historySizes;
                const historyDistances = particle.historyDistances;
                const historySides = particle.historySides;
                const swept = sideAxis !== undefined && historySides.length >= historyCapacity * 3;
                // Every sample takes its color from one place: its own recorded slot, or
                // the particle's current row in the store.
                const colors = colorFromParticle ? particle.store.color : particle.historyColors;
                const particleColorIndex = particle.storeIndex * 4;
                // The same cell as the sprite shader, wrapped into the sheet the same way.
                const {column: col, row} = sheetCell(particle.uvTile, uTileCount, vTileCount);
                const particleMatrix = particle.parentMatrix as unknown as Matrix4 | undefined;
                const me = (particleMatrix ?? emitterMatrix).elements;
                // A local trail born in a parent particle's frame scales with that frame, as the
                // rest of a local trail scales with the emitter.
                const localScale = particleMatrix ? this.frameScale(particleMatrix) : objectScale;
                const widthScale = systemWorldSpace ? 1 : localScale;
                // Recorded distances are world lengths once the samples are.
                const distanceScale = samplesInWorld ? 1 : localScale;
                // A particle at the end of its life records nothing more (TrailParticle.update), so
                // its trail ends at the last sample: a tip would follow the particle on as a growing spike.
                const recording = particle.age < particle.life;
                // The display runs ahead of the last step: draw a tip that far past the head.
                const tipAhead = recording && stepFraction > 0;
                const sampleCount = particleHistoryLength + (tipAhead ? 1 : 0);
                const samples = this.trailSamples(sampleCount);

                // The recorded samples, oldest first, brought into world space once.
                let slot = particle.getHistoryIndex(0);
                for (let i = 0; i < particleHistoryLength; i++) {
                    const p = historyPositions;
                    samples.writePoint(i, p[slot * 3], p[slot * 3 + 1], p[slot * 3 + 2], samplesInWorld ? null : me);
                    if (swept) {
                        const s = historySides;
                        samples.writeSide(i, s[slot * 3], s[slot * 3 + 1], s[slot * 3 + 2], samplesInWorld ? null : me);
                    }
                    samples.size[i] = historySizes[slot];
                    samples.distance[i] = historyDistances[slot];
                    const ci = colorFromParticle ? particleColorIndex : slot * 4;
                    samples.writeColor(i, colors[ci], colors[ci + 1], colors[ci + 2], colors[ci + 3]);
                    slot = slot + 1 === historyCapacity ? 0 : slot + 1;
                }

                // Live tip: same place a sprite would be drawn this frame, past
                // the last recorded sample. The recorded ribbon stays put.
                if (tipAhead) {
                    const previousHead = particle.previousPosition;
                    const position = particle.position;
                    const tip = particleHistoryLength;
                    let tx = position.x + (position.x - previousHead.x) * stepFraction;
                    let ty = position.y + (position.y - previousHead.y) * stepFraction;
                    let tz = position.z + (position.z - previousHead.z) * stepFraction;
                    samples.writePoint(tip, tx, ty, tz, systemWorldSpace ? null : me);
                    // The tip's distance along the trail, measured in the space the samples are
                    // recorded in, as theirs are.
                    if (samplesInWorld && !systemWorldSpace) {
                        const w = 1 / (me[3] * tx + me[7] * ty + me[11] * tz + me[15]);
                        const wx = (me[0] * tx + me[4] * ty + me[8] * tz + me[12]) * w;
                        const wy = (me[1] * tx + me[5] * ty + me[9] * tz + me[13]) * w;
                        tz = (me[2] * tx + me[6] * ty + me[10] * tz + me[14]) * w;
                        tx = wx;
                        ty = wy;
                    }
                    const headSlot = particle.getHistoryIndex(particleHistoryLength - 1) * 3;
                    const hx = tx - historyPositions[headSlot];
                    const hy = ty - historyPositions[headSlot + 1];
                    const hz = tz - historyPositions[headSlot + 2];
                    samples.distance[tip] = samples.distance[tip - 1] + Math.sqrt(hx * hx + hy * hy + hz * hz);
                    if (swept) {
                        // The side as the emitter holds it now.
                        samples.writeSide(tip, sideAxis!.x, sideAxis!.y, sideAxis!.z, me);
                    }
                    // As wide as the recorded head, which WidthOverLength has already scaled.
                    samples.size[tip] = samples.size[tip - 1];
                    const tipColor = particle.color;
                    samples.writeColor(tip, tipColor.x, tipColor.y, tipColor.z, tipColor.w);
                }

                // Curved through the samples (see TrailSettings.tessellation),
                // or drawn through them as they are.
                const drawn =
                    tessellation > 0
                        ? this.tessellate(
                              samples,
                              particleHistoryLength,
                              sampleCount,
                              tessellation,
                              curveTension,
                              swept
                          )
                        : samples;
                const drawnCount = tessellation > 0 ? (sampleCount - 1) * (tessellation + 1) + 1 : sampleCount;
                const perSegment = tessellation + 1;
                // The last step ran ahead of the display: the head is drawn where it was at display
                // time, back along the drawn last segment, rather than a tip folding back over it.
                // Cut from the drawn curve, so the rest of the ribbon is the same as on any frame.
                const pullBack = recording && stepFraction < 0 && particleHistoryLength > 1;
                // How much of the last drawn segment is kept: all but the step's share that ran
                // ahead. The segment is one step of travel, unless the head has been following the
                // particle (minVertexDistance), when it is that step's share of its length.
                let keep = 1 + stepFraction;
                if (pullBack && samplesFollow) {
                    const dd = drawn.distance;
                    const segmentLength = dd[drawnCount - 1] - dd[drawnCount - 1 - perSegment];
                    if (segmentLength > 1e-9) {
                        const previousHead = particle.previousPosition;
                        const position = particle.position;
                        let sx = position.x - previousHead.x;
                        let sy = position.y - previousHead.y;
                        let sz = position.z - previousHead.z;
                        if (samplesInWorld && !systemWorldSpace) {
                            const wx = me[0] * sx + me[4] * sy + me[8] * sz;
                            const wy = me[1] * sx + me[5] * sy + me[9] * sz;
                            sz = me[2] * sx + me[6] * sy + me[10] * sz;
                            sx = wx;
                            sy = wy;
                        }
                        const stepTravel = Math.sqrt(sx * sx + sy * sy + sz * sz);
                        keep = 1 + stepFraction * Math.min(1, stepTravel / segmentLength);
                    }
                }
                if (pullBack) {
                    this.cutLastSegment(drawn, drawnCount, perSegment, keep, swept);
                }
                if (sight !== undefined) {
                    const distance = cameraOffset! * sight.scaleOf(particleMatrix ?? emitterMatrix);
                    if (swept) {
                        placed!.addWidths(drawn.position, drawn.side, drawn.size, drawnCount, Math.abs(distance));
                    } else {
                        placed!.add(drawn.position, 0, drawnCount, Math.abs(distance));
                    }
                    sight.pull(drawn.position, 0, drawnCount, distance);
                }
                // The per-segment texture modes span the ribbon in samples: the recorded ones, plus
                // the part of a step the tip runs ahead or the head was drawn back, so a sample's U
                // changes smoothly from frame to frame whichever way the residual falls. The others
                // read each point's distance along the trail, tile mode in world units.
                const spanFraction = tipAhead ? stepFraction : pullBack ? keep - 1 : 0;
                const spanSamples = particleHistoryLength - 1 + spanFraction;
                const invLength = 1 / Math.max(1e-3, spanSamples);
                const lastSegment = (sampleCount - 2) * perSegment;
                const dp = drawn.position;
                const dd = drawn.distance;
                const tailDistance = dd[0];
                const headDistance = dd[drawnCount - 1];
                // A ribbon that has not gone anywhere has no distance to stretch over: lay the
                // texture out per segment instead, which at least keeps its ends where they belong.
                const stretch = textureMode === TextureMode.Stretch && headDistance - tailDistance > 1e-6;
                const invSpanDistance = 1 / Math.max(1e-6, headDistance - tailDistance);
                // Tile mode: U in repeats of the texture along the trail, anchored where the particle
                // was born, less the whole repeats behind the tail so U stays small (a texture that
                // wraps cannot tell) however far the particle has travelled.
                const tileScale = distanceScale * textureScale;
                const tileOffset = Math.floor(tailDistance * tileScale);
                const vTop = (vTileCount - row - 1) * tileHeight;
                const vBottom = (vTileCount - row) * tileHeight;
                const customData = this.customDataBuffer;
                if (customData) {
                    this.particleCustomData(system.store, particle.storeIndex, stepFraction);
                }

                for (let k = 0; k < drawnCount; k++, index += 2) {
                    const o = k * 3;
                    const prev = k > 0 ? o - 3 : o;
                    const next = k + 1 < drawnCount ? o + 3 : o;
                    const x = dp[o];
                    const y = dp[o + 1];
                    const z = dp[o + 2];
                    const size = drawn.size[k];

                    const pi = index * 3;
                    if (swept) {
                        const ds = drawn.side;
                        this.writeSweptPair(pi, x, y, z, ds[o], ds[o + 1], ds[o + 2], size * 0.5);
                        // A zero width keeps the shader from pushing the pair.
                        this.sideWidthBuffer[index * 2 + 1] = 0;
                        this.sideWidthBuffer[index * 2 + 3] = 0;
                    } else {
                        this.positionBuffer[pi] = x;
                        this.positionBuffer[pi + 1] = y;
                        this.positionBuffer[pi + 2] = z;
                        this.positionBuffer[pi + 3] = x;
                        this.positionBuffer[pi + 4] = y;
                        this.positionBuffer[pi + 5] = z;
                        this.sideWidthBuffer[index * 2 + 1] = size * widthScale;
                        this.sideWidthBuffer[index * 2 + 3] = size * widthScale;
                    }

                    this.previousBuffer[pi] = dp[prev];
                    this.previousBuffer[pi + 1] = dp[prev + 1];
                    this.previousBuffer[pi + 2] = dp[prev + 2];
                    this.previousBuffer[pi + 3] = dp[prev];
                    this.previousBuffer[pi + 4] = dp[prev + 1];
                    this.previousBuffer[pi + 5] = dp[prev + 2];

                    this.nextBuffer[pi] = dp[next];
                    this.nextBuffer[pi + 1] = dp[next + 1];
                    this.nextBuffer[pi + 2] = dp[next + 2];
                    this.nextBuffer[pi + 3] = dp[next];
                    this.nextBuffer[pi + 4] = dp[next + 1];
                    this.nextBuffer[pi + 5] = dp[next + 2];

                    const ui = index * 2;
                    let u1: number;
                    if (stretch) {
                        const along = (dd[k] - tailDistance) * invSpanDistance;
                        u1 = (uvFromHead ? 1 - along : along) * textureScale;
                    } else if (textureMode === TextureMode.Tile) {
                        // A sample's U holds while it lives; from the particle back with uvFromHead.
                        u1 = uvFromHead ? (headDistance - dd[k]) * tileScale : dd[k] * tileScale - tileOffset;
                    } else {
                        // Where this point sits along the ribbon, in samples.
                        let at = k / perSegment;
                        if (k > lastSegment && (tipAhead || pullBack)) {
                            const into = (k - lastSegment) / perSegment;
                            at = tipAhead
                                ? particleHistoryLength - 1 + stepFraction * into
                                : particleHistoryLength - 2 + keep * into;
                        }
                        if (textureMode !== TextureMode.RepeatPerSegment) {
                            const along = Math.min(1, at * invLength);
                            u1 = (uvFromHead ? 1 - along : along) * textureScale;
                        } else {
                            u1 = (uvFromHead ? spanSamples - at : at) * textureScale;
                        }
                    }
                    const u = (u1 + col) * tileWidth;
                    this.uvBuffer[ui] = u;
                    this.uvBuffer[ui + 1] = vTop;
                    this.uvBuffer[ui + 2] = u;
                    this.uvBuffer[ui + 3] = vBottom;
                    if (uv1) {
                        uv1[ui] = u1;
                        uv1[ui + 1] = 0;
                        uv1[ui + 2] = u1;
                        uv1[ui + 3] = 1;
                    }

                    const dc = drawn.color;
                    const c = k * 4;
                    const cci = index * 4;
                    this.colorBuffer[cci] = dc[c];
                    this.colorBuffer[cci + 1] = dc[c + 1];
                    this.colorBuffer[cci + 2] = dc[c + 2];
                    this.colorBuffer[cci + 3] = dc[c + 3];
                    this.colorBuffer[cci + 4] = dc[c];
                    this.colorBuffer[cci + 5] = dc[c + 1];
                    this.colorBuffer[cci + 6] = dc[c + 2];
                    this.colorBuffer[cci + 7] = dc[c + 3];
                    if (customData) {
                        const custom = this.customScratch;
                        const stride = ParticleStore.CUSTOM_DATA_STRIDE;
                        customData.set(custom, index * stride);
                        customData.set(custom, (index + 1) * stride);
                    }

                    if (k + 1 < drawnCount) {
                        this.indexBuffer[triangles * 3] = index;
                        this.indexBuffer[triangles * 3 + 1] = index + 1;
                        this.indexBuffer[triangles * 3 + 2] = index + 2;
                        triangles++;
                        this.indexBuffer[triangles * 3] = index + 2;
                        this.indexBuffer[triangles * 3 + 1] = index + 1;
                        this.indexBuffer[triangles * 3 + 2] = index + 3;
                        triangles++;
                    }
                }
            }
            const tint = (system as ParticleSystem).tint;
            if (tint !== undefined) {
                // As SpriteBatch does: the system's tint over its ribbons' vertices.
                const colors = this.colorBuffer;
                for (let o = firstVertex * 4, end = index * 4; o < end; o += 4) {
                    colors[o] *= tint.r;
                    colors[o + 1] *= tint.g;
                    colors[o + 2] *= tint.b;
                    colors[o + 3] *= tint.a;
                }
            }
            const followsEmitter = !samplesInWorld && !(system as ParticleSystem)._ownFrames;
            this.measureSystemBounds(system as ParticleSystem, firstVertex, index, followsEmitter, placed);
        }
        systemVertices[visibleSystems.length] = index;
        systemTriangles[visibleSystems.length] = triangles;
        systemVertices.length = systemTriangles.length = visibleSystems.length + 1;

        this.refreshBoundingInfo();
        this.uploadGeometry(index, triangles);
    }

    /**
     * Records a system's world bounds from the ribbon vertices just written for
     * it, padded by the widest ribbon. The store only holds each trail's head,
     * so this is where a trail's extent is known. `followsEmitter`: the samples
     * are kept in the emitter's space, so the ribbon moves with it, and so do the
     * bounds until the next measurement (one that culling skips). `placed`: where the
     * ribbon is, when its vertices are drawn away from there, as the system is sorted by it.
     */
    private measureSystemBounds(
        system: ParticleSystem,
        fromVertex: number,
        toVertex: number,
        followsEmitter: boolean,
        placed: PointBox | undefined
    ): void {
        if (toVertex <= fromVertex || typeof system.setWorldBounds !== 'function') {
            return;
        }
        // Both of each pair: a swept ribbon's edges lie apart, a facing one's coincide.
        const {min, max, reach} = placed ?? this.placed.clear().add(this.positionBuffer, fromVertex, toVertex, 0);
        const widths = this.sideWidthBuffer;
        let maxWidth = 0;
        for (let v = fromVertex; v < toVertex; v += 2) {
            const w = widths[v * 2 + 1];
            if (w > maxWidth) maxWidth = w;
        }
        system.setWorldBounds(min.x, min.y, min.z, max.x, max.y, max.z, maxWidth + reach, followsEmitter);
    }

    /**
     * Uploads the vertex data written by `update` and resizes the sub mesh.
     *
     * Split out of `update` on purpose: the Babylon mesh/sub-mesh plumbing here
     * runs a handful of times per frame, and folding it into the per-vertex loop
     * costs that loop its optimised code.
     */
    private uploadGeometry(index: number, triangles: number): void {
        const geometry = this.mesh.geometry;
        const indexBuffer = geometry?.getIndexBuffer();
        if (index > 0 && triangles > 0) {
            // Upload only the vertices written this frame, to the next whole chunk; the buffers are
            // sized for the high-water mark of every system in the batch.
            this.mesh.updateVerticesData(
                VertexBuffer.PositionKind,
                this.uploadViews.position.of(this.positionBuffer, index * 3)
            );
            this.mesh.updateVerticesData(VertexBuffer.UVKind, this.uploadViews.uv.of(this.uvBuffer, index * 2));
            if (this.uv1Buffer) {
                this.mesh.updateVerticesData(VertexBuffer.UV2Kind, this.uploadViews.uv1.of(this.uv1Buffer, index * 2));
            }
            // Straight to the GPU buffer. Going through `mesh.updateIndices` with a
            // range whose length changes every frame makes Babylon copy the
            // indices, rebuild the sub mesh and recompute its bounds from the
            // whole position buffer, all of which this batch then undoes.
            if (indexBuffer) {
                this.scene
                    .getEngine()
                    .updateDynamicIndexBuffer(
                        indexBuffer,
                        this.uploadViews.index.of(this.indexBuffer, triangles * 3),
                        0
                    );
            }
            this.previousVB.update(this.uploadViews.previous.of(this.previousBuffer, index * 3));
            this.nextVB.update(this.uploadViews.next.of(this.nextBuffer, index * 3));
            this.sideWidthGPUBuffer.update(this.uploadViews.sideWidth.of(this.sideWidthBuffer, index * 2));
            if (this.customDataGPUBuffer && this.customDataBuffer) {
                this.customDataGPUBuffer.update(
                    this.uploadViews.customData.of(this.customDataBuffer, index * ParticleStore.CUSTOM_DATA_STRIDE)
                );
            }

            const colorVB = this.mesh.getVertexBuffer(VertexBuffer.ColorKind);
            if (colorVB) colorVB.update(this.uploadViews.color.of(this.colorBuffer, index * 4));

            this.drawRuns();
            this.drawsNothing = false;
            this.drawsWhile(true);
        } else if (this.mesh.subMeshes && this.mesh.subMeshes.length > 0) {
            // Nothing to draw. Leaving the count at zero still submits the draw,
            // and WebGPU complains about it once per frame for as long as the
            // batch stays empty — which, for a looping effect, is every gap
            // between passes. Disabling the mesh instead costs a frame coming
            // back, the flicker the sprite batch already works around.
            //
            // So draw a triangle whose corners are all the same vertex: it is a
            // legal draw that rasterises nothing, whatever stale geometry is
            // still in the buffers. Only written on the way into empty, not on
            // every empty frame.
            if (!this.drawsNothing) {
                this.indexBuffer.fill(0, 0, 6);
                if (indexBuffer) {
                    this.scene
                        .getEngine()
                        .updateDynamicIndexBuffer(indexBuffer, this.uploadViews.index.of(this.indexBuffer, 6), 0);
                }
                this.drawsNothing = true;
            }
            const subMesh = this.runSubMesh(0);
            subMesh.verticesStart = 0;
            subMesh.verticesCount = 1;
            subMesh.indexStart = 0;
            subMesh.indexCount = 6;
            clearDrawOrder(subMesh);
            const subMeshes = this.mesh.subMeshes;
            subMeshes.length = 0;
            subMeshes.push(subMesh);
            this.drawsWhile(false);
        }
    }

    /**
     * Draws each run of the filled systems that has triangles (see `runCount`) with a sub mesh
     * over its indices, with the run's bounds and its place in the renderer's order.
     */
    private drawRuns(): void {
        const subMeshes = this.mesh.subMeshes;
        subMeshes.length = 0;
        const vertices = this.systemVertices;
        const triangles = this.systemTriangles;
        let fromSystem = 0;
        for (let r = 0; r < this.runCount; r++) {
            const toSystem = this.runEnds[r];
            const runFrom = fromSystem;
            fromSystem = toSystem;
            const firstTriangle = triangles[runFrom];
            const endTriangle = triangles[toSystem];
            if (endTriangle === firstTriangle) {
                continue;
            }
            const subMesh = this.runSubMesh(subMeshes.length);
            subMesh.verticesStart = vertices[runFrom];
            subMesh.verticesCount = vertices[toSystem] - vertices[runFrom];
            subMesh.indexStart = firstTriangle * 3;
            subMesh.indexCount = (endTriangle - firstTriangle) * 3;
            const info = subMesh.getBoundingInfo();
            if (this.measureSystems(runFrom, toSystem) === 'measured') {
                this.writeBounds(info);
            } else {
                const meshInfo = this.mesh.getBoundingInfo();
                info.reConstruct(meshInfo.minimum, meshInfo.maximum);
            }
            const key = this.runKeys[r];
            if (Number.isNaN(key)) {
                clearDrawOrder(subMesh);
            } else {
                setDrawOrder(subMesh, key, this.runSequences[r]);
            }
            subMeshes.push(subMesh);
            this.askForPrograms(subMesh);
        }
    }

    /**
     * Has `subMesh` ask for the programs it lacks, one for each camera's pass: it loses them all as
     * the index buffer grows. A draw asks too, but not in a scene that froze its active meshes
     * (`Scene.freezeActiveMeshes`, the Aggressive performance priority), where the ribbons would be
     * gone for good.
     */
    private askForPrograms(subMesh: SubMesh): void {
        const {mesh, scene} = this;
        const engine = scene.getEngine();
        const pass = engine.currentRenderPassId;
        const cameras = scene.activeCameras?.length ? scene.activeCameras : null;
        for (let c = cameras ? cameras.length - 1 : 0; c >= 0; c--) {
            const camera = cameras ? cameras[c] : scene.activeCamera;
            engine.currentRenderPassId = camera?.outputRenderTarget?.renderPassId ?? camera?.renderPassId ?? pass;
            if (!subMesh.effect) {
                mesh.material?.isReadyForSubMesh(mesh, subMesh, false);
            }
        }
        engine.currentRenderPassId = pass;
    }

    /** The `index`th run's sub mesh, made the first time, with bounds of its own. */
    private runSubMesh(index: number): SubMesh {
        let subMesh = this.runSubMeshes[index];
        if (subMesh === undefined) {
            subMesh = new SubMesh(0, 0, 1, 0, 6, this.mesh, undefined, false, false);
            subMesh.setBoundingInfo(new BoundingInfo(BVector3.Zero(), BVector3.Zero()));
            this.runSubMeshes[index] = subMesh;
        }
        return subMesh;
    }

    /**
     * Points every sub mesh at the mesh's own bounds.
     *
     * Updating indices rebuilds the sub meshes, and a fresh one computes its
     * bounds from the vertex data — which this batch keeps deliberately stale
     * beyond the range it draws. Transparent sorting reads those bounds every
     * frame, so they have to be replaced again after every index update, not
     * only when the geometry is built.
     */
    private adoptMeshBounds(): void {
        const meshBoundingInfo = this.mesh.getBoundingInfo();
        for (const subMesh of this.mesh.subMeshes) {
            subMesh.setBoundingInfo(meshBoundingInfo);
        }
    }

    /**
     * Writes the custom data of the particle in `row` of `store` to {@link customScratch}, carried
     * on by `fraction` of the step as its colour is, or zero when the system keeps none.
     */
    private particleCustomData(store: ParticleStore | undefined, row: number, fraction: number): void {
        const out = this.customScratch;
        const current = store?.customData;
        if (current === undefined || current.length === 0) {
            out.fill(0);
            return;
        }
        const previous = store!.previousCustomData;
        const stride = ParticleStore.CUSTOM_DATA_STRIDE;
        for (let i = 0, o = row * stride; i < stride; i++, o++) {
            out[i] = current[o] + (current[o] - previous[o]) * fraction;
        }
    }

    /** @internal */
    dispose(): void {
        if (this.mesh.material) {
            this.mesh.material.dispose();
        }
        super.dispose();
        this.disposeInterleavedBuffers();
    }
}
