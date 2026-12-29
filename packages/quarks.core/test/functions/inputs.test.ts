import {
    ColorRange,
    ConstantColor,
    ConstantValue,
    Gradient,
    IntervalValue,
    PiecewiseBezier,
    ValueGeneratorFromJSON,
    Vector3Function,
    colorGeneratorFrom,
    valueGeneratorFrom,
    type ColorInput,
    type ValueGenerator,
    type ValueInput,
} from '../../src';

/** What a caller without types may give. */
const value = (input: unknown) => valueGeneratorFrom(input as ValueInput, 'startLife');
const color = (input: unknown) => colorGeneratorFrom(input as ColorInput, 'startColor');

const red = {r: 1, g: 0, b: 0, a: 1};
const blue = {r: 0, g: 0, b: 1, a: 0.5};

describe('valueGeneratorFrom', () => {
    it('makes a constant of a number, Infinity included', () => {
        for (const number of [2, 0, -1, Infinity]) {
            expect(valueGeneratorFrom(number, 'startLife')).toEqual(new ConstantValue(number));
        }
    });

    it('makes a random range of a pair, whichever end is larger', () => {
        expect(value([1, 3])).toEqual(new IntervalValue(1, 3));
        expect(value(Object.freeze([3, 1]))).toEqual(new IntervalValue(3, 1));
    });

    it('returns a generator as it is', () => {
        const own = {type: 'value', startGen: () => {}, genValue: () => 1};
        for (const generator of [new ConstantValue(1), new PiecewiseBezier(), own as never]) {
            expect(value(generator)).toBe(generator);
        }
        const axes = new Vector3Function(1, 2, 3);
        expect(valueGeneratorFrom(axes, 'startSize')).toBe(axes);
    });

    it.each<[string, unknown, string]>([
        ['a string', '2', '"2"'],
        ['null', null, 'null'],
        ['nothing', undefined, 'undefined'],
        ['a boolean', true, 'true'],
        ['NaN', NaN, 'NaN'],
        ['one number in an array', [1], 'an array of 1'],
        ['three numbers', [1, 2, 3], 'an array of 3'],
        ['an array with nothing in it', new Array(2), '[, ]'],
        ['a pair with a string', [1, '2'], '[1, "2"]'],
        ['a pair with a NaN', [0, NaN], '[0, NaN]'],
        ['a pair of pairs', [[1, 2], 3], 'an array of 2'],
        ['a function', () => 1, 'a function'],
        ['a colour generator', new ConstantColor(red), 'a colour generator'],
        ['the JSON of a generator', {type: 'ConstantValue', value: 1}, 'Object'],
        ['an object of no class', Object.create(null), 'an object'],
    ])('refuses %s and names the setting', (_, input, got) => {
        expect(() => value(input)).toThrow(
            new TypeError(`startLife: expected a number, [min, max] or a generator, got ${got}`)
        );
    });

    it('refuses an object that holds itself', () => {
        class Texture {
            self = this;
        }
        expect(() => value(new Texture())).toThrow('got Texture');
        const ring: unknown[] = [];
        ring.push(ring, ring);
        expect(() => value(ring)).toThrow('got an array of 2');
    });
});

describe('colorGeneratorFrom', () => {
    it('makes a constant of a colour, copied', () => {
        const input = {...red};
        const generator = color(input);
        input.r = 0;
        expect(generator).toEqual(new ConstantColor(red));
    });

    it('makes a random blend of two colours', () => {
        expect(color([red, blue])).toEqual(new ColorRange(red, blue));
    });

    it('returns a generator as it is', () => {
        for (const generator of [new ConstantColor(red), new Gradient()]) {
            expect(color(generator)).toBe(generator);
        }
    });

    it.each<[string, unknown, string]>([
        ['a colour without alpha', {r: 1, g: 1, b: 1}, 'Object'],
        ['a colour with a NaN', {...red, g: NaN}, 'Object'],
        ['numbers in an array', [1, 0, 0, 1], 'an array of 4'],
        ['one colour in an array', [red], 'an array of 1'],
        ['a pair with no second colour', [red, null], '[Object, null]'],
        ['a hex string', '#ff0000', '"#ff0000"'],
        ['nothing', undefined, 'undefined'],
        ['null', null, 'null'],
        ['a number generator', new ConstantValue(1), 'a number generator'],
    ])('refuses %s and names the setting', (_, input, got) => {
        expect(() => color(input)).toThrow(
            new TypeError(
                `startColor: expected a colour {r, g, b, a}, [a, b] of two colours or a colour generator, got ${got}`
            )
        );
    });
});

it('types what comes back', () => {
    const plain = valueGeneratorFrom(2, 'x');
    const constant: ValueGenerator = plain;
    expect(constant).toEqual(new ConstantValue(2));
    const either: ReturnType<typeof ValueGeneratorFromJSON> = valueGeneratorFrom([1, 2] as ValueInput, 'x');
    expect(either.type).toBe('value');
    const list: number[] = [1, 2];
    // @ts-expect-error -- a list of any length is no pair; `as const` makes it one
    expect(valueGeneratorFrom(list, 'x')).toEqual(new IntervalValue(1, 2));
});
