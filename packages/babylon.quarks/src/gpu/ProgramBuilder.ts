import {LIFE_ROLL, RollBook} from './gpuRandom';
import type {WordWriter} from './wordWriter';

/**
 * Writes the current value of a parameter into `out` at word `at`; an integer goes into
 * `integers`, the same words.
 * @internal
 */
export type WriteParameter = (out: Float32Array, at: number, integers: Uint32Array) => void;

/** A curve or gradient that samples itself into a table and counts the times it has. @internal */
export interface TableSource {
    refreshTable(): void;
    sampledTable(): Float32Array | null;
    clearTable(): void;
    readonly _tableRevision: number;
}

/** The WGSL types a parameter or a particle field can have, with their size in words. @internal */
export type WgslType = 'f32' | 'u32' | 'vec2f' | 'vec3f' | 'vec4f' | 'mat3x3f' | 'mat4x3f';

const WORDS: Record<WgslType, number> = {f32: 1, u32: 1, vec2f: 2, vec3f: 3, vec4f: 4, mat3x3f: 9, mat4x3f: 12};

/** The words of the upload before the frame parameters; see `GpuSimulation`. @internal */
export const HEADER = {
    /** Steps to run. */
    steps: 0,
    /** Number of the first of them, counted since the simulation was made. */
    firstStep: 1,
    /** Particle slots to visit. */
    slots: 2,
    /** Particles to spawn, over every record. */
    spawns: 3,
    /** Spawn records. */
    records: 4,
    /** Word the records start at. */
    recordsAt: 5,
    /** Word the steps' parameters start at. */
    stepsAt: 6,
    /** How far the display is ahead of the last step, in steps, as a float. */
    fraction: 7,
    /** Words the header takes. */
    size: 8,
} as const;

/** The words each spawn record starts with, before the parameters codecs add to it. @internal */
export const RECORD = {
    /** Particles spawned by the records before this one. */
    first: 0,
    /** The slot its first particle takes. */
    slot: 1,
    /** Serial number of its first particle, which its rolls come from with the `seed`. */
    serial: 2,
    /** The step it is born on, counted since the simulation was made. */
    step: 3,
    /** Index of its first particle within the spawn it is a part of. */
    index: 4,
    /** Word the values it shares with other spawns start at, see `ProgramBuilder.emitBlock`. */
    emitAt: 5,
    /** The system's seed, as it was when the spawn was recorded. */
    seed: 6,
    /** Words the fixed part takes. */
    size: 7,
} as const;

/** The largest finite 32-bit float, which stands for infinity on the GPU. */
const LARGEST = 3.4028234663852886e38;

interface Parameter {
    /** What it is, for {@link ParameterBlock.carryTo}. */
    readonly name: string;
    readonly type: WgslType;
    /** The word of the block it starts at. */
    readonly at: number;
    readonly write: WriteParameter;
}

/** A run of parameters laid out one after another, each with the function that writes it. @internal */
export class ParameterBlock {
    /** Words in the block. */
    size = 0;
    private readonly parameters: Parameter[] = [];

    /** Adds a parameter and returns where in the block it is. */
    add(type: WgslType, write: WriteParameter, name = ''): number {
        const at = this.size;
        this.parameters.push({name, type, at, write});
        this.size += WORDS[type];
        return at;
    }

    /**
     * Appends the block to `out` with every parameter's current value, and returns where it starts.
     * WGSL is free to assume that no number is infinite or NaN, so one that is would do something
     * else on every driver: a NaN goes up as 0, an infinity, which an effect may well have for a
     * limit it does not want, as the largest number there is.
     */
    appendTo(out: WordWriter): number {
        const base = out.append(this.size);
        for (let i = 0; i < this.parameters.length; i++) {
            ParameterBlock.write(this.parameters[i], out, base);
        }
        return base;
    }

    /**
     * Appends the block to `out` in place of one of the block `before`, which starts at word `from`
     * of `old`: with the values that one has, and the current ones of the parameters it lacks.
     */
    carryTo(out: WordWriter, before: ParameterBlock, old: WordWriter, from: number): number {
        const base = out.append(this.size);
        for (const parameter of this.parameters) {
            const {name, type, at} = parameter;
            const same = name && before.parameters.find((other) => other.name === name && other.type === type);
            if (!same) {
                ParameterBlock.write(parameter, out, base);
                continue;
            }
            for (let i = 0; i < WORDS[type]; i++) {
                out.u32[base + at + i] = old.u32[from + same.at + i];
            }
        }
        return base;
    }

    private static write({type, at, write}: Parameter, out: WordWriter, base: number): void {
        const floats = out.f32;
        write(floats, base + at, out.u32);
        if (type === 'u32') {
            return;
        }
        for (let i = base + at, end = i + WORDS[type]; i < end; i++) {
            const value = floats[i];
            if (!Number.isFinite(value)) {
                floats[i] = value > 0 ? LARGEST : value < 0 ? -LARGEST : 0;
            }
        }
    }
}

/** The expression that reads `type` from the upload at word `at`, a WGSL u32 expression. */
function readWords(type: WgslType, at: (offset: number) => string): string {
    if (type === 'u32') {
        return `frame[${at(0)}]`;
    }
    if (type === 'f32') {
        return `bitcast<f32>(frame[${at(0)}])`;
    }
    const words = Array.from({length: WORDS[type]}, (_, i) => `frame[${at(i)}]`);
    if (type === 'mat3x3f' || type === 'mat4x3f') {
        const columns: string[] = [];
        for (let i = 0; i < words.length; i += 3) {
            columns.push(`bitcast<vec3f>(vec3u(${words.slice(i, i + 3).join(', ')}))`);
        }
        return `${type}(${columns.join(', ')})`;
    }
    const size = WORDS[type];
    return `bitcast<vec${size}f>(vec${size}u(${words.join(', ')}))`;
}

/**
 * Where the code of a generator is written, and what it reads there: a kernel, or the input of
 * custom code, whose functions see no more than they are passed.
 * @internal
 */
export interface ValueScope {
    /** A value that is the same for every particle; returns the expression for it. */
    frame(type: WgslType, write: WriteParameter): string;
    /** The roll a generator makes its choice by: one of its own at a birth, else the kept one. */
    choice(owner: object): string;
    /** See {@link KernelBuilder.keptRoll}. */
    keptRoll(owner: object, name?: string): string;
    /** See {@link KernelBuilder.rollNumber}; for an expression that goes through {@link local}. */
    rollNumber(owner: object, name?: string): string;
    /** An expression of what the kernel has where the code is called; returns what stands for it there. */
    local(type: WgslType, expression: string): string;
}

/**
 * One of a program's kernels while it is written: the values it reads once at its start.
 * @internal
 */
export class KernelBuilder implements ValueScope {
    private readonly declared: string[] = [];
    private readonly rolls = new Map<number, string>();
    private readonly rollNumbers = new Map<number, string>();
    private names = 0;

    /**
     * @param block - What {@link frame} adds to.
     * @param blockAt - Where that starts in the upload, a WGSL u32 expression.
     */
    constructor(
        private readonly program: ProgramBuilder,
        private readonly prefix: string,
        private readonly block: ParameterBlock,
        private readonly blockAt: string
    ) {}

    /**
     * A value that is the same for every particle of a frame or, in the emit kernel, of a spawn,
     * read once; returns its name.
     */
    frame(type: WgslType, write: WriteParameter): string {
        const at = this.block.add(type, write);
        return this.let(readWords(type, (offset) => `${this.blockAt} + ${at + offset}u`));
    }

    /** Declares a value at the kernel's start, after the particle is read; returns its name. */
    let(expression: string): string {
        const name = `${this.prefix}${this.names++}`;
        this.declared.push(`let ${name} = ${expression};`);
        return name;
    }

    /** A name no other value of the kernel has, for a local of a block of code. */
    unique(): string {
        return `${this.prefix}${this.names++}`;
    }

    /**
     * A roll of the particle no other caller has, in [0, 1); returns its name. For what is decided
     * at a birth: a program written anew may number it otherwise. See {@link keptRoll}.
     */
    roll(): string {
        const roll = this.program.claimRoll();
        return this.rollOf(roll, `${roll}u`);
    }

    /** The roll that picks the particle's life, which the CPU repeats; returns its name. */
    lifeRoll(): string {
        return this.rollOf(LIFE_ROLL, `${LIFE_ROLL}u`);
    }

    /**
     * The roll `owner`, a generator or a behavior, makes its choice `name` by for as long as the
     * particle lives (see {@link RollBook}), in [0, 1); returns its name.
     */
    keptRoll(owner: object, name = ''): string {
        return this.rollOf(this.program.rolls.of(owner, name), this.rollNumber(owner, name));
    }

    /**
     * The number of the roll {@link keptRoll} reads, for code that rolls it from a seed of its own;
     * returns its name. A parameter, as the number is another one in each system, whose kernels
     * would have to be compiled each for itself.
     */
    rollNumber(owner: object, name = ''): string {
        const roll = this.program.rolls.of(owner, name);
        let known = this.rollNumbers.get(roll);
        if (known === undefined) {
            known = this.frame('u32', (_, at, integers) => {
                integers[at] = roll;
            });
            this.rollNumbers.set(roll, known);
        }
        return known;
    }

    /**
     * The roll of a generator that keeps its choice in the particle's memory. Read while the particle
     * lives, it is the same for every place the generator is used in, as each of them on the CPU reads
     * the last choice it made; read at the birth, right as it is made, each place has its own.
     */
    choice(owner: object): string {
        return this === this.program.emit ? this.roll() : this.keptRoll(owner);
    }

    /** The expression itself: the code stands where it is called. */
    local(_type: WgslType, expression: string): string {
        return expression;
    }

    private rollOf(roll: number, number: string): string {
        let name = this.rolls.get(roll);
        if (name === undefined) {
            name = this.let(`rand(p.seed, ${number})`);
            this.rolls.set(roll, name);
        }
        return name;
    }

    /** The declarations, one a line. */
    declarations(): string {
        return this.declared.join('\n');
    }
}

/** What is drawn of a particle that custom code may set. */
export type Look = 'size' | 'color';

/** The type of each look, and the field of the particle it starts out as. @internal */
export const LOOKS = {size: ['vec3f', 'startSize'], color: ['vec4f', 'startColor']} as const;

/** The code of a look that is kept. */
const keptLook = (look: Look) => `${look} = p.${look};`;

/** Whose custom code a text is. @internal */
export interface CustomOwner {
    /** The description it was written from, which holds the author's WGSL. */
    readonly wgsl: object;
    /** What the behavior, shape or generator goes by in a reason. */
    readonly name: string;
}

/** A piece of custom code as it stands in the kernels; see customCode.ts. @internal */
export interface CustomText {
    /** The function of it that is called from outside. */
    readonly entry: string;
    readonly source: string;
    /** More than one where classes have the same. */
    readonly owners: CustomOwner[];
}

type StateType = 'f32' | 'u32' | 'vec3f' | 'vec4f';

/** What a field holds in a particle that has lived without it. */
export interface StateOrigin {
    /** What the field is kept for, one of several of its name: a behavior, or what one is to the living. */
    readonly owner?: object;
    /** Its words, zeros unless given; and zeros if the `owner` was there without the field, see `owners`. */
    readonly words?: readonly number[];
    /** The field, one every particle has, that it starts out equal to. */
    readonly like?: string;
}

/** A field of the particle as the GPU keeps it. */
interface StateField {
    readonly name: string;
    readonly type: StateType;
    /** Its name in every program that has it, where `name` tells apart the fields of one. */
    readonly kind?: string;
    readonly origin?: StateOrigin;
}

/** The source of a word in {@link ProgramBuilder.stateFrom} that no word of the old particle has. @internal */
export const NO_WORD = 0xffffffff;

const originWord = new Uint32Array(1);
const originFloat = new Float32Array(originWord.buffer);

/**
 * What every particle is kept as. Four words a row, a vector and a number each, so nothing is
 * padded; the measuring kernel reads these three rows of any program's particles by position.
 */
const CORE_STATE: readonly StateField[] = [
    {name: 'position', type: 'vec3f'},
    // Steps lived, and how many the particle lives; a slot whose life is 0 is empty.
    {name: 'age', type: 'f32'},
    {name: 'velocity', type: 'vec3f'},
    {name: 'life', type: 'f32'},
    // Where the particle was before its last step, which the drawing carries on from.
    {name: 'previousPosition', type: 'vec3f'},
    {name: 'seed', type: 'u32'},
    {name: 'startColor', type: 'vec4f'},
    {name: 'startSize', type: 'vec3f'},
    // The step the particle was born on.
    {name: 'birth', type: 'u32'},
];

/** Reasons a system cannot be simulated on the GPU, gathered while its program is written. @internal */
export type UnsupportedReasons = string[];

/**
 * Collects what a system's settings and behaviors make of the simulation kernels: the parameters
 * they read, the state a particle keeps, the tables, the random rolls and the code. What shapes
 * the code goes into the source, so systems built alike share their compiled kernels; every number
 * is a parameter written each frame from the object it was read off, so an edit to it takes effect
 * at once, as on the CPU.
 * @internal
 */
export class ProgramBuilder {
    /** Values that hold for a frame. */
    readonly frameBlock = new ParameterBlock();
    /**
     * Values every spawn is written with as they are when it is recorded, and which seldom change
     * from one to the next, the shape's above all: spawns in a row share them.
     */
    readonly emitBlock = new ParameterBlock();
    /** Values of one simulation step. */
    readonly stepBlock = new ParameterBlock();
    /** Values of one spawn, written when it is recorded. */
    readonly recordBlock = new ParameterBlock();
    /** Run on the CPU each step, before the step's parameters are written. */
    readonly guards: Array<() => boolean> = [];
    /** Why the system has to stay on the CPU; empty when it need not. */
    readonly unsupported: UnsupportedReasons = [];
    /** Curves and gradients in the table buffer, with the word each starts at. */
    readonly tables: Array<{source: TableSource; at: number; words: number}> = [];
    /** Words of integer tables, written once: noise permutations. */
    readonly staticTables: Array<{words: Uint32Array; at: number}> = [];
    /** Words in the table buffer. */
    tableWords = 0;

    /** The kernel that writes newborn particles. */
    readonly emit = new KernelBuilder(this, 'e_', this.emitBlock, 'emitAt');
    /** The kernel that steps the particles and writes what is drawn. */
    readonly update = new KernelBuilder(this, 'u_', this.frameBlock, `${HEADER.size}u`);

    /** Code of the emit kernel that runs once the newborn is placed, in behavior order. */
    readonly births: string[] = [];
    /** Code that assigns `size`, the particle's size at `t`; empty when it keeps its start size. */
    size = '';
    /** Code that assigns `color`, as {@link size}. */
    color = '';
    /** Code that assigns `tile`, as {@link size}, and `tileStep` for instances that have it. */
    tile = '';
    /** Code that assigns `custom1`, as {@link size}. */
    custom1 = '';
    /** Code that assigns `custom2`, as {@link size}. */
    custom2 = '';
    /** The looks that the particles keep from step to step, see {@link keepLook}. */
    readonly keptLooks: Look[] = [];
    /** The most {@link size} makes of a particle's start size over its life, a factor. */
    growth: () => number = () => 1;
    /** Some behavior scales the particles' speed: they keep `speedModifier`. */
    scalesSpeed = false;
    /** A step parameter is written from the emitter's frame. */
    readsFrame = false;

    /**
     * The custom code, by its text before it has a number. That is its place here: systems built
     * alike then have the same source, whatever their classes are called.
     */
    readonly customs = new Map<string, CustomText>();
    /** Code of {@link births} may have put a newborn elsewhere, which then has not come from where it was. */
    movesNewborns = false;
    /** Code of {@link births} may have put a newborn, or sent it, farther than the spawn can tell. */
    opensBounds = false;

    private readonly stepCode: Array<string | (() => string)> = [];
    /** Whether each step's code checks first that the particle is still alive. */
    private readonly stepChecks: boolean[] = [];

    /** Who has seen every particle of this program from its birth on, whether they keep something in it or not. */
    readonly owners = new Set<object>();
    private readonly extraState: StateField[] = [];
    private nextRoll = 1;
    private stepSeeds = 0;
    /**
     * A behavior so far can end a particle within a step, which it does by making it older, so the
     * ones after it check.
     */
    endsParticles = false;

    /** @param rolls - The numbers of the rolls behaviors read, kept from one program of a system to the next. */
    constructor(readonly rolls = new RollBook()) {}

    /** Notes a reason the system cannot run on the GPU. */
    reject(reason: string): void {
        if (!this.unsupported.includes(reason)) {
            this.unsupported.push(reason);
        }
    }

    /** Has the program rebuilt once `holds` returns false: the structure it was written for changed. */
    guard(holds: () => boolean): void {
        this.guards.push(holds);
    }

    /** Whether the structure the program was written for still stands. */
    current(): boolean {
        for (let i = 0; i < this.guards.length; i++) {
            if (!this.guards[i]()) {
                return false;
            }
        }
        return true;
    }

    /**
     * A value of the step being run, written once per step; for use inside a step's code. A step
     * recorded for a program that is then written anew keeps the one that goes by the same `name`
     * there, and takes the others as they are by then.
     */
    step(type: WgslType, write: WriteParameter, name?: string): string {
        const at = this.stepBlock.add(type, write, name);
        return `(${readWords(type, (offset) => `stepAt + ${at + offset}u`)})`;
    }

    /**
     * A value of the spawn, read once by the emit kernel; returns its name in it. A spawn recorded
     * for a program that is then written anew keeps the values that go by the same `name` there.
     */
    record(name: string, type: WgslType, write: WriteParameter): string {
        const at = RECORD.size + this.recordBlock.add(type, write, name);
        return this.emit.let(readWords(type, (offset) => `recordAt + ${at + offset}u`));
    }

    /** The number of a random roll of its own, for a birth. */
    claimRoll(): number {
        return this.nextRoll++;
    }

    /**
     * The seed of rolls made anew each step, for one behavior; for use inside a step's code. Two
     * that read the same generator each make a choice of their own by it. It goes by the steps since
     * the particle was born, not since the system was made, which has run others before a restart.
     */
    stepSeed(): string {
        const nth = this.stepSeeds++;
        return `hashPair(p.seed${nth === 0 ? '' : ` + ${nth}u`}, now - p.birth)`;
    }

    /**
     * Adds a field for `owner` alone, once, its name made from `kind`; returns the expression for
     * it. A particle that has lived without it holds `words` there.
     */
    uniqueState(kind: string, type: StateType, owner: object, words?: readonly number[]): string {
        const known = this.extraState.find((field) => field.kind === kind && field.origin?.owner === owner);
        const name = known?.name ?? `${kind}${this.extraState.length}`;
        if (known === undefined) {
            this.extraState.push({name, type, kind, origin: {owner, words}});
        }
        return `p.${name}`;
    }

    /** Adds a field to the particle, once, and returns the expression that reads and writes it. */
    state(name: string, type: StateType, origin?: StateOrigin): string {
        if (!this.hasState(name)) {
            this.extraState.push({name, type, origin});
        }
        return `p.${name}`;
    }

    /** Whether the particle has field `name`. */
    hasState(name: string): boolean {
        return this.extraState.some((field) => field.name === name);
    }

    /**
     * Adds a step's code, after the ones before it; skipped for a particle one of them has ended.
     * A function is asked for its code once every behavior is in.
     */
    simulate(code: string | (() => string)): void {
        this.stepCode.push(code);
        this.stepChecks.push(this.endsParticles);
    }

    /**
     * Has the particles keep `look`, for the custom code that names it. Stock kernels work it out as
     * they draw, which a behavior cannot go by, nor change for the next step. `last_<look>` is what it
     * was before the last one.
     */
    keepLook(look: Look): void {
        const [type, like] = LOOKS[look];
        this.state(look, type, {like});
        this.state(`last_${look}`, type, {like});
        this.keptLooks.push(look);
        this[look] = keptLook(look);
    }

    /** Moves the kept looks a stock behavior has just set to where it stands in the step; to be called after each. */
    settleLooks(): void {
        for (const look of this.keptLooks) {
            if (this[look] !== keptLook(look)) {
                this.simulate(`var ${look} = p.${LOOKS[look][1]};\n{\n${this[look]}\n}\np.${look} = ${look};`);
                this[look] = keptLook(look);
            }
        }
    }

    /** The code of a simulation step, in behavior order. */
    steps(): string {
        return this.stepCode
            .map((code, i) => {
                const text = typeof code === 'string' ? code : code();
                return `${this.stepChecks[i] ? 'if (p.age < life) ' : ''}{\n${text}\n}`;
            })
            .join('\n');
    }

    /**
     * Takes up custom code made of `parts`, whose function `entry` is called from outside it. In its
     * names `@` stands for its number, as in the code that calls it; returns what puts the number there.
     */
    custom(parts: readonly string[], entry: string, owner: CustomOwner): (code: string) => string {
        // The mark does nothing but tell whose line it is where a source does not compile.
        const text = ['alias c@Text = f32;', ...parts].filter(Boolean).join('\n');
        const at = Array.from(this.customs.keys()).indexOf(text);
        const number = String(at < 0 ? this.customs.size : at);
        const numbered = (code: string) => code.replace(/@/g, number);
        if (at < 0) {
            this.customs.set(text, {entry: numbered(entry), source: numbered(text), owners: []});
        }
        const {owners} = this.customs.get(text)!;
        if (!owners.some(({wgsl, name}) => wgsl === owner.wgsl && name === owner.name)) {
            owners.push(owner);
        }
        return numbered;
    }

    /** From here on, a step's code only runs while the particle is still alive. */
    markEndsParticles(): void {
        this.endsParticles = true;
    }

    /** A table of a curve (257 words) or a gradient (1028), shared by every use of `source`; its first word. */
    table(source: TableSource, words: number): number {
        const known = this.tables.find((table) => table.source === source);
        if (known) {
            return known.at;
        }
        const at = this.tableWords;
        this.tables.push({source, at, words});
        this.tableWords += words;
        return at;
    }

    /** An integer table, shared by every use of `words`; its first word. */
    staticTable(words: Uint32Array): number {
        const known = this.staticTables.find((table) => table.words === words);
        if (known) {
            return known.at;
        }
        const at = this.tableWords;
        this.staticTables.push({words, at});
        this.tableWords += words.length;
        return at;
    }

    /** Whether the program `before` has the same integer tables, in the same places. */
    sameStaticTables(before: ProgramBuilder): boolean {
        const {staticTables} = before;
        return (
            this.staticTables.length === staticTables.length &&
            this.staticTables.every(({words, at}, i) => words === staticTables[i].words && at === staticTables[i].at)
        );
    }

    /**
     * The particle's fields in the order the struct has them: the core, then what the behaviors
     * keep, each vector of three followed by a number to fill its row.
     */
    private fields(): StateField[] {
        const vec4 = this.extraState.filter((field) => field.type === 'vec4f');
        const vec3 = this.extraState.filter((field) => field.type === 'vec3f');
        const scalars = this.extraState.filter((field) => field.type === 'f32' || field.type === 'u32');
        const fields = [...CORE_STATE, ...vec4];
        for (const vector of vec3) {
            fields.push(vector);
            const scalar = scalars.shift();
            if (scalar) {
                fields.push(scalar);
            }
        }
        return [...fields, ...scalars];
    }

    /** The particle's struct in WGSL. Programs with the same one can pass their particles on. */
    stateSource(): string {
        const fields = this.fields().map((field) => `    ${field.name}: ${field.type},`);
        return `struct Particle {\n${fields.join('\n')}\n}`;
    }

    /** The fields with the word of the particle each starts at, by WGSL's layout rules. */
    private laidOut(): Array<{field: StateField; at: number}> {
        let words = 0;
        return this.fields().map((field) => {
            if (field.type === 'vec3f' || field.type === 'vec4f') {
                words = Math.ceil(words / 4) * 4;
            }
            const at = words;
            words += WORDS[field.type];
            return {field, at};
        });
    }

    /** Words a particle takes in the buffer. */
    stateWords(): number {
        const {field, at} = this.laidOut().pop()!;
        return Math.ceil((at + WORDS[field.type]) / 4) * 4;
    }

    /** Whether a particle of the program `before` is one of this program's as it is. */
    sameState(before: ProgramBuilder): boolean {
        const {extraState} = before;
        return (
            this.extraState.length === extraState.length &&
            this.extraState.every(
                ({name, type, origin}, i) =>
                    name === extraState[i].name &&
                    type === extraState[i].type &&
                    origin?.owner === extraState[i].origin?.owner
            )
        );
    }

    /**
     * How a particle of the program `before` becomes one of this program's: for each of its words,
     * the word of the old particle that has it and, if that is {@link NO_WORD}, what it holds.
     */
    stateFrom(before: ProgramBuilder): Uint32Array {
        const pairs = new Uint32Array(this.stateWords() * 2);
        for (let i = 0; i < pairs.length; i += 2) {
            pairs[i] = NO_WORD;
        }
        const old = before.laidOut();
        const find = ({name, kind, type, origin}: StateField) =>
            old.find(
                ({field}) =>
                    field.type === type &&
                    field.origin?.owner === origin?.owner &&
                    (field.kind ?? field.name) === (kind ?? name)
            ) ?? old.find(({field}) => field.name === origin?.like);
        for (const {field, at} of this.laidOut()) {
            const source = find(field);
            const {owner, words} = field.origin ?? {};
            const holds = owner !== undefined && before.owners.has(owner) ? undefined : words;
            for (let i = 0; i < WORDS[field.type]; i++) {
                if (source !== undefined) {
                    pairs[(at + i) * 2] = source.at + i;
                } else {
                    originFloat[0] = holds?.[i] ?? 0;
                    pairs[(at + i) * 2 + 1] = originWord[0];
                }
            }
        }
        return pairs;
    }
}
