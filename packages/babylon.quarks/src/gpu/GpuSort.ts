import type {ComputeBuffer, ComputeDevice, ComputeKernel, KernelState} from './ComputeDevice';
import {WORKGROUP_SIZE} from './ComputeDevice';
import {
    BLOCK,
    DIGIT_BITS,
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
} from './sortKernels';

/** The passes that sort keys of 32 bits. @internal */
export const ALL_PASSES = 32 / DIGIT_BITS;
/** Those that sort keys by their lower 16 bits. @internal */
export const SHORT_PASSES = 16 / DIGIT_BITS;

/** One pass over a digit, with kernels of its own: each keeps the buffers it is bound to. */
interface Pass {
    readonly histogram: ComputeKernel;
    readonly scan: ComputeKernel;
    readonly scatter: ComputeKernel;
    /** How far the digit is from the lowest bit. */
    readonly digit: ComputeBuffer;
}

/** The buffers that go by how many slots there are. */
interface SortBuffers {
    readonly slots: number;
    /** Key and slot of every instance, in slot order as the update kernel writes them and sorted after a run. */
    readonly pairs: ComputeBuffer;
    /** Where every other pass leaves them. */
    readonly spare: ComputeBuffer;
    readonly counts: ComputeBuffer;
    readonly sums: ComputeBuffer;
    readonly sorted: ComputeBuffer;
}

/**
 * Sorts the instances of a system on the GPU, by the keys its update kernel writes, into a buffer
 * of their own, which the batch then draws; see `sortKernels.ts`.
 * @internal
 */
export class GpuSort {
    private readonly passes: Pass[] = [];
    private readonly gather: ComputeKernel;
    private readonly stride: ComputeBuffer;
    private buffers: SortBuffers;
    private frame: ComputeBuffer | undefined;
    private hasRun = false;

    /**
     * @param instanceWords - Words an instance takes.
     * @param onSortedGone - Told of the sorted instances before their buffer is disposed.
     */
    constructor(
        private readonly device: ComputeDevice,
        private readonly instanceWords: number,
        slots: number,
        private readonly onSortedGone: (sorted: ComputeBuffer) => void
    ) {
        this.gather = device.createKernel('quarks gather', GATHER_SOURCE, GATHER_BINDINGS);
        this.stride = this.parameter(instanceWords);
        this.gather.bind('stride', this.stride);
        this.buffers = this.createBuffers(slots);
        // The first is there to be polled, the others come with the first run that takes them.
        this.addPass();
    }

    /** What the update kernel writes the keys to. */
    get pairs(): ComputeBuffer {
        return this.buffers.pairs;
    }

    /** The instances as the last run put them in order, or undefined before the first. */
    get sorted(): ComputeBuffer | undefined {
        return this.hasRun ? this.buffers.sorted : undefined;
    }

    /** How far the kernels are; see {@link ComputeKernel.poll}. Those of the other passes share their pipelines. */
    poll(ahead: boolean): KernelState[] {
        const {histogram, scan, scatter} = this.passes[0];
        return [histogram.poll(ahead), scan.poll(ahead), scatter.poll(ahead), this.gather.poll(ahead)];
    }

    /** Has room for `slots` instances, and no more. True if the buffers are others now, to {@link bind} anew. */
    fit(slots: number): boolean {
        if (this.buffers.slots === slots) {
            return false;
        }
        this.disposeBuffers();
        this.buffers = this.createBuffers(slots);
        return true;
    }

    /** Binds every buffer, with the simulation's: its instances, in slot order, and the upload of the frame. */
    bind(instances: ComputeBuffer, frame: ComputeBuffer): void {
        const {gather, passes, buffers} = this;
        this.frame = frame;
        gather.bind('pairs', buffers.pairs);
        gather.bind('instances', instances);
        gather.bind('sorted', buffers.sorted);
        gather.bind('frame', frame);
        for (let i = 0; i < passes.length; i++) {
            this.bindPass(i);
        }
    }

    /** Sorts the instances of the first `count` slots in so many `passes`, an even number. */
    run(count: number, passes: number): void {
        while (this.passes.length < passes) {
            this.addPass();
            this.bindPass(this.passes.length - 1);
        }
        this.buffers.sums.clear();
        for (let i = 0; i < passes; i++) {
            const {histogram, scan, scatter} = this.passes[i];
            histogram.run(Math.ceil(count / KEYS_EACH));
            scan.run(Math.ceil(count / BLOCK));
            scatter.run(Math.ceil(count / KEYS_EACH));
        }
        this.gather.run(count);
        this.hasRun = true;
    }

    dispose(): void {
        this.disposeBuffers();
        this.stride.dispose();
        for (const {digit} of this.passes) {
            digit.dispose();
        }
    }

    private addPass(): void {
        const {device, passes} = this;
        const digit = this.parameter(passes.length * DIGIT_BITS);
        const pass: Pass = {
            histogram: device.createKernel('quarks histogram', HISTOGRAM_SOURCE, HISTOGRAM_BINDINGS),
            scan: device.createKernel('quarks scan', SCAN_SOURCE, SCAN_BINDINGS),
            scatter: device.createKernel('quarks scatter', SCATTER_SOURCE, SCATTER_BINDINGS),
            digit,
        };
        for (const kernel of [pass.histogram, pass.scan, pass.scatter]) {
            kernel.bind('digit', digit);
        }
        passes.push(pass);
    }

    private bindPass(i: number): void {
        const {pairs, spare, counts, sums} = this.buffers;
        const {histogram, scan, scatter} = this.passes[i];
        const older = i % 2 === 0 ? pairs : spare;
        histogram.bind('older', older);
        histogram.bind('counts', counts);
        histogram.bind('sums', sums);
        scan.bind('counts', counts);
        scan.bind('sums', sums);
        scatter.bind('older', older);
        scatter.bind('newer', i % 2 === 0 ? spare : pairs);
        scatter.bind('counts', counts);
        for (const kernel of [histogram, scan, scatter]) {
            kernel.bind('frame', this.frame!);
        }
    }

    /** A buffer of one word that stays as it is. */
    private parameter(value: number): ComputeBuffer {
        const buffer = this.device.createBuffer(1, 'quarks sort parameter');
        buffer.write(new Uint32Array([value]));
        return buffer;
    }

    private createBuffers(slots: number): SortBuffers {
        const {device} = this;
        const blocks = Math.ceil(slots / BLOCK);
        return {
            slots,
            pairs: device.createBuffer(slots * 2, 'quarks sort pairs'),
            spare: device.createBuffer(slots * 2, 'quarks sort pairs'),
            counts: device.createBuffer(blocks * DIGITS, 'quarks sort counts'),
            sums: device.createBuffer(Math.ceil(blocks / WORKGROUP_SIZE) * ALL_PASSES, 'quarks sort sums'),
            sorted: device.createBuffer(slots * this.instanceWords, 'quarks sorted instances', true),
        };
    }

    private disposeBuffers(): void {
        const {pairs, spare, counts, sums, sorted} = this.buffers;
        this.hasRun = false;
        this.onSortedGone(sorted);
        for (const buffer of [pairs, spare, counts, sums, sorted]) {
            buffer.dispose();
        }
    }
}
