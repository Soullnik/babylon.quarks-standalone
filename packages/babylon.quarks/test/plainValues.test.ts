import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Color3, Color4} from '@babylonjs/core/Maths/math.color';
import {Scene} from '@babylonjs/core/scene';
import {Vector3} from 'quarks.core';
import {
    BatchedRenderer,
    Bezier,
    ColorBySpeed,
    ColorRange,
    ConstantColor,
    ConstantValue,
    EulerGenerator,
    ForceOverLife,
    Gradient,
    IntervalValue,
    ParticleSystem,
    PiecewiseBezier,
    PointEmitter,
    RenderMode,
    RotationBySpeed,
    RotationOverLife,
    SizeBySpeed,
    Vector3Function,
    type BurstParameters,
    type FunctionValueGenerator,
    type ParticleSystemParameters,
    type TrailSettings,
    type ValueGenerator,
} from '../src';
import {burstSystem, expectSameAsCpu, programOf} from './gpuTestUtils';
import {emptyMeta} from './internals';

let engine: NullEngine;
let scene: Scene;

beforeAll(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
});

afterAll(() => {
    scene.dispose();
    engine.dispose();
});

const red = new Color4(1, 0, 0, 1);
const blue = new Color4(0, 0, 1, 0.5);

/** The settings that take a number, with what one left out is. */
const NUMBERS = {
    startDelay: 0,
    startLife: 5,
    startSpeed: 0,
    startRotation: 0,
    startSize: 1,
    startTileIndex: 0,
    emissionOverTime: 10,
    emissionOverDistance: 0,
} as const;

describe.each(Object.entries(NUMBERS) as Array<[keyof typeof NUMBERS, number]>)('%s', (setting, byDefault) => {
    it('takes a number, a pair and a generator in the constructor', () => {
        const read = (value: unknown) => new ParticleSystem({scene, [setting]: value})[setting];
        expect(read(undefined)).toEqual(new ConstantValue(byDefault));
        expect(read(0)).toEqual(new ConstantValue(0));
        expect(read(2)).toEqual(new ConstantValue(2));
        expect(read([1, 3]).toJSON()).toEqual(new IntervalValue(1, 3).toJSON());
        const generator = new IntervalValue(0, 1);
        expect(read(generator)).toBe(generator);
    });

    it('takes them when set later', () => {
        const system = new ParticleSystem({scene});
        system[setting] = 2;
        expect(system[setting]).toEqual(new ConstantValue(2));
        system[setting] = [1, 3];
        expect(system[setting]).toEqual(new IntervalValue(1, 3));
        const generator = new ConstantValue(4);
        system[setting] = generator;
        expect(system[setting]).toBe(generator);
    });

    it('refuses anything else by name, and keeps what it had', () => {
        const wrong = `${setting}: expected a number, [min, max] or a generator, got `;
        expect(() => new ParticleSystem({scene, [setting]: '2'})).toThrow(`${wrong}"2"`);
        const system = new ParticleSystem({scene, [setting]: 3});
        expect(() => (system[setting] = new ConstantColor(red) as never)).toThrow(`${wrong}a colour generator`);
        // Arithmetic on the setting itself, whose value is an object.
        expect(() => ((system[setting] as unknown as number) *= 2)).toThrow(`${wrong}NaN`);
        expect(system[setting]).toEqual(new ConstantValue(3));
    });
});

describe('startColor', () => {
    it('takes a colour, a pair of colours and a generator', () => {
        const read = (startColor?: ParticleSystemParameters['startColor']) =>
            new ParticleSystem({scene, startColor}).startColor;
        expect(read()).toEqual(new ConstantColor(new Color4(1, 1, 1, 1)));
        expect(read(red)).toEqual(new ConstantColor(red));
        expect(read([red, blue])).toEqual(new ColorRange(red, blue));
        const gradient = new Gradient();
        expect(read(gradient)).toBe(gradient);
        const system = new ParticleSystem({scene});
        system.startColor = blue;
        expect(system.startColor).toEqual(new ConstantColor(blue));
    });

    it('refuses a colour without alpha and a number generator', () => {
        const system = new ParticleSystem({scene});
        expect(() => (system.startColor = new Color3(1, 0, 0) as never)).toThrow('startColor: expected a colour');
        expect(() => (system.startColor = new ConstantValue(1) as never)).toThrow('got a number generator');
    });
});

it('startRotation and startSize still take rotations and sizes for each axis', () => {
    const startRotation = new EulerGenerator(0, [0, 1], 0);
    const startSize = new Vector3Function(1, 2, [1, 2]);
    const system = new ParticleSystem({scene, startRotation, startSize});
    expect(system.startRotation).toBe(startRotation);
    expect(system.startSize).toBe(startSize);
});

describe('bursts and trails', () => {
    it('fill in what a burst leaves out', () => {
        const count = (burst: object) =>
            new ParticleSystem({scene, emissionBursts: [burst as BurstParameters]}).emissionBursts[0];
        expect(count({count: 30})).toEqual({
            time: 0,
            count: new ConstantValue(30),
            cycle: 1,
            interval: 0.1,
            probability: 1,
        });
        expect(count({count: [5, 9]}).count.toJSON()).toEqual(new IntervalValue(5, 9).toJSON());
        expect(count({}).count).toEqual(new ConstantValue(0));
        expect(count({count: NaN}).count).toEqual(new ConstantValue(NaN));
        expect(() => count({count: '5'})).toThrow('count: expected a number, [min, max] or a generator, got "5"');
    });

    it('fires a burst written short', () => {
        const system = new ParticleSystem({scene, emissionOverTime: 0, emissionBursts: [{count: 30}]});
        system.update(1 / 60);
        expect(system.particleNum).toBe(30);
    });

    it('takes a number for the length of a trail and leaves the object given alone', () => {
        const rendererEmitterSettings = {startLength: 60, followLocalOrigin: true};
        const trail = new ParticleSystem({scene, renderMode: RenderMode.Trail, rendererEmitterSettings});
        const settings = trail.rendererEmitterSettings as TrailSettings;
        expect(settings.startLength).toEqual(new ConstantValue(60));
        expect(settings.followLocalOrigin).toBe(true);
        expect(rendererEmitterSettings).toEqual({startLength: 60, followLocalOrigin: true});
        const bare = new ParticleSystem({scene, renderMode: RenderMode.Trail});
        expect((bare.rendererEmitterSettings as TrailSettings).startLength).toEqual(new ConstantValue(30));
        expect(
            () => new ParticleSystem({scene, renderMode: RenderMode.Trail, rendererEmitterSettings: {startLength: 'x'}})
        ).toThrow('startLength: expected a number');
    });

    it('reads a file with odd bursts without throwing', () => {
        const system = new ParticleSystem({scene, emissionBursts: [{count: 1}]});
        const json = system.toJSON(emptyMeta());
        const bursts = [{time: 0}, {time: 0, count: 'x'}, {time: 0, count: null}, {time: 0, count: 3}];
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const read = ParticleSystem.fromJSON({...json, emissionBursts: bursts} as never, emptyMeta(), scene);
        warn.mockRestore();
        expect(read.emissionBursts.map((burst) => (burst.count as ConstantValue).value)).toEqual([0, 0, 0, 3]);
    });
});

describe('a file whose speed range is not a well-formed interval', () => {
    const curve = new PiecewiseBezier([[new Bezier(1, 0.7, 0.3, 0), 0]]);
    const speedRange = new IntervalValue(0, 5);
    const behaviors = [
        new SizeBySpeed(curve, speedRange),
        new RotationBySpeed(curve, speedRange),
        new ColorBySpeed(new Gradient([[new Vector3(1, 0, 0), 0]], [[1, 0]]), speedRange),
    ];

    /** The first particle after a few steps of the system as read with `range` in each behavior. */
    function play(range: unknown) {
        const settings = {scene, startLife: 5, startSpeed: 3, emissionOverTime: 60, behaviors};
        const file = JSON.parse(JSON.stringify(new ParticleSystem(settings).toJSON(emptyMeta())));
        for (const behavior of file.behaviors) behavior.speedRange = range;
        const system = ParticleSystem.fromJSON(file, emptyMeta(), scene);
        // An effect is played as a copy too.
        const copy = system.clone();
        for (const each of [system, copy]) for (let i = 0; i < 5; i++) each.update(1 / 60);
        expect(copy.particleNum).toBe(system.particleNum);
        return {alive: system.particleNum, size: system.particles[0].size.x};
    }

    it('loads and plays', () => {
        const expected = play({type: 'IntervalValue', a: 0, b: 5});
        expect(expected.alive).toBeGreaterThan(0);
        for (const a of ['0', null]) {
            const {alive, size} = play({type: 'IntervalValue', a, b: '5'});
            expect(alive).toBe(expected.alive);
            expect(size).toBeCloseTo(expected.size, 5);
        }
        for (const odd of [{type: 'IntervalValue', b: 5}, {type: 'ConstantValue', value: 5}, {a: 0, b: 5}, 5]) {
            expect(play(odd).alive).toBe(expected.alive);
        }
    });
});

it('reads a file whose start colour is a number as white', () => {
    const file = new ParticleSystem({scene, startColor: red}).toJSON(emptyMeta());
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const read = ParticleSystem.fromJSON({...file, startColor: 2} as never, emptyMeta(), scene);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('using white'));
    warn.mockRestore();
    expect(read.startColor).toEqual(new ConstantColor(new Color4(1, 1, 1, 1)));
});

describe('the same effect in both forms', () => {
    const shared = {duration: 2, seed: 7, shape: new PointEmitter(), maxParticles: 200};
    const short = (): ParticleSystemParameters => ({
        ...shared,
        scene,
        startLife: [0.5, 1],
        startSpeed: 3,
        startSize: [0.5, 1],
        startRotation: [-1, 1],
        startColor: [red, blue],
        startTileIndex: [0, 4],
        emissionOverTime: [40, 80],
        emissionBursts: [{count: [5, 9]}],
        behaviors: [new ForceOverLife(0, -9.8, [0, 1]), new RotationOverLife([-3, 3])],
    });
    const long = (): ParticleSystemParameters => ({
        ...shared,
        scene,
        startLife: new IntervalValue(0.5, 1),
        startSpeed: new ConstantValue(3),
        startSize: new IntervalValue(0.5, 1),
        startRotation: new IntervalValue(-1, 1),
        startColor: new ColorRange(red, blue),
        startTileIndex: new IntervalValue(0, 4),
        emissionOverTime: new IntervalValue(40, 80),
        emissionBursts: [{time: 0, count: new IntervalValue(5, 9), cycle: 1, interval: 0.1, probability: 1}],
        behaviors: [
            new ForceOverLife(new ConstantValue(0), new ConstantValue(-9.8), new IntervalValue(0, 1)),
            new RotationOverLife(new IntervalValue(-3, 3)),
        ],
    });

    /** What the particles alive are after a second of play. */
    function play(system: ParticleSystem) {
        const renderer = new BatchedRenderer('plain', scene);
        renderer.addSystem(system);
        for (let i = 0; i < 60; i++) renderer.update(1 / 60);
        const alive = system.particles
            .slice(0, system.particleNum)
            .map(({position: p, size: s, color: c, rotation, uvTile, life}) => [
                ...[p.x, p.y, p.z, s.x, c.r, c.g, c.b, c.a],
                ...[rotation as number, uvTile, life],
            ]);
        renderer.dispose();
        return alive;
    }

    it('plays alike, and so do its clone and what a file makes of it', () => {
        const expected = play(new ParticleSystem(long()));
        expect(expected.length).toBeGreaterThan(20);
        expect(play(new ParticleSystem(short()))).toEqual(expected);
        expect(play(new ParticleSystem(short()).clone())).toEqual(expected);
        const file = JSON.parse(JSON.stringify(new ParticleSystem(short()).toJSON(emptyMeta())));
        expect(play(ParticleSystem.fromJSON(file, emptyMeta(), scene))).toEqual(expected);
    });

    it('is written to a file alike', () => {
        const json = (parameters: ParticleSystemParameters) => new ParticleSystem(parameters).toJSON(emptyMeta());
        expect(json(short())).toEqual(json(long()));
        // A plain value equal to the default is not written, as a generator is not.
        const written = json({scene, startLife: 5, startColor: new Color4(1, 1, 1, 1), emissionOverTime: 10});
        expect(written).toEqual(json({scene}));
    });

    it('gives the same kernels on the GPU', () => {
        const program = (parameters: ParticleSystemParameters) => programOf(burstSystem(scene, parameters));
        const {builder, emitSource, updateSource} = program(short());
        expect(builder.unsupported).toEqual([]);
        expect(emitSource).toBe(program(long()).emitSource);
        expect(updateSource).toBe(program(long()).updateSource);
        expectSameAsCpu(scene, {
            startSpeed: 3,
            startSize: 0.5,
            startColor: red,
            behaviors: [new ForceOverLife(0, -9.8, 1), new RotationOverLife(2)],
        });
    });
});

describe('compatibility', () => {
    it('lets a subclass declare a setting as a field of its own', () => {
        class Fire extends ParticleSystem {
            startLife = new ConstantValue(3);
            startSpeed: ValueGenerator | FunctionValueGenerator = new IntervalValue(1, 2);
        }
        const fire = new Fire({scene, startLife: 1});
        expect(fire.startLife.value).toBe(3);
        expect(fire.clone().startLife).toEqual(new ConstantValue(3));
        fire.emissionBursts.push({time: 0, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1});
        fire.update(1 / 60);
        expect(fire.particles[0].life).toBe(3);
    });

    it('lets a field of a subclass that is defined, not assigned, hide the setting', () => {
        const system = new ParticleSystem({scene});
        const own = new ConstantValue(3);
        Object.defineProperty(system, 'startLife', {value: own, writable: true, configurable: true, enumerable: true});
        expect(system.startLife).toBe(own);
    });

    it('reads back the types it always had', () => {
        const system = new ParticleSystem({scene});
        const life: ValueGenerator | FunctionValueGenerator = system.startLife;
        const picked: Pick<ParticleSystem, 'startLife' | 'startTileIndex'> = system;
        const structural: {startLife: ValueGenerator | FunctionValueGenerator; startTileIndex: ValueGenerator} = system;
        expect([picked.startLife, structural.startLife]).toEqual([life, life]);
        system.startLife = new IntervalValue(1, 2);
        // Narrowed by the assignment, as a field is.
        const narrowed: ValueGenerator = system.startLife;
        expect(narrowed).toEqual(new IntervalValue(1, 2));
    });

    it('lets the bursts of a parameters object be built up as before', () => {
        const burst: BurstParameters = {
            time: 1,
            count: new ConstantValue(1),
            cycle: 1,
            interval: 0.1,
            probability: 1,
        };
        const parameters: ParticleSystemParameters = {scene, emissionBursts: [burst]};
        parameters.emissionBursts!.push({...burst, time: 0});
        parameters.emissionBursts!.push({count: 3});
        parameters.emissionBursts!.sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
        const list: BurstParameters[] = [burst];
        parameters.emissionBursts = list;
        expect(new ParticleSystem(parameters).emissionBursts).toEqual([burst]);
    });

    it('refuses in types what it refuses when run', () => {
        const system = new ParticleSystem({scene});
        const list = [1, 2];
        // @ts-expect-error -- a string is no number
        expect(() => (system.startLife = '2')).toThrow(TypeError);
        // @ts-expect-error -- a list of any length is no pair, though this one is
        system.startLife = list;
        // @ts-expect-error -- an RGB colour has no alpha
        expect(() => new ParticleSystem({scene, startColor: new Color3(1, 1, 1)})).toThrow(TypeError);
        // @ts-expect-error -- a curve over time cannot pick a cell
        system.startTileIndex = new PiecewiseBezier();
    });
});
