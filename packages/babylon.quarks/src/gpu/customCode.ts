import type {
    Behavior,
    Color4Like,
    ColorGenerator,
    EmitterShape,
    FunctionColorGenerator,
    FunctionValueGenerator,
    ValueGenerator,
    Vector2Like,
    Vector3Like,
} from 'quarks.core';
import type {AnyColorGenerator, GeneratorCode, ScalarGenerator} from './codecs/generators';
import type {CompileError} from './ComputeDevice';
import type {CustomText, KernelBuilder, ProgramBuilder, ValueScope, WgslType, WriteParameter} from './ProgramBuilder';
import {kernelNames} from './wgslLibrary';

// The WGSL an author gives a class of his own, and how it gets into the kernels: its text is checked
// and renamed, and becomes a function that is passed all it may see and returns what it has set.

/**
 * A value that custom WGSL reads as `input.<name>`, Niagara's module input. `value` gets the behavior,
 * shape or generator the code runs for and is called again all the time, so an edit takes effect at once
 * and compiles nothing: for a behavior's `update` after the `frameUpdate` of the step, for a birth when
 * the particle is emitted, for a generator once a frame. It has to work from the constructor on, before
 * any `frameUpdate`, and not rely on `initialize`, which a system on the GPU never calls.
 *
 * `'value'` and `'color'` are generators, for a number or a colour that an artist may want a curve or a
 * random range for. The code calls one with the time in [0, 1] to read it at, `input.strength(t)`, and
 * gets an `f32`, or a `vec4f` of red, green, blue and alpha. `value` gives the same generator each time.
 * A random range keeps its choice for the particle's life, as it does in `particle.memory`; no `startGen`
 * is needed.
 */
export type WGSLInput<T> =
    | {readonly type: 'f32'; value(self: T): number}
    | {readonly type: 'vec2f'; value(self: T): Vector2Like}
    | {readonly type: 'vec3f'; value(self: T): Vector3Like}
    | {readonly type: 'vec4f'; value(self: T): (Vector3Like & {w: number}) | Color4Like}
    | {readonly type: 'value'; value(self: T): ValueGenerator | FunctionValueGenerator}
    | {readonly type: 'color'; value(self: T): ColorGenerator | FunctionColorGenerator};

/**
 * The WGSL version of a behavior, in the static field `wgsl` of its class: VFX Graph's Custom HLSL
 * block. A system that has the behavior can then be simulated on the GPU, see
 * {@link ParticleSystem.simulationTarget}. It has to do what the JavaScript does, which goes on
 * running wherever the system is simulated on the CPU. A subclass does not inherit it: it has its
 * own, or `static readonly wgsl = Base.wgsl`. The names the code can use are in docs/EXTENDING.md.
 */
export interface BehaviorWGSL<T extends Behavior = Behavior> {
    /** What the code reads of the behavior, as `input.<name>`. */
    readonly inputs?: {readonly [name: string]: WGSLInput<T>};
    /** What the behavior keeps in each particle, as `memory.<name>`; 0 until the code sets it. */
    readonly memory?: {readonly [name: string]: 'f32' | 'vec3f' | 'vec4f'};
    /** The statements that do what `initialize` does, for a particle just born. */
    readonly initialize?: string;
    /** The statements that do what `update` does, for a living particle, each step. */
    readonly update?: string;
    /** Functions, constants and structs the statements use; they see no more than they are passed. */
    readonly functions?: string;
}

/** The WGSL version of an emitter shape, in the static field `wgsl` of its class; see {@link BehaviorWGSL}. */
export interface EmitterShapeWGSL<T extends EmitterShape = EmitterShape> {
    /** What the code reads of the shape, as `input.<name>`. */
    readonly inputs?: {readonly [name: string]: WGSLInput<T>};
    /**
     * The statements that do what `initialize` does: set `particle.position` and, scaled by
     * `particle.startSpeed`, `particle.velocity`. The shape's `transform`, if it has one, comes after.
     */
    readonly initialize: string;
    /** As {@link BehaviorWGSL.functions}. */
    readonly functions?: string;
}

/**
 * The WGSL version of a value or colour generator, in the static field `wgsl` of its class: VFX
 * Graph's Custom HLSL operator. It serves where a behavior reads the generator; a start value of its
 * own kind keeps the system on the CPU. See {@link BehaviorWGSL}.
 */
export interface GeneratorWGSL<T = unknown> {
    /** What the code reads of the generator, as `input.<name>`. */
    readonly inputs?: {readonly [name: string]: WGSLInput<T>};
    /** The statements that do what `genValue` or `genColor` does: return an `f32` or a `vec4f` for `t`. */
    readonly value: string;
    /** As {@link BehaviorWGSL.functions}. */
    readonly functions?: string;
}

/** What the three descriptions have in common. */
interface Description {
    readonly inputs?: {readonly [name: string]: WGSLInput<never>};
    readonly functions?: string;
}

const hasOwn = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);

/** What the class `type` itself has in its static field `wgsl`. */
function ownWgsl(type: unknown): object | undefined {
    const wgsl: unknown = typeof type === 'function' && hasOwn(type, 'wgsl') && (type as {wgsl?: unknown}).wgsl;
    return typeof wgsl === 'object' ? (wgsl ?? undefined) : undefined;
}

/** The methods whose work the WGSL does, which an instance may have been given though its class has none. */
const HOOKS = ['initialize', 'update', 'updateAll', 'genValue', 'genColor'];

/**
 * The WGSL description of `owner`, which is its very class's: a subclass may have changed any of the
 * JavaScript, and so may an instance with a method of its own. Why there is none that holds for it,
 * as a whole reason, or undefined where nobody meant to give one.
 */
function wgslOf(owner: object, name: string): object | string | undefined {
    const prototype = Object.getPrototypeOf(owner) as object | null;
    if (prototype === null || !hasOwn(prototype, 'constructor')) {
        return undefined;
    }
    const type = prototype.constructor;
    const wgsl = ownWgsl(type);
    if (wgsl === undefined) {
        for (let base: unknown = Object.getPrototypeOf(type); base; base = Object.getPrototypeOf(base)) {
            if (ownWgsl(base) !== undefined) {
                return `${type.name}: inherits the WGSL of ${(base as {name: string}).name}, which may not hold for it`;
            }
        }
        return undefined;
    }
    const set = Object.keys(owner).find(
        (key) =>
            (key in prototype || HOOKS.includes(key)) && typeof (owner as Record<string, unknown>)[key] === 'function'
    );
    return set === undefined ? wgsl : `${name}: its ${set} is set on the instance, and its WGSL is the class's`;
}

/** Whether the WGSL of `behavior` names `field` of the particle. @internal */
export function namesField(behavior: object, field: string): boolean {
    const wgsl = wgslOf(behavior, '');
    if (typeof wgsl !== 'object') {
        return false;
    }
    const {initialize = '', update = ''} = wgsl as BehaviorWGSL;
    return new RegExp(`\\bparticle\\s*\\.\\s*${field}\\b`).test(withoutComments(`${initialize}\n${update}`));
}

/** Descriptions whose WGSL did not compile, and why: the next system with one need not try. */
const failures = new WeakMap<object, string>();

/**
 * Has `write` put the WGSL of `owner` into the program, and returns what that does. Without WGSL that
 * could run, the program is rejected instead: `owner` goes by `name` in the reason, and by `kind`, as
 * in `a behavior`, where its class says nothing of WGSL.
 * @internal
 */
export function withCustomCode<W extends object, R>(
    program: ProgramBuilder,
    owner: object,
    name: string,
    kind: string,
    write: (wgsl: W) => R
): R | undefined {
    const wgsl = wgslOf(owner, name);
    program.guard(() => wgslOf(owner, name) === wgsl);
    if (wgsl === undefined) {
        program.reject(`${kind} of its own kind (${name})`);
    } else if (typeof wgsl === 'string') {
        program.reject(wgsl);
    } else if (failures.has(wgsl)) {
        program.reject(`${name}: ${failures.get(wgsl)}`);
    } else {
        try {
            return write(wgsl as W);
        } catch (error) {
            program.reject(`${name}: its WGSL ${messageOf(error)}`);
        }
    }
    return undefined;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What the text of a hook may name. `@` stands for the number of the text until that is known. */
interface Names {
    /** Fields of `particle` it may set, and those it may only read. */
    readonly writable: readonly string[];
    readonly readable: readonly string[];
    /** Its inputs: whether each is a generator. */
    readonly inputs: ReadonlyMap<string, boolean>;
    readonly memory: readonly string[];
    /** Names its `functions` declare. */
    readonly own: ReadonlySet<string>;
}

interface Rewritten {
    readonly code: string;
    /** What it named, as `particle.age`, `input.drag`, `memory.heading`. */
    readonly used: ReadonlySet<string>;
}

const SWIZZLE = /^(?:[xyzw]{1,4}|[rgba]{1,4})$/;
/** Names of the library that `functions` cannot take for its own. */
const PUBLIC = ['particle', 'input', 'memory', 'random'];
/** How the names begin that are written around the text. */
const GENERATED = /^(?:particle_|c\d)/;
// A number first, for `1.f` not to read as a member. No lookbehind: Safari 15 has none, and one in a literal
// would keep the whole bundle from loading there.
const NAMES = /\d[\w.]*|(\.\s*)?\b(?:(particle|input|memory)\b(?:\s*\.\s*([A-Za-z_]\w*)(\s*\()?)?|([A-Za-z_]\w*))/g;

/** The text with a space for each comment; those of WGSL can hold others. One without its end leaves its start. */
function withoutComments(text: string): string {
    let code = '';
    let at = 0;
    for (let depth = 0; ;) {
        const mark = depth > 0 ? /\/\*|\*\//g : /\/\/.*|\/\*/g;
        mark.lastIndex = at;
        const found = mark.exec(text);
        if (found === null) {
            return code + (depth > 0 ? '/*' : text.slice(at));
        }
        if (depth === 0) {
            code += `${text.slice(at, found.index)} `;
        }
        depth += found[0] === '/*' ? 1 : found[0] === '*/' ? -1 : 0;
        at = mark.lastIndex;
    }
}

/** The text without comments, which Babylon's preprocessor parts at a `;`, and safe to put into a kernel. */
function cleanCode(text = ''): string {
    const code = withoutComments(text).trim();
    if (/[@#]|\bvar\s*</.test(code)) {
        throw new Error('may have no attribute, directive or var<…>');
    }
    if (code.endsWith('/*')) {
        throw new Error('has a comment without its end');
    }
    const open: string[] = [];
    for (const letter of code) {
        const closes = ')]}'.indexOf(letter);
        if ('([{'.includes(letter)) {
            open.push(letter);
        } else if (closes >= 0 && open.pop() !== '([{'[closes]) {
            open.push(letter);
            break;
        }
    }
    if (open.length > 0) {
        throw new Error('has a bracket without its pair');
    }
    return code;
}

/** The names `functions`, cleaned, declares; what stands within braces is no one else's. */
function declaredNames(functions: string): Set<string> {
    let outer = functions;
    for (let before = ''; before !== outer;) {
        before = outer;
        outer = outer.replace(/\{[^{}]*\}/g, ';');
    }
    const own = new Set<string>();
    for (const declaration of outer.split(';').filter((part) => part.trim())) {
        const name = /^\s*(?:fn|const|struct|alias)\s+([A-Za-z_]\w*)/.exec(declaration)?.[1];
        if (name === undefined) {
            throw new Error('has something else than a fn, const, struct or alias among its functions');
        }
        if (PUBLIC.includes(name)) {
            throw new Error(`declares ${name}, a name of the library`);
        }
        own.add(name);
    }
    // `.g` is left alone, as it reads a vector: then `g` cannot be both a name and a member.
    for (const [, members] of functions.matchAll(/\bstruct\s+\w+\s*\{([^{}]*)\}/g)) {
        for (const [, member] of members.matchAll(/(\w+)\s*:/g)) {
            if (own.has(member) && SWIZZLE.test(member)) {
                throw new Error(`has ${member} for a name and for a member of a struct`);
            }
        }
    }
    return own;
}

/** `code`, cleaned, as it stands in the kernel. With `helpers` it is the `functions`, where the spaces are no names. */
function rewrite(code: string, names: Names, helpers = false): Rewritten {
    const used = new Set<string>();
    const rename = (name: string) =>
        names.own.has(name) || kernelNames.has(name) || GENERATED.test(name) ? `c@_${name}` : name;
    const known = (space: string, list: Iterable<string>, name: string) => {
        const all = Array.from(list);
        if (!all.includes(name)) {
            throw new Error(`reads ${space}.${name}, which is none of ${all.join(', ') || 'its names'}`);
        }
        used.add(`${space}.${name}`);
    };
    const replace = (all: string, dot = '', space?: string, member?: string, call = '', name?: string): string => {
        if (name !== undefined) {
            return dot + (dot && SWIZZLE.test(name) ? name : rename(name));
        }
        if (space === undefined) {
            return all;
        }
        if (dot || helpers) {
            return member === undefined
                ? all
                : `${dot}${space}.${SWIZZLE.test(member) ? member : rename(member)}${call}`;
        }
        if (member === undefined) {
            throw new Error(`uses ${space} as a whole, not ${space}.<name>`);
        }
        if (space === 'particle') {
            known(space, [...names.writable, ...names.readable], member);
            return (names.writable.includes(member) ? 'particle.' : 'particle_') + member + call;
        }
        if (space === 'memory') {
            known(space, names.memory, member);
            return `particle.memory_${member}${call}`;
        }
        known(space, names.inputs.keys(), member);
        const generator = names.inputs.get(member)!;
        if (generator !== (call !== '')) {
            throw new Error(generator ? `has to call input.${member}(t)` : `calls input.${member}, which is a value`);
        }
        return generator ? `c@Read_${member}(input, ` : `input.${member}_`;
    };
    // The library's functions are looked for by their name and a bracket.
    return {code: code.replace(NAMES, replace).replace(/\brandom\s+\(/g, 'random('), used};
}

/** The method that reads each type of input which is a generator. */
const GENERATES: {readonly [type: string]: string} = {value: 'genValue', color: 'genColor'};
/** How many numbers each of the others is. */
const SIZES: {readonly [type: string]: number} = {f32: 1, vec2f: 2, vec3f: 3, vec4f: 4};

/** Whether an input is read by a call. */
const isGenerator = (type: string) => type in GENERATES;

/** Number `i` of the `size` that `value` has to be; a colour has its own names for them. */
function numberOf(value: unknown, size: number, i: number): unknown {
    const from = value as Record<string, unknown> | null | undefined;
    return size === 1 ? value : (from?.['xyzw'[i]] ?? (size === 4 ? from?.['rgba'[i]] : undefined));
}

/** Whether `value` is of an input's type. */
function fits(type: string, value: unknown): boolean {
    if (isGenerator(type)) {
        const generator = value as Record<string, unknown> | null | undefined;
        return (
            typeof generator?.[GENERATES[type]] === 'function' && /^(?:value|function)$/.test(String(generator.type))
        );
    }
    const size = SIZES[type];
    for (let i = 0; i < size; i++) {
        if (typeof numberOf(value, size, i) !== 'number') {
            return false;
        }
    }
    return size > 0;
}

/** What is wrong with an input of `owner` now, or nothing; `inFull` with what it throws, which can differ each time. */
function faultOf(owner: object, input: WGSLInput<never>, inFull = false): string {
    const {type} = input;
    try {
        const now = input.value(owner as never);
        if (!fits(type, now)) {
            return `is not of its type, ${type}`;
        }
        return isGenerator(type) && input.value(owner as never) !== now ? 'gives another generator each time' : '';
    } catch (error) {
        return `throws${inFull ? `: ${messageOf(error)}` : ''}`;
    }
}

/** The value of an input; undefined when it throws, which is no reason for a frame to. */
function readInput(owner: object, input: WGSLInput<never>): unknown {
    try {
        return input.value(owner as never);
    } catch {
        return undefined;
    }
}

/** What writes the value an input has by then: 0 for one that has turned out bad, until the next look at it. */
function inputWriter(owner: object, input: WGSLInput<never>): WriteParameter {
    const size = SIZES[input.type];
    return (out, at) => {
        const value = readInput(owner, input);
        for (let i = 0; i < size; i++) {
            const number = numberOf(value, size, i);
            out[at + i] = typeof number === 'number' ? number : 0;
        }
    };
}

/** The input a custom function is passed, while it is put together: a struct of what its code and its generators read. */
class InputScope implements ValueScope {
    readonly members: string[] = [];
    readonly values: string[] = [];

    /** @param kernel - Where the function is called from. */
    constructor(private readonly kernel: KernelBuilder) {}

    add(name: string, type: WgslType, value: string): void {
        this.members.push(`${name}: ${type},`);
        this.values.push(value);
    }

    local(type: WgslType, expression: string): string {
        // The author's names end in a `_`.
        let at = this.values.indexOf(expression);
        if (at < 0) {
            at = this.values.length;
            this.add(`g${at}`, type, expression);
        }
        return `input.g${at}`;
    }

    frame(type: WgslType, write: WriteParameter): string {
        return this.local(type, this.kernel.frame(type, write));
    }

    /** The kept one at a birth too: what is chosen there holds for the particle's life. */
    choice(owner: object): string {
        return this.keptRoll(owner);
    }

    keptRoll(owner: object, name?: string): string {
        return this.local('f32', this.kernel.keptRoll(owner, name));
    }

    rollNumber(owner: object, name?: string): string {
        return this.kernel.rollNumber(owner, name);
    }
}

/** What writes the stock generators, for the codecs that import this module to hand in. @internal */
export interface GeneratorCodecs {
    readonly value: (program: ProgramBuilder, scope: ValueScope, read: () => ScalarGenerator) => GeneratorCode;
    readonly color: (program: ProgramBuilder, scope: ValueScope, read: () => AnyColorGenerator) => GeneratorCode;
}

/** Whose code is written, and where it is called. @internal */
export interface CustomSite {
    readonly program: ProgramBuilder;
    readonly kernel: KernelBuilder;
    readonly owner: object;
    /** What the owner goes by in a reason. */
    readonly name: string;
    /** Declares a parameter the kernel reads an input from, which is one of the step; else `kernel.frame` does. */
    readonly parameter?: (type: WgslType, write: WriteParameter) => string;
    readonly generators: GeneratorCodecs;
}

/** The inputs of `wgsl` a text names, in WGSL: the struct with what reads its generators, and the value passed. */
function writeInputs(site: CustomSite, wgsl: Description, used: ReadonlySet<string>): {source: string; value: string} {
    const {program, owner, kernel, parameter = kernel.frame.bind(kernel)} = site;
    const scope = new InputScope(kernel);
    const reads: string[] = [];
    for (const [name, input] of Object.entries(wgsl.inputs ?? {})) {
        if (!used.has(`input.${name}`)) {
            continue;
        }
        const fault = faultOf(owner, input);
        program.guard(() => faultOf(owner, input) === fault);
        if (fault) {
            program.reject(`${site.name}: its input ${name} ${faultOf(owner, input, true)}`);
        } else if (isGenerator(input.type)) {
            const write = site.generators[input.type as 'value'];
            const code = write(program, scope, () => readInput(owner, input) as ScalarGenerator);
            const type = input.type === 'value' ? 'f32' : 'vec4f';
            reads.push(`fn c@Read_${name}(input: c@Input, t: f32) -> ${type} {\nreturn ${code('t')};\n}`);
        } else {
            const type = input.type as WgslType;
            scope.add(`${name}_`, type, parameter(type, inputWriter(owner, input)));
        }
    }
    if (reads.length > 0 && scope.members.length === 0) {
        // A curve is in the tables and passes nothing, and WGSL has no struct without a member.
        scope.local('u32', '0u');
    }
    return scope.members.length === 0
        ? {source: '', value: ''}
        : {
              source: [`struct c@Input {\n${scope.members.join('\n')}\n}`, ...reads].join('\n'),
              value: `c@Input(${scope.values.join(', ')})`,
          };
}

/** A roll number no step has for the count of steps its seed goes by: no particle lives so many. */
const BIRTH_SEED = 0x80000000;

/** The seed of `random()` in a hook that runs at a birth. @internal */
export const birthSeed = (program: ProgramBuilder): string => `hashPair(p.seed, ${BIRTH_SEED + program.claimRoll()}u)`;

/** A field of `particle` as a hook has it. @internal */
export interface CustomField {
    readonly type: 'f32' | 'vec3f' | 'vec4f' | 'bool';
    /** The expression for what it is before the hook. */
    readonly value: string;
    /** The statement that takes up what the hook made of it, an expression; without, `value` is assigned to. */
    readonly store?: (next: string) => string;
}

/** Statements that work on a particle, and what they have of it. @internal */
export interface CustomHook {
    /** Names its function: a word with a capital. */
    readonly name: string;
    readonly code: string | undefined;
    /** Fields it may set, and those it may only read. */
    readonly writable: {readonly [name: string]: CustomField};
    readonly readable: {readonly [name: string]: CustomField};
    readonly memory?: BehaviorWGSL['memory'];
    /** Whether it has `delta`. */
    readonly steps: boolean;
    /** The seed its `random()` goes by, an expression; asked for only if it rolls. */
    readonly seed: () => string;
}

/**
 * Writes the function of a hook and returns the statements that call it, with what its code names, as
 * `particle.position`. Undefined where it has no code. Throws what is
 * wrong with its text, to be said after `its WGSL`.
 * @internal
 */
export function customHook(
    site: CustomSite,
    wgsl: Description,
    hook: CustomHook
): {code: string; used: ReadonlySet<string>} | undefined {
    const {program, owner} = site;
    const {name, writable, readable, memory = {}} = hook;
    const functions = cleanCode(wgsl.functions);
    const names: Names = {
        writable: Object.keys(writable),
        readable: Object.keys(readable),
        inputs: new Map(Object.entries(wgsl.inputs ?? {}).map(([key, {type}]) => [key, isGenerator(type)])),
        memory: Object.keys(memory),
        own: declaredNames(functions),
    };
    const {code, used} = rewrite(cleanCode(hook.code), names);
    const members: string[] = [];
    const values: string[] = [];
    const stores: string[] = [];
    const carry = (member: string, {type, value, store}: CustomField) => {
        const next = `next.${member}`;
        members.push(`${member}: ${type},`);
        values.push(value);
        stores.push(store?.(next) ?? `${value} = ${next};`);
    };
    for (const field of names.writable.filter((one) => used.has(`particle.${one}`))) {
        carry(field, writable[field]);
    }
    for (const field of names.memory.filter((one) => used.has(`memory.${one}`))) {
        const type = memory[field];
        if (!['f32', 'vec3f', 'vec4f'].includes(type)) {
            throw new Error(`has memory.${field} of type ${type}, and not f32, vec3f or vec4f`);
        }
        carry(`memory_${field}`, {type, value: program.uniqueState(`${field}_`, type, owner)});
    }
    if (stores.length === 0) {
        if (code === '') {
            return undefined;
        }
        // Left out, one that sets a field it may only read would do so unheard.
        throw new Error(`sets none of ${[...names.writable, ...names.memory].join(', ')}`);
    }

    const helpers = /\bc@_/.test(code) ? rewrite(functions, names, true).code : '';
    const inputs = writeInputs(site, wgsl, used);
    const parameters = ['c@Given: c@Particle'];
    const given = [`c@Particle(${values.join(', ')})`];
    const pass = (parameter: string, value: string) => {
        parameters.push(parameter);
        given.push(value);
    };
    if (inputs.value) {
        pass('input: c@Input', inputs.value);
    }
    if (hook.steps && /\bdelta\b/.test(code)) {
        pass('delta: f32', 'DT');
    }
    for (const field of names.readable.filter((one) => used.has(`particle.${one}`))) {
        pass(`particle_${field}: ${readable[field].type}`, readable[field].value);
    }
    const rolls = /\brandom\(/.test(code + helpers);
    if (rolls) {
        pass('c@Seed: u32', hook.seed());
    }
    // The author's statements are in a block of their own, where a local of theirs can hide a parameter.
    const body = [
        rolls && 'randomSeed = c@Seed;',
        'var particle = c@Given;',
        `{\n${code.replace(/\breturn\s*;/g, 'return particle;')}\n}`,
        'return particle;',
    ];
    const call = program.custom(
        [
            `struct c@Particle {\n${members.join('\n')}\n}`,
            inputs.source,
            helpers,
            `fn c@${name}(${parameters.join(', ')}) -> c@Particle {\n${body.filter(Boolean).join('\n')}\n}`,
        ],
        `c@${name}`,
        {wgsl, name: site.name}
    );
    return {code: [`let next = ${call(`c@${name}(${given.join(', ')})`)};`, ...stores].join('\n'), used};
}

/** The general reason kernels do not run. */
const NOT_COMPILED = 'the compute shaders could not be compiled';

/**
 * Why kernels with `customs` in them, whose own are in `sources`, do not run: each custom code the
 * first error is in, by name. It is not tried again. An error that is in none of them, or that
 * nothing is known of, gives the general reason.
 * @internal
 */
export function whyNotCompiled(
    customs: ReadonlyMap<string, CustomText>,
    sources: string,
    error: CompileError | undefined
): string[] {
    const texts = Array.from(customs.values());
    // The last of the marks up to the line of the error says whose that is.
    const number = error && Array.from(error.upTo.matchAll(/\balias c(\d+)Text\b|\bfn main\b/g)).pop()?.[1];
    if (error !== undefined && number !== undefined) {
        const why = `its WGSL does not compile: ${inAuthorsWords(error.message)}`;
        return texts[Number(number)].owners.map(({wgsl, name}) => {
            failures.set(wgsl, why);
            return `${name}: ${why}`;
        });
    }
    const inThem = texts.filter((_, i) => sources.includes(`alias c${i}Text`));
    const names = new Set(inThem.flatMap(({owners}) => owners.map(({name}) => name)));
    return [
        names.size === 0 ? NOT_COMPILED : `${NOT_COMPILED}, with the WGSL of ${Array.from(names).join(', ')} in them`,
    ];
}

/** The compiler's message with the names as they are in the author's text. */
function inAuthorsWords(message: string): string {
    return message
        .replace(/\bc\d+Read_/g, 'input.')
        .replace(/\bc\d+_/g, '')
        .replace(/\bparticle_/g, 'particle.')
        .replace(/\bmemory_/g, 'memory.');
}
