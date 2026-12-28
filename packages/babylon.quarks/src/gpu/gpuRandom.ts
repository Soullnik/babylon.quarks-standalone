/**
 * The random numbers of a system simulated on the GPU, computed the same way here and in the
 * kernels (see `hashPair` and `rand` in `wgslLibrary.ts`): a particle has a seed, hashed from the
 * system's seed and the particle's serial number, and every random choice made about it reads its
 * own numbered roll of that seed. Nothing is stored per roll, and a particle's rolls do not depend
 * on the order the GPU runs them in, so a seeded system replays the same effect. The CPU repeats
 * the one roll it needs, the lifetime, to know when each particle dies without asking the GPU.
 */

import {Behavior, Noise} from 'quarks.core';

/** The roll that picks a particle's lifetime, which {@link gpuRoll} repeats on the CPU. @internal */
export const LIFE_ROLL = 0;

/** The first number a {@link RollBook} gives out; a program numbers the rolls of a birth from 1 up. */
const FIRST_KEPT_ROLL = 1 << 16;

/**
 * What a `Noise` behavior is to the particles alive, whichever instance it is: what they keep for
 * it, and the rolls they read, go by this.
 * @internal
 */
export interface NoiseLineage {
    /** The parts of its code the particles may have been through, bits of {@link NOISE_PARTS}. */
    parts: number;
}

/** What a `Noise` does to a particle. @internal */
export const NOISE_PARTS = {moves: 1, turns: 2} as const;

/**
 * How many of the `Noise` behaviors taken out of a system its particles go on keeping something
 * for: enough for one that is switched off and on, and no more for a system that is given another
 * new one every so often.
 */
const MOST_DEPARTED = 2;

/**
 * What the programs a system is given one after another have in common. First, which roll of a
 * particle each generator, or behavior, makes its random choice by while the particle lives: a
 * program written anew deals the living the rolls they had. As on the CPU, one generator used in
 * several places makes one choice for them all; only a `ForceOverLife` that is randomized rolls it
 * anew each step, for itself alone. Second, which `Noise` goes on for which: one put in the place
 * of another takes over what that one did to the living, and so does one put back where it was
 * taken out.
 * @internal
 */
export class RollBook {
    private readonly rolls = new WeakMap<object, Map<string, number>>();
    private next = FIRST_KEPT_ROLL;
    private behaviors: readonly Behavior[] = [];
    private lineages = new Map<Behavior, NoiseLineage>();
    private readonly gone = new Map<Behavior, NoiseLineage>();
    private entered = false;

    /** Takes up the behaviors the next program is for. */
    enter(behaviors: readonly Behavior[]): void {
        const before = this.lineages;
        const lineages = new Map<Behavior, NoiseLineage>();
        const inherited = new Map(Noise._heirs(this.behaviors, behaviors).map(([older, newer]) => [newer, older]));
        for (const behavior of behaviors) {
            if (!(behavior instanceof Noise)) {
                continue;
            }
            const older = before.has(behavior) ? behavior : inherited.get(behavior);
            let lineage = older && before.get(older);
            if (lineage === undefined) {
                lineage = this.gone.get(behavior) ?? {parts: 0};
                if (this.entered) {
                    // Some of the living have been without it. It keeps something in them for all it
                    // can do from now on, so that they can be told from those born since.
                    lineage.parts = NOISE_PARTS.moves | NOISE_PARTS.turns;
                }
            }
            lineages.set(behavior, lineage);
        }
        const kept = new Set(lineages.values());
        for (const [behavior, lineage] of before) {
            if (!kept.has(lineage)) {
                // It may come back to do what it did not before: the living have a nought for that,
                // and those born meanwhile are told from them by it.
                lineage.parts = NOISE_PARTS.moves | NOISE_PARTS.turns;
                this.gone.set(behavior, lineage);
            }
        }
        for (const behavior of lineages.keys()) {
            this.gone.delete(behavior);
        }
        for (const behavior of this.gone.keys()) {
            if (this.gone.size > MOST_DEPARTED) {
                this.gone.delete(behavior);
            }
        }
        this.lineages = lineages;
        this.behaviors = behaviors;
        this.entered = true;
    }

    /** What the particles still keep something for, though it is among the behaviors no more. */
    get departed(): Iterable<NoiseLineage> {
        return this.gone.values();
    }

    /** What `noise`, one of the behaviors last entered, is to the particles alive. */
    lineageOf(noise: Noise): NoiseLineage {
        return this.lineages.get(noise)!;
    }

    /** The number of the roll `owner` makes its choice `name` by. */
    of(owner: object, name: string): number {
        let named = this.rolls.get(owner);
        if (named === undefined) {
            named = new Map();
            this.rolls.set(owner, named);
        }
        let roll = named.get(name);
        if (roll === undefined) {
            roll = this.next++;
            named.set(name, roll);
        }
        return roll;
    }
}

/** Mixes two integers into one, as `hashPair` in the kernels does. @internal */
export function gpuHash(a: number, b: number): number {
    let h = a ^ Math.imul(b, 0x9e3779b9);
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return (h ^ (h >>> 16)) >>> 0;
}

/** Roll number `roll` of a particle's seed, in [0, 1), as `rand` in the kernels gives it. @internal */
export function gpuRoll(seed: number, roll: number): number {
    let t = (seed + Math.imul(roll + 1, 0x6d2b79f5)) | 0;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    // The top 24 bits, which a 32-bit float holds exactly: all 32 could round up to 1.
    return ((t ^ (t >>> 14)) >>> 8) * 2 ** -24;
}
