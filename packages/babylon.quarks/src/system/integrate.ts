import {
    Behavior,
    FusionStep,
    IParticleSystem,
    Matrix4,
    Particle,
    ParticleStore,
    RendererEmitterSettings,
    SpriteParticle,
    TrailParticle,
    TrailSettings,
    Vector3,
} from 'quarks.core';
import type {VFXBatchSettings} from '../BatchedRenderer';
import {trailLifetime, trailMinVertexDistance} from '../trailSettings';
import type {BoundsTracker} from './BoundsTracker';
import {leavePlay} from './PlayEmission';

// The passes of one simulation step after emission: the snapshot the renderer extrapolates
// from, the behaviors, then the motion, ageing and removal of the sprite path (one pass over
// the store's columns) or of the trail path (over the particle objects their history lives on).
// Plain functions over the store and the particle array, so the hot loops stay monomorphic.

/** Particle backed by a {@link ParticleStore} row, as a system always creates. */
type StoreBackedParticle = SpriteParticle | TrailParticle;

/** Called with each particle that died this step, when the system has `particleDied` listeners. */
export type DeathListener = (particle: Particle) => void;

/** Whether a particle that dies of age in this step stays until the next, see `ParticleSystem._births`. */
export type StaysOn = (particle: Particle) => boolean;

/** Settings the bounds measurement reads, see {@link BoundsTracker.store}. */
export interface BoundsSettings {
    /** The render settings, for the particle size the bounds are padded by. */
    rendererSettings: VFXBatchSettings;
    /** The render mode's settings, for a stretched billboard's length. */
    rendererEmitterSettings: RendererEmitterSettings;
    /** Whether the positions are in world space already. */
    worldSpace: boolean;
    /** Whether particles are carried each by a frame of its own, see `Particle.parentMatrix`. */
    _ownFrames: boolean;
}

const tempV = new Vector3();

/**
 * Remembers where everything starts this step, so the renderer can carry the motion the step
 * produces on into the part of the frame that comes after it. Size and colour are only
 * snapshotted when some behavior can change them; otherwise the columns stay what spawn wrote
 * and the renderer reads them as they are. Custom data is snapshotted while the store keeps it.
 * Only stretched billboards draw from velocity, and only they pay for keeping the previous one, and
 * for keeping the animated velocity the behaviors that move a position directly add to
 * (`keepAnimatedVelocity`), which starts each step at zero.
 */
export function snapshotPreviousState(
    store: ParticleStore,
    particleCount: number,
    snapshotSize: boolean,
    snapshotColor: boolean,
    keepVelocity: boolean,
    keepAnimatedVelocity: boolean
): void {
    store.useSizeSnapshot(snapshotSize);
    store.useColorSnapshot(snapshotColor);
    if (keepVelocity) {
        store.keepPreviousVelocity();
    }
    if (keepAnimatedVelocity) {
        store.keepAnimatedVelocity();
    }
    store.snapshot(particleCount);
    // The last step's went to previousAnimatedVelocity for the renderer's smoothing; this step's
    // starts at zero for the behaviors to add to. Zeroed once more when it stops being read, so no
    // stale motion is drawn.
    if (store.animatedVelocity.length > 0) {
        store.animatedVelocity.fill(0, 0, particleCount * 3);
    }
}

/** The live particles of a system that emits in many places at once, by place. */
export interface PlayParts {
    /**
     * Sorts the first `count` out, for {@link enter}, and returns how many places there are. With
     * `byScale`, those where the system's `motionScale` is the same are one.
     */
    sort(count: number, byScale: boolean): number;
    /** Puts the emitter at place `index`, or one of those that are one with it, and returns the particles emitted there. */
    enter(index: number): Particle[];
    /** Puts the emitter back where the latest play is, which what does not go place by place goes by. */
    leave(): void;
}

/**
 * Runs the behaviors' frame updates and then each step of the plan over the live particles of `system`:
 * at one go, or with `parts` place by place where the step's behaviors go by where the emitter is.
 */
export function runBehaviorSteps(
    system: IParticleSystem,
    steps: ReadonlyArray<FusionStep>,
    behaviors: Behavior[],
    particles: Particle[],
    particleCount: number,
    delta: number,
    store: ParticleStore,
    parts?: PlayParts
): void {
    let sorted: true | 'motionScale' | undefined;
    let places = 0;
    for (let s = 0; s < steps.length; s++) {
        const step = steps[s];
        const stepBehaviors = step.behaviors;
        for (let j = 0; j < stepBehaviors.length; j++) {
            stepBehaviors[j].frameUpdate(delta, system);
        }
        // Nothing to update: skip, matching what the per-particle loop did.
        // A behavior may set up state before its loop that is only valid
        // once it has seen a particle.
        if (particleCount === 0) {
            continue;
        }
        const follows = parts !== undefined && followEmitter(stepBehaviors);
        if (!follows) {
            runStep(step, behaviors, particles, particleCount, delta, store);
            continue;
        }
        if (sorted !== follows) {
            sorted = follows;
            places = parts.sort(particleCount, follows === 'motionScale');
        }
        for (let i = 0; i < places; i++) {
            const there = parts.enter(i);
            if (places === 1) {
                // All of them at one go, which reads the store row by row.
                followEmitter(stepBehaviors);
                runStep(step, behaviors, particles, particleCount, delta, store);
            } else if (there.length > 0) {
                followEmitter(stepBehaviors);
                runStep(step, behaviors, there, there.length, delta, store);
            }
        }
        parts.leave();
    }
}

/** Has the behaviors take in where the emitter is; whether any goes by it, and by more than its `motionScale`. */
function followEmitter(behaviors: readonly Behavior[]): boolean | 'motionScale' {
    let follows: boolean | 'motionScale' = false;
    for (let i = 0; i < behaviors.length; i++) {
        const behavior = behaviors[i];
        if (behavior.followEmitter?.() === true && follows !== true) {
            follows = behavior.followsScaleOnly?.() === true ? 'motionScale' : true;
        }
    }
    return follows;
}

function runStep(
    step: FusionStep,
    behaviors: Behavior[],
    particles: Particle[],
    count: number,
    delta: number,
    store: ParticleStore
): void {
    if (step.run !== undefined) {
        step.run(behaviors, particles, count, delta, store);
        return;
    }
    const behavior = step.behaviors[0];
    if (step.updateAll === true) {
        behavior.updateAll!(particles, count, delta);
        return;
    }
    for (let from = 0; from < count; from += BLOCK) {
        const end = Math.min(from + BLOCK, count);
        // Always so; asking it keeps the reading from being optimised away.
        if (touch(particles, from, end) >= 0) {
            updateBlock(behavior, particles, from, end, delta);
        }
    }
}

/** Particles {@link runStep} gives a behavior of the user's own at a time. */
const BLOCK = 64;

/**
 * Reads the row of every particle from `from` to `end`, and returns a number that is not negative.
 * Deaths have left the objects in any order in memory: in a loop this short the processor waits for
 * many of them at once, where it would wait for one after the other while it updates them.
 */
function touch(particles: Particle[], from: number, end: number): number {
    let sum = 0;
    for (let i = from; i < end; i++) {
        sum ^= (particles[i] as StoreBackedParticle).storeIndex;
    }
    return sum;
}

function updateBlock(behavior: Behavior, particles: Particle[], from: number, end: number, delta: number): void {
    for (let i = from; i < end; i++) {
        const particle = particles[i];
        // Inlined `died` — this runs once per behavior per particle.
        if (particle.age < particle.life) {
            behavior.update(particle, delta);
        }
    }
}

/**
 * Tells `behaviors` (each has a `particleDied`) of the particles among the first `count` that die in
 * the step of `delta` seconds: once all behaviors have run, and before the motion that would take
 * a particle on from where it ended. One that is ended after its turn here, by a behavior told of
 * another or by a listener, is told of in the next step: {@link integrateSprites} and
 * {@link removeDeadTrails} leave it until then.
 */
export function tellDeaths(
    system: IParticleSystem,
    behaviors: ReadonlyArray<Behavior>,
    particles: Particle[],
    count: number,
    delta: number,
    store: ParticleStore
): void {
    // A behavior told may clear the system: what is gone then has not died.
    for (let i = 0; i < Math.min(count, system.particleNum); i++) {
        // Read anew each time: it may also emit into the system, whose store then grows.
        const {scalars} = store;
        const scalar = i * ParticleStore.SCALAR_STRIDE;
        // By the columns alone for the many that live on: their objects lie all over memory.
        const dies = scalars[scalar + ParticleStore.AGE] + delta >= scalars[scalar + ParticleStore.LIFE];
        if (!dies) {
            // Something else may have given one told of more life.
            store.told[i] = 0;
        } else if (store.told[i] === 0) {
            store.told[i] = 1;
            const particle = particles[i] as SpriteParticle | TrailParticle;
            for (let j = 0; j < behaviors.length; j++) {
                behaviors[j].particleDied!(particle);
            }
            // One of them may have given it more life, be it for a step.
            particle.store.told[particle.storeIndex] = particle.age + delta >= particle.life ? 1 : 0;
        }
    }
}

/**
 * Moves a dead particle's slot and row to the end of the live range, so slot k always owns
 * row k and the live particles stay one contiguous range the renderer copies as is. Returns
 * the particle that died.
 */
function retire(particles: Particle[], store: ParticleStore, i: number, last: number): Particle {
    const particle = particles[i];
    const survivor = particles[last] as StoreBackedParticle;
    particles[i] = survivor;
    particles[last] = particle;
    if (i !== last) {
        store.swapRows(i, last);
        survivor.tradeRows(particle as StoreBackedParticle);
    }
    leavePlay(particle);
    return particle;
}

/**
 * What a ring buffer does to a particle at the end of its life (see `RingBufferMode`): `pause`
 * holds it frozen at its end, else it goes back to `loopStart` (a fraction of its life) once it
 * reaches `loopEnd`.
 */
export interface RingBufferStep {
    /** Freeze at the end of life rather than loop. */
    pause: boolean;
    /** Where a looping particle goes back to, a fraction of its life, 0 to 1. */
    loopStart: number;
    /**
     * Where a looping particle goes back from, a fraction of its life, `loopStart` to 1. Equal to
     * `loopStart`, the particle is held there.
     */
    loopEnd: number;
}

/** The least age a held particle keeps, as a fraction of its life: past 0, a newborn's age. */
const HELD_AGE = 1e-6;

/**
 * The age a looping ring particle is held at, or Infinity when it loops: a loop range of no
 * length holds it at that point of its life, as a pause does at the end.
 */
function holdAge(ring: RingBufferStep, life: number): number {
    return ring.loopEnd > ring.loopStart ? Infinity : Math.max(ring.loopEnd, HELD_AGE) * life;
}

/**
 * Has the newborn in row `i` stand still until its first step. The renderer carries on what the last
 * step changed, and a row keeps that of the particle it held before: one born between two steps, or
 * by another system's step, would be drawn elsewhere until its own came.
 */
export function standStill(store: ParticleStore, i: number): void {
    const o3 = i * 3;
    collapse(store.previousPosition, store.position, o3, 3);
    collapse(store.previousSize, store.size, o3, 3);
    collapse(store.previousColor, store.color, i * 4, 4);
    if (store.previousVelocity.length > 0) {
        collapse(store.previousVelocity, store.velocity, o3, 3);
    }
    if (store.animatedVelocity.length > 0) {
        store.animatedVelocity.fill(0, o3, o3 + 3);
        store.previousAnimatedVelocity.fill(0, o3, o3 + 3);
    }
    if (store.customData.length > 0) {
        collapseCustomData(store.previousCustomData, store.customData, i);
    }
}

/** Drops the last step's turn from row `i`: the renderer would go on carrying the particle along it. */
export function stopTurning(store: ParticleStore, i: number): void {
    store.angularVelocity[i] = 0;
    const turns = store.angularVelocityQuaternion;
    if (turns.length > 0) {
        turns.fill(0, i * 4, i * 4 + 3);
        turns[i * 4 + 3] = 1;
    }
}

/** What the last run of particles reached: the least x, y and z, the greatest, the size and the speed squared. */
const ran = new Float64Array(8);

// The loops most particles go through, each a function of its own: V8 shares the processor's registers
// out over a whole function, and among the many cases of `integrateSprites` these ran out of them.

/**
 * Moves and ages the particles from row `i` on, up to the first that is newborn or ends in this step,
 * and returns its row, or `count`. Leaves the speed in {@link ran}.
 */
function moveRun(store: ParticleStore, i: number, count: number, delta: number): number {
    const {scalars, position: positions, velocity: velocities} = store;
    const stride = ParticleStore.SCALAR_STRIDE;
    let maxSpeedSq = 0;
    for (; i < count; i++) {
        const o = i * 3;
        const s = i * stride;
        const age = scalars[s + ParticleStore.AGE];
        const aged = age + delta;
        if (age === 0 || aged >= scalars[s + ParticleStore.LIFE]) {
            break;
        }
        const step = delta * scalars[s + ParticleStore.SPEED_MODIFIER];
        const vx = velocities[o];
        const vy = velocities[o + 1];
        const vz = velocities[o + 2];
        positions[o] += vx * step;
        positions[o + 1] += vy * step;
        positions[o + 2] += vz * step;
        maxSpeedSq = Math.max(maxSpeedSq, vx * vx + vy * vy + vz * vz);
        scalars[s + ParticleStore.AGE] = aged;
    }
    ran[7] = maxSpeedSq;
    return i;
}

/** {@link moveRun} that leaves all of {@link ran}. */
function measureRun(store: ParticleStore, i: number, count: number, delta: number): number {
    const {scalars, position: positions, velocity: velocities, size: sizes} = store;
    const stride = ParticleStore.SCALAR_STRIDE;
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    let maxSize = 0;
    let maxSpeedSq = 0;
    for (; i < count; i++) {
        const o = i * 3;
        const s = i * stride;
        const age = scalars[s + ParticleStore.AGE];
        const aged = age + delta;
        if (age === 0 || aged >= scalars[s + ParticleStore.LIFE]) {
            break;
        }
        const step = delta * scalars[s + ParticleStore.SPEED_MODIFIER];
        const vx = velocities[o];
        const vy = velocities[o + 1];
        const vz = velocities[o + 2];
        const x = positions[o] + vx * step;
        const y = positions[o + 1] + vy * step;
        const z = positions[o + 2] + vz * step;
        positions[o] = x;
        positions[o + 1] = y;
        positions[o + 2] = z;
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
        minZ = Math.min(minZ, z);
        maxZ = Math.max(maxZ, z);
        maxSize = Math.max(maxSize, sizes[o], sizes[o + 1], sizes[o + 2]);
        maxSpeedSq = Math.max(maxSpeedSq, vx * vx + vy * vy + vz * vz);
        scalars[s + ParticleStore.AGE] = aged;
    }
    ran[0] = minX;
    ran[1] = minY;
    ran[2] = minZ;
    ran[3] = maxX;
    ran[4] = maxY;
    ran[5] = maxZ;
    ran[6] = maxSize;
    ran[7] = maxSpeedSq;
    return i;
}

/**
 * The sprite path's step after the behaviors, as one pass over the columns that does three
 * things, none of which touches a particle object until a death. Returns the live count.
 *
 * Newborns were snapshotted with their spawn size and colour, before SizeOverLife and
 * ColorOverLife ran. That false jump would be extrapolated by the renderer when the residual is
 * negative (common with the rounded fixed step) and flash the start appearance at the emitter,
 * so the snapshot is collapsed onto the curves' t=0 value. Age is still 0 at that point; the
 * same iteration then ages it.
 *
 * Position is integrated along the velocity.
 *
 * A particle whose age reached its life is swapped with the last live one, rows included. The
 * survivor moved into the slot has not been visited yet, so the slot is processed again. With
 * `tells`, for a system whose behaviors {@link tellDeaths} tells, one that they were not told of
 * stays, as does one that `staysOn` holds for a step, see {@link removeEnded}. With a `ring` buffer no
 * particle dies: it is frozen at the end of its life, or sent back
 * into it.
 *
 * The bounds fall out of the same pass. Measuring every particle on every step costs about as
 * much as the integration itself, so the full measurement runs every few steps; in between,
 * newborns extend the last bounds and the fastest particle seen since pads them for the motion,
 * which keeps them conservative.
 */
export function integrateSprites(
    delta: number,
    particles: Particle[],
    store: ParticleStore,
    liveParticleCount: number,
    collapseSize: boolean,
    collapseColor: boolean,
    bounds: BoundsTracker,
    settings: BoundsSettings,
    onDied: DeathListener | undefined,
    tells: boolean,
    ring?: RingBufferStep,
    staysOn?: StaysOn
): number {
    const scalars = store.scalars;
    const pause = ring !== undefined && ring.pause;
    const stride = ParticleStore.SCALAR_STRIDE;
    const positions = store.position;
    const velocities = store.velocity;
    const prevSize = store.previousSize;
    const curSize = store.size;
    const prevColor = store.previousColor;
    const curColor = store.color;
    const measure = bounds.due;
    const carriedMin = bounds.min;
    const carriedMax = bounds.max;
    let minX = measure ? Infinity : carriedMin.x;
    let minY = measure ? Infinity : carriedMin.y;
    let minZ = measure ? Infinity : carriedMin.z;
    let maxX = measure ? -Infinity : carriedMax.x;
    let maxY = measure ? -Infinity : carriedMax.y;
    let maxZ = measure ? -Infinity : carriedMax.z;
    let maxSize = measure ? 0 : bounds.maxSize;
    let maxSpeedSq = measure ? 0 : bounds.maxSpeedSq;
    const animated = store.animatedVelocity;
    const previousAnimated = store.previousAnimatedVelocity;
    const hasAnimated = animated.length > 0;
    const curCustom = store.customData;
    const prevCustom = store.previousCustomData;
    const hasCustom = curCustom.length > 0;
    // Most particles are neither born nor end in a step and do nothing but move and age: every run of
    // those goes at a third of what the rest asks of each.
    const runs = ring === undefined && !hasAnimated;
    for (let i = 0; i < liveParticleCount; i++) {
        if (runs) {
            if (measure) {
                i = measureRun(store, i, liveParticleCount, delta);
                minX = Math.min(minX, ran[0]);
                minY = Math.min(minY, ran[1]);
                minZ = Math.min(minZ, ran[2]);
                maxX = Math.max(maxX, ran[3]);
                maxY = Math.max(maxY, ran[4]);
                maxZ = Math.max(maxZ, ran[5]);
                maxSize = Math.max(maxSize, ran[6]);
            } else {
                i = moveRun(store, i, liveParticleCount, delta);
            }
            maxSpeedSq = Math.max(maxSpeedSq, ran[7]);
            if (i >= liveParticleCount) {
                break;
            }
        }
        const scalar = i * stride;
        let age = scalars[scalar + ParticleStore.AGE];
        const offset = i * 3;
        const track = measure || age === 0;
        if (age === 0) {
            // A newborn has no last step: its shape starts from this one's.
            if (hasAnimated) {
                previousAnimated[offset] = animated[offset];
                previousAnimated[offset + 1] = animated[offset + 1];
                previousAnimated[offset + 2] = animated[offset + 2];
            }
            if (collapseSize) {
                prevSize[offset] = curSize[offset];
                prevSize[offset + 1] = curSize[offset + 1];
                prevSize[offset + 2] = curSize[offset + 2];
            }
            if (collapseColor) {
                const o4 = i * 4;
                prevColor[o4] = curColor[o4];
                prevColor[o4 + 1] = curColor[o4 + 1];
                prevColor[o4 + 2] = curColor[o4 + 2];
                prevColor[o4 + 3] = curColor[o4 + 3];
            }
            if (hasCustom) {
                collapseCustomData(prevCustom, curCustom, i);
            }
        }
        const life = scalars[scalar + ParticleStore.LIFE];
        // Frozen until a newborn replaces it, no motion and no ageing: at the end of its life when
        // paused, or at a loop range of no length, held a hair past 0 so Birth fires only once.
        const hold = ring === undefined ? Infinity : pause ? life : holdAge(ring, life);
        const frozen = age >= hold;
        // One that a behavior has ended goes no further either.
        const still = frozen || (ring === undefined && age >= life);
        const step = still ? 0 : delta * scalars[scalar + ParticleStore.SPEED_MODIFIER];
        const vx = velocities[offset];
        const vy = velocities[offset + 1];
        const vz = velocities[offset + 2];
        const x = positions[offset] + vx * step;
        const y = positions[offset + 1] + vy * step;
        const z = positions[offset + 2] + vz * step;
        positions[offset] = x;
        positions[offset + 1] = y;
        positions[offset + 2] = z;
        if (track) {
            minX = Math.min(minX, x);
            maxX = Math.max(maxX, x);
            minY = Math.min(minY, y);
            maxY = Math.max(maxY, y);
            minZ = Math.min(minZ, z);
            maxZ = Math.max(maxZ, z);
            maxSize = Math.max(maxSize, Math.max(curSize[offset], Math.max(curSize[offset + 1], curSize[offset + 2])));
        }
        // Speed is tracked every step: it bounds how far the particles
        // can have moved since the last measurement. A behavior's direct move counts too.
        if (frozen) {
            if (age >= life) {
                // Past its end the behaviors leave it be, and the last turn they gave it would
                // stand; one held before that they go on turning.
                stopTurning(store, i);
            }
            continue;
        }
        if (hasAnimated) {
            const ax = vx + animated[offset];
            const ay = vy + animated[offset + 1];
            const az = vz + animated[offset + 2];
            maxSpeedSq = Math.max(maxSpeedSq, ax * ax + ay * ay + az * az);
        } else {
            maxSpeedSq = Math.max(maxSpeedSq, vx * vx + vy * vy + vz * vz);
        }
        age += delta;
        scalars[scalar + ParticleStore.AGE] = age;
        if (ring !== undefined) {
            if (age > hold) {
                scalars[scalar + ParticleStore.AGE] = hold;
            } else if (!pause && hold === Infinity && age >= ring.loopEnd * life) {
                const loopStart = ring.loopStart * life;
                const wrapped = loopStart + ((age - ring.loopEnd * life) % ((ring.loopEnd - ring.loopStart) * life));
                // Never exactly 0, which is a newborn's age: Birth sub emitters would fire again.
                scalars[scalar + ParticleStore.AGE] = wrapped > 0 ? wrapped : HELD_AGE * life;
                // The jump back is not motion: the renderer must not extrapolate size, colour or custom
                // data across it.
                prevSize[offset] = curSize[offset];
                prevSize[offset + 1] = curSize[offset + 1];
                prevSize[offset + 2] = curSize[offset + 2];
                const o4 = i * 4;
                prevColor[o4] = curColor[o4];
                prevColor[o4 + 1] = curColor[o4 + 1];
                prevColor[o4 + 2] = curColor[o4 + 2];
                prevColor[o4 + 3] = curColor[o4 + 3];
                if (hasCustom) {
                    collapseCustomData(prevCustom, curCustom, i);
                }
            }
        } else if (age >= life && (!tells || store.told[i] !== 0)) {
            // One that was ended before its time goes at once.
            if (staysOn !== undefined && !still && staysOn(particles[i])) {
                continue;
            }
            const particle = retire(particles, store, i, liveParticleCount - 1);
            liveParticleCount--;
            i--;
            if (onDied !== undefined) {
                onDied(particle);
            }
        }
    }
    bounds.store(
        liveParticleCount,
        measure,
        minX,
        minY,
        minZ,
        maxX,
        maxY,
        maxZ,
        maxSize,
        maxSpeedSq,
        settings.rendererSettings,
        settings.rendererEmitterSettings,
        settings.worldSpace,
        delta,
        settings._ownFrames && !settings.worldSpace
    );
    return liveParticleCount;
}

/**
 * Removes the sprite particles of `system` that the last step held at the end of their life, the way
 * that step would have: before anything else happens to the system, so that all is from here on as if
 * they had gone then. Only the order of the particles may be another, where that step removed those of
 * one play and held those of another. With `tells`, one the behaviors were not told of was not held.
 */
export function removeEnded(
    system: {readonly particles: Particle[]; readonly store: ParticleStore; liveCount: number},
    tells: boolean,
    onDied: DeathListener | undefined
): void {
    const {particles, store} = system;
    // Counted down one by one: a listener may clear the system.
    for (let i = 0; i < system.liveCount; i++) {
        const particle = particles[i];
        if (particle.age >= particle.life && (!tells || store.told[i] !== 0)) {
            retire(particles, store, i, --system.liveCount);
            i--;
            onDied?.(particle);
        }
    }
}

/** Copies `length` numbers from `start` on of what a particle is now over what it was. */
function collapse(previous: Float32Array, current: Float32Array, start: number, length: number): void {
    for (let o = start; o < start + length; o++) {
        previous[o] = current[o];
    }
}

/** A newborn's custom data starts from this step's: it has no last step to carry on from. */
function collapseCustomData(previous: Float32Array, current: Float32Array, row: number): void {
    const stride = ParticleStore.CUSTOM_DATA_STRIDE;
    collapse(previous, current, row * stride, stride);
}

/** The newborn collapse of the trail path, see {@link integrateSprites}; trails keep their history on the objects, so it is its own pass. */
export function collapseTrailNewborns(
    store: ParticleStore,
    particleCount: number,
    snapshotSize: boolean,
    snapshotColor: boolean
): void {
    const scalars = store.scalars;
    const stride = ParticleStore.SCALAR_STRIDE;
    const prevSize = store.previousSize;
    const curSize = store.size;
    const prevColor = store.previousColor;
    const curColor = store.color;
    for (let i = 0, o3 = 0, o4 = 0, s = 0; i < particleCount; i++, o3 += 3, o4 += 4, s += stride) {
        if (scalars[s + ParticleStore.AGE] !== 0) {
            continue;
        }
        if (snapshotSize) {
            prevSize[o3] = curSize[o3];
            prevSize[o3 + 1] = curSize[o3 + 1];
            prevSize[o3 + 2] = curSize[o3 + 2];
        }
        if (snapshotColor) {
            prevColor[o4] = curColor[o4];
            prevColor[o4 + 1] = curColor[o4 + 1];
            prevColor[o4 + 2] = curColor[o4 + 2];
            prevColor[o4 + 3] = curColor[o4 + 3];
        }
        if (store.customData.length > 0) {
            collapseCustomData(store.previousCustomData, store.customData, i);
        }
    }
}

/**
 * Moves and ages the trail particles: a trail that follows its local origin stays where it was
 * emitted relative to the emitter every step, any other moves along its velocity. A world-space
 * system holds it there by the emitter's matrix; a local-space one keeps its local position as it
 * is, since its positions are in the frame the emitter (or, for a sub emission, the parent
 * particle) carries: the renderer, or `recordWorldSpace`, brings them to the world once. One that
 * dies in this step stays where the behaviors left it, and while its ribbon fades.
 */
export function moveTrails(
    delta: number,
    particles: Particle[],
    store: ParticleStore,
    particleCount: number,
    followLocalOrigin: boolean,
    worldSpace: boolean,
    emitterMatrix: Matrix4
): void {
    if (followLocalOrigin) {
        for (let i = 0; i < particleCount; i++) {
            const particle = particles[i] as TrailParticle;
            particle._ended = particle.died;
            particle.age += delta;
            if (particle.died) {
                continue;
            }
            if (particle.localPosition) {
                particle.position.copy(particle.localPosition);
                if (worldSpace) {
                    particle.position.applyMatrix4(particle.parentMatrix ?? emitterMatrix);
                }
            } else {
                particle.position.addScaledVector(particle.velocity, delta * particle.speedModifier);
            }
        }
        return;
    }
    const scalars = store.scalars;
    const stride = ParticleStore.SCALAR_STRIDE;
    const positions = store.position;
    const velocities = store.velocity;
    for (let i = 0, offset = 0, scalar = 0; i < particleCount; i++, offset += 3, scalar += stride) {
        const life = scalars[scalar + ParticleStore.LIFE];
        const age = scalars[scalar + ParticleStore.AGE];
        scalars[scalar + ParticleStore.AGE] = age + delta;
        if (age + delta < life) {
            const step = delta * scalars[scalar + ParticleStore.SPEED_MODIFIER];
            positions[offset] += velocities[offset] * step;
            positions[offset + 1] += velocities[offset + 1] * step;
            positions[offset + 2] += velocities[offset + 2] * step;
        } else {
            (particles[i] as TrailParticle)._ended = age >= life;
        }
    }
}

/**
 * Records the sample of this step of `delta` seconds into each trail's history: its position (in
 * world space when the trail asks for it and the system is not already there) and, for a swept
 * trail, the side axis as the emitter holds it, in the space the positions are recorded in. With a
 * minimum vertex distance the newest sample follows the particle until it is that far from the
 * sample before; samples older than the trail's lifetime are dropped from the tail. A trail fades
 * from its tail from the step its particle dies in, at the pace it was laid: a sample a step, or by
 * the samples' age where a minimum distance has them several steps apart, less the time the particle
 * stood still at its end. In that first step it gets a last sample only where something, a collision
 * say, ended the particle elsewhere. One that dies of age is partway through its step: what carried it,
 * a VelocityOverLife or the emitter, did, and its own velocity did not. One that dies with its particle
 * has its history emptied instead, so the removal pass takes it this same step.
 */
export function recordTrailHistory(
    delta: number,
    particles: Particle[],
    particleCount: number,
    trailSettings: TrailSettings,
    worldSpace: boolean,
    emitterMatrix: Matrix4
): void {
    const dieWithParticle = trailSettings.dieWithParticle;
    // A world-space system records world positions already.
    const recordWorldSpace = Boolean(trailSettings.recordWorldSpace) && !worldSpace;
    const sideAxis = trailSettings.sideAxis;
    const sidesInWorld = worldSpace || recordWorldSpace;
    const minDistance = trailMinVertexDistance(trailSettings);
    const lifetime = trailLifetime(trailSettings);
    // A hair more than the samples are apart: a sum of steps may be off by a rounding either way.
    const slack = delta / 256;
    for (let i = 0; i < particleCount; i++) {
        const trail = particles[i] as TrailParticle;
        const {died} = trail;
        const records =
            !died || (trail._ended && !trail._fading && !endsAtHead(trail, recordWorldSpace, emitterMatrix));
        if (died && !trail._fading) {
            trail._lasts = spanAtDeath(trail, lifetime) + slack;
        }
        trail._fading = died;
        trail._trailAge += delta;
        if (dieWithParticle && died) {
            trail.resetHistory();
            continue;
        }
        if (records) {
            trail.record(followsParticle(trail, minDistance), !recordWorldSpace);
        }
        const byAge = died && minDistance > 0;
        if (died && !byAge) {
            trail.dropOldest();
        }
        if (recordWorldSpace && records) {
            newestToWorld(trail, emitterMatrix);
        }
        if (minDistance > 0 && records) {
            noteMove(trail, minDistance);
        }
        if (!byAge && lifetime !== Infinity) {
            const ages = trail.historyAges;
            const age = trail._trailAge;
            while (trail.historyCount > 0 && age - ages[trail.getHistoryIndex(0)] > lifetime) {
                trail.dropOldest();
            }
        }
        if (sideAxis && records) {
            trail.ensureSideHistory();
            const offset = ((trail.historyHead + trail.historyCapacity - 1) % trail.historyCapacity) * 3;
            const sides = trail.historySides;
            let x = sideAxis.x;
            let y = sideAxis.y;
            let z = sideAxis.z;
            if (sidesInWorld) {
                const m = (trail.parentMatrix ?? emitterMatrix).elements;
                const tx = m[0] * x + m[4] * y + m[8] * z;
                const ty = m[1] * x + m[5] * y + m[9] * z;
                z = m[2] * x + m[6] * y + m[10] * z;
                x = tx;
                y = ty;
            }
            sides[offset] = x;
            sides[offset + 1] = y;
            sides[offset + 2] = z;
        }
        // Last, as the piece it cuts may end at the sample just recorded.
        if (byAge) {
            if (trail._lasts > lifetime + slack) {
                trail._lasts = lifetime + slack;
            }
            endWhereItStopped(trail);
            if (dropExpired(trail)) {
                cutLook(trail);
                cutTail(trail);
            }
        }
    }
}

/**
 * How long the samples of `trail` last once its particle has died, in seconds: as long as they span
 * then, so its tail moves on at once; or the trail's lifetime where that dropped the sample before
 * the oldest, which is then only the next one after the place the trail reaches back to.
 */
function spanAtDeath(trail: TrailParticle, lifetime: number): number {
    if (trail.historyCount === 0) {
        return 0;
    }
    const {historyAges: ages, _trailAge: now} = trail;
    const tail = trail.getHistoryIndex(0);
    // A sample that expired is still in its slot. One that a full history dropped is not: a newer one
    // went there, which a collision may have taken back. The distances are counted from the first
    // sample, before which there is none.
    const before = ages[tail > 0 ? tail - 1 : trail.historyCapacity - 1];
    const expired = trail.historyDistances[tail] > 0 && before < ages[tail];
    return expired ? Math.min(lifetime, now - before) : now - ages[tail];
}

/**
 * Notes when the newest sample of `trail` last went anywhere, by more than a 64th of `minDistance`
 * since it was noted before: one that creeps on at a steady pace is never taken to have stopped
 * sooner than by as little of the time its last piece took.
 */
function noteMove(trail: TrailParticle, minDistance: number): void {
    const to = trail.historyDistances[trail.getHistoryIndex(trail.historyCount - 1)];
    if (Math.abs(to - trail._movedTo) * 64 > minDistance) {
        trail._movedTo = to;
        trail._movedAt = trail._trailAge;
    }
}

/**
 * Has the newest sample of `trail`, whose particle is dead, be from when that particle stopped. It was
 * recorded anew for as long as the particle stood there, and the ribbon would take that long to go.
 */
function endWhereItStopped(trail: TrailParticle): void {
    const count = trail.historyCount;
    if (count > 0) {
        const newest = trail.getHistoryIndex(count - 1);
        if (trail.historyAges[newest] > trail._movedAt) {
            trail.historyAges[newest] = trail._movedAt;
        }
    }
}

// The samples of a trail that go by their age, by its `_lasts`. Numbers are read off the trail in
// each of these rather than handed from one to the next, which would allocate them.

/**
 * Drops the samples of `trail` whose whole piece of the ribbon has lasted its time. Returns whether
 * the oldest piece left has in part, and is to be cut there ({@link cutTail}) rather than dropped once
 * its younger end goes too: with samples far apart, the tail would jump.
 */
export function dropExpired(trail: TrailParticle): boolean {
    const ages = trail.historyAges;
    const since = trail._trailAge - trail._lasts;
    while (trail.historyCount > 1 && ages[trail.getHistoryIndex(1)] <= since) {
        trail.dropOldest();
    }
    if (trail.historyCount === 0 || ages[trail.getHistoryIndex(0)] >= since) {
        return false;
    }
    if (trail.historyCount === 1) {
        trail.dropOldest();
        return false;
    }
    return true;
}

/** Moves the oldest sample of `trail` to where the ribbon is as old as its samples last. */
export function cutTail(trail: TrailParticle): void {
    const {historyAges: ages, historyPositions: positions, historyDistances: distances} = trail;
    const tail = trail.getHistoryIndex(0);
    const next = trail.getHistoryIndex(1);
    const since = trail._trailAge - trail._lasts;
    const cut = (since - ages[tail]) / (ages[next] - ages[tail]);
    for (let i = 0; i < 3; i++) {
        positions[tail * 3 + i] += (positions[next * 3 + i] - positions[tail * 3 + i]) * cut;
    }
    const off = (distances[next] - distances[tail]) * cut;
    distances[tail] += off;
    trail._tailCut += off;
    ages[tail] = since;
}

/**
 * Gives the oldest sample of `trail` the width, colour and side that the ribbon has where
 * {@link cutTail}, which comes after it, moves that sample. Only for a trail whose particle is dead:
 * behaviors have shaped it for the last time.
 */
function cutLook(trail: TrailParticle): void {
    const {historyAges: ages, historySizes: sizes, historyColors: colors, historySides: sides} = trail;
    const tail = trail.getHistoryIndex(0);
    const next = trail.getHistoryIndex(1);
    const cut = (trail._trailAge - trail._lasts - ages[tail]) / (ages[next] - ages[tail]);
    sizes[tail] += (sizes[next] - sizes[tail]) * cut;
    for (let i = 0; i < 4; i++) {
        colors[tail * 4 + i] += (colors[next * 4 + i] - colors[tail * 4 + i]) * cut;
    }
    if (sides.length > 0) {
        for (let i = 0; i < 3; i++) {
            sides[tail * 3 + i] += (sides[next * 3 + i] - sides[tail * 3 + i]) * cut;
        }
    }
}

/**
 * Whether the newest sample of `trail` still follows its particle: until it is `minDistance` from the
 * sample before it. Then it is fixed where it is and this step's sample starts a new one.
 */
export function followsParticle(trail: TrailParticle, minDistance: number): boolean {
    const count = trail.historyCount;
    if (!(minDistance > 0) || count < 2) {
        return false;
    }
    const distances = trail.historyDistances;
    return distances[trail.getHistoryIndex(count - 1)] - distances[trail.getHistoryIndex(count - 2)] < minDistance;
}

/** Brings the sample just recorded into the world, by the frame its particle lives in, and measures it there. */
export function newestToWorld(trail: TrailParticle, emitterMatrix: Matrix4): void {
    const offset = ((trail.historyHead + trail.historyCapacity - 1) % trail.historyCapacity) * 3;
    const positions = trail.historyPositions;
    tempV.set(positions[offset], positions[offset + 1], positions[offset + 2]);
    tempV.applyMatrix4(trail.parentMatrix ?? emitterMatrix);
    positions[offset] = tempV.x;
    positions[offset + 1] = tempV.y;
    positions[offset + 2] = tempV.z;
    trail.measureHeadDistance();
}

/**
 * Whether the newest sample of `trail` is where its particle is now, but for a 32nd of the way from
 * the sample before: the surface a resolver ends a particle on is found to a 64th of a step, and a
 * piece as short as that may point anywhere, and turn the end of the ribbon.
 */
export function endsAtHead(trail: TrailParticle, recordWorldSpace: boolean, emitterMatrix: Matrix4): boolean {
    const count = trail.historyCount;
    if (count === 0) {
        return false;
    }
    const {x, y, z} = trail.position;
    tempV.set(x, y, z);
    if (recordWorldSpace) {
        tempV.applyMatrix4(trail.parentMatrix ?? emitterMatrix);
    }
    const newest = trail.getHistoryIndex(count - 1);
    const {historyPositions: positions, historyDistances: distances} = trail;
    const dx = Math.fround(tempV.x) - positions[newest * 3];
    const dy = Math.fround(tempV.y) - positions[newest * 3 + 1];
    const dz = Math.fround(tempV.z) - positions[newest * 3 + 2];
    const near = count > 1 ? (distances[newest] - distances[trail.getHistoryIndex(count - 2)]) / 32 : 0;
    return dx * dx + dy * dy + dz * dz <= near * near;
}

/**
 * Retires each trail particle that has died and whose ribbon has faded out (an empty history),
 * the same swap as the sprite path. With `tells`, for a system whose behaviors {@link tellDeaths}
 * tells, one that they were not told of stays. Returns the live count.
 */
export function removeDeadTrails(
    particles: Particle[],
    store: ParticleStore,
    liveParticleCount: number,
    onDied: DeathListener | undefined,
    tells: boolean
): number {
    const scalars = store.scalars;
    const stride = ParticleStore.SCALAR_STRIDE;
    for (let i = 0; i < liveParticleCount; i++) {
        const particle = particles[i] as TrailParticle;
        const scalar = i * stride;
        if (scalars[scalar + ParticleStore.AGE] < scalars[scalar + ParticleStore.LIFE]) {
            continue;
        }
        if (!tells) {
            // A behavior that joins while its ribbon fades is not to hear of it.
            store.told[i] = 1;
        }
        if (store.told[i] !== 0 && particle.historyCount === 0) {
            retire(particles, store, i, liveParticleCount - 1);
            liveParticleCount--;
            i--;
            if (onDied !== undefined) {
                onDied(particle);
            }
        }
    }
    return liveParticleCount;
}
