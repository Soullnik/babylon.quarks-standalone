import type {EmissionState, GeneratorMemory, Particle, ParticlePlay, RandomSource, ShapeProgress} from 'quarks.core';
import {Matrix4, Vector3} from 'quarks.core';
import type {ParticleSystem} from '../ParticleSystem';
import type {EmitterMatrix} from './emitterMatrix';
import {EmitterMotion} from './EmitterMotion';
import type {ScalingMode} from './types';

/**
 * What the emission into a system, or for one play in it, has come to since the system's last step:
 * nothing, no birth yet but one due by the next step, or a birth. A particle at the end of its life
 * waits for one that is due, see `ParticleSystem._births`.
 * @internal
 */
export type Births = typeof NO_BIRTH | typeof BIRTH_DUE | typeof BORN;
export const NO_BIRTH = 0;
export const BIRTH_DUE = 1;
export const BORN = 2;

/**
 * What a system emits for one play of a `SharedEffect`: the emission it would run at its own
 * emitter, as an effect started where the play stands runs it. Taken again for a later play once
 * nothing of the last one is alive.
 * @internal
 */
export class PlayEmission implements EmissionState {
    burstIndex = 0;
    burstWaveIndex = 0;
    readonly burstWaves: number[] = [];
    burstParticleIndex = 0;
    burstParticleCount = 0;
    isBursting = false;
    time = 0;
    waitEmiting = 0;
    travelDistance = 0;
    readonly shapeProgress: ShapeProgress = {value: 0, memory: []};
    previousWorldPos?: Vector3;
    play?: ParticlePlay;
    /** Whether it emits nothing more. */
    ended = true;
    /** Whether it has yet to be warmed up, in a system that prewarms. */
    cold = false;
    /** As `ParticleSystem._births`, of this play. */
    _births: Births = NO_BIRTH;
    /** What a seeded system rolls on for this play, from its seed on; the system's own source without. */
    random?: RandomSource;
    /** What the system-level generators rolled for this play, see `EmissionController.memory`. */
    readonly memory: GeneratorMemory = [];
    /**
     * Where the system emits from for this play, and what carries the particles that live in its
     * space: while a step runs, where the play is at that step, else where it is now.
     */
    readonly frame = new Matrix4();
    /** As `ParticleSystem.emitterVelocity`, of this play. */
    readonly velocity = new Vector3();
    private readonly motion = new EmitterMotion();
    private readonly position = new Vector3();
    private stood = false;
    /** Whether the play moved in the last frame measured. */
    private goes = false;
    private delayLeft = 0;

    /** @param placed - Where the play has the system's emitter. */
    constructor(readonly placed: EmitterMatrix) {}

    /** Starts over for `play`, first emitting once `delay` seconds are over, or never unless it `emits`. */
    begin(play: ParticlePlay, delay: number, emits: boolean): void {
        this.play = play;
        this.burstIndex = 0;
        this.burstWaveIndex = 0;
        this.burstWaves.length = 0;
        this.burstParticleIndex = 0;
        this.burstParticleCount = 0;
        this.isBursting = false;
        this.time = 0;
        this.waitEmiting = 0;
        this.travelDistance = 0;
        this.shapeProgress.value = 0;
        this.shapeProgress.memory.length = 0;
        this.ended = !emits;
        this.cold = emits;
        this._births = NO_BIRTH;
        this.delayLeft = delay > 0 ? delay : 0;
        this.forgetWay();
        this.velocity.set(0, 0, 0);
    }

    /** Has the next frame take the play for placed where it finds it, not moved there. */
    forgetWay(): void {
        this.motion.forget();
        this.previousWorldPos = undefined;
        this.stood = false;
    }

    /** Takes where the play is now. */
    follow(mode: ScalingMode): void {
        this.frame.copy(this.placed.refresh(mode));
    }

    /** Counts the way to where the first frame finds the play as moved, from where it is now. */
    startHere(mode: ScalingMode): void {
        this.follow(mode);
        const e = this.frame.elements;
        this.position.set(e[12], e[13], e[14]);
        this.stood = true;
        this.motion.startAt(this.frame);
        (this.previousWorldPos ??= new Vector3()).copy(this.position);
    }

    /** Before the steps of a frame `seconds` after the last. */
    beginFrame(seconds: number, steps: number): void {
        const matrix = this.placed.matrix;
        const e = matrix.elements;
        if (this.stood && seconds > 0) {
            this.velocity.set(e[12], e[13], e[14]).sub(this.position).divideScalar(seconds);
            this.goes = isMotion(this.velocity);
        }
        this.position.set(e[12], e[13], e[14]);
        this.stood = true;
        this.motion.beginFrame(matrix, steps);
    }

    /**
     * Goes through a frame `seconds` after the last in which its system, done for now, runs no step.
     * As in a system of its own, the way it sets off with from a standstill counts as motion only
     * once it goes on.
     */
    rest(seconds: number): void {
        const went = this.goes;
        this.beginFrame(seconds, 0);
        this.endFrame();
        if (!went) {
            this.velocity.set(0, 0, 0);
        }
    }

    /** Puts {@link frame} where the play is at the frame's step `step`, counted from 0. */
    toStep(step: number): void {
        this.frame.copy(this.motion.atStep(step));
    }

    /** Whether its start delay, to the nearest step, still holds it back in this step of `delta` seconds. */
    waits(delta: number): boolean {
        if (this.delayLeft <= delta / 2) {
            return false;
        }
        this.delayLeft -= delta;
        // The way it goes meanwhile is owed no particles.
        this.previousWorldPos = undefined;
        return true;
    }

    endFrame(): void {
        this.motion.endFrame();
        this.frame.copy(this.placed.matrix);
    }
}

/** Whether something that goes at `velocity` moves at all. */
export function isMotion(velocity: Vector3): boolean {
    return velocity.x !== 0 || velocity.y !== 0 || velocity.z !== 0;
}

/** How far apart, in parts of one, two scales may be and count as the same: a turned matrix gives its own back not to the last digit. */
const SAME_SCALE = 1e-6;

/** Sorts a system's live particles by where the plays they are of are, for the behaviors that go by it. */
export class PlaySorter {
    /** The particles of each place, the first {@link count} of them in use; none are put in when there is one place. */
    private readonly lists: Particle[][] = [];
    /** The first play at each place. */
    private readonly firsts: number[] = [];
    private readonly scales: number[] = [];
    /** The place of each play. */
    private readonly placeOf: number[] = [];
    private count = 0;

    /**
     * Sorts the first `count` of `particles`, and returns how many places there are: one for each
     * play, or with `scaleOf` one for all the plays it returns the same for.
     */
    sort(
        plays: readonly PlayEmission[],
        particles: readonly Particle[],
        count: number,
        scaleOf?: (emission: PlayEmission) => number
    ): number {
        this.count = 0;
        for (let p = 0; p < plays.length; p++) {
            this.placeOf[p] = scaleOf === undefined ? this.open(p, 0) : this.withScale(p, scaleOf(plays[p]));
        }
        if (this.count > 1) {
            this.fill(plays, particles, count);
        }
        return this.count;
    }

    /** The first play at place `index`. */
    first(index: number): number {
        return this.firsts[index];
    }

    /** The particles at place `index`, when there are several places. */
    at(index: number): Particle[] {
        return this.lists[index];
    }

    private open(play: number, scale: number): number {
        const place = this.count++;
        this.firsts[place] = play;
        this.scales[place] = scale;
        (this.lists[place] ??= []).length = 0;
        return place;
    }

    private withScale(play: number, scale: number): number {
        for (let place = 0; place < this.count; place++) {
            if (Math.abs(this.scales[place] - scale) <= SAME_SCALE * scale) {
                return place;
            }
        }
        return this.open(play, scale);
    }

    private fill(plays: readonly PlayEmission[], particles: readonly Particle[], count: number): void {
        for (let p = 0; p < plays.length; p++) {
            const {play} = plays[p];
            if (play !== undefined) {
                play.place = p;
            }
        }
        const latest = plays.length - 1;
        for (let i = 0; i < count; i++) {
            const particle = particles[i];
            const {play} = particle;
            // One that is of none of them, such as one emitted by hand, goes by the latest, where it was born.
            const of = play?.place !== undefined && plays[play.place]?.play === play ? play.place : latest;
            this.lists[this.placeOf[of]].push(particle);
        }
    }
}

/** A play as the systems it is emitted into know it. @internal */
export interface HostedPlay extends ParticlePlay {
    /** Called before particles of the play are emitted into `system`, which no `SharedEffect` has emit for it. */
    reaches(system: ParticleSystem): void;
}

/** Counts a particle that dies or is dropped out of the play it was emitted for. */
export function leavePlay(particle: Particle): void {
    const play = particle.play;
    if (play !== undefined) {
        play.alive--;
        particle.play = undefined;
    }
}
