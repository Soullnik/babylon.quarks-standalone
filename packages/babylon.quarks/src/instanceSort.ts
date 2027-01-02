/**
 * Sorting a batch's instances by a per-instance key, fast enough to run every frame over tens of
 * thousands of particles: each particle goes straight to about its place, found from its key, and
 * a short walk puts neighbours right. Keys too unevenly spread for that are radix sorted. Both are
 * exact and stable and take linear time. The instances are then gathered in the resulting order.
 */

const RADIX_BITS = 11;
const RADIX_SIZE = 1 << RADIX_BITS;
const RADIX_MASK = RADIX_SIZE - 1;

/** Scratch space for {@link sortByKey}, sized for a given instance count. */
export class SortScratch {
    /** What to sort by, the smallest first; the sort may overwrite them. */
    keys!: Float32Array;
    /** The bits of {@link keys}. */
    keyBits!: Uint32Array;
    sortedKeys!: Float32Array;
    /** The bits of {@link sortedKeys}. */
    sortedBits!: Uint32Array;
    order!: Uint32Array;
    /** Each key's bucket, or the radix sort's second order. */
    spare!: Uint32Array;
    counts!: Uint32Array;

    constructor(capacity: number) {
        this.allocate(capacity);
    }

    ensure(capacity: number): void {
        if (this.keys.length < capacity) {
            this.allocate(capacity);
        }
    }

    private allocate(capacity: number): void {
        this.keys = new Float32Array(capacity);
        this.keyBits = new Uint32Array(this.keys.buffer);
        this.sortedKeys = new Float32Array(capacity);
        this.sortedBits = new Uint32Array(this.sortedKeys.buffer);
        this.order = new Uint32Array(capacity);
        this.spare = new Uint32Array(capacity);
        this.counts = new Uint32Array(Math.max(bucketsFor(capacity), 3 * RADIX_SIZE));
    }
}

/** How many buckets `count` keys are spread over: as many, rounded up to a power of two. */
function bucketsFor(count: number): number {
    let buckets = 1;
    while (buckets < count) {
        buckets *= 2;
    }
    return buckets;
}

/**
 * The instance indices `[0, count)` sorted by ascending `scratch.keys`, those of equal keys in
 * their own order, as one of the arrays of the scratch. Undefined when they lie in order already.
 */
export function sortByKey(scratch: SortScratch, count: number): Uint32Array | undefined {
    const keys = scratch.keys;
    let i = 1;
    while (i < count && keys[i - 1] <= keys[i]) {
        i++;
    }
    if (i >= count) {
        return undefined;
    }
    return spreadByKey(scratch, count) && settle(scratch, count) ? scratch.order : radixSort(scratch, count);
}

/**
 * Puts each index in `scratch.order` about where its key belongs, and the keys beside them: the
 * range of the keys is cut into buckets, about one a key, and the buckets are laid out in turn.
 * No key comes before one of a lower bucket, so only those that share one are left to sort. False
 * when a key is not a number.
 */
function spreadByKey(scratch: SortScratch, count: number): boolean {
    const {keys, sortedKeys, order, spare, counts} = scratch;
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < count; i++) {
        const key = keys[i];
        if (key < min) min = key;
        if (key > max) max = key;
        if (key !== key) return false;
    }
    const buckets = bucketsFor(count);
    const scale = (buckets - 1) / (max - min);
    counts.fill(0, 0, buckets);
    for (let i = 0; i < count; i++) {
        const bucket = ((keys[i] - min) * scale) | 0;
        spare[i] = bucket;
        counts[bucket]++;
    }
    startsOf(counts, 0, buckets);
    for (let i = 0; i < count; i++) {
        const at = counts[spare[i]]++;
        order[at] = i;
        sortedKeys[at] = keys[i];
    }
    return true;
}

/** Turns the counts from `from` up to `end` into where each one's share starts. */
function startsOf(counts: Uint32Array, from: number, end: number): void {
    let sum = 0;
    for (let b = from; b < end; b++) {
        const c = counts[b];
        counts[b] = sum;
        sum += c;
    }
}

/** Up to this many keys {@link settle} is the faster however they crowd: a radix sort goes through thousands of counters. */
const SETTLES_ANY = 128;

/**
 * Sorts what {@link spreadByKey} left nearly in order, by insertion. False when the keys crowd
 * into few buckets, where that would take longer than a radix sort.
 */
function settle(scratch: SortScratch, count: number): boolean {
    const {sortedKeys: keys, order} = scratch;
    let moves = 0;
    for (let i = 1; i < count; i++) {
        const key = keys[i];
        if (keys[i - 1] > key) {
            const index = order[i];
            let j = i;
            do {
                keys[j] = keys[j - 1];
                order[j] = order[j - 1];
                j--;
            } while (j > 0 && keys[j - 1] > key);
            keys[j] = key;
            order[j] = index;
            moves += i - j;
            if (moves > 4 * i + 1024 && count > SETTLES_ANY) {
                return false;
            }
        }
    }
    return true;
}

/** Sorts by all 32 bits of the keys in three passes, however they are spread. */
function radixSort(scratch: SortScratch, count: number): Uint32Array {
    const {keys, counts} = scratch;
    let fromKeys = scratch.keyBits;
    let toKeys = scratch.sortedBits;
    let from = scratch.order;
    let to = scratch.spare;
    counts.fill(0, 0, 3 * RADIX_SIZE);
    for (let i = 0; i < count; i++) {
        // Bits that order as the numbers do, also the negative ones; what is no number comes first.
        const bits = fromKeys[i];
        const key = keys[i] === keys[i] ? bits ^ ((bits >> 31) | 0x80000000) : 0;
        fromKeys[i] = key;
        from[i] = i;
        counts[key & RADIX_MASK]++;
        counts[RADIX_SIZE + ((key >>> RADIX_BITS) & RADIX_MASK)]++;
        counts[2 * RADIX_SIZE + (key >>> (2 * RADIX_BITS))]++;
    }
    for (let pass = 0; pass < 3; pass++) {
        const shift = pass * RADIX_BITS;
        const base = pass * RADIX_SIZE;
        // A pass whose keys all share one digit changes nothing.
        if (counts[base + ((fromKeys[0] >>> shift) & RADIX_MASK)] === count) {
            continue;
        }
        startsOf(counts, base, base + RADIX_SIZE);
        for (let i = 0; i < count; i++) {
            const key = fromKeys[i];
            const at = counts[base + ((key >>> shift) & RADIX_MASK)]++;
            toKeys[at] = key;
            to[at] = from[i];
        }
        const keysBefore = fromKeys;
        fromKeys = toKeys;
        toKeys = keysBefore;
        const before = from;
        from = to;
        to = before;
    }
    return from;
}

/** Instances {@link gather} moves at a time. */
const BLOCK = 64;

/** The floats from which on {@link gather} reads ahead: 256 kB, about what a core keeps at hand. */
const READ_AHEAD_FROM = 1 << 16;

/**
 * Copies `count` instances of `stride` floats from `source` into `target` in `order`, both from
 * instance `first`: instance `first + i` of `target` is instance `first + order[i]` of `source`.
 */
export function gather(
    source: Float32Array,
    target: Float32Array,
    order: Uint32Array,
    count: number,
    stride: number,
    first = 0
): void {
    const base = first * stride;
    const readsAhead = count * stride > READ_AHEAD_FROM;
    for (let from = 0; from < count; from += BLOCK) {
        const end = Math.min(from + BLOCK, count);
        if (readsAhead) {
            fetchBlock(source, target, order, from, end, stride, base);
        }
        // In columns as wide as the smallest instance of a sprite batch, then what is left: a loop
        // over each instance's floats takes half as long again.
        let column = 0;
        for (; column + 11 <= stride; column += 11) {
            gather11(source, target, order, from, end, stride, base + column);
        }
        if (column < stride) {
            for (let i = from; i < end; i++) {
                const s = base + order[i] * stride;
                const o = base + i * stride;
                for (let k = column; k < stride; k++) {
                    target[o + k] = source[s + k];
                }
            }
        }
    }
}

/**
 * Reads the first and the last float of each instance of a block. They lie all over the source, and
 * in a loop this short the processor waits for many of them at once, where it would wait for two or
 * three while it copies. What the sum is does not matter; it is written, where the block's first
 * float goes next, so that the reads are not optimised away.
 */
function fetchBlock(
    source: Float32Array,
    target: Float32Array,
    order: Uint32Array,
    from: number,
    end: number,
    stride: number,
    base: number
): void {
    let sum = 0;
    for (let i = from; i < end; i++) {
        const s = base + order[i] * stride;
        sum += source[s] + source[s + stride - 1];
    }
    target[base + from * stride] = sum;
}

/** The eleven floats from `base` on of the instances of a block; see {@link gather}. */
function gather11(
    source: Float32Array,
    target: Float32Array,
    order: Uint32Array,
    from: number,
    end: number,
    stride: number,
    base: number
): void {
    for (let i = from, o = base + from * stride; i < end; i++, o += stride) {
        const s = base + order[i] * stride;
        target[o] = source[s];
        target[o + 1] = source[s + 1];
        target[o + 2] = source[s + 2];
        target[o + 3] = source[s + 3];
        target[o + 4] = source[s + 4];
        target[o + 5] = source[s + 5];
        target[o + 6] = source[s + 6];
        target[o + 7] = source[s + 7];
        target[o + 8] = source[s + 8];
        target[o + 9] = source[s + 9];
        target[o + 10] = source[s + 10];
    }
}
