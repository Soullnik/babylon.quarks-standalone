import {createSeededRandom} from 'quarks.core';
import {lifeInSteps, LifeLedger} from '../src/gpu/LifeLedger';
import {SlotAllocator} from '../src/gpu/SlotAllocator';
import {SIMULATION_STEP} from '../src/system/SimulationClock';

/** The steps the CPU's simulation gives a life: it adds the step to a double until it is there. */
function stepsOnCPU(seconds: number): number {
    let age = 0;
    let steps = 0;
    do {
        age += SIMULATION_STEP;
        steps++;
    } while (age < seconds);
    return steps;
}

describe('a life in steps', () => {
    it('ends on the step the CPU ends it on', () => {
        const lives = [1e-6, SIMULATION_STEP, 0.05, 0.1, 0.3, 0.7, 1, 1.1, 2.5, 5, 12.34, 59.99, 600];
        for (let i = 1; i <= 600; i++) {
            lives.push(i / 60, i / 10, i / 97);
        }
        for (const seconds of lives) {
            expect([seconds, Math.ceil(lifeInSteps(seconds))]).toEqual([seconds, stepsOnCPU(seconds)]);
        }
    });

    it('is no farther from the life than that takes, so what runs over it keeps its pace', () => {
        for (let seconds = 0.01; seconds < 20; seconds += 0.0137) {
            expect(Math.abs(lifeInSteps(seconds) - seconds * 60)).toBeLessThan(0.0011);
        }
        // A tenth of a second is a step more than its sixty steps a second give.
        expect(lifeInSteps(0.1)).toBeCloseTo(6.001, 6);
    });

    it('is one step for a particle with no life, or none that is a number', () => {
        for (const seconds of [0, -1, NaN, -Infinity]) {
            expect(lifeInSteps(seconds)).toBe(0.5);
        }
    });

    it('is divided, not counted, when long, and stays a number a float can hold', () => {
        expect(lifeInSteps(3600)).toBeCloseTo(216000, 6);
        expect(lifeInSteps(1e12)).toBe(1e9);
        expect(lifeInSteps(Infinity)).toBe(1e9);
    });
});

describe('LifeLedger', () => {
    it('counts a group until the step its life ends on', () => {
        const ledger = new LifeLedger();
        ledger.add(5, 0, 3);
        ledger.add(2, 0, 0.5);
        expect(ledger.live).toBe(7);
        ledger.pass(0);
        expect(ledger.live).toBe(5);
        ledger.add(1, 1, 1.2);
        ledger.pass(1);
        expect(ledger.live).toBe(6);
        ledger.pass(2);
        expect(ledger.live).toBe(0);
        ledger.pass(3);
        expect(ledger.live).toBe(0);
    });

    it('holds lives longer than it started out for, along with the shorter ones', () => {
        const ledger = new LifeLedger();
        for (let step = 0; step < 1000; step++) {
            ledger.pass(step);
        }
        ledger.add(1, 1000, 1000);
        ledger.add(10, 1000, 20);
        // Past the end of the deaths it keeps by step, which widen around the ones that are there.
        ledger.add(100, 1000, 9000);
        for (let step = 1000; step < 10000; step++) {
            ledger.pass(step);
            const steps = step - 999;
            expect(ledger.live).toBe((steps < 1000 ? 1 : 0) + (steps < 20 ? 10 : 0) + (steps < 9000 ? 100 : 0));
        }
    });

    it('holds lives that end hours away, and ends them too', () => {
        const ledger = new LifeLedger();
        const long = 70000;
        ledger.add(3, 0, long);
        ledger.add(4, 0, long);
        ledger.add(5, 0, long + 1);
        ledger.add(6, 0, 1e9);
        for (let step = 0; step < long - 1; step++) {
            ledger.pass(step);
        }
        expect(ledger.live).toBe(18);
        ledger.pass(long - 1);
        expect(ledger.live).toBe(11);
        ledger.pass(long);
        expect(ledger.live).toBe(6);
    });

    it('strikes out a life that was hours from its end when it was entered', () => {
        const ledger = new LifeLedger();
        const long = (1 << 16) + 1;
        ledger.add(10, 1, long);
        for (let step = 0; step < 5; step++) {
            ledger.pass(step);
        }
        // Near enough by now to be kept by its step, where there is nothing to take it from.
        ledger.add(-4, 1, long);
        expect(ledger.live).toBe(6);
        for (let step = 5; step < long; step++) {
            ledger.pass(step);
        }
        expect(ledger.live).toBe(6);
        ledger.pass(long);
        expect(ledger.live).toBe(0);
        ledger.pass(long + 1);
        expect(ledger.live).toBe(0);
    });

    it('keeps those that die in a step it holds them in for one more', () => {
        const ledger = new LifeLedger();
        ledger.add(3, 0, 1);
        ledger.add(4, 0, 2);
        ledger.pass(0, true);
        expect([ledger.live, ledger.held]).toEqual([7, 3]);
        // Those of the step before go, whether this one holds or not.
        ledger.pass(1, true);
        expect([ledger.live, ledger.held]).toEqual([4, 4]);
        ledger.pass(2);
        expect([ledger.live, ledger.held]).toEqual([0, 0]);
        ledger.pass(3, true);
        expect([ledger.live, ledger.held]).toEqual([0, 0]);
    });

    it('lets go of the held at once for a birth between two steps, and forgets them with the rest', () => {
        const ledger = new LifeLedger();
        ledger.add(3, 0, 1);
        ledger.add(1, 0, 2);
        ledger.pass(0, true);
        ledger.release();
        expect([ledger.live, ledger.held]).toEqual([1, 0]);
        ledger.release();
        expect(ledger.live).toBe(1);
        ledger.pass(1, true);
        ledger.clear(2);
        expect([ledger.live, ledger.held]).toEqual([0, 0]);
        ledger.add(2, 2, 2);
        ledger.pass(2);
        expect(ledger.live).toBe(2);
    });

    it('holds lives that ended hours after they were entered', () => {
        const ledger = new LifeLedger();
        const long = 70000;
        ledger.add(3, 0, long);
        ledger.add(6, 0, 1e9);
        for (let step = 0; step < long; step++) {
            ledger.pass(step, step % 2 === 1);
        }
        expect([ledger.live, ledger.held]).toEqual([9, 3]);
        ledger.pass(long);
        expect(ledger.live).toBe(6);
    });

    it('tells who dies in the step to come, but for those born in it', () => {
        const ledger = new LifeLedger();
        ledger.add(3, 0, 2);
        ledger.add(5, 0, 1);
        expect(ledger.ending).toBe(0);
        ledger.pass(0);
        expect([ledger.live, ledger.ending]).toEqual([3, 3]);
        ledger.add(2, 1, 1);
        ledger.add(-1, 1, 1);
        ledger.add(1, 1, 2);
        expect([ledger.live, ledger.ending]).toEqual([5, 3]);
        ledger.pass(1);
        expect([ledger.live, ledger.ending]).toEqual([1, 1]);
        ledger.add(4, 2, 1);
        ledger.clear(2);
        expect([ledger.live, ledger.ending]).toEqual([0, 0]);
    });

    it('tells it of lives that ended hours after they were entered', () => {
        const ledger = new LifeLedger();
        const long = 70000;
        ledger.add(3, 0, long);
        for (let step = 0; step < long - 1; step++) {
            expect(ledger.ending).toBe(0);
            ledger.pass(step);
        }
        expect(ledger.ending).toBe(3);
        ledger.pass(long - 1);
        expect([ledger.live, ledger.ending]).toEqual([0, 0]);
    });

    it('forgets everyone at once', () => {
        const ledger = new LifeLedger();
        ledger.add(3, 0, 2);
        ledger.add(3, 0, 1e6);
        ledger.pass(0);
        ledger.clear(1);
        expect(ledger.live).toBe(0);
        ledger.pass(1);
        expect(ledger.live).toBe(0);
        ledger.add(2, 2, 2);
        ledger.pass(2);
        expect(ledger.live).toBe(2);
        ledger.pass(3);
        expect(ledger.live).toBe(0);
    });

    it('agrees with a list of the living, whatever is entered', () => {
        const random = createSeededRandom(7);
        for (let round = 0; round < 5; round++) {
            const ledger = new LifeLedger();
            let living: Array<{dies: number; count: number}> = [];
            for (let step = 0; step < 4000; step++) {
                while (random() < 0.3) {
                    const steps = random() < 0.05 ? random() * 5000 : random() * 90;
                    const count = 1 + Math.floor(random() * 9);
                    ledger.add(count, step, steps);
                    living.push({dies: step + Math.max(1, Math.ceil(steps)) - 1, count});
                }
                ledger.pass(step);
                living = living.filter(({dies}) => dies > step);
                expect(ledger.live).toBe(living.reduce((sum, {count}) => sum + count, 0));
                if (random() < 0.001) {
                    ledger.clear(step + 1);
                    living = [];
                }
            }
        }
    });
});

describe('SlotAllocator', () => {
    it('gives the lowest free slots first, in one run', () => {
        const slots = new SlotAllocator(10);
        expect([slots.size, slots.end, slots.available]).toEqual([10, 0, 10]);
        expect(slots.take(4, 5)).toBe(0);
        expect(slots.taken).toBe(4);
        expect(slots.take(3, 1)).toBe(4);
        expect(slots.take(1, 9)).toBe(7);
        expect([slots.end, slots.available]).toEqual([8, 2]);
        slots.expire(1);
        // The hole in the middle goes before the end of the buffer.
        expect(slots.take(2, 9)).toBe(4);
        expect(slots.end).toBe(8);
    });

    it('gives a run as long as there is one, and the rest when asked again', () => {
        const slots = new SlotAllocator(8);
        slots.take(2, 1);
        slots.take(2, 9);
        slots.take(4, 9);
        slots.expire(1);
        expect(slots.take(5, 9)).toBe(0);
        expect(slots.taken).toBe(2);
        slots.take(3, 9);
        expect(slots.taken).toBe(0);
        expect([slots.end, slots.available]).toEqual([8, 0]);
    });

    it('takes a run back on its step, and merges it with the free ones on either side', () => {
        const slots = new SlotAllocator(12);
        for (const until of [3, 1, 4, 2]) {
            slots.take(2, until);
        }
        slots.expire(0);
        expect(slots.available).toBe(4);
        slots.expire(1); // Slots 2 and 3, with nothing free beside them.
        expect([slots.end, slots.available]).toEqual([8, 6]);
        slots.expire(2); // 6 and 7, before the free end.
        expect([slots.end, slots.available]).toEqual([6, 8]);
        slots.expire(3); // 0 and 1, before 2 and 3.
        expect([slots.end, slots.available]).toEqual([6, 10]);
        slots.expire(4); // 4 and 5, between two free runs.
        expect([slots.end, slots.available]).toEqual([0, 12]);
        // All of it is one run again.
        slots.take(12, 5);
        expect(slots.taken).toBe(12);
        // And a run that ends where the free ones begin.
        slots.expire(5);
        slots.take(2, 7);
        slots.take(2, 6);
        slots.take(1, 9);
        slots.expire(7);
        slots.take(4, 9);
        expect(slots.taken).toBe(4);
    });

    it('grows at the end, whether its last slot is taken or not', () => {
        const slots = new SlotAllocator(4);
        slots.take(4, 9);
        slots.grow(6);
        expect([slots.size, slots.end, slots.available]).toEqual([6, 4, 2]);
        slots.grow(10);
        expect(slots.take(8, 9)).toBe(4);
        expect(slots.taken).toBe(6);
        slots.grow(10);
        expect(slots.available).toBe(0);
    });

    it('gives up slots at the end, as long as none of them is taken', () => {
        const slots = new SlotAllocator(10);
        slots.take(3, 1);
        slots.take(3, 9);
        expect([slots.shrink(5), slots.size, slots.available]).toEqual([false, 10, 4]);
        expect([slots.shrink(8), slots.size, slots.end, slots.available]).toEqual([true, 8, 6, 2]);
        expect([slots.shrink(6), slots.size, slots.end, slots.available]).toEqual([true, 6, 6, 0]);
        expect([slots.shrink(6), slots.shrink(7), slots.size]).toEqual([true, true, 6]);
        slots.expire(1);
        expect([slots.take(5, 9), slots.taken, slots.available]).toEqual([0, 3, 0]);
        slots.grow(8);
        expect([slots.take(5, 9), slots.taken]).toEqual([6, 2]);
        slots.clear();
        expect([slots.shrink(0), slots.size, slots.end, slots.available]).toEqual([true, 0, 0, 0]);
    });

    it('can start out with no slots at all', () => {
        const slots = new SlotAllocator(0);
        expect([slots.size, slots.end, slots.available]).toEqual([0, 0, 0]);
        slots.take(1, 1);
        expect(slots.taken).toBe(0);
        slots.grow(3);
        slots.take(3, 1);
        expect(slots.taken).toBe(3);
    });

    it('frees every slot when cleared, and no step frees them again', () => {
        const slots = new SlotAllocator(6);
        slots.take(3, 2);
        slots.take(1, 4);
        slots.clear();
        expect([slots.end, slots.available]).toEqual([0, 6]);
        slots.take(6, 8);
        slots.expire(7);
        expect(slots.available).toBe(0);
        slots.expire(8);
        expect(slots.available).toBe(6);
    });

    it('never gives a slot away while it is held, whatever the order of the ends', () => {
        const random = createSeededRandom(11);
        for (let round = 0; round < 8; round++) {
            const slots = new SlotAllocator(1 + Math.floor(random() * 400));
            /** The step each slot is held until, -1 for a free one. */
            let held = new Array<number>(slots.size).fill(-1);
            for (let step = 0; step < 600; step++) {
                slots.expire(step);
                held = held.map((until) => (until <= step ? -1 : until));
                while (random() < 0.6) {
                    const wanted = 1 + Math.floor(random() * (random() < 0.1 ? 60 : 4));
                    const until = step + 1 + Math.floor(random() * 150);
                    const lowest = held.indexOf(-1);
                    const slot = slots.take(wanted, until);
                    if (lowest === -1) {
                        expect(slots.taken).toBe(0);
                        break;
                    }
                    expect(slot).toBe(lowest);
                    expect(slots.taken).toBeGreaterThan(0);
                    expect(slots.taken).toBeLessThanOrEqual(wanted);
                    for (let i = slot; i < slot + slots.taken; i++) {
                        expect(held[i]).toBe(-1);
                        held[i] = until;
                    }
                    if (slots.taken < wanted) {
                        // Cut short only by a slot in use or the end of the buffer.
                        expect(held[slot + slots.taken] ?? step + 1).toBeGreaterThan(step);
                    }
                }
                if (random() < 0.01) {
                    const size = slots.size + Math.floor(random() * 50);
                    held = [...held, ...new Array<number>(size - slots.size).fill(-1)];
                    slots.grow(size);
                }
                const highest = held.reduce((last, until, i) => (until === -1 ? last : i + 1), 0);
                expect(slots.end).toBe(highest);
                expect(slots.available).toBe(held.filter((until) => until === -1).length);
            }
        }
    });
});
