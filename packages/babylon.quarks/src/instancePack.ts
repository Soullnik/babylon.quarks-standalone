import {Buffer} from '@babylonjs/core/Buffers/buffer';
import type {DataBuffer} from '@babylonjs/core/Buffers/dataBuffer';
import type {Mesh} from '@babylonjs/core/Meshes/mesh';
import {PrefixViews} from './prefixViews';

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
 * The instance attributes of one draw, interleaved in a single vertex buffer: the batch fills an
 * array per attribute, and each frame the draw's instances are packed from them and go up in one
 * upload, where a buffer per attribute took one each (five to eight a draw). The attributes are
 * views of that buffer, so the shader reads them as before, and WebGPU binds one buffer for all
 * of them. The buffer grows and is kept until the batch resizes, so a draw made every frame
 * reallocates nothing; a buffer that moved would rebuild the mesh's vertex bindings.
 * @internal
 */
export class InstancePack {
    private array = new Float32Array(0);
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
     * Packs `count` instances from `first` of each of `sources` (one array per attribute of
     * `layout`, in its order) into the buffer from its start and uploads them. The caller sets
     * how many the mesh draws.
     */
    write(
        sources: ReadonlyArray<Float32Array | undefined>,
        layout: readonly InstanceAttribute[],
        first: number,
        count: number
    ): void {
        this.reserve(count, layout);
        const target = this.array;
        const stride = this.stride;
        let offset = 0;
        for (let a = 0; a < layout.length; a++) {
            const size = layout[a][1];
            pack(target, stride, offset, sources[a]!, size, first, count);
            offset += size;
        }
        this.buffer!.update(this.views.of(target, count * stride));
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

    private build(capacity: number, layout: readonly InstanceAttribute[]): void {
        const stride = instanceStride(layout);
        this.capacity = capacity;
        this.layout = layout;
        this.stride = stride;
        this.array = new Float32Array(capacity * stride);
        // The views do not own the buffer they read, so the one replaced goes here.
        this.buffer?.dispose();
        this.buffer = bindInstances(this.mesh, this.array, layout);
    }

    /**
     * Lays the buffer out again at its capacity, for a context that came back: Babylon remade it
     * from the last upload, a view of its start too short for a fuller draw.
     */
    restore(): void {
        if (this.buffer) {
            this.build(this.capacity, this.layout);
        }
    }

    /** Lets go of the buffer; the mesh's views of it go with the mesh. */
    dispose(): void {
        this.buffer?.dispose();
        this.buffer = undefined;
        this.array = new Float32Array(0);
        this.capacity = 0;
        this.layout = [];
    }
}

/**
 * Copies `count` instances of `size` floats from `first` of `source` into `target`, each at
 * `offset` within its `stride`.
 */
function pack(
    target: Float32Array,
    stride: number,
    offset: number,
    source: Float32Array,
    size: number,
    first: number,
    count: number
): void {
    let from = first * size;
    let to = offset;
    switch (size) {
        case 1:
            for (let i = 0; i < count; i++, to += stride) {
                target[to] = source[from++];
            }
            return;
        case 3:
            for (let i = 0; i < count; i++, to += stride, from += 3) {
                target[to] = source[from];
                target[to + 1] = source[from + 1];
                target[to + 2] = source[from + 2];
            }
            return;
        case 4:
            for (let i = 0; i < count; i++, to += stride, from += 4) {
                target[to] = source[from];
                target[to + 1] = source[from + 1];
                target[to + 2] = source[from + 2];
                target[to + 3] = source[from + 3];
            }
            return;
        default:
            for (let i = 0; i < count; i++, to += stride) {
                for (let c = 0; c < size; c++) {
                    target[to + c] = source[from++];
                }
            }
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
