import {endBirth} from './functions/rolls';
import {QuaternionView, Vector3View, Vector4View} from './math';

/**
 * The views of one column's rows, which the particles in those rows hand out as their vectors. Made
 * in the order of the rows, up to the last one asked for, and then kept: a view never leaves its row.
 */
class RowViews<View extends Vector3View | Vector4View | QuaternionView> {
    private readonly views: View[] = [];

    /** @param offset - Where in a row of `width` values the view starts. */
    constructor(
        private readonly Type: new (data: Float32Array, offset: number) => View,
        private data: Float32Array,
        private readonly width: number,
        private readonly offset = 0
    ) {}

    at(row: number): View {
        return row < this.views.length ? this.views[row] : this.make(row);
    }

    private make(row: number): View {
        const {views, width} = this;
        for (let i = views.length; i <= row; i++) {
            views.push(new this.Type(this.data, i * width + this.offset));
        }
        return views[row];
    }

    /** Has the views show `data`, when the column was replaced by it. */
    bind(data: Float32Array): void {
        if (data !== this.data) {
            this.data = data;
            for (const view of this.views) {
                view.data = data;
            }
        }
    }
}

/**
 * Column storage for the vector-valued particle attributes.
 *
 * @internal The simulation's columns. Not part of the 1.x contract: a behavior uses {@link Particle}.
 *
 * The three-component and four-component fields of a particle used to be six
 * separate objects per particle, so walking a system meant chasing pointers
 * across the heap. Here each attribute is one flat `Float32Array` shared by
 * every particle in a system, and a particle hands out views of its own row. The
 * numbers a simulation step touches are then contiguous and prefetchable, while
 * `particle.position.x` keeps working exactly as before.
 *
 * Scalar attributes (age, life, rotation, …) stay as plain properties on the
 * particle: a monomorphic own property is already a single load, so moving them
 * here would add an indirection rather than remove one.
 */
export class ParticleStore {
    /** Stands for a column that is not kept; a kept one of a store without rows is another empty array. */
    private static readonly EMPTY = new Float32Array(0);
    /** Rows a store made without any takes with its first particle. */
    private static readonly FIRST_ROWS = 16;

    /** Number of particle rows the arrays can hold. */
    capacity: number;

    /** Position, 3 per row. */
    position: Float32Array;
    /**
     * Where each particle was when the current simulation step began.
     *
     * The step is fixed while frames are not, so a frame is usually drawn some
     * way past the last step. The renderer closes that gap by continuing the
     * motion the last step produced — and the only way to know that motion for
     * every kind of behavior, not just the ones that move a particle by its
     * velocity, is to have kept where it started.
     */
    previousPosition: Float32Array;
    /**
     * Size and colour at the start of the current step, for the same reason as
     * {@link previousPosition}. These are read off a curve at `age / life`
     * rather than integrated, and at the lifetimes an explosion uses — a fifth
     * of a second, a dozen steps in total — a whole step of fade lands on one
     * frame and none on the next.
     */
    previousSize: Float32Array;
    /**
     * Colour at the start of the current step, 4 per row; see {@link ParticleStore.previousSize}.
     */
    previousColor: Float32Array;
    /**
     * Velocity at the start of the current step. A stretched billboard's shape
     * is its velocity — the streak points along it and is as long as it — so a
     * velocity that only changes on steps makes the sprite's outline pop at the
     * step rate even while its position moves smoothly.
     *
     * Empty until {@link keepPreviousVelocity} asks for it, because only that
     * one render mode reads it and an unused column is not free: it sits
     * between the columns that are hot and costs them their locality.
     */
    previousVelocity: Float32Array = ParticleStore.EMPTY;
    /**
     * The velocity of the motion a behavior gives a particle by moving its position directly
     * rather than through its velocity, this step, 3 per row: Unity's `animatedVelocity`, which
     * Velocity over Lifetime writes. A stretched billboard is drawn along the velocity plus this,
     * as Unity draws it along `totalVelocity`.
     *
     * Empty until {@link keepAnimatedVelocity} asks for it; the system zeroes it at the start of
     * each step and the behaviors add to it.
     */
    animatedVelocity: Float32Array = ParticleStore.EMPTY;
    /**
     * {@link animatedVelocity} as the previous step left it, 3 per row, kept with it: the renderer
     * carries a stretched billboard's shape on between steps from the two, as it does the
     * velocity's from {@link previousVelocity}.
     */
    previousAnimatedVelocity: Float32Array = ParticleStore.EMPTY;
    /** Velocity, 3 per row. */
    velocity: Float32Array;
    /** Size, 3 per row. */
    size: Float32Array;
    /** Size the particle was born with, 3 per row. */
    startSize: Float32Array;
    /** Colour, linear RGBA, 4 per row. */
    color: Float32Array;
    /** Colour the particle was born with, 4 per row. */
    startColor: Float32Array;
    /**
     * age, life and speedModifier interleaved, {@link SCALAR_STRIDE} per row.
     *
     * Double precision, unlike the vector columns: age accumulates `+= delta`
     * for the particle's whole life and is compared against life to decide
     * death, so rounding it to float32 shifts when particles die and makes
     * tightly balanced emitters flicker.
     */
    scalars: Float64Array;
    /**
     * Scalars the renderer uploads and the behaviors write, one per row, so a
     * batch copies them as ranges instead of visiting every particle object:
     * sprite rotation angle and its rate, texture tile, mirroring bits and the
     * speed the particle was born with. A mesh particle keeps its quaternion
     * rotation on the particle; its `rotation` row here is then unused.
     */
    rotation: Float32Array;
    /** Sprite rotation rate in radians per second, one per row. */
    angularVelocity: Float32Array;
    /** Texture tile (sprite sheet frame), one per row. */
    uvTile: Float32Array;
    /** Speed the particle was born with, one per row. */
    startSpeed: Float32Array;
    /** Bit 1 mirrors along U, bit 2 along V. */
    flip: Uint8Array;
    /** 1 where the behaviors have been told of the particle's death, see `Behavior.particleDied`. @internal */
    told: Uint8Array;
    /**
     * Quaternion rotation and one step's quaternion turn, 4 per row, for
     * particles that rotate by quaternion (mesh render mode). Empty until
     * {@link ensureQuaternionColumns} is asked for them, so systems of
     * billboards do not pay for columns they never read.
     */
    rotationQuaternion: Float32Array = ParticleStore.EMPTY;
    /** One step's quaternion turn, 4 per row; see {@link ParticleStore.rotationQuaternion}. */
    angularVelocityQuaternion: Float32Array = ParticleStore.EMPTY;
    /**
     * The particle's two custom data streams, Unity's `Custom1` and `Custom2`, {@link CUSTOM_DATA_STRIDE}
     * per row: `custom1.xyzw` then `custom2.xyzw`. Filled by the `CustomData` behavior (or any
     * behavior through `particle.customData1` / `customData2`) and read by a renderer whose material
     * binds them. Empty until {@link keepCustomData} is asked for it, so a system that never touches
     * custom data pays nothing.
     */
    customData: Float32Array = ParticleStore.EMPTY;
    /**
     * {@link customData} at the start of the current step, kept with it, for the same reason as
     * {@link previousColor}: the values are read off curves at the step's end, and the renderer
     * carries them on between steps.
     */
    previousCustomData: Float32Array = ParticleStore.EMPTY;

    /**
     * Numeric copy of each particle's generator memory, {@link memoryStride}
     * values per row. The spawn path calls every generator's `startGen` in a
     * fixed order, so a given slot holds the same generator's sample for every
     * particle, which lets a compiled behavior pass read a particle's random
     * sample from a column instead of through its `memory` array. Slots that
     * hold something other than a number, or were not rolled for the particle,
     * are NaN here; readers then fall back to the array. Empty until
     * {@link recordMemory} sees the first spawn.
     */
    memory: Float64Array = new Float64Array(0);
    /** Values per row in {@link ParticleStore.memory}. */
    memoryStride = 0;

    /** Values per row in {@link scalars}. */
    static readonly SCALAR_STRIDE = 3;
    /** Offsets within a {@link scalars} row. */
    static readonly AGE = 0;
    /** Offset of the lifetime in a {@link ParticleStore.scalars} row. */
    static readonly LIFE = 1;
    /** Offset of the speed modifier in a {@link ParticleStore.scalars} row. */
    static readonly SPEED_MODIFIER = 2;
    /** Values per row in {@link customData}: two `vec4` streams. */
    static readonly CUSTOM_DATA_STRIDE = 8;

    // A column and what it held a step before lie one after the other in a buffer, which these view
    // whole: `copyWithin` then copies the one to the other at once, some ten times as fast as a loop,
    // and without the view of a part of the column that `set` needs for every copy.
    private positions: Float32Array;
    private sizes: Float32Array | null = null;
    private colors: Float32Array | null = null;
    private velocities: Float32Array | null = null;
    private animatedVelocities: Float32Array | null = null;
    private customDatas: Float32Array | null = null;

    /** What a particle's vectors are, by its row: see {@link RowViews}. @internal */
    readonly views;

    /** @param capacity - Rows to start with; 0 takes no memory until the first particle. */
    constructor(capacity = 64) {
        this.capacity = Math.max(0, capacity);
        this.positions = new Float32Array(this.capacity * 6);
        this.position = firstHalf(this.positions);
        this.previousPosition = secondHalf(this.positions);
        this.velocity = new Float32Array(this.capacity * 3);
        this.size = this.previousSize = new Float32Array(this.capacity * 3);
        this.startSize = new Float32Array(this.capacity * 3);
        this.color = this.previousColor = new Float32Array(this.capacity * 4);
        this.startColor = new Float32Array(this.capacity * 4);
        this.scalars = new Float64Array(this.capacity * ParticleStore.SCALAR_STRIDE);
        this.rotation = new Float32Array(this.capacity);
        this.angularVelocity = new Float32Array(this.capacity);
        this.uvTile = new Float32Array(this.capacity);
        this.startSpeed = new Float32Array(this.capacity);
        this.flip = new Uint8Array(this.capacity);
        this.told = new Uint8Array(this.capacity);
        const none = ParticleStore.EMPTY;
        this.views = {
            position: new RowViews(Vector3View, this.position, 3),
            previousPosition: new RowViews(Vector3View, this.previousPosition, 3),
            velocity: new RowViews(Vector3View, this.velocity, 3),
            previousVelocity: new RowViews(Vector3View, none, 3),
            animatedVelocity: new RowViews(Vector3View, none, 3),
            size: new RowViews(Vector3View, this.size, 3),
            startSize: new RowViews(Vector3View, this.startSize, 3),
            color: new RowViews(Vector4View, this.color, 4),
            startColor: new RowViews(Vector4View, this.startColor, 4),
            rotationQuaternion: new RowViews(QuaternionView, none, 4),
            angularVelocityQuaternion: new RowViews(QuaternionView, none, 4),
            customData1: new RowViews(Vector4View, none, ParticleStore.CUSTOM_DATA_STRIDE),
            customData2: new RowViews(Vector4View, none, ParticleStore.CUSTOM_DATA_STRIDE, 4),
        };
    }

    /** Points the views of the rows at the columns again, after any was replaced. */
    private bindViews(): void {
        const {views} = this;
        views.customData1.bind(this.customData);
        views.customData2.bind(this.customData);
        for (const name of VIEWED) {
            views[name].bind(this[name]);
        }
    }

    /**
     * Grows the arrays so `count` rows fit, preserving the existing contents.
     *
     * @param count - Number of rows that must be addressable.
     * @returns `true` when the arrays were replaced.
     */
    ensureCapacity(count: number): boolean {
        if (count <= this.capacity) {
            return false;
        }
        let capacity = this.capacity || ParticleStore.FIRST_ROWS;
        while (capacity < count) {
            capacity *= 2;
        }
        this.positions = pairOf(this.position, this.previousPosition, capacity * 3);
        this.position = firstHalf(this.positions);
        this.previousPosition = secondHalf(this.positions);
        if (this.velocities !== null) {
            this.velocities = pairOf(this.velocity, this.previousVelocity, capacity * 3);
            this.velocity = firstHalf(this.velocities);
            this.previousVelocity = secondHalf(this.velocities);
        } else {
            this.velocity = ParticleStore.grow(this.velocity, capacity * 3);
        }
        if (this.animatedVelocities !== null) {
            this.animatedVelocities = pairOf(this.animatedVelocity, this.previousAnimatedVelocity, capacity * 3);
            this.animatedVelocity = firstHalf(this.animatedVelocities);
            this.previousAnimatedVelocity = secondHalf(this.animatedVelocities);
        }
        if (this.rotationQuaternion !== ParticleStore.EMPTY) {
            const previousLength = this.rotationQuaternion.length;
            this.rotationQuaternion = ParticleStore.grow(this.rotationQuaternion, capacity * 4);
            this.angularVelocityQuaternion = ParticleStore.grow(this.angularVelocityQuaternion, capacity * 4);
            for (let i = previousLength + 3; i < capacity * 4; i += 4) {
                this.rotationQuaternion[i] = 1;
                this.angularVelocityQuaternion[i] = 1;
            }
        }
        if (this.customDatas !== null) {
            const length = capacity * ParticleStore.CUSTOM_DATA_STRIDE;
            this.customDatas = pairOf(this.customData, this.previousCustomData, length);
            this.customData = firstHalf(this.customDatas);
            this.previousCustomData = secondHalf(this.customDatas);
        }
        this.startSize = ParticleStore.grow(this.startSize, capacity * 3);
        if (this.previousSize === this.size) {
            this.sizes = null;
            this.size = this.previousSize = ParticleStore.grow(this.size, capacity * 3);
        } else {
            this.sizes = pairOf(this.size, this.previousSize, capacity * 3);
            this.size = firstHalf(this.sizes);
            this.previousSize = secondHalf(this.sizes);
        }
        if (this.previousColor === this.color) {
            this.colors = null;
            this.color = this.previousColor = ParticleStore.grow(this.color, capacity * 4);
        } else {
            this.colors = pairOf(this.color, this.previousColor, capacity * 4);
            this.color = firstHalf(this.colors);
            this.previousColor = secondHalf(this.colors);
        }
        this.startColor = ParticleStore.grow(this.startColor, capacity * 4);
        this.scalars = ParticleStore.growDouble(this.scalars, capacity * ParticleStore.SCALAR_STRIDE);
        if (this.memoryStride > 0) {
            const grown = new Float64Array(capacity * this.memoryStride);
            grown.fill(NaN);
            grown.set(this.memory);
            this.memory = grown;
        }
        this.rotation = ParticleStore.grow(this.rotation, capacity);
        this.angularVelocity = ParticleStore.grow(this.angularVelocity, capacity);
        this.uvTile = ParticleStore.grow(this.uvTile, capacity);
        this.startSpeed = ParticleStore.grow(this.startSpeed, capacity);
        this.flip = ParticleStore.growBytes(this.flip, capacity);
        this.told = ParticleStore.growBytes(this.told, capacity);
        this.capacity = capacity;
        this.bindViews();
        return true;
    }

    /**
     * Starts keeping {@link previousVelocity}. Harmless to call every step;
     * returns true on the call that allocated, which replaces it and {@link velocity}.
     */
    keepPreviousVelocity(): boolean {
        if (this.velocities !== null) {
            return false;
        }
        this.velocities = pairOf(this.velocity, ParticleStore.EMPTY, this.capacity * 3);
        this.velocity = firstHalf(this.velocities);
        this.previousVelocity = secondHalf(this.velocities);
        this.bindViews();
        return true;
    }

    /**
     * Starts keeping {@link animatedVelocity} and {@link previousAnimatedVelocity}. Harmless to
     * call every step; returns true on the call that allocated.
     */
    keepAnimatedVelocity(): boolean {
        if (this.animatedVelocities !== null) {
            return false;
        }
        this.animatedVelocities = new Float32Array(this.capacity * 6);
        this.animatedVelocity = firstHalf(this.animatedVelocities);
        this.previousAnimatedVelocity = secondHalf(this.animatedVelocities);
        this.bindViews();
        return true;
    }

    /**
     * Starts keeping {@link customData} and {@link previousCustomData}, every row zero. Harmless to
     * call every step; returns true on the call that allocated.
     */
    keepCustomData(): boolean {
        if (this.customDatas !== null) {
            return false;
        }
        this.customDatas = new Float32Array(this.capacity * ParticleStore.CUSTOM_DATA_STRIDE * 2);
        this.customData = firstHalf(this.customDatas);
        this.previousCustomData = secondHalf(this.customDatas);
        this.bindViews();
        return true;
    }

    /**
     * Mirrors a particle's generator memory into the {@link ParticleStore.memory | memory} column,
     * widening the column when this spawn used more slots than any before it. Called when the
     * particle is spawned, which ends its birth: a generator that has not rolled into its memory by
     * now never will. Called again when the memory's slots were moved.
     */
    recordMemory(row: number, memory: ReadonlyArray<unknown>): void {
        endBirth(memory);
        const slots = memory.length;
        let stride = this.memoryStride;
        if (slots > stride || this.memory.length < this.capacity * stride) {
            stride = Math.max(stride, slots);
            const widened = new Float64Array(this.capacity * stride);
            widened.fill(NaN);
            const previousStride = this.memoryStride;
            const previous = this.memory;
            const rows = previousStride > 0 ? previous.length / previousStride : 0;
            for (let r = 0, from = 0, to = 0; r < rows; r++, from += previousStride, to += stride) {
                for (let j = 0; j < previousStride; j++) {
                    widened[to + j] = previous[from + j];
                }
            }
            this.memory = widened;
            this.memoryStride = stride;
        }
        const base = row * stride;
        for (let j = 0; j < stride; j++) {
            const value = j < slots ? memory[j] : undefined;
            this.memory[base + j] = typeof value === 'number' ? value : NaN;
        }
    }

    /**
     * Whether {@link previousSize} is a snapshot of its own or an alias of
     * {@link size}. A system whose behaviors never change a particle's size
     * after birth has nothing to carry between steps for it, and aliasing the
     * two saves the copy a step would otherwise make; readers that interpolate
     * from previous to current then get the current value unchanged.
     *
     * Returns true when it replaced {@link size}.
     */
    useSizeSnapshot(enabled: boolean): boolean {
        if (!enabled) {
            this.previousSize = this.size;
            return false;
        }
        if (this.previousSize !== this.size) {
            return false;
        }
        const replaces = this.sizes === null;
        const sizes = (this.sizes ??= pairOf(this.size, this.size, this.size.length));
        if (replaces) {
            this.size = firstHalf(sizes);
            this.bindViews();
        } else {
            sizes.copyWithin(this.size.length, 0);
        }
        this.previousSize = secondHalf(sizes);
        return replaces;
    }

    /** The same for {@link previousColor} and {@link color}, see {@link useSizeSnapshot}. */
    useColorSnapshot(enabled: boolean): boolean {
        if (!enabled) {
            this.previousColor = this.color;
            return false;
        }
        if (this.previousColor !== this.color) {
            return false;
        }
        const replaces = this.colors === null;
        const colors = (this.colors ??= pairOf(this.color, this.color, this.color.length));
        if (replaces) {
            this.color = firstHalf(colors);
            this.bindViews();
        } else {
            colors.copyWithin(this.color.length, 0);
        }
        this.previousColor = secondHalf(colors);
        return replaces;
    }

    /**
     * Copies what rows `[0, count)` hold now to the columns of the step before: the position always,
     * the size and the colour where they have a snapshot of their own, and the rest while it is kept.
     * @internal
     */
    snapshot(count: number): void {
        keep(this.positions, count * 3);
        if (this.previousSize !== this.size) {
            keep(this.sizes!, count * 3);
        }
        if (this.previousColor !== this.color) {
            keep(this.colors!, count * 4);
        }
        if (this.velocities !== null) {
            keep(this.velocities, count * 3);
        }
        if (this.animatedVelocities !== null) {
            keep(this.animatedVelocities, count * 3);
        }
        if (this.customDatas !== null) {
            keep(this.customDatas, count * ParticleStore.CUSTOM_DATA_STRIDE);
        }
    }

    /**
     * Allocates the quaternion columns. Returns true on the call that did.
     */
    ensureQuaternionColumns(): boolean {
        if (this.rotationQuaternion !== ParticleStore.EMPTY) {
            return false;
        }
        this.rotationQuaternion = new Float32Array(this.capacity * 4);
        this.angularVelocityQuaternion = new Float32Array(this.capacity * 4);
        // Identity, so a row read before its particle writes it draws unturned.
        for (let i = 3; i < this.rotationQuaternion.length; i += 4) {
            this.rotationQuaternion[i] = 1;
            this.angularVelocityQuaternion[i] = 1;
        }
        this.bindViews();
        return true;
    }

    /** Starts keeping the columns `source` keeps. */
    keepColumnsOf(source: ParticleStore): void {
        if (source.previousVelocity !== ParticleStore.EMPTY) {
            this.keepPreviousVelocity();
        }
        if (source.animatedVelocity !== ParticleStore.EMPTY) {
            this.keepAnimatedVelocity();
        }
        if (source.rotationQuaternion !== ParticleStore.EMPTY) {
            this.ensureQuaternionColumns();
        }
        if (source.customData !== ParticleStore.EMPTY) {
            this.keepCustomData();
        }
        if (source.previousSize !== source.size) {
            this.useSizeSnapshot(true);
        }
        if (source.previousColor !== source.color) {
            this.useColorSnapshot(true);
        }
    }

    /**
     * Copies row `from` of `source`, whose columns this store keeps too (see {@link keepColumnsOf}),
     * to row `to`, but for the {@link memory}, which {@link recordMemory} takes from the particle.
     */
    copyRow(source: ParticleStore, from: number, to: number): void {
        const copy = (column: Float32Array | Float64Array | Uint8Array, of: typeof column, width: number): void => {
            if (of.length > 0) {
                for (let i = 0; i < width; i++) {
                    column[to * width + i] = of[from * width + i];
                }
            }
        };
        copy(this.position, source.position, 3);
        copy(this.previousPosition, source.previousPosition, 3);
        copy(this.previousSize, source.previousSize, 3);
        copy(this.previousColor, source.previousColor, 4);
        copy(this.previousVelocity, source.previousVelocity, 3);
        copy(this.animatedVelocity, source.animatedVelocity, 3);
        copy(this.previousAnimatedVelocity, source.previousAnimatedVelocity, 3);
        copy(this.velocity, source.velocity, 3);
        // After what they may stand in for, see `useSizeSnapshot`.
        copy(this.size, source.size, 3);
        copy(this.color, source.color, 4);
        copy(this.startSize, source.startSize, 3);
        copy(this.startColor, source.startColor, 4);
        copy(this.rotationQuaternion, source.rotationQuaternion, 4);
        copy(this.angularVelocityQuaternion, source.angularVelocityQuaternion, 4);
        copy(this.customData, source.customData, ParticleStore.CUSTOM_DATA_STRIDE);
        copy(this.previousCustomData, source.previousCustomData, ParticleStore.CUSTOM_DATA_STRIDE);
        copy(this.scalars, source.scalars, ParticleStore.SCALAR_STRIDE);
        copy(this.rotation, source.rotation, 1);
        copy(this.angularVelocity, source.angularVelocity, 1);
        copy(this.uvTile, source.uvTile, 1);
        copy(this.startSpeed, source.startSpeed, 1);
        copy(this.flip, source.flip, 1);
        copy(this.told, source.told, 1);
    }

    /** Swaps every column's rows `a` and `b`. */
    swapRows(a: number, b: number): void {
        if (a === b) {
            return;
        }
        const a3 = a * 3;
        const b3 = b * 3;
        ParticleStore.swap3(this.position, a3, b3);
        ParticleStore.swap3(this.previousPosition, a3, b3);
        if (this.previousSize !== this.size) {
            ParticleStore.swap3(this.previousSize, a3, b3);
        }
        if (this.previousVelocity.length > 0) {
            ParticleStore.swap3(this.previousVelocity, a3, b3);
        }
        if (this.animatedVelocity.length > 0) {
            ParticleStore.swap3(this.animatedVelocity, a3, b3);
            ParticleStore.swap3(this.previousAnimatedVelocity, a3, b3);
        }
        ParticleStore.swap3(this.velocity, a3, b3);
        ParticleStore.swap3(this.size, a3, b3);
        ParticleStore.swap3(this.startSize, a3, b3);
        const a4 = a * 4;
        const b4 = b * 4;
        ParticleStore.swap4(this.color, a4, b4);
        if (this.previousColor !== this.color) {
            ParticleStore.swap4(this.previousColor, a4, b4);
        }
        ParticleStore.swap4(this.startColor, a4, b4);
        if (this.rotationQuaternion.length > 0) {
            ParticleStore.swap4(this.rotationQuaternion, a4, b4);
            ParticleStore.swap4(this.angularVelocityQuaternion, a4, b4);
        }
        if (this.customData.length > 0) {
            const a8 = a * ParticleStore.CUSTOM_DATA_STRIDE;
            const b8 = b * ParticleStore.CUSTOM_DATA_STRIDE;
            ParticleStore.swap4(this.customData, a8, b8);
            ParticleStore.swap4(this.customData, a8 + 4, b8 + 4);
            ParticleStore.swap4(this.previousCustomData, a8, b8);
            ParticleStore.swap4(this.previousCustomData, a8 + 4, b8 + 4);
        }
        ParticleStore.swap3(this.scalars, a * ParticleStore.SCALAR_STRIDE, b * ParticleStore.SCALAR_STRIDE);
        const stride = this.memoryStride;
        if (stride > 0) {
            const memory = this.memory;
            for (let j = 0, ma = a * stride, mb = b * stride; j < stride; j++, ma++, mb++) {
                const temp = memory[ma];
                memory[ma] = memory[mb];
                memory[mb] = temp;
            }
        }
        ParticleStore.swap1(this.rotation, a, b);
        ParticleStore.swap1(this.angularVelocity, a, b);
        ParticleStore.swap1(this.uvTile, a, b);
        ParticleStore.swap1(this.startSpeed, a, b);
        ParticleStore.swap1(this.flip, a, b);
        ParticleStore.swap1(this.told, a, b);
    }

    private static swap1(data: Float32Array | Uint8Array, a: number, b: number): void {
        const temp = data[a];
        data[a] = data[b];
        data[b] = temp;
    }

    private static growBytes(source: Uint8Array, length: number): Uint8Array {
        const grown = new Uint8Array(length);
        grown.set(source);
        return grown;
    }

    private static growDouble(source: Float64Array, length: number): Float64Array {
        const grown = new Float64Array(length);
        grown.set(source);
        return grown;
    }

    private static swap3(data: Float32Array | Float64Array, a: number, b: number): void {
        let temp = data[a];
        data[a] = data[b];
        data[b] = temp;
        temp = data[a + 1];
        data[a + 1] = data[b + 1];
        data[b + 1] = temp;
        temp = data[a + 2];
        data[a + 2] = data[b + 2];
        data[b + 2] = temp;
    }

    private static swap4(data: Float32Array, a: number, b: number): void {
        ParticleStore.swap3(data, a, b);
        const temp = data[a + 3];
        data[a + 3] = data[b + 3];
        data[b + 3] = temp;
    }

    private static grow(source: Float32Array, length: number): Float32Array {
        const grown = new Float32Array(length);
        grown.set(source);
        return grown;
    }
}

/** The columns whose rows are viewed whole. */
const VIEWED = [
    'position',
    'previousPosition',
    'velocity',
    'previousVelocity',
    'animatedVelocity',
    'size',
    'startSize',
    'color',
    'startColor',
    'rotationQuaternion',
    'angularVelocityQuaternion',
] as const;

/** The column of a pair, see `ParticleStore.positions`. */
function firstHalf(pair: Float32Array): Float32Array {
    return pair.subarray(0, pair.length / 2);
}

/** What the column of a pair held a step before. */
function secondHalf(pair: Float32Array): Float32Array {
    return pair.subarray(pair.length / 2);
}

/** A pair of `length` values each that starts with those of `current` and `previous`. */
function pairOf(current: Float32Array, previous: Float32Array, length: number): Float32Array {
    const pair = new Float32Array(length * 2);
    pair.set(current);
    pair.set(previous, length);
    return pair;
}

/** Copies the first `length` values of a pair's column to what it held a step before. */
function keep(pair: Float32Array, length: number): void {
    const half = pair.length / 2;
    if (length > SHORT_COPY) {
        pair.copyWithin(half, 0, length);
        return;
    }
    for (let o = 0; o < length; o++) {
        pair[half + o] = pair[o];
    }
}

/** Values a loop copies as fast as the call of `copyWithin` does: a small system has no more. */
const SHORT_COPY = 32;
