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
import type {CustomText, ProgramBuilder, ValueScope, WgslType, WriteParameter} from './ProgramBuilder';
import {kernelNames} from './wgslLibrary';

// The WGSL an author gives a class of his own, and how it gets into the kernels: its text is checked
// and renamed, and becomes a function that is passed all it may see and returns what it has set.

/**
 * A value that custom WGSL reads as `input.<name>`, Niagara's module input. `value` gets the behavior,
 * shape or generator the code runs for and is called again all the time, so an edit takes effect at once
 * and compiles nothing: for a behavior's `update` after the `frameUpdate` of the step, for a birth when
 * the particle is emitted, once for all that are born together, for a generator once a frame. It has to work from the constructor on, before
 * any `frameUpdate`, and not rely on `initialize`, which a system on the GPU never calls.
 *
 * `'value'` and `'color'` are generators, for a number or a colour that an artist may want a curve or a
 * random range for. The code calls one with the time in [0, 1] to read it at, `input.strength(t)`, and
 * gets an `f32`, or a `vec4f` of red, green, blue and alpha. `value` gives the same generator each time.
 * The numbers in it are read once a frame for an `update`, which can be several steps: one that
 * `frameUpdate` moves belongs in an `'f32'` or a vector.
 * A random range keeps its choice for the particle's life, as it does in `particle.memory`; no `startGen`
 * is needed.
 */
export type WGSLInput<T> =
    | {
          /** A number, an `f32`. */
          readonly type: 'f32';
          /** The number, now. */
          value(self: T): number;
      }
    | {
          /** Two numbers, a `vec2f`. */
          readonly type: 'vec2f';
          /** The vector, now. */
          value(self: T): Vector2Like;
      }
    | {
          /** Three numbers, a `vec3f`. */
          readonly type: 'vec3f';
          /** The vector, now. */
          value(self: T): Vector3Like;
      }
    | {
          /** Four numbers or a colour, a `vec4f`. */
          readonly type: 'vec4f';
          /** The vector or the colour, now. */
          value(self: T):
              | (Vector3Like & {
                    /** The fourth number. */
                    w: number;
                })
              | Color4Like;
      }
    | {
          /** A generator of a number, called as `input.<name>(t)`. */
          readonly type: 'value';
          /** The generator, the same one each time. */
          value(self: T): ValueGenerator | FunctionValueGenerator;
      }
    | {
          /** A generator of a colour, called as `input.<name>(t)`. */
          readonly type: 'color';
          /** The generator, the same one each time. */
          value(self: T): ColorGenerator | FunctionColorGenerator;
      };

/**
 * The WGSL version of a behavior, in the static field `wgsl` of its class: VFX Graph's Custom HLSL
 * block. A system that has the behavior can then be simulated on the GPU, see
 * {@link ParticleSystem.simulationTarget}. It has to do what the JavaScript does, which goes on
 * running wherever the system is simulated on the CPU. The field holds one object, not a getter that
 * makes it anew. A subclass does not inherit it: it has its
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
const HOOKS = ['initialize', 'update', 'updateAll', 'genValue', 'genColor', 'reroll'];

/**
 * The WGSL description of `owner`, which is its very class's: a subclass may have changed any of the
 * JavaScript, and so may an instance with a method of its own. Why there is none that holds for it,
 * as a whole reason, or undefined where nobody meant to give one.
 */
function wgslOf(owner: object | undefined, name: string): object | string | undefined {
    const prototype = owner && (Object.getPrototypeOf(owner) as object | null);
    if (!prototype || !hasOwn(prototype, 'constructor')) {
        return undefined;
    }
    const type = prototype.constructor;
    let base = type as {name: string} | null;
    while (base && ownWgsl(base) === undefined) {
        base = Object.getPrototypeOf(base) as typeof base;
    }
    if (!base) {
        return undefined;
    }
    if (base !== type) {
        return `${type.name}: inherits the WGSL of ${base.name}, which may not hold for it`;
    }
    const wgsl = ownWgsl(type);
    if (ownWgsl(type) !== wgsl) {
        // A getter that makes one: the kernels would be written anew each frame.
        return `${name}: its wgsl is another object each time`;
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
 * Has `write` put the WGSL of the site's `owner` into the program, and returns what that does. Without
 * WGSL that could run, the program is rejected instead: `owner` goes by `name` in the reason, and by
 * `kind`, as in `a behavior`, where its class says nothing of WGSL.
 * @internal
 */
export function withCustomCode<W extends object, R>(
    {program, owner, name}: CustomSite,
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

const messageOf = (error: unknown) => String((error as Error | undefined)?.message ?? error);

/** What the text of a hook may name. `@` stands for the number of the text until that is known. */
interface Names {
    /** Fields of `particle` it may set, and those it may only read. */
    readonly writable: readonly string[];
    readonly readable: readonly string[];
    readonly inputs: NonNullable<Description['inputs']>;
    readonly memory: readonly string[];
    /** Names its `functions` declare. */
    readonly own: ReadonlySet<string>;
}

interface Rewritten {
    readonly code: string;
    /** What it named, as `particle.age`, `input.drag`, `memory.heading`. */
    readonly used: ReadonlySet<string>;
}

/** What the members of WGSL's own types go by: vectors, and what `modf` and `frexp` give. */
const BUILT_IN = /^(?:[xyzw]{1,4}|[rgba]{1,4}|fract|whole|exp)$/;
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

/** `text` with `by` in place of each `pair` of brackets, those around others too. */
function peel(text: string, pair: RegExp, by: string): string {
    const peeled = text.replace(pair, by);
    return peeled === text ? text : peel(peeled, pair, by);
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
    if (peel(code.replace(/[^()[\]{}]/g, ''), /\(\)|\[\]|\{\}/g, '')) {
        throw new Error('has a bracket without its pair');
    }
    return code;
}

/** The names `functions`, cleaned, declares; what stands within braces is no one else's. */
function declaredNames(functions: string): Set<string> {
    const own = new Set<string>();
    for (const declaration of peel(functions, /\{[^{}]*\}/g, ';')
        .split(';')
        .filter((part) => part.trim())) {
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
            if (own.has(member) && BUILT_IN.test(member)) {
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
    const known = (space: string, all: readonly string[], name: string) => {
        if (!all.includes(name)) {
            throw new Error(`reads ${space}.${name}, which is none of ${all.join(', ') || 'its names'}`);
        }
        used.add(`${space}.${name}`);
    };
    const replace = (all: string, dot = '', space?: string, member?: string, call = '', name?: string): string => {
        if (name !== undefined) {
            return dot + (dot && BUILT_IN.test(name) ? name : rename(name));
        }
        if (space === undefined) {
            return all;
        }
        if (dot || helpers) {
            return member === undefined
                ? all
                : `${dot}${space}.${BUILT_IN.test(member) ? member : rename(member)}${call}`;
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
        known(space, Object.keys(names.inputs), member);
        const generator = isGenerator(names.inputs[member].type);
        if (generator !== (call !== '')) {
            throw new Error(generator ? `has to call input.${member}(t)` : `calls input.${member}, which is a value`);
        }
        return generator ? `c@Read_${member}(input, ` : `input.${member}_`;
    };
    // The library's functions are looked for by their name and a bracket.
    return {code: code.replace(NAMES, replace).replace(/\brandom\s+\(/g, 'random('), used};
}

/** The text of a hook or a generator as it stands in the kernel, with the `functions` it uses. */
function readText(
    wgsl: Description,
    text: string | undefined,
    writable: readonly string[] = [],
    readable: readonly string[] = [],
    memory: readonly string[] = []
): Rewritten & {readonly helpers: string; readonly rolls: boolean} {
    const functions = cleanCode(wgsl.functions);
    const names = {
        writable,
        readable,
        memory,
        inputs: wgsl.inputs ?? {},
        own: declaredNames(functions),
    };
    const {code, used} = rewrite(cleanCode(text), names);
    const helpers = /\bc@_/.test(code) ? rewrite(functions, names, true).code : '';
    return {code, used, helpers, rolls: /\brandom\(/.test(code + helpers)};
}

/** The method that reads each type of input which is a generator, and what it gives. */
const GENERATES: {readonly [type: string]: readonly [method: string, type: string]} = {
    value: ['genValue', 'f32'],
    color: ['genColor', 'vec4f'],
};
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
            typeof generator?.[GENERATES[type][0]] === 'function' && /^(?:value|function)$/.test(String(generator.type))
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

/** What is handed on to custom code, while it is put together: the members of a struct, or the parameters of a function. */
class Handed {
    /** Their declarations, a line each. */
    declared = '';
    readonly values: string[] = [];

    add(name: string, type: string, value: string): void {
        this.declared += `${name}: ${type},\n`;
        this.values.push(value);
    }

    /** The code that makes struct `c@<name>` of them, or calls the function. */
    given(name: string): string {
        return `c@${name}(${this.values.join(', ')})`;
    }

    struct(name: string): string {
        return `struct c@${name} {\n${this.declared}}`;
    }
}

/** The input of a custom function, a struct of what its code and its generators read. */
class InputScope extends Handed implements ValueScope {
    /** @param outer - Where the function is called from: a kernel, or the custom code it is an input of. */
    constructor(private readonly outer: ValueScope) {
        super();
    }

    /** Passes on what `value`, an expression, is outside; returns the one for it within the function. */
    private pass(type: WgslType, value: string): string {
        // The author's names end in a `_`.
        let at = this.values.indexOf(value);
        if (at < 0) {
            at = this.values.length;
            this.add(`g${at}`, type, value);
        }
        return `input.g${at}`;
    }

    local(expression: string): string {
        return this.pass('f32', this.outer.local(expression));
    }

    frame(type: WgslType, write: WriteParameter): string {
        return this.pass(type, this.outer.frame(type, write));
    }

    /** The kept one at a birth too: what is chosen there holds for the particle's life. */
    choice(owner: object): string {
        return this.keptRoll(owner);
    }

    keptRoll(owner: object, name?: string): string {
        return this.pass('f32', this.outer.keptRoll(owner, name));
    }

    rollNumber(owner: object, name?: string): string {
        return this.outer.rollNumber(owner, name);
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
    readonly scope: ValueScope;
    readonly owner: object;
    /** What the owner goes by in a reason. */
    readonly name: string;
    readonly generators: GeneratorCodecs;
}

/**
 * The struct of the inputs of `wgsl` a text names, with what reads its generators; the function with
 * that text gets it among its `parameters`. They are read once a step if it `steps`.
 */
function writeInputs(
    site: CustomSite,
    wgsl: Description,
    used: ReadonlySet<string>,
    parameters: Handed,
    steps = false
): string {
    const {program, owner, scope: outer} = site;
    const scope = new InputScope(outer);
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
            const type = input.type as 'value';
            const code = site.generators[type](program, scope, () => readInput(owner, input) as ScalarGenerator);
            reads.push(`fn c@Read_${name}(input: c@Input, t: f32) -> ${GENERATES[type][1]} {\nreturn ${code('t')};\n}`);
        } else {
            const type = input.type as WgslType;
            const write = inputWriter(owner, input);
            scope.add(`${name}_`, type, steps ? program.step(type, write) : outer.frame(type, write));
        }
    }
    if (!scope.declared) {
        if (reads.length === 0) {
            return '';
        }
        // A curve is in the tables and passes nothing, and WGSL has no struct without a member.
        scope.add('g0', 'u32', '0u');
    }
    parameters.add('input', 'c@Input', scope.given('Input'));
    return [scope.struct('Input'), ...reads].join('\n');
}

/** A roll number no step has for the count of steps its seed goes by: no particle lives so many. */
const BIRTH_SEED = 0x80000000;

/** A field of `particle` as a hook has it. @internal */
export interface CustomField {
    readonly type: 'f32' | 'vec3f' | 'vec4f' | 'bool';
    /** The expression for what it is before the hook. */
    readonly value: string;
    /** The statement that takes up what the hook made of it, an expression; without, `value` is assigned to. */
    readonly store?: (next: string) => string;
}

/** Fields of `particle` by name. @internal */
export interface CustomFields {
    readonly [name: string]: CustomField;
}

/**
 * Writes the function of a hook, `update` if it `steps` and else `initialize`, and returns the statements
 * that call it, with what its code names, as `particle.position`. Undefined where it has no code. Throws
 * what is wrong with its text, to be said after `its WGSL`.
 * @param writable - What it may set of the particle, and `readable`, what it may only read.
 * @internal
 */
export function customHook(
    site: CustomSite,
    wgsl: BehaviorWGSL<never>,
    steps: boolean,
    writable: CustomFields,
    readable: CustomFields
): {code: string; used: ReadonlySet<string>} | undefined {
    const {program, owner} = site;
    const {memory = {}} = wgsl;
    const name = steps ? 'Update' : 'Initialize';
    const [sets, reads, keeps] = [writable, readable, memory].map(Object.keys);
    const {code, used, helpers, rolls} = readText(wgsl, steps ? wgsl.update : wgsl.initialize, sets, reads, keeps);
    const particle = new Handed();
    const stores: string[] = [];
    const carry = (member: string, {type, value, store}: CustomField) => {
        const next = `next.${member}`;
        particle.add(member, type, value);
        stores.push(store?.(next) ?? `${value} = ${next};`);
    };
    for (const field of sets.filter((one) => used.has(`particle.${one}`))) {
        carry(field, writable[field]);
    }
    for (const field of keeps.filter((one) => used.has(`memory.${one}`))) {
        const type = memory[field];
        if (!['f32', 'vec3f', 'vec4f'].includes(type)) {
            throw new Error(`has memory.${field} of type ${type}, and not f32, vec3f or vec4f`);
        }
        carry(`memory_${field}`, {type, value: program.uniqueState(`m_${field}_`, type, owner)});
    }
    if (stores.length === 0) {
        if (code === '') {
            return undefined;
        }
        // Left out, one that sets a field it may only read would do so unheard.
        throw new Error(`sets none of ${[...sets, ...keeps].join(', ')}`);
    }

    const parameters = new Handed();
    parameters.add('c@Given', 'c@Particle', particle.given('Particle'));
    const inputs = writeInputs(site, wgsl, used, parameters, steps);
    if (steps && /\bdelta\b/.test(code)) {
        parameters.add('delta', 'f32', 'DT');
    }
    for (const field of reads.filter((one) => used.has(`particle.${one}`))) {
        parameters.add(`particle_${field}`, readable[field].type, readable[field].value);
    }
    if (rolls) {
        const seed = steps ? program.stepSeed() : `hashPair(p.seed, ${BIRTH_SEED + program.claimRoll()}u)`;
        parameters.add('c@Seed', 'u32', seed);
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
            particle.struct('Particle'),
            inputs,
            helpers,
            `fn c@${name}(${parameters.declared}) -> c@Particle {\n${body.filter(Boolean).join('\n')}\n}`,
        ],
        `c@${name}`,
        {wgsl, name: site.name}
    );
    return {code: [`let next = ${call(parameters.given(name))};`, ...stores].join('\n'), used};
}

/**
 * The code of a value or colour generator of the author's own, the site's `owner`, as that of the stock
 * ones; none where the program is rejected for it. What its inputs choose at random they keep for the
 * particle's life, as they do on the CPU unless it `rerolls` them.
 * @internal
 */
export function customGenerator(site: CustomSite, type: 'value' | 'color', rerolls: boolean): GeneratorCode {
    const kind = `a ${type === 'value' ? type : 'colour'} generator`;
    const written = withCustomCode(site, kind, (wgsl: GeneratorWGSL) => {
        const {code, used, helpers, rolls} = readText(wgsl, wgsl.value);
        if (rolls || rerolls) {
            throw new Error(rolls ? 'calls random(), which a generator cannot yet' : 'has nothing for its reroll');
        }
        const parameters = new Handed();
        const inputs = writeInputs(site, wgsl, used, parameters);
        const call = site.program.custom(
            [inputs, helpers, `fn c@Value(${parameters.declared}t: f32) -> ${GENERATES[type][1]} {\n{\n${code}\n}\n}`],
            'c@Value',
            {wgsl, name: site.name}
        );
        return (t: string) => call(`c@Value(${[...parameters.values, t].join(', ')})`);
    });
    return written ?? (() => '');
}

/** Why kernels do not run, and whether that is known to be code of the user's own. @internal */
export interface Failure {
    readonly reasons: readonly string[];
    readonly blames: boolean;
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
): Failure {
    const texts = Array.from(customs.values());
    // The last of the marks up to the line of the error says whose that is.
    const number = error && Array.from(error.upTo.matchAll(/\balias c(\d+)Text\b|\bfn main\b/g)).pop()?.[1];
    if (error && number) {
        const why = `its WGSL does not compile: ${inAuthorsWords(error.message)}`;
        const reasons = texts[Number(number)].owners.map(({wgsl, name}) => {
            failures.set(wgsl, why);
            return `${name}: ${why}`;
        });
        return {reasons, blames: true};
    }
    const inThem = texts.filter((_, i) => sources.includes(`alias c${i}Text`));
    const names = Array.from(new Set(inThem.flatMap(({owners}) => owners.map(({name}) => name)))).join(', ');
    return {reasons: [NOT_COMPILED + (names && `, with the WGSL of ${names} in them`)], blames: false};
}

/** The compiler's message with the names as they are in the author's text. */
function inAuthorsWords(message: string): string {
    return message
        .replace(/\bc\d+(Read)?_/g, (_, read) => (read ? 'input.' : ''))
        .replace(/\b(particle|memory)_/g, '$1.');
}
