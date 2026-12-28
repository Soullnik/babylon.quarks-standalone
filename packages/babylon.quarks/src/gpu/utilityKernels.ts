import {WORKGROUP_SIZE} from './ComputeDevice';

/** Bindings of {@link COPY_SOURCE}. @internal */
export const COPY_BINDINGS = {older: 0, newer: 1, copy: 2} as const;

/** Words of the copying kernel's parameters. @internal */
export const COPY = {
    /** The row the first particle is read from. */
    first: 0,
    /** Particles to copy. */
    count: 1,
    /** The row past which reading starts over at row 0. */
    wraps: 2,
    /** Words a particle takes where it is read from. */
    olderWords: 3,
    /** Words it takes where it goes. */
    newerWords: 4,
    /** Two words for each of those, as `ProgramBuilder.stateFrom` gives them. */
    pairs: 5,
} as const;

/**
 * Copies particles into a larger buffer, into a ring of another size, or into the buffer of a
 * program that keeps other things in them; see {@link COPY}.
 * @internal
 */
export const COPY_SOURCE = `@group(0) @binding(0) var<storage, read> older: array<u32>;
@group(0) @binding(1) var<storage, read_write> newer: array<u32>;
@group(0) @binding(2) var<storage, read> copy: array<u32>;
@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(@builtin(global_invocation_id) id: vec3u) {
    if (id.x >= copy[${COPY.count}]) {
        return;
    }
    let row = ((copy[${COPY.first}] + id.x) % copy[${COPY.wraps}]) * copy[${COPY.olderWords}];
    let words = copy[${COPY.newerWords}];
    for (var i = 0u; i < words; i += 1u) {
        let source = copy[${COPY.pairs}u + i * 2u];
        var value = copy[${COPY.pairs + 1}u + i * 2u];
        if (source < copy[${COPY.olderWords}]) {
            value = older[row + source];
        }
        newer[id.x * words + i] = value;
    }
}
`;

/** Bindings of {@link MEASURE_SOURCE}. @internal */
export const MEASURE_BINDINGS = {particles: 0, instances: 1, measured: 2} as const;

/** Words of the measuring kernel's buffer: the maxima, then its parameters. @internal */
export const MEASURED = {
    /** The largest of x, y and z negated, so their smallest. */
    low: 0,
    /** The largest x, y and z. */
    high: 3,
    /** The largest size drawn. */
    size: 6,
    /** The largest square of a speed, in units a second. */
    speedSq: 7,
    /** Slots to visit, the words a particle takes and the words an instance takes. */
    slots: 8,
    particleWords: 9,
    instanceWords: 10,
    /** Words in all. */
    words: 11,
} as const;

/** What a maximum starts at: below every number, as {@link fromOrdered} reads it. @internal */
export const NOT_MEASURED = -0x80000000;

/**
 * Measures the box the living particles are in, the largest size drawn and the fastest move. The
 * maxima are taken over integers in the order of the floats they stand for, since WGSL's atomics
 * are integers, in each workgroup first and then over all of them. It reads the rows of a particle
 * every program has and where every instance keeps its size, so one kernel measures any system.
 * @internal
 */
export const MEASURE_SOURCE = `@group(0) @binding(0) var<storage, read> particles: array<vec4f>;
@group(0) @binding(1) var<storage, read> instances: array<f32>;
@group(0) @binding(2) var<storage, read_write> measured: array<atomic<i32>>;
var<workgroup> best: array<atomic<i32>, 8>;
fn ordered(value: f32) -> i32 {
    let bits = bitcast<i32>(value);
    return bits ^ ((bits >> 31u) & 0x7fffffff);
}
@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) local: u32) {
    if (local < 8u) {
        atomicStore(&best[local], -0x7fffffff - 1);
    }
    workgroupBarrier();
    if (id.x < u32(atomicLoad(&measured[8]))) {
        let row = id.x * u32(atomicLoad(&measured[9])) / 4u;
        let place = particles[row].xyz;
        let motion = particles[row + 1u];
        if (motion.w > 0.0) {
            let moved = (place - particles[row + 2u].xyz) * 60.0;
            let at = id.x * u32(atomicLoad(&measured[10])) + 3u;
            let size = max(max(abs(instances[at]), abs(instances[at + 1u])), abs(instances[at + 2u]));
            for (var i = 0u; i < 3u; i += 1u) {
                atomicMax(&best[i], ordered(-place[i]));
                atomicMax(&best[i + 3u], ordered(place[i]));
            }
            atomicMax(&best[6], ordered(size));
            atomicMax(&best[7], ordered(max(dot(motion.xyz, motion.xyz), dot(moved, moved))));
        }
    }
    workgroupBarrier();
    if (local < 8u) {
        atomicMax(&measured[local], atomicLoad(&best[local]));
    }
}
`;

const word = new Int32Array(1);
const float = new Float32Array(word.buffer);

/** The float an integer of the measuring kernel stands for. @internal */
export function fromOrdered(value: number): number {
    word[0] = value ^ ((value >> 31) & 0x7fffffff);
    return float[0];
}
