/**
 * Builds every shader program the library can produce, in the language the page is asked for, for
 * the runner to compile (see `scripts/validate-shaders.mjs`).
 *
 * `?lang=glsl` and `?lang=wgsl` build the render programs (`shaderVariants()`) on a real engine.
 * Babylon does its own shader processing and then hands the result to the browser's compiler, so
 * anything that reaches here has been validated by the same path a real frame would take. A WebGL2
 * engine compiles and links each program itself: its result is final. A WebGPU engine does not
 * report compile errors, so the page hands the WGSL Babylon produced to the runner, which compiles
 * it in a page of its own.
 *
 * `?lang=compute` writes the compute kernels that simulate particles on the GPU, for a matrix of
 * systems that has every piece of code a kernel is put together from. A kernel is written from a
 * system's settings, so there is no list of them to read: a behavior or a shape no system here has
 * is reported as a failure. No engine runs them, and the runner compiles them as it does the WGSL.
 * WGSL of an author's own is among them, and once it is given an error on a real engine: which class
 * the error is in is read from what Babylon reports of it.
 *
 * Reports into window.__shaderSources for the runner to read.
 */
import type {AbstractEngine} from '@babylonjs/core/Engines/abstractEngine';
import {Engine} from '@babylonjs/core/Engines/engine';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {ShaderStore} from '@babylonjs/core/Engines/shaderStore';
import '@babylonjs/core/Engines/WebGPU/Extensions/index';
import {WebGPUEngine} from '@babylonjs/core/Engines/webgpuEngine';
import type {Effect} from '@babylonjs/core/Materials/effect';
import {ShaderLanguage} from '@babylonjs/core/Materials/shaderLanguage';
import {CreateBox} from '@babylonjs/core/Meshes/Builders/boxBuilder';
import {Scene} from '@babylonjs/core/scene';
import {
    ApplyCollision,
    ApplyForce,
    AxisAngleGenerator,
    BatchedRenderer,
    type Behavior,
    BehaviorTypes,
    type BehaviorWGSL,
    Bezier,
    BoxEmitFrom,
    BoxEmitter,
    ChangeEmitDirection,
    CircleEmitter,
    ColorBySpeed,
    type ColorGenerator,
    ColorOverLength,
    ColorOverLife,
    ColorRange,
    ConeEmitFrom,
    ConeEmitter,
    ConstantColor,
    ConstantValue,
    CustomData,
    DonutEmitter,
    EdgeEmitter,
    EmitSubParticleSystem,
    EmitterMode,
    type EmitterShape,
    EmitterShapes,
    EulerGenerator,
    ForceOverLife,
    FrameOverLife,
    type FunctionColorGenerator,
    type FunctionValueGenerator,
    Gradient,
    GravityForce,
    GridEmitter,
    GridSampling,
    HemisphereEmitter,
    InheritVelocity,
    IntervalValue,
    LimitSpeedOverLife,
    MeshSurfaceEmitter,
    Noise,
    OrbitOverLife,
    ParticleSystem,
    type ParticleSystemParameters,
    PiecewiseBezier,
    PointEmitter,
    RandomBetweenCurves,
    RandomColor,
    RandomColorBetweenGradient,
    RandomizeDirection,
    RandomQuatGenerator,
    RectangleEmitter,
    RenderMode,
    Rotation3DOverLife,
    RotationBySpeed,
    type RotationGenerator,
    RotationOverLife,
    type ShaderProgram,
    shaderVariants,
    ShapeTransform,
    SizeBySpeed,
    SizeOverLife,
    SpeedOverLife,
    SphereEmitter,
    TurbulenceField,
    type ValueGenerator,
    Vector3Function,
    VelocityOverLife,
    WidthOverLength,
} from 'babylon.quarks';
import {
    GATHER_SOURCE,
    HISTOGRAM_SOURCE,
    SCAN_SOURCE,
    SCATTER_SOURCE,
} from '../../packages/babylon.quarks/src/gpu/sortKernels';
import {COPY_SOURCE, MEASURE_SOURCE} from '../../packages/babylon.quarks/src/gpu/utilityKernels';
import {Dim, Drag, Nozzle, Pulse, Strip, Updraft} from './gpuCustomCode';
import {PARITY_CASES} from './gpuParityCases';

type Report = {
    name: string;
    vertex?: string;
    fragment?: string;
    /** The kernel, in place of the two stages of a render program. */
    compute?: string;
    /** Set when the program could not be produced or (GLSL) compiled. */
    error?: string;
    /** True when the engine compiled and linked the program itself, so no second pass is needed. */
    compiled: boolean;
};

type Case = {name: string; program: ShaderProgram};

async function renderPrograms(language: 'glsl' | 'wgsl'): Promise<Report[]> {
    const canvas = document.getElementById('c') as HTMLCanvasElement;
    let engine: AbstractEngine;
    if (language === 'wgsl') {
        const webgpu = new WebGPUEngine(canvas);
        await webgpu.initAsync();
        engine = webgpu;
    } else {
        engine = new Engine(canvas, false, {disableWebGL2Support: false});
    }
    // The shaders compile against a scene's engine state.
    new Scene(engine);

    // Self-test: deliberately invalid source. If this reports ok, the harness is not
    // actually compiling anything and every other result is meaningless.
    const broken: ShaderProgram = {
        ...shaderVariants()[0].program,
        name: 'quarksSelfTest',
        vertex: {
            glsl: 'attribute vec3 position;\nvoid main() { this is not glsl }',
            wgsl: '@vertex\nfn main(input: VertexInputs) -> FragmentInputs { this is not wgsl }',
        },
    };
    const cases: Case[] = [{name: 'SELF-TEST (must fail)', program: broken}, ...shaderVariants()];

    const results: Report[] = [];
    for (const [i, c] of cases.entries()) {
        const name = `probe${i}`;
        const store = language === 'wgsl' ? ShaderStore.ShadersStoreWGSL : ShaderStore.ShadersStore;
        store[name + 'VertexShader'] = c.program.vertex[language];
        store[name + 'FragmentShader'] = c.program.fragment[language];
        let failed = '';
        try {
            // createEffect rather than ShaderMaterial: the material only builds its
            // effect when something asks it to draw. On WebGPU a shader module is
            // created without throwing, so Babylon reports ready for source that
            // does not compile; the runner compiles the produced WGSL itself.
            const effect: Effect = engine.createEffect(
                {vertex: name, fragment: name},
                {
                    attributes: c.program.attributes,
                    uniformsNames: c.program.uniforms,
                    samplers: c.program.samplers,
                    defines: c.program.defines.map((d) => `#define ${d}`).join('\n'),
                    shaderLanguage: language === 'wgsl' ? ShaderLanguage.WGSL : ShaderLanguage.GLSL,
                    fallbacks: null,
                    onCompiled: null,
                    onError: (_effect, errors) => {
                        failed = errors || 'compile error';
                    },
                },
                engine
            );

            const deadline = Date.now() + 20000;
            const done = () =>
                failed !== '' ||
                (language === 'wgsl' ? !!effect.vertexSourceCode : effect.isReady() || !!effect.getCompilationError());
            while (!done() && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, language === 'wgsl' ? 25 : 0));
            }
            const error = failed || effect.getCompilationError() || undefined;
            results.push({
                name: c.name,
                vertex: effect.vertexSourceCode,
                fragment: effect.fragmentSourceCode,
                error: error ?? (done() ? undefined : 'Babylon produced no source in time'),
                compiled: language === 'glsl',
            });
            if (language === 'glsl') {
                effect.dispose();
            }
        } catch (e) {
            results.push({name: c.name, vertex: '', fragment: '', error: String(e), compiled: language === 'glsl'});
        }
    }
    return results;
}

/** Kernels each of which only one of the runner's checks refuses: if one passes, that check does not work. */
const BROKEN_KERNELS = {
    'SELF-TEST source (must fail)': '@compute @workgroup_size(1) fn main() { this is not wgsl }',
    // Valid WGSL, over the default limits of a device.
    'SELF-TEST pipeline (must fail)': '@compute @workgroup_size(4096) fn main() {}',
    // Declares a buffer it does not read, which the pipeline's layout then has no place for.
    'SELF-TEST binding (must fail)':
        '@group(0) @binding(0) var<storage> unread: array<u32>;\n@compute @workgroup_size(1) fn main() {}',
};

/** Stock behaviors that keep a system on the CPU, whatever else it has. */
const CPU_BEHAVIORS = new Set(['ApplySequences']);

type AnyValue = FunctionValueGenerator | ValueGenerator;
type AnyColor = FunctionColorGenerator | ColorGenerator;
type Settings = Partial<ParticleSystemParameters>;

const UP = {x: 0, y: 1, z: 0};
const WHITE = {r: 1, g: 1, b: 1, a: 1};
const curve = () => new PiecewiseBezier([[new Bezier(0, 1, 2, 3), 0]]);
const gradient = () => new Gradient([[{r: 1, g: 1, b: 1}, 0]], [[1, 0]]);
const speeds = () => new IntervalValue(0, 4);

/** Every kind of generator of a number, of a colour and of a turn: the code around them differs by it. */
const VALUES: ReadonlyArray<() => AnyValue> = [
    () => new ConstantValue(1),
    () => new IntervalValue(1, 2),
    curve,
    () => new RandomBetweenCurves(curve(), curve()),
];
const COLORS: ReadonlyArray<() => AnyColor> = [
    () => new ConstantColor(WHITE),
    () => new ColorRange(WHITE, WHITE),
    () => new RandomColor(WHITE, WHITE),
    gradient,
    () => new RandomColorBetweenGradient(gradient(), gradient()),
];
const TURNS: ReadonlyArray<(value: () => AnyValue) => RotationGenerator> = [
    (value) => new AxisAngleGenerator(UP, value()),
    () => new RandomQuatGenerator(),
    ...(['XYZ', 'YXZ', 'ZXY', 'ZYX', 'YZX', 'XZY'] as const).map(
        (order) => (value: () => AnyValue) => new EulerGenerator(value(), value(), value(), order)
    ),
];

/** Generators of an author's own, with every kind of stock one for an input somewhere. */
const ownValue = () => new Pulse(0.5, new Pulse(1, new RandomBetweenCurves(curve(), curve())));
const ownColor = () => new Dim(new Dim(new RandomColor(WHITE, WHITE), new IntervalValue(0, 1)), ownValue());

/** Every behavior in each form its code takes, its generators the ones `kind` comes round to. */
function everyBehavior(
    kind: number,
    value = VALUES[kind % VALUES.length],
    color = COLORS[kind % COLORS.length]
): Behavior[] {
    const turn = () => TURNS[kind % TURNS.length](value);
    const axes = () => new Vector3Function(value(), value(), value());
    const none = () => new ConstantValue(0);
    const plane = {position: {x: 0, y: -1, z: 0}, normal: UP};
    return [
        ...(['local', 'world'] as const).flatMap((space) => [
            new ApplyForce(UP, value() as ValueGenerator, space),
            new ApplyForce(UP, value() as ValueGenerator, space, false),
            new ForceOverLife(value(), value(), value(), space),
            new ForceOverLife(value(), value(), value(), space, true),
            new VelocityOverLife(value(), value(), value(), value(), value(), value(), space, value(), UP),
            new VelocityOverLife(value(), none(), none(), none(), none(), none(), space),
            new OrbitOverLife(value(), UP, space),
            new LimitSpeedOverLife(axes(), 0.5, space),
        ]),
        new VelocityOverLife(none(), none(), none(), none(), none(), none(), 'local', value()),
        new VelocityOverLife(none(), none(), none(), value()),
        new VelocityOverLife(none(), none(), none(), none(), value()),
        new VelocityOverLife(none(), none(), none(), none(), none(), value()),
        new GravityForce(UP, 1),
        new LimitSpeedOverLife(value(), 0.5),
        new InheritVelocity(value(), 'initial'),
        new InheritVelocity(value(), 'current'),
        new ChangeEmitDirection(value() as ValueGenerator),
        new RandomizeDirection(0.5),
        new TurbulenceField(UP, 2, UP, UP),
        new Noise(value(), value(), value(), none()),
        new Noise(value(), value(), none(), value()),
        new Noise(value(), value(), value(), value(), value(), curve()),
        new RotationOverLife(value()),
        new RotationBySpeed(value(), speeds()),
        new Rotation3DOverLife(turn()),
        new Rotation3DOverLife(turn(), {integration: 'angles'}),
        new ColorOverLife(color() as FunctionColorGenerator),
        new ColorBySpeed(color() as FunctionColorGenerator, speeds()),
        new SizeOverLife(value() as FunctionValueGenerator),
        new SizeOverLife(axes()),
        new SizeBySpeed(value() as FunctionValueGenerator, speeds()),
        new SizeBySpeed(axes(), speeds()),
        // After a behavior that sizes the particles and before ones that step them, which it may end.
        new ApplyCollision(undefined, 0.5, {planes: [plane, plane], lifetimeLoss: 0.5}),
        new ApplyCollision(undefined, 0.5),
        new SpeedOverLife(value() as FunctionValueGenerator),
        new FrameOverLife(value()),
        new FrameOverLife(value(), {startFrame: speeds()}),
        new FrameOverLife(value(), {startFrame: speeds(), frameCount: 8, cycles: 2}),
        new FrameOverLife(value(), {fps: 24, startFrame: speeds()}),
        new FrameOverLife(value(), {fps: 24, frameCount: 8, loop: true}),
        new FrameOverLife(value(), {fps: 24, frameCount: 8, loop: false}),
        new FrameOverLife(value(), {fps: 24, frameCount: 8, random: true}),
        new FrameOverLife(value(), {rowLength: 4, rowCount: 4, row: 1}),
        new FrameOverLife(value(), {rowLength: 4, rowCount: 4, randomRow: true}),
        new FrameOverLife(value(), {cycles: 2, startFrame: speeds(), rowLength: 4}),
        new CustomData({custom1: {x: value(), y: value(), z: value(), w: value()}}),
        new CustomData({custom1: {x: value()}, custom2: {w: value()}}),
        // These do nothing to the particles of a system the GPU runs.
        new ColorOverLength(gradient()),
        new WidthOverLength(curve()),
        new EmitSubParticleSystem(null as never, false, undefined),
    ];
}

/** One behavior for each thing an instance is drawn from: how it moves, turns, looks and what it carries. */
const drawnBehaviors = (): Behavior[] => [
    new VelocityOverLife(curve()),
    new RotationOverLife(curve()),
    new SpeedOverLife(curve()),
    new SizeOverLife(curve()),
    new ColorOverLife(gradient()),
    new FrameOverLife(curve()),
    new CustomData({custom1: {x: curve()}, custom2: {w: curve()}}),
];

/** A behavior of an author's own that does nothing, whose WGSL is only compiled. */
class Own implements Behavior {
    type = 'Own';
    constructor(
        readonly value: AnyValue = new ConstantValue(1),
        readonly color: AnyColor = new ConstantColor(WHITE)
    ) {}
    initialize(): void {}
    update(): void {}
    frameUpdate(): void {}
    toJSON() {
        return {type: this.type};
    }
    clone(): Behavior {
        return this;
    }
    reset(): void {}
}

/**
 * WGSL with all it may have: both hooks, every field, every type of input and of memory, each thing its
 * functions may declare, comments, early ends, and names that the kernel around it has as well, that WGSL
 * reserves or has for members of its own, or that it does not allow.
 */
class AllItMayHave extends Own {
    static readonly wgsl: BehaviorWGSL<AllItMayHave> = {
        inputs: {
            from: {type: 'f32', value: () => 1},
            target: {type: 'vec2f', value: () => ({x: 1, y: 2})},
            axis: {type: 'vec3f', value: () => UP},
            shade: {type: 'vec4f', value: () => WHITE},
            value: {type: 'value', value: (behavior) => behavior.value},
            color: {type: 'color', value: (behavior) => behavior.color},
        },
        memory: {number: 'f32', place: 'vec3f', shade: 'vec4f', _: 'f32', __last: 'f32'},
        functions: `
            const curve = 2.0; /* as the kernels' own; /* and a comment in a comment { */ */
            alias Place = vec3f;
            struct Ring { center: Place, radius: f32, }
            fn hashPair(ring: Ring, place: Place) -> f32 { return distance(ring.center, place) - ring.radius; }
            fn fract(number: f32) -> f32 { return modf(number).fract; }
            fn any(size: f32) -> f32 { return random() * size * curve; }`,
        initialize: `
            memory._ = fract(2.5) + frexp(8.0).fract;
            memory.place = particle.position;
            memory.shade = input.color(0.0) * particle.startColor;
            memory.number = input.value(any(0.5)) + input.from;
            if (particle.life < 0.1) { return; }
            particle.position += input.axis * particle.age;
            particle.velocity = particle.velocity.zxy + vec3f(input.target, any(1.0));
            particle.size = particle.startSize * random();
            particle.color *= input.shade;`,
        update: `
            let delta = min(delta, 0.02); // a local; it hides the step
            let t = particle.age / particle.life;
            let random = any(1.0);
            let rand = random;
            memory.__last = memory._ + modf(t).whole;
            var frame = 0;
            while (frame < 3) { frame++; }
            for (var i = 0; i < 2; i++) { memory.number += input.from * delta; }
            if (hashPair(Ring(input.axis, input.from), particle.position) < 0.0) { return; }
            memory.place = mix(memory.place, particle.position, delta);
            memory.shade = input.color(t) * input.shade;
            particle.position += input.axis * input.value(t) * delta;
            particle.velocity = vec3f(input.target * rand, f32(frame)) + particle.velocity * input.value(0.5);
            particle.size = max(particle.size - delta, particle.startSize * 0.1);
            particle.color = vec4f(memory.shade.rgb, particle.color.a * particle.startColor.a);
            particle.alive = particle.size.x > 0.01 && memory.number < 1e6;`,
    };
}

/** One with a word the compiler does not know, between two that are right. */
class Mistaken extends Own {
    static readonly wgsl: BehaviorWGSL<Mistaken> = {update: '\n\nparticle.velocity *= mistake;'};
    type = 'Mistaken';
}

/**
 * Has Babylon compile WGSL with an error in it, and tells what is wrong with the reason the system then
 * gives for being on the CPU: that is made from the message and the source Babylon hands on, which are
 * no part of its API, so that an update of it may change them.
 */
async function whatMistakenSays(): Promise<string | undefined> {
    const engine = new WebGPUEngine(document.getElementById('c') as HTMLCanvasElement);
    await engine.initAsync();
    const scene = new Scene(engine);
    const renderer = new BatchedRenderer('mistaken', scene);
    const system = new ParticleSystem({
        scene,
        simulationTarget: 'gpu',
        behaviors: [new Drag(), new Mistaken(), new Updraft(curve())],
    });
    renderer.addSystem(system);
    // A lost device compiles nothing, and the warm-up would wait for it for ever.
    const lost = new Promise<string>((resolve) => {
        engine.onContextLostObservable.addOnce(() => resolve('the device was lost'));
    });
    const wrong = await Promise.race([renderer.warmUp([system]), lost]);
    const reasons = typeof wrong === 'string' ? [wrong] : system.simulationFallbackReasons;
    renderer.dispose();
    system.dispose();
    engine.dispose();
    const told = reasons.length === 1 && /^Mistaken: its WGSL does not compile: .*'mistake'/.test(reasons[0]);
    return told ? undefined : `the reason should name Mistaken and its 'mistake', and is: ${reasons.join('; ')}`;
}

/** Every shape in each form its code takes. */
function everyShape(scene: Scene): Array<[name: string, shape: EmitterShape]> {
    const mesh = CreateBox('surface', {}, scene);
    const placed = () => new ShapeTransform(UP, {x: 0, y: 0, z: 0, w: 1}, {x: 1, y: 2, z: 3});
    const modes = valuesOf(EmitterMode);
    const shapes: Array<[string, EmitterShape]> = [];
    for (const transform of [undefined, placed()]) {
        const where = transform ? ', transformed' : '';
        for (const mode of modes) {
            for (const shape of [
                new SphereEmitter({transform, mode}),
                new HemisphereEmitter({transform, mode}),
                new CircleEmitter({transform, mode}),
                new DonutEmitter({transform, mode}),
                new EdgeEmitter({transform, mode}),
                new RectangleEmitter({transform, mode}),
            ]) {
                shapes.push([`${shape.type}, ${EmitterMode[mode]}${where}`, shape]);
            }
            for (const emitFrom of valuesOf(ConeEmitFrom)) {
                const cone = new ConeEmitter({transform, mode, emitFrom});
                shapes.push([`cone from ${ConeEmitFrom[emitFrom]}, ${EmitterMode[mode]}${where}`, cone]);
            }
        }
        for (const emitFrom of valuesOf(BoxEmitFrom)) {
            shapes.push([`box from ${BoxEmitFrom[emitFrom]}${where}`, new BoxEmitter({transform, emitFrom})]);
        }
        for (const sampling of valuesOf(GridSampling)) {
            shapes.push([`grid, ${GridSampling[sampling]}${where}`, new GridEmitter({transform, sampling})]);
        }
        shapes.push(
            [`mesh surface${where}`, new MeshSurfaceEmitter(mesh, undefined, transform)],
            [`mesh surface without a mesh${where}`, new MeshSurfaceEmitter(undefined, undefined, transform)]
        );
    }
    return [...shapes, ['point', new PointEmitter()]];
}

/** The values of a numeric enum. */
function valuesOf<T extends number>(type: Record<string, string | T>): T[] {
    return Object.values(type).filter((value): value is T => typeof value === 'number');
}

/** The systems the kernels are written for, each made when it is its turn. */
function* kernelSystems(scene: Scene): Generator<[name: string, settings: Settings]> {
    for (const {name, parameters} of PARITY_CASES) {
        yield [name, parameters(scene)];
    }

    const spaces = [false, true];
    const placeOf = (renderMode: RenderMode, worldSpace: boolean) =>
        `${RenderMode[renderMode]}, ${worldSpace ? 'world' : 'local'} space`;

    // What each render setup writes.
    for (const renderMode of valuesOf(RenderMode)) {
        if (renderMode === RenderMode.Trail) {
            // Simulated on the CPU.
            continue;
        }
        for (const worldSpace of spaces) {
            for (const renderAlignment of ['view', 'world', 'local', 'simulation'] as const) {
                for (const scalingMode of ['local', 'hierarchy', 'shape'] as const) {
                    for (const ringBufferMode of ['disabled', 'pauseUntilReplaced', 'loopUntilReplaced'] as const) {
                        yield [
                            `${placeOf(renderMode, worldSpace)}, renderAlignment ${renderAlignment}, ` +
                                `scalingMode ${scalingMode}, ringBufferMode ${ringBufferMode}`,
                            {
                                renderMode,
                                worldSpace,
                                renderAlignment,
                                scalingMode,
                                ringBufferMode,
                                maxParticles: 100,
                                alignToDirection: true,
                                rotationAxis: 'emission',
                                flip: {x: 0.5, y: 0.5} as never,
                                // Has the instances carry the custom data.
                                erosion: {bind: {level: 'custom1.x'}},
                                behaviors: drawnBehaviors(),
                            },
                        ];
                    }
                }
            }
        }
    }

    // What each behavior writes, by how the particles turn and are drawn and by the space they are
    // in: on its own, where it can lean on no other's code, and with all the others, whose names it
    // has to get along with. The last of them to set a size, a colour or a frame is the one that does.
    // In one of the spaces the cells of a sheet blend, so that a flipbook which comes round within it
    // writes the step to the next cell too.
    let kind = 0;
    for (const renderMode of [RenderMode.BillBoard, RenderMode.StretchedBillBoard, RenderMode.Mesh]) {
        for (const worldSpace of spaces) {
            const place = placeOf(renderMode, worldSpace);
            const looks = {renderMode, worldSpace, uTileCount: 4, vTileCount: 4, blendTiles: worldSpace};
            for (const [i, behavior] of everyBehavior(kind).entries()) {
                yield [`${behavior.type} (${i}), ${place}`, {...looks, behaviors: [behavior]}];
            }
            const behaviors = everyBehavior(kind);
            yield [
                `every behavior${worldSpace ? '' : ', backwards'}, ${place}`,
                {...looks, behaviors: worldSpace ? behaviors : behaviors.reverse()},
            ];
            kind++;
        }
    }
    for (const [k, turn] of TURNS.entries()) {
        for (const integration of ['turn', 'angles'] as const) {
            yield [
                `Rotation3DOverLife of turn ${k}, integration ${integration}`,
                {renderMode: RenderMode.Mesh, behaviors: [new Rotation3DOverLife(turn(curve), {integration})]},
            ];
        }
    }

    // What an author's own classes write, with every kind of generator for their inputs, and what the
    // stock behaviors write around generators of his.
    for (const renderMode of valuesOf(RenderMode)) {
        for (const worldSpace of spaces) {
            if (renderMode === RenderMode.Trail) {
                continue;
            }
            const place = placeOf(renderMode, worldSpace);
            const own = new AllItMayHave(VALUES[kind % VALUES.length](), COLORS[kind % COLORS.length]());
            const shape = worldSpace ? new Nozzle(undefined, ownValue()) : new Strip();
            yield [`custom code alone, ${place}`, {renderMode, worldSpace, shape, behaviors: [own]}];
            yield [
                `custom code among others, ${place}`,
                {
                    renderMode,
                    worldSpace,
                    shape,
                    behaviors: [new AllItMayHave(ownValue(), ownColor()), ...drawnBehaviors(), own, new Drag()],
                },
            ];
            kind++;
        }
    }
    for (const [i, behavior] of everyBehavior(0, ownValue, ownColor).entries()) {
        yield [
            `${behavior.type} (${i}), custom generators`,
            {renderMode: RenderMode.Mesh, worldSpace: true, behaviors: [behavior]},
        ];
    }
    yield ['every behavior, custom generators', {behaviors: everyBehavior(0, ownValue, ownColor)}];

    // What a newborn starts as.
    for (const [name, shape] of everyShape(scene)) {
        yield [`shape ${name}`, {shape}];
    }
    for (const renderMode of [RenderMode.BillBoard, RenderMode.Mesh]) {
        for (const [k, turn] of TURNS.entries()) {
            yield [
                `startRotation ${k}, ${RenderMode[renderMode]}`,
                {renderMode, startRotation: turn(VALUES[k % VALUES.length])},
            ];
        }
        for (const [k, value] of VALUES.entries()) {
            yield [
                `start values ${k}, ${RenderMode[renderMode]}`,
                {
                    renderMode,
                    startLife: value(),
                    startSpeed: value(),
                    startRotation: value(),
                    startTileIndex: value() as ValueGenerator,
                    startSize: new Vector3Function(value(), value(), value()),
                    startColor: COLORS[k](),
                },
            ];
        }
    }

    // The keys a `sortMode` has written: for the living, and for those that die in the same step.
    for (const sortMode of ['distance', 'oldestInFront', 'youngestInFront'] as const) {
        const looks = {sortMode, cameraOffset: 1, maxParticles: 100, behaviors: drawnBehaviors()};
        for (const renderMode of valuesOf(RenderMode)) {
            if (renderMode !== RenderMode.Trail) {
                yield [`sortMode ${sortMode}, ${RenderMode[renderMode]}`, {...looks, renderMode}];
            }
        }
        for (const ringBufferMode of ['pauseUntilReplaced', 'loopUntilReplaced'] as const) {
            yield [`sortMode ${sortMode}, ringBufferMode ${ringBufferMode}`, {...looks, ringBufferMode}];
        }
        yield [`sortMode ${sortMode}, every behavior`, {...looks, behaviors: everyBehavior(0)}];
    }
    yield ['sub emitter', {onlyUsedByOther: true, worldSpace: true}];
}

/** What the page reads of a system's insides. */
type SystemInside = {
    _simulation: {
        current(): {program: {emitSource: string; updateSource: string}} | undefined;
        reasons: readonly string[];
    };
};

async function computeKernels(): Promise<Report[]> {
    const mistaken = await whatMistakenSays();
    const engine = new NullEngine();
    const scene = new Scene(engine);
    // A system writes its kernels for an engine with compute shaders; nothing here is dispatched on it.
    Object.defineProperty(engine, 'isWebGPU', {value: true});
    engine.getCaps().supportComputeShaders = true;

    const results: Report[] = [];
    const add = (name: string, compute: string) => results.push({name, compute, compiled: false});
    const fail = (name: string, error: string) => results.push({name, error, compiled: false});
    for (const [name, source] of Object.entries(BROKEN_KERNELS)) {
        add(name, source);
    }
    if (mistaken !== undefined) {
        fail('custom code that does not compile', mistaken);
    }
    add('copy', COPY_SOURCE);
    add('measure', MEASURE_SOURCE);
    add('histogram of the sort', HISTOGRAM_SOURCE);
    add('scan of the sort', SCAN_SOURCE);
    add('scatter of the sort', SCATTER_SOURCE);
    add('gather of the sort', GATHER_SOURCE);

    const seen = new Set<string>();
    const covered = new Set<string>();
    for (const [name, settings] of kernelSystems(scene)) {
        try {
            const system = new ParticleSystem({...settings, scene, simulationTarget: 'gpu'});
            const inside = (system as unknown as SystemInside)._simulation;
            const program = inside.current()?.program;
            if (program === undefined) {
                fail(name, `simulated on the CPU: ${inside.reasons.join('; ')}`);
            } else {
                system.behaviors.forEach(({type}) => covered.add(type));
                covered.add(system.emitterShape.type);
                for (const kernel of ['emit', 'update'] as const) {
                    const source = program[`${kernel}Source`];
                    if (!seen.has(source)) {
                        seen.add(source);
                        add(`${kernel}: ${name}`, source);
                    }
                }
            }
            system.dispose();
        } catch (e) {
            fail(name, e instanceof Error ? (e.stack ?? e.message) : String(e));
        }
    }
    for (const type of [...Object.keys(BehaviorTypes), ...Object.keys(EmitterShapes)]) {
        if (!covered.has(type) && !CPU_BEHAVIORS.has(type)) {
            fail(type, 'no system in shaderValidate.ts has it, so none of its code was compiled');
        }
    }
    return results;
}

const asked = new URLSearchParams(location.search).get('lang');
const language = asked === 'glsl' || asked === 'compute' ? asked : 'wgsl';
const cases = await (language === 'compute' ? computeKernels() : renderPrograms(language));
(window as unknown as {__shaderSources: {language: string; cases: Report[]}}).__shaderSources = {language, cases};
