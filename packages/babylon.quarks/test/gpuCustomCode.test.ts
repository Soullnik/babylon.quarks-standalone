import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Scene} from '@babylonjs/core/scene';
import {
    ApplyCollision,
    ApplyForce,
    AxisAngleGenerator,
    Behavior,
    ColorBySpeed,
    ColorGenerator,
    ColorOverLife,
    ColorRange,
    ConstantColor,
    EmitterShape,
    ForceOverLife,
    FunctionColorGenerator,
    FunctionValueGenerator,
    GeneratorMemory,
    Gradient,
    InheritVelocity,
    IntervalValue,
    LimitSpeedOverLife,
    Particle,
    PiecewiseBezier,
    Quaternion,
    RandomBetweenCurves,
    RandomColor,
    Rotation3DOverLife,
    RotationOverLife,
    ShapeTransform,
    SizeBySpeed,
    SizeOverLife,
    SpeedOverLife,
    SpriteParticle,
    ValueGenerator,
    Vector2,
    Vector3,
    Vector3Function,
    Vector4,
} from 'quarks.core';
import type {BehaviorWGSL, EmitterShapeWGSL, GeneratorWGSL} from '../src';
import type {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {RenderMode} from '../src/VFXBatch';
import {
    burstSystem,
    constant,
    curve,
    expectNear,
    expectSameAsCpu as expectSameKernels,
    KernelRun,
    Play,
    programOf,
    spread,
    tilt,
    v,
} from './gpuTestUtils';

/**
 * WGSL an author gives a class of his own: what becomes of its text, and that the kernels with it do
 * what the JavaScript does. What a real compiler makes of it is for `npm run validate:shaders`.
 */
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
const system = (parameters: Parameters = {}): ParticleSystem => burstSystem(scene, parameters);
const expectSameAsCpu = (parameters: Parameters, play?: Play) => expectSameKernels(scene, parameters, play);

/** A behavior that does nothing in JavaScript; each test gives a subclass its WGSL. */
abstract class Custom implements Behavior {
    type = 'Custom';
    initialize(_particle: SpriteParticle): void {}
    update(_particle: SpriteParticle, _delta: number): void {}
    frameUpdate(_delta: number): void {}
    toJSON() {
        return {type: this.type};
    }
    clone(): Behavior {
        return this;
    }
    reset(): void {}
}

/** One whose class has `wgsl`. */
function withWgsl(wgsl: BehaviorWGSL<never>): Custom {
    return new (class extends Custom {
        static readonly wgsl = wgsl;
    })();
}

/** Slows particles down in proportion to their speed: Unity's Limit Velocity "Drag". */
class Drag extends Custom {
    static readonly wgsl: BehaviorWGSL<Drag> = {
        inputs: {drag: {type: 'f32', value: (behavior) => behavior.drag}},
        update: 'particle.velocity *= max(0.0, 1.0 - input.drag * delta);',
    };
    override type = 'Drag';
    constructor(public drag = 1) {
        super();
    }
    override update(particle: SpriteParticle, delta: number): void {
        particle.velocity.multiplyScalar(Math.max(0, 1 - this.drag * delta));
    }
}

/** Speeds particles up along y over their life. */
class Updraft extends Custom {
    static readonly wgsl: BehaviorWGSL<Updraft> = {
        inputs: {strength: {type: 'value', value: (behavior) => behavior.strength}},
        update: 'particle.velocity.y += input.strength(particle.age / particle.life) * delta;',
    };
    override type = 'Updraft';
    constructor(public strength: ValueGenerator | FunctionValueGenerator) {
        super();
    }
    override initialize(particle: SpriteParticle): void {
        this.strength.startGen(particle.memory);
    }
    override update(particle: SpriteParticle, delta: number): void {
        particle.velocity.y += this.strength.genValue(particle.memory, particle.age / particle.life) * delta;
    }
}

/** Memory of its own, a helper, a private field, an early end, every type of input. */
class Spiral extends Custom {
    static readonly wgsl: BehaviorWGSL<Spiral> = {
        inputs: {
            time: {type: 'f32', value: (behavior) => behavior.time},
            pace: {type: 'vec2f', value: (behavior) => behavior.pace},
            lift: {type: 'vec3f', value: (behavior) => behavior.lift},
            from: {type: 'vec4f', value: (behavior) => behavior.from},
        },
        memory: {heading: 'f32', start: 'vec3f'},
        functions: 'fn onCircle(angle: f32) -> vec3f { return vec3f(cos(angle), 0.0, sin(angle)); }',
        initialize: `memory.heading = input.from.x * 6.0; // ; { as a comment may have them
            memory.start = particle.position;
            particle.position += input.lift; particle.velocity = vec3f(0.0);`,
        update: `memory.heading += input.pace.x * delta;
            particle.velocity = onCircle(memory.heading + input.time) * input.pace.y + memory.start;
            if (particle.age > 0.21 && memory.start.x < 0.0) { return; }
            particle.position.y += 0.01;`,
    };
    override type = 'Spiral';
    private time = 0;
    private readonly pace = new Vector2(3, 2);
    private readonly lift = v(0, 1, 0.5);
    private readonly from = {r: 0.5, g: 0, b: 0, a: 1};
    private readonly kept = new Map<SpriteParticle, {heading: number; start: [number, number, number]}>();
    override initialize(particle: SpriteParticle): void {
        const {x, y, z} = particle.position;
        this.kept.set(particle, {heading: this.from.r * 6, start: [x, y, z]});
        particle.position.add(this.lift);
        particle.velocity.set(0, 0, 0);
    }
    override frameUpdate(delta: number): void {
        this.time += delta;
    }
    override update(particle: SpriteParticle, delta: number): void {
        const kept = this.kept.get(particle)!;
        kept.heading += this.pace.x * delta;
        const angle = kept.heading + this.time;
        const [x, y, z] = kept.start;
        particle.velocity.set(Math.cos(angle) * this.pace.y + x, y, Math.sin(angle) * this.pace.y + z);
        if (particle.age > 0.21 && x < 0) {
            return;
        }
        particle.position.y += 0.01;
    }
}

const reasons = (...behaviors: Behavior[]) => programOf(system({behaviors})).builder.unsupported;

describe('the text of custom code', () => {
    /** What becomes of `update`, or why it is refused. */
    function rewritten(update: string, more: Partial<BehaviorWGSL<never>> = {}): string {
        const inputs = {
            drag: {type: 'f32', value: () => 1},
            from: {type: 'vec3f', value: () => v(1, 2, 3)},
            pull: {type: 'value', value: () => ONE},
        } as const;
        const behavior = withWgsl({inputs, memory: {heading: 'f32'}, update, ...more});
        const {unsupported, customs} = programOf(system({behaviors: [behavior]})).builder;
        if (unsupported.length > 0) {
            return unsupported.join('; ').replace('Custom: its WGSL ', '');
        }
        const source = Array.from(customs.values()).pop()?.source ?? '';
        return /var particle = c\dGiven;\n\{\n([^]*)\n\}\nreturn particle;\n\}$/.exec(source)?.[1] ?? '';
    }
    const ONE = constant(1);

    it.each([
        ['particle.velocity *= 2.0;', 'particle.velocity *= 2.0;'],
        ['particle . velocity . y = 1.f;', 'particle.velocity . y = 1.f;'],
        ['particle.velocity.x = particle.age;', 'particle.velocity.x = particle_age;'],
        [
            'if (particle.age <= 1.0 && particle.life == 1.0) { memory.heading = 1.0; }',
            'if (particle_age <= 1.0 && particle_life == 1.0) { particle.memory_heading = 1.0; }',
        ],
        ['memory.heading += input.drag;', 'particle.memory_heading += input.drag_;'],
        ['memory.heading = input.from.x;', 'particle.memory_heading = input.from_.x;'],
        ['memory.heading = input.pull(0.5);', 'particle.memory_heading = c0Read_pull(input, 0.5);'],
        ['memory.heading = input.pull (particle.age);', 'particle.memory_heading = c0Read_pull(input, particle_age);'],
        ['memory.heading = random () + random();', 'particle.memory_heading = random() + random();'],
        // What a kernel declares is out of reach, and a local may have any such name.
        ['let curve = 1.0; memory.heading = curve;', 'let c0_curve = 1.0; particle.memory_heading = c0_curve;'],
        ['memory.heading = rand(1u, 2u);', 'particle.memory_heading = c0_rand(1u, 2u);'],
        // So are the names made for the function around it.
        ['let particle_age = 1.0; memory.heading = 1.0;', 'let c0_particle_age = 1.0; particle.memory_heading = 1.0;'],
        ['let c1Input = 1.0; memory.heading = 1.0;', 'let c0_c1Input = 1.0; particle.memory_heading = 1.0;'],
        // A return of a hook hands on what is set so far.
        [
            'if (input.drag > 1.0) { return; } memory.heading = 1.0;',
            'if (input.drag_ > 1.0) { return particle; } particle.memory_heading = 1.0;',
        ],
        // Comments hold others, and a `;`.
        ['memory.heading = 1.0; // a ; and a {', 'particle.memory_heading = 1.0;'],
        ['memory.heading /* a /* b; */ } */ = 1.0;', 'particle.memory_heading   = 1.0;'],
        // These go by what stands in the block alone.
        [
            'let delta = 2.0; let random = 3.0; let t = 1.0; memory.heading = delta;',
            'let delta = 2.0; let random = 3.0; let t = 1.0; particle.memory_heading = delta;',
        ],
    ])('reads %s', (update, code) => expect(rewritten(update)).toBe(code));

    it('gives what its functions declare names of its own', () => {
        const functions = `const size = 2.0;
            struct Ring { radius: f32, size: f32, }
            alias Turn = vec4f;
            fn rotate(ring: Ring, v: vec3f) -> vec3f { return v.zyx * ring.size * size * ring.radius; }`;
        expect(rewritten('particle.velocity = rotate(Ring(1.0, size), particle.velocity.xyz);', {functions})).toBe(
            'particle.velocity = c0_rotate(c0_Ring(1.0, c0_size), particle.velocity.xyz);'
        );
        const behavior = withWgsl({functions, update: 'particle.velocity = rotate(Ring(1.0, size), vec3f(1.0));'});
        const kernels = new KernelRun(system({behaviors: [behavior]}), 1).newborns(1).step().dispatch();
        expect(kernels.particle(0).velocity).toEqual([4, 4, 4]);
    });

    it('leaves the members of what modf and frexp give as they are, whatever its functions declare', () => {
        const functions = 'fn fract(a: f32) -> f32 { return a; } fn exp(a: f32) -> f32 { return modf(a).whole; }';
        const code =
            'memory.heading = modf(2.5).fract + fract(1.0) + frexp(8.0).fract + f32(frexp(8.0).exp) + exp(1.0);';
        expect(rewritten(code, {functions})).toBe(
            'particle.memory_heading = modf(2.5).fract + c0_fract(1.0) + frexp(8.0).fract + f32(frexp(8.0).exp) + c0_exp(1.0);'
        );
    });

    it.each([
        [
            'particle.mass = 1.0;',
            'reads particle.mass, which is none of position, velocity, size, color, alive, age, life, startSize, startColor',
        ],
        ['particle.age = particle.life;', 'sets none of position, velocity, size, color, alive, heading'],
        ['input.speed', 'reads input.speed, which is none of drag, from, pull'],
        ['memory.age = 1.0;', 'reads memory.age, which is none of heading'],
        ['let input = 1.0;', 'uses input as a whole, not input.<name>'],
        ['let copy = particle;', 'uses particle as a whole, not particle.<name>'],
        ['memory.heading = input.pull;', 'has to call input.pull(t)'],
        ['memory.heading = input.drag(1.0);', 'calls input.drag, which is a value'],
        ['memory.heading = 1.0; /* no end', 'has a comment without its end'],
        ['if (true) { memory.heading = 1.0;', 'has a bracket without its pair'],
        ['memory.heading = 1.0; } fn other() {', 'has a bracket without its pair'],
        ['memory.heading = (1.0];', 'has a bracket without its pair'],
        ['#if A\nmemory.heading = 1.0;', 'may have no attribute, directive or var<…>'],
    ])('refuses %s', (update, reason) => expect(rewritten(update)).toBe(reason));

    it.each([
        ['@group(0) @binding(9) var<storage> mine: array<u32>;', 'may have no attribute, directive or var<…>'],
        ['var <private> mine: f32;', 'may have no attribute, directive or var<…>'],
        ['override mine = 1.0;', 'has something else than a fn, const, struct or alias among its functions'],
        ['enable f16;', 'has something else than a fn, const, struct or alias among its functions'],
        ['const_assert true;', 'has something else than a fn, const, struct or alias among its functions'],
        ['fn random() -> f32 { return 0.5; }', 'declares random, a name of the library'],
        ['const input = 1.0;', 'declares input, a name of the library'],
        ['const g = 1.0; struct Mine { g: f32, }', 'has g for a name and for a member of a struct'],
        ['const exp = 1.0; struct Mine { exp: f32, }', 'has exp for a name and for a member of a struct'],
    ])('refuses the functions %s', (functions, reason) =>
        expect(rewritten('memory.heading = 1.0;', {functions})).toBe(reason)
    );

    it('takes a word WGSL reserves for the name of an input and of a memory', () => {
        const names = ['from', 'target', 'class', 'new', 'default', 'loop', 'f32', 'vec3f', 'u', 'x'];
        const behavior = withWgsl({
            inputs: Object.fromEntries(names.map((name, i) => [name, {type: 'f32' as const, value: () => i}])),
            memory: Object.fromEntries(names.map((name) => [name, 'f32' as const])),
            update: names.map((name) => `memory.${name} += input.${name};`).join('\n'),
        });
        const ps = system({behaviors: [behavior]});
        const particle = new KernelRun(ps, 1).newborns(1).step(2).dispatch().particle(0);
        names.forEach((name, i) => {
            const field = Object.keys(particle).find((key) => key.startsWith(`m_${name}_`))!;
            expect([name, particle[field]]).toEqual([name, [i * 2]]);
        });
    });

    it('takes a memory whose name WGSL has for no name of its own', () => {
        const ps = system({
            behaviors: [withWgsl({memory: {_: 'f32', __a: 'f32'}, update: 'memory._ = 1.0; memory.__a = 2.0;'})],
        });
        const {emitSource, updateSource} = programOf(ps);
        // Neither `_` alone nor one that begins with two of them.
        expect(`${emitSource}\n${updateSource}`).not.toMatch(/\b_(?:_\w*)?\b/);
        const particle = new KernelRun(ps, 1).newborns(1).step().dispatch().particle(0);
        const kept = Object.keys(particle).filter((key) => key.startsWith('m_'));
        expect(kept.map((key) => particle[key])).toEqual([[1], [2]]);
    });

    it('is not there where it does nothing', () => {
        const {builder, updateSource, emitSource} = programOf(
            system({
                behaviors: [
                    withWgsl({}),
                    withWgsl({
                        inputs: {speed: {type: 'f32', value: () => 1}},
                        initialize: ' // particle.size ',
                        update: '',
                    }),
                ],
            })
        );
        expect(builder.unsupported).toEqual([]);
        expect(builder.customs.size).toBe(0);
        const plain = programOf(system());
        expect([emitSource, updateSource]).toEqual([plain.emitSource, plain.updateSource]);
    });
});

describe('a custom behavior in the kernels', () => {
    const mesh = {renderMode: RenderMode.Mesh};
    const stretched = {
        renderMode: RenderMode.StretchedBillBoard,
        rendererEmitterSettings: {speedFactor: 0.2, lengthFactor: 1.5},
    };
    const force = () => new ApplyForce(v(0, -3, 1), constant(2));

    it.each<[string, () => Behavior[], Parameters?]>([
        ['Drag', () => [new Drag(4)]],
        ['Drag twice', () => [new Drag(4), new Drag(1)]],
        ['Drag before a force', () => [new Drag(4), force()]],
        ['Drag after a force', () => [force(), new Drag(4)]],
        ['Drag, of meshes', () => [new Drag(4)], mesh],
        ['Drag, stretched', () => [new Drag(4)], stretched],
        ['Drag and a scaled speed', () => [new SpeedOverLife(curve(1, 3, 0, 2)), new Drag(4)]],
        ['Updraft, constant', () => [new Updraft(constant(5))]],
        ['Updraft, over a curve', () => [new Updraft(curve(0, 9, -9, 20))]],
        ['Spiral', () => [new Spiral()]],
        ['Spiral, before others', () => [new Spiral(), force(), new Drag(2)]],
        ['Spiral, stretched', () => [new Spiral()], stretched],
    ])('moves the particles as on the CPU: %s', (...[, behaviors, parameters]) => {
        expectSameAsCpu({behaviors: behaviors(), worldSpace: false, ...parameters});
        expectSameAsCpu({behaviors: behaviors(), worldSpace: true, ...parameters});
        // Between two steps, and with a newborn that was moved.
        expectSameAsCpu({behaviors: behaviors(), worldSpace: true, ...parameters}, {frames: 5, delta: 1 / 144});
    });

    it('has a look at the speed before it drawn from there, as a stock one that changes the speed', () => {
        const look = () => new SizeBySpeed(curve(0, 1, 2, 3), new IntervalValue(0, 4));
        expectSameAsCpu({behaviors: [look(), new Drag(4)]});
        expectSameAsCpu({behaviors: [new Drag(4), look()]});
    });

    it('sees the ages and the sizes the particles have', () => {
        const seen = withWgsl({
            memory: {born: 'vec4f', stepped: 'vec4f', size: 'vec3f'},
            initialize:
                'memory.born = vec4f(particle.age, particle.life, particle.startSize.x, particle.startColor.a);',
            update: 'memory.stepped = vec4f(particle.age, particle.life, delta, 1.0); memory.size = particle.startSize;',
        });
        const ps = system({behaviors: [seen]});
        const particle = new KernelRun(ps, 1).newborns(1).step(4).dispatch().particle(0);
        const [born, stepped, size] = ['born', 'stepped', 'size'].map(
            (name) => particle[Object.keys(particle).find((key) => key.startsWith(`m_${name}_`))!]
        );
        // A life is kept in steps, a thousandth of one longer.
        expectNear(born, [0, 0.4, 0.5, 0.9], 1e-4);
        // The age before the step, as `update` has it on the CPU.
        expectNear(stepped, [3 / 60, 0.4, 1 / 60, 1], 1e-4);
        expectNear(size, [0.5, 0.5, 0.5], 1e-6);
    });

    it('ends a particle for the behaviors after it and for good', () => {
        const ends = withWgsl({update: 'particle.alive = particle.position.x > 0.0;'});
        const {builder, wholeAges} = programOf(system({behaviors: [ends, force()]}));
        expect(builder.endsParticles).toBe(true);
        expect(wholeAges).toBe(false);
        const kernels = new KernelRun(system({behaviors: [ends, force()], startSpeed: constant(0)}));
        kernels.newborns(6).step(1).dispatch();
        const alive = kernels.all().filter(({life}) => life[0] > 0);
        expect(alive.length).toBeGreaterThan(0);
        expect(alive.length).toBeLessThan(6);
        expect(alive.every(({position}) => position[0] > 0)).toBe(true);
    });

    it('goes on working with what came before in the list, hit by a plane', () => {
        const floor = () =>
            new ApplyCollision(undefined, 0.5, {planes: [{position: v(0, 0.3, 0), normal: v(0, -1, 0)}]});
        expectSameAsCpu({behaviors: [new Updraft(constant(30)), floor(), new Drag(3)]});
        expectSameAsCpu({behaviors: [floor(), new Updraft(curve(0, 9, -9, 20))]});
    });

    it('is held at the end of its life in a ring buffer', () => {
        for (const ringBufferMode of ['pauseUntilReplaced', 'loopUntilReplaced'] as const) {
            expectSameAsCpu(
                {behaviors: [new Updraft(curve(0, 9, -9, 20))], ringBufferMode, maxParticles: 6},
                {frames: 40}
            );
        }
    });
});

/** Grows particles by a share of what they are, and fades them. */
class Swell extends Custom {
    static readonly wgsl: BehaviorWGSL<Swell> = {
        inputs: {
            growth: {type: 'vec3f', value: (behavior) => behavior.growth},
            fade: {type: 'f32', value: (behavior) => behavior.fade},
        },
        update: `particle.size *= 1.0 + input.growth * delta;
            particle.color.a = max(0.0, particle.color.a - input.fade * delta);
            particle.color.r *= 0.98;`,
    };
    override type = 'Swell';
    constructor(
        public growth = v(3, 1, -2),
        public fade = 1
    ) {
        super();
    }
    override update({size, color}: SpriteParticle, delta: number): void {
        size.x *= 1 + this.growth.x * delta;
        size.y *= 1 + this.growth.y * delta;
        size.z *= 1 + this.growth.z * delta;
        color.w = Math.max(0, color.w - this.fade * delta);
        color.x *= 0.98;
    }
}

/** Takes from the size until it is below zero, where it was born as another. */
class Shrink extends Custom {
    static readonly wgsl: BehaviorWGSL<Shrink> = {
        initialize: 'particle.size.y = 2.0; particle.color = vec4f(0.1, 0.2, 0.3, 0.4);',
        update: 'particle.size -= vec3f(2.0, 1.0, 0.0) * delta; particle.velocity.x += particle.size.x * delta;',
    };
    override type = 'Shrink';
    override initialize({size, color}: SpriteParticle): void {
        size.y = 2;
        color.set(0.1, 0.2, 0.3, 0.4);
    }
    override update({size, velocity}: SpriteParticle, delta: number): void {
        size.x -= 2 * delta;
        size.y -= delta;
        velocity.x += size.x * delta;
    }
}

describe('a size and a colour custom code names', () => {
    const grow = () => new SizeOverLife(curve(0.2, 1, 3, 0));
    const fade = () =>
        new ColorOverLife(
            new Gradient(
                [
                    [{r: 1, g: 0.5, b: 0}, 0],
                    [{r: 0, g: 0.5, b: 1}, 1],
                ],
                [
                    [1, 0],
                    [0, 1],
                ]
            )
        );
    const floor = () =>
        new ApplyCollision(undefined, 0.5, {planes: [{position: v(0, -0.5, 0), normal: v(0, 1, 0)}], radiusScale: 1});

    it.each<[string, () => Behavior[], Parameters?]>([
        ['alone', () => [new Swell()]],
        ['twice', () => [new Swell(), new Swell(v(1, 1, 1), 0.2)]],
        ['after stock looks', () => [grow(), fade(), new Swell()]],
        ['before stock looks', () => [new Swell(), grow(), fade()]],
        [
            'between two',
            () => [grow(), new Swell(), new SizeBySpeed(curve(0, 1, 2, 3), new IntervalValue(0, 4)), fade()],
        ],
        [
            'of a particle that changes its speed',
            () => [new SizeBySpeed(curve(0, 1, 2, 3), new IntervalValue(0, 4)), new Drag(3), new Swell()],
        ],
        ['that it sets at the birth and takes below zero', () => [new Shrink()]],
        ['in a collision', () => [new ApplyForce(v(0, -20, 0), constant(1)), new Swell(), floor(), grow()]],
        ['in a collision, before', () => [new ApplyForce(v(0, -20, 0), constant(1)), grow(), floor(), new Swell()]],
        ['of meshes', () => [grow(), new Swell()], {renderMode: RenderMode.Mesh}],
        [
            'stretched',
            () => [grow(), new Swell(), new Drag(2)],
            {renderMode: RenderMode.StretchedBillBoard, rendererEmitterSettings: {speedFactor: 0.2, lengthFactor: 1.5}},
        ],
        ['in a ring buffer', () => [grow(), new Swell()], {ringBufferMode: 'pauseUntilReplaced', maxParticles: 6}],
        [
            'in a loop',
            () => [grow(), fade(), new Swell()],
            {
                ringBufferMode: 'loopUntilReplaced',
                ringBufferLoopRange: new Vector2(0.1, 0.2),
                maxParticles: 6,
            } as Parameters,
        ],
    ])('are kept from step to step, and carried on between two: %s', (...[, behaviors, parameters]) => {
        // One step, and a part of the next: a newborn's first look is not one it went to.
        const first = {frames: 3, delta: 1 / 144};
        for (const worldSpace of [false, true]) {
            for (const play of [first, {frames: 15}, {frames: 5, delta: 1 / 144}, {frames: 40, delta: 1 / 144}]) {
                expectSameAsCpu({behaviors: behaviors(), worldSpace, ...parameters}, play);
            }
        }
    });

    it('are kept only where one is named, each by itself', () => {
        const states = (...behaviors: Behavior[]) => {
            const {builder} = programOf(system({behaviors}));
            return ['size', 'last_size', 'color', 'last_color'].filter((name) => builder.hasState(name));
        };
        expect(states(grow(), fade(), new Drag())).toEqual([]);
        expect(states(withWgsl({update: 'particle.velocity *= 2.0; // not particle.size'}))).toEqual([]);
        expect(states(grow(), withWgsl({initialize: 'particle . size *= 2.0;'}))).toEqual(['size', 'last_size']);
        expect(states(withWgsl({update: 'particle.velocity.x = particle.color.a;'}))).toEqual(['color', 'last_color']);
        // One that is not its own, or cannot be read, keeps the system on the CPU as it would.
        expect(reasons(withWgsl({update: 'particle.size *= 2.0; /* no end'}))).toEqual([
            'Custom: its WGSL has a comment without its end',
        ]);
    });

    it('have the bounds open for a size set at the birth, and count on no less than the start size', () => {
        const builderOf = (...behaviors: Behavior[]) => programOf(system({behaviors})).builder;
        expect(builderOf(new Shrink()).opensBounds).toBe(true);
        expect(builderOf(new Swell()).opensBounds).toBe(false);
        const small = () => new SizeOverLife(curve(0.1, 0.1, 0.1, 0.1));
        expect(builderOf(small(), new Swell()).growth()).toBe(1);
    });

    it('go on from the start values in particles that have lived without them', () => {
        const swell = new Swell(v(0, 0, 0), 0);
        const ps = system({behaviors: [grow()]});
        const kernels = new KernelRun(ps, 1).newborns(1).step(3).dispatch();
        ps.behaviors = [swell];
        kernels.rewrite().step().dispatch();
        expectNear(kernels.particle(0).size, [0.5, 0.5, 0.5], 1e-6);
        expectNear(kernels.instance(0).size, [0.5, 0.5, 0.5], 1e-6);
    });
});

/** Starts every particle at one place, and sends it one way. */
class Nozzle implements EmitterShape {
    static readonly wgsl: EmitterShapeWGSL<Nozzle> = {
        inputs: {
            place: {type: 'vec3f', value: (shape) => shape.place},
            way: {type: 'vec3f', value: (shape) => shape.way},
            push: {type: 'value', value: (shape) => shape.push},
        },
        functions: 'fn sent(way: vec3f, speed: f32) -> vec3f { return way * speed; }',
        initialize: `particle.position = input.place;
            if (particle.startSpeed == 0.0) { return; }
            particle.velocity = sent(input.way, particle.startSpeed * input.push(0.5));`,
    };
    type = 'nozzle';
    push: ValueGenerator | FunctionValueGenerator = curve(1, 1, 1, 1);
    constructor(
        public place = v(0.5, 1, -2),
        public way = v(0.6, 0, 0.8),
        public transform?: ShapeTransform
    ) {}
    initialize(particle: Particle): void {
        particle.position.copy(this.place);
        particle.velocity.copy(this.way).multiplyScalar(particle.startSpeed);
        this.transform?.apply(particle);
    }
    update(): void {}
    toJSON() {
        return {type: this.type};
    }
    clone(): EmitterShape {
        return new Nozzle(this.place, this.way, this.transform);
    }
}

/** Starts particles at random along a line. */
class LineEmitter extends Nozzle {
    static override readonly wgsl: EmitterShapeWGSL<LineEmitter> = {
        inputs: {length: {type: 'f32', value: (shape) => shape.length}},
        initialize: `particle.position = vec3f((random() - 0.5) * input.length, 0.0, 0.0);
            particle.velocity = vec3f(0.0, particle.startSpeed, 0.0);`,
    };
    override type = 'line';
    length = 4;
}

describe('a custom shape in the kernels', () => {
    const turned = () => new ShapeTransform(v(1, -2, 0.5), new Quaternion(0.5, -0.5, 0.5, 0.5), v(3, 0.5, 1));
    const mesh = {renderMode: RenderMode.Mesh};

    it.each<[string, () => EmitterShape, Parameters?]>([
        ['as it is', () => new Nozzle()],
        ['moved, turned and scaled', () => new Nozzle(undefined, undefined, turned())],
        [
            'scaled to nothing the way it sends',
            () => new Nozzle(v(1, 1, 1), v(0, 1, 0), new ShapeTransform(undefined, undefined, v(1, 0, 1))),
        ],
        ['sent at no length of 1', () => new Nozzle(v(1, 1, 1), v(0, 3, 1), turned())],
        ['at no speed', () => new Nozzle(undefined, undefined, turned()), {startSpeed: constant(0)}],
        ['backwards', () => new Nozzle(undefined, undefined, turned()), {startSpeed: constant(-3)}],
        ['scaled with the emitter', () => new Nozzle(undefined, undefined, turned()), {scalingMode: 'shape'}],
        ['of meshes', () => new Nozzle(undefined, undefined, turned()), {...mesh, alignToDirection: true}],
        ['about its axis', () => new Nozzle(), {...mesh, rotationAxis: 'emission'}],
        [
            'about its axis, at no speed',
            () => new Nozzle(undefined, undefined, turned()),
            {...mesh, rotationAxis: 'emission', startSpeed: constant(0)},
        ],
        [
            'about its axis, backwards',
            () => new Nozzle(v(1, 1, 1), v(0, 3, 1), turned()),
            {...mesh, rotationAxis: 'emission', startSpeed: constant(-2), scalingMode: 'shape'},
        ],
        ['along the velocity', () => new Nozzle(), {alignToDirection: true}],
        ['before a custom behavior', () => new Nozzle(), {behaviors: [new Spiral(), new Drag(2)]}],
    ])('starts the particles as on the CPU: %s', (...[, shape, parameters]) => {
        for (const worldSpace of [false, true]) {
            expectSameAsCpu({behaviors: [new Drag(1)], ...parameters, shape: shape(), worldSpace}, {frames: 5});
        }
    });

    it('rolls each newborn a place of its own, the same ones with the seed', () => {
        const play = (seed: number) => {
            const ps = system({shape: new LineEmitter()});
            const places = new KernelRun(ps, 400, seed).newborns(400).step(0).dispatch().all();
            for (const {position, velocity} of places) {
                expect([...position.slice(1), ...velocity]).toEqual([0, 0, 0, 2, 0]);
            }
            return places.map(({position}) => position[0]);
        };
        const places = play(3);
        const [mean, deviation] = spread(places);
        expect(Math.abs(mean)).toBeLessThan(0.2);
        expect(deviation).toBeCloseTo(4 / Math.sqrt(12), 0);
        expect(Math.max(...places.map(Math.abs))).toBeLessThanOrEqual(2);
        expect(new Set(places).size).toBeGreaterThan(390);
        expect(play(3)).toEqual(places);
        expect(play(4)).not.toEqual(places);
    });

    it('gives way to where and how fast a newborn is told to start', () => {
        const none = {
            life: undefined,
            size: undefined,
            color: undefined,
            worldPosition: undefined,
            worldVelocity: undefined,
        };
        const given = (overrides: {position?: Vector3; velocity?: Vector3; addShapePosition: boolean}) => {
            const ps = system({shape: new Nozzle(), worldSpace: false});
            const all = {position: undefined, velocity: undefined, ...none, ...overrides};
            const {position, velocity} = new KernelRun(ps, 1)
                .newborns(1, {overrides: all})
                .step(0)
                .dispatch()
                .particle(0);
            return [...position, ...velocity];
        };
        expectNear(given({position: v(7, 8, 9), addShapePosition: false}), [7, 8, 9, 1.2, 0, 1.6], 1e-6);
        expectNear(given({position: v(7, 8, 9), addShapePosition: true}), [7.5, 9, 7, 1.2, 0, 1.6], 1e-6);
        expectNear(given({velocity: v(3, 4, 5), addShapePosition: false}), [0.5, 1, -2, 3, 4, 5], 1e-6);
    });

    it('reads its inputs as they are when a particle is born', () => {
        const shape = new Nozzle();
        const ps = system({shape, behaviors: [], worldSpace: false});
        const kernels = new KernelRun(ps, 2).newborns(1);
        shape.place = v(9, 9, 9);
        kernels.newborns(1).step(0).dispatch();
        expect(kernels.all().map(({position}) => position[0])).toEqual([0.5, 9]);
        expect(kernels.program.builder.current()).toBe(true);
        shape.transform = turned();
        expect(kernels.program.builder.current()).toBe(false);
    });

    it('has the bounds open, and what keeps it on the CPU told', () => {
        const reasonsOf = (shape: EmitterShape) => programOf(system({shape})).builder.unsupported;
        const withShape = (wgsl: EmitterShapeWGSL<never>) =>
            new (class extends Nozzle {
                static override readonly wgsl = wgsl;
            })();
        const {builder} = programOf(system({shape: new LineEmitter()}));
        expect([builder.unsupported, builder.opensBounds]).toEqual([[], true]);
        expect(programOf(system()).builder.opensBounds).toBe(false);
        class Other extends Nozzle {}
        expect(reasonsOf(new Other())).toEqual(['Other: inherits the WGSL of Nozzle, which may not hold for it']);
        const patched = Object.assign(new Nozzle(), {initialize: () => {}});
        expect(reasonsOf(patched)).toEqual([
            "nozzle: its initialize is set on the instance, and its WGSL is the class's",
        ]);
        expect(reasonsOf(withShape({initialize: 'particle.size = vec3f(1.0);'}))).toEqual([
            'nozzle: its WGSL reads particle.size, which is none of position, velocity, startSpeed',
        ]);
        expect(reasonsOf(withShape({initialize: 'particle.startSpeed = 1.0;'}))).toEqual([
            'nozzle: its WGSL sets none of position, velocity',
        ]);
        // One that does nothing leaves the newborn at the emitter, standing still.
        const still = new KernelRun(system({shape: withShape({initialize: ''}), worldSpace: false}), 1);
        const {position, velocity} = still.newborns(1).step(0).dispatch().particle(0);
        expect([position, velocity]).toEqual([
            [0, 0, 0],
            [0, 0, 0],
        ]);
    });
});

describe('the inputs of custom code', () => {
    it('are read anew each step and at each birth, without other kernels', () => {
        const drag = new Drag(0);
        const ps = system({behaviors: [drag], startSpeed: constant(1)});
        const kernels = new KernelRun(ps, 1).newborns(1).step();
        drag.drag = 30;
        kernels.step().dispatch();
        expect(Math.hypot(...kernels.particle(0).velocity)).toBeCloseTo(0.5, 5);
        expect(kernels.program.builder.current()).toBe(true);
    });

    it.each([
        [NaN, 0],
        [Infinity, 1],
        [-Infinity, -1],
    ])('that are %p arrive as a number', (value, sign) => {
        const behavior = withWgsl({
            inputs: {given: {type: 'f32', value: () => value}},
            memory: {got: 'f32'},
            update: 'memory.got = select(0.0, select(-1.0, 1.0, input.given > 1e38), abs(input.given) > 1e38);',
        });
        const particle = new KernelRun(system({behaviors: [behavior]}), 1).newborns(1).step().dispatch().particle(0);
        expect(Object.entries(particle).find(([name]) => name.startsWith('m_got_'))![1]).toEqual([sign]);
    });

    /** What `input.given(t)` gives each of `count` particles at a birth and after each of three steps. */
    function given(
        generator: ValueGenerator | FunctionValueGenerator | ColorGenerator | FunctionColorGenerator,
        type: 'value' | 'color',
        count = 400
    ): number[][][] {
        const memory = type === 'value' ? 'f32' : 'vec4f';
        const behavior = withWgsl({
            inputs: {given: {type, value: () => generator} as never},
            memory: {born: memory, got: memory},
            initialize: 'memory.born = input.given(0.0);',
            update: 'memory.got = input.given(particle.age / 0.05);',
        });
        const kernels = new KernelRun(system({behaviors: [behavior]}), count).newborns(count);
        const read = (name: string) =>
            kernels.all().map((particle) => Object.entries(particle).find(([key]) => key.startsWith(name))![1]);
        const got = [1, 2, 3].map(() => {
            kernels.step().dispatch();
            return read('m_got_');
        });
        return [read('m_born_'), ...got];
    }

    it('that are a random range keep the choice from the birth on', () => {
        const [born, ...later] = given(new IntervalValue(2, 4), 'value');
        const [mean, deviation] = spread(born.flat());
        expect(mean).toBeCloseTo(3, 0);
        expect(deviation).toBeCloseTo(2 / Math.sqrt(12), 0);
        later.forEach((got) => expect(got).toEqual(born));
    });

    it('that are colours are read by a call too', () => {
        const a = new Vector4(0, 0.25, 0.5, 1);
        const gradient = new Gradient([
            [{r: 0, g: 0, b: 1}, 0],
            [{r: 1, g: 0, b: 1}, 1],
        ]);
        const [born, first, , last] = given(gradient, 'color', 2);
        expect(born[0]).toEqual([0, 0, 1, 1]);
        expect(first[0]).toEqual([0, 0, 1, 1]);
        expectNear(last[0], [2 / 3, 0, 1, 1]);
        const [kept, ...later] = given(new ColorRange(a, new Vector4(1, 1, 1, 1)), 'color', 50);
        later.forEach((got) => expect(got).toEqual(kept));
        // A random colour is drawn anew each time it is read, once a step.
        const [, one, two] = given(new RandomColor(a, new Vector4(1, 1, 1, 1)), 'color', 50);
        expect(one.filter((color, i) => Math.abs(color[0] - two[i][0]) < 1e-3).length).toBeLessThan(5);
    });

    it('have the system written anew for a generator of another kind, which keeps the memory', () => {
        const behavior = new (class extends Custom {
            static readonly wgsl: BehaviorWGSL<Updraft> = {
                ...Updraft.wgsl,
                memory: {steps: 'f32'},
                update: `${Updraft.wgsl.update} memory.steps += 1.0;`,
            };
            strength: PiecewiseBezier | IntervalValue = curve(1, 1, 1, 1);
        })();
        const kernels = new KernelRun(system({behaviors: [behavior]}), 1).newborns(1).step(2).dispatch();
        behavior.strength = curve(2, 2, 2, 2);
        expect(kernels.program.builder.current()).toBe(false);
        kernels.rewrite();
        expect(kernels.program.builder.current()).toBe(true);
        behavior.strength = new IntervalValue(1, 2);
        expect(kernels.program.builder.current()).toBe(false);
        const particle = kernels.rewrite().step(3).dispatch().particle(0);
        expect(Object.entries(particle).find(([name]) => name.startsWith('m_steps_'))![1]).toEqual([5]);
    });

    it('that are wrong keep the system on the CPU, until they are right', () => {
        const input = (type: string, value: unknown) =>
            withWgsl({
                inputs: {
                    given: {
                        type,
                        value: typeof value === 'function' ? value : () => value,
                    } as never,
                },
                memory: {got: 'f32'},
                update: `memory.got = f32(${type === 'value' || type === 'color' ? 'input.given(0.5)' : 'input.given'}.x);`,
            });
        const fails = () => {
            throw new Error('not yet');
        };
        expect(reasons(input('f32', '1'))).toEqual(['Custom: its input given is not of its type, f32']);
        expect(reasons(input('vec3f', {x: 1, y: 2}))).toEqual(['Custom: its input given is not of its type, vec3f']);
        expect(reasons(input('mat4x4f', 1))).toEqual(['Custom: its input given is not of its type, mat4x4f']);
        expect(reasons(input('value', 1))).toEqual(['Custom: its input given is not of its type, value']);
        expect(reasons(input('color', constant(1)))).toEqual(['Custom: its input given is not of its type, color']);
        expect(reasons(input('f32', fails))).toEqual(['Custom: its input given throws: not yet']);
        expect(reasons(input('value', () => constant(1)))).toEqual([
            'Custom: its input given gives another generator each time',
        ]);

        let value: unknown = undefined;
        const {builder} = programOf(system({behaviors: [input('f32', () => value)]}));
        expect(builder.current()).toBe(true);
        value = 3;
        expect(builder.current()).toBe(false);
        const {builder: next} = programOf(system({behaviors: [input('f32', () => value)]}));
        expect([next.current(), next.unsupported]).toEqual([true, []]);
        // One that goes bad while it plays is 0 until the next look at it, and throws nothing.
        value = null;
        const words = new Float32Array(16);
        expect(() =>
            next.stepBlock.appendTo({append: () => 0, f32: words, u32: new Uint32Array(16)} as never)
        ).not.toThrow();
        expect(words[0]).toBe(0);
        expect(next.current()).toBe(false);
    });
});

type AnyValue = ValueGenerator | FunctionValueGenerator;
type AnyColor = ColorGenerator | FunctionColorGenerator;

/** Swings between a number and a generator. */
class Pulse implements FunctionValueGenerator {
    static readonly wgsl: GeneratorWGSL<Pulse> = {
        inputs: {
            low: {type: 'f32', value: (pulse) => pulse.low},
            high: {type: 'value', value: (pulse) => pulse.high},
        },
        functions: 'fn squared(x: f32) -> f32 { return x * x; }',
        value: 'let high = input.high(t); return mix(input.low, high, squared(sin(t * 3.0)));',
    };
    type = 'function' as const;
    constructor(
        public low: number,
        public high: AnyValue
    ) {}
    startGen(memory: GeneratorMemory): void {
        this.high.startGen(memory);
    }
    genValue(memory: GeneratorMemory, t = 0): number {
        const high = this.high.genValue(memory, t);
        return this.low + (high - this.low) * Math.sin(t * 3) ** 2;
    }
    toJSON(): never {
        throw new Error('not saved');
    }
    clone(): FunctionValueGenerator {
        return new Pulse(this.low, this.high);
    }
}

/** Another colour's, fading by a number over time. */
class Dim implements FunctionColorGenerator {
    static readonly wgsl: GeneratorWGSL<Dim> = {
        inputs: {
            color: {type: 'color', value: (dim) => dim.color},
            by: {type: 'value', value: (dim) => dim.by},
        },
        value: 'let color = input.color(t); let t = 1.0 - input.by(t); return vec4f(color.rgb * t, color.a);',
    };
    type = 'function' as const;
    constructor(
        public color: AnyColor,
        public by: AnyValue
    ) {}
    startGen(memory: GeneratorMemory): void {
        this.color.startGen(memory);
        this.by.startGen(memory);
    }
    genColor(memory: GeneratorMemory, color: Vector4, t: number): Vector4 {
        this.color.genColor(memory, color, t);
        const left = 1 - this.by.genValue(memory, t);
        return color.set(color.x * left, color.y * left, color.z * left, color.w);
    }
    toJSON(): never {
        throw new Error('not saved');
    }
    clone(): FunctionColorGenerator {
        return new Dim(this.color, this.by);
    }
}

describe('a custom generator in the kernels', () => {
    const pulse = () => new Pulse(0.3, curve(2, 1, 3, 0.5));
    const ramp = () =>
        new Gradient([
            [{r: 0, g: 0, b: 1}, 0],
            [{r: 1, g: 0.5, b: 1}, 1],
        ]);
    const mesh = {renderMode: RenderMode.Mesh};
    const one = () => constant(1);
    const drive = (ps: ParticleSystem, frame: number) => {
        tilt(ps);
        ps.emitter.position.x += frame * 0.1;
    };

    it.each<[string, () => Behavior[], Parameters?]>([
        ['a size', () => [new SizeOverLife(pulse())]],
        ['one axis of a size', () => [new SizeOverLife(new Vector3Function(one(), pulse(), curve(0, 1, 2, 3)))]],
        ['a size by speed', () => [new SizeBySpeed(pulse(), new IntervalValue(0, 4)), new Drag(3)]],
        ['a colour', () => [new ColorOverLife(new Dim(ramp(), pulse()))]],
        ['a colour by speed', () => [new ColorBySpeed(new Dim(ramp(), constant(0.2)), new IntervalValue(0, 4))]],
        ['a force', () => [new ForceOverLife(pulse(), one(), pulse())]],
        ['a randomized force', () => [new ForceOverLife(pulse(), one(), pulse(), 'world', true)]],
        ['a speed', () => [new SpeedOverLife(pulse())]],
        ['a turn', () => [new RotationOverLife(pulse())]],
        ['a turn about an axis', () => [new Rotation3DOverLife(new AxisAngleGenerator(v(1, 1, 0), pulse()))], mesh],
        ['what a newborn inherits', () => [new InheritVelocity(pulse(), 'initial')]],
        ['what is inherited each step', () => [new InheritVelocity(pulse(), 'current')]],
        ['another', () => [new SizeOverLife(new Pulse(1, pulse()))]],
        ['two in another', () => [new ColorOverLife(new Dim(new Dim(ramp(), pulse()), new Pulse(0, pulse())))]],
        ['a custom behavior', () => [new Updraft(pulse())]],
        ['a custom behavior, in another', () => [new Updraft(new Pulse(-3, new Pulse(8, constant(2))))]],
        [
            'two behaviors',
            () => [new Updraft(pulse()), new SizeOverLife(pulse()), new Drag(1), new SpeedOverLife(pulse())],
        ],
        ['a kept size', () => [new SizeOverLife(pulse()), new Swell(), new ColorOverLife(new Dim(ramp(), pulse()))]],
    ])('gives what it does on the CPU to %s', (...[, behaviors, parameters]) => {
        for (const worldSpace of [false, true]) {
            expectSameAsCpu({behaviors: behaviors(), worldSpace, ...parameters}, {frames: 9, drive});
        }
    });

    it('gives what it does on the CPU to a custom shape', () => {
        const shape = new Nozzle();
        shape.push = new Pulse(1, new Pulse(1, constant(1)));
        expectSameAsCpu({shape, behaviors: [new Drag(1)]});
    });

    /** The sizes of some particles after each of some steps, drawn by `generator`. */
    function sizes(behaviors: Behavior[], count = 50): number[][] {
        const kernels = new KernelRun(system({behaviors, startSize: constant(1)}), count).newborns(count);
        return [1, 2, 3].map(() => {
            kernels.step().dispatch();
            return Array.from({length: count}, (_, i) => kernels.instance(i).size[0]);
        });
    }

    it('keeps what its inputs choose at random for the life of the particle', () => {
        class Choice extends Pulse {
            static override readonly wgsl: GeneratorWGSL<Choice> = {
                inputs: {high: {type: 'value', value: (choice) => choice.high}},
                value: 'return input.high(t);',
            };
        }
        const choice = () => new Choice(0, new IntervalValue(2, 4));
        const [first, ...later] = sizes([new SizeOverLife(choice())]);
        expect(new Set(first).size).toBeGreaterThan(45);
        expect(Math.min(...first)).toBeGreaterThanOrEqual(2);
        expect(Math.max(...first)).toBeLessThanOrEqual(4);
        later.forEach((step) => expect(step).toEqual(first));
        // Within another, and where a force has stock generators choose anew each step.
        const [nested, ...after] = sizes([new SizeOverLife(new Choice(0, choice()))]);
        expect(new Set(nested).size).toBeGreaterThan(45);
        after.forEach((step) => expect(step).toEqual(nested));
        const force = new ForceOverLife(choice(), new IntervalValue(2, 4), constant(0), 'world', true);
        const kernels = new KernelRun(system({behaviors: [force], startSpeed: constant(0), worldSpace: true}), 1);
        kernels.newborns(1);
        const pushed = [1, 2, 3].map(() => kernels.step().dispatch().particle(0).velocity);
        const gained = (axis: number) => [
            pushed[0][axis],
            pushed[1][axis] - pushed[0][axis],
            pushed[2][axis] - pushed[1][axis],
        ];
        expectNear(gained(0).slice(1), [gained(0)[0], gained(0)[0]], 1e-6);
        expect(Math.abs(gained(1)[1] - gained(1)[0])).toBeGreaterThan(1e-4);
    });

    it('reads a random colour, which is another each step, through another', () => {
        const random = () => new RandomColor(new Vector4(0, 0, 0, 1), new Vector4(1, 1, 1, 1));
        const ps = system({behaviors: [new ColorOverLife(new Dim(new Dim(random(), constant(0.5)), constant(0.5)))]});
        const kernels = new KernelRun(ps, 30).newborns(30);
        const [one, two] = [1, 2].map(() => {
            kernels.step().dispatch();
            return Array.from({length: 30}, (_, i) => kernels.instance(i).color[0]);
        });
        expect(Math.max(...one, ...two)).toBeLessThanOrEqual(0.25);
        expect(one.filter((red, i) => Math.abs(red - two[i]) < 1e-4).length).toBeLessThan(3);
    });

    it('is not in a kernel for a look that a later one replaces, nor are the tables it reads', () => {
        for (const behaviors of [
            [new SizeOverLife(pulse()), new SizeOverLife(constant(2) as never)],
            [
                new ColorOverLife(new Dim(ramp(), pulse())),
                new ColorOverLife(new ConstantColor(new Vector4(1, 1, 1, 1)) as never),
            ],
        ]) {
            const {builder, updateSource, updateReadsTables} = programOf(system({behaviors}));
            expect(builder.unsupported).toEqual([]);
            expect(builder.customs.size).toBeGreaterThan(0);
            expect(updateSource).not.toMatch(/\btables\b|\bc\d/);
            expect(updateReadsTables).toBe(false);
            new KernelRun(system({behaviors}), 1).newborns(1).step().dispatch();
        }
        // Where the other one is kept in between, it is called.
        const {updateSource} = programOf(
            system({behaviors: [new SizeOverLife(pulse()), new Swell(), new SizeOverLife(constant(2) as never)]})
        );
        expect(updateSource).toMatch(/\bc\dValue\(/);
    });

    it('is written once for all with its text, and takes an edit without another kernel', () => {
        const own = new Pulse(1, constant(2));
        const other = new Pulse(3, constant(4));
        const ps = system({behaviors: [new SpeedOverLife(own), new SizeOverLife(other)]});
        const {builder, updateSource} = programOf(ps);
        expect(updateSource.match(/\bfn c\dValue\b/g)).toEqual(['fn c0Value']);
        own.low = 5;
        expect(builder.current()).toBe(true);
        own.high = curve(0, 1, 2, 3);
        expect(builder.current()).toBe(false);
    });

    it('counts on no less than the start size for the bounds', () => {
        const growth = (size: FunctionValueGenerator | Vector3Function) =>
            programOf(system({behaviors: [new SizeOverLife(size)]})).builder.growth();
        expect(growth(pulse())).toBe(1);
        expect(growth(new Vector3Function(pulse(), constant(0.5), constant(3)))).toBe(3);
    });

    it('keeps the system on the CPU where its WGSL does not do', () => {
        const withText = (wgsl: GeneratorWGSL<never>) =>
            new (class Own extends Pulse {
                static override readonly wgsl = wgsl;
            })(1, constant(1));
        const size = (generator: FunctionValueGenerator) => reasons(new SizeOverLife(generator));
        const random = 'its WGSL calls random(), which a generator cannot yet';
        expect(size(withText({value: 'return random();'}))).toEqual([`Own: ${random}`]);
        const functions = 'fn roll() -> f32 { return random (); }';
        expect(size(withText({functions, value: 'return roll();'}))).toEqual([`Own: ${random}`]);
        expect(size(withText({value: 'return particle.age;'}))).toEqual([
            'Own: its WGSL reads particle.age, which is none of its names',
        ]);
        expect(size(new Pulse(undefined as never, constant(1)))).toEqual([
            'Pulse: its input low is not of its type, f32',
        ]);
        class Heir extends Pulse {}
        expect(size(new Heir(1, constant(1)))).toEqual(['Heir: inherits the WGSL of Pulse, which may not hold for it']);
        // Told of the one that is within another, whatever that one is in.
        expect(reasons(new Updraft(new Pulse(1, new Heir(1, constant(1)))))).toEqual([
            'Heir: inherits the WGSL of Pulse, which may not hold for it',
        ]);
        // One between two curves is a stock one's, which has only stock ones.
        expect(size(new RandomBetweenCurves(curve(0, 0, 0, 0), pulse() as never))).toEqual([
            'a value generator of its own kind (RandomBetweenCurves)',
        ]);
        // A start value is read on the CPU.
        expect(programOf(system({startSize: pulse()})).builder.unsupported).toEqual([
            'startSize: a generator of its own kind',
        ]);
    });

    it('with a choice of its own each step is refused only where that is made', () => {
        class Rolling extends Pulse {
            static override readonly wgsl = Pulse.wgsl;
            reroll(): void {}
        }
        const force = (randomized: boolean) =>
            new ForceOverLife(new Rolling(1, constant(1)), constant(1), constant(1), 'world', randomized);
        expect(reasons(force(true))).toEqual(['Rolling: its WGSL has nothing for its reroll']);
        expect(reasons(force(false))).toEqual([]);
        expect(reasons(new SizeOverLife(Object.assign(pulse(), {reroll: () => {}})))).toEqual([
            "Pulse: its reroll is set on the instance, and its WGSL is the class's",
        ]);
    });
});

describe('random() in custom code', () => {
    const rolls = {
        memory: {one: 'f32', two: 'f32', born: 'f32'},
        functions: 'fn roll() -> f32 { return random(); }',
        initialize: 'memory.born = random();',
        update: 'memory.one = random(); memory.two = roll();',
    } as const;
    const values = (kernels: KernelRun, name: string) =>
        kernels.all().map((particle) => Object.entries(particle).find(([key]) => key.startsWith(`m_${name}_`))![1][0]);

    it('gives another number each call, particle, step and behavior, and the same ones with the seed', () => {
        const play = (seed: number) => {
            const ps = system({behaviors: [withWgsl(rolls), withWgsl({...rolls})], startLife: constant(100)});
            const kernels = new KernelRun(ps, 40, seed).newborns(40);
            const seen: number[] = [];
            for (let step = 0; step < 5; step++) {
                kernels.step().dispatch();
                for (const particle of kernels.all()) {
                    for (const [name, [value]] of Object.entries(particle)) {
                        if (/^m_(one|two)_/.test(name)) {
                            seen.push(value);
                        }
                    }
                }
            }
            return [...seen, ...values(kernels, 'born')];
        };
        const seen = play(7);
        expect(seen).toHaveLength(40 * 2 * 2 * 5 + 40);
        expect(new Set(seen).size).toBe(seen.length);
        expect(Math.min(...seen)).toBeGreaterThanOrEqual(0);
        expect(Math.max(...seen)).toBeLessThan(1);
        const [mean, deviation] = spread(seen);
        expect(mean).toBeCloseTo(0.5, 1);
        expect(deviation).toBeCloseTo(1 / Math.sqrt(12), 1);
        expect(play(7)).toEqual(seen);
        expect(play(8)[0]).not.toBe(seen[0]);
    });

    it('does not give a newborn the numbers of a step to come', () => {
        const kernels = new KernelRun(system({behaviors: [withWgsl(rolls)], startLife: constant(100)}), 4);
        kernels.newborns(4).step().dispatch();
        const born = values(kernels, 'born');
        for (let step = 0; step < 100; step++) {
            kernels.step().dispatch();
            values(kernels, 'one').forEach((value, i) => expect(value).not.toBe(born[i]));
        }
    });
});

describe('the sources of custom code', () => {
    const sources = (...behaviors: Behavior[]) => {
        const {emitSource, updateSource, builder} = programOf(system({behaviors}));
        expect(builder.unsupported).toEqual([]);
        return [emitSource, updateSource];
    };

    it('are the same for systems with other numbers, and have a text once', () => {
        expect(sources(new Drag(1))).toEqual(sources(new Drag(2)));
        const [, twice] = sources(new Drag(1), new Drag(2));
        expect(twice.match(/\bfn c\d+Update\b/g)).toEqual(['fn c0Update']);
        expect(twice.match(/\bc0Update\(/g)).toHaveLength(3);
        // What a class is called is not in them.
        class Brake extends Drag {
            static override readonly wgsl = Drag.wgsl;
            override type = 'Brake';
        }
        expect(sources(new Brake(3))).toEqual(sources(new Drag(3)));
    });

    it('keep the names of two classes apart', () => {
        const one = withWgsl({functions: 'fn help() -> f32 { return 1.0; }', update: 'particle.velocity.x = help();'});
        const two = withWgsl({functions: 'fn help() -> f32 { return 2.0; }', update: 'particle.velocity.y = help();'});
        const kernels = new KernelRun(system({behaviors: [one, two]}), 1).newborns(1).step().dispatch();
        expect(kernels.particle(0).velocity.slice(0, 2)).toEqual([1, 2]);
    });

    it('end in a struct with a member where a curve is all a text reads', () => {
        const [, source] = sources(new Updraft(curve(0, 1, 2, 3)));
        expect(source).not.toMatch(/struct \w+ \{\s*\}/);
    });
});

describe('what keeps a class with WGSL on the CPU', () => {
    it('is WGSL that is not its own', () => {
        class Heavier extends Drag {}
        class Heaviest extends Heavier {}
        expect(reasons(new Heavier())).toEqual(['Heavier: inherits the WGSL of Drag, which may not hold for it']);
        expect(reasons(new Heaviest())).toEqual(['Heaviest: inherits the WGSL of Drag, which may not hold for it']);
        class Same extends Drag {
            static override readonly wgsl = Drag.wgsl;
        }
        expect(reasons(new Same())).toEqual([]);
        // Nor does a class that says it has none.
        class None extends Custom {
            static readonly wgsl = undefined;
        }
        expect(reasons(new None())).toEqual(['a behavior of its own kind (Custom)']);
    });

    it('is a getter that makes it anew, and not one that gives the same', () => {
        class Anew extends Drag {
            static override get wgsl() {
                return {...Drag.wgsl};
            }
        }
        class Given extends Drag {
            static override get wgsl() {
                return Drag.wgsl;
            }
        }
        const {builder} = programOf(system({behaviors: [new Anew()]}));
        expect(builder.unsupported).toEqual(['Drag: its wgsl is another object each time']);
        // Nothing is written again for it.
        expect(builder.current()).toBe(true);
        expect(reasons(new Given())).toEqual([]);
    });

    it('is a method set on the instance, and no other function', () => {
        const patched = new Drag();
        patched.update = () => {};
        expect(reasons(patched)).toEqual(["Drag: its update is set on the instance, and its WGSL is the class's"]);
        const whole = Object.assign(new Drag(), {updateAll: () => {}});
        expect(reasons(whole)).toEqual(["Drag: its updateAll is set on the instance, and its WGSL is the class's"]);
        expect(reasons(Object.assign(new Drag(), {easing: (t: number) => t}))).toEqual([]);
        // It is looked at again.
        const drag = new Drag();
        const {builder} = programOf(system({behaviors: [drag]}));
        drag.update = () => {};
        expect(builder.current()).toBe(false);
    });

    it('is a method that is handed a particle when it dies', () => {
        class Mourning extends Drag {
            static override readonly wgsl = Drag.wgsl;
            particleDied(): void {}
        }
        expect(reasons(new Mourning())).toEqual(['Drag: its particleDied is handed the particle']);
    });

    it('is a memory of another type', () => {
        const behavior = withWgsl({memory: {count: 'u32' as never}, update: 'memory.count += 1u;'});
        expect(reasons(behavior)).toEqual([
            'Custom: its WGSL has memory.count of type u32, and not f32, vec3f or vec4f',
        ]);
    });

    it('is nothing for a limit and a force of its own beside stock ones', () => {
        expect(
            reasons(
                new LimitSpeedOverLife(constant(1), 0.5),
                new Drag(),
                new ForceOverLife(constant(1), constant(1), constant(1))
            )
        ).toEqual([]);
    });
});
