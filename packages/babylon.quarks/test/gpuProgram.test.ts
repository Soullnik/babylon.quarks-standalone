import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Quaternion as BQuaternion, Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {Scene} from '@babylonjs/core/scene';
import {
    ApplyCollision,
    ApplyForce,
    AxisAngleGenerator,
    Behavior,
    CircleEmitter,
    ColorOverLife,
    ConeEmitter,
    ConstantColor,
    EmitterMode,
    EulerGenerator,
    FrameOverLife,
    Gradient,
    IntervalValue,
    type IParticleSystem,
    Noise,
    OrbitOverLife,
    PointEmitter,
    Quaternion,
    RandomQuatGenerator,
    Rotation3DOverLife,
    RotationOverLife,
    SizeOverLife,
    SpeedOverLife,
    SpriteParticle,
    SubEmitterInheritMask,
    TurbulenceField,
    Vector3,
    Vector3Function,
    Vector4,
} from 'quarks.core';
import {gpuHash, gpuRoll, LIFE_ROLL, RollBook} from '../src/gpu/gpuRandom';
import {lifeInSteps} from '../src/gpu/LifeLedger';
import {HEADER, ParameterBlock, ProgramBuilder, RECORD, TableSource, WgslType} from '../src/gpu/ProgramBuilder';
import {BINDINGS, SpawnSource} from '../src/gpu/simulationProgram';
import {
    COPY_BINDINGS,
    COPY_SOURCE,
    fromOrdered,
    MEASURE_BINDINGS,
    MEASURE_SOURCE,
    MEASURED,
    NOT_MEASURED,
} from '../src/gpu/utilityKernels';
import {wgslFunctions} from '../src/gpu/wgslLibrary';
import {WordWriter} from '../src/gpu/wordWriter';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import type {SpawnOverrides} from '../src/system/ParticleSpawner';
import {RenderMode} from '../src/VFXBatch';
import {
    burstSystem,
    constant,
    COUNT,
    curve,
    expectNear,
    expectSameAsCpu as expectSameKernels,
    KernelRun,
    Play,
    programOf,
    spawnSource,
    tilt,
    translation,
    u,
    v,
    WgslModule,
} from './gpuTestUtils';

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

type Parameters = Partial<ParticleSystemParameters>;

const system = (parameters: Parameters = {}) => burstSystem(scene, parameters);
const expectSameAsCpu = (parameters: Parameters, play?: Play) => expectSameKernels(scene, parameters, play);
const vector4 = ({x, y, z, w}: {x: number; y: number; z: number; w: number}) => [x, y, z, w];
const vector3 = ({x, y, z}: {x: number; y: number; z: number}) => [x, y, z];

const TABLES = `@group(0) @binding(${BINDINGS.tables}) var<storage, read> tables: array<u32>;\n`;

/** The library functions `calls` names, over `tables` where they read one. */
function library(calls: string, tables = new Uint32Array(1)): WgslModule {
    const module = new WgslModule(TABLES + wgslFunctions(calls));
    module.bind(BINDINGS.tables, tables);
    return module;
}

/** The bits of floats, as the table buffer holds them. */
const bitsOf = (values: ArrayLike<number>) => new Uint32Array(Float32Array.from(values).buffer);

describe('gpuRandom', () => {
    // Worked out apart from both, with integers that do not overflow.
    const HASHES = [
        [0, 0, 0x00000000],
        [1, 0, 0x514e28b7],
        [0, 1, 0x92ca2f0e],
        [1, 1, 0x36deb503],
        [1, 2, 0x12bc8390],
        [0x80000000, 7, 0x4d90dfff],
        [123456789, 987654321, 0xc314f76a],
    ];
    const ROLLS = [
        [0, 0, 4469940],
        [1, 0, 10520554],
        [0, 1, 5532],
        [0xffffffff, 3, 15838697],
        [0x9e3779b9, 12, 15072374],
        [123456789, 40, 5870184],
    ];

    it('gives the CPU the numbers the kernels roll', () => {
        const module = library('hashPair( rand(');
        for (const [a, b, hash] of HASHES) {
            expect(gpuHash(a, b)).toBe(hash);
            expect(module.call('hashPair', u(a), u(b))).toEqual([hash]);
        }
        for (const [seed, roll, bits] of ROLLS) {
            expect(gpuRoll(seed, roll)).toBe(bits / 2 ** 24);
            expect(module.call('rand', u(seed), u(roll))).toEqual([bits / 2 ** 24]);
        }
        for (let i = 0; i < 300; i++) {
            const seed = gpuHash(i, 77);
            expect(module.call('hashPair', u(i), u(77))).toEqual([seed]);
            expect(module.call('rand', u(seed), u(i % 9))).toEqual([gpuRoll(seed, i % 9)]);
        }
    });

    it('spreads the rolls of neighbouring particles over [0, 1)', () => {
        const tenths = new Array<number>(10).fill(0);
        let together = 0;
        for (let i = 0; i < 10000; i++) {
            const roll = gpuRoll(gpuHash(1, i), LIFE_ROLL);
            expect(roll).toBeGreaterThanOrEqual(0);
            expect(roll).toBeLessThan(1);
            tenths[Math.floor(roll * 10)]++;
            together += (roll - 0.5) * (gpuRoll(gpuHash(1, i), LIFE_ROLL + 1) - 0.5);
        }
        for (const count of tenths) {
            expect(Math.abs(count - 1000)).toBeLessThan(120);
        }
        // Two rolls of one particle have nothing to do with each other.
        expect(Math.abs(together / 10000)).toBeLessThan(0.003);
    });
});

describe('WordWriter', () => {
    it('keeps what was written as it grows, floats and integers in the same words', () => {
        const words = new WordWriter(2);
        expect(words.append(2)).toBe(0);
        words.f32[0] = 1.5;
        words.u32[1] = 0xffffffff;
        const {f32, u32} = words;
        expect(words.append(7)).toBe(2);
        expect(words.length).toBe(9);
        expect(words.u32.length).toBe(16);
        expect(words.u32).not.toBe(u32);
        expect(words.f32).not.toBe(f32);
        expect(words.f32.buffer).toBe(words.u32.buffer);
        expect(words.f32[0]).toBe(1.5);
        expect(words.u32[1]).toBe(0xffffffff);
    });

    it('appends the words another has in use, and no others', () => {
        const other = new WordWriter();
        other.append(3);
        other.u32.set([7, 8, 9, 10]);
        const words = new WordWriter(1);
        words.append(1);
        expect(words.appendAll(other)).toBe(1);
        expect(words.length).toBe(4);
        expect([...words.u32]).toEqual([0, 7, 8, 9]);
    });

    it('keeps its memory when it starts over', () => {
        const words = new WordWriter(4);
        words.append(4);
        const {u32} = words;
        words.clear();
        expect(words.append(4)).toBe(0);
        expect(words.u32).toBe(u32);
    });
});

describe('ParameterBlock', () => {
    it('lays its parameters out one after another and writes what they are at the time', () => {
        const block = new ParameterBlock();
        let value = 1;
        expect(block.add('f32', (out, at) => (out[at] = value))).toBe(0);
        expect(block.add('vec3f', (out, at) => out.set([value, 2, 3], at))).toBe(1);
        expect(block.add('u32', (_, at, integers) => (integers[at] = 9))).toBe(4);
        expect(block.add('mat4x3f', () => {})).toBe(5);
        expect(block.size).toBe(17);
        const words = new WordWriter();
        words.append(2);
        expect(block.appendTo(words)).toBe(2);
        value = 5;
        expect(block.appendTo(words)).toBe(19);
        expect(words.length).toBe(36);
        expect([...words.f32.subarray(2, 6), words.u32[6]]).toEqual([1, 1, 2, 3, 9]);
        expect([...words.f32.subarray(19, 23)]).toEqual([5, 5, 2, 3]);
    });

    it('goes on with the values another block has under the same names', () => {
        const old = new ParameterBlock();
        old.add('f32', (out, at) => (out[at] = 1), 'gone');
        old.add('vec2f', (out, at) => out.set([2, 3], at), 'kept');
        old.add('f32', (out, at) => (out[at] = 4), 'retyped');
        const block = new ParameterBlock();
        block.add('u32', (_, at, integers) => (integers[at] = 7), 'retyped');
        block.add('vec2f', () => fail('read again'), 'kept');
        block.add('f32', (out, at) => (out[at] = 8), 'new');
        const from = new WordWriter();
        from.append(3);
        old.appendTo(from);
        const words = new WordWriter();
        words.append(1);
        expect(block.carryTo(words, old, from, 3)).toBe(1);
        expect([words.u32[1], ...words.f32.subarray(2, words.length)]).toEqual([7, 2, 3, 8]);
    });

    it('sends 0 for NaN and the largest number for infinity, and leaves integers as they are', () => {
        const block = new ParameterBlock();
        block.add('vec4f', (out, at) => out.set([NaN, Infinity, -Infinity, 4], at));
        // The bits of a float that is not a number.
        block.add('u32', (_, at, integers) => (integers[at] = 0xffffffff));
        const words = new WordWriter();
        block.appendTo(words);
        const largest = (2 - 2 ** -23) * 2 ** 127;
        expect([...words.f32.subarray(0, 4)]).toEqual([0, largest, -largest, 4]);
        expect(words.u32[4]).toBe(0xffffffff);
    });
});

describe('ProgramBuilder', () => {
    const TYPES: Array<[WgslType, number]> = [
        ['f32', 1],
        ['u32', 1],
        ['vec2f', 2],
        ['vec3f', 3],
        ['vec4f', 4],
        ['mat3x3f', 9],
        ['mat4x3f', 12],
    ];

    /** Has every type written as 1, 2, 3... and gives the expression that reads it by its type. */
    function writeTypes(
        add: (type: WgslType, write: (out: Float32Array, at: number, words: Uint32Array) => void) => string
    ) {
        return Object.fromEntries(
            TYPES.map(([type, size]) => [
                type,
                add(type, (floats, at, integers) => {
                    for (let i = 0; i < size; i++) {
                        (type === 'u32' ? integers : floats)[at + i] = i + 1;
                    }
                }),
            ])
        ) as Record<WgslType, string>;
    }

    /** Expects a kernel to read back what the block at `base` of `upload` was written with. */
    function expectRead(names: Record<WgslType, string>, declarations: string, upload: WordWriter) {
        const module = new WgslModule(`@group(0) @binding(1) var<storage, read> frame: array<u32>;
fn numbers() -> vec4f { ${declarations} return vec4f(${names.f32}, f32(${names.u32}), ${names.vec2f}); }
fn vectors() -> vec4f { ${declarations} return vec4f(${names.vec3f}, 0.0) + ${names.vec4f}; }
fn turned(column: u32) -> vec3f { ${declarations} return ${names.mat3x3f}[column]; }
fn placed(column: u32) -> vec3f { ${declarations} return ${names.mat4x3f}[column]; }`);
        module.bind(1, upload.u32.slice(0, upload.length));
        expect(module.call('numbers')).toEqual([1, 1, 1, 2]);
        expect(module.call('vectors')).toEqual([2, 4, 6, 4]);
        expect(module.call('turned', u(2))).toEqual([7, 8, 9]);
        expect(module.call('placed', u(3))).toEqual([10, 11, 12]);
    }

    it('has the kernels read every type of parameter as it was written', () => {
        const builder = new ProgramBuilder();
        builder.frameBlock.add('f32', () => {});
        const frame = writeTypes((type, write) => builder.update.frame(type, write));
        const upload = new WordWriter();
        upload.append(HEADER.size);
        builder.frameBlock.appendTo(upload);
        expectRead(frame, builder.update.declarations(), upload);

        // The second of two steps, and of two records.
        const step = writeTypes((type, write) => builder.step(type, write));
        upload.append(builder.stepBlock.size);
        const stepAt = builder.stepBlock.appendTo(upload);
        expectRead(step, `let stepAt = ${stepAt}u;`, upload);

        const record = writeTypes((type, write) => builder.record(type, type, write));
        upload.append(RECORD.size + builder.recordBlock.size);
        const recordAt = upload.append(RECORD.size);
        builder.recordBlock.appendTo(upload);
        expectRead(record, `let recordAt = ${recordAt}u;\n${builder.emit.declarations()}`, upload);
    });

    it('makes every roll of a birth its own, and leaves the roll of the lifetime alone', () => {
        const {emit, update} = new ProgramBuilder();
        const names = [emit.lifeRoll(), emit.roll(), emit.roll()];
        expect(emit.lifeRoll()).toBe(names[0]);
        expect(new Set(names).size).toBe(3);
        const rolls = emit
            .declarations()
            .split('\n')
            .map((line) => /rand\(p\.seed, (\d+)u\)/.exec(line)![1]);
        expect(rolls[0]).toBe(String(LIFE_ROLL));
        expect(new Set(rolls).size).toBe(3);
        expect(update.declarations()).toBe('');
        expect(new Set([emit.unique(), emit.unique(), ...names, update.unique()]).size).toBe(6);
    });

    it('rolls once for each choice of a generator, by the number its simulation gave it', () => {
        const rolls = new RollBook();
        const numbers = (...owners: Array<[object, string?]>) => {
            const builder = new ProgramBuilder(rolls);
            const names = owners.map(([owner, name]) => builder.update.keptRoll(owner, name));
            const upload = new WordWriter();
            builder.frameBlock.appendTo(upload);
            return {names, numbers: [...upload.u32.subarray(0, upload.length)], source: builder.update.declarations()};
        };
        const [a, b] = [{}, {}];
        const first = numbers([a], [b], [a], [b, 'x']);
        expect(first.names[2]).toBe(first.names[0]);
        expect(new Set(first.names).size).toBe(3);
        expect(new Set(first.numbers).size).toBe(3);
        // Beyond the rolls of any birth.
        expect(Math.min(...first.numbers)).toBeGreaterThan(1000);
        const second = numbers([b, 'x'], [a]);
        expect(second.numbers).toEqual([first.numbers[2], first.numbers[0]]);
        // The numbers are no part of the source, so systems made alike share their kernels.
        expect(numbers([{}], [{}, 'x']).source).toBe(second.source);
    });

    it('knows the words WGSL keeps a particle in, whatever the behaviors add', () => {
        const added: Array<Array<'f32' | 'u32' | 'vec3f' | 'vec4f'>> = [
            [],
            ['f32'],
            ['vec3f'],
            ['vec3f', 'f32'],
            ['f32', 'vec3f', 'u32', 'vec4f', 'vec3f', 'vec3f'],
            ['f32', 'f32', 'f32', 'f32', 'f32', 'vec4f'],
            ['vec3f', 'f32', 'f32'],
        ];
        for (const types of added) {
            const builder = new ProgramBuilder();
            const names = types.map((type) => builder.uniqueState('extra', type, {}));
            expect(new Set(names).size).toBe(types.length);
            const module = new WgslModule(
                `${builder.stateSource()}\n@group(0) @binding(0) var<storage, read_write> particles: array<Particle>;`
            );
            expect(builder.stateWords()).toBe(module.strideOf(0));
            const words = types.reduce((sum, type) => sum + {f32: 1, u32: 1, vec3f: 3, vec4f: 4}[type], 20);
            // Nothing wasted but the end of the last row, and a row for each vector of three.
            expect(builder.stateWords()).toBeGreaterThanOrEqual(words);
            expect(builder.stateWords()).toBeLessThanOrEqual(
                words + 3 + types.filter((type) => type === 'vec3f').length
            );
        }
    });

    it('adds a field behaviors share once', () => {
        const builder = new ProgramBuilder();
        expect(builder.hasState('spin')).toBe(false);
        expect(builder.state('spin', 'f32')).toBe('p.spin');
        const words = builder.stateWords();
        expect(builder.state('spin', 'f32')).toBe('p.spin');
        expect(builder.hasState('spin')).toBe(true);
        expect(builder.stateWords()).toBe(words);
    });

    it('runs the steps in order, and only for the living once one can end a particle', () => {
        const builder = new ProgramBuilder();
        builder.state('tile', 'f32');
        builder.simulate('p.tile += 1.0;');
        let factor = '1.0';
        builder.simulate(() => `p.tile *= ${factor};`);
        builder.markEndsParticles();
        builder.simulate('p.tile += 4.0;');
        // Known only once every behavior is in.
        factor = '3.0';
        const module = new WgslModule(`${builder.stateSource()}
fn step(age: f32) -> f32 {
    let life = 2.0;
    var p: Particle;
    p.age = age;
    ${builder.steps()}
    return p.tile;
}`);
        expect(module.call('step', 1)).toEqual([7]);
        expect(module.call('step', 2)).toEqual([3]);
    });

    it('puts each table in the buffer once', () => {
        const table = (): TableSource => ({
            refreshTable() {},
            sampledTable: () => null,
            clearTable() {},
            _tableRevision: 0,
        });
        const builder = new ProgramBuilder();
        const [a, b] = [table(), table()];
        const [words, same] = [new Uint32Array(64), new Uint32Array(64)];
        expect(builder.table(a, 257)).toBe(0);
        expect(builder.staticTable(words)).toBe(257);
        expect(builder.table(b, 1028)).toBe(321);
        expect(builder.table(a, 257)).toBe(0);
        expect(builder.staticTable(words)).toBe(257);
        expect(builder.staticTable(same)).toBe(1349);
        expect(builder.tableWords).toBe(1413);
        expect(builder.tables).toHaveLength(2);
        expect(builder.staticTables).toHaveLength(2);

        // A program written anew for the same behaviors has the same ones, not copies of them.
        const v = (x: number) => new Vector3(x, x, x);
        const both = () => [new TurbulenceField(v(1), 2, v(1), v(1)), new Noise(constant(1), constant(1))];
        const system = burstSystem(scene, {behaviors: both()});
        const [one, another] = [programOf(system).builder, programOf(system).builder];
        expect(one.staticTables).toHaveLength(2);
        expect(another.sameStaticTables(one)).toBe(true);
        system.behaviors = both();
        expect(programOf(system).builder.sameStaticTables(one)).toBe(false);
    });

    it('holds as long as every guard does, and gives a reason once', () => {
        const builder = new ProgramBuilder();
        expect(builder.current()).toBe(true);
        const holds = [true, true];
        holds.forEach((_, i) => builder.guard(() => holds[i]));
        expect(builder.current()).toBe(true);
        holds[1] = false;
        expect(builder.current()).toBe(false);
        holds[1] = true;
        expect(builder.current()).toBe(true);
        builder.reject('one');
        builder.reject('two');
        builder.reject('one');
        expect(builder.unsupported).toEqual(['one', 'two']);
    });
});

describe('the interpreter these tests run WGSL in', () => {
    const compile = (condition: string) => () =>
        new WgslModule(`fn f(a: f32, b: f32, c: f32) -> f32 { return select(0.0, 1.0, ${condition}); }`);

    it.each(['select(a < b, c > b, a < c)', 'select(a < b, c >= b, a < c)', 'select(a < (b + c), c > b, a < c)'])(
        'refuses comparisons that a browser reads as a template list: %s',
        (condition) => expect(compile(condition)).toThrow('parsed as a template list')
    );

    it.each([
        'select(a < b, b < c, a < c)',
        'select((a < b), c > b, a < c)',
        'select(1.0 < b, c > b, a < c)',
        'select(a <= b, c > b, a < c)',
        'a < b && c > b',
        '(a < b) == (c > b)',
        'bitcast<f32>(bitcast<u32>(a)) > b',
    ])('takes those it does not: %s', (condition) => expect(compile(condition)).not.toThrow());

    it('builds a struct from its members, and hands it on by value', () => {
        const module = new WgslModule(`alias Number = f32;
struct Pair { one: vec3<f32>, two: Number, last: bool, }
fn change(given: Pair) -> Pair {
var pair = given;
{
pair.two *= 2.0;
pair.one.x = pair.two;
pair.last = !pair.last;
}
return pair;
}
fn f(a: f32) -> vec4f {
    var mine = Pair(vec3f(1.0), a, true);
    var kept = mine;
    let next = change(mine);
    kept = next;
    kept.two = 9.0;
    return vec4f(mine.one.r, next.one.x, next.two, select(1.0, 0.0, next.last) + select(0.0, 1.0, mine.last));
}`);
        expect(module.call('f', 3)).toEqual([1, 6, 6, 2]);
        expect(() => new WgslModule('struct A { a: f32, } fn f() -> A { return A(1.0, 2.0); }').call('f')).toThrow(
            'A of 2 members'
        );
    });

    it('compares vectors component by component', () => {
        const module = new WgslModule(`fn f(a: vec3f, b: f32) -> vec3f {
    return select(vec3f(0.0), a, a > vec3f(0.0) | vec3<bool>(b < 0.0));
}`);
        expect(module.call('f', [1, -2, 3], 1)).toEqual([1, 0, 3]);
        expect(module.call('f', [1, -2, 3], -1)).toEqual([1, -2, 3]);
    });

    it('has a private variable start at 0 in each invocation', () => {
        const module = new WgslModule(`@group(0) @binding(0) var<storage, read_write> out: array<u32>;
var<private> count: u32;
fn next() -> u32 { count += 1u; return count; }
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
    out[id.x] = next() + next();
}`);
        const out = new Uint32Array(64);
        module.bind(0, out);
        module.run(64);
        expect(new Set(out)).toEqual(new Set([3]));
    });

    it('refuses what a browser does: a local named like a parameter, a swizzle that is set, vec3b', () => {
        expect(() => new WgslModule('fn f(a: f32) -> f32 { let a = 1.0; return a; }')).toThrow('a declared twice');
        expect(() => new WgslModule('fn f(a: f32) -> f32 { { let a = 1.0; return a; } }')).not.toThrow();
        const swizzle = new WgslModule('fn f(a: f32) -> f32 { var b = vec3f(a); b.xy = vec2f(1.0); return b.x; }');
        expect(() => swizzle.call('f', 1)).toThrow('.xy cannot be assigned to');
        expect(() => new WgslModule('fn f(a: vec3b) -> f32 { return 1.0; }')).toThrow('no type vec3b');
    });
});

describe('the WGSL library', () => {
    /** Names of the functions a source defines, in order. */
    const defined = (source: string) => [...source.matchAll(/^fn (\w+)\(/gm)].map(([, name]) => name);

    it('has the angle of every direction, those along an axis with a zero of either sign too', () => {
        const module = library('angleOf(');
        for (const [y, x] of [
            [1, 1],
            [-1, 2],
            [3, -2],
            [-3, -2],
            [2, 0],
            [-2, 0],
            [0, 2],
            [-0, 2],
        ]) {
            expect(module.call('angleOf', y, x)[0]).toBeCloseTo(Math.atan2(y, x), 5);
        }
        // Either half turn is the same one.
        for (const y of [0, -0]) {
            expect(Math.abs(module.call('angleOf', y, -2)[0])).toBeCloseTo(Math.PI, 5);
        }
    });

    it('gives a kernel what it calls and what that calls, each once and before its callers', () => {
        expect(wgslFunctions('')).toBe('');
        expect(wgslFunctions('let operand = 1.0; brand(1u); noise(2.0);')).toBe('');
        expect(defined(wgslFunctions('rand(s, 1u) + rand(s, 2u)'))).toEqual(['rand']);
        const noise = defined(wgslFunctions('noise4(t, v) * noise2(t, a, b) + rotate(v, q)'));
        expect(new Set(noise).size).toBe(noise.length);
        expect(noise).toEqual(expect.arrayContaining(['permute', 'noise2', 'noise4', 'rotate']));
        expect(noise).not.toContain('rand');
        // Reading it throws for a function called before it is there.
        expect(() => library('noise4( noise2( rotate(')).not.toThrow();
    });

    it('brings a frame among those of a part as the CPU does', () => {
        const module = library('wrapFrame(');
        const particle = Object.assign(new SpriteParticle(), {life: Infinity});
        for (const count of [1, 5, 7, 16]) {
            const behavior = new FrameOverLife(constant(0), {fps: 1, frameCount: count});
            for (let whole = -2 * count; whole <= 9 * count; whole++) {
                // On a frame, on the way to the next, and short of it by a rounding or by more.
                for (const off of [0, 0.5, -1e-5, -0.0009, -0.0011]) {
                    const frame = Math.fround(whole + off);
                    const [wrapped] = module.call('wrapFrame', frame, count);
                    expect(wrapped).toBeCloseTo(behavior.frameAt(particle, frame, 0), 4);
                    expect(wrapped < count).toBe(true);
                }
                // Right between the two it is one or the other, but never one before the first.
                for (let i = -8; i <= 8; i++) {
                    const [wrapped] = module.call('wrapFrame', Math.fround(whole - 0.001 + i * 2 ** -19), count);
                    expect(wrapped >= 0 && wrapped < count).toBe(true);
                }
            }
        }
    });

    it('gives a frame the step to the one it fades into as the CPU does', () => {
        const module = library('stepTile(');
        const sheet = {uTileCount: 4, vTileCount: 4} as IParticleSystem;
        // One that lives to see any frames start over.
        const particles = [Object.assign(new SpriteParticle(), {life: Infinity})];
        const given = new Set<string>();
        for (const rowLength of [0, 4]) {
            for (const frameCount of [0, 1, 3, 4, 20]) {
                for (const loop of [true, false]) {
                    for (const first of [-1.5, 0, 0.5, 2, 2.9995, 14]) {
                        const options = {rowLength, rowCount: 4, row: 2, fps: 10, frameCount, loop};
                        const behavior = new FrameOverLife(constant(first), options);
                        const {frames, held} = behavior._tileLoop(sheet);
                        const row = rowLength * options.row;
                        const start = Math.floor(first + 0.001);
                        // Two frames about the first and about the end, by quarters.
                        for (let i = 0; i < 32; i++) {
                            const frame = start + (i < 16 ? 0 : Math.min(frames, 20)) + ((i % 16) - 8) / 4;
                            if (rowLength > 0 && (frame < 0 || frame >= rowLength)) {
                                continue;
                            }
                            const tiles = Float32Array.of(row + frame, 1);
                            behavior._writeTileSteps(tiles, 0, particles, 1, sheet);
                            // Infinity goes up as the largest number.
                            const loops = [Math.min(frames, 3.4e38), held ? 1 : 0];
                            const [tile, step] = module.call('stepTile', frame, start, loops, rowLength);
                            expectNear([row + tile, step], [...tiles], 1e-6);
                            given.add([frame === tile, Math.sign(step - 0.5), step === 0].join());
                        }
                    }
                }
            }
        }
        // A rounding below the first, the last frame all but over, and not the cell after it; one
        // below the frame before, that frame; and from there on, left alone.
        const cycles = new FrameOverLife(curve(0, 2, 4, 5), {frameCount: 5, cycles: 2});
        for (const frame of [-1e-8, -1, -1.0004, -1.5]) {
            const below = Float32Array.of(frame, 1);
            cycles._writeTileSteps(below, 0, particles, 1, sheet);
            expectNear([...module.call('stepTile', frame, 0, [5, 0], 0)], [...below], 1e-6);
        }
        // Left as it is or brought in, on to the next, back to an earlier one or to none.
        expect([...given].sort()).toEqual([
            'false,-1,false',
            'false,-1,true',
            'false,1,false',
            'true,-1,false',
            'true,-1,true',
            'true,1,false',
        ]);
    });

    it('reads a curve and a gradient as the CPU does', () => {
        const bezier = curve(1, 3, -2, 0.5);
        const gradient = new Gradient(
            [
                [{r: 1, g: 0, b: 0.5}, 0],
                [{r: 0, g: 2, b: 1}, 0.4],
                [{r: 0.5, g: 0.5, b: 0}, 1],
            ],
            [
                [0, 0],
                [1, 0.7],
                [0.2, 1],
            ]
        );
        bezier.refreshTable();
        gradient.refreshTable();
        const [curveTable, colors] = [bezier.sampledTable()!, gradient.sampledTable()!];
        expect([curveTable.length, colors.length]).toEqual([257, 1028]);
        const module = library('curve( gradient(', bitsOf([...curveTable, ...colors]));
        for (const t of [-1, 0, 0.001, 0.25, 0.4, 0.55555, 0.999, 1, 2]) {
            const at = Math.min(Math.max(t, 0), 1);
            expectNear(module.call('curve', u(0), t), [bezier.genValue([], at)], 1e-4);
            const color = gradient.genColor([], new Vector4(), at);
            expectNear(module.call('gradient', u(257), t), vector4(color), 2e-3);
        }
    });

    it('turns as quarks’ Quaternion does', () => {
        const module = library('qmul( rotate( axisAngle( turnFromZ( randomTurn(');
        const a = new Quaternion(0.1, -0.7, 0.3, 0.5).normalize();
        const b = new Quaternion().setFromAxisAngle(v(0.6, 0, 0.8), 1.3);
        expectNear(module.call('axisAngle', [0.6, 0, 0.8], 1.3), vector4(b), 1e-6);
        expectNear(module.call('qmul', vector4(a), vector4(b)), vector4(a.clone().multiply(b)), 1e-6);
        expectNear(module.call('rotate', [1, -2, 3], vector4(a)), vector3(v(1, -2, 3).applyQuaternion(a)), 1e-6);
        for (const to of [v(0, 0, 1), v(1, 2, 3), v(-1, 0, 0), v(0.3, -2, -4), v(0, 0, -1)]) {
            to.normalize();
            const turn = module.call('turnFromZ', vector3(to));
            expectNear(turn, vector4(new Quaternion().setFromUnitVectors(v(0, 0, 1), to)), 1e-6);
            expectNear(module.call('rotate', [0, 0, 1], turn), vector3(to), 1e-6);
        }
        for (const rolls of [
            [0, 0, 0],
            [0.3, 0.6, 0.9],
            [0.999, 0.25, 0.5],
        ]) {
            expect(Math.hypot(...module.call('randomTurn', rolls))).toBeCloseTo(1, 6);
        }
    });

    it('scales a direction without changing its length, and finds a value in a range', () => {
        const module = library('scaleDirection( rangeFraction(');
        expectNear(module.call('scaleDirection', [3, 4, 0], [1, 0, 5]), [5, 0, 0], 1e-6);
        expect(module.call('scaleDirection', [3, 4, 0], [0, 0, 5])).toEqual([3, 4, 0]);
        expect(module.call('rangeFraction', 3, [1, 5])).toEqual([0.5]);
        expect(module.call('rangeFraction', 9, [1, 5])).toEqual([1]);
        expect(module.call('rangeFraction', 0, [1, 5])).toEqual([0]);
        expect(module.call('rangeFraction', 2, [5, 1])).toEqual([0.75]);
        expect(module.call('rangeFraction', 1.9, [2, 2])).toEqual([0]);
        expect(module.call('rangeFraction', 2, [2, 2])).toEqual([1]);
    });

    it('has the simplex noise of the CPU', () => {
        const {generator} = new TurbulenceField(v(1, 1, 1), 1, v(1, 1, 1), v(1, 1, 1), 3);
        const permutation = Uint8Array.from(generator._permutation);
        // Not the first table of the buffer.
        const tables = new Uint32Array(70);
        tables.set(new Uint32Array(permutation.buffer), 5);
        const module = library('noise2( noise4(', tables);
        for (let i = 0; i < 60; i++) {
            const [x, y, z, w] = [0, 1, 2, 3].map((roll) => gpuRoll(i, roll) * 24 - 12);
            const plane = generator.noise2D(x, y);
            expect(module.call('noise2', u(5), x, y)[0]).toBeCloseTo(plane, 3);
            expect(module.call('noise4', u(5), [x, y, z, w])[0]).toBeCloseTo(generator.noise4D(x, y, z, w), 3);
        }
    });
});

describe('the kernel that copies particles', () => {
    it('carries a ring on in a larger buffer, from the row it is told', () => {
        const kernel = new WgslModule(COPY_SOURCE);
        const older = Uint32Array.from({length: 4 * 3}, (_, i) => i + 1);
        const newer = new Uint32Array(6 * 3);
        kernel.bind(COPY_BINDINGS.older, older);
        kernel.bind(COPY_BINDINGS.newer, newer);
        const words = [0, 1, 2].flatMap((word) => [word, 0]);
        kernel.bind(COPY_BINDINGS.copy, new Uint32Array([2, 3, 4, 3, 3, ...words]));
        kernel.run(3);
        expect([...newer]).toEqual([7, 8, 9, 10, 11, 12, 1, 2, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    });

    it('makes the particles of one program those of another', () => {
        const [spin, first, second] = [{}, {}, {}];
        const before = new ProgramBuilder();
        before.uniqueState('offset', 'vec3f', first);
        before.uniqueState('offset', 'vec3f', second);
        before.state('kept', 'f32');
        before.state('other', 'f32');
        const after = new ProgramBuilder();
        after.state('scale', 'f32', {words: [1]});
        after.uniqueState('offset', 'vec3f', second);
        after.state('kept', 'f32');
        after.state('motion', 'vec3f', {like: 'velocity'});
        after.state('other', 'u32');
        after.uniqueState('offset', 'vec3f', spin);
        after.state('turn', 'vec4f', {words: [0, 0, 0, 1]});
        expect(after.sameState(before)).toBe(false);
        expect(after.sameState(after)).toBe(true);

        const kernel = new WgslModule(COPY_SOURCE);
        const older = new Uint32Array(before.stateWords() * 2);
        new Float32Array(older.buffer).forEach((_, i, floats) => (floats[i] = i));
        const newer = new Uint32Array(after.stateWords() * 2);
        const pairs = after.stateFrom(before);
        const {length} = newer;
        kernel.bind(COPY_BINDINGS.older, older);
        kernel.bind(COPY_BINDINGS.newer, newer);
        kernel.bind(COPY_BINDINGS.copy, Uint32Array.from([0, 2, 2, older.length / 2, length / 2, ...pairs]));
        kernel.run(2);

        /** What the particles of `builder` in `words` hold, by the name of the field. */
        const read = (builder: ProgramBuilder, words: Uint32Array, field: string) => {
            const module = new WgslModule(`${builder.stateSource()}
@group(0) @binding(0) var<storage, read_write> particles: array<Particle>;
fn read(row: u32) -> vec4f { return vec4f(particles[row].${field}); }
fn read3(row: u32) -> vec4f { return vec4f(particles[row].${field}, 0.0); }`);
            module.bind(0, words);
            return [0, 1].map((row) => {
                const wide = /offset|motion|velocity|osition/.test(field);
                return module.call(wide ? 'read3' : 'read', u(row));
            });
        };
        for (const field of ['position', 'velocity', 'age', 'life', 'kept']) {
            expect(read(after, newer, field)).toEqual(read(before, older, field));
        }
        expect(read(after, newer, 'offset1')).toEqual(read(before, older, 'offset1'));
        expect(read(after, newer, 'motion')).toEqual(read(before, older, 'velocity'));
        expect(read(after, newer, 'scale')).toEqual([1, 1].map((value) => new Array(4).fill(value)));
        expect(read(after, newer, 'offset5')).toEqual([0, 0].map((value) => new Array(4).fill(value)));
        expect(read(after, newer, 'other')).toEqual([0, 0].map((value) => new Array(4).fill(value)));
        expect(read(after, newer, 'turn')).toEqual([
            [0, 0, 0, 1],
            [0, 0, 0, 1],
        ]);
    });
});

describe('the kernel that measures', () => {
    /** Measures the particles of `kernels` as `GpuSimulation` has it done. */
    function measure({particles, instances, program}: KernelRun, slots: number) {
        const measured = new Int32Array(MEASURED.words).fill(NOT_MEASURED);
        measured[MEASURED.slots] = slots;
        measured[MEASURED.particleWords] = program.particleWords;
        measured[MEASURED.instanceWords] = program.instanceWords;
        const kernel = new WgslModule(MEASURE_SOURCE);
        kernel.bind(MEASURE_BINDINGS.particles, particles);
        kernel.bind(MEASURE_BINDINGS.instances, instances);
        kernel.bind(MEASURE_BINDINGS.measured, new Uint32Array(measured.buffer));
        kernel.run(slots);
        return measured;
    }

    it.each<[string, Parameters]>([
        ['a billboard', {}],
        ['a mesh', {renderMode: RenderMode.Mesh}],
        [
            'a stretched billboard along its orbit',
            {renderMode: RenderMode.StretchedBillBoard, behaviors: [new OrbitOverLife(constant(9))]},
        ],
    ])('finds the box, the size and the speed of the living, for any program: %s', (_name, parameters) => {
        const slots = 150;
        const kernels = new KernelRun(
            system({
                startLife: new IntervalValue(0.05, 0.4),
                startSpeed: new IntervalValue(1, 7),
                startSize: new IntervalValue(-3, 1),
                ...parameters,
            }),
            slots
        );
        kernels.newborns(slots, {burstCount: 0}).step(9).dispatch();
        const slotsAlive = Array.from({length: slots}, (_, slot) => slot).filter(
            (slot) => kernels.particle(slot).life[0] > 0
        );
        const living = slotsAlive.map((slot) => kernels.particle(slot));
        expect(living.length).toBeGreaterThan(50);
        expect(living.length).toBeLessThan(slots);
        const places = living.map(({position}) => position);
        const measured = [...measure(kernels, slots)].map(fromOrdered);
        for (let axis = 0; axis < 3; axis++) {
            const along = places.map((place) => place[axis]);
            expect(-measured[MEASURED.low + axis]).toBe(Math.min(...along));
            expect(measured[MEASURED.high + axis]).toBe(Math.max(...along));
        }
        const sizes = slotsAlive.flatMap((slot) => kernels.instance(slot).size.map(Math.abs));
        expect(measured[MEASURED.size]).toBe(Math.max(...sizes));
        const speeds = living.flatMap(({position, previousPosition, velocity}) => [
            Math.hypot(...velocity),
            Math.hypot(...position.map((x, i) => (x - previousPosition[i]) * 60)),
        ]);
        expect(Math.sqrt(measured[MEASURED.speedSq])).toBeCloseTo(Math.max(...speeds), 2);
    });

    it('leaves what it starts from where nothing lives', () => {
        const kernels = new KernelRun(system());
        kernels.newborns(5).step(60).dispatch();
        const maxima = [...measure(kernels, 5)].slice(0, MEASURED.slots);
        expect(maxima).toEqual(new Array(MEASURED.slots).fill(NOT_MEASURED));
    });

    it('orders integers as the floats they stand for', () => {
        const kernel = new WgslModule(MEASURE_SOURCE);
        const values = [-Infinity, -1e30, -2, -1.5, -1e-30, 0, 1e-30, 0.5, 3, 1e30, Infinity];
        const integers = values.map((value) => kernel.call('ordered', value)[0]);
        expect(integers).toEqual([...integers].sort((a, b) => a - b));
        expect(integers.map(fromOrdered)).toEqual(values.map(Math.fround));
        expect(integers[0]).toBeGreaterThan(NOT_MEASURED);
    });
});

const mesh = {renderMode: RenderMode.Mesh};
const stretched = {
    renderMode: RenderMode.StretchedBillBoard,
    rendererEmitterSettings: {speedFactor: 0.2, lengthFactor: 1.5},
};

/** What {@link tilt} does, through a mirror. */
function mirror(ps: ParticleSystem): void {
    tilt(ps);
    ps.emitter.scaling.x = -1.5;
}

describe('what the kernels draw', () => {
    const turning = (): Behavior[] => [new RotationOverLife(constant(2)), new SizeOverLife(curve(1, 1, 2, 2))];

    it.each<[string, Parameters]>([
        ['billboards', {}],
        ['horizontal billboards', {renderMode: RenderMode.HorizontalBillBoard}],
        ['vertical billboards', {renderMode: RenderMode.VerticalBillBoard}],
        ['stretched billboards', stretched],
        ['billboards stretched backwards', {...stretched, rendererEmitterSettings: {speedFactor: -0.2} as never}],
        [
            'billboards turned along their motion, not stretched',
            {...stretched, rendererEmitterSettings: {speedFactor: 0, lengthFactor: 2}},
        ],
        ['meshes', mesh],
        ['meshes of a size per axis', {...mesh, startSize: new Vector3Function(constant(1), constant(2), constant(3))}],
    ])('is what the CPU draws, under any emitter: %s', (_name, parameters) => {
        for (const worldSpace of [false, true]) {
            for (const drive of [tilt, mirror]) {
                for (const scalingMode of ['local', 'hierarchy', 'shape'] as const) {
                    expectSameAsCpu({behaviors: turning(), worldSpace, scalingMode, ...parameters}, {drive, frames: 7});
                }
            }
        }
    });

    it.each(['view', 'world', 'local', 'simulation'] as const)('faces the way renderAlignment %s tells', (way) => {
        for (const worldSpace of [false, true]) {
            for (const drive of [tilt, mirror]) {
                const parameters = {behaviors: turning(), renderAlignment: way, worldSpace};
                expectSameAsCpu(parameters, {drive, frames: 5});
                expectSameAsCpu({...parameters, ...mesh}, {drive, frames: 5});
                expectSameAsCpu({...parameters, ...mesh, alignToDirection: true}, {drive, frames: 5});
            }
        }
    });

    it('is stretched by the scale of the nodes above the emitter', () => {
        const parent = new TransformNode('parent', scene);
        parent.scaling = new BVector3(1, 3, 0.5);
        parent.rotationQuaternion = BQuaternion.RotationYawPitchRoll(0.3, -0.8, 1.1);
        const drive = (ps: ParticleSystem) => {
            tilt(ps);
            ps.emitter.parent = parent;
        };
        for (const scalingMode of ['local', 'hierarchy', 'shape'] as const) {
            for (const parameters of [{}, mesh, {...mesh, renderAlignment: 'world' as const}]) {
                expectSameAsCpu({behaviors: turning(), scalingMode, ...parameters}, {drive, frames: 5});
            }
        }
        parent.dispose();
    });

    it('reaches from the particles to the end of a beam, and nowhere without one', () => {
        for (const beamEnd of [undefined, v(3, 1, 2)]) {
            const drive = (ps: ParticleSystem) => {
                tilt(ps);
                ps.beamEnd = beamEnd;
            };
            for (const worldSpace of [false, true]) {
                expectSameAsCpu({renderMode: RenderMode.Beam, worldSpace}, {drive, frames: 4});
            }
        }
    });

    it('takes the tint, read each frame', () => {
        const ps = system();
        const kernels = new KernelRun(ps);
        kernels.newborns(1).dispatch();
        expectNear(kernels.instance(0).color, [1, 0.8, 0.6, 0.9], 1e-6);
        ps.tint = {r: 0.5, g: 1, b: 2, a: 0.5};
        expect(kernels.program.builder.current()).toBe(true);
        kernels.dispatch();
        expectNear(kernels.instance(0).color, [0.5, 0.8, 1.2, 0.45], 1e-6);
    });

    it('mirrors as many particles as flip tells, the same ones for all their life', () => {
        const count = 400;
        const kernels = new KernelRun(system({flip: {x: 0.25, y: 0.8}}), count);
        const sizes = () => Array.from({length: count}, (_, i) => kernels.instance(i).size);
        kernels.newborns(count).step(1).dispatch();
        const first = sizes();
        expect(first.filter(([x]) => x < 0).length / count).toBeCloseTo(0.25, 1);
        expect(first.filter(([, y]) => y < 0).length / count).toBeCloseTo(0.8, 1);
        expect(first.every(([x, y, z]) => Math.abs(x) === 0.5 && Math.abs(y) === 0.5 && z === 0.5)).toBe(true);
        kernels.step(5).dispatch();
        expect(sizes()).toEqual(first);
    });

    it.each<[string, Parameters]>([
        ['held at the end of their life', {ringBufferMode: 'pauseUntilReplaced'}],
        ['looping', {ringBufferMode: 'loopUntilReplaced', ringBufferLoopRange: {x: 0.25, y: 0.75}}],
        ['looping over all their life', {ringBufferMode: 'loopUntilReplaced'}],
    ])('is a ring buffer’s particles past their life: %s', (_name, ring) => {
        const color = () =>
            new ColorOverLife(
                new Gradient(
                    [
                        [{r: 1, g: 0, b: 0}, 0],
                        [{r: 0, g: 1, b: 1}, 1],
                    ],
                    [[1, 0]]
                )
            );
        for (const look of [{}, stretched, mesh]) {
            const parameters = {...ring, ...look, maxParticles: COUNT};
            expectSameAsCpu({...parameters, behaviors: [...turning(), color()]}, {frames: 40});
            // Drawn between two steps, where a held particle stays put.
            const spin = [new Rotation3DOverLife(new AxisAngleGenerator(v(0, 1, 0), constant(2))), ...turning()];
            expectSameAsCpu({...parameters, behaviors: spin}, {frames: 60, delta: 1 / 80});
        }
    });
});

describe('the keys of a sortMode', () => {
    const LAST = 0xfffffffe;
    const DEAD = 0xffffffff;
    /** Three particles, the second gone when those after it are one and two steps old, and the keys of four slots. */
    function keysOf(sortMode: ParticleSystem['sortMode'], shortAges = false): [kernels: KernelRun, keys: number[]] {
        const ps = system({sortMode, startLife: constant(1), startSpeed: constant(0), behaviors: []});
        const kernels = new KernelRun(ps);
        kernels.program.sort!.shortAges = shortAges;
        kernels.pairs.fill(7);
        const life = (value: number) => ({overrides: {life: value} as SpawnOverrides});
        kernels.newborns(1).newborns(1, life(0.02)).step().newborns(1).step().dispatch();
        expect([1, 3, 5, 6, 7].map((i) => kernels.pairs[i])).toEqual([0, 1, 2, 7, 7]);
        const keys = [0, 1, 2].map((slot) => kernels.pairs[slot * 2]);
        // Once it is gone it takes another way there.
        kernels.step().dispatch();
        expect(kernels.pairs[2]).toBe(DEAD);
        return [kernels, keys];
    }

    it('are the bits of the age, or the age itself while it is short', () => {
        const [one, two] = bitsOf([1, 2]);
        expect(keysOf('oldestInFront')[1]).toEqual([two, DEAD, one]);
        expect(keysOf('youngestInFront')[1]).toEqual([LAST - two, DEAD, LAST - one]);
        expect(keysOf('oldestInFront', true)[1]).toEqual([2, DEAD, 1]);
        expect(keysOf('youngestInFront', true)[1]).toEqual([LAST - 2, DEAD, LAST - 1]);
    });

    it('are those of the distance from the camera, the farthest first, and all the same without one', () => {
        expect(keysOf('distance')[1]).toEqual([LAST, DEAD, LAST]);
        scene.activeCamera = new FreeCamera('eye', new BVector3(3, 4, -9), scene);
        scene.activeCamera.computeWorldMatrix();
        const [kernels, keys] = keysOf('distance');
        for (const slot of [0, 2]) {
            const [x, y, z] = kernels.instance(slot).offset;
            const away = (x - 3) ** 2 + (y - 4) ** 2 + (z + 9) ** 2;
            expect(Math.abs(LAST - keys[slot] - bitsOf([away])[0])).toBeLessThan(64);
        }
        scene.activeCamera.dispose();
        scene.activeCamera = null;
    });

    it('are all that a sortMode adds to the kernels', () => {
        const plain = programOf(system());
        expect([plain.sort, plain.updateSource.includes('pairs')]).toEqual([undefined, false]);
        for (const sortMode of ['distance', 'oldestInFront'] as const) {
            const {emitSource, updateSource, sort, builder} = programOf(system({sortMode}));
            expect(sort).toEqual({byAge: sortMode !== 'distance', shortAges: false});
            expect(builder.unsupported).toEqual([]);
            expect(emitSource).toBe(plain.emitSource);
            expect(updateSource.match(/\bpairs\[slot\] = /g)).toHaveLength(3);
        }
    });

    it('are of whole ages unless a ring buffer or a collision makes fractions of them', () => {
        const planes = [{position: v(0, -1, 0), normal: v(0, 1, 0)}];
        const whole = (parameters: Parameters) => programOf(system(parameters)).wholeAges;
        expect(whole({behaviors: [new SizeOverLife(curve(0, 4, 8, 12))]})).toBe(true);
        expect(whole({ringBufferMode: 'pauseUntilReplaced', maxParticles: 9})).toBe(false);
        expect(whole({behaviors: [new ApplyCollision(undefined, 1, {planes})]})).toBe(false);
        expect(whole({behaviors: [new ApplyCollision(undefined, 1)]})).toBe(true);
    });
});

describe('a ring buffer that loops over no length', () => {
    it('holds its particles from their first step at the start of their life', () => {
        const start = {
            maxParticles: COUNT,
            ringBufferMode: 'loopUntilReplaced' as const,
            ringBufferLoopRange: {x: 0, y: 0},
        };
        for (const look of [{}, mesh]) {
            expectSameAsCpu({...start, ...look, behaviors: [new RotationOverLife(constant(2))]}, {frames: 40});
        }
    });

    const ring = {
        maxParticles: COUNT,
        ringBufferMode: 'loopUntilReplaced' as const,
        ringBufferLoopRange: {x: 0.5, y: 0.5},
    };

    it('moves its particles as far as on the CPU, and holds them there', () => {
        for (const look of [{}, stretched, mesh]) {
            expectSameAsCpu({...ring, ...look, behaviors: [new RotationOverLife(constant(2))]}, {frames: 40});
        }
    });

    it('shows them as they are at that point of their life', () => {
        const behaviors = [new SizeOverLife(curve(0, 4, 8, 12))];
        const kernels = new KernelRun(system({...ring, startLife: constant(1), startSize: constant(1), behaviors}));
        kernels.newborns(1).step(30).dispatch();
        const {offset, size} = kernels.instance(0);
        expectNear(size, [6, 6, 6], 1e-3);
        for (const ahead of [0, 0.5]) {
            kernels.step(50).dispatch(ahead);
            expect(kernels.instance(0).size).toEqual(size);
            expectNear(kernels.instance(0).offset, offset, 0.04);
        }
        expect(kernels.particle(0).age[0]).toBeCloseTo(30, 0);
    });
});

/** Overrides of a spawn: none, but for those given. */
const overriding = (overrides: Partial<SpawnOverrides>): SpawnOverrides => ({
    position: undefined,
    addShapePosition: false,
    velocity: undefined,
    worldPosition: undefined,
    worldVelocity: undefined,
    life: undefined,
    size: undefined,
    color: undefined,
    ...overrides,
});

describe('what a spawn records', () => {
    it('is a life that ends on the step it does on the CPU, rounded to a float only as steps', () => {
        const lifeOf = (startLife: ParticleSystemParameters['startLife']) => {
            const kernels = new KernelRun(system({startLife, shape: new PointEmitter()}), 1);
            return kernels.newborns(1).dispatch().particle(0).life[0];
        };
        for (let i = 1; i <= 200; i++) {
            const seconds = i / 40;
            expect(Math.ceil(lifeOf(constant(seconds)))).toBe(Math.ceil(lifeInSteps(seconds)));
        }
        // An endless one ends in half a year, and one that is not a number at once.
        expect(lifeOf(constant(Infinity))).toBe(1e9);
        expect(lifeOf(new IntervalValue(1, Infinity))).toBe(1e9);
        expect(lifeOf(constant(NaN))).toBe(0.5);
    });

    it('is each particle’s place in it, whatever the records before', () => {
        const kernels = new KernelRun(system({shape: new PointEmitter()}), 200);
        const counts = [1, 0, 70, 3, 0, 0, 100, 2];
        counts.forEach((count, i) => kernels.newborns(count, {overrides: overriding({size: i + 1})}));
        kernels.dispatch();
        expect(kernels.all().map(({startSize}) => startSize[0])).toEqual(
            counts.flatMap((count, i) => new Array<number>(count).fill(i + 1))
        );
    });

    it('does not change what a particle rolls, which is its own for the system’s seed', () => {
        const rolled = (seed: number, ...counts: number[]) => {
            const kernels = new KernelRun(system({startSpeed: new IntervalValue(1, 9)}), 64, seed);
            counts.forEach((count) => kernels.newborns(count));
            return kernels
                .dispatch()
                .all()
                .map(({velocity}) => Math.hypot(...velocity).toFixed(4));
        };
        const once = rolled(5, 20);
        expect(new Set(once).size).toBe(20);
        expect(rolled(5, 7, 0, 13)).toEqual(once);
        expect(rolled(6, 20)).not.toEqual(once);
        const kernels = new KernelRun(system(), 64, 5);
        kernels.newborns(3).dispatch();
        expect(kernels.all().map(({seed}) => seed[0])).toEqual([0, 1, 2].map((serial) => gpuHash(5, serial)));
    });

    it('is how long the particles live, in steps, which the CPU can tell from its seed', () => {
        const kernels = new KernelRun(system({startLife: new IntervalValue(1, 3)}), 64, 9);
        const {recordBlock} = kernels.program.builder;
        const words = new WordWriter();
        recordBlock.appendTo(words);
        const [low, high] = words.f32;
        expect([low, high]).toEqual([60, 180]);
        kernels.newborns(30).dispatch();
        kernels.all().forEach(({life}, i) => {
            expect(life[0]).toBeCloseTo(low + (high - low) * gpuRoll(gpuHash(9, i), LIFE_ROLL), 3);
        });
    });

    it.each([
        // A tenth of a second takes the CPU seven steps to add up to.
        [0.1, 7],
        // And one that comes out just short of it, one more.
        [0.4, 25],
        [1, 60],
        [0, 1],
        [-1, 1],
        [1e-9, 1],
    ])('ends a life of %s seconds on step %s', (life, steps) => {
        const kernels = new KernelRun(system({startLife: constant(life)}));
        kernels
            .newborns(1)
            .step(steps - 1)
            .dispatch();
        expect(kernels.particle(0).life[0]).toBeGreaterThan(0);
        kernels.step().dispatch();
        expect(kernels.particle(0).life[0]).toBe(0);
        // The same one the CPU's particle dies on.
        const expected = jest.fn();
        const ps = system({startLife: constant(life), startSpeed: constant(0)});
        ps.addEventListener('particleDied', expected);
        for (let step = 1; step <= steps; step++) {
            ps.update(1 / 60);
            expect(expected).toHaveBeenCalledTimes(step === steps ? COUNT : 0);
        }
        ps.dispose();
    });

    it('takes what the call that emits gives', () => {
        const kernels = new KernelRun(system());
        const given = (overrides: Partial<SpawnOverrides>) => {
            kernels.newborns(1, {overrides: overriding(overrides)}).dispatch();
            return kernels.all()[kernels.all().length - 1];
        };
        const usual = given({});
        expectNear(usual.position, [1, 0, 0]);
        expectNear(usual.velocity, [2, 0, 0]);
        const {life, startSize, startColor} = given({life: 2, size: 3, color: new Vector4(0.1, 0.2, 0.3, 0.4)});
        expect(life[0]).toBeCloseTo(120, 0);
        expect(startSize).toEqual([3, 3, 3]);
        expectNear(startColor, [0.1, 0.2, 0.3, 0.4], 1e-6);
        const placed = given({position: v(4, 5, 6)});
        expectNear(placed.position, [4, 5, 6]);
        expectNear(placed.velocity, usual.velocity);
        expectNear(given({position: v(4, 5, 6), addShapePosition: true}).position, [5, 5, 6]);
        const sent = given({velocity: v(0, 7, 0)});
        expectNear(sent.velocity, [0, 7, 0]);
        expectNear(sent.position, usual.position);
        // Only a system simulated in the world can be told a place in it.
        expectNear(given({worldPosition: v(9, 9, 9)}).position, usual.position);
    });

    it('puts a world space system’s newborns where the emitter is, unless told the place', () => {
        const ps = system({worldSpace: true});
        const kernels = new KernelRun(ps);
        const matrix = translation(10, 20, 30);
        matrix.elements[0] = 2;
        matrix.elements[5] = 3;
        kernels.newborns(1, {matrix});
        const overrides = overriding({worldPosition: v(7, 8, 9), worldVelocity: v(-1, 0, 1)});
        kernels.newborns(1, {matrix, overrides}).dispatch();
        const [usual, placed] = kernels.all();
        expectNear(usual.position, [12, 20, 30], 1e-6);
        expectNear(usual.velocity, [4, 0, 0], 1e-6);
        expectNear(usual.startSize, [1, 1.5, 0.5], 1e-6);
        expectNear(placed.position, [7, 8, 9]);
        expectNear(placed.velocity, [-1, 0, 1]);
    });

    it('spreads a run of particles along the way the emitter went', () => {
        const kernels = new KernelRun(system({worldSpace: true, shape: new PointEmitter()}));
        const along = {matrix: translation(10, 0, 0), from: v(0, 4, 0)};
        kernels.newborns(4, {...along, pathStart: 0.25, pathStep: 0.25});
        // Not past the end, which the last one may land on.
        kernels.newborns(2, {...along, pathStart: 0.9, pathStep: 0.5});
        kernels.dispatch();
        const places = kernels.all().map(({position}) => position);
        [0.25, 0.5, 0.75, 1, 0.9, 1].forEach((t, i) => expectNear(places[i], [10 * t, 4 - 4 * t, 0], 1e-5));
    });

    describe('for the particles of a parent', () => {
        const {color, size, rotation, lifetime} = SubEmitterInheritMask;

        function parentWith(turn: number | Quaternion): SpriteParticle {
            const parent = new SpriteParticle();
            parent.color.set(0.5, 0.25, 1, 0.5);
            parent.size.set(2, 3, 4);
            parent.rotation = turn;
            parent.life = 2;
            parent.age = 0.5;
            return parent;
        }

        it('is what they inherit, and nothing they do not', () => {
            const kernels = new KernelRun(system({worldSpace: true, startLife: constant(1)}));
            const parent = parentWith(0.4);
            for (const inherit of [0, color, size, rotation, lifetime]) {
                kernels.newborns(1, {parent, inherit});
            }
            kernels.dispatch();
            const [plain, coloured, sized, turned, aged] = kernels.all();
            expectNear(coloured.startColor, [0.5, 0.2, 0.6, 0.45], 1e-6);
            expectNear(sized.startSize, [1, 1.5, 2], 1e-6);
            expect(turned.rotation[0]).toBeCloseTo(0.7, 5);
            // Three quarters of the parent's life are left.
            expect(aged.life[0]).toBeCloseTo(45, 0);
            for (const [field, except] of [
                ['startColor', coloured],
                ['startSize', sized],
                ['rotation', turned],
                ['life', aged],
            ] as const) {
                for (const other of [coloured, sized, turned, aged].filter((one) => one !== except)) {
                    expect(other[field]).toEqual(plain[field]);
                }
            }
        });

        it('is the turn of a parent that is a mesh, for a mesh', () => {
            const parent = parentWith(new Quaternion().setFromAxisAngle(v(1, 0, 0), 0.5));
            const born = (parameters: Parameters, source: Partial<SpawnSource> = {parent, inherit: rotation}) => {
                const kernels = new KernelRun(system({worldSpace: true, startRotation: constant(0.3), ...parameters}));
                return kernels.newborns(1, source).dispatch().particle(0);
            };
            const own = new Quaternion().setFromAxisAngle(v(0, 0, 1), 0.3);
            const expected = (parent.rotation as Quaternion).clone().multiply(own);
            expectNear(born(mesh).turn, vector4(expected), 1e-6);
            expectNear(born(mesh, {parent, inherit: 0}).turn, vector4(own), 1e-6);
            // Neither has a use for the other's kind of turn.
            expect(born({}).rotation[0]).toBeCloseTo(0.3, 6);
            expectNear(born(mesh, {parent: parentWith(0.4), inherit: rotation}).turn, vector4(own), 1e-6);
        });

        it('is no life at all of a parent at its end, and all of it of one without a life', () => {
            const kernels = new KernelRun(system({worldSpace: true, startLife: constant(1)}));
            const [ended, endless] = [parentWith(0), parentWith(0)];
            ended.age = 3;
            endless.life = 0;
            kernels.newborns(1, {parent: ended, inherit: lifetime});
            kernels.newborns(1, {parent: endless, inherit: lifetime});
            kernels.step().dispatch();
            expect(kernels.all().map(({life}) => Math.round(life[0]))).toEqual([0, 60]);
        });
    });
});

describe('the steps a dispatch runs', () => {
    const behaviors = () => [
        new ApplyForce(v(0, -3, 0), curve(0, 1, 2, 3) as never),
        new SpeedOverLife(curve(1, 1, 0.5, 0)),
        new RotationOverLife(constant(2)),
    ];

    it('come to the same however they are split over dispatches', () => {
        const atOnce = new KernelRun(system({behaviors: behaviors()}));
        atOnce.newborns(4).step(3).newborns(2).step(9).dispatch(0.5);
        const split = new KernelRun(system({behaviors: behaviors()}));
        split.newborns(4).step(1).dispatch().dispatch().step(2).newborns(2).step(4).dispatch(0.9).step(5).dispatch(0.5);
        expect(split.particles).toEqual(atOnce.particles);
        expect(split.instances).toEqual(atOnce.instances);
    });

    it('are for a newborn those since it was born', () => {
        const kernels = new KernelRun(system());
        kernels.newborns(1).step(5).newborns(1).step(3).newborns(1).dispatch();
        expect(kernels.all().map(({age, birth}) => [age[0], birth[0]])).toEqual([
            [8, 0],
            [3, 5],
            [0, 8],
        ]);
        // Drawn where it starts before its first step, wherever the display is.
        kernels.dispatch(0.7);
        expectNear(kernels.instance(2).offset, [1, 0, 0]);
        expect(kernels.instance(0).offset[0]).toBeCloseTo(1 + (8.7 * 2) / 60, 5);
    });

    it('read the way the emitter was turned on each', () => {
        const force = new ApplyForce(v(0, 60, 0), constant(1));
        const ps = system({worldSpace: false, startSpeed: constant(0), behaviors: [force]});
        const kernels = new KernelRun(ps);
        const turnTo = (angle: number) => {
            ps.emitter.rotationQuaternion = BQuaternion.RotationAxis(new BVector3(0, 0, 1), angle);
            ps.emitter.computeWorldMatrix(true);
        };
        kernels.newborns(1).step(2);
        // The world's Y is the emitter's X then.
        turnTo(Math.PI / 2);
        kernels.step(1);
        turnTo(0);
        kernels.dispatch();
        expectNear(kernels.particle(0).velocity, [1, 2, 0], 1e-5);
    });

    it('end the particles whose life is over, which then are drawn and moved no more', () => {
        const kernels = new KernelRun(system());
        kernels.newborns(1).step(24).dispatch();
        expect(kernels.instance(0).size).toEqual([0.5, 0.5, 0.5]);
        kernels.step(1).dispatch();
        expect(
            Object.values(kernels.instance(0))
                .flat()
                .every((x) => x === 0)
        ).toBe(true);
        const {position} = kernels.particle(0);
        kernels.step(10).dispatch();
        expect(kernels.particle(0).position).toEqual(position);
        expect(kernels.particle(0).age).toEqual([25]);
    });

    it('stop within a step for a particle a collision ends', () => {
        const wall = {position: v(1.1, 0, 0), normal: v(-1, 0, 0)};
        const kernels = new KernelRun(
            system({
                startSpeed: constant(6),
                startSize: constant(0.01),
                shape: new ConeEmitter({radius: 0, angle: 0}),
                behaviors: [
                    new ApplyCollision(undefined, 0, {planes: [wall], lifetimeLoss: 1}),
                    new ApplyForce(v(0, 60, 0), constant(1)),
                ],
            })
        );
        const matrix = {overrides: overriding({velocity: v(6, 0, 0)})};
        kernels.newborns(1, matrix).step(30).dispatch();
        const {life, position} = kernels.particle(0);
        expect(life[0]).toBe(0);
        // The wall, less the radius.
        expect(position[0]).toBeCloseTo(1.095, 5);
    });

    it('write back what they change of a particle, and nothing that stays for its life', () => {
        const stored = (parameters: Partial<ParticleSystemParameters>) =>
            Array.from(
                new KernelRun(system(parameters)).program.updateSource.matchAll(/particles\[slot\]\.(\w+) = p\.\1;/g),
                ([, field]) => field
            ).sort();
        const moved = ['age', 'life', 'position', 'previousPosition'];
        expect(stored({})).toEqual(moved);
        // Read in the draw, by a comparison or by another field is no change.
        expect(stored({behaviors: [new SizeOverLife(curve(0, 1, 2, 3))]})).toEqual(moved);
        expect(stored({behaviors: [new ApplyForce(v(0, 1, 0), constant(1))]})).toEqual([...moved, 'velocity']);
        const spin = [new RotationOverLife(constant(1))];
        expect(stored({behaviors: spin})).toEqual([...moved, 'rotation', 'spin'].sort());
        expect(stored({behaviors: spin, renderMode: RenderMode.Mesh})).toEqual([...moved, 'spinTurn', 'turn'].sort());
        expect(stored({ringBufferMode: 'pauseUntilReplaced', maxParticles: 9})).not.toContain('life');
    });

    it('touch no slot past those that were given out', () => {
        const kernels = new KernelRun(system(), 128);
        kernels.particles.fill(0x3f800000, 3 * kernels.program.particleWords);
        const beyond = kernels.particles.slice(3 * kernels.program.particleWords);
        kernels.newborns(3).step(2).dispatch();
        expect(kernels.particles.slice(3 * kernels.program.particleWords)).toEqual(beyond);
        expect(kernels.instances.subarray(3 * kernels.program.instanceWords).every((word) => word === 0)).toBe(true);
    });
});

describe('buildSimulationProgram', () => {
    it('is written for the settings it was given, whatever they are together', () => {
        const rotations = () => [
            constant(1),
            new AxisAngleGenerator(v(0, 1, 0), constant(1)),
            new RandomQuatGenerator(),
        ];
        const rings = ['disabled', 'pauseUntilReplaced', 'loopUntilReplaced'] as const;
        const looks = [{}, mesh, stretched, {renderMode: RenderMode.Beam}];
        for (const look of looks) {
            for (const startRotation of rotations()) {
                for (const rotationAxis of ['z', 'emission'] as const) {
                    for (const ringBufferMode of rings) {
                        for (const flip of [undefined, {x: 0.5, y: 0}]) {
                            const {builder} = programOf(
                                system({...look, startRotation, rotationAxis, ringBufferMode, flip, maxParticles: 9})
                            );
                            expect([builder.unsupported, builder.current()]).toEqual([[], true]);
                        }
                    }
                }
            }
        }
    });

    it('names nothing in a kernel as WGSL names a type', () => {
        const {update, emit} = new ProgramBuilder();
        for (let i = 0; i < 100; i++) {
            expect([update.unique(), emit.unique()].join()).not.toMatch(/\b[uif]\d+\b/);
        }
    });

    it('notices that a sub emitter has come to follow its parents', () => {
        const ps = system({worldSpace: false});
        const {builder} = programOf(ps);
        expect([builder.unsupported, builder.current()]).toEqual([[], true]);
        ps.onlyUsedByOther = true;
        expect(builder.current()).toBe(false);
        ps.onlyUsedByOther = false;
        expect(builder.current()).toBe(true);
    });

    it.each<[string, Parameters | ((ps: ParticleSystem) => void)]>([
        ['trails', {renderMode: RenderMode.Trail}],
        [
            'a sub emitter simulated in local space, whose particles follow their parents',
            {onlyUsedByOther: true, worldSpace: false},
        ],
        ['trails behind the particles', {trails: {}}],
        ['a particleDied listener', (ps) => ps.addEventListener('particleDied', () => {})],
    ])('leaves on the CPU: %s', (reason, setup) => {
        const ps = system(typeof setup === 'function' ? {} : setup);
        if (typeof setup === 'function') {
            setup(ps);
        }
        const {builder} = programOf(ps);
        expect(builder.unsupported).toEqual([reason]);
        // Nothing changes that by itself.
        expect(builder.current()).toBe(true);
    });

    it('gives every reason there is', () => {
        const parameters = {worldSpace: false, onlyUsedByOther: true, trails: {}};
        expect(programOf(system(parameters)).builder.unsupported).toHaveLength(2);
        expect(programOf(system({onlyUsedByOther: true, worldSpace: true})).builder.unsupported).toEqual([]);
        expect(programOf(system()).builder.unsupported).toEqual([]);
    });

    it('notices that what kept a system on the CPU is gone', () => {
        const ps = system({trails: {}});
        const listener = () => {};
        ps.addEventListener('particleDied', listener);
        const {builder} = programOf(ps);
        expect(builder.unsupported).toHaveLength(2);
        ps.trails = undefined;
        expect(builder.current()).toBe(false);
        ps.trails = {};
        expect(builder.current()).toBe(true);
        ps.removeEventListener('particleDied', listener);
        expect(builder.current()).toBe(false);
    });

    const ring = {maxParticles: 8, ringBufferMode: 'loopUntilReplaced' as const};

    it.each<[string, Parameters, (ps: ParticleSystem) => void]>([
        ['worldSpace', {}, (ps) => (ps.worldSpace = !ps.worldSpace)],
        ['renderMode', {}, (ps) => (ps.renderMode = RenderMode.Mesh)],
        ['renderAlignment', {}, (ps) => (ps.renderAlignment = 'local')],
        ['sortMode', {}, (ps) => (ps.sortMode = 'distance')],
        ['a particleDied listener', {}, (ps) => ps.addEventListener('particleDied', () => {})],
        ['a ring buffer', {maxParticles: 8}, (ps) => (ps.ringBufferMode = 'pauseUntilReplaced')],
        ['no ring buffer', ring, (ps) => (ps.maxParticles = undefined)],
        ['what a ring buffer does', ring, (ps) => (ps.ringBufferMode = 'pauseUntilReplaced')],
        ['scalingMode shape', {}, (ps) => (ps.scalingMode = 'shape')],
        ['alignToDirection', {}, (ps) => (ps.alignToDirection = true)],
        ['flip', {}, (ps) => (ps.flip = {x: 0.5, y: 0})],
        ['no flip', {flip: {x: 0.5, y: 0}}, (ps) => (ps.flip = undefined)],
        ['rotationAxis', mesh, (ps) => (ps.rotationAxis = 'emission')],
        ['a size per axis', {}, (ps) => (ps.startSize = new Vector3Function(constant(1), constant(1), constant(1)))],
        [
            'a kind of rotation',
            mesh,
            (ps) => (ps.startRotation = new AxisAngleGenerator(v(0, 0, 1), constant(1)) as never),
        ],
        ...(['axis', 'angles'] as const).map((kind): [string, Parameters, (ps: ParticleSystem) => void] => {
            const turn = () =>
                (kind === 'axis'
                    ? new AxisAngleGenerator(v(1, 0, 0), constant(1))
                    : new EulerGenerator(constant(1), constant(1), constant(1))) as never;
            return [
                `a start rotation by ${kind}, another of the same kind`,
                {...mesh, startRotation: turn()},
                (ps) => (ps.startRotation = turn()),
            ];
        }),
        ['another shape', {}, (ps) => (ps.emitterShape = new CircleEmitter())],
        ['another list of behaviors', {}, (ps) => (ps.behaviors = [])],
        ['one more behavior', {}, (ps) => ps.behaviors.push(new RotationOverLife(constant(1)))],
        [
            'another behavior in place of one',
            {behaviors: [new RotationOverLife(constant(1))]},
            (ps) => (ps.behaviors[0] = new RotationOverLife(constant(1))),
        ],
    ])('was written for another system once this changes: %s', (_name, parameters, change) => {
        const ps = system(parameters);
        const {builder} = programOf(ps);
        expect(builder.unsupported).toEqual([]);
        expect(builder.current()).toBe(true);
        change(ps);
        expect(builder.current()).toBe(false);
        // And what is written in its place stands.
        expect(programOf(ps).builder.current()).toBe(true);
    });

    it('was written for any generator with two ends a start value is given', () => {
        const ps = system();
        const {builder} = programOf(ps);
        ps.startSpeed = new IntervalValue(1, 2);
        ps.startLife = curve(1, 2, 3, 4);
        ps.startSize = new IntervalValue(1, 2);
        ps.startRotation = new IntervalValue(1, 2);
        ps.startColor = new Gradient();
        ps.startTileIndex = constant(3) as never;
        expect(builder.current()).toBe(true);
        // One it cannot write is a reason to leave for the CPU.
        class Own extends IntervalValue {}
        ps.startSpeed = new Own(1, 2);
        expect(builder.current()).toBe(false);
        expect(programOf(ps).builder.unsupported).toEqual(['startSpeed: a generator of its own kind']);
    });

    it('was not written for what it reads each frame', () => {
        const ps = system({worldSpace: true, flip: {x: 0.5, y: 0.5}, ...ring});
        const {builder} = programOf(ps);
        tilt(ps);
        ps.tint = {r: 1, g: 0, b: 0, a: 1};
        ps.flip = {x: 1, y: 0.1};
        ps.ringBufferLoopRange = {x: 0.1, y: 0.2};
        ps.maxParticles = 5;
        (ps.emitterShape as CircleEmitter).radius = 7;
        ps.duration = 9;
        ps.emissionOverTime = constant(50);
        expect(builder.current()).toBe(true);
    });

    /** Systems as different as effects are, each with numbers of its own made from `x`. */
    const EFFECTS: Record<string, (x: number) => Parameters> = {
        plain: () => ({}),
        numbers: (x) => ({
            startLife: new IntervalValue(x, 2 * x),
            startSpeed: constant(x),
            startSize: constant(x),
            startColor: new ConstantColor(new Vector4(x, x, x, 1)),
            shape: new CircleEmitter({radius: x, arc: x, thickness: 1 / x, mode: EmitterMode.Burst}),
        }),
        behaviors: (x) => ({
            behaviors: [
                new ApplyForce(v(x, 1, 0), constant(x)),
                new SizeOverLife(curve(x, 0, 0, 1)),
                new RotationOverLife(new IntervalValue(-x, x)),
                new Noise(constant(x), constant(x)),
            ],
        }),
        mesh: (x) => ({
            ...mesh,
            startRotation: new EulerGenerator(constant(x), constant(1), constant(0)) as never,
            behaviors: [new Rotation3DOverLife(new AxisAngleGenerator(v(x, 1, 0), constant(x)))],
        }),
        stretched: (x) => ({...stretched, rendererEmitterSettings: {speedFactor: x, lengthFactor: x}}),
    };

    it('writes one pair of kernels for effects that differ in numbers only', () => {
        const sources = new Set<string>();
        for (const [name, make] of Object.entries(EFFECTS)) {
            const [a, b, c] = [2, 2, 3].map((x) => programOf(system(make(x))));
            expect([name, b.emitSource, b.updateSource]).toEqual([name, a.emitSource, a.updateSource]);
            expect([name, c.emitSource, c.updateSource]).toEqual([name, a.emitSource, a.updateSource]);
            expect([c.recordWords, c.particleWords, c.instanceWords]).toEqual([
                a.recordWords,
                a.particleWords,
                a.instanceWords,
            ]);
            expect(c.layout).toEqual(a.layout);
            sources.add(a.updateSource);
        }
        // The first two are one effect with other numbers, but for the shape of the emission.
        expect(sources.size).toBe(Object.keys(EFFECTS).length - 1);
    });

    it('tells the words a record, a particle and an instance take', () => {
        for (const make of Object.values(EFFECTS)) {
            const {builder, emitSource, updateSource, ...program} = programOf(system(make(2)));
            expect(program.recordWords).toBe(RECORD.size + builder.recordBlock.size);
            expect(program.particleWords).toBe(new WgslModule(emitSource).strideOf(BINDINGS.particles));
            expect(program.particleWords).toBe(new WgslModule(updateSource).strideOf(BINDINGS.particles));
            expect(program.instanceWords).toBe(program.layout.reduce((sum, [, size]) => sum + size, 0));
            expect(program.ring).toBe(false);
        }
        expect(programOf(system(ring)).ring).toBe(true);
    });

    it('has each kernel bind the tables only where it reads them', () => {
        const {particles, frame, instances, tables} = BINDINGS;
        const bound = (parameters: Parameters) => {
            const program = programOf(system(parameters));
            const [emit, update] = [program.emitSource, program.updateSource].map(
                (source) => new WgslModule(source).bound
            );
            expect(program.emitReadsTables).toBe(emit.includes(tables));
            expect(program.updateReadsTables).toBe(update.includes(tables));
            return [emit, update];
        };
        expect(bound({})).toEqual([
            [particles, frame],
            [particles, frame, instances],
        ]);
        expect(bound({behaviors: [new SizeOverLife(curve(0, 1, 1, 0))]})).toEqual([
            [particles, frame],
            [particles, frame, instances, tables],
        ]);
        // A start value is read off its curve on the CPU.
        expect(bound({startSpeed: curve(0, 1, 1, 0)})[0]).toEqual([particles, frame]);
    });

    it('reads the emitter’s frame each step only where a behavior turns by it', () => {
        const reads = (parameters: Parameters) => programOf(system(parameters)).builder.readsFrame;
        const force = () => [new ApplyForce(v(0, 1, 0), constant(1))];
        expect(reads({})).toBe(false);
        expect(reads({worldSpace: true, behaviors: force()})).toBe(false);
        expect(reads({worldSpace: false, behaviors: force()})).toBe(true);
    });

    it('is written from a spawn that has not happened yet', () => {
        const ps = system({startLife: constant(1)});
        const spawn = spawnSource(ps);
        const {builder} = programOf(ps, spawn);
        const life = () => {
            const words = new WordWriter();
            builder.recordBlock.appendTo(words);
            return Math.round(words.f32[0]);
        };
        expect(life()).toBe(60);
        spawn.overrides = overriding({life: 2});
        expect(life()).toBe(120);
        spawn.overrides = undefined;
        (ps.startLife as ReturnType<typeof constant>).value = 3;
        expect(life()).toBe(180);
    });
});
