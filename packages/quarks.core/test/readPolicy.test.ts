/**
 * How effect files are read when a part is unknown or missing: the part warns and takes its
 * default, and no raw TypeError escapes, so one bad behavior or curve costs only itself.
 */
import {
    type ApplyForceJSON,
    type ApplySequences,
    BehaviorFromJSON,
    BehaviorToJSON,
    BehaviorTypes,
    ColorGeneratorFromJSON,
    ConstantColor,
    ConstantValue,
    ContinuousLinearFunction,
    EmitterFromJSON,
    EmitterShapes,
    ForceOverLife,
    GeneratorFromJSON,
    Gradient,
    loadPlugin,
    Noise,
    type NoiseJSON,
    Plugins,
    PointEmitter,
    RandomQuatGenerator,
    RotationGeneratorFromJSON,
    type SizeBySpeed,
    type TextureSequencer,
    unloadPlugin,
    ValueGeneratorFromJSON,
    Vector2,
    Vector3,
    Vector3Function,
    Vector3GeneratorFromJSON,
    Vector4,
} from '../src';

const system = {} as never;
let warn: jest.SpyInstance;

beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
    warn.mockRestore();
});

describe('reading an unknown or missing part', () => {
    test.each([
        ['value', ValueGeneratorFromJSON, ConstantValue],
        ['colour', ColorGeneratorFromJSON, ConstantColor],
        ['rotation', RotationGeneratorFromJSON, RandomQuatGenerator],
        ['vector', Vector3GeneratorFromJSON, Vector3Function],
        ['any', GeneratorFromJSON, ConstantValue],
    ] as Array<[string, (json: never) => unknown, new (...args: never[]) => unknown]>)(
        'a %s generator warns and gives its default',
        (_kind, read, fallback) => {
            for (const json of [{type: 'Bogus'}, undefined]) {
                expect(read(json as never)).toBeInstanceOf(fallback);
            }
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('"Bogus"'));
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('Missing'));
        }
    );

    test('a shape warns and gives a point emitter', () => {
        expect(EmitterFromJSON({type: 'bogus'} as never, {} as never)).toBeInstanceOf(PointEmitter);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('"bogus"'));
    });

    test('a behavior warns and is skipped', () => {
        expect(BehaviorFromJSON({type: 'Bogus'}, system)).toBeNull();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('"Bogus"'));
    });

    test.each(Object.keys(BehaviorTypes))('%s reads from its type alone', (type) => {
        expect(() => BehaviorFromJSON({type}, system)).not.toThrow();
    });

    test.each(Object.keys(BehaviorTypes))('%s reads with no NaN where a number is missing', (type) => {
        const behavior = BehaviorFromJSON({type}, system) as unknown as Record<string, unknown>;
        // Underscored fields are per-frame caches, NaN until the first frame by design.
        for (const [key, value] of Object.entries(behavior)) {
            if (typeof value === 'number' && !key.startsWith('_')) {
                expect([key, value]).not.toEqual([key, NaN]);
            }
        }
    });

    test('Noise written before the amounts existed takes the constructor defaults', () => {
        const json: NoiseJSON = {
            type: 'Noise',
            frequency: {type: 'ConstantValue', value: 1},
            power: {type: 'ConstantValue', value: 1},
        };
        const noise = BehaviorFromJSON(json, system) as Noise;
        expect(noise.positionAmount.toJSON()).toEqual(new ConstantValue(1).toJSON());
        expect(noise.rotationAmount.toJSON()).toEqual(new ConstantValue(0).toJSON());
        expect(warn).not.toHaveBeenCalled();
    });

    test('ApplyForce and TurbulenceField read their vectors with defaults', () => {
        const forceJSON: ApplyForceJSON = {type: 'ApplyForce', magnitude: {type: 'ConstantValue', value: 1}};
        const force = BehaviorFromJSON(forceJSON, system);
        expect((force as unknown as {direction: Vector3}).direction).toEqual(new Vector3(0, 0, 0));
        const turbulence = BehaviorFromJSON(
            JSON.parse('{"type": "TurbulenceField", "scale": [2, 2]}'),
            system
        ) as unknown as {
            scale: Vector3;
            velocityMultiplier: Vector3;
        };
        expect(turbulence.scale).toEqual(new Vector3(2, 2, 1));
        expect(turbulence.velocityMultiplier).toEqual(new Vector3(1, 1, 1));
    });
});

/** A curve of two pieces, a gradient of two keys and the rest, each number in it a required one. */
const bezier = (p0: number, p1: number, p2: number, p3: number) => ({p0, p1, p2, p3});
const curve = {
    type: 'PiecewiseBezier',
    functions: [
        {function: bezier(1, 2, 3, 4), start: 0},
        {function: bezier(5, 6, 7, 8), start: 0.5},
    ],
};
const white = {r: 1, g: 1, b: 1, a: 1};
const gradient = {
    type: 'Gradient',
    color: {
        type: 'CLinearFunction',
        subType: 'Color',
        keys: [
            {value: {r: 1, g: 1, b: 1}, pos: 0.25},
            {value: {r: 1, g: 1, b: 1}, pos: 0.75},
        ],
    },
    alpha: {
        type: 'CLinearFunction',
        subType: 'Number',
        keys: [
            {value: 0.5, pos: 0.25},
            {value: 0.75, pos: 0.75},
        ],
    },
};
const oldGradient = {
    type: 'Gradient',
    functions: [
        {function: {type: 'ColorRange', a: white, b: white}, start: 0.25},
        {function: {type: 'ColorRange', a: white, b: white}, start: 0.5},
    ],
};

type Path = Array<string | number>;
type Read = (json: never) => {toJSON(): unknown};
const at = (json: unknown, path: Path): unknown =>
    path.reduce((part, key) => (part as Record<string | number, unknown>)[key], json);

/** `json` with the field at `path` set to `value`, or taken out when `value` is undefined. */
function changed(json: unknown, path: Path, value: unknown): never {
    const copy: unknown = JSON.parse(JSON.stringify(json));
    const parent = at(copy, path.slice(0, -1)) as Record<string | number, unknown>;
    const key = path[path.length - 1];
    if (value === undefined) delete parent[key];
    else parent[key] = value;
    return copy as never;
}

/** `path` as a warning writes it, such as `functions[1].start`. */
const named = (path: Path) =>
    path.reduce<string>(
        (name, key) => (typeof key === 'number' ? `${name}[${key}]` : name ? `${name}.${key}` : key),
        ''
    );

const messages = () => warn.mock.calls.map(([message]) => message as string);

describe('reading a number that is missing or none', () => {
    // The JSON, the number in it, and what it reads as when it is missing.
    const numbers: Array<[string, Read, unknown, Path, number]> = [
        ['a constant', ValueGeneratorFromJSON, {type: 'ConstantValue', value: 2}, ['value'], 0],
        ['a range', ValueGeneratorFromJSON, {type: 'IntervalValue', a: 2, b: 3}, ['a'], 0],
        ['a range', ValueGeneratorFromJSON, {type: 'IntervalValue', a: 2, b: 3}, ['b'], 0],
        ...['p0', 'p1', 'p2', 'p3'].map((p): [string, Read, unknown, Path, number] => [
            'a curve',
            ValueGeneratorFromJSON,
            curve,
            ['functions', 1, 'function', p],
            0,
        ]),
        ['a curve', ValueGeneratorFromJSON, curve, ['functions', 0, 'start'], 0],
        ['an alpha key', ColorGeneratorFromJSON, gradient, ['alpha', 'keys', 0, 'value'], 0],
        ['an alpha key', ColorGeneratorFromJSON, gradient, ['alpha', 'keys', 0, 'pos'], 0],
        // Where the entry before it sits, so that the entries stay in order.
        [
            'a curve',
            ValueGeneratorFromJSON,
            {...curve, functions: [...curve.functions, curve.functions[1]]},
            ['functions', 2, 'start'],
            0.5,
        ],
        ['an alpha key', ColorGeneratorFromJSON, gradient, ['alpha', 'keys', 1, 'pos'], 0.25],
        ['a colour key', ColorGeneratorFromJSON, gradient, ['color', 'keys', 1, 'pos'], 0.25],
    ];

    test.each(numbers)('%s warns and reads its default (%#)', (_name, read, json, path, fallback) => {
        for (const [value, used, problem] of [
            [undefined, fallback, 'Missing number'],
            [NaN, fallback, 'NaN is not a number'],
            [null, 0, 'null is not a number'],
            ['x', fallback, '"x" is not a number'],
            ['', fallback, '"" is not a number'],
            [{}, fallback, 'An object is not a number'],
            [[1], fallback, 'A list is not a number'],
            [true, fallback, 'true is not a number'],
        ] as Array<[unknown, number, string]>) {
            warn.mockClear();
            expect([value, at(read(changed(json, path, value)).toJSON(), path)]).toEqual([value, used]);
            expect(messages()).toEqual([`[quarks] ${problem}; using ${used}. (at ${named(path)})`]);
        }
    });

    test.each(numbers)('%s reads a string that holds one, and Infinity (%#)', (_name, read, json, path) => {
        expect(at(read(changed(json, path, '1.5')).toJSON(), path)).toBe(1.5);
        expect(at(read(changed(json, path, Infinity)).toJSON(), path)).toBe(Infinity);
        expect(warn).not.toHaveBeenCalled();
    });

    test('an older gradient keeps its ranges in order', () => {
        const read = ColorGeneratorFromJSON(changed(oldGradient, ['functions', 1, 'start'], undefined)) as Gradient;
        expect(read.color.keys.map(([, pos]) => pos)).toEqual([0.25, 0.25, 1]);
        expect(messages()).toEqual(['[quarks] Missing number; using 0.25. (at functions[1].start)']);
    });

    test('a part of a colour or a vector may be left out, but is a number', () => {
        const color = (json: unknown) =>
            (ColorGeneratorFromJSON({type: 'ConstantColor', color: json} as never) as ConstantColor).toJSON().color;
        expect(color({r: 0.5})).toEqual({r: 0.5, g: 0, b: 0, a: 1});
        expect(color({r: '0.5', g: 1, b: 1, a: 1})).toEqual({r: 0.5, g: 1, b: 1, a: 1});
        const key = ColorGeneratorFromJSON(
            changed(gradient, ['color', 'keys', 0, 'value'], {g: 1, b: 0.5})
        ) as Gradient;
        expect(key.toJSON().color!.keys[0].value).toEqual({r: 0, g: 1, b: 0.5});
        expect(warn).not.toHaveBeenCalled();

        expect(color({r: 'x', g: 1, b: 1, a: 'x'})).toEqual({r: 0, g: 1, b: 1, a: 1});
        expect(messages()).toEqual([
            '[quarks] "x" is not a number; using 0. (at color.r)',
            '[quarks] "x" is not a number; using 1. (at color.a)',
        ]);
    });

    test('vector keys read their parts', () => {
        const keys = (subType: string, value: unknown) =>
            ContinuousLinearFunction.fromJSON({type: 'CLinearFunction', subType, keys: [{value, pos: 0}]} as never)
                .toJSON()
                .keys.map((key) => key.value);
        expect(keys('Vector3', {x: 1, z: 3})).toEqual([{x: 1, y: 0, z: 3}]);
        expect(keys('Vector4', {x: 1, y: 2, z: 3, w: 4})).toEqual([{x: 1, y: 2, z: 3, w: 4}]);
        expect(keys('Vector4', {x: 1})).toEqual([{x: 1, y: 0, z: 0, w: 0}]);
        expect(warn).not.toHaveBeenCalled();
        expect(keys('Vector3', undefined)).toEqual([{x: 0, y: 0, z: 0}]);
        expect(keys('Vector4', 5)).toEqual([{x: 0, y: 0, z: 0, w: 0}]);
        expect(messages()).toEqual([
            '[quarks] Missing vector; using 0. (at keys[0].value)',
            '[quarks] 5 is not a vector; using 0. (at keys[0].value)',
        ]);
    });

    test('a live value that is not finite still saves whole, without a warning', () => {
        for (const value of [NaN, Infinity]) {
            const force = new ForceOverLife(new ConstantValue(value), new ConstantValue(0), new ConstantValue(0));
            expect(BehaviorToJSON(force, system)).toEqual(force.toJSON());
        }
        expect(warn).not.toHaveBeenCalled();
    });
});

describe('reading a part that is missing or no object', () => {
    const flat = {type: 'PiecewiseBezier', functions: [{function: bezier(0, 0, 0, 0), start: 0}]};
    const blank = new Gradient().toJSON();
    const between = {type: 'RandomColorBetweenGradient', gradient1: gradient, gradient2: gradient};
    const axisAngle = {type: 'AxisAngle', axis: {x: 0, y: 1, z: 0}, angle: {type: 'ConstantValue', value: 1}};
    const parts: Array<[string, Read, unknown, Path, unknown]> = [
        ['a curve without its pieces', ValueGeneratorFromJSON, curve, ['functions'], flat.functions],
        [
            'a curve piece without its curve',
            ValueGeneratorFromJSON,
            curve,
            ['functions', 1, 'function'],
            bezier(0, 0, 0, 0),
        ],
        [
            'a bound without its pieces',
            ValueGeneratorFromJSON,
            {type: 'RandomBetweenCurves', curve1: curve, curve2: curve},
            ['curve2', 'functions'],
            flat.functions,
        ],
        ['a constant colour', ColorGeneratorFromJSON, {type: 'ConstantColor', color: white}, ['color'], white],
        [
            'a colour range without an end',
            ColorGeneratorFromJSON,
            {type: 'ColorRange', a: {...white, r: 0}, b: {...white, r: 0}},
            ['a'],
            white,
        ],
        [
            'a random colour without its second',
            ColorGeneratorFromJSON,
            {type: 'RandomColor', a: {...white, r: 0}, b: {...white, r: 0}},
            ['b'],
            white,
        ],
        ['a random gradient without one', ColorGeneratorFromJSON, between, ['gradient1'], blank],
        ['a gradient without colours', ColorGeneratorFromJSON, gradient, ['color'], blank.color],
        ['a gradient without alphas', ColorGeneratorFromJSON, gradient, ['alpha'], blank.alpha],
        ['a colour key', ColorGeneratorFromJSON, gradient, ['color', 'keys', 1, 'value'], {r: 0, g: 0, b: 0}],
        ['an axis', RotationGeneratorFromJSON, axisAngle, ['axis'], {x: 0, y: 0, z: 0}],
    ];

    test.each(parts)('%s warns and takes its default', (_name, read, json, path, fallback) => {
        for (const value of [undefined, null, 5, 'x']) {
            warn.mockClear();
            expect([value, at(read(changed(json, path, value)).toJSON(), path)]).toEqual([value, fallback]);
            expect(messages()).toEqual([expect.stringContaining(`(at ${named(path)})`)]);
        }
    });

    test.each([
        ['colour', {...gradient, color: {...gradient.color, keys: []}}, 'color'],
        ['alpha', {...gradient, alpha: {...gradient.alpha, keys: []}}, 'alpha'],
    ])('a gradient whose %s keys are an empty list takes the default, not a throw per particle', (_name, json, key) => {
        const read = ColorGeneratorFromJSON(json as never) as Gradient;
        expect(at(read.toJSON(), [key])).toEqual(at(blank, [key]));
        expect(messages()).toHaveLength(1);
        expect(() => read.genColor([] as never, new Vector4(), 0.5)).not.toThrow();
    });

    test.each([undefined, 'number', 'Vector3', 'Vector4', 'Color', 5])(
        'a gradient reads its keys whatever subType they give (%s)',
        (subType) => {
            const json = {...gradient, color: {...gradient.color, subType}, alpha: {...gradient.alpha, subType}};
            const read = ColorGeneratorFromJSON(json as never) as Gradient;
            const {color, alpha} = read.toJSON();
            expect(alpha).toEqual(gradient.alpha);
            // The one other form a colour's keys are written in.
            if (subType !== 'Vector3') expect(color).toEqual(gradient.color);
            expect(read.evaluate(0.5)).toEqual({r: 1, g: 1, b: 1, a: 0.625});
            expect(warn).not.toHaveBeenCalled();
        }
    );

    test('colour keys said to be numbers are read as colours', () => {
        const read = ColorGeneratorFromJSON(changed(gradient, ['color', 'subType'], 'Number'));
        expect(read.toJSON()).toEqual(gradient);
        expect(warn).not.toHaveBeenCalled();
    });

    test.each(['SizeBySpeed', 'ColorBySpeed', 'RotationBySpeed'])('%s keeps its range of 0 to 1', (type) => {
        const part = {type: 'ConstantValue', value: 1};
        const color = {type: 'ConstantColor', color: white};
        const range = (speedRange?: unknown) => {
            const json = {type, size: part, angularVelocity: part, color, speedRange};
            return (BehaviorFromJSON(json as never, system) as SizeBySpeed).speedRange.toJSON();
        };
        expect(range()).toEqual({type: 'IntervalValue', a: 0, b: 1});
        expect(range({type: 'IntervalValue', a: 2, b: 3})).toEqual({type: 'IntervalValue', a: 2, b: 3});
        expect(warn).not.toHaveBeenCalled();
        for (const value of [5, 'x', [1, 2]]) expect(range(value)).toEqual({type: 'IntervalValue', a: 0, b: 1});
        expect(range({a: 2})).toEqual({type: 'IntervalValue', a: 2, b: 0});
        expect(messages()).toEqual([
            '[quarks] 5 is not a speed range; using 0 to 1. (at speedRange)',
            '[quarks] "x" is not a speed range; using 0 to 1. (at speedRange)',
            '[quarks] A list is not a speed range; using 0 to 1. (at speedRange)',
            '[quarks] Missing number; using 0. (at speedRange.b)',
        ]);
    });

    test('a warning names a large part without quoting it', () => {
        ValueGeneratorFromJSON({type: 'PiecewiseBezier', functions: {...curve.functions}} as never);
        ValueGeneratorFromJSON({type: 'ConstantValue', value: 'x'.repeat(1000)} as never);
        expect(messages()).toEqual([
            '[quarks] An object is not a list of curve pieces; using 0. (at functions)',
            `[quarks] "${'x'.repeat(40)}…" is not a number; using 0. (at value)`,
        ]);
    });

    test('an older gradient without ranges, or whose range is missing, is white', () => {
        for (const functions of [[], 5]) {
            const read = ColorGeneratorFromJSON({type: 'Gradient', functions} as never) as Gradient;
            expect(read.toJSON()).toEqual(blank);
        }
        warn.mockClear();
        const read = ColorGeneratorFromJSON(
            changed(
                {...oldGradient, functions: oldGradient.functions.slice(0, 1)},
                ['functions', 0, 'function'],
                undefined
            )
        ) as Gradient;
        expect(read.color.keys.map(([value]) => [value.x, value.y, value.z])).toEqual([
            [1, 1, 1],
            [1, 1, 1],
        ]);
        expect(messages()).toEqual(['[quarks] Missing colour range; using white. (at functions[0].function)']);
    });

    test('an entry of a list that is no object is skipped', () => {
        const read = ValueGeneratorFromJSON({...curve, functions: [null, ...curve.functions]} as never);
        expect(read.toJSON()).toEqual(curve);
        const alpha = {...gradient.alpha, keys: [...gradient.alpha.keys, 5]};
        expect(ColorGeneratorFromJSON({...gradient, alpha} as never).toJSON()).toEqual(gradient);
        const points = {
            type: 'ApplySequences',
            sequencers: [
                null,
                {
                    range: {type: 'IntervalValue', a: 0, b: 1},
                    sequencer: {type: 'TextureSequencer', locations: [null, {x: 1, y: 2}]},
                },
            ],
        };
        const sequences = BehaviorFromJSON(points as never, system) as ApplySequences;
        expect(
            (sequences.sequencers.map(([, points]) => points) as TextureSequencer[]).map((s) => s.locations)
        ).toEqual([[new Vector2(1, 2)]]);
        expect(messages()).toEqual([
            '[quarks] This entry is not an object; it is skipped. (at functions[0])',
            '[quarks] This entry is not an object; it is skipped. (at alpha.keys[2])',
            '[quarks] Missing sequencer; skipping it. (at sequencers[0])',
            '[quarks] This entry is not an object; it is skipped. (at sequencers[1].sequencer.locations[0])',
        ]);
    });
});

describe('the path of a warning', () => {
    const constant = {type: 'ConstantValue', value: 1};

    test.each([
        ['a behavior', {type: 'ForceOverLife', x: constant, z: constant}, 'y'],
        ['a force by its old name', {type: 'ApplyForce', force: {type: 'ConstantValue'}}, 'force.value'],
        [
            'a vector',
            {type: 'SizeOverLife', size: {type: 'Vector3Function', x: constant, y: constant, z: {type: 'Bogus'}}},
            'size.z',
        ],
        [
            'a limit per axis',
            {type: 'LimitSpeedOverLife', speed: {type: 'Vector3Function', x: 1, y: constant, z: constant}},
            'speed.x',
        ],
        [
            'a stream of custom data',
            {type: 'CustomData', custom2: {x: 1, y: {type: 'ConstantValue'}}},
            'custom2.y.value',
        ],
        ['a velocity', {type: 'VelocityOverLife', orbitalY: {type: 'ConstantValue'}}, 'orbitalY.value'],
        [
            'a rotation',
            {
                type: 'Rotation3DOverLife',
                angularVelocity: {type: 'Euler', angleX: constant, angleY: constant, eulerOrder: 'XYZ'},
            },
            'angularVelocity.angleZ',
        ],
        [
            'a sequence',
            {type: 'ApplySequences', sequencers: [{sequencer: {type: 'TextureSequencer'}}]},
            'sequencers[0].range',
        ],
    ])('is that of the missing part of %s', (_name, json, path) => {
        BehaviorFromJSON(json as never, system);
        expect(messages()).toEqual([expect.stringMatching(/^\[quarks\] (Missing|Unknown|Value generator)/)]);
        expect(messages()[0]).toContain(`(at ${path})`);
    });

    test('is that of each place a document built in code holds the part in', () => {
        const part = {type: 'ConstantValue'};
        BehaviorFromJSON({type: 'ForceOverLife', x: part, y: part, z: part} as never, system);
        const piece = {function: {p0: 0, p1: 0, p2: 0}, start: 0};
        ValueGeneratorFromJSON({type: 'PiecewiseBezier', functions: [piece, piece]} as never);
        expect(messages().map((message) => /\(at (.*)\)/.exec(message)![1])).toEqual([
            'x.value',
            'y.value',
            'z.value',
            'functions[0].function.p3',
            'functions[1].function.p3',
        ]);
    });

    test('is found for a part a plugin reads', () => {
        const loadJSON = (json: {inner: {curves: never[]}}) => {
            json.inner.curves.forEach((curve) => ValueGeneratorFromJSON(curve));
            ValueGeneratorFromJSON({type: 'ConstantValue'} as never);
            return new PointEmitter();
        };
        const shape = {type: 'curves', params: [], constructor: PointEmitter, loadJSON: loadJSON as never};
        loadPlugin({id: 'curves', initialize: () => {}, emitterShapes: [shape], behaviors: []});
        EmitterFromJSON(
            {type: 'curves', inner: {curves: [constant, {type: 'IntervalValue', a: 1}]}} as never,
            {} as never
        );
        unloadPlugin('curves');
        expect(messages()).toEqual([
            '[quarks] Missing number; using 0. (at inner.curves[1].b)',
            // One that is not in the file has only its own.
            '[quarks] Missing number; using 0. (at value)',
        ]);
    });
});

describe('plugins', () => {
    const shape = {type: 'test_shape', params: [], constructor: PointEmitter, loadJSON: () => new PointEmitter()};
    const behavior = {
        type: 'TestBehavior',
        params: [],
        constructor: Object as never,
        loadJSON: () => ({type: 'TestBehavior'}) as never,
    };

    test('load once, and unload what they registered', () => {
        const initialize = jest.fn();
        const plugin = {id: 'test', initialize, emitterShapes: [shape], behaviors: [behavior]};
        loadPlugin(plugin);
        loadPlugin(plugin);
        expect(initialize).toHaveBeenCalledTimes(1);
        expect(Plugins).toContain(plugin);
        expect(EmitterShapes.test_shape).toBe(shape);
        expect(BehaviorTypes.TestBehavior).toBe(behavior);

        unloadPlugin('test');
        expect(Plugins).not.toContain(plugin);
        expect(EmitterShapes.test_shape).toBeUndefined();
        expect(BehaviorTypes.TestBehavior).toBeUndefined();
        // Loadable again after an unload.
        loadPlugin(plugin);
        expect(initialize).toHaveBeenCalledTimes(2);
        unloadPlugin('test');
    });

    test('leave the types another plugin registered first', () => {
        const first = {id: 'first', initialize: () => {}, emitterShapes: [shape], behaviors: []};
        const other = {...shape, loadJSON: () => new PointEmitter()};
        const second = {id: 'second', initialize: () => {}, emitterShapes: [other], behaviors: []};
        loadPlugin(first);
        loadPlugin(second);
        expect(EmitterShapes.test_shape).toBe(shape);
        unloadPlugin('second');
        expect(EmitterShapes.test_shape).toBe(shape);
        unloadPlugin('first');
        expect(EmitterShapes.test_shape).toBeUndefined();
        unloadPlugin('never loaded');
    });
});
