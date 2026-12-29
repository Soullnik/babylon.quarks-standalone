import {
    claimsAsStock,
    logClaims,
    type Behavior,
    type ClaimLog,
    type Particle,
    type ParticleStore,
    type SlotHolder,
} from 'quarks.core';
import type {ParticleSystem} from '../ParticleSystem';

/** A particle with a row of its own in a store, as a system always creates. */
type StoreBackedParticle = Particle & {store: ParticleStore; storeIndex: number};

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
     * Whether it claims the same for every particle, as a built-in with built-in generators does. A
     * behavior or a generator of the application may claim more for some than for others, or for one
     * generator or another. Such a part keeps as many slots as it ever had, so that the behaviors
     * after it find theirs in one place on all, and everyone who claimed any.
     */
    fixed: boolean;
}

/** Which slots of a particle's generator memory each behavior of a list keeps something in. */
interface Layout {
    behaviors: ReadonlyArray<Behavior>;
    /** The slot after those of the start values, as many as these ever claimed. */
    start: number;
    /** The slot after the last. */
    end: number;
    parts: ReadonlyArray<Part>;
    /** Whether every part is {@link Part.fixed}. */
    fixed: boolean;
}

/** A birth under way. One can set off others in the same system. */
class Birth {
    /** The particle, unless one born within its birth took its place, as a full ring buffer has it do. */
    particle: Particle | undefined;
    /** Who claimed what in its memory. */
    readonly log: ClaimLog = {memory: undefined, count: 0, holders: [], slots: [], sizes: []};
    /** The slot after those of the start values. */
    start = 0;
    /** The first slot of each behavior in it. */
    readonly starts: number[] = [];
    /** The slot after the last of each. */
    readonly ends: number[] = [];
    /** The first claim of each behavior in the {@link log}, then their number. */
    readonly firsts: number[] = [];
}

/**
 * The most holders a part remembers for one slot. An application may choose among a few for each
 * particle, but one that makes a generator for every particle is not to have them all kept.
 */
const HOLDERS_PER_SLOT = 16;

/** The system whose particles each holder claimed a slot for last. */
const owners = new WeakMap<SlotHolder, ParticleSystem>();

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
    private current: Layout = {behaviors: [], start: 0, end: 0, parts: [], fixed: true};
    /** The births under way, the innermost last, then the ones to use again. */
    private readonly births: Birth[] = [];
    private depth = 0;
    /** Particles born with other slots than the {@link current} layout's, seen too late to say whose. */
    private readonly strays: Particle[] = [];
    /** The old slot of what goes into each new one, or -1 for one that was not rolled. */
    private readonly moves: number[] = [];
    private readonly scratch: unknown[] = [];

    /**
     * @param system - The system whose particles these are.
     * @param aside - Those of its particles that are out of it for now, see `ParticleSpawner.hold`.
     */
    constructor(
        private readonly system: ParticleSystem,
        private readonly aside: () => Iterable<Particle> = () => []
    ) {}

    /** Notes that an emission begins, maybe within a birth of another. It has to {@link end}. */
    begin(): void {
        if (this.births.length === this.depth) {
            this.births.push(new Birth());
        }
        this.depth++;
    }

    /** Notes that `particle` is next in the emission, before anything claims a slot for it. */
    expect(particle: Particle): void {
        const innermost = this.depth - 1;
        for (let i = 0; i < innermost; i++) {
            if (this.births[i].particle === particle) {
                this.births[i].particle = undefined;
            }
        }
        this.births[innermost].particle = particle;
    }

    /** Notes that the emission is over, or that something in it threw. */
    end(): void {
        this.births[--this.depth].particle = undefined;
    }

    /**
     * Runs `initialize` of the system's behaviors on the particle that {@link expect} named, whose
     * start values have claimed their slots, and moves what the others hold if the behaviors claim
     * other slots than before. Behaviors that claim the same for every particle do so in all of an
     * emission, so there it is the `first` that is looked at.
     */
    initialize(particle: Particle, first: boolean): void {
        const {system} = this;
        // Whatever a behavior keeps there, not numbers alone.
        const memory: unknown[] = particle.memory;
        const birth = this.births[this.depth - 1];
        let {current} = this;
        if (birth.particle === undefined) {
            // Another was born in its place as its start values were rolled: over with that one.
            memory.length = 0;
            birth.particle = particle;
        }
        pad(memory, current.start);
        const behaviors = isSame(system.behaviors, current.behaviors) ? current.behaviors : system.behaviors.slice();
        const count = behaviors.length;
        if (
            !first &&
            current.fixed &&
            behaviors === current.behaviors &&
            memory.length === current.start &&
            this.strays.length === 0
        ) {
            for (let j = 0; j < count; j++) {
                behaviors[j].initialize(particle, system);
            }
            if (memory.length !== current.end || this.current !== current) {
                // A setting changed in the middle of the emission: the next birth will tell which.
                this.strays.push(particle);
            }
            return;
        }
        const {log, starts, ends, firsts} = birth;
        birth.start = memory.length;
        let pairs = behaviors === current.behaviors ? undefined : pairUp(current.behaviors, behaviors);
        let isAround = false;
        log.memory = memory;
        log.count = 0;
        const outer = logClaims(log);
        try {
            for (let j = 0; j < count; j++) {
                if (isAround && pairs === undefined) {
                    // Where the others have it, though this one may have fewer slots before it.
                    pad(memory, current.parts[j].start);
                }
                starts[j] = memory.length;
                firsts[j] = log.count;
                behaviors[j].initialize(particle, system);
                for (let i = firsts[j]; i < log.count; i++) {
                    if (owners.get(log.holders[i]) !== system) {
                        owners.set(log.holders[i], system);
                    }
                }
                if (birth.particle === undefined) {
                    // Another was born in its place and has all it takes. What was claimed for this one
                    // is void, and so is what the behavior put there since.
                    memory.length = Math.min(memory.length, this.current.end);
                    this.point(this.current, log.holders.slice(0, log.count));
                    return;
                }
                if (this.current !== current) {
                    // Others were born meanwhile, and had other slots than those before them.
                    current = this.current;
                    pairs = isSame(behaviors, current.behaviors) ? undefined : pairUp(current.behaviors, behaviors);
                    isAround = true;
                }
                const before = current.parts[pairs === undefined ? j : pairs[j]];
                if (before !== undefined && !before.fixed) {
                    pad(memory, starts[j] + before.end - before.start);
                }
                ends[j] = memory.length;
            }
        } finally {
            logClaims(outer);
            log.memory = undefined;
        }
        firsts[count] = log.count;
        if (pairs !== undefined || !this.isAsBefore(birth)) {
            const born = this.layoutOf(behaviors, birth);
            // The others go by the one born last, which has the behaviors as they are now. One that
            // was born around others came to its behaviors before these did, and goes by them.
            this.settle(isAround ? widen(current, born) : born, particle, born);
        }
        this.strays.length = 0;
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
        this.strays.push(...apart.strays);
    }

    /** Whether the slots claimed at `birth` are those of the {@link current} layout, for the same holders. */
    private isAsBefore({log, start: own, starts, ends, firsts}: Birth): boolean {
        const {parts} = this.current;
        if (own !== this.current.start) {
            return false;
        }
        for (let j = 0; j < parts.length; j++) {
            const {start, end, claims, fixed} = parts[j];
            const first = firsts[j];
            const count = firsts[j + 1] - first;
            if (starts[j] !== start || ends[j] !== end || (fixed && count !== claims.length)) {
                return false;
            }
            for (let i = 0; i < count; i++) {
                const holder = log.holders[first + i];
                const at = log.slots[first + i] - start;
                const size = log.sizes[first + i];
                if (!fixed) {
                    note(claims, holder, at, size);
                } else if (claims[i].holder !== holder || claims[i].at !== at || claims[i].size !== size) {
                    return false;
                }
            }
        }
        return true;
    }

    /** The layout of the slots that `behaviors` claimed at `birth`. */
    private layoutOf(behaviors: ReadonlyArray<Behavior>, {log, start, starts, ends, firsts}: Birth): Layout {
        const {current} = this;
        const parts = behaviors.map((behavior, j): Part => {
            const part: Part = {start: starts[j], end: ends[j], claims: [], fixed: false};
            let claimed = 0;
            for (let i = firsts[j]; i < firsts[j + 1]; i++) {
                part.claims.push({holder: log.holders[i], at: log.slots[i] - part.start, size: log.sizes[i]});
                claimed += log.sizes[i];
            }
            // A slot that nobody claimed is of a generator of the application, in a built-in too.
            part.fixed = claimsAsStock(behavior) && claimed === part.end - part.start;
            const before = current.parts[current.behaviors.indexOf(behavior)];
            if (before !== undefined && !part.fixed) {
                addClaims(part, before);
            }
            return part;
        });
        const fixed = parts.every((part) => part.fixed);
        return {behaviors, start, end: parts.length === 0 ? start : parts[parts.length - 1].end, parts, fixed};
    }

    /**
     * Takes `layout` for the particles alive, and for the `newborn`, which has the one of `born`. Those
     * whose birth is still under way see to it at its end.
     */
    private settle(layout: Layout, newborn?: Particle, born = layout): void {
        const {system} = this;
        const {particles, particleNum} = system;
        const before = this.current;
        this.current = layout;
        this.point(layout, [...holdersOf(before), ...holdersOf(born)]);
        const apart: Array<Particle | undefined> = [newborn, ...this.strays];
        for (let i = 0; i < this.depth; i++) {
            apart.push(this.births[i].particle);
        }
        const others = [...particles.slice(0, particleNum), ...this.aside()].filter((one) => !apart.includes(one));
        // How far any of them may hold something.
        const held = others.reduce((most, {memory}) => Math.max(most, memory.length), 0);
        if (this.plan(before, layout, held)) {
            for (const particle of others) {
                this.rearrange(particle);
            }
        }
        if (newborn !== undefined && born !== layout && this.plan(born, layout, newborn.memory.length)) {
            this.rearrange(newborn);
        }
    }

    /** Has those who claimed slots of `layout` read them there, and the `others` nowhere any more. */
    private point({parts}: Layout, others: ReadonlyArray<SlotHolder>): void {
        const {system} = this;
        // One moved to another system has its slot there by now.
        for (const holder of others) {
            if (owners.get(holder) === system) {
                holder.indexCount = -1;
            }
        }
        for (const {start, claims} of parts) {
            for (const {holder, at} of claims) {
                if (owners.get(holder) === system) {
                    holder.indexCount = start + at;
                }
            }
        }
    }

    /**
     * Works out the {@link moves} from the slots of `before` to those of `after`. Returns whether
     * there are any for particles that hold `held` slots at most.
     */
    private plan(before: Layout, after: Layout, held: number): boolean {
        const {moves} = this;
        const holders = holdersOf(after);
        moves.length = 0;
        for (let slot = 0; slot < after.end; slot++) {
            // The start values' slots, read at birth alone, stay as they are.
            moves.push(slot < after.start && slot < before.start ? slot : -1);
        }
        // Where each holder reads: one that claimed twice, the slots it claimed last.
        const read = new Map<SlotHolder, {slot: number; size: number}>();
        for (const {start, end, claims} of before.parts) {
            for (const {holder, at, size} of claims) {
                // One around the birth of another may have fewer slots than others have claimed.
                if (start + at + size <= end) {
                    read.set(holder, {slot: start + at, size});
                }
            }
        }
        const pairs = pairUp(before.behaviors, after.behaviors);
        after.parts.forEach((part, j) => {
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
        // Nothing is past the end of a layout but what an application put there itself since, for a behavior
        // or a generator that joined and has slots of its own now.
        let extra = before.end;
        for (const {start, end, claims, fixed} of after.parts) {
            for (let slot = start; slot < end && !fixed && extra < held; slot++) {
                if (
                    moves[slot] === -1 &&
                    !claims.some(({at, size}) => slot >= start + at && slot < start + at + size)
                ) {
                    moves[slot] = extra++;
                }
            }
        }
        // What a shorter layout has no slot for goes, or it would be taken for something put there since.
        const isCut = after.end < before.end && after.end < held;
        // An unrolled slot past what they hold needs nothing: memory that ends before it holds none.
        return isCut || moves.some((from, to) => from !== to && (from !== -1 || to < held));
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
        const {store, storeIndex} = particle as StoreBackedParticle;
        store.recordMemory(storeIndex, particle.memory);
    }
}

/** Fills `memory` up to `end` with slots that nothing was rolled into. */
function pad(memory: unknown[], end: number): void {
    while (memory.length < end) {
        memory.push(undefined);
    }
}

/** Notes in `claims`, of a part that is not fixed, that `holder` claimed the slots from `at` on. */
function note(claims: Claim[], holder: SlotHolder, at: number, size: number): void {
    let first = -1;
    let there = 0;
    for (let i = 0; i < claims.length; i++) {
        const claim = claims[i];
        if (claim.holder === holder) {
            claim.at = at;
            claim.size = size;
            return;
        }
        if (claim.at === at) {
            first = there++ === 0 ? i : first;
        }
    }
    if (there >= HOLDERS_PER_SLOT) {
        claims.splice(first, 1);
    }
    claims.push({holder, at, size});
}

/**
 * Adds to `part` those who claimed slots of the same behavior for other particles, in `other`: the
 * last ones for each slot, of the slots it has. Any past them are of the next behavior.
 */
function addClaims(part: Part, other: Part): void {
    const slots = part.end - part.start;
    const own = new Set<SlotHolder>();
    const there: number[] = [];
    for (const {holder, at} of part.claims) {
        own.add(holder);
        there[at] = (there[at] ?? 0) + 1;
    }
    for (let i = other.claims.length - 1; i >= 0; i--) {
        const {holder, at, size} = other.claims[i];
        const count = there[at] ?? 0;
        if (at + size <= slots && !own.has(holder) && count < HOLDERS_PER_SLOT) {
            there[at] = count + 1;
            part.claims.unshift({holder, at, size});
        }
    }
}

/** `layout` with the room that the parts of `other`, a list of behaviors claimed later, need. */
function widen(layout: Layout, other: Layout): Layout {
    let end = Math.max(layout.start, other.start);
    const start = end;
    const parts = layout.parts.map((part, j): Part => {
        const more = part.fixed ? undefined : other.parts[other.behaviors.indexOf(layout.behaviors[j])];
        const slots = Math.max(part.end - part.start, more === undefined ? 0 : more.end - more.start);
        const wide: Part = {start: end, end: end + slots, claims: part.claims, fixed: part.fixed};
        if (more !== undefined) {
            wide.claims = [...part.claims];
            addClaims(wide, more);
        }
        end += slots;
        return wide;
    });
    return {behaviors: layout.behaviors, start, end, parts, fixed: layout.fixed};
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
