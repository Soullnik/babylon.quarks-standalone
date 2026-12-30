import type {Color4Like} from '../Like';
import {ColorGenerator, ConstantColor, FunctionColorGenerator} from './ColorGenerator';
import {ColorRange} from './ColorRange';
import {ConstantValue} from './ConstantValue';
import {IntervalValue} from './IntervalValue';
import type {FunctionValueGenerator, ValueGenerator} from './ValueGenerator';

/**
 * A number setting as you may write it: a plain number is a {@link ConstantValue}, `[min, max]` an
 * {@link IntervalValue}, a random number between the two, and a generator is itself. What the
 * setting holds, and reads back as, is always the generator.
 *
 * An array kept in a variable first needs `as const`: TypeScript takes `[1, 2]` there for a
 * `number[]` of any length.
 */
export type ValueInput<Generator = ValueGenerator | FunctionValueGenerator> =
    number | readonly [min: number, max: number] | Generator;

/**
 * A colour setting as you may write it: a plain colour with its alpha is a {@link ConstantColor},
 * `[a, b]` a {@link ColorRange}, a random blend of the two, and a generator is itself. What the
 * setting holds, and reads back as, is always the generator.
 */
export type ColorInput = Color4Like | readonly [a: Color4Like, b: Color4Like] | ColorGenerator | FunctionColorGenerator;

/** Whether `input` is a number other than NaN, which a setting never means. */
function isNumber(input: unknown): input is number {
    return typeof input === 'number' && !Number.isNaN(input);
}

function isColor(input: unknown): input is Color4Like {
    const color = input as Color4Like | null | undefined;
    return isNumber(color?.r) && isNumber(color?.g) && isNumber(color?.b) && isNumber(color?.a);
}

function has(input: unknown, method: 'genValue' | 'genColor'): boolean {
    return typeof (input as Record<string, unknown> | null | undefined)?.[method] === 'function';
}

function isPair<T>(input: unknown, isEnd: (end: unknown) => end is T): input is readonly [T, T] {
    return Array.isArray(input) && input.length === 2 && isEnd(input[0]) && isEnd(input[1]);
}

/** What was given, in short: an object by its class, since a texture or a node cannot be printed. */
function describe(input: unknown): string {
    if (typeof input === 'string') return `"${input}"`;
    if (typeof input === 'function') return 'a function';
    if (typeof input !== 'object' || input === null) return String(input);
    if (Array.isArray(input)) {
        return input.length === 2 && !input.some(Array.isArray)
            ? `[${input.map(describe).join(', ')}]`
            : `an array of ${input.length}`;
    }
    if (has(input, 'genColor')) return 'a colour generator';
    if (has(input, 'genValue')) return 'a number generator';
    return input.constructor?.name || 'an object';
}

/** Throws that `setting` was given something other than `expected`. @internal */
export function refuseInput(setting: string, expected: string, input: unknown): never {
    throw new TypeError(`${setting}: expected ${expected}, got ${describe(input)}`);
}

/** The generator of a number or a generator; undefined for anything else, a pair included. @internal */
export function constantOrGenerator<Generator>(input: ValueInput<Generator>): Generator | ConstantValue | undefined {
    if (isNumber(input)) return new ConstantValue(input);
    return has(input, 'genValue') && !has(input, 'genColor') ? (input as Generator) : undefined;
}

/** The `IntervalValue` of a pair of numbers, else undefined. */
function intervalOf(input: unknown): IntervalValue | undefined {
    return isPair(input, isNumber) ? new IntervalValue(input[0], input[1]) : undefined;
}

/**
 * The generator a {@link ValueInput} stands for. A custom behavior, shape or generator calls it in
 * its constructor to take plain numbers and `[min, max]` as the built-in ones do.
 *
 * @param input - What was given. A generator is returned as it is, not copied. A colour generator is
 *   refused; that a vector or rotation generator does not fit the setting is left to the types.
 * @param setting - The setting's name, which the error starts with.
 * @throws TypeError when `input` is none of the forms, or holds a NaN.
 */
export function valueGeneratorFrom(
    input: number | readonly [min: number, max: number],
    setting: string
): ValueGenerator;
/**
 * As above, for a setting that takes generators of the kind `Generator` too.
 *
 * @param input - What was given. A generator is returned as it is, not copied.
 * @param setting - The setting's name, which the error starts with.
 * @throws TypeError when `input` is none of the forms, or holds a NaN.
 */
export function valueGeneratorFrom<Generator extends Record<'genValue', unknown>>(
    input: ValueInput<Generator>,
    setting: string
): Generator | ValueGenerator;
export function valueGeneratorFrom<Generator>(
    input: ValueInput<Generator>,
    setting: string
): Generator | ValueGenerator {
    return (
        constantOrGenerator(input) ??
        intervalOf(input) ??
        refuseInput(setting, 'a number, [min, max] or a generator', input)
    );
}

/**
 * The generator a {@link ColorInput} stands for, as {@link valueGeneratorFrom} is for numbers. A
 * plain colour is copied.
 *
 * @param input - What was given. A generator is returned as it is, not copied.
 * @param setting - The setting's name, which the error starts with.
 * @throws TypeError when `input` is none of the forms, has no alpha, or holds a NaN.
 */
export function colorGeneratorFrom(input: ColorInput, setting: string): ColorGenerator | FunctionColorGenerator {
    if (has(input, 'genColor')) return input as ColorGenerator | FunctionColorGenerator;
    if (isColor(input)) return new ConstantColor(input);
    return isPair(input, isColor)
        ? new ColorRange(input[0], input[1])
        : refuseInput(setting, 'a colour {r, g, b, a}, [a, b] of two colours or a colour generator', input);
}

/**
 * The speed range of a by-speed behavior as its constructor takes it. A plain number is refused: it
 * is no span. An `IntervalValue` is taken whatever its ends are: one read from a file may hold
 * anything, and a bad range must not cost the whole effect.
 * @internal
 */
export function speedRangeFrom(range: readonly [min: number, max: number] | IntervalValue): IntervalValue {
    return has(range, 'genValue') && 'a' in range
        ? (range as IntervalValue)
        : (intervalOf(range) ?? refuseInput('speedRange', '[min, max] or an IntervalValue', range));
}
