/**
 * Hands out the slots of a GPU particle buffer: a group of particles born together takes a run of
 * neighbouring slots, held until the last of them has died. The CPU knows when that is, so slots
 * are given and taken back here, with no counter or list of dead slots on the GPU: a particle's
 * slot, and with it the order particles are drawn in, is the same every time. The lowest free
 * slots go first, which keeps the range the GPU has to visit, {@link end}, short.
 * @internal
 */
export class SlotAllocator {
    /** Free runs in slot order, as start and end pairs; neighbouring ones are always merged. */
    private readonly free: number[] = [];
    /** The runs in use as a binary heap on the step they come free: step, start, count. */
    private heapStep = new Float64Array(64);
    private heapStart = new Uint32Array(64);
    private heapCount = new Uint32Array(64);
    private heapSize = 0;

    /** @param capacity - Slots in the buffer. */
    constructor(private capacity: number) {
        this.clear();
    }

    /** Slots in the buffer. */
    get size(): number {
        return this.capacity;
    }

    /** One past the highest slot in use: how far the kernels have to look. */
    get end(): number {
        const free = this.free;
        const last = free.length - 1;
        return last > 0 && free[last] === this.capacity ? free[last - 1] : this.capacity;
    }

    /** Free slots, in however many runs. */
    get available(): number {
        let slots = 0;
        for (let i = 0; i < this.free.length; i += 2) {
            slots += this.free[i + 1] - this.free[i];
        }
        return slots;
    }

    /** Frees every slot. */
    clear(): void {
        this.free.length = 0;
        if (this.capacity > 0) {
            this.free.push(0, this.capacity);
        }
        this.heapSize = 0;
    }

    /** Adds slots at the end of the buffer. */
    grow(capacity: number): void {
        const start = this.capacity;
        this.capacity = capacity;
        this.release(start, capacity - start);
    }

    /** Takes the slots from `capacity` on off the buffer. False, with nothing changed, while one is in use. */
    shrink(capacity: number): boolean {
        const {end, free} = this;
        if (end > capacity) {
            return false;
        }
        if (capacity < this.capacity) {
            // The free run at the end, which is there as the last slot is free.
            free.length -= 2;
            if (end < capacity) {
                free.push(end, capacity);
            }
            this.capacity = capacity;
        }
        return true;
    }

    /**
     * Takes up to `count` slots in one run, held until step `until`, and returns where the run
     * starts, with its length in {@link taken}. Fewer than asked for when the lowest free run is
     * shorter (ask again for the rest), and none when every slot is taken.
     */
    take(count: number, until: number): number {
        const free = this.free;
        if (free.length === 0) {
            this.taken = 0;
            return 0;
        }
        const start = free[0];
        const taken = Math.min(count, free[1] - start);
        if (start + taken === free[1]) {
            free.splice(0, 2);
        } else {
            free[0] = start + taken;
        }
        this.push(until, start, taken);
        this.taken = taken;
        return start;
    }

    /** Slots the last {@link take} took. */
    taken = 0;

    /** Takes back the runs held until `step` or before. */
    expire(step: number): void {
        while (this.heapSize > 0 && this.heapStep[0] <= step) {
            const start = this.heapStart[0];
            const count = this.heapCount[0];
            this.pop();
            this.release(start, count);
        }
    }

    /** Puts a run back among the free ones, merged with its neighbours. */
    private release(start: number, count: number): void {
        if (count <= 0) {
            return;
        }
        const free = this.free;
        const end = start + count;
        let low = 0;
        let high = free.length >> 1;
        while (low < high) {
            const middle = (low + high) >> 1;
            if (free[middle * 2] < start) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        const at = low * 2;
        const joinsBefore = at > 0 && free[at - 1] === start;
        const joinsAfter = at < free.length && free[at] === end;
        if (joinsBefore && joinsAfter) {
            free[at - 1] = free[at + 1];
            free.splice(at, 2);
        } else if (joinsBefore) {
            free[at - 1] = end;
        } else if (joinsAfter) {
            free[at] = start;
        } else {
            free.splice(at, 0, start, end);
        }
    }

    private push(step: number, start: number, count: number): void {
        let i = this.heapSize++;
        if (i >= this.heapStep.length) {
            this.heapStep = widened(this.heapStep, new Float64Array(i * 2));
            this.heapStart = widened(this.heapStart, new Uint32Array(i * 2));
            this.heapCount = widened(this.heapCount, new Uint32Array(i * 2));
        }
        while (i > 0) {
            const parent = (i - 1) >> 1;
            if (this.heapStep[parent] <= step) {
                break;
            }
            this.move(parent, i);
            i = parent;
        }
        this.set(i, step, start, count);
    }

    private pop(): void {
        const last = --this.heapSize;
        if (last === 0) {
            return;
        }
        const step = this.heapStep[last];
        let i = 0;
        for (;;) {
            let child = i * 2 + 1;
            if (child >= last) {
                break;
            }
            if (child + 1 < last && this.heapStep[child + 1] < this.heapStep[child]) {
                child++;
            }
            if (this.heapStep[child] >= step) {
                break;
            }
            this.move(child, i);
            i = child;
        }
        this.set(i, step, this.heapStart[last], this.heapCount[last]);
    }

    private move(from: number, to: number): void {
        this.set(to, this.heapStep[from], this.heapStart[from], this.heapCount[from]);
    }

    private set(i: number, step: number, start: number, count: number): void {
        this.heapStep[i] = step;
        this.heapStart[i] = start;
        this.heapCount[i] = count;
    }
}

function widened<T extends Float64Array | Uint32Array>(from: T, to: T): T {
    to.set(from);
    return to;
}
