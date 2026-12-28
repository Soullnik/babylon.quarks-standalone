import {claimsAsStock, logClaims, type Behavior, type ClaimLog, type Particle, type SlotHolder} from 'quarks.core';
import type {ParticleSystem} from '../ParticleSystem';

/** A particle of the system's own store. */
type StoreBackedParticle = Particle & {storeIndex: number};

/** Slots of a behavior that a generator, or the behavior itself, claimed. */
interface Claim {
    holder: SlotHolder;
    /** The first of them, counted from the first of the behavior's. */
    at: number;
    size: number;
}

/** What one behavior has of the particles' generator memory. */
interface Part {
    /** Its first slot. */
    start: number;
    /** The slot after its last. */
    end: number;
    /** Who claimed them. What puts its own numbers there without a claim is not known by these. */
    claims: Claim[];
    /**
     * Whether it claims the same for every particle, as a built-in does. A behavior of the application
     * may claim more for some than for others, or for one generator or another. It keeps as many slots
     * as it ever claimed, so that the behaviors after it find theirs in one place on all, and the
     * claim made last on each.
     */
    fixed: boolean;
}

/** Which slots of a particle's generator memory each behavior of a list keeps something in. */
interface Layout {
    behaviors: ReadonlyArray<Behavior>;
    parts: ReadonlyArray<Part>;
    /** Whether every part is {@link Part.fixed}. */
    fixed: boolean;
}

/**
 * Keeps one {@link Layout} for all the particles of a system.
 *
 * A generator holds one slot index for every particle, the slot it claimed for the last one born.
 * Slots are claimed in turn, so a behavior put into the list or taken out of it, or a setting that
 * starts or stops being random, shifts the slots of all that come after it, and a particle born
 * before would have one behavior read what another rolled. This notices the shift at the first
 * birth after it and moves what the particles alive hold to the new slots. Each generator finds its
 * own rolls there. One that has no slots any more is told so: were it put back, it would read, or
 * write, in what is another's by then.
 */
export class MemoryLayout {
    private current: Layout = {behaviors: [], parts: [], fixed: true};
    /** Who claimed what in the memory of the particle being born. */
    private readonly log: ClaimLog = {memory: undefined, count: 0, holders: [], slots: [], sizes: []};
    /** The first slot of each behavior in it, then the end of the last one's. */
    private readonly starts: number[] = [];
    /** The first claim of each behavior in the {@link log}, then their number. */
    private readonly firsts: number[] = [];
    private isBearing = false;
    /** The old slot of what goes into each new one, or -1 for one that was not rolled. */
    private readonly moves: number[] = [];
    private readonly scratch: unknown[] = [];

    constructor(private readonly system: ParticleSystem) {}

    /**
     * The behaviors for an emission that begins now: the system's, as they are now. It has them to
     * its end, though one of them, or a listener, may change the system's list meanwhile.
     */
    begin(): ReadonlyArray<Behavior> {
        const {behaviors} = this.system;
        return isSame(behaviors, this.current.behaviors) ? this.current.behaviors : behaviors.slice();
    }

    /**
     * Runs `initialize` of `behaviors`, which are from {@link begin}, on a particle whose start
     * values have claimed their slots, and moves what the others hold if the behaviors claim other
     * slots than before. Behaviors that claim the same for every particle do so in all of an
     * emission, so only its `first` is looked at.
     */
    initialize(particle: Particle, behaviors: ReadonlyArray<Behavior>, first: boolean): void {
        const {system, current, log, starts, firsts} = this;
        const count = behaviors.length;
        // The other case: a behavior spawns into its own system without `emitParticles`, which would wait.
        if ((!first && current.fixed) || this.isBearing) {
            for (let j = 0; j < count; j++) {
                behaviors[j].initialize(particle, system);
            }
            return;
        }
        // Whatever a behavior keeps there, not numbers alone.
        const memory: unknown[] = particle.memory;
        const known = behaviors === current.behaviors;
        const pairs = known ? undefined : pairUp(current.behaviors, behaviors);
        log.memory = memory;
        log.count = 0;
        const outer = logClaims(log);
        this.isBearing = true;
        try {
            for (let j = 0; j < count; j++) {
                const start = memory.length;
                starts[j] = start;
                firsts[j] = log.count;
                behaviors[j].initialize(particle, system);
                const before = current.parts[pairs === undefined ? j : pairs[j]];
                if (before !== undefined && !before.fixed) {
                    for (let end = start + before.end - before.start; memory.length < end;) {
                        memory.push(undefined);
                    }
                }
            }
        } finally {
            this.isBearing = false;
            logClaims(outer);
            log.memory = undefined;
        }
        starts[count] = memory.length;
        firsts[count] = log.count;
        if (!known || !this.isAsBefore()) {
            this.settle(this.layoutOf(behaviors), particle);
        }
    }

    /** The same layout for particles that are to be born apart from these, see {@link follow}. */
    copy(): MemoryLayout {
        const copy = new MemoryLayout(this.system);
        copy.current = this.current;
        return copy;
    }

    /**
     * Moves what the particles of the system hold to where `apart`, a {@link copy}, has it by now:
     * the generators read the slots they claimed for the last particle born, and that one was born
     * there.
     */
    follow(apart: MemoryLayout): void {
        if (apart.current !== this.current) {
            this.settle(apart.current);
        }
    }

    /** Whether the particle just born claimed the slots of the {@link current} layout, for the same holders. */
    private isAsBefore(): boolean {
        const {log, starts, firsts} = this;
        const {parts} = this.current;
        for (let j = 0; j < parts.length; j++) {
            const {start, end, claims, fixed} = parts[j];
            const first = firsts[j];
            const count = firsts[j + 1] - first;
            if (starts[j] !== start || starts[j + 1] !== end || (fixed && count !== claims.length)) {
                return false;
            }
            for (let i = 0; i < count; i++) {
                const holder = log.holders[first + i];
                const at = log.slots[first + i] - start;
                const size = log.sizes[first + i];
                if (!fixed) {
                    claim(claims, holder, at, size);
                } else if (claims[i].holder !== holder || claims[i].at !== at || claims[i].size !== size) {
                    return false;
                }
            }
        }
        return true;
    }

    /** The layout the particle just born claimed the slots of. */
    private layoutOf(behaviors: ReadonlyArray<Behavior>): Layout {
        const {current, log, starts, firsts} = this;
        const parts = behaviors.map((behavior, j): Part => {
            const part: Part = {start: starts[j], end: starts[j + 1], claims: [], fixed: claimsAsStock(behavior)};
            for (let i = firsts[j]; i < firsts[j + 1]; i++) {
                part.claims.push({holder: log.holders[i], at: log.slots[i] - part.start, size: log.sizes[i]});
            }
            const before = current.parts[current.behaviors.indexOf(behavior)];
            if (before !== undefined && !part.fixed) {
                // What it did not claim for this particle it has for others.
                for (const {holder, at, size} of before.claims) {
                    if (!part.claims.some((other) => other.holder === holder || other.at === at)) {
                        part.claims.push({holder, at, size});
                        holder.indexCount = part.start + at;
                    }
                }
            }
            return part;
        });
        return {behaviors, parts, fixed: parts.every(({fixed}) => fixed)};
    }

    /** Takes `layout` for the particles alive, but for the `newborn` that has it. */
    private settle(layout: Layout, newborn?: Particle): void {
        const {particles, particleNum} = this.system;
        const before = this.current;
        this.current = layout;
        const holders = holdersOf(layout);
        for (const {start, claims} of before.parts) {
            for (const {holder, at} of claims) {
                // With another slot by now it has one in a system it was moved to.
                if (!holders.has(holder) && holder.indexCount === start + at) {
                    holder.indexCount = -1;
                }
            }
        }
        // How far any of them may hold something.
        let held = 0;
        for (let i = 0; i < particleNum; i++) {
            if (particles[i] !== newborn) {
                held = Math.max(held, particles[i].memory.length);
            }
        }
        if (!this.plan(before, holders, held)) {
            return;
        }
        for (let i = 0; i < particleNum; i++) {
            if (particles[i] !== newborn) {
                this.rearrange(particles[i]);
            }
        }
    }

    /**
     * Works out the {@link moves} from the slots of `before` to those of the {@link current} layout,
     * which are claimed by `holders`. Returns whether there are any for particles that hold `held`
     * slots at most.
     */
    private plan(before: Layout, holders: ReadonlySet<SlotHolder>, held: number): boolean {
        const {current: after, moves} = this;
        const {parts} = after;
        moves.length = 0;
        // The start values' slots, read at birth alone, stay as they are.
        const own = parts.length === 0 ? 0 : parts[0].start;
        const ownBefore = before.parts.length === 0 ? 0 : before.parts[0].start;
        for (let slot = 0, end = parts.length === 0 ? 0 : parts[parts.length - 1].end; slot < end; slot++) {
            moves.push(slot < own && slot < ownBefore ? slot : -1);
        }
        // Where each holder reads: one that claimed twice, the slots it claimed last.
        const read = new Map<SlotHolder, {slot: number; size: number}>();
        for (const {start, claims} of before.parts) {
            for (const {holder, at, size} of claims) {
                read.set(holder, {slot: start + at, size});
            }
        }
        const pairs = pairUp(before.behaviors, after.behaviors);
        parts.forEach((part, j) => {
            const was = before.parts[pairs[j]];
            if (was !== undefined) {
                this.takeOver(was, part, holders);
            }
            for (const {holder, at, size} of part.claims) {
                const from = read.get(holder);
                for (let i = 0; i < size; i++) {
                    if (from !== undefined) {
                        moves[part.start + at + i] = from.size === size ? from.slot + i : -1;
                    }
                }
            }
        });
        // An unrolled slot past what they hold needs nothing: memory that ends before it holds none.
        return moves.some((from, to) => from !== to && (from !== -1 || to < held));
    }

    /**
     * Has the slots of `part` take what `was`, the part of the same behavior or of one it stands for,
     * held in the same places, but for what goes elsewhere with one of the `holders`. With another
     * number of slots, or something else in them, there is no telling which is which.
     */
    private takeOver(was: Part, part: Part, holders: ReadonlySet<SlotHolder>): void {
        const slots = part.end - part.start;
        const kept = was.end - was.start;
        if (part.fixed && kept !== slots) {
            return;
        }
        const [old, now] = [was, part].map(({claims}) => {
            const kinds: Array<{size: number; index: number; holder: SlotHolder} | undefined> = [];
            for (const {holder, at, size} of claims) {
                for (let index = 0; index < size; index++) {
                    kinds[at + index] = {size, index, holder};
                }
            }
            return kinds;
        });
        for (let i = 0; i < Math.min(kept, slots); i++) {
            const [from, to] = [old[i], now[i]];
            const isSameKind = !part.fixed || (from?.size === to?.size && from?.index === to?.index);
            if (isSameKind && !(from !== undefined && holders.has(from.holder))) {
                this.moves[part.start + i] = was.start + i;
            }
        }
    }

    /** Moves what `particle` holds to its new slots. */
    private rearrange(particle: Particle): void {
        const memory: unknown[] = particle.memory;
        const {moves, scratch} = this;
        for (let i = 0; i < memory.length; i++) {
            scratch[i] = memory[i];
        }
        scratch.length = memory.length;
        memory.length = 0;
        for (let i = 0; i < moves.length; i++) {
            memory.push(moves[i] === -1 ? undefined : scratch[moves[i]]);
        }
        scratch.length = 0;
        this.system.store.recordMemory((particle as StoreBackedParticle).storeIndex, particle.memory);
    }
}

/** Notes in `claims` that `holder` claimed the slot at `at`, in place of the last one that did. */
function claim(claims: Claim[], holder: SlotHolder, at: number, size: number): void {
    for (let i = 0; i < claims.length; i++) {
        if (claims[i].at === at) {
            claims[i].holder = holder;
            claims[i].size = size;
            return;
        }
    }
    claims.push({holder, at, size});
}

function holdersOf({parts}: Layout): Set<SlotHolder> {
    const holders = new Set<SlotHolder>();
    for (const {claims} of parts) {
        for (const {holder} of claims) {
            holders.add(holder);
        }
    }
    return holders;
}

function isSame(a: ReadonlyArray<Behavior>, b: ReadonlyArray<Behavior>): boolean {
    if (a.length !== b.length) {
        return false;
    }
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) {
            return false;
        }
    }
    return true;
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
