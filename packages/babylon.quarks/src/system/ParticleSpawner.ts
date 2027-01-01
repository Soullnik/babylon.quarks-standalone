import {
    type Behavior,
    EmissionState,
    EulerGenerator,
    FunctionValueGenerator,
    GeneratorMemory,
    Matrix3,
    Matrix4,
    Noise,
    Particle,
    ParticlePlay,
    ParticleStore,
    Quaternion,
    random,
    RotationGenerator,
    SpriteParticle,
    SubEmitterInheritMask,
    TrailParticle,
    TrailSettings,
    Vector3,
    Vector3Generator,
    Vector4,
} from 'quarks.core';
import type {ParticleSystem} from '../ParticleSystem';
import {RenderMode} from '../VFXBatch';
import type {BehaviorPlan} from './BehaviorPlan';
import {BoundsTracker} from './BoundsTracker';
import {standStill, stopTurning} from './integrate';
import {MemoryLayout} from './MemoryLayout';
import {leavePlay, PlayEmission} from './PlayEmission';

/**
 * Start values that replace what the system's generators roll, for every particle of one
 * `ParticleSystem.emitParticles` call.
 * @internal
 */
export interface SpawnOverrides {
    /**
     * Where the particle starts in the emitter's axes, before a world-space system carries it into
     * the world; with {@link addShapePosition}, how far from where the shape puts it.
     */
    position: Vector3 | undefined;
    /** Whether a position is added to the shape's position rather than replacing it. */
    addShapePosition: boolean;
    /** The start velocity in the emitter's axes, at its full speed. */
    velocity: Vector3 | undefined;
    /**
     * For a world-space system, the world position written once the particle is in the world, so
     * that it lands exactly there whatever the emitter's matrix, a singular one included.
     */
    worldPosition: Vector3 | undefined;
    /** For a world-space system, the world velocity written once the particle is in the world. */
    worldVelocity: Vector3 | undefined;
    /** The particle's lifetime in seconds. */
    life: number | undefined;
    /** The particle's start size on every axis. */
    size: number | undefined;
    /** The particle's start colour. */
    color: Vector4 | undefined;
}

/** Particle backed by a `ParticleStore` row, as a system always creates. */
type StoreBackedParticle = Particle & {
    storeIndex: number;
    setStoreIndex(index: number): void;
    moveTo(store: ParticleStore, index: number): void;
};

/** The particles of a play that stands still, each in the row of its place in the list. */
interface HeldParticles {
    readonly particles: StoreBackedParticle[];
    readonly store: ParticleStore;
    /** The behaviors they went by. */
    readonly behaviors: ReadonlyArray<Behavior> | undefined;
}

/** The live particles of a play in a system, and those of them that die in the coming step. */
interface PlayCount {
    live: number;
    ending: number;
    /** Which time of counting it is of. */
    counting: number;
}

const UP = new Vector3(0, 0, 1);
const twistQ = new Quaternion();
const IDENTITY_QUATERNION = new Quaternion();
const tempQ = new Quaternion();
const alignQ = new Quaternion();
const Y_AXIS = new Vector3(0, 1, 0);
const tempV = new Vector3();
const tempV2 = new Vector3();
const tempM3 = new Matrix3();
const unscaledDirection = new Vector3();
/** Spawns begun so far, in any system: a spawn that finds it changed had another one inside it, which used the scratch above. */
let emissions = 0;

/**
 * Gives a system its newborn particles: grows the pool and the store they live in, rolls each
 * particle's start values on the system's generators, places it with the emitter shape and lets
 * the behaviors claim their slots. One per system; `EmissionController` decides how many to
 * spawn and when, this decides what each one starts as.
 */
export class ParticleSpawner {
    constructor(private readonly system: ParticleSystem) {
        this.memoryLayout = new MemoryLayout(system, () => this.allHeld());
    }

    /** What {@link hold} took out of the system, by play. */
    private readonly held = new Map<ParticlePlay, HeldParticles>();

    /**
     * The row a full ring buffer replaces next, the oldest. Particles of a ring buffer never die,
     * so they stay in the order they were born: the oldest is row 0 when the system fills up, and
     * the cursor walks on from there.
     */
    private ringCursor = 0;

    /** Where the behaviors keep their rolls in the memory of the particles alive. */
    private memoryLayout: MemoryLayout;
    /** How many of the live particles die in the coming step, as {@link countEnding} last counted; -1 before it has. */
    private ending = -1;
    /** The same by play, with how many it has: those of {@link countings} as {@link countOf} last counted. */
    private readonly playCounts = new WeakMap<ParticlePlay, PlayCount>();
    /** How many times the plays were counted: a count of an earlier time holds no more. */
    private countings = 0;
    /** The length of the step {@link playCounts} tells who dies in; NaN before they were counted. */
    private countedFor = NaN;
    /** How many times {@link spawn} was called, for one to tell that another ran within it. */
    private spawns = 0;

    /** Swaps rows `a` and `b`: the particle objects and their store rows. */
    private swapRows(a: number, b: number): void {
        const particles = this.system.particles;
        const first = particles[a] as StoreBackedParticle;
        const second = particles[b] as StoreBackedParticle;
        particles[a] = second;
        particles[b] = first;
        this.system.store.swapRows(a, b);
        second.setStoreIndex(a);
        first.setStoreIndex(b);
    }

    /** Reverses rows `from` to `to`, inclusive. */
    private reverseRows(from: number, to: number): void {
        for (; from < to; from++, to--) {
            this.swapRows(from, to);
        }
    }

    /** Moves the first `by` of the `count` live rows to the end, keeping the order of both parts. */
    private rotateRows(by: number, count: number): void {
        if (by <= 0 || by >= count) {
            return;
        }
        this.reverseRows(0, by - 1);
        this.reverseRows(by, count - 1);
        this.reverseRows(0, count - 1);
    }

    /**
     * Keeps a ring buffer within `maxParticles` once it was lowered: its particles never die, so
     * the oldest over the limit are dropped, and the rest stay in birth order from row 0. Called
     * at the start of every step; costs nothing while the system is within its limit.
     */
    fitRing(): void {
        const system = this.system;
        const max = system.maxParticles;
        const count = system.particleNum;
        if (max === undefined || count <= max || system.ringBufferMode === 'disabled') {
            return;
        }
        if (system.rendererSettings.renderMode === RenderMode.Trail) {
            return;
        }
        // Oldest first from the cursor: the survivors start `count - max` rows after it.
        this.rotateRows((this.ringCursor + count - max) % count, count);
        this.ringCursor = 0;
        this.dropAfter(max);
    }

    /** Removes the live particles from row `count` on, with no death. */
    dropAfter(count: number): void {
        const {particles, liveCount} = this.system;
        // Those on the GPU are not held here.
        const held = Math.min(liveCount, particles.length);
        for (let i = count; i < held; i++) {
            leavePlay(particles[i]);
        }
        this.system.liveCount = Math.min(count, liveCount);
        this.recount();
    }

    /** Removes all particles, held ones too, with no death. */
    dropAll(): void {
        this.dropAfter(0);
        this.system._holdsEnded = false;
        for (const play of this.held.keys()) {
            this.dropHeld(play);
        }
        this.system._ribbons?.clear();
    }

    /** Removes the particles emitted for `play`, held or live, with no death; the others keep their order. */
    dropPlay(play: ParticlePlay): void {
        this.dropHeld(play);
        this.startRing();
        this.dropAfter(this.putLast(new Set([play])));
        this.system._ribbons?.dropPlay(play);
    }

    /** Keeps the particles of `plays` as particles of none. */
    leavePlays(plays: readonly ParticlePlay[]): void {
        const {particles, liveCount} = this.system;
        for (let i = 0; i < liveCount; i++) {
            const {play} = particles[i];
            if (play !== undefined && plays.includes(play)) {
                leavePlay(particles[i]);
            }
        }
        this.recount();
    }

    private dropHeld(play: ParticlePlay): void {
        this.held.get(play)?.particles.splice(0).forEach(leavePlay);
    }

    /** Puts the live particles emitted for `plays` behind the others, which keep their order; returns the first's row. */
    private putLast(plays: ReadonlySet<ParticlePlay>): number {
        const {particles, liveCount} = this.system;
        let others = 0;
        for (let i = 0; i < liveCount; i++) {
            const {play} = particles[i];
            if (play === undefined || !plays.has(play)) {
                if (others !== i) {
                    this.swapRows(others, i);
                }
                others++;
            }
        }
        return others;
    }

    /** Puts the oldest particle of a ring buffer in row 0, so that they lie in the order they were born. */
    private startRing(): void {
        const {ringBufferActive, liveCount} = this.system;
        if (ringBufferActive) {
            this.rotateRows(this.ringCursor % Math.max(1, liveCount), liveCount);
            this.ringCursor = 0;
        }
    }

    /** The particles that {@link hold} took out for `play`; undefined for one that does not stand still. */
    heldOf(play: ParticlePlay): ReadonlyArray<Particle> | undefined {
        return this.held.get(play)?.particles;
    }

    /** All the particles that {@link hold} took out. */
    allHeld(): Particle[] {
        return [...this.held.values()].flatMap(({particles}) => particles);
    }

    /** How many particles {@link hold} took out. */
    get heldCount(): number {
        let count = 0;
        this.held.forEach(({particles}) => (count += particles.length));
        return count;
    }

    /** Drops what {@link hold} took for `play`, which is over. */
    letGo(play: ParticlePlay): void {
        this.dropHeld(play);
        this.held.delete(play);
        this.system._ribbons?.dropPlay(play);
    }

    /**
     * Takes the live particles emitted for `plays` out of the system as they are, each play's until
     * {@link resume}: for plays that stand still. They have gone by `behaviors`. All in one go, as
     * a node may be disabled with hundreds of plays under it.
     */
    hold(plays: ReadonlySet<ParticlePlay>, behaviors: ReadonlyArray<Behavior> | undefined): void {
        const system = this.system;
        const {store, liveCount} = system;
        const pool = system.particles as StoreBackedParticle[];
        // In the order they were born, which is how a ring buffer replaces them once they are back.
        this.startRing();
        const parted = new Map<ParticlePlay, StoreBackedParticle[]>();
        plays.forEach((play) => parted.set(play, []));
        for (let i = 0; i < liveCount; i++) {
            const {play} = pool[i];
            if (play !== undefined) {
                parted.get(play)?.push(pool[i]);
            }
        }
        const others = this.putLast(plays);
        parted.forEach((particles, play) => {
            const apart = new ParticleStore(particles.length);
            apart.keepColumnsOf(store);
            particles.forEach((particle, row) => {
                apart.copyRow(store, particle.storeIndex, row);
                particle.moveTo(apart, row);
            });
            this.held.set(play, {particles, store: apart, behaviors});
        });
        pool.splice(others, liveCount - others);
        system.liveCount = others;
        this.recount();
        // The dead ones move up to the rows left empty, which still hold values of the living.
        for (let row = others; row < pool.length; row++) {
            pool[row].setStoreIndex(row);
            startNextLife(pool[row]);
        }
        system._ribbons?.hold(plays);
    }

    /** Puts back what {@link hold} took for `play`, behind the live particles, to go on by the behaviors of `plan`. */
    resume(play: ParticlePlay, plan: BehaviorPlan): void {
        const {system} = this;
        const held = this.held.get(play);
        if (held === undefined) {
            return;
        }
        this.held.delete(play);
        const {particles, store, behaviors} = held;
        plan.seeTo(behaviors, store, particles, particles.length);
        this.startRing();
        this.takeIn(store, particles, particles.length);
        this.recount();
        this.system._ribbons?.resume(play);
        // One held at the end of its life goes in the next step, as it would have then; in a ring
        // buffer it stands there until it is replaced.
        system._holdsEnded ||= !system.ringBufferActive;
    }

    /** Runs `during` with no particle in the system, then puts what it leaves behind those there were. */
    runApart(during: () => void): void {
        const system = this.system;
        const pool = system as {store: ParticleStore; particles: Particle[]; bounds: BoundsTracker};
        const {store, particles, bounds} = pool;
        const {liveCount, _holdsEnded: holdsEnded} = system;
        const apart = new ParticleStore(0);
        const born: Particle[] = [];
        const {memoryLayout} = this;
        const layoutApart = memoryLayout.copy();
        pool.store = apart;
        pool.particles = born;
        pool.bounds = new BoundsTracker();
        system.liveCount = 0;
        system._holdsEnded = false;
        this.recount();
        this.memoryLayout = layoutApart;
        try {
            const ribbons = system._ribbons;
            if (ribbons === undefined) {
                during();
            } else {
                ribbons.runApart(during);
            }
        } finally {
            const bornCount = system.liveCount;
            this.memoryLayout = memoryLayout;
            pool.store = store;
            pool.particles = particles;
            pool.bounds = bounds;
            system.liveCount = liveCount;
            system._holdsEnded ||= holdsEnded;
            this.recount();
            // The generators read the slots of the last birth, which may have been an edited list's.
            memoryLayout.follow(layoutApart);
            this.takeIn(apart, born, bornCount);
        }
    }

    /** Puts the first `count` of `particles`, in the rows of `from`, behind the live ones. */
    private takeIn(from: ParticleStore, particles: readonly Particle[], count: number): void {
        const system = this.system;
        const {store} = system;
        if (store.keepColumnsOf(from)) {
            this.rebind();
        }
        // Or a row would keep what the dead particle it had left in them.
        from.keepColumnsOf(store);
        for (let i = 0; i < count; i++) {
            const particle = particles[i];
            const row = system.liveCount++;
            if (store.ensureCapacity(row + 1)) {
                this.rebind();
            }
            store.copyRow(from, i, row);
            store.recordMemory(row, particle.memory);
            (particle as SpriteParticle | TrailParticle).moveTo(store, row);
            const dead = system.particles[row];
            if (dead !== undefined) {
                // Its row is the newborn's now.
                startNextLife(dead);
            }
            system.particles[row] = particle;
        }
    }

    /** Points every particle at the store's columns again, after any were replaced. */
    rebind(): void {
        const particles = this.system.particles;
        for (let i = 0; i < particles.length; i++) {
            (particles[i] as SpriteParticle | TrailParticle).rebind();
        }
    }

    /**
     * Appends one particle to the pool, giving it the next row of the store. Growing the store
     * replaces its arrays, so every particle already bound to it is re-pointed at the new ones.
     */
    private grow(isTrailMode: boolean): void {
        const system = this.system;
        const index = system.particles.length;
        if (system.store.ensureCapacity(index + 1)) {
            this.rebind();
        }
        system.particles.push(
            isTrailMode ? new TrailParticle(system.store, index) : new SpriteParticle(system.store, index)
        );
    }

    /**
     * How many of `count` more particles a system of at most `max`, or the play of `state` in it, has
     * room for. Those that die in the coming step leave theirs to the newborn that are in the
     * picture only once that step has run, see `ParticleSystem._endingMakeRoom`.
     */
    private roomFor(count: number, max: number, state: EmissionState): number {
        const {system} = this;
        const {liveCount} = system;
        const {play} = state;
        // A play has no more particles here than in all the systems it is emitted into.
        const most = play === undefined ? liveCount : Math.min(liveCount, play.alive);
        if (most + count <= max) {
            return max - most;
        }
        const makesRoom = system._endingMakeRoom(state) && system.rendererSettings.renderMode !== RenderMode.Trail;
        let taken = liveCount;
        if (play !== undefined) {
            const counted = this.countOf(play);
            taken = counted === undefined ? 0 : counted.live - (makesRoom ? counted.ending : 0);
        } else if (makesRoom) {
            taken -= this.countEnding();
        }
        return Math.max(0, max - taken);
    }

    /** Whether the particle in row `row` dies of age in the coming step; not one born since the last, however short its life. */
    private endsNext(row: number): boolean {
        const {simulationStep, store} = this.system;
        const {scalars} = store;
        const at = row * ParticleStore.SCALAR_STRIDE;
        const age = scalars[at + ParticleStore.AGE];
        return age > 0 && age + simulationStep >= scalars[at + ParticleStore.LIFE];
    }

    /** How many particles {@link endsNext} is true of: counted once a step, as particles born along the emitter's way are spawned one by one. */
    private countEnding(): number {
        if (this.ending < 0) {
            this.ending = 0;
            for (let i = 0; i < this.system.liveCount; i++) {
                if (this.endsNext(i)) {
                    this.ending++;
                }
            }
        }
        return this.ending;
    }

    /**
     * How many live particles `play` has, and how many of them {@link endsNext} is true of; undefined
     * with none. All the plays are counted at one go and once a step, as {@link countEnding} does:
     * each of hundreds going through the particles of all would take longer than all the rest.
     */
    private countOf(play: ParticlePlay): PlayCount | undefined {
        const {particles, liveCount, simulationStep} = this.system;
        if (this.countedFor !== simulationStep) {
            this.countedFor = simulationStep;
            this.countings++;
            for (let i = 0; i < liveCount; i++) {
                const of = particles[i].play;
                if (of !== undefined) {
                    const count = this.countAnother(of);
                    if (this.endsNext(i)) {
                        count.ending++;
                    }
                }
            }
        }
        const count = this.playCounts.get(play);
        return count?.counting === this.countings ? count : undefined;
    }

    /** Adds a live particle to those of `play`. */
    private countAnother(play: ParticlePlay): PlayCount {
        let count = this.playCounts.get(play);
        if (count === undefined) {
            count = {live: 0, ending: 0, counting: this.countings};
            this.playCounts.set(play, count);
        } else if (count.counting !== this.countings) {
            count.live = count.ending = 0;
            count.counting = this.countings;
        }
        count.live++;
        return count;
    }

    /** Has the dying, and the particles of the plays, counted anew: a step has run, or particles were taken out or in. */
    recount(): void {
        this.ending = -1;
        this.countedFor = NaN;
    }

    /**
     * Spawns `count` particles at `matrix` (the emitter's, or a parent particle's for a sub
     * emission), each rolled on the system's start generators at `emissionState`'s normalised
     * time, then given what `overrides` sets in their place. A full system (see `maxParticles`)
     * spawns only what it has room for, see {@link roomFor}.
     *
     * With `from`, those of a world-space system are spread along the way from there to where
     * `matrix` is, all with its rotation and scale: the first `pathStart` of the way along, each
     * next one `pathStep` farther, none past either end.
     */
    spawn(
        count: number,
        emissionState: EmissionState,
        matrix: Matrix4,
        overrides?: SpawnOverrides,
        from?: Vector3,
        pathStart = 0,
        pathStep = 0
    ): void {
        const system = this.system;
        const gpu = system._simulation.current();
        if (gpu !== undefined) {
            gpu.spawn(count, emissionState, matrix, overrides, from, pathStart, pathStep);
            return;
        }
        if (count > 0) {
            system._removeEnded();
        }
        if (system.isDisposed) {
            // By a listener told of one of them.
            return;
        }
        const {memoryLayout} = this;
        memoryLayout.begin();
        try {
            this.bear(count, emissionState, matrix, overrides, from, pathStart, pathStep);
        } finally {
            memoryLayout.end();
        }
    }

    /** The particles of a {@link spawn}, on the CPU. */
    private bear(
        count: number,
        emissionState: EmissionState,
        matrix: Matrix4,
        overrides: SpawnOverrides | undefined,
        from: Vector3 | undefined,
        pathStart: number,
        pathStep: number
    ): void {
        const system = this.system;
        const translation = tempV;
        const scale = tempV2;
        // decompose writes tempQ, so no separate setFromRotationMatrix is needed.
        matrix.decompose(translation, tempQ, scale);
        const linear = tempM3.setFromMatrix4(matrix);
        let begun = ++emissions;
        const {memoryLayout} = this;
        const renderMode = system.rendererSettings.renderMode;
        const isTrailMode = renderMode === RenderMode.Trail;
        const isSpriteMode = !isTrailMode;
        const isMeshMode = renderMode === RenderMode.Mesh;
        const startRotation = system.startRotation;
        const startSize = system.startSize;
        const startRotationIsRotation = startRotation.type === 'rotation';
        const startSizeIsVector3 = startSize.type === 'vec3function';
        const timeRatio = emissionState.time / system.duration;
        const trailSettings = isTrailMode ? (system.rendererEmitterSettings as TrailSettings) : undefined;
        const followLocalOrigin = Boolean(trailSettings?.followLocalOrigin);
        const worldSpace = system.worldSpace;
        // A mesh's rotation is measured in the axes its render alignment names (see
        // `RenderAlignment`). Only 'simulation' in world space measures it in the world with the
        // emitter's turn at birth baked in; 'world', 'view' and 'local' keep the start rotation in
        // their own axes, and the renderer turns 'local' by the emitter's rotation of the moment.
        const alignment = system.rendererSettings.renderAlignment ?? 'simulation';
        const bakesEmitterTurn = alignment === 'simulation';
        // Align to direction points a 'world' aligned mesh along its travel in the world.
        const directionFrame = isMeshMode && alignment === 'world' ? tempQ : null;
        // A number start rotation turns a mesh about an axis picked from where the shape sends it.
        const axisFromEmission = isMeshMode && !startRotationIsRotation && system.rotationAxis === 'emission';
        let startAngle = 0;
        // The emitter's matrix carries the scale the scaling mode applies (see
        // `ParticleEmitter.matrixWorld`); 'shape' scales the shape alone, here: where it starts
        // particles and the way it sends them.
        const forPlay = emissionState instanceof PlayEmission ? emissionState : undefined;
        const shapeScale = system.scalingMode === 'shape' ? system.emitter.shapeScale : undefined;
        // A play's is there in world space too, where a mesh, a swept or a pinned trail turns with it.
        const frame =
            !worldSpace && system.onlyUsedByOther
                ? matrix
                : (forPlay?.frame ?? system._partIn(emissionState.play)?.frame);
        const particles = system.particles;
        const maxParticles = system.maxParticles;
        // A ring buffer replaces the oldest particles of a full system (see `ringBufferMode`).
        const ring = maxParticles !== undefined && system.ringBufferMode !== 'disabled' && !isTrailMode;
        // One in a ring buffer outside the effect has no end the play could wait for.
        const countingPlay = ring && system._partIn(emissionState.play) === undefined ? undefined : emissionState.play;
        if (maxParticles !== undefined) {
            // Like Unity, a full system skips the particles it has no room for rather than
            // queueing them; a ring buffer replaces at most every particle once.
            const wanted = count;
            count = Math.min(count, ring ? maxParticles : this.roomFor(count, maxParticles, emissionState));
            if (ring && from !== undefined) {
                // Those left out are the ones the rest would have replaced: the first of the way.
                pathStart += (wanted - count) * pathStep;
            }
        }

        let spawns = ++this.spawns;
        for (let i = 0; i < count; i++) {
            if (this.spawns !== spawns) {
                // A behavior emitted as the last one was born, and took of the room.
                spawns = this.spawns;
                const max = system.maxParticles;
                if (max !== undefined && !ring) {
                    count = i + Math.min(count - i, this.roomFor(count - i, max, emissionState));
                }
                if (i === count) {
                    break;
                }
            }
            if (emissions !== begun) {
                // A behavior emitted into some system as the last one was born, which took the same
                // scratch for its own emitter.
                begun = emissions;
                matrix.decompose(translation, tempQ, scale);
                linear.setFromMatrix4(matrix);
            }
            emissionState.burstParticleIndex = i;
            let particle: Particle;
            if (ring && system.particleNum >= maxParticles) {
                if (this.ringCursor >= system.particleNum) {
                    this.ringCursor = 0;
                }
                particle = particles[this.ringCursor];
                this.ringCursor = (this.ringCursor + 1) % system.particleNum;
                leavePlay(particle);
                this.recount();
            } else {
                if (ring && this.ringCursor !== 0) {
                    // A ring that wrapped and was given room (a higher limit): put its oldest at
                    // row 0 again, so the newborn appended after the newest stays in birth order.
                    this.rotateRows(this.ringCursor, system.particleNum);
                    this.ringCursor = 0;
                }
                system.liveCount++;
                if (particles.length < system.particleNum) {
                    this.grow(isTrailMode);
                }
                particle = particles[system.particleNum - 1];
            }
            particle.reset();
            memoryLayout.expect(particle);
            startNextLife(particle);
            particle.speedModifier = 1;
            // Parent EmitSub can refill an onlyUsedByOther system after it had
            // already finished empty; clear the flag so update does not treat it
            // as done while it has live particles again.
            system.finishedEventFired = false;
            system.startColor.startGen(particle.memory);
            system.startColor.genColor(particle.memory, particle.startColor, timeRatio);
            // Every generator is still rolled under an override, so the particle's memory holds the
            // same slots as any other's.
            if (overrides?.color !== undefined) {
                particle.startColor.copy(overrides.color);
            }
            particle.color.copy(particle.startColor);
            system.startSpeed.startGen(particle.memory);
            particle.startSpeed = system.startSpeed.genValue(particle.memory, timeRatio);
            system.startLife.startGen(particle.memory);
            particle.life = system.startLife.genValue(particle.memory, timeRatio);
            if (overrides?.life !== undefined) {
                particle.life = overrides.life;
            }
            particle.age = 0;
            startSize.startGen(particle.memory);
            if (startSizeIsVector3) {
                (startSize as Vector3Generator).genValue(particle.memory, particle.startSize, timeRatio);
            } else {
                const size = (startSize as FunctionValueGenerator).genValue(particle.memory, timeRatio);
                particle.startSize.set(size, size, size);
            }
            if (overrides?.size !== undefined) {
                particle.startSize.set(overrides.size, overrides.size, overrides.size);
            }
            system.startTileIndex.startGen(particle.memory);
            particle.uvTile = system.startTileIndex.genValue(particle.memory);
            particle.size.copy(particle.startSize);

            if (isSpriteMode) {
                const sprite = particle as SpriteParticle;
                startRotation.startGen(particle.memory);
                if (isMeshMode) {
                    if (!(sprite.rotation instanceof Quaternion)) {
                        // Assigning a quaternion gives the particle a row in the
                        // store's quaternion column; the value is overwritten below.
                        sprite.rotation = IDENTITY_QUATERNION;
                    }
                    // A recycled particle's row can still carry the turn of whatever
                    // it was last time; the renderer would draw a fraction of it
                    // before any behavior has had a chance to say otherwise.
                    stopTurning(system.store, (particle as StoreBackedParticle).storeIndex);
                    if (startRotationIsRotation) {
                        (startRotation as RotationGenerator).genValue(
                            particle.memory,
                            sprite.rotation as Quaternion,
                            1,
                            timeRatio
                        );
                    } else {
                        startAngle = (startRotation as FunctionValueGenerator).genValue(sprite.memory, timeRatio);
                        (sprite.rotation as Quaternion).setFromAxisAngle(UP, startAngle);
                    }
                    if (!axisFromEmission) {
                        sprite.rotationAxis = null;
                    }
                } else {
                    if (startRotationIsRotation) {
                        sprite.rotation = billboardAngle(startRotation as RotationGenerator, sprite.memory, timeRatio);
                    } else {
                        sprite.rotation = (startRotation as FunctionValueGenerator).genValue(sprite.memory, timeRatio);
                    }
                    // Set until a turning behavior says otherwise, so the
                    // renderer never carries a recycled particle's old spin.
                    sprite.angularVelocity = 0;
                    const flip = system.flip;
                    sprite.flip = flip === undefined ? 0 : (random() < flip.x ? 1 : 0) | (random() < flip.y ? 2 : 0);
                }
            } else if (trailSettings) {
                const trail = particle as TrailParticle;
                trailSettings.startLength.startGen(trail.memory);
                trail.length = trailSettings.startLength.genValue(trail.memory, timeRatio);
                trail.ensureHistoryCapacity(Math.max(1, Math.ceil(trail.length)));
                trail.resetHistory();
            }

            // The axis is taken from the way the shape sends the particle, which a start speed of
            // 0 would hide: the shape runs at a speed of 1 and the velocity is scaled after. Every
            // shape's velocity is its direction times the start speed.
            const startSpeed = particle.startSpeed;
            if (axisFromEmission) {
                particle.startSpeed = 1;
            }
            system.emitterShape.initialize(particle, emissionState);
            if (shapeScale !== undefined) {
                particle.position.multiply(shapeScale);
                scaleDirection(particle.velocity, shapeScale);
            }
            const velocityOverride = overrides?.velocity;
            if (overrides !== undefined) {
                placeAsOverridden(particle, overrides);
            }
            if (axisFromEmission) {
                const sprite = particle as SpriteParticle;
                const axis = (sprite.rotationAxis ??= new Vector3());
                emissionAxis(particle.velocity, particle.position, axis);
                (sprite.rotation as Quaternion).setFromAxisAngle(axis, startAngle);
                if (velocityOverride === undefined) {
                    particle.startSpeed = startSpeed;
                    particle.velocity.multiplyScalar(startSpeed);
                }
            }

            if (system.alignToDirection && isSpriteMode) {
                alignParticleToDirection(particle as SpriteParticle, isMeshMode, directionFrame);
            }

            const parent = emissionState.particle;
            const inherit = emissionState.inherit;
            if (parent !== undefined && inherit !== undefined && inherit !== 0) {
                inheritFromParent(particle, parent, inherit, isSpriteMode);
            }

            if (isTrailMode && followLocalOrigin) {
                const trail = particle as TrailParticle;
                if (!trail.localPosition) {
                    trail.localPosition = new Vector3();
                }
                trail.localPosition.copy(trail.position);
            }

            // A reused particle object still holds the frame of the one before it.
            particle.parentMatrix = frame;
            if (countingPlay !== undefined) {
                particle.play = countingPlay;
                countingPlay.alive++;
                if (!Number.isNaN(this.countedFor)) {
                    this.countAnother(countingPlay);
                }
            }
            if (worldSpace) {
                particle.position.applyMatrix4(matrix);
                if (from !== undefined) {
                    // Back from where the emitter is now to where it was.
                    const left = 1 - Math.min(1, Math.max(0, pathStart + i * pathStep));
                    const now = matrix.elements;
                    particle.position.x -= (now[12] - from.x) * left;
                    particle.position.y -= (now[13] - from.y) * left;
                    particle.position.z -= (now[14] - from.z) * left;
                }
                particle.startSize.multiply(scale).abs();
                particle.size.copy(particle.startSize);
                // Through the matrix's own axes, as the position is: turned, mirrored and scaled
                // with it, as Unity starts a world-space particle (measured in Unity 6: an emitter
                // at half scale starts it at half speed in 'local' and 'hierarchy'; 'shape' leaves
                // the matrix unscaled). For a sub emission that is the parent particle's frame,
                // the same one its start size takes.
                particle.velocity.applyMatrix3(linear);
                if (bakesEmitterTurn && particle.rotation && particle.rotation instanceof Quaternion) {
                    particle.rotation.multiplyQuaternions(tempQ, particle.rotation);
                }
                if (overrides !== undefined) {
                    placeInWorldAsOverridden(particle, overrides);
                }
            }

            // A reused row still holds the custom data of the particle that had it: a newborn's
            // streams start at zero, for the behaviors that fill them to set.
            const customData = system.store.customData;
            if (customData.length > 0) {
                const row = (particle as StoreBackedParticle).storeIndex * ParticleStore.CUSTOM_DATA_STRIDE;
                customData.fill(0, row, row + ParticleStore.CUSTOM_DATA_STRIDE);
            }
            Noise._forget(particle, system.behaviors);
            memoryLayout.initialize(particle, i === 0);
            // Every generator has claimed its slot by now; give the compiled
            // behavior passes a column copy of the samples.
            system.store.recordMemory((particle as StoreBackedParticle).storeIndex, particle.memory);
            standStill(system.store, (particle as StoreBackedParticle).storeIndex);
        }
    }
}

/**
 * Parts the object of a pooled particle from the life it had last: a sub emission that goes on for
 * that, reading the object's row, finds its parent dead.
 */
function startNextLife(particle: Particle): void {
    particle.serial = (particle.serial ?? 0) + 1;
}

/**
 * Puts a newborn where `overrides` says and sends it the way it says, in the emitter's axes, after
 * the shape has had its turn. An overridden velocity is the start speed too, which the speed
 * behaviors scale.
 */
function placeAsOverridden(particle: Particle, overrides: SpawnOverrides): void {
    const position = overrides.position;
    if (position !== undefined) {
        if (overrides.addShapePosition) {
            particle.position.add(position);
        } else {
            particle.position.copy(position);
        }
    }
    const velocity = overrides.velocity;
    if (velocity !== undefined) {
        particle.velocity.copy(velocity);
        particle.startSpeed = velocity.length();
    }
}

/** Writes what `overrides` sets in world space on a newborn already carried into the world. */
function placeInWorldAsOverridden(particle: Particle, overrides: SpawnOverrides): void {
    if (overrides.worldPosition !== undefined) {
        particle.position.copy(overrides.worldPosition);
    }
    if (overrides.worldVelocity !== undefined) {
        particle.velocity.copy(overrides.worldVelocity);
    }
}

/**
 * The in-plane angle a rotation generator gives a billboard: an Euler generator's Z angle, or the
 * twist about Z of an axis-angle or random quaternion. X and Y do not turn a billboard. `startGen`
 * has already rolled the generator into `memory`.
 */
function billboardAngle(rotation: RotationGenerator, memory: GeneratorMemory, t: number): number {
    if (rotation instanceof EulerGenerator) {
        return rotation.angleZ.genValue(memory, t);
    }
    rotation.genValue(memory, twistQ, 1, t);
    return 2 * Math.atan2(twistQ.z, twistQ.w);
}

/**
 * Turns the way a particle starts moving by the emitter's world scale, keeping its speed, as Unity
 * does in Shape scaling mode (measured in Unity 6): a node stretched along Z sends a cone's
 * particles closer to Z. The axis a mesh particle turns about is then picked from the turned
 * direction, as Unity picks it. A direction the scale takes to nothing is kept as it was.
 */
function scaleDirection(velocity: Vector3, scale: Vector3): void {
    const speed = velocity.length();
    if (speed === 0) {
        return;
    }
    unscaledDirection.copy(velocity);
    velocity.multiply(scale);
    const length = velocity.length();
    if (length > 0) {
        velocity.multiplyScalar(speed / length);
    } else {
        velocity.copy(unscaledDirection);
    }
}

/**
 * The axis a mesh particle turns about, picked as Unity picks its `axisOfRotation`: square to Z
 * and to the direction the shape sends it, whatever its start speed (`direction`, that direction
 * at a speed of 1); for a particle sent (nearly) along Z, square to Z and to where it starts; for
 * one that also starts (nearly) on the Z axis, Y. Both in the emitter's axes.
 */
function emissionAxis(direction: Vector3, position: Vector3, out: Vector3): void {
    const length = direction.length();
    if (length > 0) {
        // Z × the unit direction, so its length is the sine of the angle from Z.
        out.set(-direction.y / length, direction.x / length, 0);
        if (out.lengthSq() >= 0.01) {
            out.normalize();
            return;
        }
    }
    out.set(-position.y, position.x, 0);
    if (out.lengthSq() >= 0.01) {
        out.normalize();
        return;
    }
    out.copy(Y_AXIS);
}

/**
 * Turns a newborn so that it faces the way its shape sent it; see `ParticleSystem.alignToDirection`.
 * The velocity is still in the emitter's axes here; a mesh measured in other axes passes their
 * turn from the emitter's as `frame`.
 */
function alignParticleToDirection(sprite: SpriteParticle, isMeshMode: boolean, frame: Quaternion | null): void {
    const velocity = sprite.velocity;
    const speedSq = velocity.x * velocity.x + velocity.y * velocity.y + velocity.z * velocity.z;
    if (speedSq === 0) {
        return;
    }
    if (isMeshMode) {
        // +Z along the velocity, with the start rotation applied first.
        const rotation = sprite.rotation as Quaternion;
        tempV.copy(velocity).divideScalar(Math.sqrt(speedSq));
        if (frame !== null) {
            tempV.applyQuaternion(frame);
        }
        // Its own quaternion: tempQ holds the emitter's turn, which a world-space system still
        // bakes into the rotation after this.
        alignQ.setFromUnitVectors(UP, tempV);
        rotation.multiplyQuaternions(alignQ, rotation);
    } else {
        // The quad's top (its +Y) toward the velocity in the emitter's XY plane.
        if (velocity.x !== 0 || velocity.y !== 0) {
            sprite.rotation = (sprite.rotation as number) + Math.atan2(-velocity.x, velocity.y);
        }
    }
}

/** Applies the parent particle's inherited properties to a sub emitted newborn; see `EmitSubParticleSystem.inherit`. */
function inheritFromParent(particle: Particle, parent: Particle, inherit: number, isSpriteMode: boolean): void {
    if (inherit & SubEmitterInheritMask.color) {
        particle.startColor.multiply(parent.color);
        particle.color.copy(particle.startColor);
    }
    if (inherit & SubEmitterInheritMask.size) {
        particle.startSize.multiply(parent.size);
        particle.size.copy(particle.startSize);
    }
    if (inherit & SubEmitterInheritMask.rotation && isSpriteMode) {
        const sprite = particle as SpriteParticle;
        const parentRotation = parent.rotation;
        if (typeof sprite.rotation === 'number') {
            if (typeof parentRotation === 'number') {
                sprite.rotation += parentRotation;
            }
        } else if (parentRotation instanceof Quaternion) {
            (sprite.rotation as Quaternion).multiplyQuaternions(parentRotation, sprite.rotation as Quaternion);
        }
    }
    if (inherit & SubEmitterInheritMask.lifetime && parent.life > 0) {
        particle.life *= Math.max(0, 1 - parent.age / parent.life);
    }
}
