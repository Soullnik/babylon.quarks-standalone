import {
    Bezier,
    ConstantValue,
    FrameOverLife,
    type FrameOverLifeOptions,
    type FunctionValueGenerator,
    IntervalValue,
    type IParticleSystem,
    ParticleStore,
    PiecewiseBezier,
    planBehaviorFusion,
    RandomBetweenCurves,
    SpriteParticle,
    type ValueGenerator,
} from '../../src';

function particle(store: ParticleStore, row: number, age: number, life: number): SpriteParticle {
    const p = new SpriteParticle(store, row);
    p.age = age;
    p.life = life;
    return p;
}

interface Host {
    /** The system the behavior is told it runs in, if any. */
    system?: IParticleSystem;
    /** The step from the particles' ages on. */
    delta?: number;
    /** False for particles born before they had the behavior. */
    initialized?: boolean;
}

/**
 * Runs the behavior's own passes and the fused one on copies, the fused one taking the rolls from
 * the particles and from their column; all must agree, and the particles are returned.
 */
function playedBy(
    behavior: FrameOverLife,
    ages: number[],
    life = 2,
    {system, delta = 0, initialized = true}: Host = {}
): SpriteParticle[] {
    const stores = Array.from({length: 4}, () => new ParticleStore(ages.length));
    const [own, single, fused, columns] = stores.map((store) => ages.map((age, i) => particle(store, i, age, life)));
    own.forEach((p, i) => {
        if (initialized) {
            behavior.initialize(p);
        }
        for (const copy of [single, fused, columns]) {
            copy[i].memory = p.memory.slice();
        }
        stores[3].recordMemory(i, columns[i].memory);
    });
    behavior.frameUpdate(delta, system);
    behavior.updateAll(own, own.length, delta);
    single.forEach((p) => behavior.update(p, delta));
    const steps = planBehaviorFusion([behavior]);
    expect(steps[0].run).toBeDefined();
    steps[0].run!([behavior], fused, fused.length, delta, stores[2]);
    steps[0].run!([behavior], columns, columns.length, delta, stores[3]);
    const frames = own.map((p) => p.uvTile);
    for (const copy of [single, fused, columns]) {
        expect(copy.map((p) => p.uvTile)).toEqual(frames);
    }
    return own;
}

/** The frames of the particles {@link playedBy} the behavior. */
function framesOf(...played: Parameters<typeof playedBy>): number[] {
    return playedBy(...played).map((p) => p.uvTile);
}

/**
 * What a system that blends its tiles gives the shader for them: each frame with the step from its
 * cell to the one it fades into, 1 where the behavior has none of its own.
 */
function steppedFramesOf(...played: Parameters<typeof playedBy>): Array<[frame: number, step: number]> {
    const particles = playedBy(...played);
    const [behavior, , , {system} = {} as Host] = played;
    // Between others' numbers, which stay as they are.
    const tiles = new Float32Array(particles.length * 2 + 4).fill(-7);
    particles.forEach((p, i) => tiles.set([p.uvTile, 1], i * 2 + 2));
    if (behavior._stepsTiles(system)) {
        behavior._writeTileSteps(tiles, 2, particles, particles.length, system);
    }
    expect([...tiles.subarray(0, 2), ...tiles.subarray(-2)]).toEqual([-7, -7, -7, -7]);
    return particles.map((_, i) => [tiles[i * 2 + 2], tiles[i * 2 + 3]]);
}

/** The cells of a sheet of `count` the shader mixes for a frame and its step, by their shares. */
function cellsDrawn([frame, step]: [number, number], count: number): Map<number, number> {
    const wrap = (cell: number) => ((cell % count) + count) % count;
    const cell = wrap(Math.floor(frame));
    const share = frame - Math.floor(frame);
    const shares = new Map([[cell, 1 - share]]);
    if (share > 0) {
        const next = wrap(cell + step);
        shares.set(next, (shares.get(next) ?? 0) + share);
    }
    return shares;
}

/** A curve through straight pieces from one `[t, frame]` to the next. */
function through(...keys: Array<[number, number]>): PiecewiseBezier {
    return new PiecewiseBezier(
        keys.slice(1).map(([, b], i): [Bezier, number] => {
            const [t, a] = keys[i];
            return [new Bezier(a, a + (b - a) / 3, a + ((b - a) * 2) / 3, b), t];
        })
    );
}

/** Up to the frame count, as a sheet played over the life is often written. */
const upTo = (frames: number) => through([0, 0], [1, frames]);

/** Systems by the columns and rows of their sheet. */
const sheet = (uTileCount: number, vTileCount: number) => ({uTileCount, vTileCount}) as IParticleSystem;

describe('FrameOverLife', () => {
    const ramp = () => new PiecewiseBezier([[new Bezier(0, 1, 2, 3), 0]]);

    it('without options samples the frame at the life fraction', () => {
        // A particle at age == life is dead and skipped, so the last one is just short of it.
        const frames = framesOf(new FrameOverLife(ramp()), [0, 1, 1.9999]);
        expect(frames.map((f) => Math.round(f * 100) / 100)).toEqual([0, 1.5, 3]);
    });

    it('plays the curve several times over the life with cycles', () => {
        const frames = framesOf(new FrameOverLife(ramp(), {cycles: 2}), [0, 0.5, 1, 1.5, 1.9999]);
        expect(frames.map((f) => Math.round(f * 100) / 100)).toEqual([0, 1.5, 0, 1.5, 3]);
    });

    const rounded = (frames: number[]) => frames.map((f) => Math.round(f * 100) / 100);

    it('ends where the life does in a part of a cycle, and on the last frame after whole ones', () => {
        // A step that takes the particle to the end of its life, where a ring buffer keeps it.
        const end = (cycles: number) =>
            rounded(framesOf(new FrameOverLife(upTo(16), {cycles}), [0.99], 1, {delta: 0.02}))[0];
        expect(end(0.5)).toBe(8);
        expect(end(2.25)).toBe(4);
        expect(end(1)).toBe(16);
        expect(end(3)).toBe(16);
        // Whole but for rounding: 7.000000000000001.
        expect(end(0.07 * 100)).toBe(16);
        // No cycles is one.
        expect(end(0)).toBe(16);
        expect(end(-0.5)).toBe(16);
    });

    it('plays at a frame rate by age in seconds, wrapping within the segment', () => {
        const behavior = new FrameOverLife(new ConstantValue(4), {fps: 10, frameCount: 3});
        expect(rounded(framesOf(behavior, [0, 0.1, 0.2, 0.3, 0.4], 10))).toEqual([4, 5, 6, 4, 5]);
    });

    it('runs on between whole frames at a frame rate, as Unity does, so tiles can blend', () => {
        // Unity 6000.6, 4x4 sheet at 4 fps: AnimFrame 0.4 at 0.1 s, 1.5 at 0.375 s, and 1.6 at
        // 4.4 s, wrapped round the 16 frames; the blend is the part past the whole frame.
        const behavior = new FrameOverLife(new ConstantValue(0), {fps: 4, frameCount: 16});
        expect(rounded(framesOf(behavior, [0.1, 0.375, 1.125, 3.9, 4.4], 10))).toEqual([0.4, 1.5, 4.5, 15.6, 1.6]);
    });

    it('plays the frame the step ends on, wrapping below 0 as well, whatever the cycles', () => {
        const behavior = new FrameOverLife(ramp(), {
            fps: 10,
            frameCount: 4,
            startFrame: new ConstantValue(-2),
            cycles: 3,
        });
        // The first frame is the curve's at that age of the life, 10 s: 0.03 and 0.12.
        expect(rounded(framesOf(behavior, [0.05, 0.35], 10, {delta: 0.05}))).toEqual([3.03, 2.12]);
        expect(rounded(framesOf(new FrameOverLife(ramp(), {cycles: 2}), [0.5], 2, {delta: 0.25}))).toEqual([2.25]);
    });

    it('holds the last frame of the segment when not looping, whole', () => {
        const behavior = new FrameOverLife(new ConstantValue(0), {fps: 10, frameCount: 3, loop: false});
        expect(rounded(framesOf(behavior, [0, 0.15, 0.25, 0.9], 10))).toEqual([0, 1.5, 2, 2]);
    });

    it('starts each particle at its own random frame', () => {
        const behavior = new FrameOverLife(new ConstantValue(0), {
            fps: 1,
            frameCount: 16,
            startFrame: new IntervalValue(0, 16),
        });
        const frames = framesOf(behavior, new Array(32).fill(0), 10);
        expect(new Set(frames.map((f) => Math.floor(f))).size).toBeGreaterThan(4);
        for (const frame of frames) {
            expect(frame).toBeGreaterThanOrEqual(0);
            expect(frame).toBeLessThan(16);
        }
    });

    it("adds the start frame fraction and all and wraps it round the frames, as Unity's Start Frame", () => {
        // Unity 6000.6, 4x4 sheet, Start Frame 0.3 (4.8 frames): frame 5.2 at 0.1 s at 4 fps and
        // over a 4 s life; Start Frame 0.25 (4 frames) at 3.9 s of a 4 s life: 15.6 + 4 wraps to 3.6.
        const atRate = new FrameOverLife(new ConstantValue(0), {
            fps: 4,
            frameCount: 16,
            startFrame: new ConstantValue(4.8),
        });
        expect(rounded(framesOf(atRate, [0.1], 10))).toEqual([5.2]);
        const sweep = () => new PiecewiseBezier([[new Bezier(0, 16 / 3, 32 / 3, 16), 0]]);
        const overLife = new FrameOverLife(sweep(), {frameCount: 16, startFrame: new ConstantValue(4.8)});
        expect(rounded(framesOf(overLife, [0.1], 4))).toEqual([5.2]);
        const nearEnd = new FrameOverLife(sweep(), {frameCount: 16, startFrame: new ConstantValue(4)});
        expect(rounded(framesOf(nearEnd, [3.9], 4))).toEqual([3.6]);
    });

    it('runs on past the sheet from a start frame without a frame count, which the shader wraps', () => {
        const behavior = new FrameOverLife(ramp(), {startFrame: new ConstantValue(14.5)});
        expect(rounded(framesOf(behavior, [0, 1, 1.9999]))).toEqual([14.5, 16, 17.5]);
    });

    it('starts below 0 on the frames before the first, wrapped within the segment', () => {
        const behavior = new FrameOverLife(ramp(), {frameCount: 16, startFrame: new ConstantValue(-0.5)});
        expect(rounded(framesOf(behavior, [0, 1]))).toEqual([15.5, 1]);
    });

    it('runs a frameAt of its own, by a subclass or set on the instance, one by one and all at once', () => {
        /** Whole frames alone, counted from 100. */
        class Whole extends FrameOverLife {
            frameAt(p: SpriteParticle, age: number, t: number): number {
                return 100 + Math.floor(super.frameAt(p, age, t));
            }
        }
        /** The frames after a step of two particles alive and of a dead one, which is left alone. */
        const played = (behavior: FrameOverLife) => {
            const all = new ParticleStore(3);
            const single = new ParticleStore(3);
            const [a, b] = [all, single].map((store) => [0.5, 1.5, 2].map((age, i) => particle(store, i, age, 2)));
            behavior.frameUpdate(0);
            behavior.updateAll(a, a.length, 0);
            b.slice(0, 2).forEach((p) => behavior.update(p, 0));
            const frames = a.map((p) => p.uvTile);
            expect(b.map((p) => p.uvTile)).toEqual(frames);
            return frames;
        };
        expect(played(new Whole(ramp()))).toEqual([100, 102, 0]);
        expect(played(new Whole(ramp(), {fps: 10, frameCount: 4}))).toEqual([101, 105, 0]);
        expect(played(new Whole(ramp(), {frameCount: 2, clampBlending: true}))).toEqual([100, 101, 0]);
        const behavior = new FrameOverLife(ramp());
        behavior.frameAt = () => 7;
        expect(played(behavior)).toEqual([7, 7, 0]);
        /** One particle is a pass of one, so `updateAll` cannot go through `update` in turn. */
        class Passes extends Whole {
            update(p: SpriteParticle, delta: number): void {
                this.updateAll([p], 1, delta);
            }
        }
        expect(played(new Passes(ramp()))).toEqual([100, 102, 0]);
        expect(played(new Passes(ramp(), {frameCount: 2, clampBlending: true}))).toEqual([100, 101, 0]);
    });

    it('round-trips its options through JSON and clone', () => {
        const behavior = new FrameOverLife(new ConstantValue(2), {
            fps: 12,
            cycles: 3,
            frameCount: 8,
            loop: false,
            random: true,
            startFrame: new IntervalValue(0, 4),
        });
        for (const copy of [
            FrameOverLife.fromJSON(behavior.toJSON()) as FrameOverLife,
            behavior.clone() as FrameOverLife,
        ]) {
            expect(copy.fps).toBe(12);
            expect(copy.cycles).toBe(3);
            expect(copy.frameCount).toBe(8);
            expect(copy.loop).toBe(false);
            expect(copy.random).toBe(true);
            expect(copy.startFrame).toBeInstanceOf(IntervalValue);
        }
        expect(new FrameOverLife(new ConstantValue(1)).toJSON()).toEqual({
            type: 'FrameOverLife',
            frame: new ConstantValue(1).toJSON(),
        });
    });

    describe('clampBlending', () => {
        const held = (frame: PiecewiseBezier | ConstantValue, options: FrameOverLifeOptions = {}) =>
            new FrameOverLife(frame as PiecewiseBezier, {...options, clampBlending: true});
        /** The frames of a particle that lives 1 s, at `lives` of it, on a 4 x 4 sheet. */
        const at = (behavior: FrameOverLife, lives: number[], system = sheet(4, 4)) =>
            rounded(framesOf(behavior, lives, 1, {system}));

        it('holds the last frame of the sheet, whole, instead of running on into the first', () => {
            const lives = [0, 0.25, 0.9, 0.9375, 0.97, 0.9999];
            // Past 15 `blendTiles` fades the last frame into the first.
            expect(at(new FrameOverLife(upTo(16)), lives)).toEqual([0, 4, 14.4, 15, 15.52, 16]);
            expect(at(held(upTo(16)), lives)).toEqual([0, 4, 14.4, 15, 15, 15]);
            // The sheet of the system, whatever it is.
            expect(at(held(upTo(16)), [0.3, 0.5, 0.97], sheet(4, 2))).toEqual([4.8, 7, 7]);
        });

        it('keeps to the frames at either end of the life, however the curve leaves them', () => {
            expect(at(held(through([0, 16], [1, 0])), [0, 0.03, 0.5, 0.97])).toEqual([15, 15, 8, 0.48]);
            expect(at(held(through([0, -1], [1, 17])), [0, 0.03, 0.5, 0.97])).toEqual([0, 0, 8, 15]);
            // Up to the count and back within the life.
            expect(at(held(through([0, 0], [0.5, 16], [1, 0])), [0.25, 0.49, 0.5, 0.51])).toEqual([8, 15, 15, 15]);
        });

        it('takes the last frame of the segment, else of the row, for the last', () => {
            expect(at(held(upTo(5), {frameCount: 5}), [0.5, 0.79, 0.97])).toEqual([2.5, 3.95, 4]);
            // A segment is taken at its word, on a sheet the shader goes round twice for it.
            expect(at(held(upTo(16), {frameCount: 16}), [0.6, 0.97], sheet(4, 2))).toEqual([9.6, 15]);
            const row = {rowLength: 4, rowCount: 4, row: 2};
            // Without it the row's last frame runs on towards the first of the next row.
            expect(at(new FrameOverLife(upTo(4), row), [0.5, 0.97])).toEqual([10, 11.88]);
            expect(at(held(upTo(4), row), [0.5, 0.97])).toEqual([10, 11]);
            expect(at(held(upTo(3), {...row, frameCount: 3}), [0.5, 0.97])).toEqual([9.5, 10]);
            // A segment that is longer than the row ends with it.
            expect(at(held(upTo(8), {...row, frameCount: 8}), [0.25, 0.97])).toEqual([10, 11]);
            // Part of a frame is none, and there is always one.
            expect(at(held(upTo(8), {frameCount: 7.5}), [0.5, 0.97])).toEqual([4, 6]);
            expect(at(held(upTo(8), {frameCount: 0.5}), [0.05, 0.97])).toEqual([0, 0]);
            const random = framesOf(held(upTo(4), {...row, randomRow: true}), new Array(128).fill(0.97), 1);
            expect(new Set(random.map((frame) => frame % 4))).toEqual(new Set([3]));
            expect(new Set(random.map((frame) => Math.floor(frame / 4)))).toEqual(new Set([0, 1, 2, 3]));
        });

        it('ends a particle that starts on another frame on the one before it, whole', () => {
            const lives = [0, 0.6, 0.72, 0.97];
            const from = (frames: number, options: FrameOverLifeOptions = {}) => ({
                ...options,
                startFrame: new ConstantValue(frames),
            });
            // The sheet goes round from the last frame to the first on the way there, faded as ever.
            expect(at(held(upTo(16), from(4, {frameCount: 16})), lives)).toEqual([4, 13.6, 15.52, 3]);
            expect(at(held(upTo(16), from(4.8, {frameCount: 16})), lives)).toEqual([4.8, 14.4, 0.32, 3]);
            expect(at(held(upTo(16), from(-0.5, {frameCount: 16})), lives)).toEqual([15.5, 9.1, 11.02, 14]);
            // A curve that starts below 0 starts on the start frame.
            const dips = through([0, -1], [1, 15]);
            expect(at(held(dips, from(4, {frameCount: 16})), [0, 0.03, 0.5])).toEqual([4, 4, 11]);
            // Not wrapped without a segment, which the shader does.
            expect(at(held(upTo(16), from(4.8)), lives)).toEqual([4.8, 14.4, 16.32, 19]);
            const row = {rowLength: 4, rowCount: 4, row: 2};
            expect(at(held(upTo(4), from(2, {...row, frameCount: 4})), [0, 0.25, 0.97])).toEqual([10, 11, 9]);
            // One longer than the row goes round in the row, not on into the next.
            expect(at(held(upTo(8), from(2, {...row, frameCount: 8})), [0, 0.25, 0.3, 0.97])).toEqual([10, 8, 8.4, 9]);
            // In a row without one nothing brings the frames round: they end with the row.
            expect(at(held(upTo(4), from(2, row)), [0, 0.2, 0.3, 0.97])).toEqual([10, 10.8, 11, 11]);
            expect(at(held(upTo(4), from(3.5, row)), [0, 0.97])).toEqual([11, 11]);
        });

        it('goes round a part of the sheet from its last frame to its first, as round the sheet', () => {
            const segment = {frameCount: 5, startFrame: new ConstantValue(2)};
            const lives = [0.3, 0.5, 0.6, 0.97];
            expect(at(new FrameOverLife(upTo(5), segment), lives)).toEqual([3.5, 4.5, 0, 1.85]);
            expect(at(held(upTo(5), segment), lives)).toEqual([3.5, 4.5, 0, 1]);
        });

        it('lets one cycle run on into the next, and holds the frame at the ends of the life', () => {
            // The last of 16 frames begins at 0.46875 and 0.96875 of the life.
            const lives = [0.46, 0.49, 0.5, 0.96, 0.99];
            expect(at(held(upTo(16), {cycles: 2}), lives)).toEqual([14.72, 15.68, 0, 14.72, 15]);
            // A frame on the way is the one of the sheet: 0 for 16, 15.32 for -0.68.
            const back = through([0, 16], [1, 0]);
            expect(at(held(back, {cycles: 2}), [0, 0.01, 0.49, 0.5, 0.51])).toEqual([15, 15, 0.32, 0, 15.68]);
            // Written the other way: down to -1, which is the last frame again.
            const toMinusOne = through([0, 15], [1, -1]);
            expect(at(held(toMinusOne, {cycles: 2}), [0, 0.49, 0.99])).toEqual([15, 15.32, 0]);
            // Past them at the start and at the end alike: held only where the life starts and ends.
            const dips = through([0, 17], [0.5, 5], [1, 17]);
            expect(at(held(dips, {cycles: 2}), [0, 0.25, 0.49, 0.5, 0.51, 0.99])).toEqual([15, 5, 0, 0, 0, 15]);
            // Outside all along, a frame is on the way to the nearer joint, from half the cycle on the next.
            const beyond = through([0, 17], [1, 19]);
            const around = [0.24, 0.25, 0.26, 0.74, 0.75, 0.76];
            expect(at(held(beyond, {cycles: 2}), around)).toEqual([15, 0, 0, 0, 15, 15]);
            // Past the last frame in the middle of a cycle that ends below the first, on the last again.
            expect(at(held(through([0, 0], [0.5, 18], [1, -2]), {cycles: 2}), [0.25, 0.49])).toEqual([15, 15]);
            // A life that ends within a cycle has only those joints it gets to.
            expect(at(held(upTo(16), {cycles: 1.5}), [0.66, 0.67, 0.99])).toEqual([15.84, 0.08, 7.76]);
            expect(at(held(back, {cycles: 0.5}), [0, 0.5])).toEqual([15, 12]);
            // No cycles is one.
            expect(at(held(upTo(16), {cycles: 0}), [0.5, 0.97])).toEqual([8, 15]);
            // The start frame goes round with it.
            const from = held(upTo(16), {cycles: 2, frameCount: 16, startFrame: new ConstantValue(4)});
            expect(at(from, [0.49, 0.5, 0.99])).toEqual([3.68, 4, 3]);
        });

        it('ends with the last of cycles that are whole but for rounding, and on the last of such frames', () => {
            // A life of 2.2 seconds over the 0.2 that five frames take: 11.000000000000002.
            const cycles = (2.2 * 25) / 5;
            expect(cycles).toBeGreaterThan(11);
            const inLast = [10.7, 10.9, 10.99].map((played) => played / 11);
            expect(at(held(upTo(5), {frameCount: 5, cycles}), inLast)).toEqual([3.5, 4, 4]);
            expect(at(held(upTo(5), {frameCount: 5, cycles}), [9.9 / 11])).toEqual([4.5]);
            expect(at(held(upTo(16), {cycles: 1 + Number.EPSILON}), [0.9, 0.97])).toEqual([14.4, 15]);
            // 7.000000000000001 and 28.999999999999996 frames, on a sheet of more.
            for (const frameCount of [0.07 * 100, 0.29 * 100]) {
                const whole = Math.round(frameCount);
                expect(at(held(upTo(whole), {frameCount}), [0.999], sheet(8, 8))).toEqual([whole - 1]);
            }
        });

        it('lets the cycles of a row or of a part of the sheet run on into one another too', () => {
            const lives = [0.36, 0.45, 0.5, 0.86, 0.95];
            const row = {rowLength: 4, rowCount: 4, row: 2, cycles: 2};
            expect(at(new FrameOverLife(upTo(4), row), lives)).toEqual([10.88, 11.6, 8, 10.88, 11.6]);
            expect(at(held(upTo(4), row), lives)).toEqual([10.88, 11.6, 8, 10.88, 11]);
            expect(at(held(upTo(5), {frameCount: 5, cycles: 2}), lives)).toEqual([3.6, 4.5, 0, 3.6, 4]);
            const startFrame = new ConstantValue(2);
            expect(at(held(upTo(5), {frameCount: 5, cycles: 2, startFrame}), lives)).toEqual([0.6, 1.5, 2, 0.6, 1]);
            // From another frame a row without a segment ends with it, and so does each cycle.
            expect(at(held(upTo(4), {...row, startFrame}), lives)).toEqual([11, 11, 10, 11, 11]);
            expect(at(held(upTo(4), {rowLength: 4, cycles: 2}), lives, sheet(4, 1))).toEqual([2.88, 3.6, 0, 2.88, 3]);
            // A segment of all the cells is the sheet, and so is one that goes round it twice.
            expect(at(held(upTo(16), {frameCount: 16, cycles: 2}), lives)).toEqual([11.52, 14.4, 0, 11.52, 14.4]);
            expect(at(held(upTo(16), {frameCount: 16, cycles: 2}), [0.49, 0.99])).toEqual([15.68, 15]);
            expect(at(held(upTo(32), {frameCount: 32, cycles: 2}), [0.49, 0.99])).toEqual([31.36, 31]);
        });

        it('shows no more than the first frame again on the way from one cycle to the next', () => {
            // Frame 16 is the first one again; the curve runs on to 24.
            const lives = [0.32, 0.34, 0.49, 0.5, 0.82, 0.99];
            expect(at(held(upTo(24), {cycles: 2}), lives)).toEqual([15.36, 0, 0, 0, 15, 15]);
            // And frame -1 the last.
            const fromBelow = through([0, -8], [1, 8]);
            expect(at(held(fromBelow, {cycles: 2}), [0, 0.2, 0.5, 0.7, 0.8])).toEqual([0, 0, 15, 15, 1.6]);
            // The same wherever in its cycle the curve leaves the frames for good, and however it came.
            for (const from of [0, -1]) {
                const early = held(through([0, from], [0.4, 16], [1, 20]), {cycles: 2});
                expect(at(early, [0.21, 0.3, 0.49, 0.71, 0.99])).toEqual([0, 0, 0, 15, 15]);
            }
        });

        it('holds a frame past the last in the middle of any cycle, which joins it to nothing', () => {
            const upAndDown = through([0, 0], [0.5, 16], [1, 0]);
            const lives = [0.245, 0.25, 0.255, 0.5, 0.745, 0.755];
            expect(at(new FrameOverLife(upAndDown, {cycles: 2}), lives)).toEqual([15.68, 16, 15.68, 0, 15.68, 15.68]);
            expect(at(held(upAndDown, {cycles: 2}), lives)).toEqual([15, 15, 15, 0, 15, 15]);
        });

        it('keeps a frame that does not change over the life the same in every cycle', () => {
            const lives = Array.from({length: 40}, (_, i) => i / 40);
            const frames = (frame: ValueGenerator, options: FrameOverLifeOptions = {}) =>
                new Set(at(new FrameOverLife(frame, {clampBlending: true, cycles: 3, ...options}), lives));
            expect(frames(new ConstantValue(15.7))).toEqual(new Set([15]));
            expect(frames(new ConstantValue(-0.4))).toEqual(new Set([0]));
            expect(frames(new IntervalValue(15.7, 15.7))).toEqual(new Set([15]));
            expect(frames(new ConstantValue(4.5))).toEqual(new Set([4.5]));
        });

        it('holds the frame at the very end of the life, where a ring buffer keeps it', () => {
            // Out at both ends of a cycle, on frame 17.
            const dips = through([0, 17], [0.5, 5], [1, 17]);
            const rises = through([0, -1], [1, 17]);
            const end = (curve: PiecewiseBezier, cycles: number) =>
                rounded(framesOf(held(curve, {cycles}), [0.99], 1, {system: sheet(4, 4), delta: 0.02}))[0];
            for (const cycles of [1, 2]) {
                expect(end(dips, cycles)).toBe(15);
                expect(end(rises, cycles)).toBe(15);
            }
            // The life cuts the third cycle short: among the frames, on the way in from the second
            // cycle, and past the last frame with no other cycle to come.
            expect(end(dips, 2.3)).toBe(9.8);
            expect(end(rises, 2.3)).toBe(4.4);
            expect(end(dips, 2.05)).toBe(15.8);
            expect(end(dips, 2.95)).toBe(15);
        });

        it('has the shader draw no cell that is not among the frames', () => {
            const lives = Array.from({length: 97}, (_, i) => i / 97);
            const drawn = (curve: PiecewiseBezier, options: FrameOverLifeOptions) =>
                new Set(
                    steppedFramesOf(held(curve, options), lives, 1, {system: sheet(4, 4)}).flatMap((frame) => [
                        ...cellsDrawn(frame, 16).keys(),
                    ])
                );
            const curves = [upTo(4), upTo(5), upTo(9), through([0, 5], [1, -1]), through([0, 0], [0.5, 6], [1, 0])];
            for (const curve of curves) {
                for (const cycles of [1, 2, 2.5]) {
                    for (const start of [undefined, 2, 2.6, -1, 7.5]) {
                        const played = {cycles, startFrame: start === undefined ? start : new ConstantValue(start)};
                        const row = {rowLength: 4, rowCount: 4, row: 2, ...played};
                        const outside = (cellsDrawn: Set<number>, from: number, to: number) =>
                            [...cellsDrawn].filter((cell) => cell < from || cell > to);
                        expect(outside(drawn(curve, row), 8, 11)).toEqual([]);
                        expect(outside(drawn(curve, {...row, frameCount: 3}), 8, 10)).toEqual([]);
                        expect(outside(drawn(curve, {...row, frameCount: 9}), 8, 11)).toEqual([]);
                        expect(outside(drawn(curve, {...played, frameCount: 5}), 0, 4)).toEqual([]);
                    }
                }
            }
        });

        it('holds for each particle the frame its own curve runs past', () => {
            const between = new RandomBetweenCurves(upTo(8), upTo(24));
            const behavior = new FrameOverLife(between, {clampBlending: true});
            const frames = framesOf(behavior, new Array(64).fill(0.97), 1, {system: sheet(4, 4)});
            expect(Math.max(...frames)).toBe(15);
            expect(frames.filter((frame) => frame === 15).length).toBeGreaterThan(8);
            expect(frames.filter((frame) => frame < 15).length).toBeGreaterThan(8);
            // And lets it run on between two cycles.
            const early = () => through([0, 0], [0.4, 16], [1, 20]);
            const cycles = new FrameOverLife(new RandomBetweenCurves(early(), early()), {
                clampBlending: true,
                cycles: 2,
            });
            expect(at(cycles, [0.21, 0.3, 0.49, 0.71, 0.99])).toEqual([0, 0, 0, 15, 15]);
        });

        it('leaves a frame rate to `loop`', () => {
            const ages = [0.05, 0.75, 0.79, 0.85];
            const played = (options: FrameOverLifeOptions) =>
                at(new FrameOverLife(new ConstantValue(0), {fps: 10, ...options}), ages, sheet(4, 2));
            for (const options of [{}, {frameCount: 8}, {frameCount: 8, loop: false}]) {
                expect(played({...options, clampBlending: true})).toEqual(played(options));
            }
            expect(played({frameCount: 8, clampBlending: true})).toEqual([0.5, 7.5, 7.9, 0.5]);
        });

        it('knows the sheet from the system it was last told of, and has no end to it without one', () => {
            const behavior = held(upTo(16));
            expect(rounded(framesOf(behavior, [0, 0.97], 1))).toEqual([0, 15.52]);
            expect(at(behavior, [0, 0.97], {} as IParticleSystem)).toEqual([0, 15.52]);
            expect(at(behavior, [0.97], sheet(2, 2))).toEqual([3]);
            expect(at(behavior, [0.97])).toEqual([15]);
            // Not told again.
            expect(rounded(framesOf(behavior, [0.97], 1))).toEqual([15]);
            // A segment needs none.
            expect(rounded(framesOf(held(upTo(16), {frameCount: 16}), [0.97], 1))).toEqual([15]);
            // Told at a birth alone, by a host that passes no system to `frameUpdate`.
            const born = held(upTo(16));
            born.initialize(new SpriteParticle(), sheet(4, 2));
            expect(rounded(framesOf(born, [0.97], 1))).toEqual([7]);
        });

        it('counts the frames as the options are, asked for one before any step', () => {
            const p = particle(new ParticleStore(1), 0, 0.97, 1);
            const segment = held(upTo(16), {frameCount: 8, startFrame: new ConstantValue(3)});
            expect(segment.frameAt(p, 0.97, 0.97)).toBe(2);
            segment.frameCount = 5;
            expect(segment.frameAt(p, 0.97, 0.97)).toBe(2);
            segment.startFrame = undefined;
            expect(segment.frameAt(p, 0.97, 0.97)).toBe(4);
            expect(held(upTo(4), {rowLength: 4, rowCount: 4, row: 1}).frameAt(p, 0.97, 0.97)).toBe(7);
        });

        it('gives the first and the last frame half a frame each, as VFX Graph, from a curve half a frame wider', () => {
            const behavior = held(through([0, -0.5], [1, 15.5]));
            const lives = [0, 0.03, 0.0625, 0.5, 0.9375, 0.97, 0.9999];
            expect(at(behavior, lives)).toEqual([0, 0, 0.5, 7.5, 14.5, 15, 15]);
            behavior.cycles = 2;
            // Half of the fade from the last to the first on either side of the joint.
            expect(at(behavior, [0, 0.49, 0.5, 0.51, 0.99])).toEqual([0, 15.18, 15.5, 15.82, 15]);
        });

        it('is not plain, and can be turned on and off while it plays', () => {
            const behavior = new FrameOverLife(upTo(16));
            expect(behavior.isPlain()).toBe(true);
            expect(at(behavior, [0.97])).toEqual([15.52]);
            behavior.clampBlending = true;
            expect(behavior.isPlain()).toBe(false);
            expect(at(behavior, [0.97])).toEqual([15]);
            behavior.clampBlending = false;
            expect(at(behavior, [0.97])).toEqual([15.52]);
        });

        it('is off by default, and is written, read and copied only when on', () => {
            const plain = new FrameOverLife(upTo(16));
            expect(plain.clampBlending).toBe(false);
            expect(plain.toJSON()).toEqual({type: 'FrameOverLife', frame: upTo(16).toJSON()});
            const behavior = held(upTo(16));
            expect(behavior.toJSON()).toEqual({...plain.toJSON(), clampBlending: true});
            const copies = [FrameOverLife.fromJSON(behavior.toJSON()), behavior.clone()] as FrameOverLife[];
            expect(copies.map((copy) => copy.clampBlending)).toEqual([true, true]);
            const read = (clampBlending: unknown) =>
                (FrameOverLife.fromJSON({...plain.toJSON(), clampBlending} as never) as FrameOverLife).clampBlending;
            expect([read(undefined), read(false), read('yes'), read(1)]).toEqual([false, false, false, false]);
        });
    });

    describe('the step from a frame to the one it fades into', () => {
        const row = {rowLength: 4, rowCount: 4, row: 2};
        const zero = () => new ConstantValue(0);
        const from = (frame: number) => new ConstantValue(frame);
        const flipbook = (frame: ValueGenerator | FunctionValueGenerator, options: FrameOverLifeOptions = {}) =>
            new FrameOverLife(frame, options);
        /** What the shader is given at `ages` of a particle that lives `life` seconds, on a 4 x 4 sheet. */
        const at = (behavior: FrameOverLife, ages: number[], life = 1, system = sheet(4, 4)) =>
            steppedFramesOf(behavior, ages, life, {system}).map(([frame, step]) => [rounded([frame])[0], step]);

        it('leads from the last frame of a row or of a part of the sheet back to its first', () => {
            const rate = {fps: 10};
            const ages = [0, 0.2, 0.35, 0.4];
            expect(at(flipbook(zero(), {...row, ...rate, frameCount: 4}), ages, 10)).toEqual([
                [8, 1],
                [10, 1],
                [11.5, -3],
                [8, 1],
            ]);
            expect(at(flipbook(zero(), {...rate, frameCount: 3}), ages, 10)).toEqual([
                [0, 1],
                [2, -2],
                [0.5, 1],
                [1, 1],
            ]);
            // Whatever the first is, also where it changes over the life, and round the end of the sheet.
            expect(at(flipbook(from(14), {...rate, frameCount: 4}), ages, 10)).toEqual([
                [14, 1],
                [16, 1],
                [17.5, -3],
                [14, 1],
            ]);
            expect(at(flipbook(upTo(8), {...rate, frameCount: 4}), [5, 5.1], 10)).toEqual([
                [6, 1],
                [7.08, -3],
            ]);
            // Of a last frame that plays in part, and not of one that is there by rounding alone.
            expect(at(flipbook(zero(), {...rate, frameCount: 2.5}), [0.12, 0.22, 0.3], 10)).toEqual([
                [1.2, 1],
                [2.2, -2],
                [0.5, 1],
            ]);
            expect(at(flipbook(zero(), {...rate, frameCount: 0.07 * 100}), [0.65], 10)).toEqual([[6.5, -6]]);
            expect(at(flipbook(from(1), {...row, ...rate, frameCount: 2}), [0, 0.15], 10)).toEqual([
                [9, 1],
                [10.5, -1],
            ]);
            // In cycles, from a start frame, and to the end of the life too, as a whole sheet.
            const lives = [0.25, 0.45, 0.5, 0.95];
            expect(at(flipbook(upTo(4), {...row, cycles: 2}), lives)).toEqual([
                [10, 1],
                [11.6, -3],
                [8, 1],
                [11.6, -3],
            ]);
            expect(at(flipbook(upTo(5), {frameCount: 5, cycles: 2}), lives)).toEqual([
                [2.5, 1],
                [4.5, -4],
                [0, 1],
                [4.5, -4],
            ]);
            expect(at(flipbook(upTo(5), {frameCount: 5, startFrame: from(2)}), [0.25, 0.5, 0.75])).toEqual([
                [3.25, 1],
                [4.5, -4],
                [0.75, 1],
            ]);
            expect(at(flipbook(upTo(4), row), [0.5, 0.95])).toEqual([
                [10, 1],
                [11.8, -3],
            ]);
            // What rounding adds to the end of a curve does not run past the frames.
            expect(at(flipbook(upTo(4.0004), row), [0.95])).toEqual([[11.8, -3]]);
            expect(at(flipbook(upTo(5.0004), {frameCount: 5, cycles: 2}), [0.45])).toEqual([[4.5, -4]]);
        });

        it('leads back to the first only where a part plays again, and to the first of a row always', () => {
            // Over the life once, the last frame runs on into the cell after the part, blank on many a sheet.
            expect(at(flipbook(upTo(5), {frameCount: 5}), [0.5, 0.95, 0.99])).toEqual([
                [2.5, 1],
                [4.75, 1],
                [4.95, 1],
            ]);
            expect(at(flipbook(upTo(3), {...row, frameCount: 3}), [0.9])).toEqual([[10.7, 1]]);
            // At a frame rate it goes by how long each particle lives, from its own start frame.
            const rate = {fps: 10, frameCount: 5};
            const once = flipbook(zero(), rate);
            expect([0.4, 0.5, 0.6].flatMap((life) => at(once, [0.35, 0.39], life))).toEqual([
                [3.5, 1],
                [3.9, 1],
                [3.5, 1],
                [3.9, 1],
                [3.5, 1],
                [3.9, 1],
            ]);
            expect([0.45, 0.5, 0.51].flatMap((life) => at(once, [0.43], life))).toEqual([
                [4.3, 1],
                [4.3, 1],
                [4.3, -4],
            ]);
            expect(at(flipbook(zero(), {...rate, startFrame: from(1)}), [0.33], 0.4)).toEqual([[4.3, 1]]);
            expect(at(flipbook(zero(), {...rate, startFrame: from(1)}), [0.33], 0.41)).toEqual([[4.3, -4]]);
            // From another frame of the sheet as from its first.
            expect(at(flipbook(from(3.5), rate), [0.43], 0.5)).toEqual([[7.8, 1]]);
            // A row is a sheet of its own; a part of one runs on within it, and stays where it ends.
            const inRow = {...row, fps: 10};
            expect(at(flipbook(zero(), {...inRow, frameCount: 4}), [0.35], 0.4)).toEqual([[11.5, -3]]);
            expect(at(flipbook(zero(), {...inRow, frameCount: 3}), [0.25], 0.3)).toEqual([[10.5, 1]]);
            expect(at(flipbook(from(1), {...inRow, frameCount: 3}), [0.25], 0.3)).toEqual([[11.5, 0]]);
            expect(at(flipbook(from(1), {...inRow, frameCount: 3}), [0.25], 0.31)).toEqual([[11.5, -2]]);
        });

        it('leads to the next cell from a frame that other code has set since', () => {
            const behavior = flipbook(new IntervalValue(0, 0.9), {...row, fps: 10, frameCount: 4, randomRow: true});
            const system = sheet(4, 4);
            // By steps of a sixtieth, whose sums round otherwise in the numbers the frames are kept in.
            const ages = Array.from({length: 240}, (_, i) => i / 60);
            const particles = playedBy(behavior, ages, 10, {system});
            const steps = (mayDiffer: boolean) => {
                const tiles = Float32Array.from(particles.flatMap((p) => [p.uvTile, 1]));
                behavior._writeTileSteps(tiles, 0, particles, particles.length, system, mayDiffer);
                return [...tiles];
            };
            // None has: the same as without being told.
            const own = steps(false);
            expect(steps(true)).toEqual(own);
            expect(new Set(own.filter((_, i) => i % 2 === 1))).toEqual(new Set([1, -3]));
            // Every third has another frame: one cell or four on, the last frame of another row too.
            const moved = particles.filter((_, i) => i % 3 === 0);
            moved.forEach((p, i) => (p.uvTile += i % 2 === 0 ? 1 : 4));
            expect(steps(true)).toEqual(
                particles.flatMap((p, i) => (i % 3 === 0 ? [p.uvTile, 1] : own.slice(i * 2, i * 2 + 2)))
            );
        });

        it('counts the frames of a row from its first, however far below it they begin', () => {
            const below = flipbook(from(-2), {...row, fps: 10, frameCount: 4});
            expect(at(below, [0.1, 0.25, 0.35], 10)).toEqual([
                [8, 1],
                [8.5, 1],
                [9.5, -1],
            ]);
        });

        it('goes by the first frame of each particle, and by its row', () => {
            const behavior = flipbook(new IntervalValue(0, 9), {fps: 10, frameCount: 3});
            const ages = Array.from({length: 48}, (_, i) => 0.05 + (i % 3) / 10);
            const system = sheet(4, 4);
            const particles = playedBy(behavior, ages, 10, {system});
            // One a rounding below a frame counts as that frame.
            const first = particles.map((p) =>
                Math.floor((behavior.frame as IntervalValue).genValue(p.memory) + 0.001)
            );
            expect(new Set(first).size).toBeGreaterThan(4);
            const tiles = Float32Array.from(particles.flatMap((p) => [p.uvTile, 1]));
            behavior._writeTileSteps(tiles, 0, particles, particles.length, system);
            particles.forEach((_, i) => {
                const cell = Math.floor(tiles[i * 2]);
                expect([cell - first[i], tiles[i * 2 + 1]]).toEqual([cell - first[i], cell === first[i] + 2 ? -2 : 1]);
                expect(cell).toBeGreaterThanOrEqual(first[i]);
                expect(cell).toBeLessThan(first[i] + 3);
            });
            const rows = at(flipbook(upTo(4), {...row, randomRow: true}), new Array(128).fill(0.9));
            expect(new Set(rows.map(([frame]) => Math.floor(frame / 4))).size).toBe(4);
            expect(rows.map(([frame, step]) => [Math.floor(frame) % 4, step])).toEqual(rows.map(() => [3, -3]));
        });

        it('is none from a last frame that stays, whichever part of it the frame has got to', () => {
            // What runs on past the row stays on its last frame, and so does what does not come round.
            expect(at(flipbook(upTo(8), row), [0.25, 0.45, 0.97])).toEqual([
                [10, 1],
                [11.6, 0],
                [12, 0],
            ]);
            expect(at(flipbook(zero(), {...row, fps: 10}), [0.2, 0.35, 5], 10)).toEqual([
                [10, 1],
                [11.5, 0],
                [12, 0],
            ]);
            // The first frame can lie between two cells.
            for (const options of [{loop: false}, {random: true}]) {
                const frames = at(flipbook(from(0.5), {fps: 10, frameCount: 3, ...options}), [0, 0.1, 0.2, 0.3, 2], 10);
                for (const [frame, step] of frames) {
                    expect([frame, step]).toEqual([frame, frame === 2.5 ? 0 : 1]);
                }
            }
            // One longer than its row ends with it, and begins as it is, a rounding below a frame too.
            for (const first of [2, 1.9996]) {
                expect(at(flipbook(from(first), {...row, fps: 10, frameCount: 4}), [0, 0.15, 0.35], 10)).toEqual([
                    [10, 1],
                    [11.5, 0],
                    [12, 0],
                ]);
            }
        });

        it('takes a frame past the last, or before the first, for the one it comes back to', () => {
            // From half a frame before the segment to half a frame short of its end.
            expect(
                at(flipbook(through([0, -0.5], [1, 4.5]), {frameCount: 5, cycles: 2}), [0, 0.25, 0.45, 0.5])
            ).toEqual([
                [4.5, -4],
                [2, 1],
                [4, -4],
                [4.5, -4],
            ]);
            // At a frame rate from half a frame past the first, over as many frames.
            const behavior = flipbook(from(0.5), {fps: 10, frameCount: 3});
            expect(at(behavior, [0, 0.2, 0.25, 0.29, 0.3], 10)).toEqual([
                [0.5, 1],
                [2.5, -2],
                [0, 1],
                [0.4, 1],
                [0.5, 1],
            ]);
            // Within its row.
            const inRow = flipbook(from(1.5), {fps: 10, frameCount: 4, rowLength: 8, rowCount: 4, row: 1});
            expect(at(inRow, [0.3, 0.38], 10, sheet(8, 4))).toEqual([
                [12.5, -3],
                [9.3, 1],
            ]);
            // A first frame a rounding below a cell is that cell, and the last is counted from there.
            expect(at(flipbook(from(2.9996), {fps: 10, frameCount: 4}), [0, 0.35], 10)).toEqual([
                [7, -3],
                [6.5, -3],
            ]);
            // A cycle that ends on the frame after the last ends on the first, and a frame a rounding
            // below the first is all but the first again, not the cell after the last.
            const p = particle(new ParticleStore(1), 0, 1, 1);
            const given = (frame: number, behavior = flipbook(upTo(5), {frameCount: 5, cycles: 2})) => {
                const tiles = Float32Array.of(frame, 1);
                behavior._writeTileSteps(tiles, 0, [p], 1, sheet(4, 4));
                return [...tiles];
            };
            // Where the frames do not come round, none is past them.
            expect([given(-0.5, flipbook(upTo(16))), given(16.5, flipbook(upTo(16)))]).toEqual([
                [-0.5, 1],
                [16.5, 1],
            ]);
            expect([given(5), given(-1e-8), given(-1), given(-1.0004), given(-1.5), given(6)]).toEqual([
                [0, 1],
                [Math.fround(4.999), -4],
                [4, -4],
                [Math.fround(5 - Math.fround(1.0004)), 1],
                [-1.5, 1],
                [6, 1],
            ]);
            // Backwards, down to the frame before the first, which is the last again.
            const backwards = flipbook(through([0, 4], [1, -1]), {frameCount: 5, cycles: 2});
            expect(at(backwards, [0, 0.35, 0.45, 0.4999, 0.5])).toEqual([
                [4, -4],
                [0.5, 1],
                [4.5, -4],
                [4, -4],
                [4, -4],
            ]);
        });

        it('mixes only cells that play, and passes from each picture to the next without a jump', () => {
            // Two seconds at 30 frames a second, or in 6 cycles of 10 frames at the most.
            const rate = {fps: 30, frameCount: 4};
            const cycles = {cycles: 6};
            const ages = Array.from({length: 1000}, (_, i) => i / 500);
            const looping: Array<[name: string, behavior: FrameOverLife, from: number, to: number]> = [
                ['a row at a rate', flipbook(zero(), {...row, ...rate}), 8, 11],
                ['a part of a row at a rate', flipbook(from(1), {...row, ...rate, frameCount: 2}), 9, 10],
                ['a part of the sheet at a rate', flipbook(from(3), rate), 3, 6],
                ['one from half a frame on', flipbook(from(3.5), rate), 3, 6],
                ['one from a start frame', flipbook(from(3), {...rate, startFrame: from(2.7)}), 3, 6],
                ['one of part of a frame', flipbook(zero(), {...rate, frameCount: 1}), 0, 0],
                ['the sheet at a rate', flipbook(zero(), {...rate, frameCount: 16}), 0, 15],
                ['cycles of a row', flipbook(upTo(4), {...row, ...cycles}), 8, 11],
                ['cycles of a row, backwards', flipbook(through([0, 4], [1, 0]), {...row, ...cycles}), 8, 11],
                ['cycles of a part of the sheet', flipbook(upTo(5), {frameCount: 5, ...cycles}), 0, 4],
                [
                    'cycles of a part of the sheet, backwards',
                    flipbook(through([0, 4], [1, -1]), {frameCount: 5, ...cycles}),
                    0,
                    4,
                ],
                [
                    'cycles from half a frame before it',
                    flipbook(through([0, -0.5], [1, 4.5]), {frameCount: 5, ...cycles}),
                    0,
                    4,
                ],
                [
                    'cycles from a start frame',
                    flipbook(upTo(5), {frameCount: 5, startFrame: from(3.3), ...cycles}),
                    0,
                    4,
                ],
                [
                    'cycles of a part of a row',
                    flipbook(upTo(3), {...row, frameCount: 3, startFrame: from(1), ...cycles}),
                    8,
                    10,
                ],
                ['cycles of the sheet', flipbook(upTo(16), {cycles: 2}), 0, 15],
            ];
            for (const clampBlending of [false, true]) {
                for (const [name, behavior, first, last] of looping) {
                    behavior.clampBlending = clampBlending;
                    // As the shader takes them: the same whichever system tells of the sheet.
                    const pictures = steppedFramesOf(behavior, ages, 2, {system: sheet(4, 4)}).map((frame) =>
                        cellsDrawn(frame, 16)
                    );
                    const shown = new Set(pictures.flatMap((shares) => [...shares.keys()]));
                    expect([name, Math.min(...shown), Math.max(...shown)]).toEqual([name, first, last]);
                    // At most 30 frames a second are 0.06 of one from each moment to the next.
                    const jumps = pictures.slice(1).map((next, i) => {
                        const cells = new Set([...next.keys(), ...pictures[i].keys()]);
                        const change = [...cells].map((cell) =>
                            Math.abs((next.get(cell) ?? 0) - (pictures[i].get(cell) ?? 0))
                        );
                        return Math.max(...change);
                    });
                    expect([name, Math.max(...jumps) < 0.07]).toEqual([name, true]);
                }
            }
        });

        it('is asked for only where a frame fades into another cell than the next', () => {
            const steps = (behavior: FrameOverLife, system = sheet(4, 4)) => behavior._stepsTiles(system);
            const rate = {fps: 10, frameCount: 4};
            const clampBlending = true;
            const other = {type: 'function', genValue: () => 1} as unknown as FunctionValueGenerator;
            const down = (to: number, from = 4) => through([0, from], [1, to]);
            const without: Array<[string, FrameOverLife, IParticleSystem?]> = [
                ['the sheet', flipbook(upTo(16))],
                ['the sheet in cycles', flipbook(upTo(16), {cycles: 3, clampBlending})],
                ['the sheet from a start frame', flipbook(upTo(16), {frameCount: 16, startFrame: from(4.8)})],
                ['the sheet twice', flipbook(upTo(32), {frameCount: 32, cycles: 2})],
                ['the sheet at a rate', flipbook(new IntervalValue(0, 16), {fps: 10, frameCount: 16})],
                ['frames that run on at a rate', flipbook(from(2.5), {fps: 10})],
                ['a row of a sheet of one', flipbook(upTo(4), {rowLength: 4, cycles: 2}), sheet(4, 1)],
                ['a row to its last frame', flipbook(upTo(3), {...row, cycles: 2})],
                ['a part to its last frame', flipbook(upTo(4), {frameCount: 5, cycles: 2})],
                ['a part to a rounding past its last frame', flipbook(upTo(4.0004), {frameCount: 5, cycles: 2})],
                ['a frame that stays', flipbook(from(2.5), {...row, cycles: 2})],
                ['a frame of a part that stays, held', flipbook(from(2.5), {frameCount: 5, cycles: 2, clampBlending})],
                ['a part held at a rate', flipbook(from(2), {...rate, loop: false})],
                ['a held part from a rounding below a frame', flipbook(from(1.9996), {...rate, loop: false})],
                ['a row held at a rate', flipbook(zero(), {...row, ...rate, loop: false})],
                ['random frames', flipbook(from(2), {...rate, random: true})],
                ['a row played once, held', flipbook(upTo(4), {...row, clampBlending})],
                ['a part played once, held', flipbook(upTo(5), {frameCount: 5, clampBlending})],
                ['a part longer than its row, held', flipbook(upTo(8), {...row, frameCount: 8, clampBlending})],
                [
                    'a row from a start frame, held',
                    flipbook(upTo(4), {...row, cycles: 2, startFrame: from(2), clampBlending}),
                ],
                ['a curve that leaves its part', flipbook(upTo(16), {frameCount: 5, cycles: 2})],
                ['a curve that leaves its part below', flipbook(down(-3, 4.5), {frameCount: 5, cycles: 2})],
                [
                    'curves one of which does',
                    flipbook(new RandomBetweenCurves(down(-3), down(-1)), {frameCount: 5, cycles: 2}),
                ],
                ['a part played once', flipbook(upTo(5), {frameCount: 5})],
                ['a part played once but for rounding', flipbook(upTo(5), {frameCount: 5, cycles: 1 + Number.EPSILON})],
                ['a part played once, backwards', flipbook(down(-1), {frameCount: 5})],
                ['a frame of a part that stays', flipbook(from(4.5), {frameCount: 5, cycles: 2})],
                ['a part of a row played once', flipbook(upTo(3), {...row, frameCount: 3})],
                ['a generator of another kind for a part', flipbook(other, {frameCount: 5, cycles: 2})],
                ['a generator of another kind for the sheet', flipbook(other, {cycles: 2})],
                ['no curve', flipbook(new PiecewiseBezier([]), row)],
            ];
            expect(without.filter(([, behavior, system]) => steps(behavior, system)).map(([name]) => name)).toEqual([]);
            const withSteps: Array<[string, FrameOverLife, IParticleSystem?]> = [
                ['a row', flipbook(upTo(4), row)],
                ['a row in cycles, held at the end', flipbook(upTo(4), {...row, cycles: 2, clampBlending})],
                ['a row at a rate', flipbook(zero(), {...row, ...rate})],
                ['a row that frames run past', flipbook(zero(), {...row, fps: 10})],
                ['a row that a curve runs past', flipbook(upTo(4.5), {rowLength: 4}), sheet(4, 1)],
                [
                    'a row that a start frame runs past',
                    flipbook(upTo(3), {...row, startFrame: new IntervalValue(0, 1)}),
                ],
                ['a part in cycles', flipbook(upTo(5), {frameCount: 5, cycles: 2})],
                ['a part written just short of its end', flipbook(upTo(4.999), {frameCount: 5, cycles: 2})],
                ['a part down to the frame before its first', flipbook(down(-1), {frameCount: 5, cycles: 2})],
                [
                    'curves one of which goes there',
                    flipbook(new RandomBetweenCurves(down(0), down(-1)), {frameCount: 5, cycles: 2}),
                ],
                ['the sheet held from half a frame', flipbook(from(0.5), {fps: 10, frameCount: 16, loop: false})],
                ['a part from a start frame', flipbook(upTo(4), {frameCount: 5, startFrame: from(1)})],
                ['one held at the end', flipbook(upTo(4), {frameCount: 5, startFrame: from(1), clampBlending})],
                ['a part at a rate', flipbook(zero(), rate)],
                ['a part at a rate from any frame', flipbook(new IntervalValue(0, 16), rate)],
                ['a held part from any frame', flipbook(new IntervalValue(0, 16), {...rate, loop: false})],
                ['a held part from half a frame', flipbook(from(0.5), {...rate, loop: false})],
                ['random frames from half a frame', flipbook(from(0.5), {...rate, random: true})],
                ['a row past its end', flipbook(from(1), {...row, ...rate, loop: false})],
                ['a sheet and a bit', flipbook(zero(), {fps: 10, frameCount: 20})],
                ['curves one of which comes round', flipbook(new RandomBetweenCurves(upTo(3), upTo(4)), row)],
                ['any frame of a row', flipbook(new IntervalValue(4, 0), row)],
                ['a generator of another kind', flipbook(other, row)],
            ];
            expect(withSteps.filter(([, behavior, system]) => !steps(behavior, system)).map(([name]) => name)).toEqual(
                []
            );
        });

        it('goes by the curve, the options and the sheet as they are at the time', () => {
            const curve = upTo(3);
            const behavior = flipbook(curve, row);
            const system = sheet(4, 4);
            behavior.frameUpdate(0, system);
            expect(behavior._stepsTiles()).toBe(false);
            curve.functions[0][0].p[3] = 4;
            expect(behavior._stepsTiles()).toBe(true);
            expect(behavior._stepsTiles(sheet(4, 1))).toBe(false);
            behavior.rowLength = 0;
            expect(behavior._stepsTiles()).toBe(false);
            behavior.frameCount = 4;
            expect(behavior._stepsTiles()).toBe(false);
            behavior.cycles = 2;
            expect(behavior._stepsTiles()).toBe(true);
            curve.functions[0][0].p[0] = -2;
            expect(behavior._stepsTiles()).toBe(false);
            curve.functions[0][0].p[0] = 0;
            expect(behavior._stepsTiles()).toBe(true);
            curve.functions.length = 0;
            expect(behavior._stepsTiles()).toBe(false);
            // Held at a rate, and then no longer.
            const changed = flipbook(zero(), {fps: 10, frameCount: 4, loop: false, cycles: 2});
            expect(at(changed, [0.35], 10)).toEqual([[3, 1]]);
            changed.fps = 0;
            changed.frame = upTo(4);
            expect(at(changed, [0.45])).toEqual([[3.6, -3]]);
            // Of a system that does not say how large its sheet is, any part comes back to its first frame.
            const sheetWide = flipbook(upTo(16), {frameCount: 16, cycles: 2});
            expect(at(sheetWide, [0.485], 1, {} as IParticleSystem)).toEqual([[15.52, -15]]);
        });
    });

    describe('single row', () => {
        // A 4 x 3 sheet; the curve runs over one row's 4 frames.
        const rowRamp = () => new PiecewiseBezier([[new Bezier(0, 4 / 3, 8 / 3, 3.999), 0]]);

        it('plays the curve within a fixed row', () => {
            const behavior = new FrameOverLife(rowRamp(), {rowLength: 4, rowCount: 3, row: 2});
            const frames = framesOf(behavior, [0, 1, 1.9999]);
            expect(frames.map((f) => Math.floor(f))).toEqual([8, 9, 11]);
        });

        it('never shows the next row, however far the curve runs', () => {
            const [frame] = framesOf(new FrameOverLife(new ConstantValue(6), {rowLength: 4, rowCount: 3, row: 1}), [0]);
            expect(frame).toBeLessThan(8);
            expect(frame).toBeCloseTo(7.999, 6);
        });

        it('plays the first row for a particle born before it had the behavior', () => {
            const behavior = new FrameOverLife(new ConstantValue(1), {rowLength: 4, rowCount: 3, randomRow: true});
            expect(framesOf(behavior, new Array(8).fill(0), 2, {initialized: false})).toEqual(new Array(8).fill(1));
        });

        it('picks a row per particle and keeps each one in it', () => {
            const behavior = new FrameOverLife(rowRamp(), {rowLength: 4, rowCount: 3, randomRow: true});
            const ages = new Array(48).fill(0).map((_, i) => (i % 2) * 1.9999);
            const frames = framesOf(behavior, ages);
            const rows = frames.map((f) => Math.floor(Math.floor(f) / 4));
            expect(new Set(rows)).toEqual(new Set([0, 1, 2]));
            for (let i = 0; i < frames.length; i++) {
                // Young particles start their row, old ones end it; none leaves it.
                expect(Math.floor(frames[i]) % 4).toBe(i % 2 === 0 ? 0 : 3);
            }
        });

        it('wraps a start frame within the row, not into the next', () => {
            const behavior = new FrameOverLife(new ConstantValue(3), {
                frameCount: 4,
                startFrame: new ConstantValue(2),
                rowLength: 4,
                rowCount: 2,
                row: 1,
            });
            expect(framesOf(behavior, [0, 1]).map((f) => Math.floor(f))).toEqual([5, 5]);
        });

        it('is not plain', () => {
            expect(new FrameOverLife(rowRamp(), {rowLength: 4, rowCount: 3}).isPlain()).toBe(false);
        });

        it('normalises the row and round-trips through JSON and clone', () => {
            const behavior = new FrameOverLife(rowRamp(), {rowLength: 4.7, rowCount: 0, row: -2});
            expect([behavior.rowLength, behavior.rowCount, behavior.row]).toEqual([4, 1, 0]);
            const random = new FrameOverLife(rowRamp(), {rowLength: 4, rowCount: 3, row: 1, randomRow: true});
            for (const copy of [
                FrameOverLife.fromJSON(random.toJSON()) as FrameOverLife,
                random.clone() as FrameOverLife,
            ]) {
                expect([copy.rowLength, copy.rowCount, copy.row, copy.randomRow]).toEqual([4, 3, 1, true]);
            }
            expect(new FrameOverLife(rowRamp()).toJSON()).toEqual({type: 'FrameOverLife', frame: rowRamp().toJSON()});
        });
    });

    describe('random frames', () => {
        const flicker = () => new FrameOverLife(new ConstantValue(4), {fps: 10, frameCount: 6, random: true});

        it('stays within the segment, the same through the fused pass', () => {
            const ages = Array.from({length: 400}, (_, i) => i * 0.05);
            for (const frame of framesOf(flicker(), ages, 100)) {
                expect(Number.isInteger(frame)).toBe(true);
                expect(frame).toBeGreaterThanOrEqual(4);
                expect(frame).toBeLessThan(10);
            }
        });

        it('gives one particle a stable frame within a tick and changes it across ticks', () => {
            const behavior = flicker();
            const store = new ParticleStore(1);
            const p = particle(store, 0, 0, 100);
            behavior.initialize(p);
            const at = (age: number) => behavior.frameAt(p, age, age / 100);
            expect(at(0.31)).toBe(at(0.39));
            const seen = new Set<number>();
            for (let tick = 0; tick < 60; tick++) seen.add(at(tick / 10 + 0.05));
            expect(seen.size).toBeGreaterThan(3);
            for (const frame of seen) {
                expect(frame).toBeGreaterThanOrEqual(4);
                expect(frame).toBeLessThan(10);
            }
        });

        it('plays on in order without a frame count to pick from', () => {
            const behavior = new FrameOverLife(new ConstantValue(2), {fps: 10, random: true});
            expect(rounded(framesOf(behavior, [0.05, 0.35], 1))).toEqual([2.5, 5.5]);
        });

        it('sets particles apart', () => {
            const behavior = flicker();
            const store = new ParticleStore(8);
            const particles = Array.from({length: 8}, (_, i) => particle(store, i, 0.25, 100));
            for (const p of particles) behavior.initialize(p);
            const frames = particles.map((p) => behavior.frameAt(p, 0.25, 0.0025));
            expect(new Set(frames).size).toBeGreaterThan(1);
        });

        it('is not plain', () => {
            expect(flicker().isPlain()).toBe(false);
        });
    });
});
