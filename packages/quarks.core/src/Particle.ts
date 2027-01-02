import {GeneratorMemory} from './functions';
import {resetBirth} from './functions/rolls';
import {EmissionState, ParticlePlay} from './IParticleSystem';
import {Matrix4, Quaternion, Vector3, Vector4} from './math';
import {ParticleStore} from './ParticleStore';

/**
 * The state every particle has, whatever kind: where it is, how it moves, how it looks and how old
 * it is.
 */
export interface IParticle {
    /**
     * Position of the particle.
     * @type {Vector3}
     */
    position: Vector3;
    /**
     * Velocity of the particle.
     * @type {Vector3}
     */
    velocity: Vector3;
    /**
     * Age of the particle.
     * @type {number}
     */
    age: number;
    /**
     * Life duration of the particle.
     * @type {number}
     */
    life: number;
    /**
     * Size of the particle.
     * @type {Vector3}
     */
    size: Vector3;
    /**
     * Rotation of the particle.
     * @type {number | Quaternion}
     */
    rotation?: number | Quaternion;
    /**
     * UV tile index.
     * @type {number}
     */
    uvTile: number;
    /**
     * Color of the particle.
     * @type {Vector4}
     */
    color: Vector4;
    /**
     * the memory of the particle.
     */
    memory: GeneratorMemory;
    /**
     * Indicates if the particle has died.
     * @type {boolean}
     */
    get died(): boolean;
}

/**
 * A particle the simulation core spawns and updates: an {@link IParticle} that can be reset for
 * reuse.
 */
export interface Particle extends IParticle {
    /**
     * Where the particle was when the current simulation step began, when the
     * implementation keeps it. A renderer draws between fixed steps and uses
     * this to continue the motion the last step produced, whatever produced it.
     * @type {Vector3}
     */
    previousPosition?: Vector3;
    /**
     * Velocity at the start of the current step, when the implementation keeps
     * it. A stretched billboard is drawn from its velocity, so a renderer needs
     * this to keep the sprite's shape moving between steps as its position does.
     * @type {Vector3}
     */
    previousVelocity?: Vector3;
    /**
     * The velocity of the motion a behavior gave the particle this step by moving its position
     * directly (Unity's `animatedVelocity`, which Velocity over Lifetime writes), when the
     * implementation keeps it: only while a renderer draws from it. A behavior that moves the
     * position adds the velocity of that move here; a stretched billboard is drawn along the
     * velocity plus this.
     * @type {Vector3 | undefined}
     */
    animatedVelocity?: Vector3;
    /**
     * How fast the particle is turning, as the behavior that turns it last left
     * it: a rate in radians per second for a particle that rotates by an angle,
     * or one simulation step's turn for one that rotates by quaternion.
     *
     * Written by the turning behaviors and read by the renderer, which draws
     * between simulation steps and has no other way to continue the turn.
     * @type {number | Quaternion}
     */
    angularVelocity?: number | Quaternion;
    /**
     * The axis, in the particle's own axes, that a number rotation turns a mesh particle about:
     * its start rotation and `RotationOverLife`'s turn (Unity's `axisOfRotation`). Unset or
     * null is +Z. A unit vector; the spawner sets it per particle when the system asks for it.
     */
    rotationAxis?: Vector3 | null;
    /**
     * The particle's first custom data stream, Unity's `Custom1`: four numbers a behavior writes
     * (the `CustomData` behavior, or any custom one) and a material reads where it binds a layer's
     * parameter to them, as Unity's custom vertex streams and Unreal's Dynamic Parameter do. Each
     * starts at zero when the particle is born. The system keeps the column only once something
     * reads this, so a particle that never touches it costs nothing; implementations that keep no
     * custom data leave it undefined.
     * @type {Vector4 | undefined}
     */
    readonly customData1?: Vector4;
    /** The second custom data stream, Unity's `Custom2`; see {@link Particle.customData1}. */
    readonly customData2?: Vector4;
    /**
     * Speed modifier of the particle.
     * @type {number}
     */
    speedModifier: number;
    /**
     * Emission state of the particle.
     * @type {EmissionState}
     */
    emissionState?: EmissionState;
    /**
     * The frame it was emitted in, when that is its own and not the emitter's: that of the parent
     * particle, for a sub emission, or where the play it was emitted for stands, see {@link play}. In
     * a local-space system the particle lives there, so this takes its position into the world:
     * `position.clone().applyMatrix4(parentMatrix ?? system.emitter.matrixWorld)`.
     * @type {Matrix4}
     */
    parentMatrix?: Matrix4;
    /**
     * What the particle was emitted for, when one system emits for several plays of an effect at
     * once, until it dies; a sub emission hands its parent's on.
     */
    play?: ParticlePlay;
    /**
     * Initial speed of the particle.
     * @type {number}
     */
    startSpeed: number;
    /**
     * Initial color of the particle.
     * @type {Vector4}
     */
    startColor: Vector4;
    /**
     * Initial size of the particle.
     * @type {Vector3}
     */
    startSize: Vector3;
    /**
     * Counts the particles this object has held, when the implementation reuses particle objects:
     * the system bumps it at every spawn. Something that keeps a reference to a particle, such as
     * a sub emission following its parent, compares it to tell the particle it saw from a later
     * one that took over the same object.
     * @type {number}
     */
    serial?: number;

    /**
     * Clears the per-particle state (generator memory, a trail's history) before the particle is
     * reused.
     */
    reset(): void;
}

/**
 * Particle implementation for node-based particle systems.
 *
 * @internal The simulation's particle objects. A behavior uses {@link Particle}.
 */
export class NodeParticle implements IParticle {
    /**
     * Position of the particle.
     * @type {Vector3}
     */
    position: Vector3 = new Vector3();
    /**
     * Velocity of the particle.
     * @type {Vector3}
     */
    velocity: Vector3 = new Vector3();
    /**
     * Age of the particle.
     * @type {number}
     */
    age = 0;
    /**
     * Life duration of the particle.
     * @type {number}
     */
    life = 1;
    /**
     * Size of the particle.
     * @type {Vector3}
     */
    size: Vector3 = new Vector3();
    /**
     * Angular velocity of the particle.
     * @type {number | Quaternion}
     */
    angularVelocity?: number | Quaternion;
    /**
     * Rotation of the particle.
     * @type {number | Quaternion}
     */
    rotation: number | Quaternion = 0;
    /**
     * Color of the particle.
     * @type {Vector4}
     */
    color: Vector4 = new Vector4(1, 1, 1, 1);
    /**
     * UV tile index.
     * @type {number}
     */
    uvTile = 0;

    /**
     * Indicates if the particle has died.
     * @type {boolean}
     */
    get died() {
        return this.age >= this.life;
    }

    /**
     * Resets the particle properties to initial values.
     */
    reset() {
        this.memory.length = 0;
        resetBirth(this.memory);
        this.position.set(0, 0, 0);
        this.velocity.set(0, 0, 0);
        this.age = 0;
        this.life = 1;
        this.size.set(1, 1, 1);
        this.rotation = 0;
        this.color.set(1, 1, 1, 1);
        this.uvTile = 0;
    }

    memory = [];
}

/**
 * What the particles of a system have in common: a row of a {@link ParticleStore}, and the values
 * in it as properties. Its vectors are views that belong to the row and not to the particle: one that
 * moves to another row takes those of that row. So a system that goes through its particles finds the
 * views in order, however often deaths have mixed the particles up.
 *
 * @internal The simulation's particle objects. A behavior uses {@link Particle}.
 */
export abstract class StoreParticle {
    /** Column storage backing this particle's attributes. */
    store: ParticleStore;
    /** Row this particle occupies in {@link store}. */
    storeIndex: number;
    /**
     * Position of the particle.
     * @type {Vector3}
     */
    position!: Vector3;
    /**
     * Velocity of the particle.
     * @type {Vector3}
     */
    velocity!: Vector3;
    /**
     * Size of the particle.
     * @type {Vector3}
     */
    size!: Vector3;
    /**
     * Color of the particle.
     * @type {Vector4}
     */
    color!: Vector4;
    /**
     * Initial size of the particle.
     * @type {Vector3}
     */
    startSize!: Vector3;
    /**
     * Initial color of the particle.
     * @type {Vector4}
     */
    startColor!: Vector4;
    /** What the generators rolled for this particle. */
    memory = [];
    /**
     * Parent matrix for transformation.
     * @type {Matrix4}
     */
    parentMatrix?: Matrix4;
    /** See {@link Particle.play}. */
    play?: ParticlePlay;
    /** See {@link Particle.serial}. */
    serial?: number;

    /**
     * @param store - Column storage to bind to. A private single-row store is
     * created when omitted, so a standalone `new SpriteParticle()` still works.
     * @param storeIndex - Row this particle owns.
     */
    constructor(store: ParticleStore = new ParticleStore(1), storeIndex = 0) {
        this.store = store;
        this.storeIndex = storeIndex;
        this.view();
        this.size.set(1, 1, 1);
        this.startSize.set(1, 1, 1);
        this.life = 1;
        this.speedModifier = 1;
    }

    /** Takes row `index`, into which the caller has moved the particle's values. */
    setStoreIndex(index: number): void {
        this.storeIndex = index;
        this.view();
    }

    /** Has the vectors be those of the row the particle is in now. */
    private view(): void {
        const {views} = this.store;
        const row = this.storeIndex;
        this.position = views.position.at(row);
        this.velocity = views.velocity.at(row);
        this.size = views.size.at(row);
        this.color = views.color.at(row);
        this.startSize = views.startSize.at(row);
        this.startColor = views.startColor.at(row);
    }

    /** Trades rows with `other`, of the same store, the values in which the caller has swapped. */
    tradeRows(other: StoreParticle): void {
        const {storeIndex, position, velocity, size, color, startSize, startColor} = this;
        this.storeIndex = other.storeIndex;
        this.position = other.position;
        this.velocity = other.velocity;
        this.size = other.size;
        this.color = other.color;
        this.startSize = other.startSize;
        this.startColor = other.startColor;
        other.storeIndex = storeIndex;
        other.position = position;
        other.velocity = velocity;
        other.size = size;
        other.color = color;
        other.startSize = startSize;
        other.startColor = startColor;
    }

    /** Moves this particle to row `index` of `store`, which the caller has filled. */
    moveTo(store: ParticleStore, index: number): void {
        this.store = store;
        this.setStoreIndex(index);
    }

    /**
     * Initial speed of the particle, kept in the store's `startSpeed` column.
     * @type {number}
     */
    get startSpeed(): number {
        return this.store.startSpeed[this.storeIndex];
    }

    set startSpeed(value: number) {
        this.store.startSpeed[this.storeIndex] = value;
    }

    /**
     * Where this particle was when the current simulation step began; see
     * {@link Particle.previousPosition}.
     * @type {Vector3}
     */
    get previousPosition(): Vector3 {
        return this.store.views.previousPosition.at(this.storeIndex);
    }

    set previousPosition(value: Vector3) {
        this.previousPosition.copy(value);
    }

    /**
     * Velocity at the start of the current step; see
     * {@link Particle.previousVelocity}.
     * @type {Vector3}
     */
    get previousVelocity(): Vector3 {
        return this.store.views.previousVelocity.at(this.storeIndex);
    }

    set previousVelocity(value: Vector3) {
        this.previousVelocity.copy(value);
    }

    // The offsets in a row of `ParticleStore.scalars` as plain numbers: these are read so often that V8
    // has to inline them wherever they are, and what it inlines goes by length. Called, they would
    // allocate the number they return.

    /**
     * Age of the particle.
     * @type {number}
     */
    get age(): number {
        return this.store.scalars[this.storeIndex * 3];
    }

    set age(value: number) {
        this.store.scalars[this.storeIndex * 3] = value;
    }

    /**
     * Life duration of the particle.
     * @type {number}
     */
    get life(): number {
        return this.store.scalars[this.storeIndex * 3 + 1];
    }

    set life(value: number) {
        this.store.scalars[this.storeIndex * 3 + 1] = value;
    }

    /**
     * Speed modifier of the particle.
     * @type {number}
     */
    get speedModifier(): number {
        return this.store.scalars[this.storeIndex * 3 + 2];
    }

    set speedModifier(value: number) {
        this.store.scalars[this.storeIndex * 3 + 2] = value;
    }

    /**
     * UV tile index, kept in the store's `uvTile` column.
     * @type {number}
     */
    get uvTile(): number {
        return this.store.uvTile[this.storeIndex];
    }

    set uvTile(value: number) {
        this.store.uvTile[this.storeIndex] = value;
    }

    /**
     * See {@link Particle.customData1}. The first read starts the store keeping custom data for
     * every particle of the system.
     */
    get customData1(): Vector4 {
        this.store.keepCustomData();
        return this.store.views.customData1.at(this.storeIndex);
    }

    /** See {@link Particle.customData2} and {@link customData1}. */
    get customData2(): Vector4 {
        this.store.keepCustomData();
        return this.store.views.customData2.at(this.storeIndex);
    }

    /**
     * Indicates if the particle has died.
     * @type {boolean}
     */
    get died(): boolean {
        return this.age >= this.life;
    }

    /** Clears the particle's generator memory before it is reused. */
    reset(): void {
        this.memory.length = 0;
        resetBirth(this.memory);
        this.store.told[this.storeIndex] = 0;
    }
}

/**
 * Particle implementation for sprite-based particle.
 *
 * @internal The simulation's particle objects. A behavior uses {@link Particle}.
 */
export class SpriteParticle extends StoreParticle implements Particle {
    /**
     * The velocity of this step's direct moves; see {@link Particle.animatedVelocity}. A view of
     * the store's column while the store keeps it, undefined otherwise. What is assigned is copied
     * into the column, or dropped while there is none.
     */
    get animatedVelocity(): Vector3 | undefined {
        const {animatedVelocity, views} = this.store;
        return animatedVelocity.length > 0 ? views.animatedVelocity.at(this.storeIndex) : undefined;
    }

    set animatedVelocity(value: Vector3 | undefined) {
        if (value !== undefined) {
            this.animatedVelocity?.copy(value);
        }
    }

    /**
     * Whether this particle rotates by quaternion (mesh render mode), which then lives in the
     * store's `rotationQuaternion` column, and not by an angle, which lives in `rotation`.
     */
    private byQuaternion = false;
    /** Same split for the turn rate: a quaternion step or a scalar rate. */
    private turnsByQuaternion = false;

    /**
     * Angular velocity of the particle: a rate in radians per second for an
     * angle rotation, one step's turn for a quaternion rotation. Both live in
     * the store so the renderer and compiled behaviors read them as ranges;
     * assigning a quaternion copies it into the particle's row and returns a
     * view of that row from then on.
     * @type {number | Quaternion}
     */
    get angularVelocity(): number | Quaternion {
        const {store, storeIndex} = this;
        return this.turnsByQuaternion
            ? store.views.angularVelocityQuaternion.at(storeIndex)
            : store.angularVelocity[storeIndex];
    }

    set angularVelocity(value: number | Quaternion | undefined) {
        const {store, storeIndex} = this;
        this.turnsByQuaternion = typeof value === 'object';
        if (typeof value === 'object') {
            store.ensureQuaternionColumns();
            store.views.angularVelocityQuaternion.at(storeIndex).copy(value);
        } else {
            store.angularVelocity[storeIndex] = value ?? 0;
        }
    }

    /**
     * Rotation of the particle: an angle, or a quaternion for mesh particles.
     * Both live in the store; see {@link angularVelocity} for how assigning a
     * quaternion behaves.
     * @type {number | Quaternion}
     */
    get rotation(): number | Quaternion {
        const {store, storeIndex} = this;
        return this.byQuaternion ? store.views.rotationQuaternion.at(storeIndex) : store.rotation[storeIndex];
    }

    set rotation(value: number | Quaternion) {
        const {store, storeIndex} = this;
        this.byQuaternion = typeof value === 'object';
        if (typeof value === 'object') {
            store.ensureQuaternionColumns();
            store.views.rotationQuaternion.at(storeIndex).copy(value);
        } else {
            store.rotation[storeIndex] = value;
        }
    }

    /** See {@link Particle.rotationAxis}. Kept on the particle object, which follows its store row. */
    rotationAxis: Vector3 | null = null;

    /**
     * Mirroring picked at birth from the system's `flip` fractions: bit 1
     * mirrors the sprite along U, bit 2 along V. 0 draws it as is. Kept in
     * the store's `flip` column.
     * @type {number}
     */
    get flip(): number {
        return this.store.flip[this.storeIndex];
    }

    /** Sets the mirroring bits; see the getter. */
    set flip(value: number) {
        this.store.flip[this.storeIndex] = value;
    }
}

/** Shared zero-length placeholder so trail buffers are never null. */
const EMPTY_HISTORY = new Float32Array(0);

/**
 * Particle implementation for trail-based particles.
 *
 * @internal The simulation's particle objects. A behavior uses {@link Particle}.
 */
export class TrailParticle extends StoreParticle implements Particle {
    /**
     * Local position of the particle.
     * @type {Vector3}
     */
    localPosition?: Vector3;
    /**
     * How many samples the trail keeps, the capacity of the history below; `TrailSettings.startLength`
     * rolls it at emission. 30, babylon.quarks's default, until then.
     * @type {number}
     */
    length = 30;
    /** Ring buffer of recorded positions, 3 floats per sample. */
    historyPositions: Float32Array = EMPTY_HISTORY;
    /** Ring buffer of the widths the renderer draws, 1 float per sample. */
    historySizes: Float32Array = EMPTY_HISTORY;
    /**
     * Ring buffer of the particle's size (`size.x`) at each sample, before any
     * behavior rescaled it. Width behaviors scale this rather than
     * `historySizes`, so their factor is never compounded step after step.
     */
    historyBaseSizes: Float32Array = EMPTY_HISTORY;
    /**
     * Factor the next recorded sample's width is drawn with — what a width
     * behavior gives the head of the trail, which is recorded after the
     * behaviors have run. 1 unless such a behavior sets it.
     */
    headWidthScale = 1;
    /** Ring buffer of the colors the renderer draws, 4 floats per sample. */
    historyColors: Float32Array = EMPTY_HISTORY;
    /**
     * Ring buffer of the particle's color at each sample, before any behavior rescaled it, 4
     * floats per sample: what color behaviors scale, as width behaviors scale
     * {@link historyBaseSizes}. Empty unless such a behavior asked for it, see
     * {@link ensureBaseColorHistory}.
     */
    historyBaseColors: Float32Array = EMPTY_HISTORY;
    /**
     * Factors the next recorded sample's color is drawn with, red, green, blue and alpha: what a
     * color behavior gives the head of the trail, which is recorded after the behaviors have run.
     * All 1 unless such a behavior sets them.
     */
    readonly headColorScale = new Float32Array([1, 1, 1, 1]);
    /**
     * Ring buffer of recorded side vectors, 3 floats per sample, in the space
     * the positions are recorded in. Empty unless the trail is swept along an
     * axis (`TrailSettings.sideAxis`); see {@link ensureSideHistory}.
     */
    historySides: Float32Array = EMPTY_HISTORY;
    /**
     * Ring buffer of how old the trail was when each sample was recorded, in seconds, 1 float per
     * sample: the particle's age, unless something changed that, as a collision that costs lifetime
     * does.
     */
    historyAges: Float32Array = EMPTY_HISTORY;
    /**
     * Ring buffer of each sample's distance along the trail, 1 float per sample: the straight
     * distances between the samples added up from the particle's first sample, in the space the
     * positions are recorded in. See {@link measureHeadDistance}.
     */
    historyDistances: Float32Array = EMPTY_HISTORY;
    /** Number of samples the ring buffers hold; the buffers themselves may be longer. */
    historyCapacity = 0;
    /** Slot the next sample is written to. */
    historyHead = 0;
    /** Number of valid samples currently held. */
    historyCount = 0;
    /** How long the trail has been recorded, in seconds: what the samples are stamped with. @internal */
    _trailAge = 0;
    /** How long its samples last, in seconds, where the host has them go by their age. @internal */
    _lasts = 0;
    /**
     * When the newest sample last went anywhere, by {@link _trailAge}, and its distance along the trail
     * then, where the host has it follow the particle (`TrailSettings.minVertexDistance`). @internal
     */
    _movedAt = 0;
    /** See {@link _movedAt}. @internal */
    _movedTo = 0;
    /** How much of the oldest segment the host has cut off at the tail, as a distance. @internal */
    _tailCut = 0;
    /** Whether the particle had died by the end of the last step, and only its trail is left. @internal */
    _fading = false;
    /** Set as it dies: whether something ended it, rather than its life running out within the step. @internal */
    _ended = false;

    /**
     * Sets how many samples the history holds and empties it. The ring buffers are only
     * allocated when they are too short, so a particle re-emitted with a shorter or a random
     * length keeps the buffers it has.
     * @param {number} capacity - Number of samples to hold.
     */
    ensureHistoryCapacity(capacity: number): void {
        if (this.historyCapacity === capacity) {
            return;
        }
        this.historyCapacity = capacity;
        if (this.historySizes.length < capacity) {
            this.historyPositions = new Float32Array(capacity * 3);
            this.historySizes = new Float32Array(capacity);
            this.historyBaseSizes = new Float32Array(capacity);
            this.historyColors = new Float32Array(capacity * 4);
            this.historyAges = new Float32Array(capacity);
            this.historyDistances = new Float32Array(capacity);
            if (this.historySides.length > 0) {
                this.historySides = new Float32Array(capacity * 3);
            }
            if (this.historyBaseColors.length > 0) {
                this.historyBaseColors = new Float32Array(capacity * 4);
            }
        }
        this.resetHistory();
    }

    /**
     * Gives the history room for `capacity` samples, more than it has, and keeps the ones it holds,
     * which {@link ensureHistoryCapacity} drops. The side vectors and base colors are not kept.
     * @internal
     */
    _growHistory(capacity: number): void {
        const count = this.historyCount;
        const oldest = count > 0 ? this.getHistoryIndex(0) : 0;
        const grow = (from: Float32Array, width: number): Float32Array => {
            const grown = new Float32Array(capacity * width);
            const end = Math.min(oldest + count, this.historyCapacity);
            grown.set(from.subarray(oldest * width, end * width));
            // What the ring wrapped to its start goes behind.
            grown.set(from.subarray(0, (oldest + count - end) * width), (end - oldest) * width);
            return grown;
        };
        this.historyPositions = grow(this.historyPositions, 3);
        this.historySizes = grow(this.historySizes, 1);
        this.historyBaseSizes = grow(this.historyBaseSizes, 1);
        this.historyColors = grow(this.historyColors, 4);
        this.historyAges = grow(this.historyAges, 1);
        this.historyDistances = grow(this.historyDistances, 1);
        this.historySides = EMPTY_HISTORY;
        this.historyBaseColors = EMPTY_HISTORY;
        this.historyCapacity = capacity;
        this.historyHead = count;
    }

    /** Allocates {@link historySides} for the current capacity, once a trail is swept. */
    ensureSideHistory(): void {
        if (this.historySides.length < this.historyCapacity * 3) {
            this.historySides = new Float32Array(this.historyCapacity * 3);
        }
    }

    /**
     * Allocates {@link historyBaseColors} for the current capacity, once a color behavior scales
     * the trail, starting it from the colors recorded so far.
     */
    ensureBaseColorHistory(): void {
        if (this.historyBaseColors.length < this.historyCapacity * 4) {
            this.historyBaseColors = new Float32Array(this.historyCapacity * 4);
            this.historyBaseColors.set(this.historyColors.subarray(0, this.historyCapacity * 4));
        }
    }

    /** Drops every recorded sample without releasing the buffers. */
    resetHistory(): void {
        this.historyHead = 0;
        this.historyCount = 0;
        this._tailCut = 0;
    }

    /**
     * Ring buffer slot of the i-th sample counting from the oldest one.
     * @param {number} i - Sample offset, `0` being the oldest live sample.
     */
    getHistoryIndex(i: number): number {
        const capacity = this.historyCapacity;
        return (this.historyHead - this.historyCount + capacity + i) % capacity;
    }

    /** {@link record}s the current state; once the particle is dead, drops the oldest sample instead. */
    update(replaceHead = false, measureDistance = true) {
        if (this.died) {
            this.dropOldest();
        } else {
            this.record(replaceHead, measureDistance);
        }
    }

    /**
     * Records the current state into the trail ring buffer as a new sample, or over the newest
     * one with `replaceHead` (the head following the particle until it has moved far enough for
     * a sample of its own, see `TrailSettings.minVertexDistance`). Allocation free.
     * @param replaceHead - Overwrite the newest sample rather than append one; appends when there is none.
     * @param measureDistance - Set the sample's distance along the trail; a host that moves the sample
     * after recording it passes false and calls {@link measureHeadDistance} itself.
     */
    record(replaceHead = false, measureDistance = true): void {
        // Sized at spawn; this only catches a particle driven without one.
        if (this.historyCapacity === 0) {
            this.ensureHistoryCapacity(Math.max(1, Math.ceil(this.length)));
        }
        const capacity = this.historyCapacity;
        const store = this.store;
        const row = this.storeIndex;

        // Straight off the store's columns rather than through the vector views.
        const replacing = replaceHead && this.historyCount > 0;
        const head = replacing ? (this.historyHead + capacity - 1) % capacity : this.historyHead;
        const positionIndex = head * 3;
        const positions = this.historyPositions;
        const storePositions = store.position;
        const o3 = row * 3;
        positions[positionIndex] = storePositions[o3];
        positions[positionIndex + 1] = storePositions[o3 + 1];
        positions[positionIndex + 2] = storePositions[o3 + 2];
        const size = store.size[o3];
        this.historyBaseSizes[head] = size;
        this.historySizes[head] = size * this.headWidthScale;
        const colorIndex = head * 4;
        const colors = this.historyColors;
        const storeColors = store.color;
        const o4 = row * 4;
        const scale = this.headColorScale;
        colors[colorIndex] = storeColors[o4] * scale[0];
        colors[colorIndex + 1] = storeColors[o4 + 1] * scale[1];
        colors[colorIndex + 2] = storeColors[o4 + 2] * scale[2];
        colors[colorIndex + 3] = storeColors[o4 + 3] * scale[3];
        const baseColors = this.historyBaseColors;
        if (baseColors.length > 0) {
            baseColors[colorIndex] = storeColors[o4];
            baseColors[colorIndex + 1] = storeColors[o4 + 1];
            baseColors[colorIndex + 2] = storeColors[o4 + 2];
            baseColors[colorIndex + 3] = storeColors[o4 + 3];
        }
        this.historyAges[head] = this._trailAge;

        if (!replacing) {
            this.historyHead = (head + 1) % capacity;
            if (this.historyCount < capacity) {
                this.historyCount++;
            } else {
                // Over the oldest sample: the next one is the tail, and its segment is whole.
                this._tailCut = 0;
            }
        }
        if (measureDistance) {
            this.measureHeadDistance();
        }
    }

    /**
     * Sets the newest sample's distance along the trail: the sample before it plus the straight
     * distance between the two, in the space the positions are recorded in; 0 for a trail's
     * first sample. {@link record} does this; a host that moves the sample after recording it
     * (babylon.quarks's world-space recording) calls it again.
     */
    measureHeadDistance(): void {
        const count = this.historyCount;
        if (count === 0) {
            return;
        }
        const capacity = this.historyCapacity;
        const head = (this.historyHead + capacity - 1) % capacity;
        if (count === 1) {
            this.historyDistances[head] = 0;
            return;
        }
        const previous = (head + capacity - 1) % capacity;
        const p = this.historyPositions;
        const dx = p[head * 3] - p[previous * 3];
        const dy = p[head * 3 + 1] - p[previous * 3 + 1];
        const dz = p[head * 3 + 2] - p[previous * 3 + 2];
        this.historyDistances[head] = this.historyDistances[previous] + Math.sqrt(dx * dx + dy * dy + dz * dz);
    }

    /** Drops the oldest sample, the one the tail is drawn from, keeping the rest. */
    dropOldest(): void {
        if (this.historyCount > 0) {
            this.historyCount--;
            this._tailCut = 0;
        }
    }

    /** Drops the newest sample, the one the head is drawn from, keeping the rest. @internal */
    _dropNewest(): void {
        if (this.historyCount > 0) {
            this.historyCount--;
            this.historyHead = (this.historyHead + this.historyCapacity - 1) % this.historyCapacity;
        }
    }

    /**
     * Resets the particle properties and clears the previous states.
     */
    reset(): void {
        super.reset();
        this.headWidthScale = 1;
        this.headColorScale.fill(1);
        this._trailAge = 0;
        this._lasts = 0;
        this._movedAt = 0;
        this._movedTo = 0;
        this._fading = false;
        this._ended = false;
        this.resetHistory();
    }
}
