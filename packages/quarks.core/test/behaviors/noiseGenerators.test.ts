import {
    ApplyForce,
    Bezier,
    ConstantValue,
    createSeededRandom,
    IntervalValue,
    Noise,
    PiecewiseBezier,
    RandomBetweenCurves,
    SpriteParticle,
    Vector3,
    withRandomSource,
} from '../../src';
import type {SimplexNoise} from '../../src/util/SimplexNoise';

const flat = (value: number) => new PiecewiseBezier([[new Bezier(value, value, value, value), 0]]);

/**
 * Noise reads its settings per particle, so a random one (an interval, two curves) has to be
 * rolled into every particle, not only the first that reads it.
 */
describe.each([
    ['IntervalValue', () => new IntervalValue(0.5, 2)],
    ['RandomBetweenCurves', () => new RandomBetweenCurves(flat(0.5), flat(2))],
])('Noise with a random %s strength', (_name, power) => {
    it('rolls it for every particle, new or recycled', () => {
        withRandomSource(createSeededRandom(4), () => {
            const noise = new Noise(new ConstantValue(1), power(), power(), new ConstantValue(0.5));
            const particles = [0, 1, 2].map(() => {
                const p = new SpriteParticle();
                p.life = 1;
                p.age = 0.3;
                return p;
            });
            for (let round = 0; round < 2; round++) {
                for (const p of particles) {
                    p.memory.length = 0;
                    p.position.set(0, 0, 0);
                    noise.initialize(p);
                }
                noise.frameUpdate(1 / 60);
                for (const p of particles) noise.update(p, 1 / 60);
                for (const p of particles) {
                    expect(Number.isFinite(p.position.x)).toBe(true);
                    expect(Number.isFinite(p.position.y)).toBe(true);
                    expect(Number.isFinite(p.rotation as number)).toBe(true);
                }
            }
        });
    });
});

describe('several Noise behaviors on one particle', () => {
    type State = {owner: Noise; lastPos: Float64Array; lastRot: number; next?: State};
    const states = (p: SpriteParticle): State[] => {
        const found: State[] = [];
        for (let s = (p as unknown as {_noiseState?: State})._noiseState; s !== undefined; s = s.next) found.push(s);
        return found;
    };
    const make = (power: number) =>
        new Noise(new ConstantValue(power), new ConstantValue(power), new ConstantValue(1), new ConstantValue(1));

    function play(p: SpriteParticle, behaviors: Noise[], steps: number): void {
        for (let i = 0; i < steps; i++) {
            for (const noise of behaviors) {
                noise.frameUpdate(1 / 60);
                noise.update(p, 1 / 60);
            }
            p.age += 1 / 60;
        }
    }

    it('each take back their own offset, so the particle stays where they put it together', () => {
        withRandomSource(createSeededRandom(4), () => {
            const behaviors = [make(1), make(2), make(3)];
            const p = new SpriteParticle();
            p.life = 100;
            for (let life = 0; life < 2; life++) {
                p.age = 0;
                p.rotation = 0;
                p.memory.length = 0;
                p.position.set(0, 0, 0);
                for (const noise of behaviors) noise.initialize(p);
                expect(states(p)).toHaveLength(3);
                play(p, behaviors, 300);
                const sum = [0, 1, 2].map((axis) => states(p).reduce((all, {lastPos}) => all + lastPos[axis], 0));
                expect(p.position.x).toBeCloseTo(sum[0], 5);
                expect(p.position.y).toBeCloseTo(sum[1], 5);
                expect(p.position.z).toBeCloseTo(sum[2], 5);
                expect(p.rotation).toBeCloseTo(
                    states(p).reduce((all, {lastRot}) => all + lastRot, 0),
                    5
                );
            }
        });
    });

    /** A particle born under `behaviors`, a second along. */
    const born = (behaviors: Noise[]): SpriteParticle => {
        const p = new SpriteParticle();
        p.life = 100;
        for (const noise of behaviors) noise.initialize(p);
        play(p, behaviors, 60);
        return p;
    };
    const offsetOf = (p: SpriteParticle) => [0, 1, 2].map((i) => states(p).reduce((all, s) => all + s.lastPos[i], 0));

    it('go on where the ones they replace were, and leave alone what they never started', () => {
        const old = make(1);
        const p = born([old]);
        const [first, added] = [make(1), make(2)];
        Noise._handOver([old], [first, added], [p], 1);
        expect(states(p).map(({owner}) => owner)).toEqual([first]);
        play(p, [first, added], 60);
        expect(states(p)).toHaveLength(1);
        expect(p.position.x).toBeCloseTo(states(p)[0].lastPos[0], 5);
        expect(p.position.x).not.toBe(0);
    });

    it('keep to their own offsets when others are put before them, taken away or moved', () => {
        const [a, b, c] = [make(1), make(2), make(3)];
        const lists = [[a, b], [c, a, b], [b, a], [b], [a, b]];
        const p = born(lists[0]);
        for (let i = 1; i < lists.length; i++) {
            const before = states(p).map(({owner}) => owner);
            Noise._handOver(lists[i - 1], lists[i], [p], 1);
            expect(states(p).map(({owner}) => owner)).toEqual(before);
            play(p, lists[i], 30);
            // Whatever is gone left its last offset where it was, for the day it comes back.
            const offset = offsetOf(p);
            expect(p.position.x).toBeCloseTo(offset[0], 5);
            expect(p.position.y).toBeCloseTo(offset[1], 5);
        }
    });

    it('take over for the living alone, and from none born since', () => {
        const [old, heir] = [make(1), make(1)];
        const [alive, dead, newborn] = [born([old]), born([old]), born([old])];
        heir.initialize(newborn);
        Noise._handOver([old], [heir], [alive, newborn, dead], 2);
        expect(states(alive).map(({owner}) => owner)).toEqual([heir]);
        expect(states(newborn).map(({owner}) => owner)).toEqual([old, heir]);
        // The pool's others drop it at their next birth.
        Noise._forget(dead, [heir]);
        expect(states(dead)).toEqual([]);
    });

    it('are forgotten at a birth without them, and the others’ are used again', () => {
        const [a, b, c, d] = [make(1), make(2), make(3), make(4)];
        for (const [left, kept] of [
            [
                [a, b, c, d],
                [a, b, c, d],
            ],
            [
                [b, d],
                [b, d],
            ],
            [
                [c, a],
                [a, c],
            ],
            [[d], [d]],
            [[], []],
        ]) {
            const p = born([a, b, c, d]);
            const before = states(p);
            Noise._forget(p, left);
            expect(states(p).map(({owner}) => owner)).toEqual(kept);
            for (const state of states(p)) {
                expect(before).toContain(state);
            }
        }
        const none = new SpriteParticle();
        Noise._forget(none, [a]);
        expect(states(none)).toEqual([]);
    });

    it('are paired by their place among each other, whatever else is in the list', () => {
        const [a, b, c, d] = [make(1), make(2), make(3), make(4)];
        const force = new ApplyForce(new Vector3(0, 1, 0), new ConstantValue(1));
        expect(Noise._heirs([a, force, b], [c, d])).toEqual([
            [a, c],
            [b, d],
        ]);
        expect(Noise._heirs([a, b], [force, a, c])).toEqual([[b, c]]);
        // One that was there keeps its own, and one more has nobody to take over from.
        expect(Noise._heirs([a, b], [b, a])).toEqual([]);
        expect(Noise._heirs([a], [a, c])).toEqual([]);
        expect(Noise._heirs([a], [force])).toEqual([]);
        // Each once, though it is listed twice.
        expect(Noise._heirs([a, a, b], [c, d, c])).toEqual([[a, c]]);
    });
});

describe('what a renderer that samples the noise itself reads', () => {
    it('is how far the field has scrolled', () => {
        const noise = new Noise(new ConstantValue(1), new ConstantValue(1));
        noise.frameUpdate(0.5);
        expect(noise._scroll).toBe(0);
        noise.scrollSpeed = new ConstantValue(3);
        noise.frameUpdate(0.5);
        noise.frameUpdate(0.25);
        expect(noise._scroll).toBeCloseTo(2.25, 9);
    });

    it('is the permutation of each field the particles pick from, the same every time', () => {
        const fields = Array.from({length: Noise._GENERATORS}, (_, i) => Noise._permutation(i));
        expect(new Set(fields.map((field) => field.join())).size).toBe(Noise._GENERATORS);
        expect(Noise._permutation(0)).toBe(fields[0]);

        const picked = new Set<Uint8Array>();
        const noise = new Noise(new ConstantValue(1), new ConstantValue(1));
        for (let i = 0; i < 50; i++) {
            const p = new SpriteParticle();
            noise.initialize(p);
            const {generatorX, generatorW} = (p as unknown as Record<string, Record<string, SimplexNoise>>)._noiseState;
            picked.add(generatorX._permutation).add(generatorW._permutation);
        }
        expect(picked.size).toBeGreaterThan(1);
        for (const field of picked) expect(fields).toContain(field);
    });
});
