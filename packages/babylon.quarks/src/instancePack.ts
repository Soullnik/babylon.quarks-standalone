import {Buffer} from '@babylonjs/core/Buffers/buffer';
import type {DataBuffer} from '@babylonjs/core/Buffers/dataBuffer';
import type {Mesh} from '@babylonjs/core/Meshes/mesh';
import {copyRange, PrefixViews} from './prefixViews';

/** A view of an interleaved instance attribute: its vertex buffer kind, offset and size, in floats. */
export type InstanceView = readonly [kind: string, offset: number, size: number];

/**
 * An instance attribute of a sprite batch: its vertex buffer kind and floats per instance, and,
 * for one that interleaves several, the views the shader reads it through.
 */
export type InstanceAttribute = readonly [kind: string, size: number, views?: readonly InstanceView[]];

/** A mesh instance's stretch: its three columns, interleaved. */
export const STRETCH_ATTRIBUTE: InstanceAttribute = [
    'stretch',
    9,
    [
        ['stretchX', 0, 3],
        ['stretchY', 3, 3],
        ['stretchZ', 6, 3],
    ],
];

/** A particle's custom data, its two streams interleaved, read as `customData1` and `customData2`. */
export const CUSTOM_DATA_ATTRIBUTE: InstanceAttribute = [
    'customData',
    8,
    [
        ['customData1', 0, 4],
        ['customData2', 4, 4],
    ],
];

/**
 * The instances of one draw on the GPU, their attributes interleaved in a single vertex buffer: the
 * batch writes them that way, and each frame the draw's go up in one upload, where a buffer per
 * attribute took one each (five to eight a draw). The attributes are views of that buffer, so the
 * shader reads them as before, and WebGPU binds one buffer for all of them. The buffer grows and is
 * kept until the batch resizes, so a draw made every frame reallocates nothing; a buffer that moved
 * would rebuild the mesh's vertex bindings.
 * @internal
 */
export class InstancePack {
    /** Instances copied out of the middle of a batch, for a draw of those alone; see {@link uploadFrom}. */
    private part?: Float32Array;
    /** What was last uploaded. */
    private uploaded?: Float32Array;
    private buffer?: Buffer;
    private readonly views = new PrefixViews();
    private capacity = 0;
    private layout: readonly InstanceAttribute[] = [];
    private stride = 0;

    /** @param mesh - The mesh whose instances these are. */
    constructor(readonly mesh: Mesh) {}

    /** Smallest capacity a pack starts with, in instances. */
    private static readonly MIN_CAPACITY = 64;

    /**
     * Uploads the first `count` instances of `source`, interleaved by `layout`. The caller sets how
     * many the mesh draws.
     */
    upload(source: Float32Array, layout: readonly InstanceAttribute[], count: number): void {
        this.reserve(count, layout);
        this.send(source, count);
    }

    /** The same for `count` instances of `source` from `first` on. */
    uploadFrom(source: Float32Array, layout: readonly InstanceAttribute[], first: number, count: number): void {
        this.reserve(count, layout);
        const {stride} = this;
        const part = (this.part ??= new Float32Array(this.capacity * stride));
        copyRange(part, 0, source, first * stride, (first + count) * stride);
        this.send(part, count);
    }

    private send(instances: Float32Array, count: number): void {
        this.uploaded = this.views.of(instances, count * this.stride);
        this.buffer!.update(this.uploaded);
    }

    /**
     * Grows the buffer to hold `count` instances, doubling, and lays it out by `layout`: the
     * mesh has every attribute bound from then on, before it draws anything.
     */
    reserve(count: number, layout: readonly InstanceAttribute[]): void {
        if (count <= this.capacity && layout === this.layout) {
            return;
        }
        this.build(Math.max(InstancePack.capacityFor(count), this.capacity), layout);
    }

    /**
     * Lays the buffer out by `layout` at the capacity `count` instances take, smaller as well as
     * larger: the batch fits its pack when it resizes, so the memory a burst took goes back.
     */
    fit(count: number, layout: readonly InstanceAttribute[]): void {
        const capacity = InstancePack.capacityFor(count);
        if (capacity !== this.capacity || layout !== this.layout) {
            this.build(capacity, layout);
        }
    }

    /** The smallest capacity, `MIN_CAPACITY` doubled, that holds `count` instances. */
    private static capacityFor(count: number): number {
        let capacity = InstancePack.MIN_CAPACITY;
        while (capacity < count) {
            capacity *= 2;
        }
        return capacity;
    }

    private build(capacity: number, layout: readonly InstanceAttribute[], held?: Float32Array): void {
        const stride = instanceStride(layout);
        this.capacity = capacity;
        this.layout = layout;
        this.stride = stride;
        this.part = undefined;
        // The views do not own the buffer they read, so the one replaced goes here.
        this.buffer?.dispose();
        const instances = new Float32Array(capacity * stride);
        if (held !== undefined) {
            instances.set(held);
        }
        this.uploaded = held;
        this.buffer = bindInstances(this.mesh, instances, layout);
    }

    /**
     * Lays the buffer out again at its capacity, for a context that came back: Babylon remade it
     * from the last upload, a view of its start too short for a fuller draw.
     */
    restore(): void {
        if (this.buffer) {
            this.build(this.capacity, this.layout, this.uploaded);
        }
    }

    /** Lets go of the buffer; the mesh's views of it go with the mesh. */
    dispose(): void {
        this.buffer?.dispose();
        this.buffer = undefined;
        this.part = this.uploaded = undefined;
        this.capacity = 0;
        this.layout = [];
    }
}

/** Writes `count` numbers of `source` into `target` from `base` on, `stride` apart. */
export function spread1(target: Float32Array, base: number, stride: number, source: Float32Array, count: number): void {
    for (let i = 0, t = base; i < count; i++, t += stride) {
        target[t] = source[i];
    }
}

/** The same for `count` times three numbers. */
export function spread3(target: Float32Array, base: number, stride: number, source: Float32Array, count: number): void {
    for (let i = 0, o = 0, t = base; i < count; i++, o += 3, t += stride) {
        target[t] = source[o];
        target[t + 1] = source[o + 1];
        target[t + 2] = source[o + 2];
    }
}

/** The same for `count` times four numbers. */
export function spread4(target: Float32Array, base: number, stride: number, source: Float32Array, count: number): void {
    for (let i = 0, o = 0, t = base; i < count; i++, o += 4, t += stride) {
        target[t] = source[o];
        target[t + 1] = source[o + 1];
        target[t + 2] = source[o + 2];
        target[t + 3] = source[o + 3];
    }
}

/** Floats an instance of `layout` takes. */
export function instanceStride(layout: readonly InstanceAttribute[]): number {
    return layout.reduce((sum, [, size]) => sum + size, 0);
}

/**
 * Has `mesh` read its instances from `source`, laid out by `layout`: an array, which the returned
 * buffer uploads, or a buffer already on the GPU, which it only looks into.
 */
export function bindInstances(
    mesh: Mesh,
    source: Float32Array | DataBuffer,
    layout: readonly InstanceAttribute[]
): Buffer {
    const buffer = new Buffer(mesh.getEngine(), source, true, instanceStride(layout), false, true);
    let offset = 0;
    for (const [kind, size, views] of layout) {
        for (const [viewKind, viewOffset, viewSize] of views ?? [[kind, 0, size]]) {
            mesh.setVerticesBuffer(buffer.createVertexBuffer(viewKind, offset + viewOffset, viewSize));
        }
        offset += size;
    }
    return buffer;
}

/** Whether two instance layouts lay out the same attributes alike. */
export function sameLayout(a: readonly InstanceAttribute[], b: readonly InstanceAttribute[]): boolean {
    if (a.length !== b.length) {
        return false;
    }
    for (let i = 0; i < a.length; i++) {
        if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1]) {
            return false;
        }
    }
    return true;
}
