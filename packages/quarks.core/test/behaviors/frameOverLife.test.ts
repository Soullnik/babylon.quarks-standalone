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
    setRandomSource,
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

    it('never gets to the frame after the segment, however the ages of its particles add up', () => {
        // Step by step, as a system has them: 30 steps of 1/60 s are not quite half a second.
        const ages: number[] = [];
        for (let i = 0, age = 0; i < 240; i++, age += 1 / 60) {
            ages.push(age);
        }
        for (const frameCount of [4, 5, 8]) {
            for (const fps of [6, 10, 12, 15, 20, 24, 30]) {
                const frames = framesOf(new FrameOverLife(new ConstantValue(3), {fps, frameCount}), ages, 10);
                expect([Math.min(...frames), Math.floor(Math.max(...frames))]).toEqual([3, 2 + frameCount]);
            }
        }
        // Over the life likewise, from a start frame.
        const round = new FrameOverLife(upTo(5), {frameCount: 5, startFrame: new ConstantValue(0), loop: true});
        expect(framesOf(round, [0.99999999, 1], 1)).toEqual([0, 0]);
    });

    it('plays each frame of a round for as long, once the age of a particle is a little short of its steps', () => {
        const short = Array.from({length: 12}, (_, i) => 1000 + i / 60 - 1e-9);
        const frames = framesOf(new FrameOverLife(new ConstantValue(0), {fps: 60, frameCount: 4}), short, 2000);
        expect(frames).toEqual([0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2, 3]);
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
        expect(played(new Whole(upTo(2), {frameCount: 2}))).toEqual([100, 101, 0]);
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
        expect(played(new Passes(upTo(2), {frameCount: 2}))).toEqual([100, 101, 0]);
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

    describe('a curve in a file that has the rounds one after another', () => {
        /** `rounds` of the pieces `[p0, p1, p2, p3, start]` one after another, as the Unity exporter wrote Cycles. */
        const repeated = (rounds: number, ...pieces: number[][]) =>
            new PiecewiseBezier(
                Array.from({length: rounds}, (_, i) =>
                    pieces.map(([p0, p1, p2, p3, start]): [Bezier, number] => [
                        new Bezier(p0, p1, p2, p3),
                        Math.fround((i + start) / rounds),
                    ])
                ).flat()
            );
        const read = (frame: FunctionValueGenerator | ValueGenerator, options?: FrameOverLifeOptions) =>
            FrameOverLife.fromJSON(
                JSON.parse(JSON.stringify(new FrameOverLife(frame, options).toJSON()))
            ) as FrameOverLife;
        /** Numbers as close as the exporter wrote them. */
        const written = (behavior: FrameOverLife) =>
            JSON.parse(
                JSON.stringify(behavior.toJSON(), (_, value: unknown) =>
                    typeof value === 'number' ? Math.round(value * 1e4) / 1e4 : value
                )
            ) as unknown;

        const sweep = [0, 5.333, 10.666, 15.999, 0];
        const back = [15.999, 10.666, 5.333, 0, 0];
        /** Held before its first key and after its last, with one in between. */
        const held = [
            [0, 0, 0, 0, 0],
            [0, 0, 9.866, 11.999, 0.1],
            [11.999, 14.132, 15.999, 15.999, 0.5],
            [15.999, 15.999, 15.999, 15.999, 0.9],
        ];
        const half = [0, 2.6665, 5.333, 7.9995, 0];
        const still = [0, 0, 0, 0, 0];
        const thereAndBack = [
            [0, 5, 10, 15, 0],
            [15, 10, 5, 0, 0.5],
        ];

        it.each([
            ['a sweep', [sweep]],
            ['one backwards', [back]],
            ['a curve held at both ends', held],
        ])('is read as one round and its cycles: %s', (_, pieces) => {
            for (const rounds of [2, 3, 7, 40]) {
                const behavior = read(repeated(rounds, ...pieces));
                expect(behavior.cycles).toBe(rounds);
                expect(written(behavior)).toEqual(written(new FrameOverLife(repeated(1, ...pieces), {cycles: rounds})));
                // Saved and read again it stays that.
                expect(read(behavior.frame, {cycles: behavior.cycles}).toJSON()).toEqual(behavior.toJSON());
            }
        });

        it('is read so for two curves, of which one may not jump', () => {
            const pairs: Array<[lower: number[][], upper: number[][]]> = [
                [[half], [sweep]],
                [held, [sweep]],
                [[still], [sweep]],
                [[sweep], thereAndBack],
            ];
            for (const [lower, upper] of pairs) {
                const behavior = read(new RandomBetweenCurves(repeated(3, ...lower), repeated(3, ...upper)));
                expect(written(behavior)).toEqual(
                    written(
                        new FrameOverLife(new RandomBetweenCurves(repeated(1, ...lower), repeated(1, ...upper)), {
                            cycles: 3,
                        })
                    )
                );
            }
            // A curve of one key, which the exporter wrote once whatever the Cycles.
            const behavior = read(new RandomBetweenCurves(repeated(1, still), repeated(3, sweep)));
            expect(behavior.cycles).toBe(3);
            expect((behavior.frame as RandomBetweenCurves).curve1.functions).toHaveLength(1);
            expect((behavior.frame as RandomBetweenCurves).curve2.functions).toHaveLength(1);
        });

        it('multiplies the cycles it has, none being one', () => {
            for (const [cycles, whole] of [
                [2, 6],
                [1.5, 4.5],
                [0, 3],
                [-1, 3],
            ]) {
                const behavior = read(repeated(3, sweep), {cycles});
                expect(behavior.cycles).toBe(whole);
                expect((behavior.frame as PiecewiseBezier).functions).toHaveLength(1);
            }
        });

        it.each([
            ['no jump between the rounds', repeated(3, ...thereAndBack)],
            ['one frame throughout', repeated(3, still)],
            ['one round', repeated(1, sweep)],
            ['a round that differs in one point', repeated(1, sweep, [0, 5.333, 10.7, 15.999, 0.5])],
            ['rounds of unequal length', through([0, 0], [0.4, 16], [0.4, 0], [1, 16])],
            // The curve is held at the first frame until 0.1, once, and the second round starts at 0.6, not at 0.5.
            [
                'rounds after a wait',
                new PiecewiseBezier([
                    [new Bezier(0, 5, 10, 15), 0.1],
                    [new Bezier(0, 5, 10, 15), 0.6],
                ]),
            ],
            // As the Unity exporter wrote a first key at 0.1 up to 1.0.0-rc.1, without a piece before it.
            ['three rounds without the wait before the first key', repeated(3, [0, 5.333, 10.666, 15.999, 0.1])],
            ['no pieces', new PiecewiseBezier([])],
            ['two curves of other counts', new RandomBetweenCurves(repeated(2, half), repeated(3, sweep))],
            ['two curves that do not jump', new RandomBetweenCurves(repeated(2, still), repeated(2, ...thereAndBack))],
            ['a random frame', new IntervalValue(0, 16)],
        ])('stays as it is with %s', (_, frame) => {
            const behavior = new FrameOverLife(frame);
            const copy = read(frame);
            expect(copy.cycles).toBe(1);
            expect(copy.toJSON()).toEqual(behavior.toJSON());
        });

        it('stays as it is at a frame rate, and where code sets it', () => {
            const rounds = repeated(3, sweep);
            expect((read(rounds, {fps: 12, frameCount: 16}).frame as PiecewiseBezier).functions).toHaveLength(3);
            const set = new FrameOverLife(rounds);
            for (const behavior of [set, set.clone() as FrameOverLife]) {
                expect((behavior.frame as PiecewiseBezier).functions).toHaveLength(3);
                expect(behavior.cycles).toBe(1);
            }
        });

        it('shows no frame from the middle of the sheet where a round ends and the next begins', () => {
            const system = sheet(4, 4);
            const life = 2;
            /** The furthest a frame drawn 60 times a second is off the wanted one, round the sheet. */
            const furthest = (behavior: FrameOverLife, wanted: (round: number) => number, rounds: number) => {
                let most = 0;
                for (let phase = 0; phase < 1; phase += 0.05) {
                    const ages = Array.from({length: 60 * life}, (_, i) => (i + phase) / 60);
                    framesOf(behavior, ages, life, {system}).forEach((frame, i) => {
                        const off = Math.abs(frame - wanted(((ages[i] / life) * rounds) % 1));
                        most = Math.max(most, Math.min(off, 16 - off));
                    });
                }
                return most;
            };
            const sweeps = (round: number) => round * 15.999;
            for (const rounds of [2, 3, 7]) {
                // As it is, the curve passes through them.
                expect(furthest(new FrameOverLife(repeated(rounds, sweep)), sweeps, rounds)).toBeGreaterThan(5);
                expect(furthest(read(repeated(rounds, sweep)), sweeps, rounds)).toBeLessThan(1.01);
                expect(furthest(read(repeated(rounds, back)), (t) => 15.999 - sweeps(t), rounds)).toBeLessThan(1.01);
                const between = new RandomBetweenCurves(repeated(rounds, sweep), repeated(rounds, sweep));
                expect(furthest(read(between), sweeps, rounds)).toBeLessThan(1.01);
            }
        });
    });

    describe('the end of the animation over the life', () => {
        const flipbook = (frame: FunctionValueGenerator | ValueGenerator, options: FrameOverLifeOptions = {}) =>
            new FrameOverLife(frame, options);
        const from = (frame: number) => new ConstantValue(frame);
        /** The frames of a particle that lives 1 s, at `lives` of it, on a 4 x 4 sheet. */
        const at = (behavior: FrameOverLife, lives: number[], system = sheet(4, 4)) =>
            rounded(framesOf(behavior, lives, 1, {system}));
        /** Rounds of the frames from 0 to `end` written into the curve, as the Unity exporter wrote Cycles up to 1.5.0. */
        const teeth = (rounds: number, end: number, start = 0) =>
            new PiecewiseBezier(
                Array.from({length: rounds}, (_, i): [Bezier, number] => [
                    through([0, start], [1, end]).functions[0][0],
                    i / rounds,
                ])
            );
        /** On the way to the last of 16 frames, and into its share of the life. */
        const lives = [0, 0.25, 0.9, 0.9375, 0.97, 0.9999];
        const ending = [0, 4, 14.4, 15, 15, 15];

        it('is the last frame of the sheet, whole, which does not fade into the first', () => {
            expect(at(flipbook(upTo(16)), lives)).toEqual(ending);
            // Just short of the count, as the Unity exporter writes it.
            expect(at(flipbook(upTo(15.999)), lives)).toEqual(ending);
            // The sheet of the system, whatever it is.
            expect(at(flipbook(upTo(16)), [0.3, 0.5, 0.97], sheet(4, 2))).toEqual([4.8, 8, 15]);
            expect(at(flipbook(upTo(8)), [0.3, 0.5, 0.97], sheet(4, 2))).toEqual([2.4, 4, 7]);
            // A curve that stops short of the last frame's share is as it is written.
            expect(at(flipbook(upTo(15)), [0.5, 0.97, 0.9999])).toEqual([7.5, 14.55, 15]);
            expect(at(flipbook(upTo(12)), [0.5, 0.97])).toEqual([6, 11.64]);
        });

        it('goes on into the first with `loop`, for the particle that takes over', () => {
            const looped = flipbook(upTo(16), {loop: true});
            expect(at(looped, lives)).toEqual([0, 4, 14.4, 15, 15.52, 16]);
            // Set while it plays, and back.
            looped.loop = false;
            expect(at(looped, lives)).toEqual(ending);
            looped.loop = true;
            expect(at(looped, [0.97])).toEqual([15.52]);
            const row = {rowLength: 4, rowCount: 4, row: 2, loop: true};
            expect(at(flipbook(upTo(4), row), [0.5, 0.97])).toEqual([10, 11.88]);
            expect(at(flipbook(upTo(5), {frameCount: 5, loop: true}), [0.5, 0.97])).toEqual([2.5, 4.85]);
            expect(at(flipbook(upTo(16), {cycles: 2, loop: true}), [0.49, 0.99])).toEqual([15.68, 15.68]);
        });

        it('is where a curve starts, or turns, just as where it stops', () => {
            const back = through([0, 16], [1, 0]);
            expect(at(flipbook(back), [0, 0.03, 0.0625, 0.5, 0.97])).toEqual([15, 15, 15, 8, 0.48]);
            const upAndDown = through([0, 0], [0.5, 16], [1, 0]);
            expect(at(flipbook(upAndDown), [0.25, 0.49, 0.5, 0.51])).toEqual([8, 15, 15, 15]);
            expect(at(flipbook(upAndDown, {cycles: 2}), [0.245, 0.25, 0.255, 0.5, 0.745, 0.755])).toEqual([
                15, 15, 15, 0, 15, 15,
            ]);
            // It gets there early and waits.
            expect(at(flipbook(through([0, 0], [0.8, 16], [1, 16])), [0.4, 0.79, 0.9])).toEqual([8, 15, 15]);
        });

        it('holds for a curve that overshoots a frame on the way, at either end', () => {
            const eased = through([0, 0], [0.1, -0.6], [0.5, 8], [0.9, 16.8], [1, 16]);
            expect(at(flipbook(eased), [0.05, 0.1, 0.5, 0.88, 0.9, 0.97])).toEqual([0, 0, 8, 15, 15, 15]);
        });

        it('holds both ends for a curve half a frame earlier, which has them half a share of the life each', () => {
            const halfwide = through([0, -0.5], [1, 15.5]);
            const back = through([0, 15.5], [1, -0.5]);
            const lives = [0, 0.03, 0.0625, 0.5, 0.9375, 0.97];
            expect(at(flipbook(halfwide), lives)).toEqual([0, 0, 0.5, 7.5, 14.5, 15]);
            expect(at(flipbook(back), lives)).toEqual([15, 15, 14.5, 7.5, 0.5, 0]);
            // Between two rounds each fades into the other, before the first and after the last neither does.
            const seam = [0, 0.01, 0.48, 0.49, 0.5, 0.51, 0.52, 0.99, 0.9999];
            expect(at(flipbook(halfwide, {cycles: 2}), seam)).toEqual([0, 0, 14.86, 15.18, -0.5, -0.18, 0.14, 15, 15]);
            expect(at(flipbook(back, {cycles: 2}), seam)).toEqual([15, 15, 0.14, -0.18, 15.5, 15.18, 14.86, 0, 0]);
            const jumps = seam.filter((t) => t !== 0.5);
            expect(at(flipbook(teeth(2, 15.5, -0.5)), jumps)).toEqual([0, 0, 14.86, 15.18, -0.18, 0.14, 15, 15]);
            expect(at(flipbook(teeth(2, -0.5, 15.5)), jumps)).toEqual([15, 15, 0.14, -0.18, 15.18, 14.86, 0, 0]);
            // Of several rounds only the first and the last have an end.
            expect(at(flipbook(teeth(3, 15.5, -0.5)), [0, 0.34, 0.673, 0.99])).toEqual([0, -0.18, -0.2, 15]);
            expect(at(flipbook(teeth(2, -0.5, 15.5), {cycles: 2}), [0, 0.245, 0.745, 0.995])).toEqual([
                15, -0.18, -0.18, 0,
            ]);
            // One that goes on for ever fades at the ends as well.
            expect(at(flipbook(halfwide, {loop: true}), [0, 0.99])).toEqual([-0.5, 15.34]);
            expect(at(flipbook(back, {loop: true}), [0, 0.99])).toEqual([15.5, -0.34]);
        });

        it('leaves a curve that means to run past the last frame to go round', () => {
            // Two rounds, the second of which ends like one.
            expect(at(flipbook(upTo(32)), [0.25, 0.49, 0.5, 0.75, 0.9, 0.99])).toEqual([8, 15.68, 16, 24, 28.8, 31]);
            expect(at(flipbook(upTo(24)), [0.65, 0.7, 0.99])).toEqual([15.6, 16.8, 23.76]);
            expect(at(flipbook(upTo(17)), [0.93, 0.99])).toEqual([15.81, 16.83]);
            expect(at(flipbook(upTo(16.5)), [0.95, 0.99])).toEqual([15.68, 16.33]);
            // A frame or more before the first is one of the sheet's last.
            expect(at(flipbook(through([0, -2], [1, 14])), [0, 0.1, 0.5])).toEqual([-2, -0.4, 6]);
            expect(at(flipbook(through([0, -1], [1, 15])), [0, 0.05, 0.5])).toEqual([-1, -0.2, 7]);
            // Past the last on the way by more than one, or where a curve that runs backwards starts.
            expect(at(flipbook(through([0, 0], [0.5, 17.5], [1, 16])), [0.5])).toEqual([17.5]);
            expect(at(flipbook(through([0, 16.6], [1, 0])), [0.02])).toEqual([16.27]);
            // Short of two rounds by no more than rounding, and past one only by a start frame.
            expect(at(flipbook(upTo(31.999)), [0.49, 0.99])).toEqual([15.68, 31]);
            expect(at(flipbook(upTo(12.5), {startFrame: from(4)}), [0.97])).toEqual([16.13]);
            expect(at(flipbook(upTo(12.6), {frameCount: 16, startFrame: from(4)}), [0.93, 0.99])).toEqual([
                15.72, 0.47,
            ]);
            // One cell is no sheet: what counts there is for others to read.
            expect(at(flipbook(upTo(16)), [0.5, 0.99], sheet(1, 1))).toEqual([8, 15.84]);
        });

        it('comes at the end of the last round, between which the last frame leads on to the first', () => {
            // The last of 16 frames begins at 0.46875 and 0.96875 of the life.
            const round = [0, 0.46, 0.49, 0.5, 0.51, 0.96, 0.99, 0.9999];
            const twice = [0, 14.72, 15.68, 0, 0.32, 14.72, 15, 15];
            expect(at(flipbook(upTo(16), {cycles: 2}), round)).toEqual(twice);
            // Jumps of the curve are rounds as well, whose last step runs back through the sheet.
            const jumps = [0, 0.46, 0.49, 0.51, 0.96, 0.99, 0.9999];
            const written = [0, 14.72, 15.68, 0.32, 14.72, 15, 15];
            expect(at(flipbook(teeth(2, 16)), jumps)).toEqual(written);
            expect(at(flipbook(teeth(2, 15.999)), jumps)).toEqual(written);
            const more = [0.32, 0.33, 0.34, 0.65, 0.66, 0.68, 0.97, 0.99];
            const thrice = [15.36, 15.84, 0.32, 15.2, 15.68, 0.64, 14.56, 15];
            expect(at(flipbook(upTo(16), {cycles: 3}), more)).toEqual(thrice);
            expect(at(flipbook(teeth(3, 16)), more)).toEqual(thrice);
            // So is a fall between two keys close together, as in Unity, which has none at one time. A
            // slower one shows the frames it runs back through.
            for (const [last, first] of [
                [0.5, 0.5001],
                [0.4999, 0.5],
                [0.4985, 0.5015],
            ]) {
                const steep = through([0, 0], [last, 15.999], [first, 0], [1, 15.999]);
                expect(at(flipbook(steep), [0.48, 0.52, 0.96, 0.99])).toEqual([
                    expect.closeTo(15.4, 1),
                    expect.closeTo(0.6, 1),
                    expect.closeTo(14.7, 1),
                    15,
                ]);
            }
            // Read from samples of the curve, the fall takes up to a step of them, and fades until it is over.
            const sharp = through([0, 0], [0.5, 15.999], [0.5001, 0], [1, 15.999]);
            expect(at(flipbook(sharp), [0.50015])).toEqual([expect.closeTo(15.39, 1)]);
            for (const half of [0.003, 0.01]) {
                const slow = through([0, 0], [0.5 - half, 15.999], [0.5 + half, 0], [1, 15.999]);
                expect(at(flipbook(slow), [0.48, 0.5, 0.99])).toEqual([15, 8, 15]);
            }
            // At the end of the curve it leads on to the next cycle, and to none from the last.
            for (const top of [0.9965, 0.998, 0.9999]) {
                const falls = through([0, 0], [top, 15.999], [1, 0]);
                expect(at(flipbook(falls), [0.5, 0.99])).toEqual([expect.closeTo(8, 1), 15]);
                expect(at(flipbook(falls, {cycles: 2}), [0.48, 0.52, 0.99])).toEqual([
                    expect.closeTo(15.4, 1),
                    expect.closeTo(0.64, 1),
                    15,
                ]);
            }
            // However short they are, the first and the last of the rounds have the ends of the life.
            expect(at(flipbook(upTo(16), {cycles: 300}), [0.0032, 0.99995])).toEqual([15.36, 15]);
            expect(at(flipbook(through([0, 16], [1, 0]), {cycles: 300}), [0.0001, 0.0034])).toEqual([15, 15.68]);
            // Rounds of a curve that has two of its own.
            expect(at(flipbook(teeth(2, 16), {cycles: 2}), [0.24, 0.26, 0.49, 0.51, 0.74, 0.76, 0.99])).toEqual([
                15.36, 0.64, 15.36, 0.64, 15.36, 0.64, 15,
            ]);
            // One that waits on its last frame before it starts over.
            const waits = new PiecewiseBezier([
                [new Bezier(0, 16 / 3, 32 / 3, 16), 0],
                [new Bezier(16, 16, 16, 16), 0.4],
                [new Bezier(0, 16 / 3, 32 / 3, 16), 0.5],
                [new Bezier(16, 16, 16, 16), 0.9],
            ]);
            expect(at(flipbook(waits), [0.39, 0.45, 0.6, 0.89, 0.95])).toEqual([15.6, 16, 4, 15, 15]);
        });

        it('comes before the first round, backwards', () => {
            const back = through([0, 16], [1, 0]);
            const lives = [0, 0.01, 0.49, 0.51, 0.99];
            expect(at(flipbook(back, {cycles: 2}), lives)).toEqual([15, 15, 0.32, 15.68, 0.32]);
            expect(at(flipbook(teeth(2, 0, 16)), lives)).toEqual([15, 15, 0.32, 15.68, 0.32]);
            expect(at(flipbook(teeth(3, 0, 16)), [0.01, 0.32, 0.34, 0.65, 0.68])).toEqual([
                15, 0.64, 15.68, 0.8, 15.36,
            ]);
            const steep = through([0, 16], [0.5, 0], [0.5001, 16], [1, 0]);
            expect(at(flipbook(steep), lives)).toEqual([15, 15, 0.32, 15.68, 0.32]);
            // One that gets up to the last frame as the life begins comes from no round, as it does later.
            const rises = through([0, 0], [0.002, 16], [1, 0]);
            expect(at(flipbook(rises), [0.01, 0.5])).toEqual([15, 8.02]);
            expect(at(flipbook(rises, {cycles: 2}), [0.005, 0.49, 0.505])).toEqual([15, 0.32, 15.87]);
            const soon = through([0, 0], [0.001, 0], [0.003, 16], [0.5, 8], [1, 16]);
            expect(at(flipbook(soon), [0.01, 0.5, 0.998])).toEqual([15, 8, 15]);
        });

        it('comes in a life that ends within a cycle only where the frames get to it', () => {
            expect(at(flipbook(upTo(16), {cycles: 1.5}), [0.66, 0.67, 0.99])).toEqual([15.84, 0.08, 7.76]);
            expect(at(flipbook(upTo(16), {cycles: 2.97}), [0.67, 0.99, 0.9999])).toEqual([15.84, 15, 15]);
            expect(at(flipbook(through([0, 16], [1, 0]), {cycles: 0.5}), [0, 0.5])).toEqual([15, 12]);
            // A jump that the life does not get to takes nothing round.
            expect(at(flipbook(teeth(2, 16), {cycles: 0.5}), [0.5, 0.99])).toEqual([8, 15]);
            // No cycles is one, and so is one but for rounding.
            for (const cycles of [0, -1, 1 + Number.EPSILON]) {
                expect(at(flipbook(upTo(16), {cycles}), [0.5, 0.97])).toEqual([8, 15]);
            }
            // A life of 2.2 seconds over the 0.2 that five frames take: 11.000000000000002.
            const cycles = (2.2 * 25) / 5;
            expect(cycles).toBeGreaterThan(11);
            const inLast = [9.9, 10.7, 10.9, 10.99].map((played) => played / 11);
            expect(at(flipbook(upTo(5), {frameCount: 5, cycles}), inLast)).toEqual([4.5, 3.5, 4, 4]);
        });

        it('leaves a jump to another frame than the first a cut from the last', () => {
            // Up to the last frame, back into the middle of the sheet, and up to it again.
            const again = new PiecewiseBezier([
                [new Bezier(0, 16 / 3, 32 / 3, 16), 0],
                [new Bezier(8, 32 / 3, 40 / 3, 16), 0.5],
            ]);
            expect(at(flipbook(again), [0.45, 0.48, 0.6, 0.96, 0.99])).toEqual([14.4, 15, 9.6, 15, 15]);
            const second = new PiecewiseBezier([
                [new Bezier(0, 16 / 3, 32 / 3, 16), 0],
                [new Bezier(1.6, 6.4, 11.2, 16), 0.5],
            ]);
            expect(at(flipbook(second), [0.49, 0.99])).toEqual([15, 15]);
            // To the second it is still a round, but for rounding as well.
            for (const start of [1, 1.0005]) {
                const next = new PiecewiseBezier([
                    [new Bezier(0, 16 / 3, 32 / 3, 16), 0],
                    [new Bezier(start, 6, 11, 16), 0.5],
                ]);
                expect(at(flipbook(next), [0.49, 0.99])).toEqual([15.68, 15]);
            }
            // A piece on the first frame that takes no time is none on the way.
            const none = new PiecewiseBezier([
                [new Bezier(0, 16 / 3, 32 / 3, 16), 0],
                [new Bezier(0, 0, 0, 0), 0.5],
                [new Bezier(16, 40 / 3, 32 / 3, 8), 0.5],
            ]);
            expect(at(flipbook(none), [0.49, 0.99])).toEqual([15, 8.16]);
        });

        it('is the last of the segment, else of the row', () => {
            expect(at(flipbook(upTo(5), {frameCount: 5}), [0.5, 0.79, 0.97])).toEqual([2.5, 3.95, 4]);
            // An eased curve overshoots the segment, one that leaves it runs on over the sheet.
            const eased = through([0, 0], [0.8, 5.4], [1, 5]);
            expect(at(flipbook(eased, {frameCount: 5}), [0.4, 0.8, 0.97])).toEqual([2.7, 4, 4]);
            expect(at(flipbook(upTo(16), {frameCount: 5}), [0.35, 0.5, 0.97])).toEqual([5.6, 8, 15]);
            expect(at(flipbook(upTo(5.5), {frameCount: 5}), [0.9, 0.97])).toEqual([4.95, 5.34]);
            // One that is past the segment all along does not play it.
            expect(at(flipbook(through([0, 5], [0.5, 5.8], [1, 5]), {frameCount: 5}), [0, 0.5])).toEqual([5, 5.8]);
            expect(at(flipbook(through([0, 16], [1, 16])), [0, 0.97])).toEqual([15, 15]);
            const row = {rowLength: 4, rowCount: 4, row: 2};
            expect(at(flipbook(upTo(4), row), [0.5, 0.97])).toEqual([10, 11]);
            expect(at(flipbook(upTo(3), {...row, frameCount: 3}), [0.5, 0.97])).toEqual([9.5, 10]);
            // What runs past the row stays on its last frame, however far and in every cycle, and so
            // does a curve that only swings past it.
            const swings = through([0, 0], [0.8, 4.4], [1, 4]);
            expect(at(flipbook(swings, {...row, cycles: 2}), [0.2, 0.35, 0.49, 0.99])).toEqual([10.2, 11, 11, 11]);
            expect(at(flipbook(upTo(8), row), [0.25, 0.45, 0.97])).toEqual([10, 11, 11]);
            expect(at(flipbook(upTo(4.5), {...row, cycles: 2}), [0.25, 0.4, 0.49, 0.75, 0.9])).toEqual([
                10.25, 11, 11, 10.25, 11,
            ]);
            expect(at(flipbook(upTo(8), {...row, frameCount: 8}), [0.25, 0.97])).toEqual([10, 11]);
            const random = framesOf(flipbook(upTo(4), {...row, randomRow: true}), new Array(128).fill(0.97), 1);
            expect(new Set(random.map((frame) => frame % 4))).toEqual(new Set([3]));
            expect(new Set(random.map((frame) => Math.floor(frame / 4)))).toEqual(new Set([0, 1, 2, 3]));
        });

        it('counts a segment that is whole but for rounding, and has part of a frame for one', () => {
            // 7.000000000000001 and 28.999999999999996 frames, on a sheet of more.
            for (const frameCount of [0.07 * 100, 0.29 * 100]) {
                const whole = Math.round(frameCount);
                expect(at(flipbook(upTo(whole), {frameCount}), [0.999], sheet(8, 8))).toEqual([whole - 1]);
                const wrapped = {frameCount, startFrame: from(0)};
                expect(at(flipbook(upTo(whole), wrapped), [0.999], sheet(8, 8))).toEqual([whole - 1]);
                // Where one round leads on to the next, the frame after the last is the first.
                const back = flipbook(through([0, whole], [1, 0]), {...wrapped, cycles: 2});
                expect(at(back, [0.5], sheet(8, 8))).toEqual([0]);
            }
            expect(at(flipbook(upTo(7.5), {frameCount: 7.5}), [0.5, 0.96, 0.99])).toEqual([3.75, 7, 7]);
            expect(at(flipbook(upTo(1), {frameCount: 0.5}), [0.05, 0.97])).toEqual([0, 0]);
            // From a start frame it comes round within that part, as it is written.
            const part = flipbook(upTo(4.5), {frameCount: 4.5, startFrame: from(0)});
            expect(at(part, [0.5, 0.95])).toEqual([2.25, 4.28]);
        });

        it('comes between the cycles of a row, or of a part of the sheet, only at the last', () => {
            const lives = [0.36, 0.45, 0.5, 0.86, 0.95];
            const row = {rowLength: 4, rowCount: 4, row: 2, cycles: 2};
            expect(at(flipbook(upTo(4), row), lives)).toEqual([10.88, 11.6, 8, 10.88, 11]);
            expect(at(flipbook(upTo(5), {frameCount: 5, cycles: 2}), lives)).toEqual([3.6, 4.5, 0, 3.6, 4]);
            expect(at(flipbook(teeth(2, 4), {rowLength: 4}), [0.36, 0.45, 0.86, 0.95])).toEqual([2.88, 3.6, 2.88, 3]);
        });

        it('has a part of the sheet show no cell after it in a system that does not blend them', () => {
            const system = (blends: boolean) => ({...sheet(5, 4), _blendsTiles: () => blends}) as IParticleSystem;
            const part = {frameCount: 10};
            const lives = [0, 0.02, 0.49, 0.4999, 0.5, 0.501, 0.52, 0.98, 0.9999];
            const back = through([0, 10], [1, 0]);
            for (const [curve, options] of [
                [upTo(10), {cycles: 2}],
                [back, {cycles: 2}],
                [teeth(2, 10), {}],
                [teeth(2, 0, 10), {}],
                [through([0, -0.5], [1, 9.5]), {cycles: 2}],
                [upTo(10), {loop: true}],
                [back, {loop: true, cycles: 2}],
                [back, {cycles: 2, startFrame: from(0)}],
            ] as Array<[PiecewiseBezier, FrameOverLifeOptions]>) {
                const cells = (blends: boolean) =>
                    framesOf(flipbook(curve, {...part, ...options}), lives, 1, {system: system(blends)}).map(
                        (frame) => ((Math.floor(frame) % 20) + 20) % 20
                    );
                expect(Math.max(...cells(false))).toBeLessThan(10);
                // The same but for those, and but right where the rounds meet.
                const others = cells(true).map((cell, i) =>
                    cell < 10 && (i < 3 || i > 5) ? cell : expect.any(Number)
                );
                expect(cells(false)).toEqual(others);
            }
            // So does one whose count is whole but for rounding.
            const off = {frameCount: 0.07 * 100, cycles: 2, startFrame: from(0)};
            expect(at(flipbook(through([0, 7], [1, 0]), off), [0.5], system(false))).toEqual([6]);
            // Of the whole sheet the shader comes round, and a system that does not say is taken to blend.
            expect(at(flipbook(back, {...part, cycles: 2}), [0.5])).toEqual([10]);
            expect(at(flipbook(through([0, 20], [1, 0]), {cycles: 2}), [0, 0.5], system(false))).toEqual([19, 20]);
        });

        it('is the last of a round that a start frame leads to', () => {
            const segment = {frameCount: 16};
            const lives = [0, 0.6, 0.72, 0.97];
            // A whole round on from another frame it is that frame again, all the way.
            expect(at(flipbook(upTo(16), {...segment, startFrame: from(4)}), lives)).toEqual([4, 13.6, 15.52, 3.52]);
            // From between the last and the first it goes on to the first, and ends on the last.
            expect(at(flipbook(upTo(16), {...segment, startFrame: from(-0.5)}), lives)).toEqual([15.5, 9.1, 11.02, 15]);
            expect(at(flipbook(upTo(16), {startFrame: from(4.8)}), lives)).toEqual([4.8, 14.4, 16.32, 20.32]);
            // From the first, or up to the last frame of a round, it ends there.
            expect(at(flipbook(upTo(16), {...segment, startFrame: from(0)}), lives)).toEqual([0, 9.6, 11.52, 15]);
            expect(at(flipbook(upTo(12), {...segment, startFrame: from(4)}), [0.5, 0.97])).toEqual([10, 15]);
            expect(at(flipbook(upTo(28), {...segment, startFrame: from(4)}), [0.42, 0.5, 0.97])).toEqual([
                15.76, 2, 15,
            ]);
            expect(at(flipbook(upTo(12), {startFrame: from(4)}), [0.5, 0.97])).toEqual([10, 15]);
            // A row does not go round without a segment: it ends with its last frame, in every cycle.
            const row = {rowLength: 4, rowCount: 4, row: 2};
            expect(at(flipbook(upTo(4), {...row, startFrame: from(2)}), [0, 0.2, 0.3, 0.97])).toEqual([
                10, 10.8, 11, 11,
            ]);
            expect(at(flipbook(upTo(4), {...row, startFrame: from(2), cycles: 2}), [0.1, 0.45, 0.5, 0.95])).toEqual([
                10.8, 11, 10, 11,
            ]);
            expect(at(flipbook(upTo(4), {...row, frameCount: 4, startFrame: from(2)}), [0, 0.45, 0.97])).toEqual([
                10, 11.8, 9.88,
            ]);
            const between = {...row, frameCount: 4, startFrame: from(3.5)};
            expect(at(flipbook(upTo(4), {...between, cycles: 2}), [0.45, 0.99])).toEqual([11.1, 11]);
        });

        it('is where each particle gets to, by a frame, a start frame or a curve of its own', () => {
            /** The frames of 64 particles at `t` of their lives, whose rolls are spread evenly. */
            const frames = (behavior: FrameOverLife, t = 0.97) => {
                let rolls = 0;
                setRandomSource(() => (rolls++ * 0.6180339887498949) % 1);
                try {
                    return framesOf(behavior, new Array(64).fill(t), 1, {system: sheet(4, 4)});
                } finally {
                    setRandomSource(null);
                }
            };
            const share = (all: number[], test: (frame: number) => boolean) => all.filter(test).length / all.length;
            // From any frame of the sheet on, a round later.
            const round = frames(flipbook(upTo(16), {startFrame: new IntervalValue(0, 16)}));
            expect(Math.max(...round)).toBe(31);
            expect(share(round, (frame) => frame > 15 && frame < 16)).toBeGreaterThan(0);
            const own = frames(flipbook(new RandomBetweenCurves(upTo(12), upTo(16))));
            expect(Math.max(...own)).toBe(15);
            expect(share(own, (frame) => frame === 15)).toBeCloseTo(0.13, 1);
            for (const curves of [
                [upTo(16.6), upTo(12)],
                [upTo(12), upTo(16.6)],
            ]) {
                const past = frames(flipbook(new RandomBetweenCurves(curves[0], curves[1])), 0.99);
                expect(Math.max(...past)).toBeGreaterThan(16);
            }
            // Of two curves either may have the frames come round.
            const rounds = flipbook(new RandomBetweenCurves(teeth(2, 0), teeth(2, 16)));
            expect(Math.max(...frames(rounds, 0.48))).toBeGreaterThan(15);
            expect(Math.max(...frames(rounds, 0.99))).toBe(15);
            for (const curves of [
                [upTo(12), teeth(2, 16)],
                [teeth(2, 16), upTo(12)],
            ]) {
                expect(flipbook(new RandomBetweenCurves(curves[0], curves[1]))._ends(sheet(4, 4)).rounds).toBe(true);
            }
        });

        it('leaves a frame that does not move as it is', () => {
            const lives = [0, 0.5, 0.99];
            for (const still of [4.5, 15.7, 16, 17.2, -0.5]) {
                expect(at(flipbook(from(still)), lives)).toEqual([still, still, still]);
                expect(at(flipbook(from(still), {cycles: 3}), lives)).toEqual([still, still, still]);
                expect(at(flipbook(from(0), {startFrame: from(still)}), lives)).toEqual([still, still, still]);
            }
            const random = framesOf(flipbook(new IntervalValue(15.1, 15.9)), [0, 0.5, 0.99], 1, {system: sheet(4, 4)});
            expect(random.every((frame) => frame > 15.1 && frame < 15.9)).toBe(true);
            // Unity's Start Frame at 1 is the first frame again.
            expect(at(flipbook(from(0), {startFrame: from(16), frameCount: 16}), lives)).toEqual([0, 0, 0]);
            // In a row it fades within that, whatever tells where it is.
            const row = {rowLength: 4, rowCount: 4, row: 2};
            const other = {type: 'value', startGen() {}, genValue: () => 3.5} as unknown as ValueGenerator;
            for (const frame of [from(3.5), other]) {
                const [stepped] = steppedFramesOf(flipbook(frame, row), [0.5], 1, {system: sheet(4, 4)});
                expect(stepped).toEqual([11.5, -3]);
            }
        });

        it('waits for a ring buffer to let the particle go', () => {
            const ring = (pause: boolean, loopStart: number, loopEnd: number) =>
                ({...sheet(4, 4), _ringBufferStep: () => ({pause, loopStart, loopEnd})}) as IParticleSystem;
            const end = [0.5, 0.97];
            // Held at the end of its life, it stays on the last frame.
            expect(at(flipbook(upTo(16)), end, ring(true, 0, 1))).toEqual([8, 15]);
            // Living it over again it goes round, unless that does not take it to the first frame.
            expect(at(flipbook(upTo(16)), end, ring(false, 0, 1))).toEqual([8, 15.52]);
            expect(at(flipbook(through([0, 16], [1, 0])), [0.03, 0.5], ring(false, 0, 1))).toEqual([15.52, 8]);
            expect(at(flipbook(upTo(16)), end, ring(false, 0.5, 1))).toEqual([8, 15]);
            expect(at(flipbook(upTo(16)), end, ring(false, 1, 1))).toEqual([8, 15]);
            // One that lives over no more than a moment stands still there, right before a jump as well.
            expect(at(flipbook(teeth(2, 0, 16)), [0.01, 0.5], ring(false, 0.5, 0.5))).toEqual([15, 0]);
            expect(at(flipbook(upTo(16), {cycles: 2}), [0.49, 0.99], ring(false, 0.5, 1))).toEqual([15.68, 15.68]);
            // Half the sheet to come in with, and all of it over and over: back to where the curve has jumped.
            const intro = new PiecewiseBezier([
                [new Bezier(0, 8 / 3, 16 / 3, 8), 0],
                [new Bezier(0, 16 / 3, 32 / 3, 16), 0.25],
            ]);
            expect(at(flipbook(intro), [0.2, 0.97], ring(false, 0.25, 1))).toEqual([6.4, 15.36]);
            expect(at(flipbook(intro), [0.2, 0.97], ring(false, 0, 1))).toEqual([6.4, 15.36]);
            expect(at(flipbook(intro), [0.2, 0.97], ring(false, 0.1, 1))).toEqual([6.4, 15]);
            // The loop can end within the life, and within a cycle.
            const upAndDown = through([0, 0], [0.5, 16], [1, 0]);
            expect(at(flipbook(upAndDown), [0.49], ring(false, 0, 0.5))).toEqual([15.68]);
            expect(at(flipbook(upAndDown), [0.49], ring(false, 0, 1))).toEqual([15]);
            expect(at(flipbook(upAndDown, {cycles: 2}), [0.245], ring(false, 0, 0.25))).toEqual([15.68]);
            expect(flipbook(intro, {cycles: 40})._ends(ring(false, 0.25 / 40, 1)).lastFrom).toBe(Infinity);
            // The curve of a big sheet is frames on by its next sample.
            const big = {...ring(false, 0, 1), ...sheet(32, 16)} as IParticleSystem;
            expect(at(flipbook(upTo(512)), [0.5, 0.999], big)).toEqual([256, 511.49]);
            const between = new RandomBetweenCurves(upTo(0), upTo(16));
            expect(flipbook(between)._ends(ring(false, 0, 1)).lastFrom).toBe(Infinity);
            expect(
                at(flipbook(upTo(16)), end, {...sheet(4, 4), _ringBufferStep: () => undefined} as IParticleSystem)
            ).toEqual([8, 15]);
        });

        it('holds where the particle stays past its life', () => {
            const end = (behavior: FrameOverLife) =>
                rounded(framesOf(behavior, [0.99], 1, {system: sheet(4, 4), delta: 0.02}))[0];
            expect(end(flipbook(upTo(16)))).toBe(15);
            expect(end(flipbook(upTo(16), {cycles: 3}))).toBe(15);
            expect(end(flipbook(upTo(16), {cycles: 2.25}))).toBe(4);
            expect(end(flipbook(upTo(16), {loop: true}))).toBe(16);
        });

        it('has the shader draw no cell that is not among the frames', () => {
            const lives = Array.from({length: 97}, (_, i) => i / 97);
            const drawn = (curve: PiecewiseBezier, options: FrameOverLifeOptions) =>
                new Set(
                    steppedFramesOf(flipbook(curve, options), lives, 1, {system: sheet(4, 4)}).flatMap((frame) => [
                        ...cellsDrawn(frame, 16).keys(),
                    ])
                );
            const outside = (cellsDrawn: Set<number>, first: number, last: number) =>
                [...cellsDrawn].filter((cell) => cell < first || cell > last);
            const curves = [upTo(4), upTo(5), upTo(9), through([0, 5], [1, -1]), through([0, 0], [0.5, 6], [1, 0])];
            for (const loop of [undefined, true]) {
                for (const curve of curves) {
                    for (const cycles of [1, 2, 2.5]) {
                        for (const start of [undefined, 2, 2.6, -1, 7.5]) {
                            const startFrame = start === undefined ? start : from(start);
                            const played = {cycles, startFrame, loop};
                            const row = {rowLength: 4, rowCount: 4, row: 2, ...played};
                            expect(outside(drawn(curve, row), 8, 11)).toEqual([]);
                            expect(outside(drawn(curve, {...row, frameCount: 9}), 8, 11)).toEqual([]);
                            if (start !== undefined) {
                                expect(outside(drawn(curve, {...row, frameCount: 3}), 8, 10)).toEqual([]);
                                expect(outside(drawn(curve, {...played, frameCount: 5}), 0, 4)).toEqual([]);
                            }
                        }
                    }
                }
            }
        });

        it('is not known, and left out, without the size of the sheet or for a generator that does not tell', () => {
            const behavior = flipbook(upTo(16));
            expect(rounded(framesOf(behavior, [0, 0.97], 1))).toEqual([0, 15.52]);
            expect(at(behavior, [0, 0.97], {} as IParticleSystem)).toEqual([0, 15.52]);
            expect(at(behavior, [0.97], sheet(2, 8))).toEqual([15]);
            // Not told again.
            expect(rounded(framesOf(behavior, [0.97], 1))).toEqual([15]);
            // A segment needs none.
            expect(rounded(framesOf(flipbook(upTo(16), {frameCount: 16}), [0.97], 1))).toEqual([15]);
            // Told at a birth alone, by a host that passes no system to `frameUpdate`.
            const born = flipbook(upTo(16));
            born.initialize(new SpriteParticle(), sheet(4, 4));
            expect(rounded(framesOf(born, [0.97], 1))).toEqual([15]);
            const other = {
                type: 'function',
                startGen() {},
                genValue: (_: unknown, t = 0) => t * 16,
            } as unknown as FunctionValueGenerator;
            expect(at(flipbook(other), [0.5, 0.97])).toEqual([8, 15.52]);
            // It cannot leave its row.
            expect(at(flipbook(other, {rowLength: 4}), [0.1, 0.5, 0.97])).toEqual([1.6, 3, 3]);
            expect(at(flipbook(new PiecewiseBezier([])), [0.5])).toEqual([0]);
        });

        it('goes by the options as they are, asked for a frame before any step', () => {
            const p = particle(new ParticleStore(1), 0, 0.97, 1);
            const segment = flipbook(upTo(16), {frameCount: 8, startFrame: from(0)});
            expect(segment.frameAt(p, 0.97, 0.97)).toBe(7);
            segment.startFrame = undefined;
            expect(segment.frameAt(p, 0.97, 0.97)).toBeCloseTo(15.52, 5);
            segment.frameCount = 16;
            expect(segment.frameAt(p, 0.97, 0.97)).toBe(15);
            expect(flipbook(upTo(4), {rowLength: 4, rowCount: 4, row: 1}).frameAt(p, 0.97, 0.97)).toBe(7);
            // By the sheet as it is cut as well.
            const system = sheet(4, 4);
            const whole = flipbook(upTo(16));
            whole.initialize(p, system);
            expect(whole.frameAt(p, 0.97, 0.97)).toBe(15);
            Object.assign(system, {uTileCount: 8});
            expect(whole.frameAt(p, 0.97, 0.97)).toBeCloseTo(15.52, 5);
        });

        it('is worked out once a step for a subclass, not for each particle', () => {
            class Later extends FrameOverLife {
                override frameAt(p: SpriteParticle, age: number, t: number): number {
                    return super.frameAt(p, age, t) + 100;
                }
            }
            class Slower extends FrameOverLife {
                override update(p: SpriteParticle, delta: number): void {
                    super.update(p, delta / 2);
                }
            }
            const store = new ParticleStore(8);
            const particles = Array.from({length: 8}, (_, i) => particle(store, i, 0.97, 1));
            for (const behavior of [new Later(upTo(16)), new Slower(upTo(16))]) {
                const ends = jest.spyOn(behavior, '_ends');
                const step = (system: IParticleSystem) => {
                    ends.mockClear();
                    behavior.frameUpdate(0, system);
                    particles.forEach((p) => behavior.update(p, 0));
                    expect(ends).toHaveBeenCalledTimes(1);
                    return rounded(particles.map((p) => p.uvTile % 100));
                };
                expect(step(sheet(4, 4))).toEqual(new Array(8).fill(15));
                // The next step goes by what has been set since.
                behavior.loop = true;
                expect(step(sheet(4, 4))).toEqual(new Array(8).fill(15.52));
                behavior.loop = false;
                expect(step(sheet(5, 5))).toEqual(new Array(8).fill(15.52));
                // In between it is not left with what was asked for another system.
                expect(step(sheet(4, 4))).toEqual(new Array(8).fill(15));
                behavior._ends(sheet(5, 5));
                expect(behavior.frameAt(particles[0], 0.97, 0.97) % 100).toBe(15);
            }
        });

        it('is of its own for each particle that a subclass gives options of its own', () => {
            const store = new ParticleStore(4);
            const particles = Array.from({length: 4}, (_, i) => particle(store, i, 0.97, 1));
            /** The frames of four particles, `set` having set the behavior up for each of them in turn. */
            const each = (set: (behavior: FrameOverLife, odd: boolean) => void, options?: FrameOverLifeOptions) => {
                class Own extends FrameOverLife {
                    override frameAt(p: SpriteParticle, age: number, t: number): number {
                        set(this, particles.indexOf(p) % 2 === 1);
                        return super.frameAt(p, age, t);
                    }
                }
                const own = new Own(upTo(16), options);
                own.frameUpdate(0, sheet(4, 4));
                own.updateAll(particles, 4, 0);
                return rounded(particles.map((p) => p.uvTile));
            };
            const curves = [upTo(16), upTo(32)];
            const twice = (even: number, odd: number) => [even, odd, even, odd];
            expect(each((own, odd) => (own.frame = curves[+odd]))).toEqual(twice(15, 31));
            expect(each((own, odd) => (own.loop = odd))).toEqual(twice(15, 15.52));
            // At the end of a round that another follows.
            expect(each((own, odd) => (own.cycles = odd ? 2.03 : 1))).toEqual(twice(15, 15.51));
            expect(each((own, odd) => (own.rowLength = odd ? 4 : 0))).toEqual(twice(15, 3));
            // From the first frame it ends on the last, from another on that one.
            const segment = {frameCount: 16, startFrame: from(0)};
            const start = (own: FrameOverLife) => own.startFrame as ConstantValue;
            expect(each((own, odd) => (own.frameCount = odd ? 12 : 16), segment)).toEqual(twice(15, 3.52));
            expect(each((own, odd) => (start(own).value = odd ? 8 : 0), segment)).toEqual(twice(15, 7.52));
            expect(each((own, odd) => (own.startFrame = odd ? from(8) : undefined), segment)).toEqual(twice(15, 7.52));
        });

        it('goes by an option set between two steps at once', () => {
            const p = particle(new ParticleStore(1), 0, 0.97, 1);
            const behavior = flipbook(upTo(16), {frameCount: 16, startFrame: from(0)});
            behavior.frameUpdate(0, sheet(4, 4));
            behavior.update(p, 0);
            expect(p.uvTile).toBe(15);
            behavior.startFrame = from(8);
            expect(behavior.frameAt(p, 0.97, 0.97)).toBeCloseTo(7.52, 5);
            behavior.startFrame = from(0);
            behavior.loop = true;
            expect(behavior.frameAt(p, 0.97, 0.97)).toBeCloseTo(15.52, 5);
        });

        it('is a matter of `loop` alone at a frame rate', () => {
            const ages = [0.05, 0.75, 0.79, 0.85];
            const played = (options: FrameOverLifeOptions) =>
                at(flipbook(from(0), {fps: 10, ...options}), ages, sheet(4, 2));
            expect(played({frameCount: 8})).toEqual([0.5, 7.5, 7.9, 0.5]);
            expect(played({frameCount: 8, loop: true})).toEqual([0.5, 7.5, 7.9, 0.5]);
            expect(played({frameCount: 8, loop: false})).toEqual([0.5, 7, 7, 7]);
            expect(played({})).toEqual([0.5, 7.5, 7.9, 8.5]);
        });
    });

    describe('loop', () => {
        it('is a property of the behavior like the others, for a subclass to declare and a copy by hand to take', () => {
            const first = new ConstantValue(0);
            const behavior = new FrameOverLife(first, {fps: 10, frameCount: 16, loop: false});
            expect(Object.keys(behavior)).toContain('loop');
            expect({...behavior}.loop).toBe(false);
            expect(new FrameOverLife(behavior.frame, {...behavior, fps: 20}).loop).toBe(false);
            class Ends extends FrameOverLife {
                override loop = false;
            }
            const ends = new Ends(first, {fps: 10, frameCount: 16});
            // As a class field that is defined rather than set.
            const defined = new FrameOverLife(first, {fps: 10, frameCount: 16});
            Object.defineProperty(defined, 'loop', {
                value: false,
                writable: true,
                enumerable: true,
                configurable: true,
            });
            for (const one of [ends, defined]) {
                expect(one.loop).toBe(false);
                expect(one.toJSON().loop).toBe(false);
                expect((one.clone() as FrameOverLife).loop).toBe(false);
                const p = particle(new ParticleStore(1), 0, 1.7, 2);
                one.initialize(p);
                expect(one.frameAt(p, 1.7, 0.85)).toBe(15);
            }
        });

        it('goes by the mode until it is set: round at a frame rate, once over the life', () => {
            const behavior = new FrameOverLife(upTo(16));
            expect(behavior.loop).toBe(false);
            expect(new FrameOverLife(upTo(16), {fps: 10, frameCount: 16}).loop).toBe(true);
            behavior.fps = 10;
            expect(behavior.loop).toBe(true);
            behavior.loop = false;
            expect(behavior.loop).toBe(false);
            behavior.fps = 0;
            behavior.loop = true;
            expect(behavior.loop).toBe(true);
            expect(behavior.isPlain()).toBe(true);
        });

        it('is written where it is not what the mode has it be, and kept by a copy', () => {
            const written = (options: FrameOverLifeOptions) => new FrameOverLife(upTo(16), options).toJSON();
            const plain = {type: 'FrameOverLife', frame: upTo(16).toJSON()};
            expect(written({})).toEqual(plain);
            expect(written({loop: true})).toEqual({...plain, loop: true});
            expect(written({fps: 10})).toEqual({...plain, fps: 10});
            expect(written({fps: 10, loop: true})).toEqual({...plain, fps: 10});
            expect(written({fps: 10, loop: false})).toEqual({...plain, fps: 10, loop: false});
            // Over the life it says nothing new, but may be meant for a frame rate that is set later.
            expect(written({loop: false})).toEqual({...plain, loop: false});
            for (const loop of [true, false, undefined]) {
                for (const fps of [0, 10]) {
                    const behavior = new FrameOverLife(upTo(16), {fps, loop});
                    const copies = [FrameOverLife.fromJSON(behavior.toJSON()), behavior.clone()] as FrameOverLife[];
                    expect(copies.map((copy) => copy.loop)).toEqual([behavior.loop, behavior.loop]);
                }
            }
            // One that was not set still goes by the mode, in a copy as well.
            const copy = new FrameOverLife(upTo(16)).clone() as FrameOverLife;
            copy.fps = 10;
            expect(copy.loop).toBe(true);
            const read = (loop: unknown) => (FrameOverLife.fromJSON({...plain, loop} as never) as FrameOverLife).loop;
            expect([read(true), read(false), read(undefined), read('yes'), read(1), read(null)]).toEqual([
                true,
                false,
                false,
                false,
                false,
                false,
            ]);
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
            // In cycles, up to the end of the last, and from a start frame.
            const lives = [0.25, 0.45, 0.5, 0.95];
            expect(at(flipbook(upTo(4), {...row, cycles: 2}), lives)).toEqual([
                [10, 1],
                [11.6, -3],
                [8, 1],
                [11, -3],
            ]);
            expect(at(flipbook(upTo(5), {frameCount: 5, cycles: 2}), lives)).toEqual([
                [2.5, 1],
                [4.5, -4],
                [0, 1],
                [4, -4],
            ]);
            expect(at(flipbook(upTo(5), {frameCount: 5, startFrame: from(2)}), [0.25, 0.5, 0.75])).toEqual([
                [3.25, 1],
                [4.5, -4],
                [0.75, 1],
            ]);
            // Rounds that the curve itself has are the same.
            const twice = through([0, 0], [1, 4]).functions[0][0];
            const jumps = () =>
                new PiecewiseBezier([
                    [twice, 0],
                    [twice, 0.5],
                ]);
            for (const part of [row, {rowLength: 8, rowCount: 2, row: 1, frameCount: 4}]) {
                expect(at(flipbook(jumps(), part), [0.45, 0.95])).toEqual([
                    [11.6, -3],
                    [11, -3],
                ]);
            }
            expect(at(flipbook(jumps(), {frameCount: 4}), [0.45, 0.95])).toEqual([
                [3.6, -3],
                [3, -3],
            ]);
            // At the end of the life too for one that loops, as round a whole sheet.
            const loop = true;
            expect(at(flipbook(upTo(4), {...row, loop}), [0.5, 0.95])).toEqual([
                [10, 1],
                [11.8, -3],
            ]);
            expect(at(flipbook(upTo(5), {frameCount: 5, loop}), [0.5, 0.95])).toEqual([
                [2.5, 1],
                [4.75, -4],
            ]);
            expect(at(flipbook(upTo(3), {...row, frameCount: 3, loop}), [0.9])).toEqual([[10.7, -2]]);
            // What rounding adds to the end of a curve does not run past the frames.
            expect(at(flipbook(upTo(4.0004), {...row, loop}), [0.95])).toEqual([[11.8, -3]]);
            expect(at(flipbook(upTo(5.0004), {frameCount: 5, cycles: 2}), [0.45])).toEqual([[4.5, -4]]);
        });

        it('leads back to the first only where a part plays again, and to the first of a row always', () => {
            // Over the life once, a part and a row end on their last frame, whole, which fades into none.
            for (const options of [{frameCount: 4}, {rowLength: 4}]) {
                expect(at(flipbook(upTo(4), options), [0.5, 0.9, 0.99])).toEqual([
                    [2, 1],
                    [3, 1],
                    [3, 1],
                ]);
            }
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
            const rows = at(flipbook(upTo(4), {...row, randomRow: true, loop: true}), new Array(128).fill(0.9));
            expect(new Set(rows.map(([frame]) => Math.floor(frame / 4))).size).toBe(4);
            expect(rows.map(([frame, step]) => [Math.floor(frame) % 4, step])).toEqual(rows.map(() => [3, -3]));
        });

        it('is none from a last frame that stays, whichever part of it the frame has got to', () => {
            // What runs on past the row stays on its last frame, and so does what does not come round.
            expect(at(flipbook(upTo(8), {...row, startFrame: from(0), frameCount: 8}), [0.25, 0.45, 0.97])).toEqual([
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
            // From half a frame before the segment to half a frame short of its end, round after round.
            expect(
                at(flipbook(through([0, -0.5], [1, 4.5]), {frameCount: 5, cycles: 2, loop: true}), [0, 0.25, 0.45, 0.5])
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
            for (const loop of [undefined, true]) {
                for (const [name, behavior, first, last] of looping) {
                    if (loop !== undefined) behavior.loop = loop;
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
            const loop = true;
            const other = {type: 'function', genValue: () => 1} as unknown as FunctionValueGenerator;
            const another = {type: 'value', genValue: () => 1} as unknown as ValueGenerator;
            const down = (to: number, from = 4) => through([0, from], [1, to]);
            const without: Array<[string, FrameOverLife, IParticleSystem?]> = [
                ['the sheet', flipbook(upTo(16))],
                ['the sheet in a loop', flipbook(upTo(16), {loop})],
                ['the sheet in cycles', flipbook(upTo(16), {cycles: 3})],
                ['the sheet from a start frame', flipbook(upTo(16), {frameCount: 16, startFrame: from(4.8)})],
                ['the sheet twice', flipbook(upTo(32), {frameCount: 32, cycles: 2})],
                ['the sheet at a rate', flipbook(new IntervalValue(0, 16), {fps: 10, frameCount: 16})],
                ['frames that run on at a rate', flipbook(from(2.5), {fps: 10})],
                ['a row of a sheet of one', flipbook(upTo(4), {rowLength: 4, cycles: 2}), sheet(4, 1)],
                ['a row to its last frame', flipbook(upTo(3), {...row, cycles: 2})],
                ['a part to its last frame', flipbook(upTo(4), {frameCount: 5, cycles: 2})],
                ['a part to a rounding past its last frame', flipbook(upTo(4.0004), {frameCount: 5, cycles: 2})],
                ['a frame that stays', flipbook(from(2.5), {...row, cycles: 2})],
                ['a part held at a rate', flipbook(from(2), {...rate, loop: false})],
                ['a held part from a rounding below a frame', flipbook(from(1.9996), {...rate, loop: false})],
                ['a row held at a rate', flipbook(zero(), {...row, ...rate, loop: false})],
                ['random frames', flipbook(from(2), {...rate, random: true})],
                ['a row played once', flipbook(upTo(4), row)],
                ['a row that a curve runs past', flipbook(upTo(4.5), {...row, cycles: 2})],
                ['a part longer than its row', flipbook(upTo(8), {...row, frameCount: 8})],
                ['a part from a start frame to its last', flipbook(upTo(4), {frameCount: 5, startFrame: from(1)})],
                ['a row from a start frame', flipbook(upTo(4), {...row, cycles: 2, startFrame: from(2)})],
                ['a curve of another kind for a row', flipbook(other, row)],
                ['curves one of which goes through a row', flipbook(new RandomBetweenCurves(upTo(3), upTo(4)), row)],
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
                ['any frame of a row', flipbook(new IntervalValue(4, 0), row)],
                ['a frame of another kind for a row', flipbook(another, row)],
                ['a frame past its row', flipbook(from(6), row)],
                ['a row in a loop', flipbook(upTo(4), {...row, loop})],
                ['a row in cycles', flipbook(upTo(4), {...row, cycles: 2})],
                [
                    'curves the first of which goes through a row in cycles',
                    flipbook(new RandomBetweenCurves(upTo(4), upTo(3)), {...row, cycles: 2}),
                ],
                [
                    'curves the second of which does',
                    flipbook(new RandomBetweenCurves(upTo(3), upTo(4)), {...row, cycles: 2}),
                ],
                ['a part in a loop', flipbook(upTo(5), {frameCount: 5, loop})],
                ['a row at a rate', flipbook(zero(), {...row, ...rate})],
                ['a row that frames run past', flipbook(zero(), {...row, fps: 10})],
                [
                    'a row that a longer part runs past',
                    flipbook(upTo(8), {...row, frameCount: 8, startFrame: new IntervalValue(0, 1)}),
                ],
                ['a part in cycles', flipbook(upTo(5), {frameCount: 5, cycles: 2})],
                ['a part written just short of its end', flipbook(upTo(4.999), {frameCount: 5, cycles: 2})],
                ['a part down to the frame before its first', flipbook(down(-1), {frameCount: 5, cycles: 2})],
                [
                    'curves one of which goes there',
                    flipbook(new RandomBetweenCurves(down(0), down(-1)), {frameCount: 5, cycles: 2}),
                ],
                ['the sheet held from half a frame', flipbook(from(0.5), {fps: 10, frameCount: 16, loop: false})],
                ['a part from a start frame', flipbook(upTo(5), {frameCount: 5, startFrame: from(1)})],
                [
                    'a part from just before its first frame',
                    flipbook(upTo(4), {frameCount: 5, startFrame: new IntervalValue(0, -0.9)}),
                ],
                ['a part at a rate', flipbook(zero(), rate)],
                ['a part at a rate from any frame', flipbook(new IntervalValue(0, 16), rate)],
                ['a held part from any frame', flipbook(new IntervalValue(0, 16), {...rate, loop: false})],
                ['a held part from half a frame', flipbook(from(0.5), {...rate, loop: false})],
                ['random frames from half a frame', flipbook(from(0.5), {...rate, random: true})],
                ['a row past its end', flipbook(from(1), {...row, ...rate, loop: false})],
                ['a sheet and a bit', flipbook(zero(), {fps: 10, frameCount: 20})],
                [
                    'curves one of which comes round',
                    flipbook(new RandomBetweenCurves(upTo(3), upTo(4)), {...row, cycles: 2}),
                ],
            ];
            expect(withSteps.filter(([, behavior, system]) => !steps(behavior, system)).map(([name]) => name)).toEqual(
                []
            );
        });

        it('goes by the curve, the options and the sheet as they are at the time', () => {
            const curve = upTo(3);
            const behavior = flipbook(curve, {...row, loop: true});
            const system = sheet(4, 4);
            behavior.frameUpdate(0, system);
            expect(behavior._stepsTiles()).toBe(false);
            curve.functions[0][0].p[3] = 4;
            expect(behavior._stepsTiles()).toBe(true);
            expect(behavior._stepsTiles(sheet(4, 1))).toBe(false);
            behavior.rowLength = 0;
            expect(behavior._stepsTiles()).toBe(false);
            behavior.frameCount = 4;
            expect(behavior._stepsTiles()).toBe(true);
            behavior.loop = false;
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
            const row = {rowLength: 4, rowCount: 3, row: 1};
            expect(framesOf(new FrameOverLife(upTo(9), row), [1, 1.9])).toEqual([7, 7]);
            // One that stays, or runs on at a frame rate, is kept just short of the next.
            for (const options of [{}, {frameCount: 8, startFrame: new ConstantValue(0)}, {fps: 10}]) {
                const [frame] = framesOf(new FrameOverLife(new ConstantValue(6), {...row, ...options}), [0]);
                expect(frame).toBeLessThan(8);
                expect(frame).toBeCloseTo(7.999, 6);
            }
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
