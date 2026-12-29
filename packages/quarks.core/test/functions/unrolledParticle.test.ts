import {
    AxisAngleGenerator,
    Bezier,
    ColorRange,
    createSeededRandom,
    EulerGenerator,
    GeneratorMemory,
    Gradient,
    IntervalValue,
    PiecewiseBezier,
    Quaternion,
    RandomBetweenCurves,
    RandomColorBetweenGradient,
    RandomQuatGenerator,
    setRandomSource,
    SpriteParticle,
    TrailParticle,
    Vector3,
    Vector3Function,
    Vector4,
} from '../../src';

// A particle alive when a random generator comes to its system was not rolled for it: it takes the
// middle of the range, and nothing is drawn or written for it.

const flat = (value: number) => new PiecewiseBezier([[new Bezier(value, value, value, value), 0]]);
const plain = (color: Vector3, alpha: number) => new Gradient([[color, 0]], [[alpha, 0]]);

interface Case {
    make(): {startGen(memory: GeneratorMemory): void; reroll?(memory: GeneratorMemory): void};
    read(generator: never, memory: GeneratorMemory): number[];
    middle: number[];
}

const spin = (angle: number) => new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), angle).toArray();

const CASES: Record<string, Case> = {
    IntervalValue: {
        make: () => new IntervalValue(2, 6),
        read: (generator: IntervalValue, memory) => [generator.genValue(memory)],
        middle: [4],
    },
    RandomBetweenCurves: {
        make: () => new RandomBetweenCurves(flat(2), flat(6)),
        read: (generator: RandomBetweenCurves, memory) => [generator.genValue(memory, 0.3)],
        middle: [4],
    },
    ColorRange: {
        make: () => new ColorRange(new Vector4(1, 0, 0, 1), new Vector4(0, 1, 0.5, 0)),
        read: (generator: ColorRange, memory) => generator.genColor(memory, new Vector4()).toArray(),
        middle: [0.5, 0.5, 0.25, 0.5],
    },
    RandomColorBetweenGradient: {
        make: () => new RandomColorBetweenGradient(plain(new Vector3(1, 0, 0), 1), plain(new Vector3(0, 1, 0.5), 0)),
        read: (generator: RandomColorBetweenGradient, memory) =>
            generator.genColor(memory, new Vector4(), 0.3).toArray(),
        middle: [0.5, 0.5, 0.25, 0.5],
    },
    RandomQuatGenerator: {
        make: () => new RandomQuatGenerator(),
        read: (generator: RandomQuatGenerator, memory) =>
            generator.genValue(memory, new Quaternion(5, 5, 5, 5), 1, 0.3).toArray(),
        middle: [0, 0, 0, 1],
    },
    'Vector3Function of intervals': {
        make: () => new Vector3Function(new IntervalValue(0, 1), new IntervalValue(2, 6), new IntervalValue(-1, 1)),
        read: (generator: Vector3Function, memory) => generator.genValue(memory, new Vector3(), 0.3).toArray(),
        middle: [0.5, 4, 0],
    },
    'AxisAngleGenerator of an interval': {
        make: () => new AxisAngleGenerator(new Vector3(0, 0, 1), new IntervalValue(1, 3)),
        read: (generator: AxisAngleGenerator, memory) =>
            generator.genValue(memory, new Quaternion(), 0.5, 0.3).toArray(),
        middle: spin(1),
    },
    'EulerGenerator of intervals': {
        make: () => new EulerGenerator(new IntervalValue(-1, 1), new IntervalValue(-2, 2), new IntervalValue(1, 3)),
        read: (generator: EulerGenerator, memory) => generator.genValue(memory, new Quaternion(), 0.5, 0.3).toArray(),
        middle: spin(1),
    },
};

/** Ends the birth of a particle, as a system does once its generators have rolled. */
function born<T extends SpriteParticle | TrailParticle>(particle: T): T {
    particle.store.recordMemory(particle.storeIndex, particle.memory);
    return particle;
}

const PARTICLES = {SpriteParticle: () => new SpriteParticle(), TrailParticle: () => new TrailParticle()};

describe.each(Object.keys(CASES))('%s on a particle it was not rolled for', (name) => {
    const {make, read, middle} = CASES[name];
    const draws = jest.fn(createSeededRandom(3));

    beforeEach(() => {
        draws.mockClear();
        setRandomSource(draws);
    });
    afterEach(() => setRandomSource(null));

    const expectMiddle = (generator: ReturnType<Case['make']>, memory: GeneratorMemory) => {
        const [drawn, held] = [draws.mock.calls.length, [...memory]];
        // The same on every read, the first one too.
        for (let i = 0; i < 2; i++) {
            read(generator as never, memory).forEach((value, j) => expect(value).toBeCloseTo(middle[j], 5));
        }
        generator.reroll?.(memory);
        expect(memory).toEqual(held);
        expect(draws).toHaveBeenCalledTimes(drawn);
    };

    test.each(Object.keys(PARTICLES))('takes the middle before any birth rolled it, %s', (kind) => {
        const {memory} = born(PARTICLES[kind as keyof typeof PARTICLES]());
        expectMiddle(make(), memory);
        (memory as GeneratorMemory).push(0.1, 0.2);
        expectMiddle(make(), memory);
    });

    test.each(Object.keys(PARTICLES))('rolls on the first read during a birth, %s', (kind) => {
        const particle = PARTICLES[kind as keyof typeof PARTICLES]();
        for (let life = 0; life < 2; life++) {
            const generator = make();
            const first = read(generator as never, particle.memory);
            expect(particle.memory.length).toBeGreaterThan(0);
            expect(first.some((value, i) => Math.abs(value - middle[i]) > 1e-3)).toBe(true);
            expect(read(generator as never, born(particle).memory)).toEqual(first);
            // Born again: rolled anew.
            particle.reset();
        }
    });

    test('takes the middle once another particle was rolled', () => {
        const generator = make();
        const [older, newborn] = [born(new SpriteParticle()), new SpriteParticle()];
        generator.startGen(newborn.memory);
        born(newborn);
        expectMiddle(generator, older.memory);
        // Where the host moved other rolls it holds, the slots of the ones it lacks are undefined.
        (older.memory as Array<number | undefined>).push(...newborn.memory.map(() => undefined));
        expectMiddle(generator, older.memory);
        const rolled = read(generator as never, newborn.memory);
        expect(rolled.some((value, i) => Math.abs(value - middle[i]) > 1e-3)).toBe(true);
    });

    test('still rolls on the first read of memory that is no particle’s', () => {
        const generator = make();
        const memory: GeneratorMemory = [];
        const first = read(generator as never, memory);
        expect(draws).toHaveBeenCalled();
        expect(memory.length).toBeGreaterThan(0);
        expect(read(generator as never, memory)).toEqual(first);
    });
});

describe('reroll', () => {
    test.each(['IntervalValue', 'RandomBetweenCurves'])('of %s rolls the particle’s number again', (name) => {
        const {make, read} = CASES[name];
        const generator = make();
        const memory: GeneratorMemory = [];
        try {
            setRandomSource(() => 0.25);
            generator.startGen(memory);
            expect(read(generator as never, memory)[0]).toBeCloseTo(3, 5);
            setRandomSource(() => 0.75);
            generator.reroll?.(memory);
            expect(read(generator as never, memory)[0]).toBeCloseTo(5, 5);
        } finally {
            setRandomSource(null);
        }
    });
});
