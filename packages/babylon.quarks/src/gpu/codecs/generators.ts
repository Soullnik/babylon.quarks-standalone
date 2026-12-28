import {
    AxisAngleGenerator,
    ColorGenerator,
    ColorRange,
    ConstantColor,
    ConstantValue,
    EulerGenerator,
    FunctionColorGenerator,
    FunctionValueGenerator,
    Gradient,
    IntervalValue,
    PiecewiseBezier,
    RandomBetweenCurves,
    RandomColor,
    RandomColorBetweenGradient,
    RandomQuatGenerator,
    RotationGenerator,
    ValueGenerator,
    Vector3Function,
    Vector3Generator,
} from 'quarks.core';
import type {KernelBuilder, ProgramBuilder} from '../ProgramBuilder';

/** Any generator of one number. @internal */
export type ScalarGenerator = ValueGenerator | FunctionValueGenerator;
/** Any generator of a colour. @internal */
export type AnyColorGenerator = ColorGenerator | FunctionColorGenerator;

/** A generator in WGSL: the expression for its value at `t`, itself an expression in [0, 1]. @internal */
export type GeneratorCode = (t: string) => string;

/**
 * How a generator's random choice is rolled: once per particle, or, for a behavior that draws it
 * anew every step, from `stepSeed`, a seed the step's code mixes from the particle's and its own.
 * @internal
 */
export type RollMode = 'particle' | 'step';

/**
 * Whether `value` is an instance of exactly `type`. A subclass or an object that only looks like
 * one can compute anything, which no kernel written here would match.
 * @internal
 */
export function isExactly<T>(value: unknown, type: abstract new (...args: never[]) => T): value is T {
    return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === type.prototype;
}

/** Words of a sampled curve and of a sampled gradient. */
const CURVE_WORDS = PiecewiseBezier.TABLE_SIZE;
const GRADIENT_WORDS = Gradient.TABLE_SIZE * 4;

/**
 * The roll of a generator that keeps its choice in the particle's memory. Read while the particle
 * lives, it is the same for every place the generator is used in, as each of them on the CPU reads
 * the last choice it made; read at the birth, right as it is made, each place has its own.
 */
function rollCode(program: ProgramBuilder, kernel: KernelBuilder, generator: object, mode: RollMode): string {
    if (mode === 'step') {
        return `rand(stepSeed, ${kernel.rollNumber(generator)})`;
    }
    return kernel === program.emit ? kernel.roll() : kernel.keptRoll(generator);
}

/**
 * The code of the number generator `read` returns. The program is rebuilt when another generator
 * takes its place; the numbers and curves of the one there are read anew each frame.
 * @internal
 */
export function scalarCode(
    program: ProgramBuilder,
    kernel: KernelBuilder,
    read: () => ScalarGenerator,
    mode: RollMode = 'particle'
): GeneratorCode {
    const generator = read();
    program.guard(() => read() === generator);
    if (isExactly(generator, ConstantValue)) {
        const value = kernel.frame('f32', (out, at) => {
            out[at] = generator.value;
        });
        return () => value;
    }
    if (isExactly(generator, IntervalValue)) {
        const range = kernel.frame('vec2f', (out, at) => {
            out[at] = generator.a;
            out[at + 1] = generator.b;
        });
        const roll = rollCode(program, kernel, generator, mode);
        return () => `mix(${range}.x, ${range}.y, ${roll})`;
    }
    if (isExactly(generator, PiecewiseBezier)) {
        const table = program.table(generator, CURVE_WORDS);
        return (t) => `curve(${table}u, ${t})`;
    }
    if (isExactly(generator, RandomBetweenCurves)) {
        const {curve1, curve2} = generator;
        program.guard(() => generator.curve1 === curve1 && generator.curve2 === curve2);
        if (isExactly(curve1, PiecewiseBezier) && isExactly(curve2, PiecewiseBezier)) {
            const first = program.table(curve1, CURVE_WORDS);
            const second = program.table(curve2, CURVE_WORDS);
            const roll = rollCode(program, kernel, generator, mode);
            return (t) => `mix(curve(${first}u, ${t}), curve(${second}u, ${t}), ${roll})`;
        }
    }
    program.reject(`a value generator of its own kind (${describe(generator)})`);
    return () => '0.0';
}

/** The code of a colour generator, a `vec4f`; as {@link scalarCode}. @internal */
export function colorCode(
    program: ProgramBuilder,
    kernel: KernelBuilder,
    read: () => AnyColorGenerator
): GeneratorCode {
    const generator = read();
    program.guard(() => read() === generator);
    if (isExactly(generator, ConstantColor)) {
        const color = kernel.frame('vec4f', (out, at) => writeColor(out, at, generator.color));
        return () => color;
    }
    if (isExactly(generator, ColorRange) || isExactly(generator, RandomColor)) {
        const a = kernel.frame('vec4f', (out, at) => writeColor(out, at, generator.a));
        const b = kernel.frame('vec4f', (out, at) => writeColor(out, at, generator.b));
        // A random colour is drawn anew each time it is read, once a step.
        const roll = isExactly(generator, RandomColor)
            ? `rand(hashPair(p.seed, u32(p.age)), ${kernel.rollNumber(generator)})`
            : kernel.keptRoll(generator);
        return () => `mix(${a}, ${b}, ${roll})`;
    }
    if (isExactly(generator, Gradient)) {
        const table = program.table(generator, GRADIENT_WORDS);
        return (t) => `gradient(${table}u, ${t})`;
    }
    if (isExactly(generator, RandomColorBetweenGradient)) {
        const {gradient1, gradient2} = generator;
        program.guard(() => generator.gradient1 === gradient1 && generator.gradient2 === gradient2);
        if (isExactly(gradient1, Gradient) && isExactly(gradient2, Gradient)) {
            const first = program.table(gradient1, GRADIENT_WORDS);
            const second = program.table(gradient2, GRADIENT_WORDS);
            const roll = kernel.keptRoll(generator);
            return (t) => `mix(gradient(${first}u, ${t}), gradient(${second}u, ${t}), ${roll})`;
        }
    }
    program.reject(`a colour generator of its own kind (${describe(generator)})`);
    return () => 'vec4f(1.0)';
}

/**
 * The code of a generator of one number or of one per axis, as a `vec3f` factor.
 * @internal
 */
export function sizeCode(
    program: ProgramBuilder,
    kernel: KernelBuilder,
    read: () => ScalarGenerator | Vector3Generator
): GeneratorCode {
    const generator = read();
    if (generator.type !== 'vec3function') {
        const code = scalarCode(program, kernel, read as () => ScalarGenerator);
        return (t) => `vec3f(${code(t)})`;
    }
    program.guard(() => read() === generator);
    if (!isExactly(generator, Vector3Function)) {
        program.reject(`a vector generator of its own kind (${describe(generator)})`);
        return () => 'vec3f(1.0)';
    }
    const axes = (['x', 'y', 'z'] as const).map((axis) => scalarCode(program, kernel, () => generator[axis]));
    return (t) => `vec3f(${axes.map((axis) => axis(t)).join(', ')})`;
}

/** The signs `eulerTurn` takes for each rotation order. */
const EULER_SIGNS: Record<string, string> = {
    XYZ: 'vec4f(1.0, -1.0, 1.0, -1.0)',
    YXZ: 'vec4f(1.0, -1.0, -1.0, 1.0)',
    ZXY: 'vec4f(-1.0, 1.0, 1.0, -1.0)',
    ZYX: 'vec4f(-1.0, 1.0, -1.0, 1.0)',
    YZX: 'vec4f(1.0, 1.0, -1.0, -1.0)',
    XZY: 'vec4f(-1.0, -1.0, 1.0, 1.0)',
};

/** What `eulerTurn` takes for rotation order `order`, or undefined for one that is not an order. @internal */
export function eulerSigns(order: string): string | undefined {
    return EULER_SIGNS[order];
}

/**
 * The code of a rotation generator over `seconds`, an expression, at `t`: a unit quaternion.
 * @internal
 */
export function turnCode(
    program: ProgramBuilder,
    kernel: KernelBuilder,
    read: () => RotationGenerator
): (seconds: string, t: string) => string {
    const generator = read();
    program.guard(() => read() === generator);
    if (isExactly(generator, AxisAngleGenerator)) {
        const axis = kernel.frame('vec3f', (out, at) => writeUnitAxis(out, at, generator.axis));
        const angle = scalarCode(program, kernel, () => generator.angle);
        return (seconds, t) => `axisAngle(${axis}, ${angle(t)} * ${seconds})`;
    }
    if (isExactly(generator, EulerGenerator)) {
        const order = generator.euler.order;
        program.guard(() => generator.euler.order === order);
        const signs = eulerSigns(order);
        if (signs !== undefined) {
            const angles = (['angleX', 'angleY', 'angleZ'] as const).map((angle) =>
                scalarCode(program, kernel, () => generator[angle])
            );
            return (seconds, t) =>
                `eulerTurn(vec3f(${angles.map((angle) => angle(t)).join(', ')}) * ${seconds}, ${signs})`;
        }
    }
    if (isExactly(generator, RandomQuatGenerator)) {
        const rolls = ['x', 'y', 'z'].map((axis) => kernel.keptRoll(generator, axis));
        return () => `randomTurn(vec3f(${rolls.join(', ')}))`;
    }
    program.reject(`a rotation generator of its own kind (${describe(generator)})`);
    return () => 'vec4f(0.0, 0.0, 0.0, 1.0)';
}

/** Writes the three components of a vector, times `factor`. @internal */
export function writeVector(out: Float32Array, at: number, from: {x: number; y: number; z: number}, factor = 1): void {
    out[at] = from.x * factor;
    out[at + 1] = from.y * factor;
    out[at + 2] = from.z * factor;
}

/** Writes an axis at length 1; +Z for one of no length, as `AxisAngleGenerator` turns about. @internal */
export function writeUnitAxis(out: Float32Array, at: number, axis: {x: number; y: number; z: number}): void {
    const length = Math.hypot(axis.x, axis.y, axis.z);
    out[at] = length > 0 ? axis.x / length : 0;
    out[at + 1] = length > 0 ? axis.y / length : 0;
    out[at + 2] = length > 0 ? axis.z / length : 1;
}

/** Writes the four components of a colour. @internal */
export function writeColor(out: Float32Array, at: number, color: {x: number; y: number; z: number; w: number}): void {
    out[at] = color.x;
    out[at + 1] = color.y;
    out[at + 2] = color.z;
    out[at + 3] = color.w;
}

/** Names a generator for the list of what keeps a system on the CPU. */
function describe(generator: unknown): string {
    return (generator as object | undefined)?.constructor?.name ?? String(generator);
}

/**
 * Writes the two ends a start value is rolled between at time `t` of the cycle: a generator is
 * read on the CPU once per spawn, so a start value takes no table, and its kind does not reach the
 * kernel. False for a generator whose values do not lie on a line between two ends.
 * @internal
 */
export function writeEnds(
    generator: ScalarGenerator,
    t: number,
    out: Float32Array | Float64Array,
    at: number
): boolean {
    let low: number;
    let high: number;
    if (isExactly(generator, ConstantValue)) {
        low = high = generator.value;
    } else if (isExactly(generator, IntervalValue)) {
        low = generator.a;
        high = generator.b;
    } else if (isExactly(generator, PiecewiseBezier)) {
        low = high = generator.genValue(NO_MEMORY, t);
    } else if (isExactly(generator, RandomBetweenCurves)) {
        low = generator.curve1.genValue(NO_MEMORY, t);
        high = generator.curve2.genValue(NO_MEMORY, t);
    } else {
        return false;
    }
    out[at] = low;
    out[at + 1] = high;
    return true;
}

/**
 * The largest value a generator of a program gives over a life, without its sign; over its axes
 * too, if it has several. A curve is read from the table sampled for the kernels.
 * @internal
 */
export function largestOverLife(generator: ScalarGenerator | Vector3Generator): number {
    if (isExactly(generator, Vector3Function)) {
        const {x, y, z} = generator;
        return Math.max(largestOverLife(x), largestOverLife(y), largestOverLife(z));
    }
    if (isExactly(generator, RandomBetweenCurves)) {
        return Math.max(largestOverLife(generator.curve1), largestOverLife(generator.curve2));
    }
    if (isExactly(generator, IntervalValue)) {
        return Math.max(Math.abs(generator.a), Math.abs(generator.b));
    }
    if (isExactly(generator, ConstantValue)) {
        return Math.abs(generator.value);
    }
    let most = 0;
    if (isExactly(generator, PiecewiseBezier)) {
        const table = generator.sampledTable();
        for (let i = 0; table !== null && i < table.length; i++) {
            most = Math.max(most, Math.abs(table[i]));
        }
    }
    return most;
}

/** Whether {@link writeEnds} can read `generator`. @internal */
export function hasEnds(generator: ScalarGenerator): boolean {
    return (
        isExactly(generator, ConstantValue) ||
        isExactly(generator, IntervalValue) ||
        isExactly(generator, PiecewiseBezier) ||
        (isExactly(generator, RandomBetweenCurves) &&
            isExactly(generator.curve1, PiecewiseBezier) &&
            isExactly(generator.curve2, PiecewiseBezier))
    );
}

const NO_MEMORY: number[] = [];
