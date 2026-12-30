import {SIMULATION_STEP} from '../system/SimulationClock';

/** Steps a second, the unit the GPU keeps a particle's age and life in. @internal */
export const STEPS_PER_SECOND = 1 / SIMULATION_STEP;

/** Longest life in steps whose end is found by adding steps up, as the CPU does; longer ones divide. */
const EXACT_STEPS = 60 * 600;

/** Furthest ahead a death is kept by its step; later ones wait in {@link LifeLedger.far}. */
const MAX_HORIZON = 1 << 16;

/**
 * A life of `seconds` in steps, nudged so that it ends on the very step the CPU's simulation
 * retires it on. The CPU adds the step to a double until it reaches the life, whose rounding takes
 * one step more for some lives (a tenth of a second lasts 7 steps, not 6); the GPU counts whole
 * steps, which never drift, so the difference is put into the life.
 * @internal
 */
export function lifeInSteps(seconds: number): number {
    if (!(seconds > 0)) {
        // No life, or not a number: gone on the first step.
        return 0.5;
    }
    const steps = seconds * STEPS_PER_SECOND;
    if (steps > EXACT_STEPS) {
        return Math.min(steps, 1e9);
    }
    let age = 0;
    let count = 0;
    do {
        age += SIMULATION_STEP;
        count++;
    } while (age < seconds);
    return Math.min(Math.max(steps, count - 0.999), count);
}

/**
 * How many particles of a system simulated on the GPU are alive, without asking the GPU: every
 * birth is entered with the step it ends on, and the count goes down as the steps pass. Exact as
 * long as nothing but age ends a particle; a collision that costs lifetime ends one early, and the
 * ledger then counts it until its life would have run out.
 * @internal
 */
export class LifeLedger {
    /** Particles alive. */
    live = 0;
    /**
     * Deaths by the step they fall on, in a ring indexed by step. Signed: what strikes out a death
     * entered in {@link far} may come here, once that is near.
     */
    private deaths = new Int32Array(1024);
    /** Deaths beyond the ring, by step. */
    private readonly far = new Map<number, number>();
    /** Steps passed. */
    private step = 0;
    /** Of those {@link live}, how many are at the end of their life, held for a step; see {@link pass}. */
    held = 0;
    /** How many of those born in the step to come die in it too. */
    private early = 0;

    /** Of those {@link live}, how many die in the step to come, but for those born in it. */
    get ending(): number {
        return this.deaths[this.step & (this.deaths.length - 1)] + (this.far.get(this.step) ?? 0) - this.early;
    }

    /**
     * Enters `count` particles born at step `born` that live `steps` steps, those that have not died
     * since; a negative `count` strikes out as many that were entered.
     */
    add(count: number, born: number, steps: number): void {
        const dies = born + Math.max(1, Math.ceil(steps)) - 1;
        const ahead = dies - this.step;
        if (ahead < 0) {
            return;
        }
        this.live += count;
        if (ahead === 0 && born === this.step) {
            this.early += count;
        }
        if (ahead >= MAX_HORIZON) {
            this.far.set(dies, (this.far.get(dies) ?? 0) + count);
            return;
        }
        if (ahead >= this.deaths.length) {
            this.grow(ahead + 1);
        }
        this.deaths[dies & (this.deaths.length - 1)] += count;
    }

    /**
     * Retires the particles that die on `step`, the step just run; or, with `holds`, keeps them as
     * `ParticleSystem._births` says, until the next step or {@link release}.
     */
    pass(step: number, holds = false): void {
        this.release();
        const at = step & (this.deaths.length - 1);
        let dead = this.deaths[at];
        this.deaths[at] = 0;
        this.step = step + 1;
        this.early = 0;
        if (this.far.size > 0) {
            dead += this.far.get(step) ?? 0;
            this.far.delete(step);
        }
        if (holds) {
            this.held = dead;
        } else {
            this.live -= dead;
        }
    }

    /** Retires the particles the last step held. */
    release(): void {
        this.live -= this.held;
        this.held = 0;
    }

    /** Forgets every particle, at step `step`. */
    clear(step: number): void {
        this.live = this.held = this.early = 0;
        this.deaths.fill(0);
        this.far.clear();
        this.step = step;
    }

    private grow(needed: number): void {
        const old = this.deaths;
        let size = old.length;
        while (size < needed) {
            size *= 2;
        }
        const grown = new Int32Array(size);
        for (let i = 0; i < old.length; i++) {
            const step = this.step + i;
            grown[step & (size - 1)] = old[step & (old.length - 1)];
        }
        this.deaths = grown;
    }
}
