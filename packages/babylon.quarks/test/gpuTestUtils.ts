import {Quaternion as BQuaternion} from '@babylonjs/core/Maths/math.vector';
import type {Mesh} from '@babylonjs/core/Meshes/mesh';
import type {Scene} from '@babylonjs/core/scene';
import {
    Bezier,
    CircleEmitter,
    ConstantColor,
    ConstantValue,
    EmitterMode,
    Matrix4,
    PiecewiseBezier,
    Vector3,
    Vector4,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {WORKGROUP_SIZE} from '../src/gpu/ComputeDevice';
import type {RollBook} from '../src/gpu/gpuRandom';
import {HEADER, NO_WORD, RECORD} from '../src/gpu/ProgramBuilder';
import {BINDINGS, buildSimulationProgram, SimulationProgram, SpawnSource} from '../src/gpu/simulationProgram';
import {WordWriter} from '../src/gpu/wordWriter';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {instanceLayoutOf} from '../src/SpriteBatch';
import type {FakeDispatch} from './fakeCompute';

// Runs the simulation's kernels without a GPU, so that a test can ask what a kernel does instead of
// what its source looks like. `compileWgsl` interprets the part of WGSL the kernels are written in:
// a name that is not declared, a mix of types, or a read past the end of a buffer throws, where a
// GPU would refuse the kernel or read something else. `KernelRun` feeds them as `GpuSimulation` does,
// and `runSource` runs them on what `GpuSimulation` itself hands the fake device.

// Taken out of the globals once: Jest looks a global up through its sandbox, which takes longer
// than the rest of an operation.
const {floor, fround, imul, max, min, sqrt, trunc} = Math;

type Kind = 'f32' | 'u32' | 'i32' | 'bool' | 'float' | 'int';

/** A scalar (one component) or a vector. 'float' and 'int' are literals, which take the other side's type. */
class Vec {
    constructor(
        readonly kind: Kind,
        readonly v: readonly number[]
    ) {}
}

class Mat {
    constructor(readonly columns: readonly Vec[]) {}
}

/** Changed in place where a variable's field is assigned; `concrete` copies it for a variable of its own. */
class Struct {
    constructor(readonly fields: Record<string, Value>) {}
}

class Pointer {
    constructor(
        readonly memory: Memory,
        readonly index: number
    ) {}
}

type Value = Vec | Mat | Struct | Memory | Pointer;

/** A block of 32-bit words, seen as each type of number it can hold. */
interface Words {
    readonly u32: Uint32Array;
    readonly f32: Float32Array;
    readonly i32: Int32Array;
}

const wordsOf = ({buffer, byteOffset, length}: Uint32Array): Words => ({
    u32: new Uint32Array(buffer, byteOffset, length),
    f32: new Float32Array(buffer, byteOffset, length),
    i32: new Int32Array(buffer, byteOffset, length),
});

const emptyWords = (length: number) => wordsOf(new Uint32Array(length));

/** Where a `bitcast` puts its bits. */
const cast = emptyWords(4);

/** `value` as `kind` holds it: rounded to 32 bits, or wrapped around. */
function hold(kind: Kind, value: number): number {
    switch (kind) {
        case 'f32':
            return fround(value);
        case 'u32':
            return value >>> 0;
        case 'i32':
            return value | 0;
        default:
            return value;
    }
}

function vec(value: Value): Vec {
    if (!(value instanceof Vec)) {
        throw new TypeError(`WGSL: expected a scalar or a vector, got ${value.constructor.name}`);
    }
    return value;
}

function scalar(value: Value): number {
    const {v} = vec(value);
    if (v.length !== 1) {
        throw new TypeError(`WGSL: expected a scalar, got a vector of ${v.length}`);
    }
    return v[0];
}

/** The type two operands share; a literal takes the other's. */
function commonKind(a: Kind, b: Kind): Kind {
    if (a === b || (b === 'int' && a !== 'bool') || (b === 'float' && a === 'f32')) {
        return a;
    }
    if ((a === 'int' && b !== 'bool') || (a === 'float' && b === 'f32')) {
        return b;
    }
    throw new TypeError(`WGSL: ${a} with ${b}`);
}

/** `value` for a place of the type `like` has; a literal is converted, anything else has to fit. */
function fit(value: Value, like: Value): Value {
    if (value instanceof Vec && like instanceof Vec) {
        if (value.v.length !== like.v.length || commonKind(like.kind, value.kind) !== like.kind) {
            throw new TypeError(`WGSL: ${value.kind}x${value.v.length} put into ${like.kind}x${like.v.length}`);
        }
        return new Vec(like.kind, value.v.map(hold.bind(null, like.kind)));
    }
    if (value.constructor !== like.constructor) {
        throw new TypeError(`WGSL: ${value.constructor.name} put into ${like.constructor.name}`);
    }
    return value;
}

/** A variable's value: a literal becomes a 32-bit number, a struct one of its own. */
function concrete(value: Value): Value {
    if (value instanceof Struct) {
        return new Struct({...value.fields});
    }
    if (value instanceof Vec && (value.kind === 'float' || value.kind === 'int')) {
        const kind = value.kind === 'float' ? 'f32' : 'i32';
        return new Vec(kind, value.v.map(hold.bind(null, kind)));
    }
    return value;
}

/** Applies `f` to each component; a scalar goes with every component of the vectors where `spread` says so. */
function componentwise(
    f: (x: number, y: number, z: number) => number,
    args: readonly Vec[],
    spread: boolean,
    result?: Kind
): Vec {
    const [a, b = a, c = a] = args;
    let {kind} = a;
    if (b.kind !== kind || c.kind !== kind) {
        kind = commonKind(commonKind(kind, b.kind), c.kind);
    }
    const given = result ?? kind;
    const [x, y, z] = [a.v, b.v, c.v];
    if (x.length === 1 && y.length === 1 && z.length === 1) {
        return new Vec(given, [hold(given, f(hold(kind, x[0]), hold(kind, y[0]), hold(kind, z[0])))]);
    }
    const length = max(x.length, y.length, z.length);
    if (args.some(({v}) => v.length !== length && !(spread && v.length === 1))) {
        throw new TypeError(`WGSL: vectors of ${args.map(({v}) => v.length).join(' and ')}`);
    }
    const component = (v: readonly number[], i: number) => hold(kind, v[v.length === 1 ? 0 : i]);
    const out: number[] = [];
    for (let i = 0; i < length; i++) {
        out.push(hold(given, f(component(x, i), component(y, i), component(z, i))));
    }
    return new Vec(given, out);
}

/** How a type is kept in a buffer, in words, by WGSL's layout rules. */
interface Layout {
    readonly size: number;
    readonly align: number;
    load(words: Words, at: number): Value;
    store(words: Words, at: number, value: Value): void;
}

const roundUp = (value: number, to: number) => Math.ceil(value / to) * to;

/** Of numbers, or of truths, which no buffer may hold: those are only for the zero of a variable. */
function vectorLayout(kind: 'f32' | 'u32' | 'i32' | 'bool', size: number): Layout {
    const zero = new Vec(kind, new Array<number>(size).fill(0));
    if (kind === 'bool') {
        const noStore = () => {
            throw new TypeError('WGSL: a bool in a buffer');
        };
        return {size, align: size === 3 ? 4 : size, load: () => zero, store: noStore};
    }
    return {
        size,
        align: size === 3 ? 4 : size,
        load: (words, at) => {
            const from = words[kind];
            const v = [from[at]];
            for (let i = 1; i < size; i++) {
                v.push(from[at + i]);
            }
            return new Vec(kind, v);
        },
        store: (words, at, value) => words[kind].set((fit(value, zero) as Vec).v, at),
    };
}

function structLayout(members: ReadonlyArray<readonly [name: string, layout: Layout]>): Layout {
    let size = 0;
    let align = 1;
    const placed = members.map(([name, layout]) => {
        const at = roundUp(size, layout.align);
        size = at + layout.size;
        align = max(align, layout.align);
        return {name, layout, at};
    });
    return {
        size: roundUp(size, align),
        align,
        load: (words, at) => {
            const fields: Record<string, Value> = {};
            for (const member of placed) {
                fields[member.name] = member.layout.load(words, at + member.at);
            }
            return new Struct(fields);
        },
        store: (words, at, value) => {
            const {fields} = value as Struct;
            placed.forEach((member) => member.layout.store(words, at + member.at, fields[member.name]));
        },
    };
}

/** A buffer seen as an array of one type. */
class Memory {
    readonly stride: number;
    private readonly words: Words;

    constructor(
        words: Uint32Array,
        readonly element: Layout
    ) {
        this.stride = roundUp(element.size, element.align);
        this.words = wordsOf(words);
    }

    private at(index: number): number {
        const {length} = this.words.u32;
        if (index < 0 || (index + 1) * this.stride > length) {
            throw new RangeError(`WGSL: element ${index} of a buffer of ${length / this.stride}`);
        }
        return index * this.stride;
    }

    load(index: number): Value {
        return this.element.load(this.words, this.at(index));
    }

    store(index: number, value: Value): void {
        this.element.store(this.words, this.at(index), value);
    }
}

const cross = (a: readonly number[], b: readonly number[]) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
];
const lengthOf = (v: readonly number[]) => sqrt(v.reduce((sum, x) => sum + x * x, 0));

const number =
    (f: (x: number, y: number, z: number) => number) =>
    (...args: Value[]) =>
        componentwise(f, args.map(vec), false);

/** An atomic operation, which gives back what was there before. */
const atomic =
    (f: (x: number, y: number) => number) =>
    (at: Value, value: Value): Value => {
        const {memory, index} = at as Pointer;
        const before = memory.load(index);
        memory.store(index, componentwise(f, [vec(before), vec(value)], false));
        return before;
    };

/** How many of the 32 bits of `x` are set. */
function bitsSet(x: number): number {
    let count = 0;
    for (let bits = x >>> 0; bits !== 0; bits &= bits - 1) {
        count++;
    }
    return count;
}

/** The functions of the language the kernels use. */
const BUILTINS: Record<string, (...args: Value[]) => Value> = {
    abs: number(Math.abs),
    asin: number(Math.asin),
    atan2: number(Math.atan2),
    countOneBits: number(bitsSet),
    clamp: number((x, low, high) => min(max(x, low), high)),
    cos: number(Math.cos),
    floor: number(floor),
    fract: number((x) => x - floor(x)),
    max: number((x, y) => max(x, y)),
    min: number((x, y) => min(x, y)),
    pow: number(Math.pow),
    sin: number(Math.sin),
    sqrt: number(sqrt),
    mix: (a, b, t) => componentwise((x, y, s) => x * (1 - s) + y * s, [vec(a), vec(b), vec(t)], true),
    select: (no, yes, which) => {
        const {v} = vec(which);
        const [a, b] = [vec(no), vec(yes)];
        const pick = (i: number) => v[v.length === 1 ? 0 : i] !== 0;
        return new Vec(
            commonKind(a.kind, b.kind),
            a.v.map((x, i) => (pick(i) ? b.v[i] : x))
        );
    },
    cross: (a, b) => new Vec('f32', cross(vec(a).v, vec(b).v).map(fround)),
    dot: (a, b) => {
        const products = componentwise((x, y) => x * y, [vec(a), vec(b)], false);
        return new Vec(products.kind, [
            hold(
                products.kind,
                products.v.reduce((sum, x) => sum + x, 0)
            ),
        ]);
    },
    length: (a) => new Vec('f32', [fround(lengthOf(vec(a).v))]),
    normalize: (a) => {
        const {v} = vec(a);
        const size = lengthOf(v);
        return new Vec(
            'f32',
            v.map((x) => fround(x / size))
        );
    },
    atomicLoad: (at) => (at as Pointer).memory.load((at as Pointer).index),
    atomicStore: (at, value) => {
        (at as Pointer).memory.store((at as Pointer).index, value);
        return value;
    },
    atomicAdd: atomic((x, y) => x + y),
    atomicMax: atomic((x, y) => max(x, y)),
    atomicOr: atomic((x, y) => x | y),
};

const ARITHMETIC: Record<string, (a: number, b: number) => number> = {
    '+': (a, b) => a + b,
    '-': (a, b) => a - b,
    '%': (a, b) => a % b,
    '&': (a, b) => a & b,
    '|': (a, b) => a | b,
    '^': (a, b) => a ^ b,
};

const COMPARISONS: Record<string, (a: number, b: number) => boolean> = {
    '==': (a, b) => a === b,
    '!=': (a, b) => a !== b,
    '<': (a, b) => a < b,
    '<=': (a, b) => a <= b,
    '>': (a, b) => a > b,
    '>=': (a, b) => a >= b,
};

/** Binary operators from the loosest to the tightest. */
const PRECEDENCE = [
    ['||'],
    ['&&'],
    ['|'],
    ['^'],
    ['&'],
    ['==', '!='],
    ['<', '<=', '>', '>='],
    ['<<', '>>'],
    ['+', '-'],
    ['*', '/', '%'],
];

function operate(operator: string, a: Value, b: Value): Value {
    if (a instanceof Mat) {
        // The columns, each times its component of the vector.
        const {v} = vec(b);
        if (v.length !== a.columns.length) {
            throw new TypeError(`WGSL: a matrix of ${a.columns.length} columns times a vector of ${v.length}`);
        }
        return a.columns
            .map((column, i) => componentwise((x, y) => x * y, [column, new Vec('f32', [v[i]])], true))
            .reduce((sum, column) => componentwise((x, y) => x + y, [sum, column], false));
    }
    const pair = [vec(a), vec(b)];
    const compare = COMPARISONS[operator];
    if (compare !== undefined) {
        return componentwise((x, y) => (compare(x, y) ? 1 : 0), pair, false, 'bool');
    }
    const [{kind}, right] = pair;
    if (operator === '<<' || operator === '>>') {
        if (right.kind !== 'u32') {
            throw new TypeError(`WGSL: a shift by ${right.kind}`);
        }
        const shift = (x: number) =>
            operator === '<<' ? x << right.v[0] : kind === 'u32' ? x >>> right.v[0] : x >> right.v[0];
        return componentwise(shift, [pair[0]], false);
    }
    const whole = commonKind(kind, right.kind) !== 'f32' && kind !== 'float' && right.kind !== 'float';
    if (operator === '*') {
        return componentwise(whole ? imul : (x, y) => x * y, pair, true);
    }
    if (operator === '/') {
        return componentwise(whole ? (x, y) => trunc(x / y) : (x, y) => x / y, pair, true);
    }
    return componentwise(ARITHMETIC[operator], pair, true);
}

/** Values of a call by slot, and what it returns. */
interface Frame {
    readonly slots: Value[];
    returned?: Value;
}

interface Expression {
    read(frame: Frame): Value;
    /** Missing for what cannot be assigned to. */
    write?(frame: Frame, value: Value): void;
    /** The place itself, for `&`. */
    point?(frame: Frame): Pointer;
}

/** Runs a statement; what it gives back ends the statements around it. */
type Statement = (frame: Frame) => 'break' | 'return' | undefined;

interface Type {
    readonly name: string;
    readonly parameters: readonly Type[];
}

/** By the letter a vector's name ends in; `vec3<bool>` has no such name, and goes by one of ours. */
const SCALARS: Record<string, 'f32' | 'u32' | 'i32' | 'bool'> = {f: 'f32', u: 'u32', i: 'i32', b: 'bool'};
const TOKENS =
    /\s+|(0x[0-9a-fA-F]+u?|\d+\.\d+(?:e[+-]?\d+)?|\d+(?:e[+-]?\d+|u)?|[A-Za-z_]\w*|&&|\|\||<<|>>|[<>=!+\-*/%]=|\+\+|->|.)/gy;

/** The words WGSL keeps for itself: a browser refuses a shader that names something by one. */
const RESERVED = new Set(
    `
    NULL Self abstract active alignas alignof as asm asm_fragment async attribute auto await become cast catch
    class co_await co_return co_yield coherent column_major common compile compile_fragment concept const_cast
    consteval constexpr constinit crate debugger decltype delete demote demote_to_helper do dynamic_cast enum
    explicit export extends extern external fallthrough filter final finally friend from fxgroup get goto
    groupshared highp impl implements import inline instanceof interface layout lowp macro macro_rules match
    mediump meta mod module move mut mutable namespace new nil noexcept noinline nointerpolation non_coherent
    noncoherent noperspective null nullptr of operator package packoffset partial pass patch pixelfragment precise
    precision premerge priv protected pub public readonly ref regardless register reinterpret_cast require
    resource restrict self set shared sizeof smooth snorm static static_assert static_cast std subroutine super
    target template this thread_local throw trait try type typedef typeid typename typeof union unless unorm
    unsafe unsized use using varying virtual volatile wgsl where with writeonly yield
`
        .trim()
        .split(/\s+/)
);

/**
 * Where a `<` opens a template list in WGSL: after a name, when a `>` follows at the same depth of
 * brackets with nothing between them that ends a comparison. Nothing else counts, so a browser takes
 * the `a < b, c > d` of two arguments for one, and refuses the shader.
 */
function templateLists(tokens: readonly string[]): Set<number> {
    const found = new Set<number>();
    let pending: Array<{at: number; depth: number}> = [];
    let depth = 0;
    tokens.forEach((token, at) => {
        if (token === '<') {
            if (/^[A-Za-z_]/.test(tokens[at - 1])) {
                pending.push({at, depth});
            }
        } else if (/^>/.test(token)) {
            for (let i = 0; i < (token === '>>' ? 2 : 1) && pending[pending.length - 1]?.depth === depth; i++) {
                found.add(pending.pop()!.at);
            }
        } else if (/^[([]$/.test(token)) {
            depth++;
        } else if (/^([)\]]|&&|\|\|)$/.test(token)) {
            pending = pending.filter((open) => open.depth < depth);
            depth -= /^[)\]]$/.test(token) ? 1 : 0;
        } else if (/^[;:{=]$/.test(token)) {
            pending = [];
        }
    });
    return found;
}

/** A kernel, or a library of functions, ready to run. */
export class WgslModule {
    private readonly functions = new Map<string, (...args: Value[]) => Value>();
    private readonly structs = new Map<string, Layout>();
    private readonly aliases = new Map<string, Type>();
    /** What gives each `var<private>` back the 0 an invocation starts with. */
    private readonly privates: Array<() => void> = [];
    private readonly globals = new Map<string, Memory>();
    private readonly bindings = new Map<number, {name: string; element: Layout}>();
    private readonly workgroup = new Map<string, {element: Layout; count: number}>();
    /** The entry point's statements, parted at its barriers, and what its parameters are. */
    private readonly phases: Statement[][] = [[]];
    private readonly inputs: string[] = [];
    /** The scopes a name is looked up in, the innermost last. */
    private readonly scopes: Array<Map<string, Expression>> = [new Map()];
    private readonly tokens: string[] = [];
    private readonly templateLists: ReadonlySet<number>;
    private at = 0;
    private slots = 0;

    constructor(source: string) {
        for (const [, token] of source.matchAll(TOKENS)) {
            if (token !== undefined) {
                if (RESERVED.has(token)) {
                    throw new Error(`'${token}' is a reserved word of WGSL`);
                }
                if (/^vec[234]b$/.test(token)) {
                    throw new ReferenceError(`WGSL: no type ${token}`);
                }
                this.tokens.push(token);
            }
        }
        this.templateLists = templateLists(this.tokens);
        while (this.at < this.tokens.length) {
            this.declaration();
        }
        if (this.privates.length > 0 && this.phases.length > 1) {
            throw new Error('a private variable is not kept apart from one barrier to the next');
        }
    }

    /** Calls a function of the module with numbers, u32 for whole ones marked by `u`, and arrays as vectors. */
    call(name: string, ...args: Array<number | readonly number[] | Value>): number[] {
        const wrapped = args.map((arg) =>
            typeof arg === 'number' ? new Vec('f32', [arg]) : Array.isArray(arg) ? new Vec('f32', arg) : (arg as Value)
        );
        return [...vec(this.functions.get(name)!(...wrapped)).v];
    }

    /** The words the elements of the buffer bound at `binding` take. */
    strideOf(binding: number): number {
        return new Memory(new Uint32Array(0), this.bindings.get(binding)!.element).stride;
    }

    /** Binds `words` at `binding`, as a bind group does. */
    bind(binding: number, words: Uint32Array): void {
        const {name, element} = this.bindings.get(binding)!;
        this.globals.set(name, new Memory(words, element));
    }

    /** The bindings the module declares. */
    get bound(): number[] {
        return [...this.bindings.keys()];
    }

    /** An element of the buffer bound at `binding`, a struct, by its fields. */
    read(binding: number, index: number): Record<string, number[]> {
        const {fields} = this.globals.get(this.bindings.get(binding)!.name)!.load(index) as Struct;
        return Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, [...vec(value).v]]));
    }

    /**
     * Runs the entry point for `count` invocations, in whole workgroups as a dispatch does: one after
     * another from the first, or with `backwards` from the last, where a GPU keeps to no order.
     */
    run(count: number, backwards = false): void {
        const groups = Array.from({length: Math.ceil(count / WORKGROUP_SIZE)}, (_, group) => group);
        for (const group of backwards ? groups.reverse() : groups) {
            for (const [name, {element, count: size}] of this.workgroup) {
                this.globals.set(name, new Memory(new Uint32Array(size * element.size), element));
            }
            const frames = Array.from({length: WORKGROUP_SIZE}, (_, local): Frame => {
                const values: Record<string, Vec> = {
                    global_invocation_id: new Vec('u32', [group * WORKGROUP_SIZE + local, 0, 0]),
                    local_invocation_index: new Vec('u32', [local]),
                };
                return {slots: this.inputs.map((input) => values[input])};
            });
            if (backwards) {
                frames.reverse();
            }
            const done = new Set<Frame>();
            for (const phase of this.phases) {
                for (const frame of frames) {
                    this.privates.forEach((clear) => clear());
                    if (!done.has(frame) && runAll(phase, frame) === 'return') {
                        done.add(frame);
                    }
                }
            }
        }
    }

    private peek(token: string): boolean {
        return this.tokens[this.at] === token;
    }

    private next(): string {
        return this.tokens[this.at++];
    }

    private accept(token: string): boolean {
        if (this.peek(token)) {
            this.at++;
            return true;
        }
        return false;
    }

    private expect(token: string): void {
        if (!this.accept(token)) {
            const around = this.tokens.slice(max(0, this.at - 8), this.at + 4).join(' ');
            throw new SyntaxError(`WGSL: expected '${token}' near: ${around}`);
        }
    }

    /** Everything up to `end`, parted by commas. */
    private list<T>(end: string, item: () => T): T[] {
        const items: T[] = [];
        while (!this.accept(end)) {
            items.push(item());
            if (!this.peek(end)) {
                this.expect(',');
            }
        }
        return items;
    }

    private type(): Type {
        return this.typeNamed(this.next());
    }

    /** A type whose name was read; `vec3<f32>` is given back as `vec3f`. */
    private typeNamed(name: string): Type {
        const alias = this.aliases.get(name);
        if (alias !== undefined) {
            return alias;
        }
        const parameters: Type[] = [];
        if (this.accept('<')) {
            do {
                parameters.push(this.type());
            } while (this.accept(','));
            if (this.peek('>>')) {
                // The end of two types at once: one stays for the outer.
                this.tokens[this.at] = '>';
            } else {
                this.expect('>');
            }
        }
        if (/^vec[234]$/.test(name)) {
            return {name: name + parameters[0].name[0], parameters: []};
        }
        return {name, parameters};
    }

    private layout({name, parameters}: Type): Layout {
        const vector = /^vec([234])([fuib])$/.exec(name);
        if (vector) {
            return vectorLayout(SCALARS[vector[2]], Number(vector[1]));
        }
        if (name === 'atomic') {
            return this.layout(parameters[0]);
        }
        if (/^([fui]32|bool)$/.test(name)) {
            // Not the token itself: a string cut out of the source is slow to compare.
            return vectorLayout(SCALARS[name[0]], 1);
        }
        const struct = this.structs.get(name);
        if (struct === undefined) {
            throw new ReferenceError(`WGSL: no type ${name}`);
        }
        return struct;
    }

    /** The attributes before a declaration, by name. */
    private attributes(): Map<string, string> {
        const attributes = new Map<string, string>();
        while (this.accept('@')) {
            const name = this.next();
            attributes.set(name, this.accept('(') ? this.list(')', () => this.next())[0] : '');
        }
        return attributes;
    }

    private declaration(): void {
        const attributes = this.attributes();
        const keyword = this.next();
        if (keyword === 'struct') {
            const name = this.next();
            this.expect('{');
            const members = this.list('}', () => {
                const member = this.next();
                this.expect(':');
                return [member, this.layout(this.type())] as const;
            });
            this.structs.set(name, structLayout(members));
            const zeros = members.map(([member, layout]) => [member, this.zero(layout)] as const);
            this.functions.set(name, (...args) => {
                if (args.length !== 0 && args.length !== zeros.length) {
                    throw new TypeError(`WGSL: ${name} of ${args.length} members`);
                }
                return new Struct(
                    Object.fromEntries(
                        zeros.map(([member, zero], i) => [member, concrete(args.length ? fit(args[i], zero) : zero)])
                    )
                );
            });
        } else if (keyword === 'alias') {
            const name = this.next();
            this.expect('=');
            this.aliases.set(name, this.type());
            this.expect(';');
        } else if (keyword === 'const') {
            const name = this.next();
            const zero = this.accept(':') ? this.zero(this.layout(this.type())) : undefined;
            this.expect('=');
            const given = this.expression().read({slots: []});
            const value = zero ? fit(given, zero) : given;
            this.expect(';');
            this.declare(name, {read: () => value});
        } else if (keyword === 'var') {
            this.expect('<');
            const space = this.list('>', () => this.next())[0];
            const name = this.next();
            this.expect(':');
            if (space === 'private') {
                const layout = this.layout(this.type());
                this.expect(';');
                let value = this.zero(layout);
                this.privates.push(() => (value = this.zero(layout)));
                this.declare(name, {read: () => value, write: (_, given) => (value = concrete(given))});
                return;
            }
            const [element, count] = this.type().parameters;
            this.expect(';');
            if (attributes.has('binding')) {
                this.bindings.set(Number(attributes.get('binding')), {name, element: this.layout(element)});
            } else {
                this.workgroup.set(name, {element: this.layout(element), count: Number(count.name)});
            }
            this.declare(name, {
                read: () => {
                    const memory = this.globals.get(name);
                    if (memory === undefined) {
                        throw new ReferenceError(`WGSL: nothing is bound to ${name}`);
                    }
                    return memory;
                },
            });
        } else if (keyword === 'fn') {
            this.function(attributes.has('compute'));
        } else {
            throw new SyntaxError(`WGSL: ${keyword} outside a function`);
        }
    }

    private zero(layout: Layout): Value {
        return layout.load(emptyWords(layout.size), 0);
    }

    private function(isEntry: boolean): void {
        const name = this.next();
        this.slots = 0;
        this.scopes.push(new Map());
        this.expect('(');
        const zeros = this.list(')', () => {
            this.inputs.push(...this.attributes().values());
            const parameter = this.next();
            this.expect(':');
            const layout = this.layout(this.type());
            this.local(parameter, false);
            return this.zero(layout);
        });
        if (isEntry) {
            this.expect('{');
            while (!this.accept('}')) {
                if (this.accept('workgroupBarrier')) {
                    this.expect('(');
                    this.expect(')');
                    this.expect(';');
                    this.phases.push([]);
                } else {
                    this.phases[this.phases.length - 1].push(this.statement());
                }
            }
        } else {
            this.expect('->');
            const result = this.zero(this.layout(this.type()));
            // In one scope with the parameters, as WGSL has it: a local of their name is an error.
            const body = this.statements();
            this.functions.set(name, (...args) => {
                if (args.length !== zeros.length) {
                    throw new TypeError(`WGSL: ${name} called with ${args.length} arguments`);
                }
                const frame: Frame = {slots: args.map((arg, i) => fit(arg, zeros[i]))};
                body(frame);
                return fit(frame.returned!, result);
            });
        }
        this.scopes.pop();
    }

    private declare(name: string, variable: Expression): void {
        const scope = this.scopes[this.scopes.length - 1];
        if (scope.has(name)) {
            throw new SyntaxError(`WGSL: ${name} declared twice`);
        }
        scope.set(name, variable);
    }

    /** Declares a local variable and returns its slot. */
    private local(name: string, mutable: boolean): number {
        const slot = this.slots++;
        this.declare(name, {
            read: ({slots}) => slots[slot],
            write: mutable ? ({slots}, value) => (slots[slot] = concrete(value)) : undefined,
        });
        return slot;
    }

    private block(): Statement {
        this.scopes.push(new Map());
        const run = this.statements();
        this.scopes.pop();
        return run;
    }

    /** The statements between two braces, in the scope there is. */
    private statements(): Statement {
        this.expect('{');
        const statements: Statement[] = [];
        while (!this.accept('}')) {
            statements.push(this.statement());
        }
        return (frame) => runAll(statements, frame);
    }

    private statement(): Statement {
        if (this.peek('{')) {
            return this.block();
        }
        if (this.accept('if')) {
            const condition = this.expression();
            const then = this.block();
            const otherwise = this.accept('else') ? (this.peek('if') ? this.statement() : this.block()) : undefined;
            return (frame) => (scalar(condition.read(frame)) !== 0 ? then(frame) : otherwise?.(frame));
        }
        if (this.accept('while')) {
            return loop(this.expression(), this.block());
        }
        if (this.accept('for')) {
            this.expect('(');
            this.scopes.push(new Map());
            const first = this.simple();
            this.expect(';');
            const condition = this.expression();
            this.expect(';');
            const after = this.simple();
            this.expect(')');
            const run = loop(condition, this.block(), after);
            this.scopes.pop();
            return (frame) => {
                first(frame);
                return run(frame);
            };
        }
        if (this.accept('switch')) {
            return this.switch();
        }
        const statement = this.simple();
        this.expect(';');
        return statement;
    }

    private switch(): Statement {
        const value = this.expression();
        const cases = new Map<number, Statement>();
        let otherwise: Statement | undefined;
        this.expect('{');
        while (!this.accept('}')) {
            const isDefault = this.accept('default');
            if (!isDefault) {
                this.expect('case');
            }
            const label = isDefault ? NaN : Number(this.next());
            this.expect(':');
            const body = this.block();
            if (isDefault) {
                otherwise = body;
            } else {
                cases.set(label, body);
            }
        }
        return (frame) => (cases.get(scalar(value.read(frame))) ?? otherwise!)(frame);
    }

    /** A statement that takes a `;` after it. */
    private simple(): Statement {
        if (this.accept('return')) {
            const value = this.peek(';') ? undefined : this.expression();
            return (frame) => {
                frame.returned = value?.read(frame);
                return 'return';
            };
        }
        if (this.accept('break')) {
            return () => 'break';
        }
        if (this.peek('let') || this.peek('var') || this.peek('const')) {
            return this.variable(this.next() === 'var');
        }
        const target = this.unary();
        if (this.peek(';')) {
            // A call.
            return (frame) => {
                target.read(frame);
                return undefined;
            };
        }
        const operator = this.next();
        const value = operator === '++' ? {read: () => new Vec('int', [1])} : this.expression();
        if (target.write === undefined || !/^([-+*/%]?=|\+\+)$/.test(operator)) {
            throw new SyntaxError(`WGSL: ${operator} on what cannot be assigned to`);
        }
        return (frame) => {
            const now = target.read(frame);
            const given = value.read(frame);
            target.write!(frame, fit(operator === '=' ? given : operate(operator[0], now, given), now));
            return undefined;
        };
    }

    private variable(mutable: boolean): Statement {
        const name = this.next();
        const layout = this.accept(':') ? this.layout(this.type()) : undefined;
        if (layout !== undefined && this.peek(';')) {
            const slot = this.local(name, mutable);
            const zero = emptyWords(layout.size);
            return ({slots}) => {
                slots[slot] = layout.load(zero, 0);
                return undefined;
            };
        }
        const like = layout && this.zero(layout);
        this.expect('=');
        const value = this.expression();
        const slot = this.local(name, mutable);
        return (frame) => {
            const given = value.read(frame);
            frame.slots[slot] = concrete(like ? fit(given, like) : given);
            return undefined;
        };
    }

    private expression(level = 0): Expression {
        if (level === PRECEDENCE.length) {
            return this.unary();
        }
        let left = this.expression(level + 1);
        while (PRECEDENCE[level].includes(this.tokens[this.at])) {
            if (this.templateLists.has(this.at)) {
                const around = this.tokens.slice(max(0, this.at - 4), this.at + 6).join(' ');
                throw new SyntaxError(`WGSL: parsed as a template list: ${around}`);
            }
            const operator = this.next();
            const a = left;
            const b = this.expression(level + 1);
            if (operator === '&&' || operator === '||') {
                const decided = operator === '||';
                left = {
                    read: (frame) => {
                        const first = a.read(frame);
                        return (scalar(first) !== 0) === decided ? first : b.read(frame);
                    },
                };
            } else {
                left = {read: (frame) => operate(operator, a.read(frame), b.read(frame))};
            }
        }
        return left;
    }

    private unary(): Expression {
        if (this.accept('-')) {
            const value = this.unary();
            return {read: (frame) => componentwise((x) => -x, [vec(value.read(frame))], false)};
        }
        if (this.accept('!')) {
            const value = this.unary();
            return {
                read: (frame) => {
                    const truth = vec(value.read(frame));
                    if (truth.kind !== 'bool') {
                        throw new TypeError(`WGSL: not a ${truth.kind}`);
                    }
                    return componentwise((x) => (x === 0 ? 1 : 0), [truth], false);
                },
            };
        }
        if (this.accept('&')) {
            const place = this.unary();
            return {read: (frame) => place.point!(frame)};
        }
        let value = this.primary();
        for (;;) {
            if (this.accept('.')) {
                value = member(value, this.next());
            } else if (this.accept('[')) {
                value = element(value, this.expression());
                this.expect(']');
            } else {
                return value;
            }
        }
    }

    private primary(): Expression {
        const token = this.next();
        if (token === '(') {
            const value = this.expression();
            this.expect(')');
            return value;
        }
        if (/^\d/.test(token)) {
            const whole = /^(0x[0-9a-f]+|\d+)(u?)$/i.exec(token);
            const kind: Kind = whole === null ? 'float' : whole[2] ? 'u32' : 'int';
            const value = new Vec(kind, [Number(whole?.[1] ?? token)]);
            return {read: () => value};
        }
        if (token === 'true' || token === 'false') {
            const value = new Vec('bool', [Number(token === 'true')]);
            return {read: () => value};
        }
        for (let i = this.scopes.length - 1; i >= 0; i--) {
            const variable = this.scopes[i].get(token);
            if (variable !== undefined) {
                return variable;
            }
        }
        let result: Type | undefined;
        if (token === 'bitcast') {
            this.expect('<');
            result = this.type();
            this.expect('>');
        }
        const known = this.functions.get(token);
        const name = result || known ? token : this.typeNamed(token).name;
        if (!this.accept('(')) {
            throw new ReferenceError(`WGSL: ${token} is not declared`);
        }
        const args = this.list(')', () => this.expression());
        const call = result ? bitcast(this.layout(result)) : (known ?? this.functions.get(name) ?? constructorOf(name));
        return {read: (frame) => call(...args.map((arg) => arg.read(frame)))};
    }
}

function runAll(statements: readonly Statement[], frame: Frame): 'break' | 'return' | undefined {
    for (const statement of statements) {
        const end = statement(frame);
        if (end !== undefined) {
            return end;
        }
    }
    return undefined;
}

function loop(condition: Expression, body: Statement, after?: Statement): Statement {
    return (frame) => {
        for (let i = 0; scalar(condition.read(frame)) !== 0; i++) {
            const end = body(frame);
            if (end !== undefined) {
                return end === 'return' ? end : undefined;
            }
            after?.(frame);
            if (i === 1e6) {
                throw new RangeError('WGSL: a loop without an end');
            }
        }
        return undefined;
    };
}

/** A field of a struct, or components of a vector. */
function member(of: Expression, name: string): Expression {
    const letters = /^[rgba]+$/.test(name) ? 'rgba' : 'xyzw';
    const components = [...name].map((letter) => letters.indexOf(letter));
    return {
        read: (frame) => {
            const value = of.read(frame);
            if (value instanceof Struct) {
                if (!(name in value.fields)) {
                    throw new ReferenceError(`WGSL: no field ${name}`);
                }
                return value.fields[name];
            }
            const {kind, v} = vec(value);
            if (components.some((i) => i < 0 || i >= v.length)) {
                throw new ReferenceError(`WGSL: no ${name} in a vector of ${v.length}`);
            }
            return new Vec(
                kind,
                components.map((i) => v[i])
            );
        },
        write:
            of.write &&
            ((frame, given) => {
                const value = of.read(frame);
                if (value instanceof Struct) {
                    value.fields[name] = concrete(given);
                    // One read out of a buffer is a copy.
                    of.write!(frame, value);
                } else if (components.length > 1) {
                    throw new TypeError(`WGSL: .${name} cannot be assigned to`);
                } else {
                    of.write!(frame, withComponent(vec(value), components[0], given));
                }
            }),
    };
}

function withComponent({kind, v}: Vec, index: number, given: Value): Vec {
    return new Vec(
        kind,
        v.map((x, i) => (i === index ? scalar(given) : x))
    );
}

/** An element of a buffer, a column of a matrix or a component of a vector. */
function element(of: Expression, index: Expression): Expression {
    return {
        read: (frame) => {
            const value = of.read(frame);
            const i = scalar(index.read(frame));
            if (value instanceof Memory) {
                return value.load(i);
            }
            if (value instanceof Mat) {
                return value.columns[i];
            }
            const {kind, v} = vec(value);
            if (i >= v.length) {
                throw new RangeError(`WGSL: component ${i} of a vector of ${v.length}`);
            }
            return new Vec(kind, [v[i]]);
        },
        write: (frame, given) => {
            const value = of.read(frame);
            const i = scalar(index.read(frame));
            if (value instanceof Memory) {
                value.store(i, given);
            } else {
                of.write!(frame, withComponent(vec(value), i, given));
            }
        },
        point: (frame) => new Pointer(of.read(frame) as Memory, scalar(index.read(frame))),
    };
}

function bitcast(layout: Layout): (...args: Value[]) => Value {
    return (value) => {
        const {kind, v} = vec(concrete(value));
        if (kind === 'bool' || v.length !== layout.size) {
            throw new TypeError(`WGSL: ${kind}x${v.length} cast to ${layout.size} words`);
        }
        cast[kind as 'f32' | 'u32' | 'i32'].set(v);
        return layout.load(cast, 0);
    };
}

/** A number converted as WGSL does it: towards zero, and kept within the range. */
function convert(from: Kind, to: Kind, value: number): number {
    if (to === 'f32' || (from !== 'f32' && from !== 'float')) {
        return hold(to, value);
    }
    const [low, high] = to === 'u32' ? [0, 2 ** 32 - 1] : [-(2 ** 31), 2 ** 31 - 1];
    return min(max(trunc(value), low), high);
}

/** What `name(...)` calls that the module does not define: a function of the language, or a type. */
function constructorOf(name: string): (...args: Value[]) => Value {
    if (Object.prototype.hasOwnProperty.call(BUILTINS, name)) {
        return BUILTINS[name];
    }
    const matrix = /^mat([34])x3f$/.exec(name);
    if (matrix) {
        return (...args) => {
            if (args.length !== Number(matrix[1])) {
                throw new TypeError(`WGSL: ${name} of ${args.length} columns`);
            }
            return new Mat(args.map(vec));
        };
    }
    const vector = /^vec([234])([fuib])$/.exec(name);
    const kind = vector ? SCALARS[vector[2]] : SCALARS[name[0]];
    if (kind === undefined || (!vector && name !== kind)) {
        throw new ReferenceError(`WGSL: ${name} is not declared`);
    }
    const size = vector ? Number(vector[1]) : 1;
    return (...args) => {
        const values = args.map(vec).flatMap(({kind: from, v}) => v.map((x) => convert(from, kind, x)));
        if (values.length === 1) {
            return new Vec(kind, new Array<number>(size).fill(values[0]));
        }
        if (values.length !== size) {
            throw new TypeError(`WGSL: ${name} of ${values.length} components`);
        }
        return new Vec(kind, values);
    };
}

const kernels = new Map<string, WgslModule>();

/** Runs the source of a kernel over the buffers of its dispatch; for `FakeGpu.interpret`. */
export function runSource({kernel, workgroups, buffers}: FakeDispatch): void {
    let module = kernels.get(kernel.source);
    if (module === undefined) {
        module = new WgslModule(kernel.source);
        kernels.set(kernel.source, module);
    }
    for (const [name, binding] of Object.entries(kernel.bindings)) {
        module.bind(binding, buffers[name].u32);
    }
    module.run(workgroups * WORKGROUP_SIZE);
}

/** An unsigned integer to call a function with. */
export const u = (value: number): Vec => new Vec('u32', [value >>> 0]);

/** What the parameters of a spawn are read from, for a spawn of nothing in particular. */
export function spawnSource(system: ParticleSystem, source: Partial<SpawnSource> = {}): SpawnSource {
    return {
        count: 0,
        burstCount: 0,
        timeRatio: 0,
        matrix: system.emitter.matrixWorld,
        from: undefined,
        pathStart: 0,
        pathStep: 0,
        overrides: undefined,
        parent: undefined,
        inherit: 0,
        ...source,
    };
}

/** The kernels of `system` as it is set up now, written after the others that go by `rolls`. */
export function programOf(system: ParticleSystem, spawn = spawnSource(system), rolls?: RollBook): SimulationProgram {
    return buildSimulationProgram(system, spawn, instanceLayoutOf(system.getRendererSettings()), rolls);
}

/**
 * A system's kernels at work, over buffers of `capacity` particles: spawns and steps are recorded
 * with what the system's settings are then, and {@link dispatch} runs both kernels over them. The
 * behaviors' own state is left alone, so that a system can be run by both at once, or by hand.
 */
export class KernelRun {
    program!: SimulationProgram;
    emit!: WgslModule;
    update!: WgslModule;
    particles!: Uint32Array;
    instances!: Uint32Array;
    /** The sort key and the slot of each, for a system with a `sortMode`. */
    pairs!: Uint32Array;
    private readonly spawn: SpawnSource;
    private readonly records: Array<{
        count: number;
        serial: number;
        step: number;
        emitAt: number;
        words: WordWriter;
    }> = [];
    private readonly emitWords = new WordWriter();
    private readonly steps = new WordWriter();
    private serial = 0;
    private nextStep = 0;
    private committed = 0;

    constructor(
        private readonly system: ParticleSystem,
        readonly capacity = 64,
        private readonly seed = 1
    ) {
        this.spawn = spawnSource(system);
        this.write();
    }

    private write(rolls?: RollBook): void {
        const {capacity} = this;
        this.program = programOf(this.system, this.spawn, rolls);
        const {builder, emitSource, updateSource, particleWords, instanceWords} = this.program;
        if (builder.unsupported.length > 0) {
            throw new Error(`the kernels cannot run: ${builder.unsupported.join(', ')}`);
        }
        this.emit = new WgslModule(emitSource);
        this.update = new WgslModule(updateSource);
        this.particles = new Uint32Array(capacity * particleWords);
        this.instances = new Uint32Array(capacity * instanceWords);
        this.pairs = new Uint32Array(capacity * 2);
    }

    /**
     * Has other kernels take over, written for the system as it is now, with the particles passed
     * on to them as the copy kernel does. For when everything recorded is dispatched.
     */
    rewrite(): this {
        const {program, particles} = this;
        this.write(program.builder.rolls);
        const pairs = this.program.builder.stateFrom(program.builder);
        for (let i = 0; i < this.particles.length; i++) {
            const pair = (i % this.program.particleWords) * 2;
            const slot = Math.floor(i / this.program.particleWords);
            this.particles[i] =
                pairs[pair] === NO_WORD ? pairs[pair + 1] : particles[slot * program.particleWords + pairs[pair]];
        }
        return this;
    }

    /** Records `count` newborns, in the slots after the last ones, with `source` as the spawn's. */
    newborns(count: number, source: Partial<SpawnSource> = {}): this {
        Object.assign(this.spawn, spawnSource(this.system), {count, burstCount: count}, source);
        const words = new WordWriter();
        this.program.builder.recordBlock.appendTo(words);
        const emitAt = this.program.builder.emitBlock.appendTo(this.emitWords);
        this.records.push({count, serial: this.serial, step: this.nextStep, emitAt, words});
        this.serial += count;
        return this;
    }

    /** Records `count` steps, each with the settings as they are. */
    step(count = 1): this {
        const {builder, frame} = this.program;
        for (let i = 0; i < count; i++, this.nextStep++) {
            if (builder.readsFrame) {
                frame.refresh(this.system);
            }
            builder.stepBlock.appendTo(this.steps);
        }
        return this;
    }

    /** Runs what was recorded and draws the particles `ahead` steps past the last one. */
    dispatch(ahead = 0): this {
        const {builder, emitReadsTables, updateReadsTables} = this.program;
        const upload = new WordWriter();
        upload.append(HEADER.size);
        builder.frameBlock.appendTo(upload);
        const emitWordsAt = upload.appendAll(this.emitWords);
        const recordsAt = upload.length;
        let spawned = 0;
        for (const {count, serial, step, emitAt, words} of this.records) {
            const at = upload.append(RECORD.size);
            upload.u32[at + RECORD.first] = spawned;
            upload.u32[at + RECORD.slot] = serial;
            upload.u32[at + RECORD.seed] = this.seed;
            upload.u32[at + RECORD.serial] = serial;
            upload.u32[at + RECORD.step] = step;
            upload.u32[at + RECORD.index] = 0;
            upload.u32[at + RECORD.emitAt] = emitWordsAt + emitAt;
            upload.appendAll(words);
            spawned += count;
        }
        const stepsAt = upload.appendAll(this.steps);
        const {u32, f32} = upload;
        u32[HEADER.steps] = this.nextStep - this.committed;
        u32[HEADER.firstStep] = this.committed;
        u32[HEADER.slots] = this.serial;
        u32[HEADER.spawns] = spawned;
        u32[HEADER.records] = this.records.length;
        u32[HEADER.recordsAt] = recordsAt;
        u32[HEADER.stepsAt] = stepsAt;
        f32[HEADER.fraction] = ahead;
        this.records.length = 0;
        this.emitWords.clear();
        this.steps.clear();
        this.committed = this.nextStep;

        const tables = this.tables();
        const frame = u32.slice(0, upload.length);
        for (const [kernel, readsTables] of [
            [this.emit, emitReadsTables],
            [this.update, updateReadsTables],
        ] as const) {
            kernel.bind(BINDINGS.particles, this.particles);
            kernel.bind(BINDINGS.frame, frame);
            if (readsTables) {
                kernel.bind(BINDINGS.tables, tables);
            }
        }
        this.update.bind(BINDINGS.instances, this.instances);
        if (this.program.sort !== undefined) {
            this.update.bind(BINDINGS.pairs, this.pairs);
        }
        this.emit.run(spawned);
        this.update.run(this.serial);
        return this;
    }

    /** The table buffer, each table where the builder put it. */
    private tables(): Uint32Array {
        const {tables, staticTables, tableWords} = this.program.builder;
        const floats = new Float32Array(tableWords);
        const words = new Uint32Array(floats.buffer);
        staticTables.forEach((table) => words.set(table.words, table.at));
        for (const {source, at} of tables) {
            source.refreshTable();
            floats.set(source.sampledTable() ?? [], at);
        }
        return words;
    }

    /** The particle in slot `slot`, by its fields. */
    particle(slot: number): Record<string, number[]> {
        return this.update.read(BINDINGS.particles, slot);
    }

    /** Every particle that was spawned. */
    all(): Array<Record<string, number[]>> {
        return Array.from({length: this.serial}, (_, slot) => this.particle(slot));
    }

    /** What the instance in slot `slot` is drawn from, by attribute. */
    instance(slot: number): Record<string, number[]> {
        const floats = new Float32Array(this.instances.buffer);
        let at = slot * this.program.instanceWords;
        return Object.fromEntries(
            this.program.layout.map(([kind, size]) => {
                const values = Array.from(floats.subarray(at, at + size));
                at += size;
                return [kind, values];
            })
        );
    }
}

/** A matrix that moves by `x`, `y` and `z`. */
export const translation = (x: number, y: number, z: number): Matrix4 => new Matrix4().makeTranslation(x, y, z);

export const constant = (value: number) => new ConstantValue(value);
export const curve = (a: number, b: number, c: number, d: number) => new PiecewiseBezier([[new Bezier(a, b, c, d), 0]]);
export const v = (x: number, y: number, z: number) => new Vector3(x, y, z);

type Parameters = Partial<ParticleSystemParameters>;

/** Particles of the burst a {@link burstSystem} emits. */
export const COUNT = 6;

/** A system whose burst is spread evenly around a circle: nothing about it is random. */
export function burstSystem(scene: Scene, parameters: Parameters = {}): ParticleSystem {
    return new ParticleSystem({
        scene,
        duration: 4,
        looping: false,
        startLife: constant(0.4),
        startSpeed: constant(2),
        startSize: constant(0.5),
        startRotation: constant(0.3),
        startColor: new ConstantColor(new Vector4(1, 0.8, 0.6, 0.9)),
        emissionOverTime: constant(0),
        emissionBursts: [{time: 0, count: constant(COUNT), cycle: 1, interval: 0, probability: 1}],
        shape: new CircleEmitter({radius: 1, thickness: 0, mode: EmitterMode.Burst}),
        texture: null,
        ...parameters,
    });
}

/** Puts the emitter somewhere awkward: moved, turned, and scaled by another amount each way. */
export function tilt({emitter}: ParticleSystem): void {
    emitter.position.set(1, 2, -1);
    emitter.rotationQuaternion = BQuaternion.RotationYawPitchRoll(0.7, 0.4, -0.5);
    emitter.scaling.set(1.5, 0.7, 2);
}

/** What each instance `drawing` draws reads, its attributes one after another as `layout` has them. */
export function drawnInstances(drawing: Mesh, layout: SimulationProgram['layout']): number[][] {
    const rows: number[][] = Array.from({length: drawing.forcedInstanceCount}, () => []);
    for (const [kind, , views] of layout) {
        for (const name of views ? views.map(([view]) => view) : [kind]) {
            const view = drawing.getVertexBuffer(name)!;
            const data = view.getData() as Float32Array;
            rows.forEach((row, i) => {
                const at = (view.byteOffset + i * view.byteStride) / 4;
                row.push(...data.subarray(at, at + view.getSize()));
            });
        }
    }
    return rows;
}

/** Expects `actual` within `tolerance` of `expected`, relative to it where it is large. */
export function expectNear(actual: readonly number[], expected: readonly number[], tolerance = 2e-3): void {
    expect(actual).toHaveLength(expected.length);
    const far = expected.findIndex((x, i) => !(Math.abs(x - actual[i]) <= tolerance * Math.max(1, Math.abs(x))));
    if (far >= 0) {
        throw new Error(`component ${far}: ${actual[far]} instead of ${expected[far]}\n${actual}\n${expected}`);
    }
}

/** What is told of `count` numbers: their mean and how far they lie from it. */
export function spread(values: readonly number[]): [mean: number, deviation: number] {
    const mean = values.reduce((sum, x) => sum + x, 0) / values.length;
    return [mean, Math.sqrt(values.reduce((sum, x) => sum + (x - mean) ** 2, 0) / values.length)];
}

/** The middle one of the distances from each row to the row nearest to it. */
function apart(rows: readonly number[][]): number {
    const distances = rows.map((row) => {
        let nearest = Infinity;
        for (const other of rows) {
            if (other !== row) {
                let square = 0;
                for (let i = 0; i < row.length && square < nearest; i++) {
                    square += (row[i] - other[i]) ** 2;
                }
                nearest = min(nearest, square);
            }
        }
        return sqrt(nearest);
    });
    return distances.sort((a, b) => a - b)[rows.length >> 1];
}

/**
 * Expects two samples of vectors to be spread the same, up to what chance makes of some hundreds:
 * the mean and the deviation of each component, how each two go together, and how close the vectors
 * lie to one another, which tells a surface from a line that winds over it.
 */
export function expectSameSpread(actual: readonly number[][], expected: readonly number[][]): void {
    const width = expected[0].length;
    const column = (rows: readonly number[][], i: number) => rows.map((row) => row[i]);
    const deviations: number[] = [];
    for (let i = 0; i < width; i++) {
        const [mean, deviation] = spread(column(expected, i));
        const [sampledMean, sampledDeviation] = spread(column(actual, i));
        expect(Math.abs(sampledMean - mean)).toBeLessThan(0.15 * deviation + 1e-6);
        expect(Math.abs(sampledDeviation - deviation)).toBeLessThan(0.1 * deviation + 1e-6);
        // One that is the same for all but for rounding goes together with nothing.
        deviations.push(deviation > 1e-4 ? deviation : Infinity);
    }
    const even = (rows: readonly number[][]) => rows.map((row) => row.map((x, i) => x / deviations[i]));
    const [a, b] = [even(actual), even(expected)];
    for (let i = 0; i < width; i++) {
        for (let j = 0; j < i; j++) {
            for (const sign of [1, -1]) {
                const together = (rows: readonly number[][]) => spread(rows.map((row) => row[i] + sign * row[j]))[1];
                expect(Math.abs(together(a) - together(b))).toBeLessThan(0.15);
            }
        }
    }
    const distance = apart(b);
    expect(Math.abs(apart(a) - distance)).toBeLessThan(0.2 * distance + 1e-3);
}

/** How {@link expectSameAsCpu} plays a system. */
export interface Play {
    /** Called before every frame, `frame` of them in. */
    drive?: (system: ParticleSystem, frame: number) => void;
    frames?: number;
    /** Length of a frame in seconds, a step unless given. */
    delta?: number;
}

/**
 * Plays a system on the CPU, has its kernels run the same steps, and expects the same instances.
 * Without a tolerance of its own, up to what 32-bit floats make of the sums.
 */
export function expectSameAsCpu(
    scene: Scene,
    parameters: Parameters,
    {drive = tilt, frames = 18, delta = 1 / 60}: Play = {}
): void {
    const ps = burstSystem(scene, parameters);
    const renderer = new BatchedRenderer('cpu', scene);
    renderer.addSystem(ps);
    drive(ps, 0);
    const kernels = new KernelRun(ps);
    // Called once a step.
    const stepped = jest.spyOn(ps.emitterShape, 'update');
    let steps = 0;
    for (let frame = 0; frame < frames; frame++) {
        drive(ps, frame);
        renderer.update(delta);
        if (steps === 0 && stepped.mock.calls.length > 0) {
            kernels.newborns(COUNT);
        }
        kernels.step(stepped.mock.calls.length - steps);
        steps = stepped.mock.calls.length;
    }
    kernels.dispatch(ps.simulationResidual * 60);
    const expected = drawnInstances(renderer.batches[0].mesh, kernels.program.layout);
    expect(expected).toHaveLength(COUNT);
    expected.forEach((row, i) => {
        const instance = kernels.instance(i);
        const {rotation} = instance;
        if (rotation?.length === 4) {
            // A quaternion and its negative are one turn.
            const before = Object.keys(instance).indexOf('rotation');
            const from = Object.values(instance).slice(0, before).flat().length;
            const same = rotation.reduce((sum, x, k) => sum + x * row[from + k], 0) >= 0;
            instance.rotation = same ? rotation : rotation.map((x) => -x);
        }
        expectNear(Object.values(instance).flat(), row);
    });
    stepped.mockRestore();
    renderer.dispose();
    ps.dispose();
}
