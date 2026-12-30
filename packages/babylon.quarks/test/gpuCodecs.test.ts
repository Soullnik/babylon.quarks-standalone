import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {CreateBox} from '@babylonjs/core/Meshes/Builders/boxBuilder';
import {Scene} from '@babylonjs/core/scene';
import {
    ApplyCollision,
    ApplyForce,
    ApplySequences,
    AxisAngleGenerator,
    Behavior,
    BehaviorTypes,
    Bezier,
    BoxEmitFrom,
    BoxEmitter,
    ChangeEmitDirection,
    CircleEmitter,
    ColorBySpeed,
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
    EmissionState,
    EmitSubParticleSystem,
    EmitterMode,
    EmitterShape,
    EmitterShapes,
    Euler,
    EulerGenerator,
    ForceOverLife,
    FrameOverLife,
    type FrameOverLifeOptions,
    Gradient,
    GravityForce,
    GridEmitter,
    GridSampling,
    HemisphereEmitter,
    InheritVelocity,
    IntervalValue,
    LimitSpeedOverLife,
    Noise,
    OrbitOverLife,
    Particle,
    PiecewiseBezier,
    PointEmitter,
    Quaternion,
    RandomBetweenCurves,
    RandomColor,
    RandomColorBetweenGradient,
    RandomizeDirection,
    RandomQuatGenerator,
    RectangleEmitter,
    Rotation3DOverLife,
    RotationBySpeed,
    RotationOverLife,
    setPhysicsResolver,
    setRandomSource,
    ShapeTransform,
    SizeBySpeed,
    SizeOverLife,
    SpeedOverLife,
    SphereEmitter,
    SpriteParticle,
    TurbulenceField,
    Vector3Function,
    Vector4,
    VelocityOverLife,
    WidthOverLength,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {eulerSigns, isExactly, writeEnds} from '../src/gpu/codecs/generators';
import {shapeReach} from '../src/gpu/codecs/shapes';
import {gpuRoll, RollBook} from '../src/gpu/gpuRandom';
import {buildSimulationProgram, SpawnSource} from '../src/gpu/simulationProgram';
import {wgslFunctions} from '../src/gpu/wgslLibrary';
import {WordWriter} from '../src/gpu/wordWriter';
import {MeshSurfaceEmitter} from '../src/MeshSurfaceEmitter';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {instanceLayoutOf} from '../src/SpriteBatch';
import {RenderMode} from '../src/VFXBatch';
import {
    burstSystem,
    constant,
    COUNT,
    curve,
    expectNear,
    expectSameAsCpu as expectSameKernels,
    expectSameSpread,
    KernelRun,
    Play,
    programOf,
    spawnSource,
    spread,
    tilt,
    v,
    WgslModule,
} from './gpuTestUtils';

/**
 * The code each behavior, generator and shape writes into the kernels, run by `KernelRun` next to
 * the CPU's: what takes no random number is compared particle by particle, what does by its spread.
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

const ramp = (from = 1) =>
    new Gradient(
        [
            [{r: from, g: 0.2, b: 0}, 0],
            [{r: 0, g: 0.5, b: 1}, 1],
        ],
        [
            [1, 0],
            [0.5, 0.5],
            [0, 1],
        ]
    );
const axes = (x: number, y: number, z: number) => new Vector3Function(constant(x), constant(y), constant(z));
/** A curve straight from `from` to `to`. */
const line = (from: number, to: number) => curve(from, from + (to - from) / 3, from + ((to - from) * 2) / 3, to);
/** The pieces of one that goes straight from `start` to `top` halfway, and from there straight to `end`. */
const upAndDown = (top: number, end = 0, start = 0): Array<[Bezier, number]> => [
    [new Bezier(start, start + (top - start) / 3, start + ((top - start) * 2) / 3, top), 0],
    [new Bezier(top, top + (end - top) / 3, top + ((end - top) * 2) / 3, end), 0.5],
];

/** A curve that goes straight from `from` to `to`, three times over. */
const rounds = (from: number, to: number) =>
    new PiecewiseBezier([0, 1 / 3, 2 / 3].map((at): [Bezier, number] => [line(from, to).functions[0][0], at]));

type Parameters = Partial<ParticleSystemParameters>;

const system = (parameters: Parameters = {}) => burstSystem(scene, parameters);
const expectSameAsCpu = (parameters: Parameters, play?: Play) => expectSameKernels(scene, parameters, play);

const mesh = {renderMode: RenderMode.Mesh};
const stretched = {
    renderMode: RenderMode.StretchedBillBoard,
    rendererEmitterSettings: {speedFactor: 0.2, lengthFactor: 1.5},
};

/** Behaviors that leave nothing to chance, alone and with one another. */
const BEHAVIORS: Record<string, () => Behavior[]> = {
    'no behavior': () => [],
    ApplyForce: () => [new ApplyForce(v(0, -3, 1), constant(2))],
    'ApplyForce local, over a curve': () => [new ApplyForce(v(1, 2, 0), curve(0, 1, 2, 3) as never, 'local')],
    'ApplyForce unscaled': () => [new ApplyForce(v(1, 2, 0), constant(2), 'world', false)],
    'ApplyForce local, unscaled': () => [new ApplyForce(v(1, 2, 0), constant(2), 'local', false)],
    ForceOverLife: () => [new ForceOverLife(curve(0, 1, 2, 3), constant(-2), curve(1, 0, 1, 0))],
    'ForceOverLife local': () => [new ForceOverLife(curve(0, 1, 2, 3), constant(-2), constant(1), 'local')],
    'ForceOverLife, a constant drawn every step': () => [
        new ForceOverLife(constant(1), constant(-2), constant(0), 'world', true),
    ],
    GravityForce: () => [new GravityForce(v(0.5, 1.5, 0), 6)],
    'VelocityOverLife linear': () => [new VelocityOverLife(curve(0, 1, 2, 3), constant(1), constant(-1))],
    'VelocityOverLife linear, world': () => [
        new VelocityOverLife(curve(0, 1, 2, 3), constant(1), constant(-1), undefined, undefined, undefined, 'world'),
    ],
    'VelocityOverLife all at once': () => [
        new VelocityOverLife(
            constant(0.5),
            undefined,
            undefined,
            constant(1),
            constant(2),
            curve(3, 2, 1, 0),
            'local',
            constant(0.7),
            v(0.2, 0.1, 0)
        ),
    ],
    'VelocityOverLife around one axis': () => [
        new VelocityOverLife(undefined, undefined, undefined, undefined, undefined, constant(3)),
    ],
    'VelocityOverLife of nothing': () => [new VelocityOverLife()],
    OrbitOverLife: () => [new OrbitOverLife(constant(3), v(0, 1, 1))],
    'OrbitOverLife world': () => [new OrbitOverLife(curve(0, 2, 4, 6), v(1, 1, 0), 'world')],
    'OrbitOverLife without an axis': () => [new OrbitOverLife(constant(3), v(0, 0, 0))],
    SpeedOverLife: () => [new SpeedOverLife(curve(1, 0.5, 0.2, 0))],
    'SpeedOverLife before a behavior by speed': () => [
        new SpeedOverLife(curve(1, 0.5, 0.2, 0)),
        new SizeBySpeed(curve(0, 1, 2, 3), new IntervalValue(0, 3)),
    ],
    LimitSpeedOverLife: () => [new LimitSpeedOverLife(curve(1.5, 1, 0.5, 0.2), 0.3)],
    'LimitSpeedOverLife axes': () => [new LimitSpeedOverLife(axes(0.4, 1, 0.2), 0.5, 'local')],
    'LimitSpeedOverLife axes, world': () => [new LimitSpeedOverLife(axes(0.4, 1, 0.2), 0.5, 'world')],
    'InheritVelocity current': () => [new InheritVelocity(constant(0.5), 'current')],
    'InheritVelocity initial': () => [new InheritVelocity(constant(0.5), 'initial')],
    TurbulenceField: () => [new TurbulenceField(v(2, 3, 4), 2, v(3, 2, 1), v(0.5, 1, 0.3), 7)],
    'TurbulenceField without a cell size': () => [new TurbulenceField(v(0, 0, 0), 1, v(3, 2, 1), v(0.5, 1, 0.3), 7)],
    RotationOverLife: () => [new RotationOverLife(curve(0, 2, 4, 8))],
    RotationBySpeed: () => [
        new ApplyForce(v(0, 1, 0), constant(9)),
        new RotationBySpeed(curve(0, 2, 4, 8), new IntervalValue(1, 4)),
    ],
    'RotationBySpeed past a threshold': () => [new RotationBySpeed(curve(0, 2, 4, 8), new IntervalValue(1.5, 1.5))],
    'Rotation3DOverLife axis': () => [new Rotation3DOverLife(new AxisAngleGenerator(v(1, 2, 0), curve(0, 1, 2, 3)))],
    ColorOverLife: () => [new ColorOverLife(ramp())],
    'ColorOverLife of one colour': () => [
        new ColorOverLife(new ConstantColor(new Vector4(0.5, 0.25, 1, 0.5)) as never),
    ],
    ColorBySpeed: () => [new ApplyForce(v(0, 1, 0), constant(9)), new ColorBySpeed(ramp(), new IntervalValue(1, 4))],
    SizeOverLife: () => [new SizeOverLife(curve(0, 1, 0.5, 2))],
    'SizeOverLife axes': () => [
        new SizeOverLife(new Vector3Function(curve(0, 1, 0.5, 2), constant(1), curve(1, 2, 3, 4))),
    ],
    'a size and a colour that dip below 0': () => [
        new SizeOverLife(new Vector3Function(curve(1, 1, -1, 0), constant(1), curve(1, -2, -2, 1))),
        new ColorOverLife(ramp(-1)),
    ],
    SizeBySpeed: () => [
        new ApplyForce(v(0, 1, 0), constant(9)),
        new SizeBySpeed(curve(0, 1, 2, 3), new IntervalValue(1, 4)),
    ],
    'ApplyCollision with planes': () => [
        new ApplyForce(v(0, -25, 0), constant(1)),
        new SpeedOverLife(curve(1, 1, 0.7, 0.7)),
        new SizeOverLife(curve(1, 1, 0.5, 0.5)),
        new ApplyCollision(undefined, 0.6, {
            planes: [
                {position: v(0, -1, 0), normal: v(0, 1, 0)},
                {position: v(1.5, 0, 0), normal: v(-1, 0.2, 0)},
                {position: v(0, 0, 0), normal: v(0, 0, 0)},
            ],
            dampen: 0.1,
            radiusScale: 0.8,
        }),
    ],
    'ApplyCollision with a size that dips below 0': () => [
        new ApplyForce(v(0, -25, 0), constant(1)),
        new SizeOverLife(curve(1, -3, -3, -3)),
        new ApplyCollision(undefined, 0.6, {planes: [{position: v(0, -1, 0), normal: v(0, 1, 0)}]}),
    ],
    'ApplyCollision that costs lifetime': () => [
        new ApplyForce(v(0, -25, 0), constant(1)),
        new ApplyCollision(undefined, 0.6, {
            planes: [{position: v(0, -1, 0), normal: v(0, 1, 0)}],
            lifetimeLoss: 0.04,
        }),
        new ColorOverLife(ramp()),
        new RotationOverLife(constant(2)),
    ],
    'ApplyCollision with nothing to hit': () => [new ApplyCollision(undefined, 0.6)],
    'Noise switched off': () => [new Noise(constant(1), constant(1), constant(0), constant(0))],
    'FrameOverLife over life': () => [new FrameOverLife(curve(0, 5, 10, 16))],
    'FrameOverLife at a rate': () => [new FrameOverLife(constant(1), {fps: 24})],
    'FrameOverLife at a rate, looped': () => [new FrameOverLife(constant(1), {fps: 24, frameCount: 5})],
    'FrameOverLife at a rate, held at the end': () => [
        new FrameOverLife(constant(1), {fps: 24, frameCount: 5, loop: false}),
    ],
    'FrameOverLife in cycles': () => [new FrameOverLife(curve(0, 5, 10, 16), {cycles: 3})],
    'FrameOverLife from a frame': () => [new FrameOverLife(curve(0, 5, 10, 16), {startFrame: constant(3)})],
    'FrameOverLife from a frame, counted': () => [
        new FrameOverLife(curve(0, 5, 10, 16), {startFrame: constant(3), frameCount: 8}),
    ],
    'FrameOverLife at a rate from a frame': () => [
        new FrameOverLife(constant(0), {fps: 24, frameCount: 8, startFrame: constant(3)}),
    ],
    'FrameOverLife in one row': () => [new FrameOverLife(curve(0, 2, 3, 6), {rowLength: 4, rowCount: 4, row: 2})],
    'several together': () => [
        new ApplyForce(v(0, -3, 0), constant(1)),
        new VelocityOverLife(constant(1), undefined, undefined, undefined, undefined, constant(2)),
        new LimitSpeedOverLife(constant(1.2), 0.4),
        new SizeOverLife(curve(0, 1, 0.5, 2)),
        new ColorOverLife(ramp()),
        new RotationOverLife(constant(2)),
    ],
    'what only a trail reads': () => [
        new WidthOverLength(curve(1, 1, 0, 0)),
        new ColorOverLength(ramp()),
        new RotationOverLife(constant(2)),
    ],
};

/** Moves the emitter on every frame, so that it has a velocity. */
function sweep(ps: ParticleSystem, frame: number): void {
    tilt(ps);
    ps.emitter.position.set(Math.sin(frame / 9), frame / 20, 1);
}

describe('behaviors in the kernels', () => {
    it.each<[string, () => Behavior[]]>([
        ['a force', () => [new ApplyForce(v(0, 30, 0), constant(1))]],
        ['a speed curve', () => [new SpeedOverLife(curve(1, 3, 0, 2))]],
        ['both', () => [new SpeedOverLife(curve(1, 3, 0, 2)), new GravityForce(v(0, 0, 0), 9)]],
    ])('look at the speed where they stand in the list, before %s', (_name, others) => {
        const range = new IntervalValue(0, 4);
        const looks = () => [new SizeBySpeed(curve(0, 1, 2, 3), range), new ColorBySpeed(ramp(), range)];
        for (const behaviors of [
            [...looks(), ...others()],
            [...others(), ...looks()],
            [looks()[0], ...others(), looks()[1]],
        ]) {
            expectSameAsCpu({behaviors});
        }
    });

    it('keep the length of a turn over many steps', () => {
        const spin = new Rotation3DOverLife(new AxisAngleGenerator(v(1, 2, 3), constant(7)));
        const noise = new Noise(constant(3), constant(1), constant(0), constant(1));
        const kernels = new KernelRun(system({...mesh, behaviors: [spin, noise], startLife: constant(100)}), 1);
        kernels.newborns(1).step(3000).dispatch();
        expect(Math.hypot(...kernels.particle(0).turn)).toBeCloseTo(1, 5);
    });

    it.each(Object.keys(BEHAVIORS))('move and draw the particles as on the CPU: %s', (name) => {
        const drive = name.startsWith('InheritVelocity') ? sweep : tilt;
        expectSameAsCpu({behaviors: BEHAVIORS[name](), worldSpace: false}, {drive});
        expectSameAsCpu({behaviors: BEHAVIORS[name](), worldSpace: true}, {drive});
    });

    it.each(['OrbitOverLife', 'VelocityOverLife all at once', 'VelocityOverLife of nothing', 'several together'])(
        'stretch a billboard along the motion of %s too',
        (name) => {
            for (const worldSpace of [false, true]) {
                const parameters = {...stretched, worldSpace};
                expectSameAsCpu({...parameters, behaviors: BEHAVIORS[name]()});
                // A newborn has no step before its first to stretch along.
                expectSameAsCpu({...parameters, behaviors: BEHAVIORS[name]()}, {frames: 1});
            }
        }
    );

    it.each<[string, () => Behavior]>([
        ['RotationOverLife', () => new RotationOverLife(curve(0, 2, 4, 8))],
        ['RotationBySpeed, which turns no mesh', () => new RotationBySpeed(constant(3), new IntervalValue(0, 1))],
        ['an axis', () => new Rotation3DOverLife(new AxisAngleGenerator(v(1, 2, 0), curve(0, 1, 2, 3)))],
        ['no axis', () => new Rotation3DOverLife(new AxisAngleGenerator(v(0, 0, 0), constant(3)))],
        ...(['XYZ', 'YXZ', 'ZXY', 'ZYX', 'YZX', 'XZY'] as const).flatMap((order): Array<[string, () => Behavior]> => {
            const speeds = () => new EulerGenerator(constant(3), curve(0, 1, 2, 3), constant(-2), order);
            return [
                [`angles ${order}, a turn each step`, () => new Rotation3DOverLife(speeds())],
                [`angles ${order}, added up`, () => new Rotation3DOverLife(speeds(), {integration: 'angles'})],
            ];
        }),
    ])('turn a mesh as on the CPU: %s', (_name, make) => {
        const startRotation = new AxisAngleGenerator(v(1, 0.5, -1), constant(0.8)) as never;
        expectSameAsCpu({...mesh, startRotation, behaviors: [make()]});
        expectSameAsCpu({...mesh, startRotation, behaviors: [make()], worldSpace: true});
        // Between two steps, carried on along the last one's turn.
        expectSameAsCpu({...mesh, startRotation, behaviors: [make()]}, {frames: 21, delta: 1 / 90});
    });

    it.each(['pauseUntilReplaced', 'loopUntilReplaced'] as const)(
        'put what a plane ends on it, for a ring buffer to keep there: %s',
        (ringBufferMode) => {
            const planes = [
                {position: v(0, -1, 0), normal: v(0, 1, 0)},
                {position: v(1.3, 0, 0), normal: v(-1, 0.2, 0)},
            ];
            const behaviors = () => [
                new ApplyForce(v(0, -25, 0), constant(1)),
                new ApplyCollision(undefined, 0, {planes, lifetimeLoss: 1, radiusScale: 0.8}),
            ];
            for (const worldSpace of [false, true]) {
                expectSameAsCpu({behaviors: behaviors(), worldSpace, ringBufferMode, maxParticles: COUNT});
            }
        }
    );

    it.each(['pauseUntilReplaced', 'loopUntilReplaced'] as const)(
        'put it on the first plane it meets in a step, with less than a step of its life left too: %s',
        (ringBufferMode) => {
            // One of the six goes into the corner, a unit a step, and meets the floor before the wall.
            const wall = {position: v(1.2, 0, 0), normal: v(-1, 0, 0)};
            const floor = {position: v(0, -2, 0), normal: v(0, 1, 0)};
            for (const lifetimeLoss of [1, 0.9375]) {
                for (const planes of [
                    [wall, floor],
                    [floor, wall],
                ]) {
                    expectSameAsCpu({
                        startSpeed: constant(60),
                        behaviors: [new ApplyCollision(undefined, 0.5, {planes, lifetimeLoss, radiusScale: 0})],
                        ringBufferMode,
                        maxParticles: COUNT,
                    });
                }
            }
        }
    );

    it('add up the angles of a mesh that starts out at the pole of its rotation order', () => {
        for (const order of ['XYZ', 'YXZ', 'ZXY', 'ZYX', 'YZX', 'XZY'] as const) {
            const quarter = {X: v(1, 0, 0), Y: v(0, 1, 0), Z: v(0, 0, 1)}[order[1] as 'X' | 'Y' | 'Z'];
            const startRotation = new AxisAngleGenerator(quarter, constant(Math.PI / 2)) as never;
            const speeds = new EulerGenerator(constant(1), constant(2), constant(-2), order);
            const behaviors = [new Rotation3DOverLife(speeds, {integration: 'angles'})];
            expectSameAsCpu({...mesh, startRotation, behaviors});
        }
    });

    it.each([1.5, 1.57, 1.5702, 1.5715, 1.572, 1.58, -1.57])(
        'add up the angles of a mesh that starts out %d short of the pole or past it',
        (middle) => {
            for (const order of ['XYZ', 'YXZ', 'ZXY', 'ZYX', 'YZX', 'XZY'] as const) {
                const angles = (values: Record<string, number>) =>
                    new EulerGenerator(constant(values.X), constant(values.Y), constant(values.Z), order);
                const rate = {X: 0, Y: 0, Z: 0, [order[1]]: 2};
                for (const third of [0, 1]) {
                    const start = {[order[0]]: 0.7, [order[1]]: middle, [order[2]]: third};
                    const behaviors = [new Rotation3DOverLife(angles(rate), {integration: 'angles'})];
                    expectSameAsCpu({...mesh, startRotation: angles(start), behaviors});
                }
            }
        }
    );

    it('turn a mesh about the axis its shape gave it', () => {
        const behaviors = () => [new RotationOverLife(constant(3))];
        expectSameAsCpu({...mesh, rotationAxis: 'emission', behaviors: behaviors()});
        // Sent along Z, from the axis itself: turned about Y.
        const shape = new ConeEmitter({radius: 0, angle: 0});
        expectSameAsCpu({...mesh, rotationAxis: 'emission', behaviors: behaviors(), shape});
        // Sent along Z from beside it.
        const beside = new GridEmitter({width: 2, height: 2, column: 3, row: 2, sampling: GridSampling.Sequential});
        expectSameAsCpu({...mesh, rotationAxis: 'emission', behaviors: behaviors(), shape: beside});
    });

    it.each<[string, FrameOverLifeOptions, FrameOverLife['frame']?]>([
        ['the sheet', {}],
        ['the sheet, played backwards', {}, line(16, 0)],
        ['the sheet, from below its first frame', {}, line(-1, 17)],
        ['a segment', {frameCount: 5}],
        ['a row', {rowLength: 4, rowCount: 4, row: 2}, line(0, 4)],
        ['a segment of a row', {rowLength: 4, rowCount: 4, row: 2, frameCount: 3}, line(0, 4)],
        ['the sheet, from another frame', {startFrame: constant(4.8)}],
        ['a segment, from another frame', {startFrame: constant(4.8), frameCount: 16}],
        ['a row, from another frame', {startFrame: constant(2), rowLength: 4, rowCount: 4}, line(0, 4)],
        ['a segment of a row, from another frame', {startFrame: constant(2), rowLength: 4, frameCount: 4}, line(0, 4)],
        ['a segment longer than its row, from another frame', {startFrame: constant(2), rowLength: 4, frameCount: 8}],
        ['a segment of part of a frame', {frameCount: 7.5}],
        ['cycles', {cycles: 2}],
        ['cycles played backwards', {cycles: 2}, line(16, 0)],
        ['the sheet from half a frame before it', {}, line(-0.5, 15.5)],
        ['cycles from half a frame before the first', {cycles: 2}, line(-0.5, 15.5)],
        ['cycles from half a frame before the first, backwards', {cycles: 2}, line(15.5, -0.5)],
        ['cycles that run below the first frame', {cycles: 2}, line(15, -1)],
        ['cycles that run on far past the sheet', {cycles: 2}, line(0, 24)],
        ['cycles that run on from far below it', {cycles: 2}, line(-8, 14)],
        ['cycles that begin and end outside it', {cycles: 3}, line(-3, 19)],
        ['cycles that are outside it all along', {cycles: 2}, line(17, 19)],
        ['cycles that run on early', {cycles: 2}, new PiecewiseBezier(upAndDown(18, 20))],
        ['cycles cut short', {cycles: 2.5}],
        ['cycles that go up and down', {cycles: 2}, new PiecewiseBezier(upAndDown(18))],
        ['cycles past it between ends below its first', {cycles: 2}, new PiecewiseBezier(upAndDown(18, -2, -2))],
        ['cycles from another frame', {cycles: 2, startFrame: constant(4.8), frameCount: 16}],
        ['cycles from another frame, without a segment', {cycles: 2, startFrame: constant(4.8)}],
        ['cycles of a segment', {cycles: 2, frameCount: 5}, line(0, 5)],
        ['cycles of a segment, from another frame', {cycles: 2, frameCount: 5, startFrame: constant(2)}, line(0, 5)],
        ['cycles of a row', {cycles: 2, rowLength: 4, rowCount: 4, row: 2}, line(0, 4)],
        ['cycles of a row, from another frame', {cycles: 2, rowLength: 4, startFrame: constant(2)}, line(0, 4)],
        ['cycles of a frame that stays', {cycles: 2}, constant(15.7)],
        // Both of no width, as the CPU and the kernels roll numbers of their own.
        ['cycles of a random frame', {cycles: 2}, new IntervalValue(15.7, 15.7)],
        ['cycles between two curves', {cycles: 2}, new RandomBetweenCurves(line(0, 16), line(0, 16))],
        ['a frame that stays, the last', {}, constant(15.7)],
        ['rounds that the curve has', {}, rounds(0, 15.999)],
        ['rounds that the curve has, played backwards', {}, rounds(16, 0)],
        ['cycles of rounds that the curve has', {cycles: 2}, rounds(0, 16)],
        ['rounds of a row', {rowLength: 4, rowCount: 4, row: 2}, rounds(0, 4)],
        ['rounds between two curves', {}, new RandomBetweenCurves(rounds(0, 16), rounds(0, 16))],
        ['the sheet, there and back', {}, new PiecewiseBezier(upAndDown(16))],
        ['the sheet, there and back twice', {cycles: 2}, new PiecewiseBezier(upAndDown(16))],
        ['the sheet twice, without a jump', {}, line(0, 32)],
        ['the sheet and a bit', {}, line(0, 17)],
        ['a sheet at a frame rate', {fps: 17, frameCount: 5}],
    ])('end the animation of %s as on the CPU', (_name, options, frame = line(0, 16)) => {
        // The ends of a life of 60 steps, and both sides of where a cycle ends and of its middle:
        // on them, rounding decides which side the particle is on.
        for (const loop of [undefined, true]) {
            const parameters = () => ({
                startLife: constant(1),
                uTileCount: 4,
                vTileCount: 4,
                blendTiles: true,
                behaviors: [new FrameOverLife(frame, {loop, ...options})],
            });
            for (const frames of [1, 2, 14, 16, 23, 25, 29, 31, 44, 46, 47, 49, 58, 59]) {
                expectSameAsCpu(parameters(), {frames});
            }
        }
    });

    it('keep the frame the life ended on for as long as a ring buffer keeps the particle past it', () => {
        const kept = (frame: PiecewiseBezier, options: FrameOverLifeOptions = {}, more: Parameters = {}) => {
            const parameters = {
                ringBufferMode: 'pauseUntilReplaced' as const,
                maxParticles: 9,
                startLife: constant(1),
                uTileCount: 4,
                vTileCount: 4,
                behaviors: [new FrameOverLife(frame, options)],
                ...more,
            };
            expectSameAsCpu(parameters, {frames: 75});
            return new KernelRun(system(parameters)).newborns(1).step(75).dispatch().instance(0).uvTile[0];
        };
        // The last frame after whole cycles, and no jump to it from where a part of one ends.
        expect(kept(line(0, 16))).toBe(15);
        expect(kept(line(0, 16), {loop: true})).toBe(16);
        expect(kept(line(0, 16), {cycles: 2})).toBe(15);
        expect(kept(line(0, 16), {cycles: 0.5})).toBeCloseTo(8, 4);
        expect(kept(line(0, 16), {cycles: 2.3})).toBeCloseTo(4.8, 4);
        expect(kept(line(0, 16), {cycles: 2.95})).toBe(15);
    });

    it('go round where a ring buffer has the particle live its life over', () => {
        const parameters = (from: number): Parameters => ({
            ringBufferMode: 'loopUntilReplaced',
            ringBufferLoopRange: {x: from, y: 1},
            maxParticles: 9,
            startLife: constant(1),
            uTileCount: 4,
            vTileCount: 4,
            behaviors: [new FrameOverLife(line(0, 16))],
        });
        const last = (from: number) => {
            expectSameAsCpu(parameters(from), {frames: 58});
            const kernels = new KernelRun(system(parameters(from))).newborns(1).step(58).dispatch();
            return kernels.instance(0).uvTile[0];
        };
        expect(last(0)).toBeCloseTo((16 * 58) / 60, 4);
        // From halfway on it does not come to the first frame again.
        expect(last(0.5)).toBe(15);
    });

    it('are written as much of a flipbook as its options ask for', () => {
        const sheet = {uTileCount: 4, vTileCount: 4};
        /** The statements that make the tile, with one name for every number they read. */
        const written = (options: FrameOverLifeOptions) => {
            const {updateSource} = programOf(system({...sheet, behaviors: [new FrameOverLife(line(0, 16), options)]}));
            const [, code] = /var tile = p\.tile;\n\{\nt = .*;\n([^]*?)\n\}\nposition = /.exec(updateSource)!;
            return code.replace(/u_\d+/g, 'u').split('\n');
        };
        const ends = [
            'if (t >= u.x && t <= u.y) { tile = min(tile, u); }',
            'if (t >= u.z && t <= u.w) { tile = max(tile, 0.0); }',
        ];
        for (const loop of [undefined, true, false]) {
            expect(written({loop})).toEqual(['tile = curve(0u, t);', ...ends]);
        }
        const part = {frameCount: 5, startFrame: constant(4.8), rowLength: 4, row: 2};
        expect(written({cycles: 2, ...part})).toEqual([
            'let at = select(fract(t * u), u, t >= 1.0);',
            'tile = curve(0u, at);',
            'tile += u;',
            ...ends,
            'tile = wrapFrame(tile, u);',
            'tile = u * u + clamp(tile, 0.0, u - 0.001);',
        ]);
        // Where the animation ends says nothing at a frame rate.
        expect(written({fps: 12, frameCount: 5})).toEqual([
            'tile = curve(0u, t);',
            'var played = min(p.age, life) * u + 0.0;',
            'played = wrapFrame(played, u);',
            'tile += played;',
        ]);
    });

    const row = {rowLength: 4, rowCount: 4, row: 2};
    const rate = {fps: 17, frameCount: 5};
    const loop = true;
    it.each<[string, FrameOverLifeOptions, FrameOverLife['frame']]>([
        ['a row', {...row, loop}, line(0, 4)],
        ['a row played once', row, line(0, 4)],
        ['a row in cycles', {...row, cycles: 3}, line(0, 4)],
        ['a row in rounds of the curve', row, rounds(0, 3.999)],
        ['a row in cycles, played backwards', {...row, cycles: 3}, line(4, 0)],
        ['a row in cycles, at the end too', {...row, cycles: 3, loop}, line(0, 4)],
        ['a row that the curve runs past', row, line(0, 9)],
        ['a row that a longer part runs past', {...row, startFrame: constant(1), frameCount: 8}, line(0, 8)],
        ['a row, from another frame', {...row, startFrame: constant(2.6), frameCount: 4}, line(0, 4)],
        ['a row, from another frame to its end', {...row, startFrame: constant(2.6)}, line(0, 4)],
        ['a row at a rate', {...row, ...rate, frameCount: 4}, constant(0)],
        ['a row that a rate runs past', {...row, fps: 17}, constant(0)],
        ['a part of a row at a rate', {...row, ...rate, frameCount: 2}, constant(1)],
        ['a part of a row at a rate, past its end', {...row, ...rate, frameCount: 4}, constant(2)],
        ['a part of a row at a rate, from below it', {...row, ...rate, frameCount: 4}, constant(-1.5)],
        ['a random row of one', {...row, rowCount: 1, randomRow: true, cycles: 3}, line(0, 4)],
        ['a part in cycles', {frameCount: 5, cycles: 3}, line(0, 5)],
        ['a part', {frameCount: 5, loop}, line(0, 5)],
        ['a part played once', {frameCount: 5}, line(0, 5)],
        ['a part in rounds of the curve', {frameCount: 5}, rounds(0, 4.999)],
        ['a part in cycles, from half a frame before it', {frameCount: 5, cycles: 3}, line(-0.5, 4.5)],
        ['a part in cycles, at the end too', {frameCount: 5, cycles: 3, loop}, line(-0.5, 4.5)],
        ['one in cycles whole but for rounding', {frameCount: 5, cycles: 3 + 4e-16}, line(0, 5)],
        ['frames whole but for rounding at a rate', {...rate, frameCount: 0.07 * 100}, constant(0)],
        ['a part, from another frame', {frameCount: 5, startFrame: constant(2.6)}, line(0, 5)],
        ['a part, from another frame, at the end too', {frameCount: 5, startFrame: constant(2), loop}, line(0, 5)],
        ['a part of part of a frame', {frameCount: 4.5, startFrame: constant(2)}, line(0, 9)],
        ['a part at a rate', rate, constant(3)],
        ['a part at a rate, round the end of the sheet', rate, constant(14)],
        ['a part at a rate, from half a frame', rate, constant(3.5)],
        ['a part at a rate, from a rounding below a frame', rate, constant(2.9995)],
        ['a part at a rate, from a frame rolled at birth', rate, new IntervalValue(3.5, 3.5)],
        ['a part at a rate, from a frame that changes', rate, line(3, 9)],
        ['a part at a rate, held from half a frame', {...rate, loop: false}, constant(3.5)],
        ['a random frame of one', {...rate, frameCount: 1, random: true}, constant(3.5)],
        ['a sheet and a bit', {...rate, frameCount: 20}, constant(0)],
        ['a sheet held from half a frame', {fps: 17, frameCount: 16, loop: false}, constant(0.5)],
        ['a part at a rate, played once', {fps: 5, frameCount: 5}, constant(0)],
        ['a part at a rate, played once from half a frame', {fps: 5, frameCount: 5}, constant(3.5)],
        ['a part at a rate that starts over late', {fps: 5, frameCount: 5, startFrame: constant(1.5)}, constant(0)],
        ['a row at a rate, played once', {...row, fps: 4, frameCount: 4}, constant(0)],
        ['a part of a row at a rate, played once', {...row, fps: 3, frameCount: 3}, constant(1)],
        ['a part in cycles, backwards into the one before', {frameCount: 5, cycles: 3}, line(4, -1)],
    ])('fade the last frame of %s into the one it comes back to as on the CPU', (_name, options, frame) => {
        const parameters = {
            startLife: constant(1),
            uTileCount: 4,
            vTileCount: 4,
            blendTiles: true,
            behaviors: [new FrameOverLife(frame, options)],
        };
        expect(new KernelRun(system(parameters)).newborns(1).dispatch().instance(0).uvTile).toHaveLength(2);
        for (const frames of [1, 7, 14, 17, 18, 19, 23, 28, 35, 43, 51, 57, 59]) {
            expectSameAsCpu(parameters, {frames});
        }
    });

    it('write the step to the next cell in its place among what each render mode draws', () => {
        const parameters = (renderMode: RenderMode, more: Parameters = {}): Parameters => ({
            renderMode,
            uTileCount: 4,
            vTileCount: 4,
            blendTiles: true,
            behaviors: [
                new FrameOverLife(constant(0), {...row, ...rate, frameCount: 4}),
                new CustomData({custom1: {x: curve(0, 1, 2, 3)}}),
            ],
            erosion: {bind: {level: 'custom1.x' as const}},
            ...more,
        });
        const {BillBoard, HorizontalBillBoard, VerticalBillBoard, StretchedBillBoard, Mesh, Beam} = RenderMode;
        for (const renderMode of [BillBoard, HorizontalBillBoard, VerticalBillBoard, StretchedBillBoard, Mesh, Beam]) {
            expectSameAsCpu(parameters(renderMode), {frames: 13});
        }
        expectSameAsCpu(parameters(BillBoard, {renderAlignment: 'local'}), {frames: 13});
        // The last frame of the row, faded into its first.
        const [tile, step] = new KernelRun(system(parameters(Mesh))).newborns(1).step(13).dispatch().instance(0).uvTile;
        expect([Math.floor(tile), step]).toEqual([11, -3]);
    });

    it('work the step out only for a flipbook that needs one, and give 1 for the others', () => {
        const sheet = {uTileCount: 4, vTileCount: 4, blendTiles: true};
        const make = (options: FrameOverLifeOptions, parameters: Parameters) =>
            system({...parameters, startLife: constant(1), behaviors: [new FrameOverLife(line(0, 4), options)]});
        const steps = (options: FrameOverLifeOptions, parameters: Parameters = sheet) => {
            const works = programOf(make(options, parameters)).updateSource.includes('stepTile(');
            const kernels = new KernelRun(make(options, parameters)).newborns(1).step(28).dispatch();
            return [works, kernels.instance(0).uvTile.length];
        };
        expect(steps({...row, cycles: 2})).toEqual([true, 2]);
        expect(steps({cycles: 2})).toEqual([false, 2]);
        expect(steps({...row, loop})).toEqual([true, 2]);
        expect(steps(row)).toEqual([false, 2]);
        expect(steps({...row, cycles: 2}, {...sheet, vTileCount: 1})).toEqual([false, 2]);
        expect(steps({...row, cycles: 2}, {...sheet, blendTiles: false})).toEqual([false, 1]);
        for (const behaviors of [[], [new FrameOverLife(line(0, 4), {cycles: 2})]]) {
            expectSameAsCpu({...sheet, behaviors}, {frames: 13});
        }
    });

    it('have the step to the next cell written once a flipbook needs one, and leave it there', () => {
        const flipbook = new FrameOverLife(constant(0), {...rate, frameCount: 16});
        const ps = system({uTileCount: 4, vTileCount: 4, blendTiles: true, behaviors: [flipbook]});
        const without = programOf(ps).builder;
        expect(without.current()).toBe(true);
        flipbook.frameCount = 5;
        expect(without.current()).toBe(false);
        const {builder} = programOf(ps);
        flipbook.frameCount = 16;
        expect([builder.current(), without.current()]).toEqual([true, true]);
    });

    it('end on the last frame of a sheet cut otherwise while it plays', () => {
        const ps = system({
            startLife: constant(1),
            uTileCount: 4,
            vTileCount: 4,
            behaviors: [new FrameOverLife(line(0, 16))],
        });
        const kernels = new KernelRun(ps, 1).newborns(1).step(59).dispatch();
        expect(kernels.instance(0).uvTile[0]).toBe(15);
        ps.vTileCount = 8;
        expect(kernels.step(0).dispatch().instance(0).uvTile[0]).toBeCloseTo((16 * 59) / 60, 4);
        // The last of twice as few, in their second round.
        ps.vTileCount = 2;
        expect(kernels.step(0).dispatch().instance(0).uvTile[0]).toBe(15);
        // Told to go round from then on, by the same kernel.
        (ps.behaviors[0] as FrameOverLife).loop = true;
        expect(kernels.program.builder.current()).toBe(true);
        expect(kernels.step(0).dispatch().instance(0).uvTile[0]).toBeCloseTo((16 * 59) / 60, 4);
    });

    it('are told of an animation without an end by a number, as they may take it that none is infinite', () => {
        for (const [frame, options] of [
            [line(0, 16), {loop}],
            [line(0, 24), {}],
            [new IntervalValue(0, 16), {}],
        ] as Array<[FrameOverLife['frame'], FrameOverLifeOptions]>) {
            const behaviors = [new FrameOverLife(frame, options)];
            const {builder} = new KernelRun(system({uTileCount: 4, vTileCount: 4, behaviors})).newborns(1).program;
            for (const block of [builder.frameBlock, builder.stepBlock]) {
                const words = new WordWriter();
                block.appendTo(words);
                expect([...words.f32.subarray(0, words.length)].filter((word) => !Number.isFinite(word))).toEqual([]);
            }
        }
    });

    it('show no cell after a part of the sheet where nothing fades that into the first', () => {
        for (const [frame, options] of [
            [line(10, 0), {cycles: 2}],
            [line(-0.5, 9.5), {cycles: 2}],
            [rounds(0, 10), {}],
            [line(0, 10), {loop}],
        ] as Array<[PiecewiseBezier, FrameOverLifeOptions]>) {
            for (const steps of [8, 20, 30]) {
                const behaviors = [new FrameOverLife(frame, {frameCount: 10, ...options})];
                const parameters = {startLife: constant(steps / 60), uTileCount: 5, vTileCount: 4, behaviors};
                const kernels = new KernelRun(system(parameters)).newborns(1);
                const tiles = Array.from({length: steps - 1}, () => kernels.step().dispatch().instance(0).uvTile[0]);
                expect(tiles.filter((tile) => tile < 0 || tile >= 10)).toEqual([]);
            }
        }
        // At a frame rate each frame of the part has the steps it is due: at 35 a second, what is the 63rd
        // of them comes to 62.999996 as a float32.
        for (const fps of [10, 12, 30, 35]) {
            const behaviors = [new FrameOverLife(constant(3), {fps, frameCount: 5})];
            const parameters = {startLife: constant(10), uTileCount: 5, vTileCount: 4, behaviors};
            const kernels = new KernelRun(system(parameters)).newborns(1);
            const frames = Array.from({length: 120}, () => Math.floor(kernels.step().dispatch().instance(0).uvTile[0]));
            const due = frames.map((_, i) => 3 + (Math.floor(((i + 1) * fps) / 60) % 5));
            expect(frames).toEqual(due);
        }
    });

    it('fill the streams of custom data a surface reads', () => {
        // Any setting bound to a stream has the instances carry them.
        const erosion = {bind: {level: 'custom1.x' as const}};
        const make = () => [
            new CustomData({custom1: {x: curve(0, 1, 2, 3), w: constant(5)}, custom2: {y: curve(3, 0, 0, 1)}}),
        ];
        expectSameAsCpu({behaviors: make(), erosion});
        expectSameAsCpu({behaviors: make(), erosion}, {frames: 20, delta: 1 / 80});
        expectSameAsCpu({behaviors: [new CustomData({custom2: {}})], erosion});

        const kernels = new KernelRun(system({behaviors: make(), erosion, startLife: constant(1)}));
        kernels.newborns(1).step(30).dispatch();
        const streams = [1.5, 0, 0, 5, 0, curve(3, 0, 0, 1).genValue([], 0.5), 0, 0];
        expectNear(kernels.instance(0).customData, streams, 1e-3);
        // Nobody reads them otherwise.
        expect(new KernelRun(system({behaviors: make()})).newborns(1).dispatch().instance(0)).not.toHaveProperty(
            'customData'
        );
    });

    it('are drawn between the steps as the CPU draws them', () => {
        for (const name of [
            'several together',
            'ColorBySpeed',
            'SizeBySpeed',
            'FrameOverLife at a rate',
            'a size and a colour that dip below 0',
        ]) {
            expectSameAsCpu({behaviors: BEHAVIORS[name]()}, {frames: 20, delta: 1 / 80});
            expectSameAsCpu({behaviors: BEHAVIORS[name](), ...stretched}, {frames: 20, delta: 1 / 80});
        }
    });

    it('draw nothing where a size dips below 0, and a particle mirrored by its start size as one', () => {
        const drawn = (startSize: Vector3Function, frames: number) => {
            const ps = system({startSize, startLife: constant(1), behaviors: [new SizeOverLife(curve(1, 1, -1, 0))]});
            return new KernelRun(ps).newborns(1).step(frames).dispatch().instance(0).size;
        };
        const early = drawn(axes(-2, 1, 1), 12);
        expect([early[0] < -0.5, early[1] > 0.25]).toEqual([true, true]);
        expect(drawn(axes(-2, 1, 1), 48).map(Math.abs)).toEqual([0, 0, 0]);
    });
});

const SAMPLES = 1000;

/** A repeatable random source for what the CPU rolls. */
function generatorOf(seed: number): () => number {
    let i = 0;
    return () => gpuRoll(seed, i++);
}

function withRandom<T>(run: () => T): T {
    const previous = setRandomSource(generatorOf(5));
    try {
        return run();
    } finally {
        setRandomSource(previous);
    }
}

/** Where `shape` starts `count` particles of speed 1 on the CPU, and which way it sends them. */
function startedOnCpu(shape: EmitterShape, count: number, bursting = false): number[][] {
    const particle = new SpriteParticle();
    particle.startSpeed = 1;
    const state = {isBursting: bursting, burstParticleCount: count, burstParticleIndex: 0} as EmissionState;
    return Array.from({length: count}, (_, i) => {
        state.burstParticleIndex = i;
        shape.initialize(particle, state);
        const {position: p, velocity: w} = particle;
        return [p.x, p.y, p.z, w.x, w.y, w.z];
    });
}

/** The same by the emit kernel. */
function startedOnGpu(shape: EmitterShape, count: number, source: Partial<SpawnSource> = {}): number[][] {
    const kernels = new KernelRun(system({shape, startSpeed: constant(1)}), count);
    kernels.newborns(count, source).dispatch();
    return kernels.all().map(({position, velocity}) => [...position, ...velocity]);
}

const {Loop, PingPong, Burst} = EmitterMode;

/** Every stock shape, each way it can be told to start particles. */
const SHAPES: Record<string, () => EmitterShape> = {
    point: () => new PointEmitter(),
    sphere: () => new SphereEmitter({radius: 2, thickness: 0.4, arc: 4}),
    hemisphere: () => new HemisphereEmitter({radius: 2, thickness: 1}),
    circle: () => new CircleEmitter({radius: 2, thickness: 0.5, arc: 3}),
    'circle in steps': () => new CircleEmitter({radius: 2, thickness: 0.5, spread: 0.125}),
    'circle of no thickness told': () => new CircleEmitter({radius: 2, thickness: NaN}),
    cone: () => new ConeEmitter({radius: 1, angle: 0.6, thickness: 0.7}),
    'cone volume': () => new ConeEmitter({radius: 1, angle: 0.6, emitFrom: ConeEmitFrom.Volume, length: 4}),
    donut: () => new DonutEmitter({radius: 3, donutRadius: 0.5, thickness: 0.5}),
    edge: () => new EdgeEmitter({radius: 3}),
    rectangle: () => new RectangleEmitter({width: 4, height: 2, thickness: 0.3}),
    'rectangle of no size': () => new RectangleEmitter({width: 0, height: 0}),
    box: () => new BoxEmitter({width: 1, height: 2, depth: 3}),
    'box shell': () =>
        new BoxEmitter({width: 1, height: 2, depth: 3, emitFrom: BoxEmitFrom.Shell, boxThickness: [0.2, 0.3, 0]}),
    'box edge': () => new BoxEmitter({width: 1, height: 2, depth: 3, emitFrom: BoxEmitFrom.Edge}),
    grid: () => new GridEmitter({width: 4, height: 2, column: 8, row: 5}),
    'grid without cells': () => new GridEmitter({width: 4, height: 2, column: NaN, row: 0}),
    mesh_surface: () => new MeshSurfaceEmitter(CreateBox('surface', {width: 1, height: 2, depth: 3}, scene)),
    'mesh_surface without a mesh': () => new MeshSurfaceEmitter(),
};

describe('shapes in the kernels', () => {
    it('are all here: every type a system can load', () => {
        const types = new Set(Object.values(SHAPES).map((make) => make().type));
        expect(Object.keys(EmitterShapes).filter((type) => !types.has(type))).toEqual([]);
    });

    it.each(Object.keys(SHAPES))('start particles where the CPU does: %s', (name) => {
        const shape = SHAPES[name]() as EmitterShape & {transform?: ShapeTransform};
        const expected = withRandom(() => startedOnCpu(shape, SAMPLES));
        const actual = startedOnGpu(shape, SAMPLES, {burstCount: 0});
        expectSameSpread(actual, expected);
        const reach = shapeReach(shape);
        for (const [x, y, z, ...way] of actual) {
            expect(Math.hypot(x, y, z)).toBeLessThanOrEqual(reach + 1e-4);
            expect(Math.hypot(...way)).toBeCloseTo(1, 4);
        }
        // Not much farther than they get, but for a grid of one cell, whose whole extent counts.
        const farthest = Math.max(...expected.map(([x, y, z]) => Math.hypot(x, y, z)));
        expect(reach).toBeLessThanOrEqual(name === 'grid without cells' ? 2.24 : 1.8 * farthest);
    });

    it('send particles the way that goes with where they start', () => {
        const length = (p: readonly number[]) => Math.hypot(...p);
        /** The way out from the nearest point of a ring around Z, or from the centre. */
        const outwards =
            (ring = 0) =>
            ([x, y, z]: number[]) => {
                const share = ring / Math.max(Math.hypot(x, y), 1e-9);
                const out = [x - x * share, y - y * share, z];
                return out.map((part) => part / length(out));
            };
        /** The way along the side of a cone of radius 1 through the point: steeper, the nearer its axis. */
        const alongCone = ([x, y, z]: number[]) => {
            const slope = Math.tan(0.6);
            const widened = 1 + slope * z;
            const way = [(slope * x) / widened, (slope * y) / widened, 1];
            return way.map((part) => part / length(way));
        };
        const ways: Record<string, (place: number[]) => number[]> = {
            sphere: outwards(),
            hemisphere: outwards(),
            circle: outwards(),
            'circle in steps': outwards(),
            donut: outwards(3),
            cone: alongCone,
            'cone volume': alongCone,
        };
        for (const [name, wayAt] of Object.entries(ways)) {
            const shape = SHAPES[name]();
            const onCpu = withRandom(() => startedOnCpu(shape, 100));
            for (const row of [...onCpu, ...startedOnGpu(shape, 100, {burstCount: 0})]) {
                const place = row.slice(0, 3);
                // Too close to where every way is out, 32-bit floats tell none.
                if (name.startsWith('cone') || length(place) > 0.02) {
                    expectNear(row.slice(3), wayAt(place), 2e-3);
                }
            }
        }
    });

    it('are moved, turned and scaled by their transform', () => {
        const transform = new ShapeTransform(v(3, -1, 2), new Quaternion(0.5, 0.5, -0.5, 0.5), v(1, 2, -0.5));
        for (const name of ['cone', 'point', 'box', 'mesh_surface', 'mesh_surface without a mesh']) {
            const shape = SHAPES[name]() as EmitterShape & {transform?: ShapeTransform};
            shape.transform = transform;
            const expected = withRandom(() => startedOnCpu(shape, SAMPLES));
            const actual = startedOnGpu(shape, SAMPLES);
            expectSameSpread(actual, expected);
            const reach = shapeReach(shape);
            for (const [x, y, z] of actual) {
                expect(Math.hypot(x, y, z)).toBeLessThanOrEqual(reach + 1e-4);
            }
        }
    });

    it.each([
        ['circle', () => new CircleEmitter({radius: 2, thickness: 0, mode: Burst})],
        ['circle in steps', () => new CircleEmitter({radius: 2, thickness: 0, mode: Burst, spread: 0.25})],
        ['edge', () => new EdgeEmitter({radius: 2, mode: Burst})],
        ['cone', () => new ConeEmitter({radius: 2, angle: 0.4, thickness: 0, mode: Burst})],
        ['rectangle', () => new RectangleEmitter({width: 4, height: 2, thickness: 0, mode: Burst})],
    ])('spread a burst evenly along the arc, as the CPU does: %s', (_name, make) => {
        const expected = startedOnCpu(make(), 12, true);
        startedOnGpu(make(), 12).forEach((row, i) => expectNear(row, expected[i], 1e-5));
    });

    it.each([
        ['donut', () => new DonutEmitter({radius: 2, donutRadius: 0.5, mode: Burst})],
        ['cone volume', () => new ConeEmitter({radius: 2, angle: 0.4, emitFrom: ConeEmitFrom.Volume, mode: Burst})],
        ['sphere', () => new SphereEmitter({radius: 2, mode: Burst})],
        ['hemisphere', () => new HemisphereEmitter({radius: 2, mode: Burst})],
    ])('spread a burst evenly around the axis, whatever else is rolled: %s', (_name, make) => {
        const around = (rows: number[][]) => rows.map(([x, y]) => [x / Math.hypot(x, y), y / Math.hypot(x, y)]);
        const expected = around(startedOnCpu(make(), 12, true));
        expect(new Set(expected.map((row) => row.map((x) => x.toFixed(3)).join())).size).toBe(12);
        around(startedOnGpu(make(), 12)).forEach((row, i) => expectNear(row, expected[i], 1e-4));
    });

    it('start particles that are not a burst’s anywhere, on a shape that spreads bursts', () => {
        const shape = new EdgeEmitter({radius: 1, mode: Burst});
        const places = startedOnGpu(shape, 200, {burstCount: 0}).map(([x]) => x);
        expect(new Set(places.map((x) => x.toFixed(3))).size).toBeGreaterThan(150);
        expect(Math.min(...places)).toBeLessThan(-0.9);
        expect(Math.max(...places)).toBeGreaterThan(0.9);
    });

    it.each([Loop, PingPong])('start all the particles of a step where the sweep is (mode %s)', (mode) => {
        const shape = new CircleEmitter({radius: 2, thickness: 0, mode, speed: constant(0.7)});
        const ps = system({shape});
        for (let i = 0; i < 100; i++) {
            shape.update(ps, 1 / 60);
        }
        const [expected] = startedOnCpu(shape, 1);
        expect(expected[1]).not.toBeCloseTo(0, 1);
        for (const row of startedOnGpu(shape, 5)) {
            expectNear(row, expected, 1e-5);
        }
    });

    it('fill a grid cell by cell, a spawn going on where the last one stopped', () => {
        const make = () => new GridEmitter({width: 4, height: 2, column: 4, row: 3, sampling: GridSampling.Sequential});
        const kernels = new KernelRun(system({shape: make()}));
        kernels.newborns(7).newborns(0).newborns(8).dispatch();
        const expected = startedOnCpu(make(), 15);
        kernels.all().forEach(({position}, i) => expectNear(position, expected[i].slice(0, 3), 1e-5));
    });

    it('start particles on every triangle of a mesh by its area, moving out of its front', () => {
        const surface = CreateBox('surface', {width: 1, height: 2, depth: 3}, scene);
        const sides = new Map<string, number>();
        for (const [x, y, z, ...way] of startedOnGpu(new MeshSurfaceEmitter(surface), SAMPLES)) {
            const side = [x / 0.5, y, z / 1.5].map((at, axis) => (Math.abs(way[axis]) > 0.5 ? Math.round(at) : 0));
            // Without the sign of a 0.
            expect(side).toEqual(way.map((x) => Math.round(x) + 0));
            sides.set(side.join(), (sides.get(side.join()) ?? 0) + 1);
        }
        expect(sides.size).toBe(6);
        // 6 of the 22 units of area.
        expect((sides.get('1,0,0') ?? 0) / SAMPLES).toBeCloseTo(6 / 22, 1);
        expect((sides.get('0,0,1') ?? 0) / SAMPLES).toBeCloseTo(2 / 22, 1);
    });

    it('take the size they have when a particle starts, whatever they were written with', () => {
        const shape = new CircleEmitter({radius: 1, thickness: 0});
        const kernels = new KernelRun(system({shape}));
        shape.radius = 5;
        kernels.newborns(4).dispatch();
        for (const {position} of kernels.all()) {
            expect(Math.hypot(...position)).toBeCloseTo(5, 4);
        }
        // Less than nothing is nothing.
        shape.radius = -5;
        kernels.newborns(4).dispatch();
        for (const {position} of kernels.all().slice(4)) {
            expect(Math.hypot(...position)).toBeCloseTo(0, 6);
        }
    });

    it('reach as far as they can start a particle, a cone without an end from its base', () => {
        for (const length of [NaN, Infinity, -3]) {
            const cone = new ConeEmitter({radius: 2, angle: 0.3, length, emitFrom: ConeEmitFrom.Volume});
            expect(shapeReach(cone)).toBeCloseTo(shapeReach(new ConeEmitter({radius: 2, angle: 0.3})), 5);
        }
        // The shape holds its angle within a quarter turn: one given in degrees is as wide as it gets.
        const opened = (angle: number) => new ConeEmitter({radius: 1, angle, length: 5, emitFrom: ConeEmitFrom.Volume});
        for (const angle of [6, 30, 45]) {
            expect(shapeReach(opened(angle))).toBeCloseTo(shapeReach(opened(Math.PI / 2)), 5);
        }
        expect(shapeReach(opened(-1))).toBeCloseTo(6, 5);
    });

    it('start particles at the base of a cone whose length is not a number, as the CPU does', () => {
        const shape = () => new ConeEmitter({radius: 0, angle: 0.4, emitFrom: ConeEmitFrom.Volume, length: NaN});
        for (const rows of [startedOnCpu(shape(), 20), startedOnGpu(shape(), 20)]) {
            rows.forEach((row) => expectNear(row.slice(0, 3), [0, 0, 0], 1e-6));
        }
    });

    it('stay on the CPU when they are not stock', () => {
        class Spiral extends CircleEmitter {}
        const {builder} = programOf(system({shape: new Spiral()}));
        expect(builder.unsupported).toEqual(['an emitter shape of its own kind (circle)']);
        expect(builder.current()).toBe(true);
        const custom = new PointEmitter();
        expect(shapeReach(Object.assign(Object.create(custom) as PointEmitter, {type: 'other'}))).toBe(0);
    });
});

/** Runs the emit kernel of a system and gives a field of every newborn. */
function newborn(field: string, parameters: Parameters, count = SAMPLES): number[][] {
    const kernels = new KernelRun(system(parameters), count);
    return kernels
        .newborns(count)
        .dispatch()
        .all()
        .map((particle) => particle[field]);
}

/** What the CPU's particles have for `read` once a burst of `count` has spawned. */
function spawned(read: (particle: Particle) => number[], parameters: Parameters): number[][] {
    const burst = {time: 0, count: constant(SAMPLES), cycle: 1, interval: 0, probability: 1};
    const ps = system({...parameters, emissionBursts: [burst]});
    const renderer = new BatchedRenderer('cpu', scene);
    renderer.addSystem(ps);
    withRandom(() => renderer.update(1 / 60));
    expect(ps.particleNum).toBe(SAMPLES);
    const values = ps.particles.slice(0, SAMPLES).map(read);
    renderer.dispose();
    return values;
}

const vector3 = ({x, y, z}: {x: number; y: number; z: number}) => [x, y, z];
const vector4 = ({x, y, z, w}: {x: number; y: number; z: number; w: number}) => [x, y, z, w];

describe('start values in the kernels', () => {
    it.each<[string, Parameters, string, (particle: Particle) => number[]]>([
        ['startSpeed', {startSpeed: new IntervalValue(1, 5)}, 'velocity', (p) => vector3(p.velocity)],
        ['startSize', {startSize: new IntervalValue(0.2, 1)}, 'startSize', (p) => vector3(p.startSize)],
        [
            'startSize per axis',
            {startSize: new Vector3Function(new IntervalValue(0.2, 1), new IntervalValue(1, 2), constant(3))},
            'startSize',
            (p) => vector3(p.startSize),
        ],
        [
            'startRotation',
            {startRotation: new IntervalValue(-1, 2)},
            'rotation',
            (p) => [(p as SpriteParticle).rotation as number],
        ],
        ['startTileIndex', {startTileIndex: new IntervalValue(0, 8)}, 'tile', (p) => [p.uvTile]],
        [
            'startColor between two colours',
            {startColor: new ColorRange(new Vector4(1, 0, 0, 1), new Vector4(0, 1, 0.5, 0.2))},
            'startColor',
            (p) => vector4(p.startColor),
        ],
        [
            'startColor of a random colour',
            {startColor: new RandomColor(new Vector4(1, 0, 0, 1), new Vector4(0, 1, 0.5, 0.2))},
            'startColor',
            (p) => vector4(p.startColor),
        ],
        [
            'startColor between gradients',
            {startColor: new RandomColorBetweenGradient(ramp(1), ramp(0.25))},
            'startColor',
            (p) => vector4(p.startColor),
        ],
        [
            'startSpeed between curves',
            {startSpeed: new RandomBetweenCurves(curve(1, 0, 0, 0), curve(4, 0, 0, 0))},
            'velocity',
            (p) => vector3(p.velocity),
        ],
        [
            'a random turn',
            {...mesh, startRotation: new RandomQuatGenerator() as never},
            'turn',
            (p) => vector4((p as SpriteParticle).rotation as Quaternion).map(Math.abs),
        ],
        [
            'a random turn of a billboard',
            {startRotation: new RandomQuatGenerator() as never},
            'rotation',
            (p) => [Math.abs((p as SpriteParticle).rotation as number)],
        ],
    ])('are rolled over the range the CPU rolls them over: %s', (_name, parameters, field, read) => {
        let actual = newborn(field, parameters);
        if (field === 'turn' || parameters.startRotation instanceof RandomQuatGenerator) {
            // A turn and its negative are one turn.
            actual = actual.map((row) => row.map(Math.abs));
        }
        expectSameSpread(actual, spawned(read, parameters));
    });

    it('are each rolled for themselves', () => {
        const parameters: Parameters = {
            startLife: new IntervalValue(1, 3),
            startSpeed: new IntervalValue(1, 5),
            startSize: new IntervalValue(0.2, 1),
            startColor: new ColorRange(new Vector4(1, 0, 0, 1), new Vector4(0, 1, 0.5, 0.2)),
            startRotation: new IntervalValue(-1, 2),
            startTileIndex: new IntervalValue(0, 8),
            // All one way, so that the velocity tells the speed.
            shape: new ConeEmitter({radius: 0, angle: 0}),
        };
        const kernels = new KernelRun(system(parameters), SAMPLES);
        const actual = kernels
            .newborns(SAMPLES)
            .dispatch()
            .all()
            .map(({life, velocity, startSize, startColor, rotation, tile}) =>
                [life[0] / 60, velocity, startSize, startColor, rotation, tile].flat()
            );
        const expected = spawned(
            (p) => [
                p.life,
                ...vector3(p.velocity),
                ...vector3(p.startSize),
                ...vector4(p.startColor),
                (p as SpriteParticle).rotation as number,
                p.uvTile,
            ],
            parameters
        );
        expectSameSpread(actual, expected);
    });

    it('mirror a particle along each axis by a roll of its own', () => {
        const kernels = new KernelRun(system({flip: {x: 0.5, y: 0.5}, startSize: constant(1)}), SAMPLES);
        kernels.newborns(SAMPLES).dispatch();
        const kinds = new Map<string, number>();
        const drawn = kernels.all().map((_, slot) => kernels.instance(slot).size);
        drawn.forEach(([x, y]) => kinds.set(`${x},${y}`, (kinds.get(`${x},${y}`) ?? 0) + 1));
        expect([...kinds.keys()].sort()).toEqual(['-1,-1', '-1,1', '1,-1', '1,1']);
        for (const count of kinds.values()) {
            expect(count / SAMPLES).toBeCloseTo(0.25, 1);
        }
    });

    it('are read where the emission is in its cycle', () => {
        const parameters = {
            startLife: curve(1, 1, 2, 2),
            startSpeed: curve(1, 2, 3, 4),
            startSize: new Vector3Function(curve(0.1, 0.2, 0.3, 0.4), constant(1), constant(2)),
            startColor: ramp(),
            startRotation: curve(0, 1, 2, 3),
            startTileIndex: curve(2, 3, 4, 5) as never,
        };
        const kernels = new KernelRun(system(parameters));
        kernels.newborns(1, {timeRatio: 0.5}).dispatch();
        const {life, velocity, startSize, startColor, rotation, tile} = kernels.particle(0);
        // Of 1.5 seconds.
        expect(life[0]).toBeCloseTo(90, 0);
        expect(Math.hypot(...velocity)).toBeCloseTo(2.5, 4);
        expectNear(startSize, [0.25, 1, 2], 1e-5);
        expectNear(startColor, vector4(ramp().genColor([], new Vector4(), 0.5)), 1e-5);
        expect(rotation[0]).toBeCloseTo(1.5, 4);
        // The tile is read at the start of its curve, as on the CPU.
        expect(tile[0]).toBeCloseTo(2, 5);
    });

    it.each<[string, Parameters]>([
        ['angles', {startRotation: new EulerGenerator(constant(0.4), constant(1), constant(-0.6), 'ZYX') as never}],
        ['angles, X first', {startRotation: new EulerGenerator(constant(0.4), constant(1), constant(-0.6)) as never}],
        ['an axis', {startRotation: new AxisAngleGenerator(v(1, 1, 0), constant(1.2)) as never}],
        ['an axis partly along Z', {startRotation: new AxisAngleGenerator(v(1, 1, 2), constant(1.2)) as never}],
        ['the way it is sent', {alignToDirection: true}],
        ['the way it is sent, in the world', {alignToDirection: true, renderAlignment: 'world'}],
        ['the way it is sent, along Z', {alignToDirection: true, shape: new ConeEmitter({radius: 1, angle: 0})}],
        ['nowhere, without a speed', {alignToDirection: true, startSpeed: constant(0)}],
    ])('turn a particle as on the CPU: %s', (_name, parameters) => {
        if (parameters.shape instanceof ConeEmitter) {
            // One place for every particle.
            parameters = {...parameters, shape: new ConeEmitter({radius: 0, angle: 0})};
        }
        for (const worldSpace of [false, true]) {
            expectSameAsCpu({...parameters, worldSpace}, {frames: 2});
            expectSameAsCpu({...parameters, ...mesh, worldSpace}, {frames: 2});
        }
    });

    it.each<[string, Parameters, string]>([
        ['startLife', {startLife: new (class extends ConstantValue {})(1)}, 'startLife'],
        ['startSpeed', {startSpeed: new (class extends IntervalValue {})(1, 2)}, 'startSpeed'],
        ['startSize', {startSize: new (class extends PiecewiseBezier {})()}, 'startSize'],
        [
            'an axis of startSize',
            {startSize: new Vector3Function(constant(1), new (class extends ConstantValue {})(1), constant(1))},
            'startSize',
        ],
        [
            'curves of their own kind',
            {startSpeed: new RandomBetweenCurves(curve(0, 0, 0, 0), new (class extends PiecewiseBezier {})())},
            'startSpeed',
        ],
        ['startColor', {startColor: new (class extends ConstantColor {})(new Vector4())}, 'startColor'],
        ['startTileIndex', {startTileIndex: new (class extends ConstantValue {})(1)}, 'startTileIndex'],
        ['startRotation', {startRotation: new (class extends ConstantValue {})(1)}, 'startRotation'],
        [
            'an angle of startRotation',
            {
                ...mesh,
                startRotation: new AxisAngleGenerator(v(1, 0, 0), new (class extends ConstantValue {})(1)) as never,
            },
            'startRotation',
        ],
        ['a turn', {startRotation: new (class extends RandomQuatGenerator {})() as never}, 'startRotation'],
    ])('stay on the CPU when their generator is not a stock one: %s', (_name, parameters, field) => {
        const {builder} = programOf(system(parameters));
        expect(builder.unsupported).toEqual([`${field}: a generator of its own kind`]);
        expect(builder.current()).toBe(true);
    });

    it('turn a mesh only by a rotation order there is', () => {
        const startRotation = new EulerGenerator(constant(1), constant(1), constant(1));
        const ps = system({...mesh, startRotation: startRotation as never});
        const {builder} = programOf(ps);
        expect(builder.unsupported).toEqual([]);
        startRotation.euler.order = 'XYX' as never;
        expect(builder.current()).toBe(false);
        expect(programOf(ps).builder.unsupported).toEqual(['startRotation: the rotation order XYX']);
        // A billboard only turns about Z, in any order.
        ps.renderMode = RenderMode.BillBoard;
        expect(programOf(ps).builder.unsupported).toEqual([]);
    });
});

/** Runs `behavior` on `count` particles for `steps` steps, and gives them. */
function simulated(behavior: Behavior, parameters: Parameters, count: number, steps: number) {
    const kernels = new KernelRun(system({...parameters, behaviors: [behavior]}), count);
    return kernels.newborns(count).step(steps).dispatch();
}

describe('random behaviors in the kernels', () => {
    it('make one choice for all the places a generator is used in, as its memory on the CPU does', () => {
        const shared = new IntervalValue(1, 3);
        const own = () => new IntervalValue(1, 3);
        const velocities = (...strengths: IntervalValue[]) => {
            const [x, y, z] = strengths;
            const behaviors = [
                new ApplyForce(v(60, 0, 0), x),
                new ForceOverLife(constant(0), y, constant(0)),
                new ApplyForce(v(0, 0, 60), z),
            ];
            const kernels = new KernelRun(system({behaviors, startSpeed: constant(0)}), 50);
            return kernels.newborns(50).step().dispatch().all();
        };
        for (const {velocity} of velocities(shared, shared, shared)) {
            expect(velocity[1] * 60).toBeCloseTo(velocity[0], 3);
            expect(velocity[2]).toBeCloseTo(velocity[0], 5);
        }
        const apart = velocities(own(), own(), own()).filter(({velocity: [x, , z]}) => Math.abs(x - z) > 0.01);
        expect(apart.length).toBeGreaterThan(40);
    });

    it('make one for the axes of a start value that share a generator, and others for the rest', () => {
        const [shared, own] = [new IntervalValue(1, 3), new IntervalValue(1, 3)];
        const startSize = new Vector3Function(shared, own, shared);
        const rows = newborn('startSize', {startSize}, 60);
        for (const [x, , z] of rows) {
            expect(z).toBe(x);
        }
        expect(rows.filter(([x, y]) => Math.abs(x - y) > 0.01).length).toBeGreaterThan(50);
        const spun = new EulerGenerator(shared, shared, own);
        const kernels = new KernelRun(system({...mesh, startRotation: spun}), 1);
        expect(kernels.program.builder.current()).toBe(true);
        spun.angleY = own;
        expect(kernels.program.builder.current()).toBe(false);
    });

    it('keep the choices of the living when the kernels are written anew', () => {
        const rolls = new RollBook();
        const [first, second] = [new IntervalValue(0, 1), new IntervalValue(0, 1)];
        const numbers = (...behaviors: Behavior[]) => {
            const ps = system({behaviors});
            const {builder} = buildSimulationProgram(
                ps,
                spawnSource(ps),
                instanceLayoutOf(ps.getRendererSettings()),
                rolls
            );
            const upload = new WordWriter();
            builder.frameBlock.appendTo(upload);
            return new Set(upload.u32.subarray(0, upload.length));
        };
        const force = (generator: IntervalValue) => new ApplyForce(v(1, 0, 0), generator);
        const [kept] = [rolls.of(first, ''), rolls.of(second, '')];
        expect(numbers(force(first)).has(kept)).toBe(true);
        expect(numbers(force(second), force(first)).has(kept)).toBe(true);
        expect(numbers(force(second)).has(kept)).toBe(false);
    });

    it('roll a generator once for each particle', () => {
        const force = new ApplyForce(v(0, 60, 0), new IntervalValue(1, 3));
        const kernels = simulated(force, {startSpeed: constant(0)}, 400, 4);
        const pushes = kernels.all().map(({velocity}) => velocity[1] / 4);
        expect(Math.min(...pushes)).toBeGreaterThanOrEqual(1);
        expect(Math.max(...pushes)).toBeLessThanOrEqual(3.0001);
        const [mean, deviation] = spread(pushes);
        expect(mean).toBeCloseTo(2, 0);
        expect(deviation).toBeCloseTo(2 / Math.sqrt(12), 1);
    });

    it('roll it anew each step where the behavior does', () => {
        const force = new ForceOverLife(new IntervalValue(-60, 60), constant(0), constant(0), 'world', true);
        const deviationAfter = (steps: number, behavior = force) =>
            spread(
                simulated(behavior, {startSpeed: constant(0)}, 400, steps)
                    .all()
                    .map(({velocity}) => velocity[0])
            )[1];
        const once = new ForceOverLife(new IntervalValue(-60, 60), constant(0), constant(0));
        // A random walk against a push that is kept up.
        expect(deviationAfter(16) / deviationAfter(1)).toBeCloseTo(4, 0);
        expect(deviationAfter(16, once) / deviationAfter(1, once)).toBeCloseTo(16, 3);
    });

    it('roll the axes of a force apart, one between curves too', () => {
        const force = new ForceOverLife(
            new IntervalValue(-60, 60),
            new IntervalValue(-60, 60),
            new RandomBetweenCurves(curve(0, 0, 0, 0), curve(60, 60, 60, 60))
        );
        const rows = simulated(force, {startSpeed: constant(0)}, 400, 1)
            .all()
            .map(({velocity}) => velocity);
        const [, deviation] = spread(rows.map(([x]) => x));
        const [together] = spread(rows.map(([x, y]) => x * y));
        expect(Math.abs(together / deviation ** 2)).toBeLessThan(0.15);
        expect(Math.min(...rows.map((row) => row[2]))).toBeGreaterThanOrEqual(0);
        expect(spread(rows.map((row) => row[2]))[0]).toBeCloseTo(0.5, 1);
    });

    it.each<[string, () => unknown, boolean]>([
        ['between two colours', () => new ColorRange(new Vector4(0, 0, 0, 1), new Vector4(1, 1, 1, 1)), true],
        ['between gradients', () => new RandomColorBetweenGradient(ramp(0), ramp(1)), true],
        ['a random colour, drawn anew', () => new RandomColor(new Vector4(0, 0, 0, 1), new Vector4(1, 1, 1, 1)), false],
    ])('colour the particles %s', (_name, make, keeps) => {
        const startColor = new ConstantColor(new Vector4(1, 1, 1, 1));
        const kernels = new KernelRun(
            system({startColor, behaviors: [new ColorOverLife(make() as never)], startLife: constant(1000)}),
            300
        );
        const reds = () => kernels.all().map((_, i) => kernels.instance(i).color[0]);
        kernels.newborns(300).step(1).dispatch();
        const first = reds();
        const [mean, deviation] = spread(first);
        expect(mean).toBeCloseTo(0.5, 1);
        expect(deviation).toBeCloseTo(1 / Math.sqrt(12), 1);
        kernels.step(1).dispatch();
        const moved = Math.max(...reds().map((red, i) => Math.abs(red - first[i])));
        if (keeps) {
            expect(moved).toBeLessThan(1e-3);
        } else {
            expect(moved).toBeGreaterThan(0.5);
        }
    });

    it('tilt the way a particle is sent by the angle told', () => {
        const angles = simulated(
            new ChangeEmitDirection(new IntervalValue(0.2, 0.5)),
            {shape: new ConeEmitter({radius: 0, angle: 0}), startSpeed: constant(3)},
            500,
            0
        )
            .all()
            .map(({velocity: [x, y, z]}) => {
                expect(Math.hypot(x, y, z)).toBeCloseTo(3, 4);
                return [Math.acos(z / 3), Math.atan2(y, x)];
            });
        expect(Math.min(...angles.map(([tilt]) => tilt))).toBeGreaterThan(0.199);
        expect(Math.max(...angles.map(([tilt]) => tilt))).toBeLessThan(0.501);
        // To every side alike.
        expect(spread(angles.map(([, side]) => side))[1]).toBeCloseTo(Math.PI / Math.sqrt(3), 0);
        // A particle at rest is sent nowhere.
        const still = simulated(new ChangeEmitDirection(constant(1)), {startSpeed: constant(0)}, 4, 0);
        expect(still.all().map(({velocity}) => Math.hypot(...velocity))).toEqual([0, 0, 0, 0]);
    });

    it('randomize the way a particle is sent as the CPU does', () => {
        const parameters = {shape: new ConeEmitter({radius: 0, angle: 0}), startSpeed: constant(3)};
        for (const amount of [0, 0.4, 1, 7]) {
            const behavior = new RandomizeDirection(amount);
            const actual = simulated(behavior, parameters, SAMPLES, 0).all();
            actual.forEach(({velocity}) => expect(Math.hypot(...velocity)).toBeCloseTo(3, 4));
            const expected = spawned((p) => vector3(p.velocity), {...parameters, behaviors: [behavior]});
            expectSameSpread(
                actual.map(({velocity}) => velocity),
                expected
            );
        }
    });

    it.each<[string, () => Noise, Parameters]>([
        ['moves and turns', () => new Noise(constant(1.5), constant(2), constant(1), constant(0.5), constant(0.3)), {}],
        [
            'read through a curve',
            () => new Noise(constant(1.5), constant(2), constant(1), constant(0.5), constant(0), curve(0, 0, 1, 1)),
            {},
        ],
        ['only turns', () => new Noise(constant(1.5), constant(2), constant(0), constant(0.5)), {}],
        ['on a mesh', () => new Noise(constant(1.5), constant(2), constant(1), constant(0.5)), mesh],
        ['only turns a mesh', () => new Noise(constant(1.5), constant(2), constant(0), constant(0.5)), mesh],
    ])('jitter the particles with noise as the CPU does: %s', (_name, make, parameters) => {
        const shape = new CircleEmitter({radius: 0, mode: Burst});
        const settings = {...parameters, shape, startSpeed: constant(0), startLife: constant(5)};
        const count = 300;
        const behavior = make();
        const kernels = new KernelRun(system({...settings, behaviors: [behavior]}), count);
        kernels.newborns(count);
        const burst = {time: 0, count: constant(count), cycle: 1, interval: 0, probability: 1};
        const ps = system({...settings, behaviors: [make()], emissionBursts: [burst]});
        const renderer = new BatchedRenderer('cpu', scene);
        renderer.addSystem(ps);
        withRandom(() => {
            for (let i = 0; i < 24; i++) {
                renderer.update(1 / 60);
                behavior.frameUpdate(1 / 60);
                kernels.step();
            }
        });
        kernels.dispatch();
        const turns = parameters.renderMode === RenderMode.Mesh;
        const read = (kind: 'position' | 'rotation') =>
            ps.particles.slice(0, count).map((particle) => {
                if (kind === 'position') {
                    return vector3(particle.position);
                }
                const {rotation} = particle as SpriteParticle;
                return typeof rotation === 'number' ? [rotation] : vector4(rotation as Quaternion);
            });
        for (const [field, expected] of [
            ['position', read('position')],
            [turns ? 'turn' : 'rotation', read('rotation')],
        ] as const) {
            const actual = kernels.all().map((particle) => particle[field]);
            for (let i = 0; i < expected[0].length; i++) {
                const [mean, deviation] = spread(expected.map((row) => row[i]));
                const [sampledMean, sampledDeviation] = spread(actual.map((row) => row[i]));
                expect(Math.abs(sampledMean - mean)).toBeLessThan(0.3 * deviation + 1e-6);
                expect(Math.abs(sampledDeviation - deviation)).toBeLessThan(0.25 * deviation + 1e-6);
            }
        }
        renderer.dispose();
    });

    it('play a random flipbook, a frame kept as long as the rate says', () => {
        const flipbook = new FrameOverLife(constant(10), {fps: 20, frameCount: 4, random: true});
        const kernels = new KernelRun(system({behaviors: [flipbook]}), 40);
        kernels.newborns(40);
        const seen = new Set<number>();
        const shown: number[][] = [];
        for (let i = 0; i < 12; i++) {
            kernels.step().dispatch();
            shown.push(kernels.all().map((_, slot) => kernels.instance(slot).uvTile[0]));
            shown[i].forEach((tile) => seen.add(tile));
        }
        expect([...seen].sort()).toEqual([10, 11, 12, 13]);
        // Three steps a frame: the particle's frame is counted from its age, 1 after its first step.
        expect(shown[2]).toEqual(shown[3]);
        expect(shown[2]).toEqual(shown[4]);
        expect(shown[2]).not.toEqual(shown[5]);
    });

    it('give each particle a row of the sheet of its own', () => {
        const flipbook = new FrameOverLife(constant(1), {rowLength: 8, rowCount: 3, randomRow: true});
        const kernels = simulated(flipbook, {}, 60, 1);
        const tiles = kernels.all().map((_, slot) => kernels.instance(slot).uvTile[0]);
        expect([...new Set(tiles)].sort((a, b) => a - b)).toEqual([1, 9, 17]);
    });

    it('turn a mesh at a random rate of its own', () => {
        const spin = new Rotation3DOverLife(new RandomQuatGenerator());
        const kernels = simulated(spin, {...mesh, startRotation: constant(0)}, 20, 1);
        const first = kernels.all().map(({turn}) => turn);
        expect(new Set(first.map((turn) => turn.map((x) => x.toFixed(3)).join())).size).toBe(20);
        kernels.step().dispatch();
        kernels.all().forEach(({turn}, i) => {
            // The same turn again.
            const [x, y, z, w] = first[i];
            const twice = vector4(new Quaternion(x, y, z, w).multiply(new Quaternion(x, y, z, w)));
            expectNear(turn, twice, 1e-4);
        });
    });
});

/** An example of every stock behavior, by its type. */
const STOCK: Record<string, () => Behavior> = {
    ApplyCollision: () =>
        new ApplyCollision(undefined, 1, {planes: [{position: v(0, 0, 0), normal: v(0, 1, 0)}], lifetimeLoss: 0.1}),
    ApplyForce: () => new ApplyForce(v(0, 1, 0), constant(1)),
    ApplySequences: () => new ApplySequences(0.1),
    ChangeEmitDirection: () => new ChangeEmitDirection(constant(1)),
    ColorBySpeed: () => new ColorBySpeed(ramp(), new IntervalValue(0, 1)),
    ColorOverLength: () => new ColorOverLength(ramp()),
    ColorOverLife: () => new ColorOverLife(ramp()),
    CustomData: () => new CustomData({custom1: {x: constant(1)}}),
    EmitSubParticleSystem: () => new EmitSubParticleSystem(undefined as never, true, undefined),
    ForceOverLife: () => new ForceOverLife(constant(1), constant(1), constant(1)),
    FrameOverLife: () => new FrameOverLife(curve(0, 1, 2, 3)),
    GravityForce: () => new GravityForce(v(0, 0, 0), 1),
    InheritVelocity: () => new InheritVelocity(constant(1)),
    LimitSpeedOverLife: () => new LimitSpeedOverLife(constant(1), 0.5),
    Noise: () => new Noise(constant(1), constant(1)),
    OrbitOverLife: () => new OrbitOverLife(constant(1)),
    RandomizeDirection: () => new RandomizeDirection(0.5),
    Rotation3DOverLife: () => new Rotation3DOverLife(new AxisAngleGenerator(v(0, 1, 0), constant(1))),
    RotationBySpeed: () => new RotationBySpeed(constant(1), new IntervalValue(0, 1)),
    RotationOverLife: () => new RotationOverLife(constant(1)),
    SizeBySpeed: () => new SizeBySpeed(curve(0, 1, 2, 3), new IntervalValue(0, 1)),
    SizeOverLife: () => new SizeOverLife(curve(0, 1, 2, 3)),
    SpeedOverLife: () => new SpeedOverLife(curve(0, 1, 2, 3)),
    TurbulenceField: () => new TurbulenceField(v(1, 1, 1), 1, v(1, 1, 1), v(1, 1, 1)),
    VelocityOverLife: () => new VelocityOverLife(constant(1), constant(1), constant(1)),
    WidthOverLength: () => new WidthOverLength(curve(0, 1, 2, 3)),
};

describe('what keeps a behavior on the CPU', () => {
    afterEach(() => setPhysicsResolver(undefined));

    const reasons = (...behaviors: Behavior[]) => programOf(system({behaviors})).builder.unsupported;

    it('is not that it is a stock one, but for sequences', () => {
        expect(Object.keys(BehaviorTypes).filter((type) => !(type in STOCK))).toEqual([]);
        for (const [type, make] of Object.entries(STOCK)) {
            expect([type, make().type]).toEqual([type, type]);
            expect([type, ...reasons(make())]).toEqual(type === 'ApplySequences' ? [type, 'ApplySequences'] : [type]);
        }
    });

    it('is code of its own: a subclass, a method on the instance, or a type of its own', () => {
        class Stronger extends ApplyForce {}
        const patched = new ApplyForce(v(0, 1, 0), constant(1));
        patched.update = () => {};
        const custom: Behavior = {
            type: 'Wiggle',
            initialize() {},
            update() {},
            frameUpdate() {},
            reset() {},
            toJSON: () => ({type: 'Wiggle'}),
            clone: () => custom,
        };
        expect(reasons(new Stronger(v(0, 1, 0), constant(1)))).toEqual(['a behavior of its own kind (ApplyForce)']);
        expect(reasons(patched, custom)).toEqual([
            'a behavior of its own kind (ApplyForce)',
            'a behavior of its own kind (Wiggle)',
        ]);
    });

    it('is a sub emitter with a target', () => {
        const child = system({onlyUsedByOther: true, worldSpace: true});
        const sub = new EmitSubParticleSystem(undefined as never, true, child.emitter);
        const {builder} = programOf(system({behaviors: [sub]}));
        expect(builder.unsupported).toEqual([
            'EmitSubParticleSystem: its sub emitters follow the particles on the CPU',
        ]);
        // One that emits into nothing keeps nothing on the CPU, until it gets a target.
        sub.subParticleSystem = undefined;
        const without = programOf(system({behaviors: [sub]})).builder;
        expect(without.unsupported).toEqual([]);
        expect(without.current()).toBe(true);
        sub.subParticleSystem = child.emitter;
        expect(without.current()).toBe(false);
    });

    it('is a physics resolver, of the behavior or of the page, unless it has planes to hit instead', () => {
        const resolver = {resolve: () => false} as never;
        const collision = new ApplyCollision(undefined, 1);
        const {builder} = programOf(system({behaviors: [collision]}));
        expect(builder.unsupported).toEqual([]);
        expect(builder.current()).toBe(true);
        setPhysicsResolver(resolver);
        expect(builder.current()).toBe(false);
        expect(reasons(collision)).toEqual(['ApplyCollision with a physics resolver']);
        expect(reasons(STOCK.ApplyCollision())).toEqual([]);
        setPhysicsResolver(undefined);
        expect(reasons(new ApplyCollision(resolver, 1))).toEqual(['ApplyCollision with a physics resolver']);
    });

    it('is a generator of its own kind, each reason told once', () => {
        class MyCurve extends PiecewiseBezier {}
        class MyGradient extends Gradient {}
        class MyVector extends Vector3Function {}
        class MyTurn extends AxisAngleGenerator {}
        const own = new MyCurve();
        const gradient = new MyGradient();
        expect(reasons(new SizeOverLife(own))).toEqual(['a value generator of its own kind (MyCurve)']);
        expect(reasons(new ForceOverLife(own, own, own), new SpeedOverLife(own))).toEqual([
            'a value generator of its own kind (MyCurve)',
        ]);
        expect(reasons(new SizeOverLife(new Vector3Function(constant(1), own, constant(1))))).toEqual([
            'a value generator of its own kind (MyCurve)',
        ]);
        expect(reasons(new RotationOverLife(new RandomBetweenCurves(curve(0, 0, 0, 0), own)))).toEqual([
            'a value generator of its own kind (RandomBetweenCurves)',
        ]);
        expect(reasons(new SizeOverLife(new MyVector(constant(1), constant(1), constant(1))))).toEqual([
            'a vector generator of its own kind (MyVector)',
        ]);
        expect(reasons(new ColorOverLife(gradient))).toEqual(['a colour generator of its own kind (MyGradient)']);
        expect(reasons(new ColorOverLife(new RandomColorBetweenGradient(ramp(), gradient)))).toEqual([
            'a colour generator of its own kind (RandomColorBetweenGradient)',
        ]);
        const turning = (rotation: unknown) =>
            programOf(system({...mesh, behaviors: [new Rotation3DOverLife(rotation as never)]})).builder.unsupported;
        expect(turning(new MyTurn(v(0, 1, 0), constant(1)))).toEqual(['a rotation generator of its own kind (MyTurn)']);
        expect(turning(new EulerGenerator(constant(1), constant(1), constant(1), 'XYX' as never))).toEqual([
            'a rotation generator of its own kind (EulerGenerator)',
        ]);
        // Left with nothing at all, by a caller without types.
        const force = new ApplyForce(v(0, 1, 0), 1);
        force.magnitude = undefined as never;
        expect(reasons(force)).toEqual(['a value generator of its own kind (undefined)']);
    });
});

describe('what the kernels were written for', () => {
    /** Applies each change to a system with `behavior` and tells whether its kernels are still good. */
    function survives<T extends Behavior>(make: () => T, change: (behavior: T) => void, parameters?: Parameters) {
        const behavior = make();
        const {builder} = programOf(system({...parameters, behaviors: [behavior]}));
        expect(builder.unsupported).toEqual([]);
        expect(builder.current()).toBe(true);
        change(behavior);
        return builder.current();
    }

    it('holds for every example here as it is', () => {
        for (const make of [...Object.values(BEHAVIORS), ...Object.values(STOCK).map((one) => () => [one()])]) {
            for (const parameters of [{}, mesh, stretched, {worldSpace: true}]) {
                expect(programOf(system({...parameters, behaviors: make()})).builder.current()).toBe(true);
            }
        }
        for (const make of Object.values(SHAPES)) {
            expect(programOf(system({shape: make()})).builder.current()).toBe(true);
        }
    });

    it('changes with a generator put in place of another', () => {
        const force = () => new ApplyForce(v(0, 1, 0), constant(1));
        expect(survives(force, (b) => (b.magnitude = constant(1)))).toBe(false);
        const between = () => new RotationOverLife(new RandomBetweenCurves(curve(0, 0, 0, 0), curve(1, 1, 1, 1)));
        expect(survives(between, (b) => ((b.angularVelocity as RandomBetweenCurves).curve2 = curve(1, 1, 1, 1)))).toBe(
            false
        );
        const colors = () => new ColorOverLife(new RandomColorBetweenGradient(ramp(), ramp()));
        expect(survives(colors, (b) => ((b.color as unknown as RandomColorBetweenGradient).gradient1 = ramp()))).toBe(
            false
        );
        expect(survives(colors, (b) => (b.color = ramp()))).toBe(false);
        expect(survives(between, (b) => ((b.angularVelocity as RandomBetweenCurves).curve1 = curve(1, 1, 1, 1)))).toBe(
            false
        );
        expect(survives(colors, (b) => ((b.color as unknown as RandomColorBetweenGradient).gradient2 = ramp()))).toBe(
            false
        );
        const turn = () => new Rotation3DOverLife(new AxisAngleGenerator(v(1, 0, 0), constant(1)));
        expect(survives(turn, (b) => (b.angularVelocity = new AxisAngleGenerator(v(0, 1, 0), constant(2))), mesh)).toBe(
            false
        );
        const speeds = () => new EulerGenerator(constant(1), constant(1), constant(1));
        const added = () => new Rotation3DOverLife(speeds(), {integration: 'angles'});
        expect(survives(added, (b) => (b.angularVelocity = speeds()), mesh)).toBe(false);
        const size = () => new SizeOverLife(axes(1, 1, 1));
        expect(survives(size, (b) => (b.size = axes(1, 1, 1)))).toBe(false);
        expect(survives(size, (b) => ((b.size as Vector3Function).y = constant(1)))).toBe(false);
        const limit = () => new LimitSpeedOverLife(constant(1), 0.5);
        expect(survives(limit, (b) => (b.speed = axes(1, 1, 1)))).toBe(false);
        const data = () => new CustomData({custom1: {x: constant(1)}});
        expect(survives(data, (b) => (b.custom1!.y = constant(1)))).toBe(false);
        expect(survives(data, (b) => (b.custom2 = {}))).toBe(false);
    });

    it('stays with one that is only read', () => {
        expect(survives(STOCK.FrameOverLife, (b) => ((b as FrameOverLife).loop = true))).toBe(true);
    });

    it('changes with a setting that changes the code', () => {
        expect(survives(STOCK.ApplyForce, (b) => ((b as ApplyForce).space = 'local'))).toBe(false);
        expect(survives(STOCK.ApplyForce, (b) => ((b as ApplyForce).scaleWithEmitter = false))).toBe(false);
        expect(survives(STOCK.ForceOverLife, (b) => ((b as ForceOverLife).randomized = true))).toBe(false);
        expect(survives(STOCK.VelocityOverLife, (b) => ((b as VelocityOverLife).space = 'world'))).toBe(false);
        expect(survives(STOCK.OrbitOverLife, (b) => ((b as OrbitOverLife).space = 'world'))).toBe(false);
        expect(survives(STOCK.InheritVelocity, (b) => ((b as InheritVelocity).mode = 'current'))).toBe(false);
        expect(survives(STOCK.Noise, (b) => ((b as Noise).remap = curve(0, 0, 1, 1)))).toBe(false);
        expect(survives(STOCK.FrameOverLife, (b) => ((b as FrameOverLife).fps = 12))).toBe(false);
        expect(survives(STOCK.FrameOverLife, (b) => ((b as FrameOverLife).randomRow = true))).toBe(false);
        expect(survives(STOCK.ApplyCollision, (b) => ((b as ApplyCollision).planes.length = 0))).toBe(false);
        expect(
            survives(STOCK.TurbulenceField, (b) => {
                (b as TurbulenceField).generator = new TurbulenceField(v(1, 1, 1), 1, v(1, 1, 1), v(1, 1, 1)).generator;
            })
        ).toBe(false);
        const axesLimit = () => new LimitSpeedOverLife(axes(1, 1, 1), 0.5, 'local');
        expect(survives(axesLimit, (b) => (b.space = 'world'))).toBe(false);
        const spin = () => new Rotation3DOverLife(new EulerGenerator(constant(1), constant(1), constant(1)));
        expect(survives(spin, (b) => (b.integration = 'angles'), mesh)).toBe(false);
        const order = (b: Rotation3DOverLife) => ((b.angularVelocity as EulerGenerator).euler.order = 'ZYX');
        expect(survives(spin, order, mesh)).toBe(false);
        const added = () => Object.assign(spin(), {integration: 'angles'}) as Rotation3DOverLife;
        expect(survives(added, order, mesh)).toBe(false);
    });

    it('takes up a part of VelocityOverLife or Noise once it is not nothing any more', () => {
        const still = () => new VelocityOverLife(constant(1));
        expect(survives(still, (b) => ((b.radial as ConstantValue).value = 1))).toBe(false);
        expect(survives(still, (b) => ((b.orbitalY as ConstantValue).value = 1))).toBe(false);
        const turning = () => new VelocityOverLife(undefined, undefined, undefined, undefined, constant(1));
        expect(survives(turning, (b) => ((b.linearZ as ConstantValue).value = 1))).toBe(false);
        // One more axis of an orbit that is there already.
        expect(survives(turning, (b) => ((b.orbitalZ as ConstantValue).value = 1))).toBe(false);
        expect(survives(STOCK.Noise, (b) => (((b as Noise).rotationAmount as ConstantValue).value = 1))).toBe(false);
        expect(survives(STOCK.Noise, (b) => (((b as Noise).positionAmount as ConstantValue).value = 2))).toBe(true);
    });

    it('keeps a part of either that is nothing now, instead of having it compiled when it is something again', () => {
        const parts = ['linearX', 'linearY', 'linearZ', 'orbitalX', 'orbitalY', 'orbitalZ', 'radial'] as const;
        const every = () => Object.assign(new VelocityOverLife(), ...parts.map((part) => ({[part]: constant(1)})));
        for (const part of parts) {
            expect(survives(every, (b) => ((b[part] as ConstantValue).value = 0))).toBe(true);
        }
        expect(survives(every, (b) => parts.forEach((part) => ((b[part] as ConstantValue).value = 0)))).toBe(true);
        for (const part of ['positionAmount', 'rotationAmount'] as const) {
            const noise = () => new Noise(constant(1), constant(1), constant(1), constant(1));
            expect(survives(noise, (b) => ((b[part] as ConstantValue).value = 0))).toBe(true);
        }
    });

    it('changes with what a shape is told to do', () => {
        const shapeSurvives = <T extends EmitterShape>(shape: T, change: (shape: T) => void) => {
            const {builder} = programOf(system({shape}));
            expect(builder.current()).toBe(true);
            change(shape);
            return builder.current();
        };
        expect(shapeSurvives(new CircleEmitter(), (s) => (s.mode = Loop))).toBe(false);
        expect(shapeSurvives(new CircleEmitter(), (s) => (s.transform = new ShapeTransform()))).toBe(false);
        expect(shapeSurvives(new ConeEmitter(), (s) => (s.emitFrom = ConeEmitFrom.Volume))).toBe(false);
        expect(shapeSurvives(new BoxEmitter(), (s) => (s.emitFrom = BoxEmitFrom.Edge))).toBe(false);
        expect(shapeSurvives(new GridEmitter(), (s) => (s.sampling = GridSampling.Sequential))).toBe(false);
        const surface = new MeshSurfaceEmitter(CreateBox('a', {size: 1}, scene));
        expect(shapeSurvives(surface, (s) => (s.mesh = CreateBox('b', {size: 1}, scene)))).toBe(false);
        expect(shapeSurvives(surface, (s) => (s.mesh = undefined))).toBe(false);
        // Numbers are read every frame.
        expect(
            shapeSurvives(new ConeEmitter(), (s) => {
                s.radius = 3;
                s.angle = 0.1;
                s.arc = 1;
                s.thickness = 0;
                s.spread = 0.5;
            })
        ).toBe(true);
    });

    it('holds when only numbers and the points of curves change, which the next frame reads', () => {
        const force = new ApplyForce(v(0, 1, 0), constant(1));
        const range = new IntervalValue(1, 1);
        const size = curve(1, 1, 1, 1);
        const gravity = new GravityForce(v(0, 0, 0), 0);
        const ps = system({
            startSpeed: constant(0),
            startLife: constant(10),
            behaviors: [force, gravity, new ForceOverLife(constant(0), constant(0), range), new SizeOverLife(size)],
        });
        const kernels = new KernelRun(ps);
        kernels.newborns(1).step(60).dispatch();
        expectNear(kernels.particle(0).velocity, [0, 1, 1]);
        expectNear(kernels.instance(0).size, [0.5, 0.5, 0.5]);
        force.direction = v(2, 0, 0);
        (force.magnitude as ConstantValue).value = 3;
        range.a = range.b = -1;
        size.functions[0][0].p.fill(4);
        expect(kernels.program.builder.current()).toBe(true);
        kernels.step(60).dispatch();
        expectNear(kernels.particle(0).velocity, [6, 1, 0]);
        expectNear(kernels.instance(0).size, [2, 2, 2]);
    });
});

describe('kernels written anew while particles live', () => {
    /** Particles that nothing but their behaviors moves, `steps` steps along. */
    function still(behaviors: Behavior[], parameters: Parameters = {}, steps = 20): [KernelRun, ParticleSystem] {
        const ps = system({
            startSpeed: constant(0),
            startLife: constant(10),
            startRotation: constant(0),
            shape: new PointEmitter(),
            ...parameters,
            behaviors,
        });
        return [new KernelRun(ps).newborns(COUNT).step(steps).dispatch(), ps];
    }
    const jitter = (moves: number, turns: number) =>
        new Noise(constant(0.5), constant(2), constant(moves), constant(turns));
    /** The largest difference between two lists of numbers of the particles. */
    const apart = (a: number[][], b: number[][]) =>
        Math.max(...a.flatMap((numbers, i) => numbers.map((x, k) => Math.abs(x - b[i][k]))));
    const all = (kernels: KernelRun, field: string) => kernels.all().map((particle) => particle[field]);
    const fieldOf = (particle: Record<string, number[]>, kind: string) =>
        particle[Object.keys(particle).find((name) => name.startsWith(kind))!];

    it.each<[string, Parameters, string]>([
        ['billboards', {}, 'rotation'],
        ['meshes', {...mesh, startRotation: new AxisAngleGenerator(v(0, 1, 0), constant(0)) as never}, 'turn'],
    ])('have a Noise go on for the one whose place it takes: %s', (_name, parameters, turned) => {
        const [kept] = still([jitter(1, 1)], parameters);
        const [swapped, ps] = still([jitter(1, 1)], parameters);
        for (let i = 0; i < 3; i++) {
            ps.behaviors = [ps.behaviors[0].clone()];
            swapped.rewrite();
            kept.step(4).dispatch();
            swapped.step(4).dispatch();
            expect(all(swapped, 'position')).toEqual(all(kept, 'position'));
            expect(all(swapped, turned)).toEqual(all(kept, turned));
        }
        // The newborn of the kernels that took over are moved as any.
        kept.newborns(2).step(5).dispatch();
        swapped.newborns(2).step(5).dispatch();
        expect(all(swapped, 'position')).toEqual(all(kept, 'position'));
    });

    it('keep apart what several of them do', () => {
        const [slow, fast] = [jitter(1, 0), jitter(3, 0)];
        const [kernels, ps] = still([slow, fast]);
        const offsets = () =>
            kernels.all().map((particle) =>
                Object.keys(particle)
                    .filter((name) => name.startsWith('noiseOffset'))
                    .map((name) => particle[name])
                    .reduce((sum, offset) => sum.map((x, i) => x + offset[i]))
            );
        expect(apart(all(kernels, 'position'), offsets())).toBeLessThan(1e-5);
        // In front of the others: they go on, and it starts from where the particles are.
        const before = all(kernels, 'position');
        const added = jitter(1, 0);
        ps.behaviors = [added, slow, fast];
        kernels.rewrite().step().dispatch();
        expect(apart(all(kernels, 'position'), before)).toBeLessThan(0.5);
        const rest = () => all(kernels, 'position').map((at, i) => at.map((x, k) => x - offsets()[i][k]));
        const base = rest();
        kernels.step(10).dispatch();
        expect(apart(rest(), base)).toBeLessThan(1e-5);
        // One that is gone leaves behind what it did; one that was there goes on.
        const last = all(kernels, 'position');
        ps.behaviors = [added, fast];
        kernels.rewrite().step().dispatch();
        expect(apart(all(kernels, 'position'), last)).toBeLessThan(0.5);
    });

    it.each<[string, Parameters, string]>([
        ['billboards', {}, 'rotation'],
        ['meshes', {...mesh, startRotation: new AxisAngleGenerator(v(0, 1, 0), constant(0)) as never}, 'turn'],
    ])('start a Noise that is added from where the particles are: %s', (_name, parameters, turned) => {
        const [kernels, ps] = still([], parameters);
        const [[position], [turn]] = [all(kernels, 'position'), all(kernels, turned)];
        ps.behaviors = [jitter(1, 1)];
        // Another edit before anything is drawn is as good as one.
        programOf(ps, undefined, kernels.program.builder.rolls);
        kernels.rewrite().step().dispatch();
        // The first step tells where the noise is, the ones after move by its change.
        expect(apart([all(kernels, 'position')[0]], [position])).toBeLessThan(1e-6);
        expect(apart([all(kernels, turned)[0]], [turn])).toBeLessThan(1e-6);
        kernels.step(2).dispatch();
        const moved = apart([all(kernels, 'position')[0]], [position]);
        expect(moved).toBeGreaterThan(0.001);
        expect(moved).toBeLessThan(0.5);
        // While one born since is moved by all of it from its first step.
        kernels.newborns(1).step().dispatch();
        const newborn = kernels.particle(COUNT);
        expect(apart([newborn.position], [fieldOf(newborn, 'noiseOffset')])).toBeLessThan(1e-6);
    });

    it('have a strength brought to 0 and back leave nothing behind, whatever else is edited between', () => {
        for (const edited of [false, true]) {
            const noise = jitter(1, 1);
            const [kernels, ps] = still([noise]);
            const amounts = [noise.positionAmount, noise.rotationAmount] as ConstantValue[];
            for (let round = 0; round < 3; round++) {
                amounts.forEach((amount) => (amount.value = 0));
                expect(kernels.program.builder.current()).toBe(true);
                const held = all(kernels, 'position');
                if (edited) {
                    ps.behaviors = round % 2 ? [noise] : [noise, new SizeOverLife(curve(1, 1, 1, 1))];
                    kernels.rewrite();
                }
                kernels.step(3).dispatch();
                expect(all(kernels, 'position')).toEqual(held);
                amounts.forEach((amount) => (amount.value = 1));
                expect(kernels.program.builder.current()).toBe(true);
                kernels.step(3).dispatch();
                for (const particle of kernels.all()) {
                    expectNear(particle.position, fieldOf(particle, 'noiseOffset'));
                    expectNear(particle.rotation, fieldOf(particle, 'noiseAngle'));
                }
            }
        }
    });

    it('add all of a part a Noise never had to the living, as on the CPU', () => {
        const noise = jitter(1, 0);
        const [kernels] = still([noise]);
        (noise.rotationAmount as ConstantValue).value = 1;
        expect(kernels.program.builder.current()).toBe(false);
        kernels.rewrite().step().dispatch();
        for (const particle of kernels.all()) {
            expectNear(particle.rotation, fieldOf(particle, 'noiseAngle'));
        }
        expect(apart(all(kernels, 'rotation'), [[0], [0], [0], [0], [0], [0]])).toBeGreaterThan(0.1);
    });

    it.each(['XYZ', 'YXZ', 'ZXY', 'ZYX', 'YZX', 'XZY'] as const)(
        'add angles %s up from the turn a living mesh has',
        (order) => {
            const speeds = () => new EulerGenerator(constant(1), constant(2), constant(-1), order);
            const angles = () => new Rotation3DOverLife(speeds(), {integration: 'angles'});
            const tilted = {
                ...mesh,
                startRotation: new AxisAngleGenerator(v(1, 0.5, -1), constant(0.8)) as never,
            };
            // Added to meshes that stand still: as if they had been born with it now.
            const [kernels, ps] = still([], tilted);
            ps.behaviors = [angles()];
            kernels.rewrite().step(5).dispatch();
            const [born] = still([angles()], tilted, 5);
            expect(apart(all(kernels, 'turn'), all(born, 'turn'))).toBeLessThan(1e-5);

            // Taken on by a copy, or from the other integration, with no jump.
            const [turning, other] = still([angles()], tilted);
            other.behaviors = [angles()];
            const at = all(turning, 'turn');
            turning.rewrite().step().dispatch();
            expect(apart(all(turning, 'turn'), at)).toBeLessThan(0.05);
            const [steady] = still([angles()], tilted, 21);
            expect(apart(all(turning, 'turn'), all(steady, 'turn'))).toBeLessThan(1e-4);
        }
    );

    it('draw by the speed a particle has a look that has seen no step of it', () => {
        const range = () => new IntervalValue(0, 4);
        const look = () => new SizeBySpeed(curve(0, 1, 2, 3), range());
        const force = () => new ApplyForce(v(0, 3, 0), constant(1));
        const [kernels, ps] = still([look(), force()]);
        const [present] = still([force(), look()]);
        const before = kernels.instance(0).size;
        ps.behaviors = [look(), ps.behaviors[1]];
        kernels.rewrite().dispatch();
        const {size} = kernels.instance(0);
        expect(size).toEqual(present.instance(0).size);
        expect(size[0] - before[0]).toBeGreaterThan(0);
        expect(size[0] - before[0]).toBeLessThan(0.05);
        const [steady] = still([look(), force()], {}, 21);
        kernels.step().dispatch();
        expect(kernels.instance(0).size).toEqual(steady.instance(0).size);
    });

    it.each<[string, Parameters, string, string]>([
        ['billboards', {}, 'rotation', 'noiseAngle'],
        [
            'meshes',
            {...mesh, startRotation: new AxisAngleGenerator(v(0, 1, 0), constant(0)) as never},
            'turn',
            'noiseTurn',
        ],
    ])(
        'take back what a Noise did when it is taken out of the list and put back: %s',
        (_name, parameters, turned, kept) => {
            const noise = jitter(1, 1);
            const other = new SizeOverLife(curve(1, 1, 1, 1));
            const [kernels, ps] = still([noise], parameters);
            for (let round = 0; round < 3; round++) {
                const held = all(kernels, 'position');
                const born = COUNT + round;
                ps.behaviors = round % 2 ? [] : [other];
                kernels.rewrite().newborns(1).step(3).dispatch();
                expect(all(kernels, 'position').slice(0, born)).toEqual(held);
                expect(kernels.particle(born).position).toEqual([0, 0, 0]);
                ps.behaviors = [noise];
                kernels.rewrite().step().dispatch();
                const now = all(kernels, 'position');
                // One born without it starts from where it is, and the others go on as if it had never gone.
                expect(apart([now[born]], [[0, 0, 0]])).toBeLessThan(1e-6);
                for (let i = 0; i < COUNT; i++) {
                    expectNear(now[i], fieldOf(kernels.particle(i), 'noiseOffset'));
                }
                kernels.step(5).dispatch();
            }
            // Nor does it matter that nothing ran without it.
            ps.behaviors = [];
            programOf(ps, undefined, kernels.program.builder.rolls);
            ps.behaviors = [noise];
            kernels.rewrite().step().dispatch();
            for (let i = 0; i < COUNT; i++) {
                const particle = kernels.particle(i);
                expectNear(particle.position, fieldOf(particle, 'noiseOffset'));
                const field = fieldOf(particle, kept);
                // The turn is kept less the one that is none.
                const expected = turned === 'turn' ? field.map((x, k) => (k === 3 ? x + 1 : x)) : field;
                expectNear(particle[turned], expected);
            }
        }
    );

    it.each([
        ['positionAmount', 'position', 'noiseOffset', undefined],
        ['rotationAmount', 'rotation', 'noiseAngle', undefined],
        ['rotationAmount', 'turn', 'noiseTurn', mesh],
    ] as const)(
        'give the living all of what a Noise does only since it was put back: %s, %s',
        (part, turned, kept, parameters) => {
            const other = part === 'positionAmount' ? 'rotationAmount' : 'positionAmount';
            const noise = jitter(0, 0);
            (noise[other] as ConstantValue).value = 1;
            const [kernels, ps] = still([noise], parameters);
            ps.behaviors = [];
            kernels.rewrite().newborns(2).step(3).dispatch();
            ps.behaviors = [noise];
            kernels.rewrite().step(5).dispatch();
            const before = all(kernels, turned);
            (noise[part] as ConstantValue).value = 1;
            // It has had the code for it since it was back.
            expect(kernels.program.builder.current()).toBe(true);
            kernels.step().dispatch();
            const after = all(kernels, turned);
            for (let i = 0; i < COUNT; i++) {
                const field = fieldOf(kernels.particle(i), kept);
                // The turn is kept less the one that is none.
                expectNear(after[i], turned === 'turn' ? field.map((x, k) => (k === 3 ? x + 1 : x)) : field);
            }
            expect(apart(after.slice(0, COUNT), before.slice(0, COUNT))).toBeGreaterThan(0.1);
            // Those born while it was out were never given any: they take it from where it is now.
            expect(apart(after.slice(COUNT), before.slice(COUNT))).toBeLessThan(1e-6);
        }
    );

    it('move none of those older than a Noise that is turned up after it came', () => {
        for (const part of ['positionAmount', 'rotationAmount'] as const) {
            const field = part === 'positionAmount' ? 'position' : 'rotation';
            const [kernels, ps] = still([]);
            const noise = jitter(0, 0);
            ps.behaviors = [noise];
            kernels.rewrite().newborns(COUNT).step(20).dispatch();
            (noise[part] as ConstantValue).value = 1;
            // It has the code for it from the start.
            expect(kernels.program.builder.current()).toBe(true);
            const before = all(kernels, field);
            kernels.step().dispatch();
            const after = all(kernels, field);
            expect(apart(after.slice(0, COUNT), before.slice(0, COUNT))).toBeLessThan(1e-6);
            // Those born with it are given all of it, as on the CPU.
            expect(apart(after.slice(COUNT), before.slice(COUNT))).toBeGreaterThan(0.1);
            kernels.step(3).dispatch();
            expect(apart(all(kernels, field), after)).toBeGreaterThan(0.001);
        }
    });

    it('keep two of a Noise that was there twice and is replaced by two', () => {
        const noise = jitter(1, 0);
        const [kernels, ps] = still([noise, noise]);
        ps.behaviors = ps.behaviors.map((behavior) => behavior.clone());
        kernels.rewrite().step().dispatch();
        const fields = Object.keys(kernels.particle(0)).filter((name) => name.startsWith('noiseOffset'));
        expect(fields).toHaveLength(2);
    });

    it('keep something for the last two that were taken out, and no more', () => {
        const rolls = new RollBook();
        const noises = Array.from({length: 5}, () => jitter(1, 1));
        const lineages = noises.map((noise) => {
            rolls.enter([noise]);
            const lineage = rolls.lineageOf(noise);
            rolls.enter([]);
            return lineage;
        });
        expect([...rolls.departed]).toEqual(lineages.slice(3));
        rolls.enter([noises[4]]);
        expect(rolls.lineageOf(noises[4])).toBe(lineages[4]);
        expect([...rolls.departed]).toEqual([lineages[3]]);
        rolls.enter([noises[0]]);
        expect(rolls.lineageOf(noises[0])).toBe(lineages[4]);
    });

    it('roll a randomized force by the steps since a birth, not since the system was made', () => {
        const force = () => new ForceOverLife(new IntervalValue(-9, 9), constant(0), constant(0), 'world', true);
        const [early] = still([force()], {}, 12);
        const ps = system({
            startSpeed: constant(0),
            startLife: constant(10),
            startRotation: constant(0),
            shape: new PointEmitter(),
            behaviors: [force()],
        });
        const late = new KernelRun(ps).step(31).dispatch().newborns(COUNT).step(12).dispatch();
        expect(all(late, 'seed')).toEqual(all(early, 'seed'));
        expect(all(late, 'position')).toEqual(all(early, 'position'));
    });

    it('have two randomized forces roll a generator they share each for itself', () => {
        const shared = new IntervalValue(-1, 1);
        const forces = [
            new ForceOverLife(shared, constant(0), constant(0), 'world', true),
            new ForceOverLife(constant(0), shared, constant(0), 'world', true),
        ];
        const [kernels] = still(forces, {}, 1);
        for (const {velocity} of kernels.all()) {
            expect(Math.abs(velocity[0] - velocity[1])).toBeGreaterThan(1e-5);
        }
    });
});

describe('generators in the kernels', () => {
    it('are drawn from a table that is there once, however often it is read', () => {
        const shared = curve(0, 1, 2, 3);
        const color = ramp();
        const {builder} = programOf(
            system({
                behaviors: [
                    new SizeOverLife(new Vector3Function(shared, shared, curve(0, 0, 0, 0))),
                    new SpeedOverLife(shared),
                    new ColorOverLife(new RandomColorBetweenGradient(color, color)),
                ],
            })
        );
        expect(builder.tables.map(({at, words}) => [at, words])).toEqual([
            [0, 257],
            [257, 257],
            [514, 1028],
        ]);
        expect(builder.tableWords).toBe(514 + 1028);
    });

    it('share the permutations of the noise, and keep those of a field to it', () => {
        const noise = () => new Noise(constant(1), constant(1));
        const field = () => new TurbulenceField(v(1, 1, 1), 1, v(1, 1, 1), v(1, 1, 1), 3);
        const {builder} = programOf(system({behaviors: [noise(), noise(), field()]}));
        expect(builder.staticTables.map(({at, words}) => [at, words.length])).toEqual([
            [0, Noise._GENERATORS * 64],
            [Noise._GENERATORS * 64, 64],
        ]);
        const permutation = new Uint8Array(builder.staticTables[1].words.buffer);
        expect([...permutation].sort((a, b) => a - b)).toEqual(Array.from({length: 256}, (_, i) => i));
        expect(permutation).toEqual(field().generator._permutation);
    });

    it('take a curve without pieces for 0', () => {
        const empty = new PiecewiseBezier([]);
        const kernels = simulated(new SizeOverLife(empty), {}, 1, 3);
        expect(kernels.instance(0).size).toEqual([0, 0, 0]);
    });

    it('know the rotation orders a quaternion converts to', () => {
        const library = new WgslModule(`${wgslFunctions('eulerTurn(')}`);
        for (const order of ['XYZ', 'YXZ', 'ZXY', 'ZYX', 'YZX', 'XZY'] as const) {
            const signs = eulerSigns(order)!
                .match(/-?\d\.\d/g)!
                .map(Number);
            const expected = vector4(new Quaternion().setFromEuler(new Euler(0.4, -1.1, 2.5, order)));
            expectNear(library.call('eulerTurn', [0.4, -1.1, 2.5], signs), expected, 1e-6);
        }
        expect(eulerSigns('XYX')).toBeUndefined();
    });

    it('tell a stock one from what only looks like it', () => {
        expect(isExactly(constant(1), ConstantValue)).toBe(true);
        expect(isExactly(new (class extends ConstantValue {})(1), ConstantValue)).toBe(false);
        expect(isExactly({type: 'value', value: 1}, ConstantValue)).toBe(false);
        expect(isExactly(null, ConstantValue)).toBe(false);
        expect(isExactly(undefined, ConstantValue)).toBe(false);
    });

    it('give the two ends a start value lies between', () => {
        const out = new Float32Array(4);
        expect(writeEnds(new IntervalValue(1, 2), 0, out, 1)).toBe(true);
        expect([...out]).toEqual([0, 1, 2, 0]);
        expect(writeEnds(new RandomBetweenCurves(curve(1, 1, 3, 3), curve(5, 5, 7, 7)), 0.5, out, 2)).toBe(true);
        expect([...out]).toEqual([0, 1, 2, 6]);
        expect(writeEnds(constant(9), 0, out, 0)).toBe(true);
        expect([...out]).toEqual([9, 9, 2, 6]);
        expect(writeEnds(new (class extends ConstantValue {})(1), 0, out, 0)).toBe(false);
        expect([...out]).toEqual([9, 9, 2, 6]);
    });
});
