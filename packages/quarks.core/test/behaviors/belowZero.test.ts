import {
    Behavior,
    Bezier,
    ColorBySpeed,
    ColorOverLife,
    ColorRange,
    ConstantColor,
    ConstantValue,
    FunctionColorGenerator,
    Gradient,
    IntervalValue,
    IParticleSystem,
    Matrix4,
    ParticleStore,
    PiecewiseBezier,
    planBehaviorFusion,
    SizeBySpeed,
    SizeOverLife,
    SpriteParticle,
    Vector3,
    Vector3Function,
    Vector4,
    withRandomSource,
} from '../../src';

const system = {worldSpace: false, emitter: {matrixWorld: new Matrix4()}} as unknown as IParticleSystem;
type Rgba = [number, number, number, number];
const COUNT = 8;
const DELTA = 1 / 60;

/** Particles from the start of their life to near its end, and from no speed to nearly 1. */
function makePool(): SpriteParticle[] {
    const store = new ParticleStore(COUNT);
    return Array.from({length: COUNT}, (_, i) => {
        const particle = new SpriteParticle(store, i);
        particle.life = 1;
        particle.age = i / COUNT;
        particle.velocity.set(i / COUNT, 0, 0);
        particle.speedModifier = 1;
        // Mirrored on purpose along x.
        particle.startSize.set(-2, 2, 3);
        particle.startColor.set(1, 0.5, 2, 1);
        return particle;
    });
}

const falling = () => new PiecewiseBezier([[new Bezier(1, 0.2, -0.6, -1.4), 0]]);
const speeds = () => new IntervalValue(0, 1);
const gradient = () =>
    new Gradient(
        [
            [new Vector3(1, -1, 0.5), 0],
            [new Vector3(-1, 1, 0.5), 1],
        ],
        [
            [1, 0],
            [-1, 1],
        ]
    );
/** Between white and another colour, by a roll that is the same for every particle here. */
const range = (...rgba: Rgba) =>
    new ColorRange(new Vector4(1, 1, 1, 1), new Vector4(...rgba)) as unknown as FunctionColorGenerator;
const constantColor = (...rgba: Rgba) => new ConstantColor(new Vector4(...rgba)) as unknown as FunctionColorGenerator;

const RUNS: Array<[string, (behaviors: Behavior[], particles: SpriteParticle[]) => void]> = [
    ['one by one', (behaviors, particles) => behaviors.forEach((b) => particles.forEach((p) => b.update(p, DELTA)))],
    [
        'all at once',
        (behaviors, particles) =>
            behaviors.forEach((b) =>
                b.updateAll ? b.updateAll(particles, COUNT, DELTA) : particles.forEach((p) => b.update(p, DELTA))
            ),
    ],
    [
        'in one compiled pass',
        (behaviors, particles) => {
            const steps = planBehaviorFusion(behaviors);
            expect(steps).toHaveLength(1);
            steps[0].run!(behaviors, particles, COUNT, DELTA);
        },
    ],
];

describe.each(RUNS)('curves below 0, %s', (_run, run) => {
    function play(behaviors: Behavior[]): SpriteParticle[] {
        const particles = makePool();
        withRandomSource(
            () => 0.75,
            () => particles.forEach((p) => behaviors.forEach((b) => b.initialize(p, system)))
        );
        behaviors.forEach((b) => b.frameUpdate(DELTA));
        run(behaviors, particles);
        return particles;
    }

    it.each([
        ['SizeOverLife', () => new SizeOverLife(falling())],
        ['SizeOverLife per axis', () => new SizeOverLife(new Vector3Function(falling(), falling(), falling()))],
        ['SizeBySpeed', () => new SizeBySpeed(falling(), speeds())],
        ['SizeBySpeed per axis', () => new SizeBySpeed(new Vector3Function(falling(), falling(), falling()), speeds())],
    ])('leave a particle of %s without a size, not inside out', (_name, make) => {
        const particles = play([make(), new ColorOverLife(gradient())]);
        const first = particles[1].size;
        expect(first.y).toBeGreaterThan(0.5);
        for (const {size} of particles) {
            // The mirrored axis stays mirrored, and all three are gone at once.
            expect(size.x).toBeCloseTo(-size.y, 6);
            expect(size.z).toBeCloseTo(size.y * 1.5, 6);
            expect(size.y).toBeGreaterThanOrEqual(0);
        }
        expect(particles[COUNT - 1].size.y).toBe(0);
    });

    it('cut the axes of a size one by one', () => {
        const [{size}] = play([
            new SizeOverLife(new Vector3Function(new ConstantValue(-1), new ConstantValue(1), new ConstantValue(-1))),
            new ColorOverLife(gradient()),
        ]);
        expect([size.x + 0, size.y, size.z]).toEqual([0, 2, 0]);
    });

    it.each([
        ['ColorOverLife', () => new ColorOverLife(gradient())],
        ['ColorBySpeed', () => new ColorBySpeed(gradient(), speeds())],
    ])('leave a colour of %s without that channel', (_name, make) => {
        const particles = play([make(), new SizeOverLife(falling())]);
        const [first] = particles;
        const last = particles[COUNT - 1];
        expect(first.color.x).toBeGreaterThan(0.8);
        expect(first.color.y).toBe(0);
        expect(last.color.x).toBe(0);
        expect(last.color.y).toBeGreaterThan(0.2);
        expect(last.color.w).toBe(0);
        // What stays above 0 is as it was.
        particles.forEach(({color}) => expect(color.z).toBeCloseTo(1, 6));
    });

    it('leave a colour none of its channels, if all of them are below 0', () => {
        const fading = new Gradient(
            [
                [new Vector3(1, 1, 1), 0],
                [new Vector3(-1, -1, -1), 1],
            ],
            [
                [1, 0],
                [-1, 1],
            ]
        );
        const particles = play([new ColorOverLife(fading), new SizeOverLife(falling())]);
        const rgba = particles.map(({color}) => [color.x, color.y, color.z, color.w]);
        rgba[1].forEach((channel) => expect(channel).toBeGreaterThan(0.3));
        expect(rgba[COUNT - 1]).toEqual([0, 0, 0, 0]);
    });

    it.each([
        ['a range', range],
        ['a constant', constantColor],
    ])('leave a colour from %s without that channel', (_name, make) => {
        const drawn = (...rgba: Rgba) => {
            const [{color}] = play([new ColorOverLife(make(...rgba)), new SizeOverLife(falling())]);
            return [color.x, color.y, color.z, color.w];
        };
        expect(drawn(-1, 1, -1, 1)).toEqual([0, 0.5, 0, 1]);
        const [x, y, z, w] = drawn(1, -1, 1, -1);
        expect([x, y, z, w]).toEqual([1, 0, 2, 0]);
    });
});
