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
    CustomData,
    EulerGenerator,
    ForceOverLife,
    FrameOverLife,
    FunctionColorGenerator,
    FunctionValueGenerator,
    GeneratorMemory,
    Gradient,
    InheritVelocity,
    IntervalValue,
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

    test('a setting turned random has its own behavior start from the middle, as its rolls cannot be told apart', () => {
        const {system, own, before} = start();
        const [, y, z] = threeRandom();
        const size3 = new Vector3Function(new ConstantValue(1), y, z);
        own.size.size = size3;
        goOn(system);
        size3.x = new IntervalValue(1, 3);
        goOn(system);
        const sizes = system.particles.slice(0, 5).map((p) => p.size.toArray());
        sizes.forEach((size) => expectClose(size, [2, 0.5, 0.5]));
        const size = expect.any(Number);
        expect(rolls(system)).toEqual(before.map((roll) => ({...roll, size})));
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
    test('starts from the middle when one of its settings stops being random', () => {
        const size3 = new Vector3Function(...threeRandom());
        const [y, z] = [new IntervalValue(1, 3), new IntervalValue(1, 3)];
        Object.assign(size3, {y, z});
        const system = playing({behaviors: [new SizeOverLife(size3)]});
        size3.x = new ConstantValue(1);
        steps(system, 1);
        system.emitParticles(1);
        steps(system, 1);
        system.particles.slice(0, 3).forEach((p) => expectClose(p.size.toArray(), [1, 2, 2]));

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

    test('may add a behavior while a particle is born, which the next emission starts with', () => {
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

describe('what a change of slots costs', () => {
    /** How often the slots of the particles alive were worked out anew. */
    const settled = (system: ParticleSystem) => {
        const {memoryLayout} = (system as unknown as {spawner: {memoryLayout: {settle(): void}}}).spawner;
        return jest.spyOn(memoryLayout, 'settle');
    };

    test('one emission pays for a setting that changed, and none after it', () => {
        const system = playing({startSize: new IntervalValue(1, 3), behaviors: [sped(new ConstantValue(1))]});
        const settle = settled(system);
        system.emitParticles(1);
        expect(settle).not.toHaveBeenCalled();
        system.startSize = new ConstantValue(1);
        for (let i = 0; i < 5; i++) system.emitParticles(3);
        expect(settle).toHaveBeenCalledTimes(1);
        system.restart();
        for (let i = 0; i < 5; i++) system.emitParticles(3);
        expect(settle).toHaveBeenCalledTimes(1);
    });

    test('a behavior that claims for some particles alone costs an emission once at most', () => {
        const flip = {births: 0};
        const varying: Behavior = {
            type: 'my.Varying',
            initialize: (particle: Particle) => {
                if (flip.births++ % 2 === 0) particle.memory.push(1);
            },
            update: () => {},
            frameUpdate: () => {},
            reset: () => {},
            toJSON: () => ({type: 'my.Varying'}),
            clone: () => varying,
        };
        const system = playing({behaviors: [varying, sized(new IntervalValue(1, 3))]});
        const settle = settled(system);
        system.emitParticles(500);
        expect(settle.mock.calls.length).toBeLessThanOrEqual(1);
    });
});
