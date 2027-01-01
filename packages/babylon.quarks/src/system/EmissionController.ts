import {
    createSeededRandom,
    EmissionState,
    FunctionValueGenerator,
    GeneratorMemory,
    Matrix4,
    PiecewiseBezier,
    random,
    RandomBetweenCurves,
    ValueGenerator,
    Vector3,
    withRandomSource,
} from 'quarks.core';
import {hasEnds, ScalarGenerator, writeEnds} from '../gpu/codecs/generators';
import type {ParticleSystem} from '../ParticleSystem';
import type {ParticleSpawner} from './ParticleSpawner';
import {BIRTH_DUE, BORN, NO_BIRTH, PlayEmission} from './PlayEmission';
import {MAX_FRAME_SECONDS, SIMULATION_STEP} from './SimulationClock';
import type {BurstParameters} from './types';

/** Points sampled over the rest of the cycle when a non-Bezier rate curve is 0 now, to see if it rises later. */
const RATE_LOOKAHEAD_SAMPLES = 64;

/** How long before the end of a loop a burst is still owed by it, in seconds: a wave at the very end is the next loop's first. */
const BEFORE_END = 1e-6;

/** Waves a burst fires per loop: its `cycle`, and never fewer than one. */
export function burstWaveCount(burst: BurstParameters): number {
    return burst.cycle >= 1 ? Math.floor(burst.cycle) : 1;
}

/** Seconds between a burst's waves; a missing or negative interval fires them all at once. */
export function burstInterval(burst: BurstParameters): number {
    return burst.interval > 0 ? burst.interval : 0;
}

const ends = new Float64Array(2);

/**
 * What `generator` gives over time: half way between its two ends, so that the answer is the same
 * each time, or what one start of a copy gives for a generator of its own kind.
 */
function meanOverTime(generator: ScalarGenerator): (t: number) => number {
    if (hasEnds(generator)) {
        return (t) => {
            writeEnds(generator, t, ends, 0);
            return (ends[0] + ends[1]) / 2;
        };
    }
    const memory: GeneratorMemory = [];
    const copy = generator.clone() as ScalarGenerator;
    copy.startGen(memory);
    return (t) => copy.genValue(memory, t);
}

/**
 * Runs `ask` on random numbers of its own, the same each time. A seeded system plays the same
 * effect whether it was asked or not.
 */
function aside<T>(ask: () => T): T {
    return withRandomSource(createSeededRandom(1), ask);
}

/**
 * Decides how many particles a system owes each step and where: the rate over time, the rate
 * over the distance the emitter moved, and the bursts with their repeated waves. It keeps the
 * memory the system-level generators roll into, and hands the spawning to the `ParticleSpawner`.
 * One per system; a sub emission runs through the same controller with the parent particle's
 * `EmissionState`.
 */
export class EmissionController {
    /**
     * The memory the system-level generators (rates, burst counts, start delay) roll into. Emptied
     * on every restart, and rolled again by {@link rollGenerators}.
     */
    readonly memory: GeneratorMemory = [];

    private readonly temp = new Vector3();

    constructor(
        private readonly system: ParticleSystem,
        private readonly spawner: ParticleSpawner
    ) {}

    /** What the generators rolled for `state`: a play of a shared effect has its own, for sub emissions too. */
    private memoryOf(state: EmissionState): GeneratorMemory {
        const part = state instanceof PlayEmission ? state : this.system._partIn(state.play);
        return part?.memory ?? this.memory;
    }

    /**
     * Rolls the system-level generators into `memory`, emptied first, and returns the start delay
     * they gave. A generator that keeps a slot index into the memory, such as `IntervalValue`, would
     * otherwise read past the end of an emptied one and return NaN. The caller sets the random
     * source first, so a seeded system replays the same rates, counts and delay.
     */
    rollGenerators(memory: GeneratorMemory = this.memory): number {
        const system = this.system;
        memory.length = 0;
        system.emissionBursts.forEach((burst) => burst.count.startGen(memory));
        system.emissionOverDistance.startGen(memory);
        system.startDelay.startGen(memory);
        const delay = system.startDelay.genValue(memory, 0);
        system.emissionOverTime.startGen(memory);
        return delay;
    }

    /**
     * Roughly how many particles are alive at once at the height of the system's emission: what the
     * rate gives over a lifetime, with the bursts of that long. Particles that never die, a ring
     * buffer's among them, pile up to all that is ever emitted: `maxParticles` in a system that
     * loops or, without that, taken to be what one cycle emits. Always a finite number. It goes by
     * the middle of what is rolled, and rolls nothing of the system's.
     */
    expectedParticles(): number {
        return aside(() => this.countExpected());
    }

    private countExpected(): number {
        const system = this.system;
        if (system.onlyUsedByOther) {
            // Up to the systems that emit into it.
            return 0;
        }
        const {duration, looping} = system;
        const most = system.maxParticles ?? Number.MAX_SAFE_INTEGER;
        const lifeAt = meanOverTime(system.startLife);
        const rateAt = meanOverTime(system.emissionOverTime);
        let life = system.ringBufferActive ? Infinity : 0;
        let rate = 0;
        for (let i = 0; i <= RATE_LOOKAHEAD_SAMPLES; i++) {
            const t = i / RATE_LOOKAHEAD_SAMPLES;
            life = Math.max(life, lifeAt(t));
            rate = Math.max(rate, rateAt(t));
        }
        const endless = life === Infinity;
        let count = rate > 0 ? rate * (looping && !endless ? life : Math.min(life, duration)) : 0;
        for (const burst of system.emissionBursts) {
            const interval = burstInterval(burst);
            const waves = interval > 0 ? Math.min(burstWaveCount(burst), 1 + life / interval) : burstWaveCount(burst);
            const cycles = looping && !endless && duration > 0 ? Math.max(1, life / duration) : 1;
            count += meanOverTime(burst.count)(0) * waves * cycles;
        }
        count *= system.emissionFactor();
        if (!(count > 0)) {
            return 0;
        }
        return endless && looping && system.maxParticles !== undefined ? most : Math.min(count, most);
    }

    /**
     * Whether the system goes on emitting at a rate, so that others follow particles it loses.
     * Asked of a copy of the rate, which rolls nothing of the system's.
     */
    refills(): boolean {
        const system = this.system;
        return (
            system.looping &&
            !system.isEmitEnded &&
            !system.onlyUsedByOther &&
            system.emissionFactor() > 0 &&
            aside(() => this.emitsFrom(system.emissionOverTime.clone(), 0, []))
        );
    }

    /**
     * Whether continuous or queued emission can still spawn particles before the system is done:
     * its own, or with `state` the emission a sub emitter runs into it for one parent particle.
     */
    hasPendingEmission(state?: EmissionState): boolean {
        const system = this.system;
        if (state === undefined || state === system.emissionState) {
            if (system.isEmitEnded) {
                return false;
            }
            if (system.looping) {
                return true;
            }
            if (system.onlyUsedByOther) {
                return false;
            }
            state = system.emissionState;
        } else if (state instanceof PlayEmission && (state.ended || system.looping)) {
            return !state.ended;
        }
        if (state.waitEmiting > 0) {
            return true;
        }
        if (state.burstIndex < system.emissionBursts.length) {
            return true;
        }
        if (this.hasPendingBurstWaves(state)) {
            return true;
        }
        if (state.time >= system.duration) {
            return false;
        }
        const timeRatio = state.time / system.duration;
        const memory = this.memoryOf(state);
        return (
            this.emitsFrom(system.emissionOverTime, timeRatio, memory) ||
            this.emitsFrom(system.emissionOverDistance, timeRatio, memory)
        );
    }

    /**
     * Whether a rate is above 0 now or anywhere later in the cycle, so a curve that fades in from 0
     * still counts as pending. A Bezier curve is checked exactly from its control points; another
     * kind of curve is sampled, which only runs while the rate is 0.
     */
    private emitsFrom(
        rate: ValueGenerator | FunctionValueGenerator,
        timeRatio: number,
        memory: GeneratorMemory
    ): boolean {
        if (rate.genValue(memory, timeRatio) > 0) {
            return true;
        }
        if (rate.type !== 'function') {
            return false;
        }
        if (rate instanceof RandomBetweenCurves) {
            // Every mix lies between the two curves, so it emits later if either does.
            return this.emitsFrom(rate.curve1, timeRatio, memory) || this.emitsFrom(rate.curve2, timeRatio, memory);
        }
        if (rate instanceof PiecewiseBezier) {
            // A Bezier stays within its control points, so this is exact however short a pulse.
            for (let i = 0; i < rate.functions.length; i++) {
                if (rate.getEndX(i) > timeRatio && rate.functions[i][0].p.some((value) => value > 0)) {
                    return true;
                }
            }
            return false;
        }
        const samples = RATE_LOOKAHEAD_SAMPLES;
        for (let i = 1; i <= samples; i++) {
            if (rate.genValue(memory, timeRatio + ((1 - timeRatio) * i) / samples) > 0) {
                return true;
            }
        }
        return false;
    }

    /** True while a burst that has started still has a wave due within the duration. */
    private hasPendingBurstWaves(state: EmissionState): boolean {
        const waves = state.burstWaves;
        if (waves === undefined) {
            return false;
        }
        const bursts = this.system.emissionBursts;
        const duration = this.system.duration;
        for (let b = 0; b < state.burstIndex && b < bursts.length; b++) {
            const burst = bursts[b];
            const wave = waves[b] ?? 0;
            if (wave < burstWaveCount(burst) && (wave === 0 || burst.time + wave * burstInterval(burst) <= duration)) {
                return true;
            }
        }
        return false;
    }

    /**
     * Spawns what this step's emission calls for. Called by the simulation step, and by
     * `EmitSubParticleSystem` on a sub emitter target with the parent particle's state and matrix.
     */
    emit(delta: number, emissionState: EmissionState, emitterMatrix: Matrix4): void {
        const system = this.system;
        if (system.isDisposed) {
            return;
        }
        const duration = system.duration;
        // Ended before this step (endEmit, or a past step's end of duration):
        // no more bursts either. A looping system would otherwise keep firing
        // them every loop after endEmit and never finish. Only the system's
        // own emission: a sub emitter's bursts belong to its parent particles,
        // which still go off as they die after the effect was told to end.
        const endedBefore = system.isEmitEnded && emissionState === system.emissionState;
        const forPlay = emissionState instanceof PlayEmission ? emissionState : undefined;
        const bursts = system.emissionBursts.length > 0 && !endedBefore;
        let burst = false;
        if (emissionState.time > duration) {
            if (system.looping) {
                // Behaviors carry on across the loop (a noise field keeps scrolling, sub emissions
                // of live particles keep going); they reset only when the system restarts.
                burst = this.startOver(emissionState, emitterMatrix, bursts);
            } else if (forPlay !== undefined) {
                forPlay.ended = true;
            } else if (!system.isEmitEnded && !system.onlyUsedByOther) {
                system.endEmit();
            }
        }

        const qualityFactor = system.emissionFactor();

        if (bursts && this.emitBursts(emissionState, emitterMatrix)) {
            burst = true;
        }

        // Particles owed to the distance travelled this step, spawned along it.
        let pathSpawn = 0;
        let pathSpacing = 0;
        let pathCarried = 0;
        let pathLength = 0;
        const previousWorldPos = emissionState.previousWorldPos;
        // What the rate had owed before this step, to place its particles along the step.
        const waitBefore = emissionState.waitEmiting;
        let owed = 0;
        if (forPlay !== undefined ? !forPlay.ended : !system.isEmitEnded) {
            const timeRatio = emissionState.time / duration;
            const memory = this.memoryOf(emissionState);
            // The last step starts by the end of the duration; a long one emits for no more of it than one of 1/60 s.
            const emits =
                system.looping || delta <= SIMULATION_STEP
                    ? delta
                    : Math.min(delta, duration + SIMULATION_STEP - emissionState.time);
            owed = emits * system.emissionOverTime.genValue(memory, timeRatio) * qualityFactor;
            emissionState.waitEmiting += owed;

            if (previousWorldPos !== undefined) {
                this.temp.set(emitterMatrix.elements[12], emitterMatrix.elements[13], emitterMatrix.elements[14]);
                pathLength = previousWorldPos.distanceTo(this.temp);
                const emitPerMeter = system.emissionOverDistance.genValue(memory, timeRatio) * qualityFactor;
                if (emitPerMeter > 0) {
                    pathCarried = emissionState.travelDistance;
                    emissionState.travelDistance += pathLength;
                    const count = Math.floor(emissionState.travelDistance * emitPerMeter);
                    if (count > 0) {
                        emissionState.travelDistance -= count / emitPerMeter;
                        // A world-space particle stays where it is born, so it is born
                        // where the emitter passed its mark. A local-space one moves
                        // with the emitter and has no path to be spread along.
                        if (system.worldSpace && pathLength > 0) {
                            pathSpawn = count;
                            pathSpacing = 1 / emitPerMeter;
                        } else {
                            emissionState.waitEmiting += count;
                        }
                    }
                } else {
                    // Distance covered while the rate is 0 is not owed later: a rate curve
                    // that rises, or a rate switched on, must not spawn a line at once.
                    emissionState.travelDistance = 0;
                }
            }
        }

        // Accrue before spawning, so that a particle owed by the end of this step is born in it.
        const totalSpawn = Math.floor(emissionState.waitEmiting);
        if (totalSpawn > 0) {
            // A world-space particle stays where it is born, so the rate's particles are born
            // along the path the emitter took this step, each where it was when the rate came
            // to owe it, as Unity spreads them: a fast emitter leaves a line, not one clump per
            // step. Distance emission adds nothing to the rate in world space, so all of
            // `waitEmiting` is the rate's.
            if (system.worldSpace && pathLength > 0) {
                this.spawnOverStep(
                    totalSpawn,
                    emissionState,
                    emitterMatrix,
                    previousWorldPos!,
                    waitBefore,
                    emissionState.waitEmiting
                );
            } else {
                this.spawner.spawn(totalSpawn, emissionState, emitterMatrix);
            }
            emissionState.waitEmiting -= totalSpawn;
        }
        if (pathSpawn > 0) {
            this.spawnAlongPath(
                pathSpawn,
                emissionState,
                emitterMatrix,
                previousWorldPos!,
                pathCarried,
                pathSpacing,
                pathLength
            );
        }

        if (emissionState.previousWorldPos === undefined) emissionState.previousWorldPos = new Vector3();
        emissionState.previousWorldPos.set(
            emitterMatrix.elements[12],
            emitterMatrix.elements[13],
            emitterMatrix.elements[14]
        );
        emissionState.time += delta;

        const receiver = forPlay ?? system._partIn(emissionState.play) ?? system;
        if (burst || totalSpawn > 0 || pathSpawn > 0) {
            receiver._births = BORN;
        } else if (receiver._births === NO_BIRTH && this.birthDue(emissionState, owed)) {
            receiver._births = BIRTH_DUE;
        }
    }

    /**
     * Whether the emission of `state`, which has just gone through a step that added `owed` to what
     * the rate owes, gives birth in the next one. Goes by the rate as it is now and rolls nothing, so
     * a rate that falls, or a burst whose probability fails, may break the word. Emission over
     * distance is left out: its next particle is born somewhere else and takes the place of none.
     */
    private birthDue(state: EmissionState, owed: number): boolean {
        const {system} = this;
        const {duration, emissionBursts: bursts} = system;
        const {time, burstIndex, burstWaves} = state;
        const forPlay = state instanceof PlayEmission;
        const forParent = !forPlay && state !== system.emissionState;
        if (forPlay ? state.ended : !forParent && system.isEmitEnded) {
            return false;
        }
        // At the end of its cycle a sub emission is over unless it lasts as long as its parent.
        if (forParent ? time >= duration : time > duration) {
            if (!system.looping || (forParent && !(state as {endsWithParent?: boolean}).endsWithParent)) {
                return false;
            }
        }
        if (state.waitEmiting + owed >= 1) {
            return true;
        }
        // A loop's last bursts go off as the next one starts, see `startOver`.
        const due = time > duration ? duration - BEFORE_END : time;
        if (time > duration && bursts.length > 0 && bursts[0].time <= time - duration) {
            return true;
        }
        for (let b = 0; b < bursts.length; b++) {
            const burst = bursts[b];
            const wave = b < burstIndex ? (burstWaves?.[b] ?? 0) : 0;
            if (wave < burstWaveCount(burst) && burst.time + wave * burstInterval(burst) <= due) {
                return true;
            }
        }
        return false;
    }

    /**
     * Takes a looping system's clock back by the loops it is through, and with `fires` has the bursts
     * go off that came due between the last step and the end of each. Returns whether any spawned particles.
     */
    private startOver(emissionState: EmissionState, emitterMatrix: Matrix4, fires: boolean): boolean {
        const {duration} = this.system;
        let spawned = false;
        while (emissionState.time > duration) {
            const past = emissionState.time - duration;
            // No step goes farther: the duration was made shorter, and what it cut off is not owed.
            if (fires && past <= MAX_FRAME_SECONDS) {
                emissionState.time = duration - BEFORE_END;
                spawned = this.emitBursts(emissionState, emitterMatrix) || spawned;
            }
            emissionState.time = past;
            emissionState.burstIndex = 0;
            if (emissionState.burstWaves !== undefined) {
                emissionState.burstWaves.length = 0;
            }
        }
        return spawned;
    }

    /**
     * Fires the burst waves that are due by `emissionState.time`.
     *
     * Wave `w` of a burst is due at `burst.time + w * burst.interval`, and the
     * burst fires `cycle` of them, each rolling `probability` on its own — the
     * way Unity repeats a burst. Bursts start in time order, as they always
     * have; their repeats are tracked per burst so a burst that is still
     * repeating never holds back a later one. Repeats falling past the
     * system's duration are dropped (a looping system starts them over on its
     * next loop), matching Unity, which never emits a burst cycle beyond the
     * end of the duration. Returns whether any spawned particles.
     */
    private emitBursts(emissionState: EmissionState, emitterMatrix: Matrix4): boolean {
        const bursts = this.system.emissionBursts;
        const duration = this.system.duration;
        const burstCount = bursts.length;
        const time = emissionState.time;
        const waves = (emissionState.burstWaves ??= []);
        while (emissionState.burstIndex < burstCount && bursts[emissionState.burstIndex].time <= time) {
            waves[emissionState.burstIndex] = 0;
            emissionState.burstIndex++;
        }
        const started = emissionState.burstIndex;
        let born = false;
        for (let b = 0; b < started; b++) {
            const burst = bursts[b];
            const cycles = burstWaveCount(burst);
            let wave = waves[b] ?? 0;
            if (wave >= cycles) {
                continue;
            }
            const interval = burstInterval(burst);
            while (wave < cycles) {
                const waveTime = burst.time + wave * interval;
                if (wave > 0 && waveTime > duration) {
                    wave = cycles;
                    break;
                }
                if (waveTime > time) {
                    break;
                }
                emissionState.burstWaveIndex = wave;
                born = this.fireBurstWave(burst, emissionState, emitterMatrix) || born;
                wave++;
            }
            waves[b] = wave;
        }
        return born;
    }

    /** Spawns one wave of `burst`, if its probability roll passes; whether it had any particles. */
    private fireBurstWave(burst: BurstParameters, emissionState: EmissionState, emitterMatrix: Matrix4): boolean {
        if (random() >= burst.probability) {
            return false;
        }
        // The count curve runs over the cycle like every other start curve, on the state that is
        // emitting (a sub emission samples the parent particle's time, not the system's).
        const rawCount = burst.count.genValue(this.memoryOf(emissionState), emissionState.time / this.system.duration);
        const factor = this.system.emissionFactor();
        // Rounded at random, so a fraction is not always lost: three at 1.5 is four or five, on average 4.5.
        const count = Math.abs(factor - 1) < 0.001 ? rawCount : Math.floor(rawCount * factor + random());
        emissionState.isBursting = true;
        emissionState.burstParticleCount = count;
        this.spawner.spawn(count, emissionState, emitterMatrix);
        emissionState.isBursting = false;
        return count > 0;
    }

    /**
     * Spawns `count` particles owed to emission over distance, each where the
     * emitter crossed its metre mark on the way from `from` to where
     * `emitterMatrix` has it now, rather than all of them at the end of the
     * path: a fast emitter then leaves a continuous trail instead of one clump
     * per step.
     *
     * `carried` is how far the emitter had already gone past its last mark
     * before this step, so the marks keep their spacing across steps. Only the
     * position is interpolated; the emitter's current rotation and scale are
     * used for every particle.
     */
    private spawnAlongPath(
        count: number,
        emissionState: EmissionState,
        emitterMatrix: Matrix4,
        from: Vector3,
        carried: number,
        spacing: number,
        length: number
    ): void {
        const step = spacing / length;
        this.spawner.spawn(count, emissionState, emitterMatrix, undefined, from, step - carried / length, step);
    }

    /**
     * Spawns `count` particles owed to the rate over time, each where the emitter was when the
     * rate's running total crossed its whole number on the way from `waitBefore` to `waitAfter`
     * over this step, along the straight path from `from` to where `emitterMatrix` has it now.
     * Only the position is interpolated, as in {@link spawnAlongPath}.
     */
    private spawnOverStep(
        count: number,
        emissionState: EmissionState,
        emitterMatrix: Matrix4,
        from: Vector3,
        waitBefore: number,
        waitAfter: number
    ): void {
        const owed = waitAfter - waitBefore;
        const first = Math.floor(waitBefore) + 1;
        const start = owed > 0 ? (first - waitBefore) / owed : 1;
        this.spawner.spawn(count, emissionState, emitterMatrix, undefined, from, start, owed > 0 ? 1 / owed : 0);
    }
}
