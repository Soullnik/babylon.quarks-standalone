import {WORKGROUP_SIZE} from './ComputeDevice';
import {HEADER} from './ProgramBuilder';

// The particles are sorted by a radix sort that takes the keys' digits from the lowest up, 4 bits a
// pass. What moves are pairs of a key and the slot of its instance. Every pass is stable, so equal
// keys stay in slot order, and has three kernels: how often each digit comes in each block of keys,
// where in the order that puts each block's first key of a digit, and the move there. The instances
// follow once, when the order is known. The kernels read how many slots there are off the frame the
// simulation uploads, so nothing here is written from one frame to the next.

/** Bits a pass sorts by. @internal */
export const DIGIT_BITS = 4;
/** The digits there are. @internal */
export const DIGITS = 1 << DIGIT_BITS;
/** Keys an invocation takes. @internal */
export const KEYS_EACH = 4;
/** Keys a workgroup takes, the block they are counted by. @internal */
export const BLOCK = WORKGROUP_SIZE * KEYS_EACH;
/** The key of a slot without a particle: after every other. @internal */
export const DEAD_KEY = 0xffffffff;

/** Bindings of {@link HISTOGRAM_SOURCE}. @internal */
export const HISTOGRAM_BINDINGS = {older: 0, counts: 1, sums: 2, frame: 3, digit: 4} as const;
/** Bindings of {@link SCAN_SOURCE}. @internal */
export const SCAN_BINDINGS = {counts: 0, sums: 1, frame: 2, digit: 3} as const;
/** Bindings of {@link SCATTER_SOURCE}. @internal */
export const SCATTER_BINDINGS = {older: 0, newer: 1, counts: 2, frame: 3, digit: 4} as const;
/** Bindings of {@link GATHER_SOURCE}. @internal */
export const GATHER_BINDINGS = {pairs: 0, instances: 1, sorted: 2, frame: 3, stride: 4} as const;

const ENTRY = `@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(@builtin(global_invocation_id) id: vec3u`;
const COUNT = `frame[${HEADER.slots}]`;
/** Counts an invocation of the scan takes: a block's worth of digits. */
const SCANNED = DIGITS;
/** Counts a workgroup of the scan takes, which `sums` has the sum of. */
const SCANNED_GROUP = WORKGROUP_SIZE * SCANNED;
/** Where in `sums` a pass has its own, which is cleared for all of them at once. */
const SECTION = `(digit[0] / ${DIGIT_BITS}u) * ((blocks + ${WORKGROUP_SIZE - 1}u) / ${WORKGROUP_SIZE}u)`;
/** Words of a mask with a bit for each key of a block. */
const MASK_WORDS = BLOCK / 32;

/**
 * Counts the digits of each block of keys. The counts lie digit by digit, each for every block, so
 * that their running sum is where a block's first key with that digit goes.
 * @internal
 */
export const HISTOGRAM_SOURCE = `@group(0) @binding(0) var<storage, read> older: array<vec2u>;
@group(0) @binding(1) var<storage, read_write> counts: array<u32>;
@group(0) @binding(2) var<storage, read_write> sums: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read> frame: array<u32>;
@group(0) @binding(4) var<storage, read> digit: array<u32>;
var<workgroup> found: array<atomic<u32>, ${DIGITS}>;
${ENTRY}, @builtin(local_invocation_index) local: u32) {
    let count = ${COUNT};
    let blocks = (count + ${BLOCK - 1}u) / ${BLOCK}u;
    for (var i = id.x * ${KEYS_EACH}u; i < min(id.x * ${KEYS_EACH}u + ${KEYS_EACH}u, count); i += 1u) {
        atomicAdd(&found[(older[i].x >> digit[0]) & ${DIGITS - 1}u], 1u);
    }
    workgroupBarrier();
    if (local < ${DIGITS}u) {
        let at = local * blocks + id.x / ${WORKGROUP_SIZE}u;
        let total = atomicLoad(&found[local]);
        counts[at] = total;
        atomicAdd(&sums[${SECTION} + at / ${SCANNED_GROUP}u], total);
    }
}
`;

/**
 * Makes each count the sum of those before it: from the sums of whole workgroups, which the
 * histogram took, and within the workgroup from those of its invocations.
 * @internal
 */
export const SCAN_SOURCE = `@group(0) @binding(0) var<storage, read_write> counts: array<u32>;
@group(0) @binding(1) var<storage, read> sums: array<u32>;
@group(0) @binding(2) var<storage, read> frame: array<u32>;
@group(0) @binding(3) var<storage, read> digit: array<u32>;
var<workgroup> parts: array<u32, ${WORKGROUP_SIZE}>;
var<workgroup> before: array<u32, ${WORKGROUP_SIZE}>;
${ENTRY}, @builtin(local_invocation_index) local: u32) {
    let blocks = (${COUNT} + ${BLOCK - 1}u) / ${BLOCK}u;
    let first = id.x * ${SCANNED}u;
    let end = min(first + ${SCANNED}u, blocks * ${DIGITS}u);
    var part = 0u;
    for (var i = first; i < end; i += 1u) {
        part += counts[i];
    }
    parts[local] = part;
    let section = ${SECTION};
    var earlier = 0u;
    for (var g = local; g < id.x / ${WORKGROUP_SIZE}u; g += ${WORKGROUP_SIZE}u) {
        earlier += sums[section + g];
    }
    before[local] = earlier;
    workgroupBarrier();
    var sum = 0u;
    for (var i = 0u; i < ${WORKGROUP_SIZE}u; i += 1u) {
        sum += before[i];
        if (i < local) {
            sum += parts[i];
        }
    }
    for (var i = first; i < end; i += 1u) {
        let here = counts[i];
        counts[i] = sum;
        sum += here;
    }
}
`;

/**
 * Moves each pair to its place: after those of the blocks before with its digit, and after those
 * of its own block, which the bits set before its own in the digit's mask count.
 * @internal
 */
export const SCATTER_SOURCE = `@group(0) @binding(0) var<storage, read> older: array<vec2u>;
@group(0) @binding(1) var<storage, read_write> newer: array<vec2u>;
@group(0) @binding(2) var<storage, read> counts: array<u32>;
@group(0) @binding(3) var<storage, read> frame: array<u32>;
@group(0) @binding(4) var<storage, read> digit: array<u32>;
var<workgroup> masks: array<atomic<u32>, ${DIGITS * MASK_WORDS}>;
${ENTRY}, @builtin(local_invocation_index) local: u32) {
    let count = ${COUNT};
    let blocks = (count + ${BLOCK - 1}u) / ${BLOCK}u;
    let end = min(id.x * ${KEYS_EACH}u + ${KEYS_EACH}u, count);
    for (var i = id.x * ${KEYS_EACH}u; i < end; i += 1u) {
        let mask = ((older[i].x >> digit[0]) & ${DIGITS - 1}u) * ${MASK_WORDS}u;
        atomicOr(&masks[mask + (i % ${BLOCK}u) / 32u], 1u << (i % 32u));
    }
    workgroupBarrier();
    for (var i = id.x * ${KEYS_EACH}u; i < end; i += 1u) {
        let value = (older[i].x >> digit[0]) & ${DIGITS - 1}u;
        let word = (i % ${BLOCK}u) / 32u;
        var rank = countOneBits(atomicLoad(&masks[value * ${MASK_WORDS}u + word]) & ((1u << (i % 32u)) - 1u));
        for (var w = 0u; w < word; w += 1u) {
            rank += countOneBits(atomicLoad(&masks[value * ${MASK_WORDS}u + w]));
        }
        newer[counts[value * blocks + i / ${BLOCK}u] + rank] = older[i];
    }
}
`;

/**
 * Copies the instances into the order of the pairs, as words, whatever they hold: one kernel
 * serves every layout.
 * @internal
 */
export const GATHER_SOURCE = `@group(0) @binding(0) var<storage, read> pairs: array<vec2u>;
@group(0) @binding(1) var<storage, read> instances: array<u32>;
@group(0) @binding(2) var<storage, read_write> sorted: array<u32>;
@group(0) @binding(3) var<storage, read> frame: array<u32>;
@group(0) @binding(4) var<storage, read> stride: array<u32>;
${ENTRY}) {
    if (id.x >= ${COUNT}) {
        return;
    }
    let words = stride[0];
    let row = pairs[id.x].y * words;
    for (var i = 0u; i < words; i += 1u) {
        sorted[id.x * words + i] = instances[row + i];
    }
}
`;
