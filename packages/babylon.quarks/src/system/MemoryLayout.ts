import {stockBehaviorType, type Behavior, type GeneratorMemory, type Particle} from 'quarks.core';
import type {ParticleSystem} from '../ParticleSystem';

/** A particle of the system's own store. */
type StoreBackedParticle = Particle & {storeIndex: number};

/**
 * Which slots of a particle's generator memory each behavior of a system keeps its rolls in.
 *
 * A generator holds one slot index for every particle, the slot it claimed for the last one born.
 * Slots are claimed in turn, so a behavior put into the list or taken out of it, or a setting that
 * starts or stops being random, shifts the slots of all that come after it, and a particle born
 * before would have one behavior read what another rolled. This notices the shift at the first
 * birth after it and moves what the particles alive hold to the new slots: each behavior finds its
 * own rolls there, and none where it has none.
 */
export class MemoryLayout {
    /** The behaviors the particles alive are laid out for. */
    private behaviors: ReadonlyArray<Behavior> = [];
    /** The first slot of each of {@link behaviors}, then the end of the last one's. */
    private starts: ReadonlyArray<number> = [0];
    /** The {@link starts} of the particle being born. */
    private readonly claimed: number[] = [];
    /** The old slot of what goes into each new one, or -1 for one that was not rolled. */
    private readonly moves: number[] = [];
    private readonly scratch: unknown[] = [];
    /** Whether a particle is being born here, whose behaviors may emit from the same system. */
    private claiming = false;

    constructor(private readonly system: ParticleSystem) {}

    /**
     * Runs `initialize` of the first `count` of `behaviors` on the first particle of an emission,
     * whose start values have claimed their slots, and moves what the first `living` particles hold
     * if the behaviors claim other slots than for the last emission. Once per emission, as each has
     * the behaviors it began with to its end.
     */
    initialize(particle: Particle, behaviors: ReadonlyArray<Behavior>, count: number, living: number): void {
        const {system, claimed, claiming} = this;
        const memory = particle.memory;
        this.claiming = true;
        try {
            for (let j = 0; j < count; j++) {
                // A particle born within the birth of another leaves the layout to that one.
                if (!claiming) {
                    claimed[j] = memory.length;
                }
                behaviors[j].initialize(particle, system);
            }
        } finally {
            this.claiming = claiming;
        }
        if (claiming) {
            return;
        }
        claimed.length = count + 1;
        claimed[count] = memory.length;
        if (!this.isLaidOut(behaviors, claimed)) {
            this.settle(behaviors.slice(0, count), claimed.slice(), living, particle);
        }
    }

    /** The same layout for particles that are to be born apart from these, see {@link follow}. */
    copy(): MemoryLayout {
        const copy = new MemoryLayout(this.system);
        copy.behaviors = this.behaviors;
        copy.starts = this.starts;
        return copy;
    }

    /**
     * Moves what the first `living` particles hold to where `apart`, a {@link copy}, has it by now:
     * the generators read the slots they claimed for the last particle born, and that one was born
     * there.
     */
    follow(apart: MemoryLayout, living: number): void {
        if (!this.isLaidOut(apart.behaviors, apart.starts)) {
            this.settle(apart.behaviors, apart.starts, living);
        }
    }

    /** Whether the layout is that of `behaviors` with their slots at `starts`. */
    private isLaidOut(behaviors: ReadonlyArray<Behavior>, starts: ReadonlyArray<number>): boolean {
        if (starts.length !== this.starts.length) {
            return false;
        }
        for (let j = 0; j < starts.length; j++) {
            if (starts[j] !== this.starts[j] || (j < starts.length - 1 && behaviors[j] !== this.behaviors[j])) {
                return false;
            }
        }
        return true;
    }

    /**
     * Takes `behaviors` with their slots at `starts` as the layout, and gives it to the first
     * `living` particles, but for the `newborn` that claimed them.
     */
    private settle(
        behaviors: ReadonlyArray<Behavior>,
        starts: ReadonlyArray<number>,
        living: number,
        newborn?: Particle
    ): void {
        const {particles, store} = this.system;
        // How far any of them may hold something: some may hold more than the layout has.
        let held = 0;
        for (let i = 0; i < living; i++) {
            if (particles[i] !== newborn) {
                held = Math.max(held, particles[i].memory.length);
            }
        }
        this.planMoves(behaviors, starts, held);
        this.behaviors = behaviors;
        this.starts = starts;
        // An unrolled slot past what they hold needs nothing: memory that ends before it holds none.
        if (!this.moves.some((from, to) => from !== to && (from !== -1 || to < held))) {
            return;
        }
        for (let i = 0; i < living; i++) {
            const particle = particles[i] as StoreBackedParticle;
            // A ring buffer's newborn has the row of the one it replaces.
            if (particle !== newborn) {
                this.rearrange(particle.memory);
                store.recordMemory(particle.storeIndex, particle.memory);
            }
        }
    }

    /** Works out {@link moves} to the slots `after` has at `claimed`, for particles holding `held` at most. */
    private planMoves(after: ReadonlyArray<Behavior>, claimed: ReadonlyArray<number>, held: number): void {
        const {behaviors: before, starts, moves} = this;
        const count = after.length;
        moves.length = 0;
        // The start values' slots, read at birth alone, stay as they are.
        for (let slot = 0; slot < claimed[count]; slot++) {
            moves.push(slot < claimed[0] && slot < starts[0] ? slot : -1);
        }
        const pairs = pairUp(before, after);
        for (let j = 0; j < count; j++) {
            const from = pairs[j];
            if (from === -1) {
                continue;
            }
            const slots = claimed[j + 1] - claimed[j];
            let kept = starts[from + 1] - starts[from];
            if (
                before[from] === after[j] &&
                starts[from + 1] === starts[before.length] &&
                claimed[j + 1] === claimed[count] &&
                stockBehaviorType(after[j]) === undefined
            ) {
                // A custom behavior may claim more slots for some particles than for others. As the
                // last one to claim any it can: nothing after it needs them, so a particle keeps
                // all it has there. A stock one claims as many for every particle until a setting
                // changes.
                kept = Math.max(held - starts[from], 0);
            } else if (kept !== slots) {
                // Another number of slots: there is no telling which is which.
                continue;
            }
            for (let i = 0; i < kept; i++) {
                moves[claimed[j] + i] = starts[from] + i;
            }
        }
    }

    /** Moves what `memory` holds to its new slots. */
    private rearrange(memory: GeneratorMemory): void {
        // Whatever a behavior keeps there, not numbers alone.
        const slots: unknown[] = memory;
        const {moves, scratch} = this;
        for (let i = 0; i < slots.length; i++) {
            scratch[i] = slots[i];
        }
        scratch.length = slots.length;
        slots.length = 0;
        for (let i = 0; i < moves.length; i++) {
            slots.push(moves[i] === -1 ? undefined : scratch[moves[i]]);
        }
        scratch.length = 0;
    }
}

/**
 * For each behavior of `after`, the index in `before` of the one whose rolls are its own, or -1:
 * itself, or else one of its type that is gone, whose place it takes (a copy put in for it).
 */
function pairUp(before: ReadonlyArray<Behavior>, after: ReadonlyArray<Behavior>): number[] {
    const taken = before.map(() => false);
    const take = (matches: (behavior: Behavior) => boolean): number => {
        const index = before.findIndex((behavior, i) => !taken[i] && matches(behavior));
        if (index !== -1) {
            taken[index] = true;
        }
        return index;
    };
    const pairs = after.map((behavior) => take((other) => other === behavior));
    return pairs.map((index, j) => (index !== -1 ? index : take((other) => other.type === after[j].type)));
}
