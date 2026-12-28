import type {GeneratorMemory} from './GeneratorMemory';

// What the random generators share: how one tells a particle that was never rolled for it, what that
// particle gets, and how a system learns whose the slots of a particle's memory are. See
// GeneratorMemory.ts. All the package exports of it is what a renderer needs to log the claims.
//
// The generators spell the read out, `roll >= 0 && roll <= 1 ? roll : 0.5`, with MIDWAY as a literal
// and no call: either boxes the number, for every particle and frame. The constant does so once a
// bundler such as esbuild has turned it into a `var`, which `npm run check:allocations`, running the
// sources, does not see.

/**
 * The mix of a particle that was not rolled for a generator, because it was born before the
 * generator came to its system: the middle of the range. A value every reader can give without
 * drawing a random number or writing to the particle's memory, so a seeded system stays on its
 * sequence and the compiled behavior pass agrees with the behaviors' own updates.
 */
export const MIDWAY = 0.5;

/** Set on the memory of a particle whose birth is over, see {@link endBirth}. */
const BORN = Symbol('born');
type ParticleMemory = object & {[BORN]?: boolean};

/**
 * Notes that the particle `memory` belongs to is born: every generator of its system has rolled
 * into it by now, so one never started is new to the system.
 */
export function endBirth(memory: object): void {
    const particle = memory as ParticleMemory;
    if (particle[BORN] === undefined) {
        // Not enumerable: a memory still compares equal to the plain array of its slots.
        Object.defineProperty(memory, BORN, {value: true, writable: true});
    } else {
        particle[BORN] = true;
    }
}

/** Notes that the particle `memory` belongs to is reset, to be born again. */
export function resetBirth(memory: object): void {
    if ((memory as ParticleMemory)[BORN] === true) {
        (memory as ParticleMemory)[BORN] = false;
    }
}

/**
 * Whether `memory` is that of a particle born already. A generator never started does not roll
 * when it is read from it, but gives the middle of its range, to the first particle read as to the
 * others. Read from any other memory (an emitter shape's, or a particle's at its birth) it rolls.
 */
export function isBorn(memory: object): boolean {
    return (memory as ParticleMemory)[BORN] === true;
}

/**
 * Whether `memory` holds what was rolled into the `count` slots from `slot` on; -1, the slot of a
 * generator never started, holds nothing.
 */
export function isRolled(memory: GeneratorMemory, slot: number, count = 1): boolean {
    const last = slot + count - 1;
    return slot >= 0 && last < memory.length && memory[slot] !== undefined && memory[last] !== undefined;
}

/**
 * What keeps a number or more for each particle in the particles' memories: a generator its roll, a
 * behavior what it adds up. One index for all of them, the first slot it claimed for the last
 * particle born; -1 before any.
 * @internal
 */
export interface SlotHolder {
    indexCount: number;
}

/**
 * The slots claimed in the memory of a particle that is being born, one after the other: the first
 * {@link count} entries of each array say who claimed, from which slot on, and how many.
 * @internal
 */
export interface ClaimLog {
    memory: object | undefined;
    count: number;
    readonly holders: SlotHolder[];
    readonly slots: number[];
    readonly sizes: number[];
}

let log: ClaimLog | undefined;

/**
 * Has the claims on the memory of `next` written to it from now on, until the next call. Returns
 * the log that was written to until now, to go back to: a birth in one system can set off one in
 * another.
 * @internal
 */
export function logClaims(next: ClaimLog | undefined): ClaimLog | undefined {
    const previous = log;
    log = next;
    return previous;
}

/** Claims the next `size` slots of `memory` for `holder`, which is to push as many numbers. */
export function claimSlots(memory: GeneratorMemory, holder: SlotHolder, size = 1): void {
    const slot = memory.length;
    holder.indexCount = slot;
    if (log !== undefined && log.memory === memory) {
        const i = log.count++;
        log.holders[i] = holder;
        log.slots[i] = slot;
        log.sizes[i] = size;
    }
}
