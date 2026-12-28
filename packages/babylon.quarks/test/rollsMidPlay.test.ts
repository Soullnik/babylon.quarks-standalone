import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Scene} from '@babylonjs/core/scene';
import {
    ApplyForce,
    AxisAngleGenerator,
    Behavior,
    Bezier,
    ColorBySpeed,
    ColorOverLength,
    ColorOverLife,
    ColorRange,
    ConstantColor,
    ConstantValue,
    createSeededRandom,
    CustomData,
    EmissionState,
    EulerGenerator,
    ForceOverLife,
    FrameOverLife,
    FunctionColorGenerator,
    FunctionValueGenerator,
    GeneratorMemory,
    Gradient,
    InheritVelocity,
    IntervalValue,
    IParticleSystem,
    LimitSpeedOverLife,
    Noise,
    OrbitOverLife,
    Particle,
    PiecewiseBezier,
    Quaternion,
    random,
    RandomBetweenCurves,
    RandomColorBetweenGradient,
    RandomQuatGenerator,
    Rotation3DOverLife,
    RotationBySpeed,
    RotationOverLife,
    SizeBySpeed,
    SizeOverLife,
    SpeedOverLife,
    SphereEmitter,
    SpriteParticle,
    TrailParticle,
    ValueGenerator,
    Vector3,
    Vector3Function,
    Vector4,
    VelocityOverLife,
    WidthOverLength,
} from 'quarks.core';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {RenderMode} from '../src/VFXBatch';

// A random generator rolls once per particle, at its birth. A particle born before the generator
// was in the system was never rolled for it: it takes the middle of the range, and what the other
// generators rolled for it stays its own however the list of behaviors changes.

const STEP = 1 / 60;

let engine: NullEngine;
let scene: Scene;

beforeEach(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
});

afterEach(() => {
    scene.dispose();
    engine.dispose();
});

const steps = (system: ParticleSystem, count: number) => {
    for (let i = 0; i < count; i++) {
        system.emitter.position.x += 0.05;
        system.emitter.computeWorldMatrix(true);
        system.update(STEP);
    }
};

/** A system of long-lived particles, `count` born at once and nothing after them, three steps in. */
function playing(parameters: Partial<ParticleSystemParameters> = {}, count = 3): ParticleSystem {
    const system = new ParticleSystem({
        scene,
        duration: 1,
        looping: false,
        seed: 7,
        worldSpace: true,
        startLife: new ConstantValue(100),
        startSpeed: new ConstantValue(1),
        startSize: new ConstantValue(1),
        startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
        emissionOverTime: new ConstantValue(0),
        emissionBursts: [{time: 0, count: new ConstantValue(count), cycle: 1, interval: 0, probability: 1}],
        shape: new SphereEmitter({radius: 1}),
        ...parameters,
    });
    steps(system, 3);
    expect(system.particleNum).toBe(count);
    return system;
}

/** Every number a behavior writes on the first `count` particles. */
function state(system: ParticleSystem, count = 3): number[] {
    return system.particles.slice(0, count).flatMap((particle) => {
        const {position: p, velocity: v, size: s, color: c, rotation} = particle;
        const custom = particle.customData1;
        const values = [p.x, p.y, p.z, v.x, v.y, v.z, s.x, s.y, s.z, c.x, c.y, c.z, c.w];
        values.push(particle.uvTile, particle.speedModifier);
        if (custom !== undefined) values.push(custom.x, custom.y, custom.z, custom.w);
        if (typeof rotation === 'number') values.push(rotation);
        else if (rotation instanceof Quaternion) values.push(rotation.x, rotation.y, rotation.z, rotation.w);
        if (particle instanceof TrailParticle) {
            values.push(particle.headWidthScale, ...particle.headColorScale);
            for (let i = 0; i < particle.historyCount; i++) {
                const slot = particle.getHistoryIndex(i);
                values.push(particle.historySizes[slot], ...particle.historyColors.slice(slot * 4, slot * 4 + 4));
            }
        }
        return values;
    });
}

function expectClose(actual: number[], expected: number[]): void {
    expect(actual).toHaveLength(expected.length);
    const off = actual.flatMap((value, i) => (Math.abs(value - expected[i]) < 1e-3 ? [] : [[i, value, expected[i]]]));
    expect(off).toEqual([]);
}

/** The ways a behavior runs: in the compiled pass, and by its own methods. */
const PASSES: Record<string, (behavior: Behavior) => Behavior> = {
    compiled: (behavior) => behavior,
    // A method set on the instance keeps it out of the compiled pass.
    'on its own': (behavior) => Object.assign(behavior, {frameUpdate: behavior.frameUpdate}),
    'particle by particle': (behavior) => Object.assign(behavior, {update: behavior.update}),
};

/** A straight line over the life, or a flat one. */
const line = (from: number, to = from) =>
    new PiecewiseBezier([[new Bezier(from, from + (to - from) / 3, from + ((to - from) * 2) / 3, to), 0]]);
const gradient = (from: Vector3, to: Vector3, alpha: number) =>
    new Gradient(
        [
            [from, 0],
            [to, 1],
        ],
        [[alpha, 0]]
    );

type Value = ValueGenerator | FunctionValueGenerator;
// Both take either kind of number, though they are typed for a curve alone.
const sized = (size: Value) => new SizeOverLife(size as FunctionValueGenerator);
const sped = (speed: Value) => new SpeedOverLife(speed as FunctionValueGenerator);

/** A random number generator between `a` and `b`, and the one that is always in the middle. */
interface Numbers {
    random(a: number, b: number): Value;
    middle(a: number, b: number): Value;
}

const NUMBERS: Record<string, Numbers> = {
    IntervalValue: {
        random: (a, b) => new IntervalValue(a, b),
        middle: (a, b) => new ConstantValue((a + b) / 2),
    },
    RandomBetweenCurves: {
        random: (a, b) => new RandomBetweenCurves(line(a, 2 * a), line(b, 2 * b)),
        middle: (a, b) => line((a + b) / 2, a + b),
    },
};

const COLORS: Record<string, [FunctionColorGenerator | ColorRange, FunctionColorGenerator | ConstantColor]> = {
    ColorRange: [
        new ColorRange(new Vector4(1, 0, 0.5, 1), new Vector4(0, 1, 1, 0)),
        new ConstantColor(new Vector4(0.5, 0.5, 0.75, 0.5)),
    ],
    RandomColorBetweenGradient: [
        new RandomColorBetweenGradient(
            gradient(new Vector3(1, 0, 0), new Vector3(0, 1, 0), 1),
            gradient(new Vector3(0, 0, 1), new Vector3(0, 1, 1), 0)
        ),
        gradient(new Vector3(0.5, 0, 0.5), new Vector3(0, 1, 0.5), 0.5),
    ],
};

type Mode = 'billboard' | 'mesh' | 'trail';
interface Case {
    /** The behavior, on a random generator or on the one in its middle. */
    make(number: (a: number, b: number) => Value): Behavior;
    mode?: Mode;
}

const speeds = () => new IntervalValue(0, 4);
const euler = (number: (a: number, b: number) => Value) =>
    new EulerGenerator(number(-1, 3), number(0, 2), number(1, 5), 'XYZ');

const BEHAVIORS: Record<string, Case> = {
    ApplyForce: {make: (n) => new ApplyForce(new Vector3(0, -1, 0), n(2, 6) as ValueGenerator)},
    ForceOverLife: {make: (n) => new ForceOverLife(n(2, 6), n(-4, 2), n(0, 1))},
    SpeedOverLife: {make: (n) => sped(n(0, 4))},
    SizeOverLife: {make: (n) => sized(n(1, 3))},
    'SizeOverLife, separate axes': {
        make: (n) => new SizeOverLife(new Vector3Function(n(1, 3), n(0, 1), n(2, 6))),
    },
    SizeBySpeed: {make: (n) => new SizeBySpeed(n(1, 3) as FunctionValueGenerator, speeds())},
    'SizeBySpeed, separate axes': {
        make: (n) => new SizeBySpeed(new Vector3Function(n(1, 3), n(0, 1), n(2, 6)), speeds()),
    },
    RotationOverLife: {make: (n) => new RotationOverLife(n(1, 4))},
    'RotationOverLife, mesh': {make: (n) => new RotationOverLife(n(1, 4)), mode: 'mesh'},
    RotationBySpeed: {make: (n) => new RotationBySpeed(n(1, 4), speeds())},
    'Rotation3DOverLife, axis and angle': {
        make: (n) => new Rotation3DOverLife(new AxisAngleGenerator(new Vector3(1, 1, 0), n(1, 4))),
        mode: 'mesh',
    },
    'Rotation3DOverLife, turns by Euler angles': {make: (n) => new Rotation3DOverLife(euler(n)), mode: 'mesh'},
    LimitSpeedOverLife: {make: (n) => new LimitSpeedOverLife(n(0.1, 0.5), 0.5)},
    'LimitSpeedOverLife, separate axes': {
        make: (n) => new LimitSpeedOverLife(new Vector3Function(n(0.1, 0.5), n(0, 0.2), n(0.2, 0.4)), 0.5),
    },
    OrbitOverLife: {make: (n) => new OrbitOverLife(n(1, 4), new Vector3(0, 1, 0))},
    VelocityOverLife: {
        make: (n) => new VelocityOverLife(n(1, 3), n(-1, 0), n(0, 2), n(0, 1), n(1, 2), n(-1, 0), 'world', n(0, 1)),
    },
    InheritVelocity: {make: (n) => new InheritVelocity(n(0, 1), 'current')},
    FrameOverLife: {make: (n) => new FrameOverLife(n(0, 8))},
    'FrameOverLife, start frame': {
        make: (n) => new FrameOverLife(new ConstantValue(0), {fps: 10, startFrame: n(0, 8) as ValueGenerator}),
    },
    CustomData: {make: (n) => new CustomData({custom1: {x: n(0, 1), y: n(2, 6), w: n(-1, 0)}})},
    WidthOverLength: {make: (n) => new WidthOverLength(n(1, 3) as FunctionValueGenerator), mode: 'trail'},
};

const MODES: Record<Mode, Partial<ParticleSystemParameters>> = {
    billboard: {},
    mesh: {renderMode: RenderMode.Mesh},
    trail: {renderMode: RenderMode.Trail},
};

/** Whether particles are born after the behavior joins, which gives its generators their slots. */
const BIRTHS: Record<string, (system: ParticleSystem) => void> = {
    'nothing born after': () => {},
    'more born after': (system) => system.emitParticles(2),
};

/** What a random behavior and the one in its middle do to the three particles it joins late. */
function expectMiddle(rolled: () => Behavior, middle: () => Behavior, mode: Mode, pass: string, births: string): void {
    const [actual, expected] = [rolled, middle].map((make) => {
        const system = playing(MODES[mode]);
        system.addBehavior(PASSES[pass](make()));
        steps(system, 1);
        BIRTHS[births](system);
        steps(system, 4);
        return state(system);
    });
    expect(actual.filter((value) => !Number.isFinite(value))).toEqual([]);
    expectClose(actual, expected);
}

const RUNS = Object.keys(PASSES).flatMap((pass) => Object.keys(BIRTHS).map((births) => [pass, births]));

describe.each(Object.keys(BEHAVIORS))('%s, joining a system that plays', (name) => {
    const {make, mode = 'billboard'} = BEHAVIORS[name];
    describe.each(Object.keys(NUMBERS))('with %s', (numbers) => {
        test.each(RUNS)('%s, %s: takes the middle of the range on the particles alive', (pass, births) => {
            const {random: rolled, middle} = NUMBERS[numbers];
            expectMiddle(
                () => make(rolled),
                () => make(middle),
                mode,
                pass,
                births
            );
        });
    });
});

const COLOR_BEHAVIORS: Record<string, [(color: FunctionColorGenerator) => Behavior, Mode]> = {
    ColorOverLife: [(color) => new ColorOverLife(color), 'billboard'],
    ColorBySpeed: [(color) => new ColorBySpeed(color, speeds()), 'billboard'],
    ColorOverLength: [(color) => new ColorOverLength(color), 'trail'],
};

describe.each(Object.keys(COLOR_BEHAVIORS))('%s, joining a system that plays', (name) => {
    const [make, mode] = COLOR_BEHAVIORS[name];
    describe.each(Object.keys(COLORS))('with %s', (colors) => {
        test.each(RUNS)('%s, %s: takes the middle colour on the particles alive', (pass, births) => {
            const [rolled, middle] = COLORS[colors].map((color) => () => make(color.clone() as FunctionColorGenerator));
            expectMiddle(rolled, middle, mode, pass, births);
        });
    });
});

describe('Rotation3DOverLife on a random rotation, joining a system that plays', () => {
    test.each(RUNS)('%s, %s: does not turn the particles alive', (pass, births) => {
        const system = playing({renderMode: RenderMode.Mesh});
        const before = system.particles.slice(0, 3).map((p) => (p.rotation as Quaternion).clone());
        system.addBehavior(PASSES[pass](new Rotation3DOverLife(new RandomQuatGenerator())));
        steps(system, 1);
        BIRTHS[births](system);
        steps(system, 4);
        before.forEach((rotation, i) =>
            expectClose((system.particles[i].rotation as Quaternion).toArray(), rotation.toArray())
        );
    });
});

describe('Rotation3DOverLife adding up angles, joining a system that plays', () => {
    test.each(RUNS)('%s, %s: turns the particles alive by the middle rates', (pass, births) => {
        expectMiddle(
            () => new Rotation3DOverLife(euler(NUMBERS.IntervalValue.random), {integration: 'angles'}),
            // The particles alive have no sums to add to, so they turn step by step.
            () => new Rotation3DOverLife(euler(NUMBERS.IntervalValue.middle), {integration: 'turn'}),
            'mesh',
            pass,
            births
        );
    });
});

describe('a random generator given to a behavior that already plays', () => {
    test.each(RUNS)('%s, %s: takes the middle of the range on the particles alive', (pass, births) => {
        const [actual, expected] = [new IntervalValue(1, 3), new ConstantValue(2)].map((size) => {
            const system = playing();
            const behavior = sized(new ConstantValue(1));
            system.addBehavior(PASSES[pass](behavior));
            steps(system, 2);
            behavior.size = size as Value as FunctionValueGenerator;
            steps(system, 1);
            BIRTHS[births](system);
            steps(system, 2);
            return state(system);
        });
        expectClose(actual, expected);
    });

    test.each(Object.keys(PASSES))('%s: Noise wobbles the particles alive by the middle amount', (pass) => {
        const [actual, expected] = [new IntervalValue(1, 3), new ConstantValue(2)].map((frequency) => {
            const noise = new Noise(new ConstantValue(1), new ConstantValue(1));
            const system = playing({behaviors: [PASSES[pass](noise)]});
            noise.frequency = frequency;
            steps(system, 3);
            return state(system);
        });
        expectClose(actual, expected);
    });

    test.each(Object.keys(PASSES))('%s: a randomized force keeps the middle on the particles alive', (pass) => {
        const force = (n: (a: number, b: number) => Value) =>
            new ForceOverLife(n(2, 6), n(-4, 2), n(0, 1), 'world', true);
        const {random: rolled, middle} = NUMBERS.IntervalValue;
        for (const births of Object.keys(BIRTHS)) {
            expectMiddle(
                () => force(rolled),
                () => force(middle),
                'billboard',
                pass,
                births
            );
        }
    });
});

describe('a particle born after a random behavior joined', () => {
    test.each(Object.keys(PASSES))('%s: is rolled as in a system that always had it', (pass) => {
        const system = playing();
        system.addBehavior(PASSES[pass](sized(new IntervalValue(1, 3))));
        steps(system, 1);
        system.emitParticles(20);
        steps(system, 1);
        const sizes = system.particles.slice(3, 23).map((p) => p.size.x);
        expect(new Set(sizes).size).toBeGreaterThan(15);
        expect(system.particles.slice(0, 3).map((p) => p.size.x)).toEqual([2, 2, 2]);
    });
});

describe('a seeded system whose behaviors change while it plays', () => {
    const run = (pass: string) => {
        const system = playing({emissionOverTime: new ConstantValue(60), looping: true, emissionBursts: []}, 3);
        const add = (behavior: Behavior, at: number) => system.behaviors.splice(at, 0, PASSES[pass](behavior));
        add(new SizeOverLife(new RandomBetweenCurves(line(1), line(3))), 0);
        steps(system, 2);
        add(new ColorOverLife(COLORS.RandomColorBetweenGradient[0].clone() as FunctionColorGenerator), 0);
        add(new ApplyForce(new Vector3(0, -1, 0), new IntervalValue(2, 6)), 1);
        steps(system, 5);
        system.behaviors.splice(0, 1);
        steps(system, 5);
        return state(system, system.particleNum);
    };

    test('replays the same, in every pass', () => {
        const compiled = run('compiled');
        expect(run('compiled')).toEqual(compiled);
        for (const pass of Object.keys(PASSES)) {
            expectClose(run(pass), compiled);
        }
    });

    test('rolls the particles born later as if the behavior had not joined', () => {
        // Two systems on the same seed, one given behaviors for the particles alive only. A second
        // burst follows, as a direct `emitParticles` does not draw from the seed.
        const burst = (time: number, count: number) => {
            return {time, count: new ConstantValue(count), cycle: 1, interval: 0, probability: 1};
        };
        const [without, joined] = [0, 1].map(() => playing({emissionBursts: [burst(0, 3), burst(0.1, 4)]}));
        const {random: rolled} = NUMBERS.RandomBetweenCurves;
        const behaviors = [sized(rolled(1, 3)), sped(new IntervalValue(1, 3))];
        for (const behavior of behaviors) joined.addBehavior(behavior);
        for (const system of [without, joined]) steps(system, 2);
        joined.behaviors.length = 0;
        for (const system of [without, joined]) steps(system, 5);
        const born = (system: ParticleSystem) =>
            system.particles.slice(3, system.particleNum).map((p) => p.position.toArray());
        expect(born(without)).toHaveLength(4);
        expect(born(joined)).toEqual(born(without));
    });
});

/** Rolls that show on their own: a size, a speed, a spin, a colour. */
const rolledBehaviors = () => ({
    size: sized(new IntervalValue(1, 3)),
    speed: new SpeedOverLife(new RandomBetweenCurves(line(1), line(5))),
    spin: new RotationOverLife(new IntervalValue(1, 9)),
    color: new ColorOverLife(COLORS.ColorRange[0].clone() as FunctionColorGenerator),
});

/** What the particles alive show of their rolls. */
const rolls = (system: ParticleSystem) =>
    system.particles.slice(0, 5).map((particle) => ({
        size: particle.size.x,
        speed: particle.speedModifier,
        spin: (particle as SpriteParticle).angularVelocity as number,
        color: particle.color.toArray(),
    }));

describe.each(Object.keys(PASSES))('a list of behaviors changed while it plays, %s', (pass) => {
    const start = () => {
        const own = rolledBehaviors();
        const behaviors = Object.values(own).map(PASSES[pass]);
        const system = playing({behaviors}, 5);
        const before = rolls(system);
        expect(new Set(before.map(({size}) => size)).size).toBe(5);
        return {system, own, before};
    };

    /** Three steps, with one born in the middle. */
    const goOn = (system: ParticleSystem) => {
        steps(system, 1);
        system.emitParticles(1);
        steps(system, 2);
        system.emitParticles(3);
        steps(system, 1);
    };

    test('one put in the middle leaves each particle its rolls', () => {
        const {system, before} = start();
        system.behaviors.splice(1, 0, PASSES[pass](new ForceOverLife(...threeRandom())));
        goOn(system);
        expect(rolls(system)).toEqual(before);
    });

    test('one put first leaves each particle its rolls', () => {
        const {system, before} = start();
        system.behaviors.unshift(PASSES[pass](new ApplyForce(new Vector3(0, 1, 0), new IntervalValue(1, 2))));
        goOn(system);
        expect(rolls(system)).toEqual(before);
    });

    test('one removed leaves each particle the rolls of the others', () => {
        const {system, before} = start();
        system.behaviors.splice(1, 1);
        goOn(system);
        const speed = expect.any(Number);
        expect(rolls(system)).toEqual(before.map((roll) => ({...roll, speed})));
    });

    test('put in another order, each keeps its rolls', () => {
        const {system, before} = start();
        system.behaviors = [...system.behaviors].reverse();
        goOn(system);
        expect(rolls(system)).toEqual(before);
    });

    test('put in and taken out between births, each keeps its rolls', () => {
        const {system, before} = start();
        const extra = PASSES[pass](new ForceOverLife(...threeRandom()));
        for (let i = 0; i < 3; i++) {
            system.behaviors.splice(i, 0, extra);
            goOn(system);
            expect(rolls(system)).toEqual(before);
            system.behaviors.splice(i, 1);
            goOn(system);
            expect(rolls(system)).toEqual(before);
        }
    });

    test('replaced by copies, each goes on with the rolls of the one it stands for', () => {
        const {system, before} = start();
        system.behaviors = system.behaviors.map((behavior) => PASSES[pass](behavior.clone()));
        // A copy claims its slots with the next birth. Until then it takes the middle.
        steps(system, 1);
        const middle = {size: 2, speed: 3, spin: 5, color: [0.5, 0.5, 0.75, 0.5]};
        rolls(system).forEach(({size, speed, spin, color}) => {
            expectClose([size, speed, spin, ...color], [middle.size, middle.speed, middle.spin, ...middle.color]);
        });
        goOn(system);
        expect(rolls(system)).toEqual(before);
    });

    test('a start value turned random leaves each particle its rolls', () => {
        const {system, before} = start();
        system.startSize = new IntervalValue(1, 1);
        system.startColor = new ColorRange(new Vector4(1, 1, 1, 1), new Vector4(1, 1, 1, 1));
        goOn(system);
        expect(rolls(system)).toEqual(before);
        system.startSize = new ConstantValue(1);
        goOn(system);
        expect(rolls(system)).toEqual(before);
    });

    test('a setting turned random leaves each particle the rolls of the other behaviors', () => {
        const {system, own, before} = start();
        const [x, y, z] = [new ConstantValue(1), new ConstantValue(1), new ConstantValue(1)];
        const force = new ForceOverLife(x, y, z);
        system.behaviors.unshift(PASSES[pass](force));
        goOn(system);
        force.y = new IntervalValue(1, 2);
        goOn(system);
        expect(rolls(system)).toEqual(before);
        own.size.size = new ConstantValue(1) as Value as FunctionValueGenerator;
        goOn(system);
        expect(rolls(system)).toEqual(before.map((roll) => ({...roll, size: 1})));
    });

    test('a setting turned random starts from the middle, and leaves the rolls of those beside it', () => {
        const [, y, z] = threeRandom();
        const size3 = new Vector3Function(new ConstantValue(1), y, z);
        const system = playing(
            {behaviors: [new SizeOverLife(size3), sped(new IntervalValue(1, 3))].map(PASSES[pass])},
            5
        );
        const show = () => system.particles.slice(0, 5).map((p) => [...p.size.toArray(), p.speedModifier]);
        const before = show();
        size3.x = new IntervalValue(1, 3);
        goOn(system);
        expect(show()).toEqual(before.map(([, ...rest]) => [2, ...rest]));
        size3.x = new ConstantValue(1);
        goOn(system);
        expect(show()).toEqual(before);
    });

    test('a range put back after a birth without it gives the middle', () => {
        const {system, own, before} = start();
        const {size} = own.size;
        own.size.size = new ConstantValue(1) as Value as FunctionValueGenerator;
        goOn(system);
        own.size.size = size;
        steps(system, 3);
        const middle = before.map((roll) => ({...roll, size: 2}));
        expect(rolls(system)).toEqual(middle);
        goOn(system);
        expect(rolls(system)).toEqual(middle);
    });

    test('one taken out for an emission alone leaves the others their rolls', () => {
        const force = PASSES[pass](new ForceOverLife(...threeRandom(), 'world', true));
        const behaviors = [force, ...Object.values(rolledBehaviors()).map(PASSES[pass])];
        const system = playing({behaviors}, 5);
        const before = rolls(system);
        system.behaviors = behaviors.slice(1);
        system.emitParticles(1);
        system.behaviors = behaviors;
        steps(system, 3);
        expect(rolls(system)).toEqual(before);
        // One that only reads gives the middle.
        system.behaviors = behaviors.slice(2);
        system.emitParticles(1);
        system.behaviors = behaviors;
        steps(system, 3);
        const middle = before.map((roll) => ({...roll, size: 2}));
        expect(rolls(system)).toEqual(middle);
        goOn(system);
        expect(rolls(system)).toEqual(middle);
    });

    test('one taken out within a step, with an emission there, leaves the others their rolls', () => {
        const force = PASSES[pass](new ForceOverLife(...threeRandom(), 'world', true));
        const own = Object.values(rolledBehaviors()).map(PASSES[pass]);
        let ends = false;
        const phase = Object.assign(new ApplyForce(new Vector3(0, 1, 0), new ConstantValue(0)), {
            frameUpdate: () => {
                if (ends) {
                    ends = false;
                    system.behaviors = system.behaviors.filter((behavior) => behavior !== force);
                    system.emitParticles(1);
                }
            },
        }) as Behavior;
        const system: ParticleSystem = playing({behaviors: [phase, force, ...own]}, 5);
        const before = rolls(system);
        ends = true;
        steps(system, 3);
        expect(system.particleNum).toBe(6);
        expect(rolls(system)).toEqual(before);
    });

    test('a particle moved to another row takes its rolls with it', () => {
        const {system, before} = start();
        const survivor = system.particles[4];
        system.particles[1].age = system.particles[1].life;
        system.behaviors.splice(1, 0, PASSES[pass](new ForceOverLife(...threeRandom())));
        goOn(system);
        expect(system.particles[1]).toBe(survivor);
        expect(rolls(system)[1]).toEqual(before[4]);
    });

    test('a full ring buffer, which replaces particles in place, leaves the others their rolls', () => {
        const own = rolledBehaviors();
        const system = playing(
            {behaviors: Object.values(own).map(PASSES[pass]), maxParticles: 5, ringBufferMode: 'pauseUntilReplaced'},
            5
        );
        const before = rolls(system);
        system.behaviors.splice(1, 0, PASSES[pass](new ForceOverLife(...threeRandom())));
        system.emitParticles(2);
        steps(system, 2);
        expect(rolls(system).slice(2)).toEqual(before.slice(2));
        // The two in place of the oldest are born with every roll of their own.
        for (const {memory} of system.particles.slice(0, 2)) {
            expect(memory).toHaveLength(7);
            expect([...memory].every((roll) => typeof roll === 'number')).toBe(true);
        }
    });

    test('Rotation3DOverLife goes on from the angles it added up', () => {
        const spin = () => new Rotation3DOverLife(euler(NUMBERS.IntervalValue.random), {integration: 'angles'});
        const [untouched, changed] = [0, 1].map(() =>
            playing({behaviors: [PASSES[pass](spin())], renderMode: RenderMode.Mesh})
        );
        changed.behaviors.unshift(PASSES[pass](sized(new IntervalValue(1, 3))));
        for (const system of [untouched, changed]) goOn(system);
        const turned = (system: ParticleSystem) =>
            system.particles.slice(0, 3).flatMap((p) => (p.rotation as Quaternion).toArray());
        expect(turned(changed)).toEqual(turned(untouched));
    });

    test('a randomized force put back after a birth without it leaves the others their rolls', () => {
        const {system, before} = start();
        const force = PASSES[pass](new ForceOverLife(...threeRandom(), 'world', true));
        system.behaviors.unshift(force);
        goOn(system);
        system.behaviors.shift();
        goOn(system);
        // The slots it rolled in are the others' now, and it rolls every step.
        system.behaviors.push(force);
        steps(system, 3);
        expect(rolls(system)).toEqual(before);
        goOn(system);
        expect(rolls(system)).toEqual(before);
    });

    test('a component put back into a randomized force after a birth without it leaves the others their rolls', () => {
        const {system, before} = start();
        const force = new ForceOverLife(...threeRandom(), 'world', true);
        const {z} = force;
        system.behaviors.unshift(PASSES[pass](force));
        goOn(system);
        force.z = new ConstantValue(1);
        goOn(system);
        force.z = z;
        steps(system, 3);
        expect(rolls(system)).toEqual(before);
        goOn(system);
        expect(rolls(system)).toEqual(before);
    });

    describe('Rotation3DOverLife', () => {
        const meshes = (rotation: Rotation3DOverLife) => {
            const own = [new SizeOverLife(new Vector3Function(...threeRandom())), sped(new IntervalValue(1, 3))];
            const behaviors = [rotation, ...own].map(PASSES[pass]);
            const system = playing({behaviors, renderMode: RenderMode.Mesh}, 5);
            const show = () => system.particles.slice(0, 5).map((p) => [...p.size.toArray(), p.speedModifier]);
            const turned = () => system.particles.slice(0, 5).map((p) => (p.rotation as Quaternion).clone());
            return {system, show, turned};
        };
        const oneRandom = () => new EulerGenerator(new IntervalValue(1, 2), new ConstantValue(1), new ConstantValue(1));

        test('put back after a birth without it leaves the others their rolls', () => {
            const rotation = new Rotation3DOverLife(oneRandom(), {integration: 'angles'});
            const {system, show} = meshes(rotation);
            const before = show();
            system.behaviors.shift();
            goOn(system);
            system.behaviors.push(rotation);
            steps(system, 3);
            expect(show()).toEqual(before);
            goOn(system);
            expect(show()).toEqual(before);
        });

        test('put back to adding up angles after a birth that turned leaves the others their rolls', () => {
            const rotation = new Rotation3DOverLife(oneRandom(), {integration: 'angles'});
            const {system, show} = meshes(rotation);
            const before = show();
            rotation.integration = 'turn';
            goOn(system);
            rotation.integration = 'angles';
            steps(system, 3);
            expect(show()).toEqual(before);
            goOn(system);
            expect(show()).toEqual(before);
        });

        test('leaves the others their rolls once the system draws no meshes any more', () => {
            const rotation = new Rotation3DOverLife(oneRandom(), {integration: 'angles'});
            const {system, show, turned} = meshes(rotation);
            const before = show();
            system.renderMode = RenderMode.BillBoard;
            goOn(system);
            expect(show()).toEqual(before);
            // One born meanwhile has no turn to go on with, back among meshes.
            system.renderMode = RenderMode.Mesh;
            const last = turned();
            goOn(system);
            expect(show()).toEqual(before);
            turned().forEach((now, i) => expect(now.angleTo(last[i])).toBeGreaterThan(0));
        });

        test('takes nothing it kept for another kind of turn, though it took as many slots', () => {
            // A roll and three angles, or the four numbers of a rotation.
            const rotation = new Rotation3DOverLife(oneRandom(), {integration: 'angles'});
            const {system, turned} = meshes(rotation);
            steps(system, 20);
            rotation.angularVelocity = new RandomQuatGenerator();
            let before = turned();
            system.emitParticles(1);
            steps(system, 1);
            // No turn, the middle of all.
            turned().forEach((now, i) => expect(now.angleTo(before[i])).toBeLessThan(1e-3));
            rotation.angularVelocity = oneRandom();
            before = turned();
            system.emitParticles(1);
            steps(system, 1);
            turned().forEach((now, i) => {
                expect(now.angleTo(before[i])).toBeGreaterThan(0);
                expect(now.angleTo(before[i])).toBeLessThan(0.08);
            });
        });
    });

    test('FrameOverLife keeps each particle on its row', () => {
        const rows = () => new FrameOverLife(new ConstantValue(0), {rowLength: 4, rowCount: 8, randomRow: true});
        const system = playing({behaviors: [PASSES[pass](rows())]}, 5);
        const before = system.particles.slice(0, 5).map((p) => p.uvTile);
        expect(new Set(before).size).toBeGreaterThan(1);
        system.behaviors.unshift(PASSES[pass](sized(new IntervalValue(1, 3))));
        goOn(system);
        expect(system.particles.slice(0, 5).map((p) => p.uvTile)).toEqual(before);
    });
});

const threeRandom = (): [Value, Value, Value] => [
    new IntervalValue(0, 1),
    new IntervalValue(0, 1),
    new IntervalValue(0, 1),
];

describe('the only random behavior of a system', () => {
    test('goes on when one of its settings stops being random', () => {
        const size3 = new Vector3Function(...threeRandom());
        const system = playing({behaviors: [new SizeOverLife(size3)]});
        const sizes = system.particles.slice(0, 3).map((p) => p.size.toArray());
        size3.x = new ConstantValue(1);
        steps(system, 1);
        system.emitParticles(1);
        steps(system, 1);
        const after = system.particles.slice(0, 3).map((p) => p.size.toArray());
        expect(after).toEqual(sizes.map(([, y, z]) => [1, y, z]));

        // A turn by angles goes on from where it was, rather than jump to sums read a slot aside.
        const rates = new EulerGenerator(new IntervalValue(1, 2), new ConstantValue(1), new ConstantValue(1), 'YXZ');
        const spin = new Rotation3DOverLife(rates, {integration: 'angles'});
        const turning = playing({behaviors: [spin], renderMode: RenderMode.Mesh});
        steps(turning, 20);
        rates.angleX = new ConstantValue(1.5);
        const before = turning.particles.slice(0, 3).map((p) => (p.rotation as Quaternion).clone());
        turning.emitParticles(1);
        steps(turning, 1);
        before.forEach((rotation, i) => {
            const turn = rotation.angleTo(turning.particles[i].rotation as Quaternion);
            expect(turn).toBeGreaterThan(0);
            expect(turn).toBeLessThan(0.08);
        });
    });
});

describe('a custom behavior that keeps its own slot', () => {
    /** Tags each particle at birth with a number and an object, in the slots it claims. */
    class Tag implements Behavior {
        type = 'my.Tag';
        slot = -1;
        initialize(particle: Particle): void {
            const memory = particle.memory as unknown[];
            this.slot = memory.length;
            memory.push(random(), {serial: particle.serial});
        }
        read(particle: Particle): unknown[] {
            return (particle.memory as unknown[]).slice(this.slot, this.slot + 2);
        }
        update(): void {}
        frameUpdate(): void {}
        reset(): void {}
        toJSON() {
            return {type: this.type};
        }
        clone(): Behavior {
            return new Tag();
        }
    }

    test('reads what it put there however the list changes', () => {
        const tag = new Tag();
        const system = playing({behaviors: [sized(new IntervalValue(1, 3)), tag]});
        const before = system.particles.slice(0, 3).map((p) => tag.read(p));
        const extra = new ForceOverLife(...threeRandom());
        system.behaviors.unshift(extra);
        system.emitParticles(1);
        expect(system.particles.slice(0, 3).map((p) => tag.read(p))).toEqual(before);
        system.behaviors.splice(0, 2);
        system.emitParticles(1);
        expect(system.particles.slice(0, 3).map((p) => tag.read(p))).toEqual(before);
        const memories: GeneratorMemory[] = system.particles.slice(0, 5).map((p) => p.memory);
        expect(memories.map((memory) => memory.length)).toEqual([2, 2, 2, 2, 2]);
    });

    /** Claims a number of slots of its own choice for each particle, and reads them from the last one's. */
    class Varying extends Tag {
        constructor(private readonly slots: (particle: Particle, birth: number) => number) {
            super();
        }
        births = 0;
        initialize(particle: Particle): void {
            this.slot = particle.memory.length;
            const slots = this.slots(particle, this.births++);
            for (let i = 0; i < slots; i++) particle.memory.push(100 + i);
        }
    }

    test.each([0, 1])('takes its rolls along to another system, from %i slots after the first', (ahead) => {
        const size = sized(new IntervalValue(1, 3));
        const from = playing({behaviors: [...(ahead ? [sped(new IntervalValue(1, 3))] : []), size]});
        const to = playing({behaviors: []});
        const show = (system: ParticleSystem, first: number) => {
            steps(system, 1);
            return system.particles.slice(first, first + 3).map((p) => p.size.x);
        };
        const rolled = show(from, 0);
        from.behaviors.pop();
        to.behaviors.push(size);
        to.emitParticles(3);
        const before = show(to, 3);
        expect(new Set(before).size).toBe(3);
        from.emitParticles(1);
        expect(show(to, 3)).toEqual(before);
        // And back, where nothing is born until it is there again.
        to.behaviors.pop();
        from.behaviors.push(size);
        from.emitParticles(3);
        const back = show(from, 4);
        expect(new Set(back).size).toBe(3);
        to.emitParticles(1);
        expect(show(from, 4)).toEqual(back);
        expect(show(from, 0)).toEqual([2, 2, 2]);
        expect(rolled).not.toContain(2);
    });

    test('keeps the turns it added up as it is moved to another system', () => {
        const angles = new EulerGenerator(new IntervalValue(1, 2), new ConstantValue(1), new ConstantValue(1));
        const rotation = new Rotation3DOverLife(angles, {integration: 'angles'});
        const from = playing({behaviors: [rotation], renderMode: RenderMode.Mesh});
        const to = playing({behaviors: [], renderMode: RenderMode.Mesh});
        from.behaviors.pop();
        to.behaviors.push(rotation);
        to.emitParticles(3);
        const turned = () => to.particles.slice(3, 6).map((p) => (p.rotation as Quaternion).clone());
        steps(to, 10);
        from.emitParticles(1);
        for (let i = 0; i < 40; i++) {
            const last = turned();
            if (i === 30) to.emitParticles(1);
            steps(to, 1);
            for (const [k, now] of turned().entries()) expect(now.angleTo(last[k])).toBeLessThan(0.2);
        }
    });

    test('may claim it for some particles alone, as the last of the list', () => {
        const marked = new Varying((_particle, birth) => (birth < 2 ? 1 : 0));
        const system = playing({behaviors: [sized(new IntervalValue(1, 3)), marked]});
        const marks = () => system.particles.slice(0, 3).map((p) => p.memory[marked.slot]);
        expect(marks()).toEqual([100, 100, undefined]);
        system.emitParticles(1);
        expect(marks()).toEqual([100, 100, undefined]);
        // What it left is nobody's: a behavior put after it does not take it for its own roll.
        system.behaviors.push(sped(new IntervalValue(1, 3)));
        system.emitParticles(1);
        steps(system, 1);
        expect(system.particles.slice(0, 4).map((p) => p.speedModifier)).toEqual([2, 2, 2, 2]);
    });

    test('may claim one more for some particles, as the last of the list', () => {
        const varying = new Varying((_particle, birth) => 1 + (birth % 2));
        const system = playing({behaviors: [sized(new IntervalValue(1, 3)), varying]}, 4);
        for (let i = 0; i < 3; i++) system.emitParticles(1);
        const held = () => system.particles.slice(0, 7).map((p) => varying.read(p));
        const claimed = [[100], [100, 101], [100], [100, 101], [100], [100, 101], [100]];
        expect(held()).toEqual(claimed);
        // Moved, too, by a birth that claims the fewer.
        varying.births = 0;
        system.behaviors.unshift(new ForceOverLife(...threeRandom()));
        system.emitParticles(1);
        expect(held()).toEqual(claimed);
    });

    test('rolls a range it reads during a birth without having started it', () => {
        const read: number[] = [];
        const reader = Object.assign(new Tag(), {
            initialize: (particle: Particle) => read.push(new IntervalValue(0, 1).genValue(particle.memory)),
        }) as Behavior;
        playing({behaviors: [reader]}, 5);
        expect(new Set(read).size).toBe(5);
    });

    test('may add a behavior while a particle is born, which the next one starts with', () => {
        const added = new RotationOverLife(new IntervalValue(1, 9));
        let adds = false;
        const adding = Object.assign(new Tag(), {
            initialize: () => {
                if (adds) system.addBehavior(added);
                adds = false;
            },
        }) as Behavior;
        const system: ParticleSystem = playing({behaviors: [sized(new IntervalValue(1, 3)), adding]});
        const sizes = () => system.particles.slice(0, 3).map(({size}) => size.x);
        const before = sizes();
        expect(new Set(before).size).toBe(3);
        adds = true;
        for (let i = 0; i < 2; i++) {
            system.emitParticles(1);
            steps(system, 1);
            expect(sizes()).toEqual(before);
        }
        const turns = system.particles.slice(0, 5).map((p) => (p as SpriteParticle).angularVelocity);
        expect(turns.slice(0, 4)).toEqual([5, 5, 5, 5]);
        expect(turns[4]).not.toBe(5);
    });

    test('may put a behavior ahead of the others while a particle is born', () => {
        const added = new RotationOverLife(new IntervalValue(1, 9));
        let adds = false;
        const adding = Object.assign(new Tag(), {
            initialize: () => {
                if (adds) system.behaviors.unshift(added);
                adds = false;
            },
        }) as Behavior;
        const own = [sized(new IntervalValue(1, 3)), adding, sped(new IntervalValue(1, 3))];
        const system: ParticleSystem = playing({behaviors: own});
        const show = (from: number, to: number) =>
            system.particles.slice(from, to).map(({size, speedModifier}) => [size.x, speedModifier]);
        const before = show(0, 3);
        adds = true;
        for (let i = 0; i < 2; i++) {
            system.emitParticles(1);
            steps(system, 1);
            expect(show(0, 3)).toEqual(before);
        }
        // Those born then and after are rolled for each that was in the list as they were born.
        expect(new Set(show(0, 5).flat()).size).toBe(10);
        const turns = system.particles.slice(0, 5).map((p) => (p as SpriteParticle).angularVelocity);
        expect(turns.slice(0, 4)).toEqual([5, 5, 5, 5]);
        expect(turns[4]).not.toBe(5);
    });

    test('may put a behavior ahead of the others while a particle is born, then emit from its own system', () => {
        const added = new RotationOverLife(new IntervalValue(1, 9));
        let extra = 0;
        const nesting = Object.assign(new Tag(), {
            initialize: () => {
                if (extra > 0) {
                    extra--;
                    system.behaviors.unshift(added);
                    system.emitParticles(1);
                }
            },
        }) as Behavior;
        const system: ParticleSystem = playing({behaviors: [sized(new IntervalValue(1, 3)), nesting]});
        const sizes = () => system.particles.slice(0, system.particleNum).map(({size}) => size.x);
        const before = sizes();
        extra = 1;
        system.emitParticles(1);
        steps(system, 1);
        const after = sizes();
        expect(after.slice(0, 3)).toEqual(before);
        expect(after).toHaveLength(5);
        expect(new Set(after).size).toBe(5);
        expect(after).not.toContain(2);
        // The one born within the other has the behavior put there, and keeps what that rolled for it.
        const turns = () => system.particles.slice(0, 5).map((p) => (p as SpriteParticle).angularVelocity);
        const [turn] = turns().slice(4);
        expect(turn).not.toBe(5);
        expect(turns()).toEqual([5, 5, 5, 5, turn]);
        system.emitParticles(1);
        steps(system, 1);
        expect(turns()).toEqual([5, 5, 5, 5, turn]);
    });

    test('may emit from its own system while a particle is born, up to the most there may be', () => {
        let emits = false;
        const seen: number[] = [];
        const nesting = Object.assign(new Tag(), {
            initialize: () => {
                if (emits) {
                    emits = false;
                    system.emitParticles(4, {startSize: 7});
                    seen.push(system.particleNum);
                }
            },
        }) as Behavior;
        const system: ParticleSystem = playing({behaviors: [nesting], maxParticles: 6});
        const sizes = () => system.particles.slice(0, system.particleNum).map((p) => p.startSize.x);
        emits = true;
        system.emitParticles(3);
        // Born at once, in the room the emission has left, which has the less of it.
        expect(seen).toEqual([6]);
        expect(sizes()).toEqual([1, 1, 1, 1, 7, 7]);
        system.maxParticles = 9;
        emits = true;
        system.emitParticles(1);
        system.emitParticles(5);
        expect(sizes()).toEqual([1, 1, 1, 1, 7, 7, 1, 7, 7]);
        // And by the limit as it is by then.
        const raising = Object.assign(new Tag(), {
            initialize: () => {
                if (raised.maxParticles === 4) {
                    raised.maxParticles = 100;
                    raised.emitParticles(20);
                }
            },
        }) as Behavior;
        const raised: ParticleSystem = playing({behaviors: [raising], maxParticles: 4}, 0);
        raised.emitParticles(4);
        expect(raised.particleNum).toBe(24);
    });

    test.each(['behavior', 'shape'])(
        'may be born in place of the one its own birth is within, as a %s emits into a small ring buffer',
        (from) => {
            let busy = true;
            const emits = () => {
                if (busy) return;
                busy = true;
                system.emitParticles(3);
                busy = false;
            };
            const after = new IntervalValue(1, 3);
            const companion = Object.assign(new Tag(), {
                initialize: (particle: Particle) => {
                    if (from === 'behavior') emits();
                    after.startGen(particle.memory);
                },
            }) as Behavior;
            class Emitting extends SphereEmitter {
                override initialize(particle: Particle, state: EmissionState): void {
                    super.initialize(particle, state);
                    if (from === 'shape') emits();
                }
            }
            const system: ParticleSystem = playing(
                {
                    behaviors: [sized(new IntervalValue(1, 3)), companion, sped(new IntervalValue(1, 3))],
                    startSize: new IntervalValue(1, 1),
                    shape: new Emitting({radius: 1}),
                    maxParticles: 3,
                    ringBufferMode: 'pauseUntilReplaced',
                },
                3
            );
            busy = false;
            const show = () => {
                steps(system, 1);
                return system.particles.slice(0, 3).map((p) => [p.size.x, p.speedModifier, after.genValue(p.memory)]);
            };
            for (let i = 0; i < 50; i++) {
                system.emitParticles(1);
                expect(system.particles.slice(0, 3).map(({memory}) => memory.length)).toEqual([4, 4, 4]);
                const shown = show();
                expect(new Set(shown.flat()).size).toBe(9);
                expect(shown.flat()).not.toContain(2);
            }
            // One that joins is not given what is another's.
            const before = show();
            busy = true;
            const spin = new RotationOverLife(new IntervalValue(1, 9));
            system.behaviors.unshift(spin);
            system.emitParticles(1);
            expect(show().filter((shown) => before.some((old) => String(old) === String(shown)))).toHaveLength(2);
            const turns = system.particles.slice(0, 3).map((p) => (p as SpriteParticle).angularVelocity);
            expect(turns.filter((turn) => turn === 5)).toHaveLength(2);
        }
    );

    test('leaves a slot it claims for others alone empty on a particle, around the birth of another too', () => {
        const [base, mark] = [new IntervalValue(1, 3), new IntervalValue(1, 3)];
        let births = 0;
        const varying = Object.assign(new Tag(), {
            initialize: (particle: Particle) => {
                base.startGen(particle.memory);
                if (births++ % 2) mark.startGen(particle.memory);
            },
        }) as Behavior;
        const nesting = Object.assign(new Tag(), {
            initialize: () => {
                if (births === 1) system.emitParticles(1);
            },
        }) as Behavior;
        const system: ParticleSystem = playing({behaviors: []}, 0);
        system.behaviors.push(varying, sized(new IntervalValue(1, 3)), nesting);
        system.emitParticles(1);
        const alive = system.particles.slice(0, 2);
        expect(alive.map(({memory}) => memory[1] === undefined)).toEqual([true, false]);
        expect(mark.genValue(alive[0].memory)).toBe(2);
        steps(system, 1);
        expect(new Set(alive.flatMap((p) => [base.genValue(p.memory), p.size.x])).size).toBe(4);
    });

    test('may hand a behavior to another system while a particle is born', () => {
        for (const played of [0, 3]) {
            const speed = sped(new IntervalValue(1, 3));
            const to = playing({behaviors: [sized(new IntervalValue(1, 3))]}, 0);
            let hands = false;
            const handing = Object.assign(new Tag(), {
                initialize: () => {
                    if (hands) {
                        hands = false;
                        from.behaviors.shift();
                        to.behaviors.push(speed);
                        to.emitParticles(3);
                    }
                },
            }) as Behavior;
            const from: ParticleSystem = playing({behaviors: [speed, handing]}, played);
            hands = true;
            from.emitParticles(1);
            const show = () => {
                steps(to, 1);
                return to.particles.slice(0, 3).map((p) => [p.size.x, p.speedModifier]);
            };
            const before = show();
            expect(new Set(before.flat()).size).toBe(6);
            expect(before.flat()).not.toContain(2);
            from.emitParticles(1);
            expect(show()).toEqual(before);
        }
    });

    test('keeps what a generator of its own put on the particles alive before the first birth with it', () => {
        // Takes the slot after what there is when it is read first, and rolls where it finds nothing.
        class Lazy implements ValueGenerator {
            readonly type = 'value';
            slot = -1;
            startGen(memory: GeneratorMemory): void {
                this.slot = memory.length;
                memory.push(random());
            }
            genValue(memory: GeneratorMemory): number {
                if (this.slot === -1) this.slot = memory.length;
                return 1 + 2 * (memory[this.slot] ??= random());
            }
            toJSON(): never {
                throw new Error('not written');
            }
            clone(): Lazy {
                return new Lazy();
            }
        }
        const last = sized(new ConstantValue(1));
        const system = playing({behaviors: [sped(new IntervalValue(1, 3)), last]});
        const show = () => {
            steps(system, 1);
            return system.particles.slice(0, 3).map((p) => [p.size.x, p.speedModifier]);
        };
        last.size = new Lazy() as Value as FunctionValueGenerator;
        const before = show();
        expect(new Set(before.flat()).size).toBe(6);
        system.emitParticles(1);
        expect(show()).toEqual(before);
    });

    /** A generator of an application, which keeps its roll in a slot by itself. */
    class Peaked implements ValueGenerator {
        readonly type = 'value';
        slot = -1;
        startGen(memory: GeneratorMemory): void {
            this.slot = memory.length;
            memory.push((random() + random()) / 2);
        }
        genValue(memory: GeneratorMemory): number {
            return 1 + 2 * (memory[this.slot] ?? 0.5);
        }
        toJSON(): never {
            throw new Error('not written');
        }
        clone(): Peaked {
            return new Peaked();
        }
    }

    test.each([
        ['is taken out', (system: ParticleSystem) => system.behaviors.pop()],
        [
            'is random no more',
            (system: ParticleSystem) =>
                ((system.behaviors[1] as RotationOverLife).angularVelocity = new ConstantValue(1)),
        ],
    ])('is not given what the last one had rolled, which %s before it joins', (_name, edit) => {
        for (const alone of [true, false]) {
            const random = sized(new IntervalValue(1, 3));
            const system = playing({behaviors: [random, new RotationOverLife(new IntervalValue(1, 9))]});
            const sizes = () => system.particles.slice(0, 3).map(({size}) => size.x);
            const before = sizes();
            edit(system);
            system.emitParticles(1);
            let slot = -1;
            const orbiting = Object.assign(new Tag(), {
                initialize: ({memory}: Particle) => {
                    slot = memory.length;
                    (memory as unknown[]).push({axis: 1});
                },
            }) as Behavior;
            const speed = sped(new Peaked());
            if (!alone) system.behaviors.push(new FrameOverLife(new IntervalValue(1, 3) as never));
            system.behaviors.push(orbiting, speed);
            system.emitParticles(1);
            steps(system, 1);
            const held = system.particles.slice(0, 5).map(({memory}) => (memory as unknown[])[slot]);
            expect(held).toEqual([undefined, undefined, undefined, undefined, {axis: 1}]);
            expect(system.particles.slice(0, 4).map((p) => p.speedModifier)).toEqual([2, 2, 2, 2]);
            expect(sizes()).toEqual(before);
        }
    });

    test('leaves the rolls of the others alone as ranges it took the place of are back', () => {
        const range = () => new IntervalValue(1, 3);
        const three = () => new Vector3Function(range(), range(), range());
        const [sizes, speed] = [three(), sped(range())];
        const size = new SizeOverLife(sizes);
        const system = playing({behaviors: [size, speed]});
        const show = (p: Particle) => [p.size.x, p.size.y, p.size.z];
        const before = system.particles.slice(0, 3).map(show);
        size.size = new Peaked() as Value as FunctionValueGenerator;
        system.emitParticles(1);
        size.size = sizes;
        steps(system, 1);
        // Their own again, or the middle.
        system.particles
            .slice(0, 3)
            .forEach((p, i) => show(p).forEach((value, axis) => expect([before[i][axis], 2]).toContain(value)));

        // One that writes to its slots as well as it reads them.
        const euler = new EulerGenerator(range(), range(), range());
        const turn = new Rotation3DOverLife(euler, {integration: 'angles'});
        const turning = playing({
            renderMode: RenderMode.Mesh,
            behaviors: [turn, sped(range()), new SizeOverLife(three())],
        });
        const others = () => turning.particles.slice(0, 3).map((p) => [p.speedModifier, ...show(p)]);
        const own = others();
        turn.angularVelocity = new AxisAngleGenerator(new Vector3(0, 1, 0), new Peaked());
        turning.emitParticles(1);
        turn.angularVelocity = euler;
        steps(turning, 60);
        turning.emitParticles(1);
        steps(turning, 1);
        expect(others()).toEqual(own);
    });

    test('may keep itself from going on for ever by a flag as it emits, and set what it emits', () => {
        for (const maxParticles of [undefined, 50]) {
            let busy = false;
            const companion = Object.assign(new Tag(), {
                initialize: () => {
                    if (busy) return;
                    busy = true;
                    const {startSize} = system;
                    system.startSize = new ConstantValue(0.25);
                    system.emitParticles(1);
                    system.startSize = startSize;
                    busy = false;
                },
            }) as Behavior;
            const system: ParticleSystem = playing({behaviors: [], maxParticles});
            system.behaviors.push(companion);
            system.emitParticles(3);
            expect(system.particles.slice(3, system.particleNum).map((p) => p.startSize.x)).toEqual([
                1, 0.25, 1, 0.25, 1, 0.25,
            ]);
        }
    });

    test('may take back what it emitted, or fail, and leaves nothing for later', () => {
        let act: (() => void) | undefined;
        const acting = Object.assign(new Tag(), {
            initialize: () => {
                const now = act;
                act = undefined;
                if (now !== undefined) {
                    system.emitParticles(5, {startSize: 9});
                    now();
                }
            },
        }) as Behavior;
        const system: ParticleSystem = playing({
            behaviors: [sized(new IntervalValue(1, 3)), acting, sped(new IntervalValue(1, 3))],
        });
        const replayed = () => {
            system.restart();
            steps(system, 2);
            const born = system.particles.slice(0, system.particleNum);
            expect(born.map((p) => p.startSize.x)).toEqual([1, 1, 1]);
            expect(new Set(born.flatMap((p) => [p.size.x, p.speedModifier])).size).toBe(6);
        };
        for (const taken of ['clear', 'stop', 'restart'] as const) {
            act = () => system[taken]();
            system.emitParticles(1);
            expect(system.particleNum).toBe(0);
            replayed();
        }
        act = () => {
            throw new Error('no');
        };
        system.behaviors.unshift(new ForceOverLife(...threeRandom()));
        expect(() => system.emitParticles(1)).toThrow('no');
        replayed();
    });

    test('may run an emission of its own system while a particle is born, as a sub emitter would', () => {
        let runs = false;
        const state: EmissionState = {
            isBursting: false,
            burstParticleIndex: 0,
            burstParticleCount: 0,
            burstIndex: 0,
            burstWaveIndex: 0,
            time: 0.5,
            waitEmiting: 2,
            travelDistance: 0,
        };
        const nesting = Object.assign(new Tag(), {
            initialize: () => {
                if (runs) {
                    runs = false;
                    system.emit(STEP, state, system.emitter.matrixWorld);
                }
            },
        }) as Behavior;
        const system: ParticleSystem = playing({
            behaviors: [sized(new IntervalValue(1, 3)), nesting, sped(new IntervalValue(1, 3))],
        });
        const show = () => system.particles.slice(0, system.particleNum).map((p) => [p.size.x, p.speedModifier]);
        const goesOn = () => {
            const before = show();
            const {particleNum} = system;
            runs = true;
            state.waitEmiting = 2;
            system.emitParticles(1);
            steps(system, 1);
            const after = show();
            expect(after.slice(0, particleNum)).toEqual(before);
            expect(after.length).toBeGreaterThan(particleNum + 1);
            expect(new Set(after.flat()).size).toBe(after.length * 2);
            expect(after.flat()).not.toContain(2);
        };
        goesOn();
        // Within the first birth after a change of the list, too.
        system.behaviors.unshift(new RotationOverLife(new IntervalValue(1, 9)));
        goesOn();
        const turns = system.particles.slice(0, system.particleNum).map((p) => (p as SpriteParticle).angularVelocity);
        const turning = turns.filter((turn) => turn !== 5);
        expect(turning.length).toBeGreaterThan(1);
        expect(turns.indexOf(turning[0])).toBe(turns.length - turning.length);
        // And within the first of all.
        runs = true;
        state.waitEmiting = 2;
        const fresh = [sized(new IntervalValue(1, 3)), nesting, sped(new IntervalValue(1, 3))];
        const first: ParticleSystem = playing({behaviors: []}, 0);
        const own = Object.assign(new Tag(), {
            initialize: () => {
                if (runs) {
                    runs = false;
                    first.emit(STEP, state, first.emitter.matrixWorld);
                }
            },
        }) as Behavior;
        first.behaviors.push(fresh[0], own, fresh[2]);
        first.emitParticles(1);
        steps(first, 1);
        const rolled = first.particles.slice(0, first.particleNum).flatMap((p) => [p.size.x, p.speedModifier]);
        expect(first.particleNum).toBeGreaterThan(1);
        expect(new Set(rolled).size).toBe(first.particleNum * 2);
        expect(rolled).not.toContain(2);
    });

    test('may claim more for the one it emits then', () => {
        let births = 0;
        const nesting = Object.assign(new Tag(), {
            initialize: () => {
                if (++births === 4) system.emitParticles(1);
            },
        }) as Behavior;
        const varying = new Varying(() => (births === 5 ? 1 : 0));
        const system: ParticleSystem = playing({
            behaviors: [varying, sized(new IntervalValue(1, 3)), nesting, sped(new IntervalValue(1, 3))],
        });
        const show = () => system.particles.slice(0, system.particleNum).map((p) => [p.size.x, p.speedModifier]);
        const before = show();
        system.emitParticles(1);
        steps(system, 1);
        const after = show();
        expect(after.slice(0, 3)).toEqual(before);
        expect(new Set(after.flat()).size).toBe(10);
        expect(after.flat()).not.toContain(2);
    });

    test('may claim fewer than the one it emits then, and still find what comes after', () => {
        let births = 0;
        const varying = new Varying(() => (births === 4 ? 1 : 0));
        const nesting = Object.assign(new Tag(), {
            initialize: () => {
                if (++births === 4) {
                    system.emitParticles(1);
                }
            },
        }) as Behavior;
        const tag = new Tag();
        // The first of the four is counted by the time the one within it is born.
        const system: ParticleSystem = playing({
            behaviors: [varying, sized(new IntervalValue(1, 3)), nesting, tag, sped(new IntervalValue(1, 3))],
        });
        const show = () => system.particles.slice(0, system.particleNum).map((p) => [p.size.x, p.speedModifier]);
        const before = show();
        system.emitParticles(1);
        steps(system, 1);
        expect(show().slice(0, 3)).toEqual(before);
        expect(new Set(show().flat()).size).toBe(10);
        const alive = system.particles.slice(0, 5);
        expect(alive.map((p) => tag.read(p)[1])).toEqual(alive.map(({serial}) => ({serial})));
        expect(new Set(alive.map((p) => tag.read(p)[0])).size).toBe(5);
    });

    test('may roll a range for the first time around the birth of another', () => {
        const range = new IntervalValue(1, 3);
        let births = 0;
        const nesting = Object.assign(new Tag(), {
            initialize: (particle: Particle) => {
                if (++births === 4) {
                    range.startGen(particle.memory);
                    system.behaviors.unshift(new RotationOverLife(new IntervalValue(1, 9)));
                    system.emitParticles(1);
                }
            },
        }) as Behavior;
        const system: ParticleSystem = playing({behaviors: [sized(new IntervalValue(1, 3)), nesting]});
        system.emitParticles(1);
        const show = () => system.particles.slice(0, 5).map((p) => range.genValue(p.memory));
        const [, , , rolled] = show();
        expect(rolled).not.toBe(2);
        expect(show()).toEqual([2, 2, 2, rolled, 2]);
        system.emitParticles(1);
        expect(show()).toEqual([2, 2, 2, rolled, 2]);
        steps(system, 1);
        expect(new Set(system.particles.slice(0, 6).map((p) => p.size.x)).size).toBe(6);
    });

    test('may roll one range or another, whichever suits the particle', () => {
        const [low, high] = [new IntervalValue(1, 2), new IntervalValue(11, 12)];
        const rangeOf = (particle: Particle) => (particle.serial! % 2 ? low : high);
        let serial = 0;
        const choosing = Object.assign(new Tag(), {
            initialize: (particle: Particle) => {
                particle.serial = serial++;
                rangeOf(particle).startGen(particle.memory);
            },
        }) as Behavior;
        const system = playing({behaviors: [choosing, sized(new IntervalValue(1, 3))]}, 4);
        const show = () => system.particles.slice(0, 4).map((p) => [rangeOf(p).genValue(p.memory), p.size.x]);
        const before = show();
        system.emitParticles(3);
        steps(system, 1);
        expect(show()).toEqual(before);
        expect(new Set(before.flat()).size).toBe(8);
    });

    test('may roll one range or another for the same slots, which stay theirs as the list changes', () => {
        const ranges = [1, 11, 21].map((from) => new IntervalValue(from, from + 1));
        const rangeOf = (particle: Particle) => ranges[particle.uvTile];
        let births = 0;
        const choosing = Object.assign(new Tag(), {
            initialize: (particle: Particle) => {
                particle.uvTile = births++ % 3;
                rangeOf(particle).startGen(particle.memory);
            },
        }) as Behavior;
        const system = playing({behaviors: [choosing, sized(new IntervalValue(1, 3))]}, 4);
        const show = () => system.particles.slice(0, 4).map((p) => [rangeOf(p).genValue(p.memory), p.size.x]);
        const before = show();
        system.behaviors.unshift(new ForceOverLife(...threeRandom()));
        for (let i = 0; i < 3; i++) {
            system.emitParticles(1);
            steps(system, 1);
            expect(show()).toEqual(before);
        }
    });

    test('may make a range for every particle, which are not all kept', () => {
        const own = new Map<Particle, IntervalValue>();
        const making = Object.assign(new Tag(), {
            initialize: (particle: Particle) => {
                own.set(particle, new IntervalValue(1, 3));
                own.get(particle)!.startGen(particle.memory);
            },
        }) as Behavior;
        const system = playing({behaviors: [making, sized(new IntervalValue(1, 3))]});
        const show = () => system.particles.slice(0, 3).map((p) => [own.get(p)!.genValue(p.memory), p.size.x]);
        const before = show();
        system.emitParticles(500);
        expect(show()).toEqual(before);
        type Kept = {spawner: {memoryLayout: {current: {parts: {claims: unknown[]}[]}}}};
        const kept = () => (system as unknown as Kept).spawner.memoryLayout.current.parts[1].claims.length;
        system.behaviors.reverse();
        system.emitParticles(1);
        expect(kept()).toBeLessThan(20);
        // Nor with the list changed time and again.
        for (let i = 0; i < 100; i++) {
            const [size] = system.behaviors.splice(0, 1);
            system.emitParticles(1);
            system.behaviors.unshift(size);
            system.emitParticles(1);
        }
        expect(kept()).toBeLessThan(20);
    });

    test('may roll for some particles alone, whatever the next one born does', () => {
        const range = new IntervalValue(1, 3);
        let births = 0;
        const choosing = Object.assign(new Tag(), {
            initialize: (particle: Particle) => {
                if (births++ % 2 === 0) range.startGen(particle.memory);
            },
        }) as Behavior;
        const system = playing({behaviors: [choosing, sized(new IntervalValue(1, 3))]});
        const show = () => system.particles.slice(0, 3).map((p) => [range.genValue(p.memory), p.size.x]);
        const before = show();
        expect(before[1][0]).toBe(2);
        expect(new Set(before.flat()).size).toBe(6);
        // The fourth, for which it rolls nothing, moves the slots of the others.
        system.behaviors.unshift(new ForceOverLife(...threeRandom()));
        system.emitParticles(1);
        steps(system, 1);
        expect(show()).toEqual(before);
    });

    test('has the ranges it rolls give the middle once put back after a birth without it', () => {
        const range = new IntervalValue(1, 3);
        const own: number[] = [];
        const custom = Object.assign(new Tag(), {
            initialize: (particle: Particle) => range.startGen(particle.memory),
            update: (particle: Particle) => own.push(range.genValue(particle.memory)),
        }) as Behavior;
        const system = playing({behaviors: [custom, sped(new IntervalValue(1, 3))]});
        expect(new Set(own.slice(-3)).size).toBe(3);
        system.behaviors.shift();
        steps(system, 1);
        system.emitParticles(1);
        system.behaviors.push(custom);
        steps(system, 1);
        expect(own.slice(-4)).toEqual([2, 2, 2, 2]);
        system.emitParticles(1);
        steps(system, 1);
        expect(own.slice(-5, -1)).toEqual([2, 2, 2, 2]);
        expect(own[own.length - 1]).not.toBe(2);
    });

    test('keeps a number it rolled for itself, in a memory of its own, as it joins and comes back', () => {
        class Gusty extends ForceOverLife {
            readonly gust = new IntervalValue(1, 100);
            readonly own: GeneratorMemory = [];
        }
        const gusty = new Gusty(...threeRandom());
        gusty.gust.startGen(gusty.own);
        const strength = gusty.gust.genValue(gusty.own);
        const system = playing({behaviors: [sized(new IntervalValue(1, 3))]});
        for (let i = 0; i < 2; i++) {
            system.behaviors.unshift(gusty);
            steps(system, 1);
            system.emitParticles(1);
            system.behaviors.shift();
            system.emitParticles(1);
        }
        expect(gusty.gust.genValue(gusty.own)).toBe(strength);
        expect(gusty.own).toHaveLength(1);
    });

    test('may emit from its own system while a particle is born, into a full ring buffer', () => {
        let extra = 0;
        const nesting = Object.assign(new Tag(), {
            initialize: () => {
                while (extra > 0) {
                    extra--;
                    system.emitParticles(1);
                }
            },
        }) as Behavior;
        const system: ParticleSystem = playing(
            {
                behaviors: [sized(new IntervalValue(1, 3)), nesting, sped(new IntervalValue(1, 3))],
                maxParticles: 5,
                ringBufferMode: 'pauseUntilReplaced',
            },
            5
        );
        const show = () => system.particles.slice(0, 5).map((p) => [p.size.x, p.speedModifier]);
        const before = show();
        system.behaviors.unshift(new ForceOverLife(...threeRandom()));
        extra = 1;
        system.emitParticles(1);
        steps(system, 1);
        expect(show().slice(2)).toEqual(before.slice(2));
        // The two in place of the oldest, one born within the other, are not taken for older ones.
        for (const {memory} of system.particles.slice(0, 2)) {
            expect(memory).toHaveLength(5);
            expect([...memory].every((roll) => typeof roll === 'number')).toBe(true);
        }
        expect(new Set(show().flat()).size).toBe(10);
    });

    test('may emit from its own system while a particle is born', () => {
        let extra = 0;
        const nesting = Object.assign(new Tag(), {
            initialize: () => {
                while (extra > 0) {
                    extra--;
                    system.emitParticles(1);
                }
            },
        }) as Behavior;
        const size = sized(new IntervalValue(1, 3));
        const spin = new RotationOverLife(new IntervalValue(1, 9));
        const system: ParticleSystem = playing({behaviors: [size, nesting, spin]}, 4);
        const show = () =>
            system.particles
                .slice(0, system.particleNum)
                .map((p) => [p.size.x, (p as SpriteParticle).angularVelocity as number]);
        const before = show();
        system.behaviors.unshift(new ForceOverLife(...threeRandom()));
        extra = 2;
        system.emitParticles(1);
        steps(system, 1);
        const after = show();
        expect(after.slice(0, 4)).toEqual(before);
        // The three born, one within the other, each have rolls of their own.
        expect(after).toHaveLength(7);
        expect(new Set(after.flat()).size).toBe(14);
        for (const [x, turn] of after) {
            expect(x === 2 || turn === 5).toBe(false);
        }
    });
});

test.each(Object.keys(PASSES))('a range with a distribution of its own may go past its ends, %s', (pass) => {
    class Spread extends IntervalValue {
        private rolls = [-0.5, 0.25, 1.5];
        override startGen(memory: GeneratorMemory): void {
            super.startGen(memory);
            memory[memory.length - 1] = this.rolls.shift()!;
        }
    }
    class Colors extends ColorRange {
        private rolls = [-0.5, 0.25, 1.5];
        override startGen(memory: GeneratorMemory): void {
            super.startGen(memory);
            memory[memory.length - 1] = this.rolls.shift()!;
        }
    }
    const colors = new Colors(new Vector4(1, 1, 1, 1), new Vector4(2, 2, 2, 2));
    const color = new ColorOverLife(colors as unknown as FunctionColorGenerator);
    const system = playing({startSize: new Spread(1, 2), behaviors: [sped(new Spread(1, 2)), color].map(PASSES[pass])});
    const shown = system.particles.slice(0, 3).map((p) => [p.startSize.x, p.speedModifier, p.color.x]);
    expect(shown).toEqual([0.5, 1.25, 2.5].map((value) => [value, value, value]));
});

describe('what a change of slots costs', () => {
    /** How often the slots of the particles alive were worked out anew. */
    const settled = (system: ParticleSystem) => {
        const {memoryLayout} = (system as unknown as {spawner: {memoryLayout: {settle(): void}}}).spawner;
        return jest.spyOn(memoryLayout, 'settle');
    };

    test('one emission pays for a setting that changed, and none after it', () => {
        const system = playing({startSize: new ConstantValue(1), behaviors: [sped(new ConstantValue(1))]});
        const settle = settled(system);
        system.emitParticles(1);
        expect(settle).not.toHaveBeenCalled();
        system.startSize = new IntervalValue(1, 3);
        for (let i = 0; i < 5; i++) system.emitParticles(3);
        expect(settle).toHaveBeenCalledTimes(1);
        // The slot is kept for it from then on.
        system.startSize = new ConstantValue(1);
        for (let i = 0; i < 5; i++) system.emitParticles(3);
        system.restart();
        for (let i = 0; i < 5; i++) system.emitParticles(3);
        expect(settle).toHaveBeenCalledTimes(1);
    });

    /** Rolls one of the numbers it is given for each particle, and notes in a slot of its own which. */
    class OneOf implements ValueGenerator {
        readonly type = 'value';
        slot = -1;
        constructor(private readonly options: ValueGenerator[]) {}
        startGen(memory: GeneratorMemory): void {
            this.slot = memory.length;
            const pick = Math.floor(random() * this.options.length);
            memory.push(pick);
            this.options[pick].startGen(memory);
        }
        genValue(memory: GeneratorMemory): number {
            return this.options[memory[this.slot]].genValue(memory);
        }
        toJSON(): never {
            throw new Error('not written');
        }
        clone(): OneOf {
            return new OneOf(this.options);
        }
    }
    const either = () => new OneOf([new IntervalValue(1, 2), new IntervalValue(11, 12), new ConstantValue(5)]);

    test('a generator of the application that rolls one of others costs no emission, nor the living theirs', () => {
        for (const settings of [{}, {startSize: either()}]) {
            const behaviors = [sized(either()), sped(new IntervalValue(1, 3))];
            const system = playing({behaviors, ...settings}, 12);
            const show = () => system.particles.slice(0, 12).map((p) => [p.size.x, p.speedModifier]);
            const before = show();
            system.emitParticles(1);
            const settle = settled(system);
            for (let i = 0; i < 40; i++) {
                system.emitParticles(1);
                steps(system, 1);
                expect(show()).toEqual(before);
            }
            expect(settle.mock.calls.length).toBeLessThan(3);
        }
    });

    test('a setting changed in the middle of an emission is seen by the next one born', () => {
        let births = 0;
        const size = sized(new ConstantValue(1));
        class Changing extends SphereEmitter {
            override initialize(particle: Particle, state: EmissionState): void {
                super.initialize(particle, state);
                if (++births === change) size.size = new IntervalValue(1, 3) as Value as FunctionValueGenerator;
            }
        }
        let change = 3 + 5;
        const shape = new Changing({radius: 1});
        const system = playing({behaviors: [size, sped(new IntervalValue(1, 3))], shape});
        const show = (from: number, to: number) => {
            steps(system, 1);
            return system.particles.slice(from, to).map((p) => [p.size.x, p.speedModifier]);
        };
        const before = show(0, 3).map(([, speed]) => [2, speed]);
        system.emitParticles(8);
        const after = show(0, 11);
        expect(after.slice(0, 3)).toEqual(before);
        expect(after.slice(3, 7).map(([x]) => x)).toEqual([2, 2, 2, 2]);
        expect(after.slice(3, 7).map(([, speed]) => speed)).not.toContain(2);
        expect(new Set(after.slice(7).flat()).size).toBe(8);
        expect(after.slice(7).flat()).not.toContain(2);
        system.emitParticles(1);
        expect(show(0, 11)).toEqual(after);
        // At the last one of an emission, it is the next emission that tells.
        change = births + 2;
        size.size = new ConstantValue(1) as Value as FunctionValueGenerator;
        const speeds = after.map(([, speed]) => speed);
        system.emitParticles(2);
        const last = system.particles[13].memory.slice(-2);
        system.emitParticles(1);
        const all = show(0, 15);
        expect(all.slice(0, 11).map(([, speed]) => speed)).toEqual(speeds);
        expect([...system.particles[13].memory.slice(-2)]).toEqual([...last]);
        all[13].forEach((value, i) => expect(value).toBeCloseTo(1 + 2 * last[i], 5));
    });

    /** A behavior that claims a slot for every other particle, on its own or as a kind of built-in. */
    const VARYING: Record<string, () => Behavior> = {
        'of its own': () => {
            let births = 0;
            const varying: Behavior = {
                type: 'my.Varying',
                initialize: (particle: Particle) => {
                    if (births++ % 2 === 0) particle.memory.push(1);
                },
                update: () => {},
                frameUpdate: () => {},
                reset: () => {},
                toJSON: () => ({type: 'my.Varying'}),
                clone: () => varying,
            };
            return varying;
        },
        'extending a built-in': () => {
            class Varying extends ApplyForce {
                births = 0;
                initialize(particle: Particle, system: IParticleSystem): void {
                    if (this.births++ % 2 === 0) super.initialize(particle, system);
                }
            }
            return new Varying(new Vector3(0, 1, 0), new IntervalValue(1, 2));
        },
    };

    test.each(Object.keys(VARYING))(
        'a behavior %s that claims for some particles alone costs an emission once',
        (kind) => {
            const system = playing({behaviors: [VARYING[kind](), sized(new IntervalValue(1, 3))]});
            const settle = settled(system);
            system.emitParticles(500);
            for (let i = 0; i < 20; i++) system.emitParticles(1);
            steps(system, 1);
            expect(settle).not.toHaveBeenCalled();
            const sizes = system.particles.slice(0, 523).map(({size}) => size.x);
            expect(new Set(sizes).size).toBeGreaterThan(515);
            // Nor is what it may claim lost with a change of the list, which costs one.
            system.behaviors.push(sped(new IntervalValue(1, 3)));
            for (let i = 0; i < 20; i++) system.emitParticles(1);
            steps(system, 1);
            expect(settle).toHaveBeenCalledTimes(1);
            expect(system.particles.slice(0, 523).map(({size}) => size.x)).toEqual(sizes);
        }
    );

    test('a generator two behaviors share goes on in the one that stays', () => {
        const shared = new IntervalValue(1, 3);
        const [size, speed] = [sized(shared), sped(shared)];
        const system = playing({behaviors: [size, speed]});
        const sizes = () => system.particles.slice(0, 3).map((p) => p.size.x);
        const before = sizes();
        expect(new Set(before).size).toBe(3);
        system.behaviors.pop();
        system.emitParticles(1);
        steps(system, 1);
        expect(sizes()).toEqual(before);
        system.behaviors.push(speed);
        system.emitParticles(1);
        steps(system, 1);
        expect(sizes()).toEqual(before);
    });
});

describe('any changes in any order', () => {
    /** What was rolled into each memory, by whom, since the particle was born. */
    const truth = new Map<GeneratorMemory, Map<IntervalValue, number>>();
    /** A range that keeps account of what it rolled. */
    class Range extends IntervalValue {
        constructor() {
            super(1, 3);
        }
        override startGen(memory: GeneratorMemory): void {
            super.startGen(memory);
            truth.get(memory)?.set(this, 1 + 2 * memory[memory.length - 1]);
        }
    }
    /** The first to be started at a birth. */
    class Opening extends ConstantColor {
        override startGen(memory: GeneratorMemory): void {
            truth.set(memory, new Map());
        }
    }

    /**
     * Behaviors with rolls of every kind, and what shows of those that stay as they were rolled. Each of
     * another type: one takes the place, and the rolls, of one of its type that is gone.
     */
    const kit = (within: () => void) => {
        const range = () => new Range();
        const shown = Array.from({length: 8}, range);
        const custom = Object.assign(new ApplyForce(new Vector3(0, 0, 0), new ConstantValue(0)), {
            initialize: (particle: Particle) => {
                shown[5].startGen(particle.memory);
                if (particle.serial! % 2) shown[6].startGen(particle.memory);
                within();
            },
        }) as Behavior;
        const size3 = new Vector3Function(shown[0], shown[1], new ConstantValue(1));
        const turn = new Rotation3DOverLife(new EulerGenerator(shown[2], range(), range()), {integration: 'angles'});
        const speed = new SpeedOverLife(shown[3] as Value as FunctionValueGenerator);
        const orbit = new OrbitOverLife(shown[4]);
        const shaken = new ForceOverLife(range(), range(), range(), 'world', true);
        const spin = new RotationOverLife(shown[7]);
        const behaviors = [new SizeOverLife(size3), turn, speed, orbit, shaken, custom, spin];
        return {shown, size3, turn, orbit, behaviors};
    };

    const ringOf = (maxParticles: number) => ({maxParticles, ringBufferMode: 'pauseUntilReplaced' as const});
    test.each([{}, {maxParticles: 8}, ringOf(8), ringOf(2), ringOf(1)])(
        'leave each particle its own rolls, or the middle, %p',
        (settings) => {
            for (let seed = 1; seed <= 60; seed++) {
                truth.clear();
                const roll = createSeededRandom(seed);
                const pick = (count: number) => Math.floor(roll() * count);
                const constant = new ConstantValue(1);
                let depth = 0;
                const {shown, size3, turn, orbit, behaviors} = kit(() => {
                    // Now and then one is born within the birth of another, some with another list by then.
                    if (depth > 1 || pick(4) > 0) return;
                    depth++;
                    if (pick(3) === 0) changes[pick(7)]();
                    system.emitParticles(1 + pick(2));
                    depth--;
                });
                const out = behaviors.splice(3);
                const system: ParticleSystem = playing(
                    {
                        behaviors,
                        renderMode: RenderMode.Mesh,
                        startColor: new Opening(new Vector4(1, 1, 1, 1)),
                        ...settings,
                    },
                    Math.min(3, settings.maxParticles ?? 3)
                );
                const changes = [
                    () =>
                        system.behaviors.splice(
                            pick(system.behaviors.length + 1),
                            0,
                            ...out.splice(pick(out.length), 1)
                        ),
                    () => out.push(...system.behaviors.splice(pick(system.behaviors.length), 1)),
                    () => system.behaviors.sort(() => roll() - 0.5),
                    () => (size3.x = size3.x === constant ? shown[0] : constant),
                    () => (orbit.orbitSpeed = orbit.orbitSpeed === constant ? shown[4] : constant),
                    () => (turn.integration = turn.integration === 'turn' ? 'angles' : 'turn'),
                    () => (system.startSize = pick(2) ? new IntervalValue(1, 1) : constant),
                    () => (system.particles[pick(system.particleNum)].age = settings.maxParticles ? 0 : 100),
                    () => system.emitParticles(1 + pick(2)),
                    () => system.emitParticles(1),
                    () => steps(system, 1),
                ];
                for (let i = 0; i < 60; i++) {
                    const alive = system.particles.slice(0, system.particleNum);
                    const off = alive.flatMap(({memory}, k) =>
                        shown.flatMap((range, which) => {
                            const value = range.genValue(memory);
                            const own = truth.get(memory)!.get(range);
                            return value === 2 || Math.abs(value - own!) < 1e-9 ? [] : [{k, which, value, own}];
                        })
                    );
                    expect({seed, i, off}).toEqual({seed, i, off: []});
                    expect(alive.length).toBeLessThanOrEqual(settings.maxParticles ?? Infinity);
                    expect(Math.max(0, ...alive.map(({memory}) => memory.length))).toBeLessThan(25);
                    if (alive.length === 0) system.emitParticles(2);
                    changes[pick(changes.length)]();
                }
                // With nothing changed any more, all that are born have what they rolled.
                depth = 9;
                const {particleNum} = system;
                const isRing = 'ringBufferMode' in settings;
                system.particles.slice(0, particleNum).forEach((p) => (p.age = isRing ? 0 : 100));
                steps(system, 1);
                system.emitParticles(8);
                for (const {memory} of system.particles.slice(0, system.particleNum)) {
                    for (const [range, own] of truth.get(memory)!) {
                        if (shown.includes(range)) expect(range.genValue(memory)).toBeCloseTo(own, 9);
                    }
                }
            }
        }
    );
});
