import {HEADER} from '../src/gpu/ProgramBuilder';
import {
    BLOCK,
    DEAD_KEY,
    DIGITS,
    GATHER_BINDINGS,
    GATHER_SOURCE,
    HISTOGRAM_BINDINGS,
    HISTOGRAM_SOURCE,
    KEYS_EACH,
    SCAN_BINDINGS,
    SCAN_SOURCE,
    SCATTER_BINDINGS,
    SCATTER_SOURCE,
} from '../src/gpu/sortKernels';
import {sortByKey, SortScratch} from '../src/instanceSort';
import {WgslModule} from './gpuTestUtils';

/** What the buffers hold that nothing has written. */
const RUBBISH = 0x5a5a5a5a;

const histogram = new WgslModule(HISTOGRAM_SOURCE);
const scan = new WgslModule(SCAN_SOURCE);
const scatter = new WgslModule(SCATTER_SOURCE);
const gather = new WgslModule(GATHER_SOURCE);

function random(seed: number): () => number {
    let state = seed;
    return () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
}

const rubbish = (words: number) => new Uint32Array(words).fill(RUBBISH);

function bind(kernel: WgslModule, bindings: Record<string, number>, buffers: Record<string, Uint32Array>): void {
    for (const [name, binding] of Object.entries(bindings)) {
        kernel.bind(binding, buffers[name]);
    }
}

function frameOf(count: number): Uint32Array {
    const frame = rubbish(HEADER.size);
    frame[HEADER.slots] = count;
    return frame;
}

/** Runs the kernels as `GpuSort` does, in buffers for `capacity` keys; the slots in the order they come out. */
function sortOnGpu(keys: Uint32Array, passes: number, capacity: number, backwards: boolean): number[] {
    const count = keys.length;
    const frame = frameOf(count);
    const blocks = Math.ceil(capacity / BLOCK);
    const pairs = [rubbish(capacity * 2), rubbish(capacity * 2)];
    keys.forEach((key, slot) => pairs[0].set([key, slot], slot * 2));
    const counts = rubbish(blocks * DIGITS);
    const sums = new Uint32Array(Math.ceil(blocks / 64) * 8);
    for (let pass = 0; pass < passes; pass++) {
        const buffers = {
            older: pairs[pass % 2],
            newer: pairs[1 - (pass % 2)],
            counts,
            sums,
            frame,
            digit: new Uint32Array([pass * 4]),
        };
        bind(histogram, HISTOGRAM_BINDINGS, buffers);
        histogram.run(Math.ceil(count / KEYS_EACH), backwards);
        bind(scan, SCAN_BINDINGS, buffers);
        scan.run(Math.ceil(count / BLOCK), backwards);
        bind(scatter, SCATTER_BINDINGS, buffers);
        scatter.run(Math.ceil(count / KEYS_EACH), backwards);
    }
    for (const buffer of pairs) {
        expect(buffer.subarray(count * 2).every((word) => word === RUBBISH)).toBe(true);
    }
    return Array.from({length: count}, (_, i) => pairs[0][i * 2 + 1]);
}

/** The same by the sort of the CPU, which is stable too. */
function sortOnCpu(keys: Uint32Array): number[] {
    const scratch = new SortScratch(keys.length);
    scratch.keys.set(keys);
    return Array.from(sortByKey(scratch, keys.length).subarray(0, keys.length));
}

describe('the kernels that sort', () => {
    /** With many of a kind, and a fifth of the slots dead. */
    const keysOf = (count: number, most: number) => {
        const next = random(count);
        return Uint32Array.from({length: count}, () => (next() % 5 === 0 ? DEAD_KEY : (next() >>> 3) % most));
    };

    it.each([1, 2, 255, 256, 257, 1025])('put %i keys in the order the CPU does', (count) => {
        for (const backwards of [false, true]) {
            const whole = Uint32Array.from({length: count}, random(count + 1));
            expect(sortOnGpu(whole, 8, count, backwards)).toEqual(sortOnCpu(whole));
            const few = keysOf(count, 90);
            expect(sortOnGpu(few, 8, count, backwards)).toEqual(sortOnCpu(few));
            expect(sortOnGpu(few, 4, count, backwards)).toEqual(sortOnCpu(few));
        }
    });

    it('need no more than the lower half of keys that count down from the last one', () => {
        const next = random(3);
        const keys = Uint32Array.from({length: 300}, () =>
            next() % 7 === 0 ? DEAD_KEY : DEAD_KEY - 1 - ((next() >>> 4) % 65000)
        );
        expect(sortOnGpu(keys, 4, 300, true)).toEqual(sortOnCpu(keys));
    });

    it('leave alone what the buffers hold past the count', () => {
        const keys = keysOf(300, 1e6);
        expect(sortOnGpu(keys, 8, 1500, true)).toEqual(sortOnCpu(keys));
    });

    it('sum up the counts over more workgroups than one has invocations', () => {
        const blocks = 64 * 66 + 5;
        const entries = blocks * DIGITS;
        const next = random(8);
        const values = Uint32Array.from({length: entries}, () => next() % 7);
        // As the histogram of the third pass leaves them.
        const section = Math.ceil(blocks / 64);
        const sums = rubbish(section * 8).fill(0, section * 2, section * 3);
        values.forEach((value, i) => (sums[section * 2 + Math.floor(i / 1024)] += value));
        let sum = 0;
        const expected = values.map((value) => (sum += value) - value);

        const counts = rubbish(entries + 40);
        counts.set(values);
        bind(scan, SCAN_BINDINGS, {counts, sums, frame: frameOf(blocks * BLOCK - 9), digit: new Uint32Array([8])});
        scan.run(blocks, true);
        expect(counts.subarray(0, entries)).toEqual(expected);
        expect(counts.subarray(entries).every((word) => word === RUBBISH)).toBe(true);
    });

    it('copy the instances into that order, bit by bit and no more of them than there are', () => {
        const [count, words] = [70, 5];
        const order = Uint32Array.from({length: count}, (_, i) => (i * 27) % count);
        const pairs = rubbish(200);
        order.forEach((slot, i) => pairs.set([0, slot], i * 2));
        // Not a number, which a copy by way of floats may change.
        const instances = Uint32Array.from({length: 100 * words}, (_, i) => 0x7f800001 + i);
        const sorted = rubbish(100 * words);
        bind(gather, GATHER_BINDINGS, {
            pairs,
            instances,
            sorted,
            frame: frameOf(count),
            stride: new Uint32Array([words]),
        });
        gather.run(count, true);
        order.forEach((slot, i) => {
            expect(sorted.subarray(i * words, (i + 1) * words)).toEqual(
                instances.subarray(slot * words, (slot + 1) * words)
            );
        });
        expect(sorted.subarray(count * words).every((word) => word === RUBBISH)).toBe(true);
    });
});
