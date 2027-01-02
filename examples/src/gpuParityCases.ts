/**
 * The effects `gpuParity.ts` plays on the CPU and on the GPU. One that is compared particle by
 * particle takes nothing at random: its burst is spread evenly around a circle, and every number is
 * a constant or a curve. One that is compared as a whole may roll whatever it likes. Those with a
 * `sortMode` are compared in the order they are drawn in as well.
 */
import {VertexBuffer} from '@babylonjs/core/Buffers/buffer';
import {Vector3 as BVector3, Quaternion} from '@babylonjs/core/Maths/math.vector';
import {CreateBox} from '@babylonjs/core/Meshes/Builders/boxBuilder';
import type {Scene} from '@babylonjs/core/scene';
import {
    ApplyCollision,
    ApplyForce,
    AxisAngleGenerator,
    type BatchedRenderer,
    type Behavior,
    Bezier,
    BoxEmitFrom,
    BoxEmitter,
    ChangeEmitDirection,
    CircleEmitter,
    ColorBySpeed,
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
    EulerGenerator,
    ForceOverLife,
    FrameOverLife,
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
    RotationOverLife,
    ShapeTransform,
    SizeBySpeed,
    SizeOverLife,
    SpeedOverLife,
    SphereEmitter,
    type SubEmitterInheritance,
    SubParticleEmitMode,
    TurbulenceField,
    Vector3Function,
    VelocityOverLife,
} from 'babylon.quarks';
import {Dim, Drag, Ebb, Floor, Jitter, Nozzle, Pulse, Strip, Swell, Updraft, Whirl} from './gpuCustomCode';

export type ParityCase = {
    name: string;
    /** `'each'` compares particle by particle, `'spread'` how the attributes are distributed. */
    compare: 'each' | 'spread';
    parameters: (scene: Scene) => Partial<ParticleSystemParameters>;
    /** Run on both systems before every frame, `time` seconds in. */
    drive?: (system: ParticleSystem, time: number) => void;
    /** Called once on each system after it joins its renderer; what it returns undoes it. */
    start?: (system: ParticleSystem, renderer: BatchedRenderer) => () => void;
    /** Starts the system before its kernels are compiled: the steps up to then have to wait for them. */
    cold?: boolean;
    /** Frames at which the two are compared. Default a few up to a second and a half. */
    at?: number[];
    /** Largest difference allowed, as a share of each attribute's size. */
    tolerance?: number;
    /** The instance attribute it is about, with its words, which neither of the two may leave out. */
    attribute?: readonly [kind: string, size: number];
    /** Needs a finer sine than WGSL asks of an adapter; not run on a software one, whose is off by 2e-4. */
    precise?: boolean;
};

const curve = (a: number, b: number, c: number, d: number) => new PiecewiseBezier([[new Bezier(a, b, c, d), 0]]);
const twoPieces = () =>
    new PiecewiseBezier([
        [new Bezier(0, 0.5, 0.8, 1), 0],
        [new Bezier(1, 0.7, 0.2, 0), 0.4],
    ]);
const v = (x: number, y: number, z: number) => ({x, y, z});
const rgba = (r: number, g: number, b: number, a: number) => ({r, g, b, a});
const constant = (value: number) => new ConstantValue(value);
const ramp = (last = 0) =>
    new Gradient(
        [
            [{r: 1, g: 0.2, b: 0}, 0],
            [{r: last, g: 0.5, b: 1}, 1],
        ],
        [
            [1, 0],
            [0.5, 0.5],
            [0, 1],
        ]
    );

const COUNT = 48;

/** A burst whose every particle is known beforehand. */
const ring = (): Partial<ParticleSystemParameters> => ({
    duration: 4,
    looping: false,
    startLife: constant(1.3),
    startSpeed: constant(2),
    startSize: constant(0.5),
    startRotation: constant(0.3),
    startColor: new ConstantColor(rgba(1, 0.8, 0.6, 0.9)),
    emissionOverTime: constant(0),
    emissionBursts: [{time: 0, count: constant(COUNT), cycle: 1, interval: 0.01, probability: 1}],
    shape: new CircleEmitter({radius: 1, thickness: 0, mode: EmitterMode.Burst}),
    worldSpace: false,
});

/** Thousands of particles from a rate and a burst, all rolled. */
const cloud = (): Partial<ParticleSystemParameters> => ({
    ...ring(),
    startLife: new IntervalValue(0.8, 2.4),
    emissionBursts: [{time: 0, count: constant(6000), cycle: 1, interval: 0.01, probability: 1}],
    shape: new PointEmitter(),
    // The same rolls every run: a comparison of distributions would now and then fail by chance.
    seed: 11,
});

/** Puts the emitter somewhere awkward: moved, turned and scaled by a different amount each way. */
function tilted(system: ParticleSystem): void {
    const {emitter} = system;
    emitter.position.set(1, 2, -1);
    emitter.rotationQuaternion = Quaternion.RotationYawPitchRoll(0.7, 0.4, -0.5);
    emitter.scaling.set(1.5, 0.7, 2);
}

/** The same, through a mirror. */
function mirrored(system: ParticleSystem): void {
    tilted(system);
    system.emitter.scaling.x = -1.5;
}

function moving(system: ParticleSystem, time: number): void {
    system.emitter.position.set(Math.sin(time * 3) * 4, time * 2, Math.cos(time * 2));
    system.emitter.rotationQuaternion = Quaternion.RotationYawPitchRoll(time, time * 0.5, 0);
}

function boxGeometry(scene: Scene): Partial<ParticleSystemParameters> {
    const mesh = CreateBox('parity', {width: 1, height: 0.5, depth: 0.25}, scene);
    const parameters = {
        renderMode: RenderMode.Mesh,
        instancingGeometry: new Float32Array(mesh.getVerticesData(VertexBuffer.PositionKind)!),
        instancingNormals: new Float32Array(mesh.getVerticesData(VertexBuffer.NormalKind)!),
        instancingUVs: new Float32Array(mesh.getVerticesData(VertexBuffer.UVKind)!),
        instancingIndices: new Uint32Array(mesh.getIndices()!),
    };
    mesh.dispose();
    return parameters;
}

type Make = (scene: Scene) => Partial<ParticleSystemParameters>;

const cases: ParityCase[] = [];
const each = (name: string, make: Make, more: Partial<ParityCase> = {}) =>
    cases.push({name, compare: 'each', parameters: (scene) => ({...ring(), ...make(scene)}), ...more});
const spread = (name: string, make: Make, more: Partial<ParityCase> = {}) =>
    cases.push({name, compare: 'spread', parameters: (scene) => ({...cloud(), ...make(scene)}), ...more});

// What every behavior does to particles it is told everything about, in both simulation spaces.
const behaviors: Record<string, () => Behavior[]> = {
    none: () => [],
    ApplyForce: () => [new ApplyForce(v(0, -3, 1), constant(2))],
    'ApplyForce local, curve': () => [new ApplyForce(v(1, 2, 0), curve(0, 1, 2, 3) as never, 'local')],
    'ApplyForce unscaled': () => [new ApplyForce(v(1, 2, 0), constant(2), 'world', false)],
    ForceOverLife: () => [new ForceOverLife(curve(0, 1, 2, 3), constant(-2), twoPieces())],
    'ForceOverLife local': () => [new ForceOverLife(curve(0, 1, 2, 3), constant(-2), twoPieces(), 'local')],
    // Off the plane the particles fly in: past the centre itself, rounding alone decides where one goes.
    GravityForce: () => [new GravityForce(v(0.5, 1.5, 0.8), 6)],
    'VelocityOverLife linear': () => [new VelocityOverLife(curve(0, 1, 2, 3), constant(1), constant(-1))],
    'VelocityOverLife linear, world': () => [
        new VelocityOverLife(curve(0, 1, 2, 3), constant(1), constant(-1), undefined, undefined, undefined, 'world'),
    ],
    'VelocityOverLife orbital, radial': () => [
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
    OrbitOverLife: () => [new OrbitOverLife(constant(3), v(0, 1, 1))],
    'OrbitOverLife world': () => [new OrbitOverLife(curve(0, 2, 4, 6), v(1, 1, 0), 'world')],
    SpeedOverLife: () => [new SpeedOverLife(curve(1, 0.5, 0.2, 0))],
    'SpeedOverLife before by-speed': () => [
        new SpeedOverLife(curve(1, 0.5, 0.2, 0)),
        new SizeBySpeed(curve(0, 1, 2, 3), new IntervalValue(0, 3)),
    ],
    LimitSpeedOverLife: () => [new LimitSpeedOverLife(curve(1.5, 1, 0.5, 0.2), 0.3)],
    'LimitSpeedOverLife axes': () => [
        new LimitSpeedOverLife(new Vector3Function(constant(0.4), constant(1), constant(0.2)), 0.5, 'local'),
    ],
    'LimitSpeedOverLife axes, world': () => [
        new LimitSpeedOverLife(new Vector3Function(constant(0.4), constant(1), constant(0.2)), 0.5, 'world'),
    ],
    TurbulenceField: () => [new TurbulenceField(v(2, 3, 4), 3, v(3, 2, 1), v(0.5, 1, 0.3), 7)],
    RotationOverLife: () => [new RotationOverLife(curve(0, 2, 4, 8))],
    RotationBySpeed: () => [
        new ApplyForce(v(0, 1, 0), constant(2)),
        new RotationBySpeed(curve(0, 2, 4, 8), new IntervalValue(1, 4)),
    ],
    ColorOverLife: () => [new ColorOverLife(ramp())],
    ColorBySpeed: () => [new ApplyForce(v(0, 1, 0), constant(2)), new ColorBySpeed(ramp(), new IntervalValue(1, 4))],
    SizeOverLife: () => [new SizeOverLife(twoPieces())],
    'SizeOverLife axes': () => [new SizeOverLife(new Vector3Function(twoPieces(), constant(1), curve(1, 2, 3, 4)))],
    'a size and a colour that dip below 0': () => [
        new SizeOverLife(new Vector3Function(curve(1, 1, -1, 0), constant(1), curve(1, -2, -2, 1))),
        new ColorOverLife(ramp(-1)),
    ],
    SizeBySpeed: () => [
        new ApplyForce(v(0, 1, 0), constant(2)),
        new SizeBySpeed(curve(0, 1, 2, 3), new IntervalValue(1, 4)),
    ],
    'ApplyCollision planes': () => [
        new ApplyForce(v(0, -5, 0), constant(1)),
        new SizeOverLife(curve(1, 1, 0.5, 0.5)),
        new ApplyCollision(undefined, 0.6, {
            planes: [
                {position: {x: 0, y: -1, z: 0}, normal: {x: 0, y: 1, z: 0}},
                {position: {x: 1.5, y: 0, z: 0}, normal: {x: -1, y: 0.2, z: 0}},
            ],
            dampen: 0.1,
            radiusScale: 0.8,
        }),
    ],
    'ApplyCollision lifetimeLoss': () => [
        new ApplyForce(v(0, -5, 0), constant(1)),
        new ApplyCollision(undefined, 0.6, {
            planes: [{position: {x: 0, y: -1, z: 0}, normal: {x: 0, y: 1, z: 0}}],
            lifetimeLoss: 0.4,
        }),
        new ColorOverLife(ramp()),
    ],
    'several together': () => [
        new ApplyForce(v(0, -3, 0), constant(1)),
        new VelocityOverLife(constant(1), constant(0), constant(0), constant(0), constant(0), constant(2)),
        new LimitSpeedOverLife(constant(1.2), 0.4),
        new SizeOverLife(twoPieces()),
        new ColorOverLife(ramp()),
        new RotationOverLife(constant(2)),
    ],
};
for (const [name, make] of Object.entries(behaviors)) {
    for (const worldSpace of [false, true]) {
        each(`${name} (${worldSpace ? 'world' : 'local'} space)`, () => ({behaviors: make(), worldSpace}), {
            drive: tilted,
            // Between steps the CPU carries a hit's jump in age on, past where the colour lands.
            // A particle that all but grazes a plane hits it a step sooner on one than on the other.
            tolerance: name.endsWith('lifetimeLoss') ? 0.004 : name.endsWith('planes') ? 0.02 : undefined,
        });
    }
}

// Those that turn a mesh about any axis, and leave a billboard as it is.
const turns = {
    'Rotation3DOverLife euler': () => new EulerGenerator(constant(1), curve(0, 1, 2, 3), constant(-2)),
    'Rotation3DOverLife axis': () => new AxisAngleGenerator(v(1, 2, 0), curve(0, 1, 2, 3)),
};
for (const [name, make] of Object.entries(turns)) {
    for (const worldSpace of [false, true]) {
        each(
            `Mesh, ${name} (${worldSpace ? 'world' : 'local'} space)`,
            (scene) => ({...boxGeometry(scene), behaviors: [new Rotation3DOverLife(make())], worldSpace}),
            {drive: tilted}
        );
    }
}

// What each render mode draws them as, under emitters that turn, scale and mirror.
const modes: Record<string, Make> = {
    BillBoard: () => ({renderMode: RenderMode.BillBoard}),
    HorizontalBillBoard: () => ({renderMode: RenderMode.HorizontalBillBoard}),
    VerticalBillBoard: () => ({renderMode: RenderMode.VerticalBillBoard}),
    StretchedBillBoard: () => ({
        renderMode: RenderMode.StretchedBillBoard,
        rendererEmitterSettings: {speedFactor: 0.2, lengthFactor: 1.5},
    }),
    'StretchedBillBoard without speed': () => ({
        renderMode: RenderMode.StretchedBillBoard,
        rendererEmitterSettings: {speedFactor: 0, lengthFactor: 2},
    }),
    Mesh: boxGeometry,
};
const turning = () => [
    new ApplyForce(v(0, -2, 0), constant(1)),
    new VelocityOverLife(constant(0.5), constant(0), constant(0), constant(0), constant(0), constant(2)),
    new RotationOverLife(constant(3)),
    new SizeOverLife(twoPieces()),
];
for (const [name, make] of Object.entries(modes)) {
    for (const worldSpace of [false, true]) {
        for (const [pose, drive] of Object.entries({tilted, mirrored})) {
            for (const scalingMode of ['local', 'hierarchy', 'shape'] as const) {
                each(
                    `${name}, ${worldSpace ? 'world' : 'local'} space, ${pose}, scalingMode ${scalingMode}`,
                    (scene) => ({behaviors: turning(), worldSpace, scalingMode, ...make(scene)}),
                    {drive, at: [1, 20, 60]}
                );
            }
        }
    }
}
for (const [name, make] of Object.entries(modes)) {
    for (const cameraOffset of [1.5, -4]) {
        each(
            `${name}, cameraOffset ${cameraOffset}`,
            (scene) => ({behaviors: turning(), cameraOffset, worldSpace: cameraOffset > 0, ...make(scene)}),
            {drive: tilted, at: [1, 20, 60]}
        );
    }
}
for (const renderAlignment of ['view', 'world', 'local', 'simulation'] as const) {
    for (const worldSpace of [false, true]) {
        const where = `renderAlignment ${renderAlignment}, ${worldSpace ? 'world' : 'local'} space`;
        each(
            `Mesh, ${where}`,
            (scene) => ({...boxGeometry(scene), behaviors: turning(), renderAlignment, worldSpace}),
            {
                drive: mirrored,
            }
        );
        each(`BillBoard, ${where}`, () => ({behaviors: turning(), renderAlignment, worldSpace}), {drive: tilted});
        each(
            `Mesh, alignToDirection, ${where}`,
            (scene) => ({...boxGeometry(scene), renderAlignment, worldSpace, alignToDirection: true}),
            {drive: tilted}
        );
    }
}
for (const [name, startRotation] of Object.entries({
    number: () => constant(0.7),
    euler: () => new EulerGenerator(constant(0.4), constant(1), constant(-0.6)),
    'euler ZYX': () => new EulerGenerator(constant(0.4), constant(1), constant(-0.6), 'ZYX'),
    axis: () => new AxisAngleGenerator(v(1, 1, 0), constant(1.2)),
})) {
    each(`Mesh, startRotation ${name}`, (scene) => ({
        ...boxGeometry(scene),
        startRotation: startRotation() as never,
        behaviors: [new Rotation3DOverLife(new EulerGenerator(constant(1), constant(2), constant(-1)))],
    }));
    each(`BillBoard, startRotation ${name}`, () => ({startRotation: startRotation() as never}));
}
for (const order of ['XYZ', 'YXZ', 'ZXY', 'ZYX', 'YZX', 'XZY'] as const) {
    // Turned by its middle axis, from the pole of the order on, just past it, or somewhere else.
    for (const middle of [Math.PI / 2, 1.572, 0.4]) {
        const angles = (first: number, second: number, third: number) => {
            const of = {[order[0]]: constant(first), [order[1]]: constant(second), [order[2]]: constant(third)};
            return new EulerGenerator(of.X, of.Y, of.Z, order);
        };
        const make: Make = (scene) => ({
            ...boxGeometry(scene),
            startRotation: angles(0.7, middle, 0.3),
            behaviors: [new Rotation3DOverLife(angles(1, 2, -1), {integration: 'angles'})],
        });
        each(`Mesh, angles ${order} added up from ${middle.toFixed(3)}`, make, {precise: middle > 1});
    }
}
for (const rotationAxis of ['z', 'emission'] as const) {
    each(`Mesh, rotationAxis ${rotationAxis}`, (scene) => ({
        ...boxGeometry(scene),
        rotationAxis,
        behaviors: [new RotationOverLife(constant(2))],
    }));
}
for (const [name, startRotation] of Object.entries({
    euler: () => new EulerGenerator(constant(0.4), constant(1), constant(-0.6)),
    axis: () => new AxisAngleGenerator(v(1, 1, 0), constant(1.2)),
})) {
    each(`Mesh, rotationAxis emission, startRotation ${name}`, (scene) => ({
        ...boxGeometry(scene),
        rotationAxis: 'emission',
        startRotation: startRotation() as never,
        behaviors: turning(),
    }));
}
each('BillBoard, alignToDirection', () => ({alignToDirection: true}));
each('StretchedBillBoard, along an orbit', () => ({
    ...modes.StretchedBillBoard(null as never),
    behaviors: [new OrbitOverLife(constant(2)), new ApplyForce(v(0, -2, 0), constant(1))],
}));
each('tint', () => ({behaviors: [new ColorOverLife(ramp())]}), {
    drive: (system) => (system.tint = {r: 0.5, g: 1, b: 0.25, a: 0.5}),
});
for (const beamEnd of [undefined, {x: 3, y: 1, z: 2}]) {
    each(`Beam ${beamEnd ? 'to a point' : 'without an end'}`, () => ({renderMode: RenderMode.Beam, worldSpace: true}), {
        drive: (system) => {
            tilted(system);
            system.beamEnd = beamEnd as never;
        },
    });
}

each('Beam, cameraOffset', () => ({renderMode: RenderMode.Beam, worldSpace: true, cameraOffset: 2}), {
    drive: (system) => {
        tilted(system);
        system.beamEnd = {x: 3, y: 1, z: 2} as never;
    },
});

// Start values: read off curves where the emission is in its cycle.
each('start values off curves', () => ({
    looping: true,
    duration: 1,
    startLife: curve(0.4, 0.8, 1.2, 1.6),
    startSpeed: curve(1, 2, 3, 4),
    startSize: new Vector3Function(curve(0.1, 0.2, 0.3, 0.4), constant(1), constant(2)),
    startColor: ramp(),
    emissionOverTime: constant(30),
    emissionBursts: [],
    shape: new CircleEmitter({radius: 1, thickness: 0, mode: EmitterMode.Loop, speed: constant(0.7)}),
}));
each('start tile and flipbook', () => ({
    uTileCount: 4,
    vTileCount: 4,
    startTileIndex: constant(2),
    behaviors: [new FrameOverLife(curve(0, 5, 10, 16))],
}));
/** A curve that goes from 0 to `end` in each of `count` parts of the life. */
const teeth = (count: number, end: number) =>
    new PiecewiseBezier(
        Array.from({length: count}, (_, i): [Bezier, number] => [new Bezier(0, end / 3, (end * 2) / 3, end), i / count])
    );
const flipbooks: Record<string, () => FrameOverLife> = {
    fps: () => new FrameOverLife(constant(0), {fps: 24}),
    'fps, counted': () => new FrameOverLife(constant(1), {fps: 24, frameCount: 8}),
    'fps, looped': () => new FrameOverLife(constant(1), {fps: 24, frameCount: 8, loop: true}),
    // The end of the life, where the last frame stays, or fades into the first in a loop.
    once: () => new FrameOverLife(curve(0, 16, 16, 16)),
    looped: () => new FrameOverLife(curve(0, 16, 16, 16), {loop: true}),
    backwards: () => new FrameOverLife(curve(16, 16, 16, 0)),
    'there and back': () => new FrameOverLife(curve(0, 21, 21, 0)),
    'past the sheet': () => new FrameOverLife(curve(0, 8, 16, 24)),
    'twice through the sheet': () => new FrameOverLife(curve(0, 32, 32, 32)),
    cycles: () => new FrameOverLife(curve(0, 16, 16, 16), {cycles: 3}),
    // Cycles as the Unity exporter writes them.
    'rounds of the curve': () => new FrameOverLife(teeth(3, 15.999)),
    started: () => new FrameOverLife(curve(0, 8, 16, 24), {startFrame: constant(4.5), frameCount: 16}),
    'started, to the last': () => new FrameOverLife(curve(0, 11, 11, 11), {startFrame: constant(5), frameCount: 16}),
    'in a row': () => new FrameOverLife(curve(0, 4, 4, 4), {rowLength: 4, row: 2}),
    'past its row': () => new FrameOverLife(curve(0, 2, 4, 6), {rowLength: 4, row: 2, cycles: 2}),
    'in a segment': () => new FrameOverLife(curve(0, 5, 5, 5), {frameCount: 5}),
};
for (const [name, make] of Object.entries(flipbooks)) {
    each(`FrameOverLife ${name}`, () => ({uTileCount: 4, vTileCount: 4, behaviors: [make()]}), {
        at: [1, 2, 13, 30, 45, 55, 70, 90],
    });
}
// Crossfaded, and back at their own first frame after the last, so that each instance says which cell comes
// next. None is on a whole frame when compared, where rounding alone would decide between two cells.
const rounds: Record<string, () => FrameOverLife> = {
    'a row': () => new FrameOverLife(curve(0, 1.3, 2.7, 4), {rowLength: 4, rowCount: 4, row: 2, cycles: 3}),
    'a row, fps': () => new FrameOverLife(constant(0), {rowLength: 4, rowCount: 4, row: 1, fps: 23.7, frameCount: 4}),
    'a row, looped': () => new FrameOverLife(curve(0, 4, 4, 4), {rowLength: 4, rowCount: 4, row: 2, loop: true}),
    'a row, rounds of the curve': () => new FrameOverLife(teeth(3, 3.999), {rowLength: 4, rowCount: 4, row: 2}),
    // The last frame of the row stays from step 16 on.
    'a row it runs past': () => new FrameOverLife(constant(0), {rowLength: 4, rowCount: 4, row: 3, fps: 11.3}),
    'a segment': () => new FrameOverLife(curve(0, 1.7, 3.3, 5), {startFrame: constant(2.6), frameCount: 5}),
    'a segment, cycles': () => new FrameOverLife(curve(0, 5, 5, 5), {frameCount: 5, cycles: 3}),
    'a segment, looped': () => new FrameOverLife(curve(0, 5, 5, 5), {frameCount: 5, loop: true}),
    'a segment, fps': () => new FrameOverLife(constant(2.4), {fps: 23.7, frameCount: 5}),
    'a segment, fps, once': () => new FrameOverLife(constant(1.6), {fps: 23.7, frameCount: 5, loop: false}),
    // On to the next cell always: the shader itself goes from the last of the sheet to the first.
    'the whole sheet, fps': () => new FrameOverLife(constant(0), {fps: 23.7, frameCount: 16}),
};
for (const [name, make] of Object.entries(rounds)) {
    each(
        `FrameOverLife crossfaded in ${name}`,
        () => ({uTileCount: 4, vTileCount: 4, blendTiles: true, behaviors: [make()]}),
        {at: [1, 2, 13, 30, 45, 55, 70, 90], attribute: ['uvTile', 2]}
    );
}
each(
    'CustomData',
    () => ({
        behaviors: [new CustomData({custom1: {x: curve(0, 1, 2, 3), w: constant(5)}, custom2: {y: twoPieces()}})],
        // Has the instances carry the custom data.
        erosion: {bind: {level: 'custom1.x'}},
    }),
    {attribute: ['customData', 8]}
);

// Emission: by rate and by distance, from an emitter on the move, and as an emitter that is not.
for (const worldSpace of [false, true]) {
    const where = `${worldSpace ? 'world' : 'local'} space`;
    const sweep = () => new CircleEmitter({radius: 0.5, thickness: 0, mode: EmitterMode.Loop, speed: constant(0.7)});
    each(
        `rate, moving, ${where}`,
        () => ({worldSpace, looping: true, emissionBursts: [], emissionOverTime: constant(75), shape: sweep()}),
        {drive: moving}
    );
    each(
        `distance, moving, ${where}`,
        () => ({worldSpace, looping: true, emissionBursts: [], emissionOverDistance: constant(9), shape: sweep()}),
        {drive: moving}
    );
    each(
        `moving under behaviors, ${where}`,
        () => ({
            worldSpace,
            behaviors: [...behaviors['several together'](), new InheritVelocity(constant(0.5), 'current')],
        }),
        {drive: moving}
    );
    each(
        `InheritVelocity initial, ${where}`,
        () => ({
            worldSpace,
            looping: true,
            emissionBursts: [],
            emissionOverTime: constant(75),
            shape: sweep(),
            behaviors: [new InheritVelocity(constant(0.8), 'initial')],
        }),
        {drive: moving}
    );
}
for (const ringBufferMode of ['pauseUntilReplaced', 'loopUntilReplaced'] as const) {
    each(
        `ringBufferMode ${ringBufferMode}`,
        () => ({
            looping: true,
            emissionBursts: [],
            emissionOverTime: constant(75),
            startLife: constant(0.5),
            maxParticles: 60,
            ringBufferMode,
            ringBufferLoopRange: {x: 0.25, y: 0.75},
            shape: new CircleEmitter({radius: 1, thickness: 0, mode: EmitterMode.Loop, speed: constant(0.7)}),
            // As large at one end of the loop as at the other: the CPU still draws the particle it sends
            // back at the end it came from.
            behaviors: [new SizeOverLife(curve(0.5, 1, 1, 0.5)), new RotationOverLife(constant(2))],
        }),
        {at: [10, 40, 70, 120], tolerance: 0.05}
    );
}
each(
    'ringBufferMode of what an ApplyCollision ends',
    () => ({
        looping: true,
        emissionBursts: [],
        emissionOverTime: constant(75),
        maxParticles: 60,
        ringBufferMode: 'pauseUntilReplaced',
        shape: new CircleEmitter({radius: 1, thickness: 0, mode: EmitterMode.Loop, speed: constant(0.7)}),
        behaviors: [
            new ApplyCollision(undefined, 0, {
                planes: [
                    {position: {x: 0, y: -1.8, z: 0}, normal: {x: 0, y: 1, z: 0}},
                    {position: {x: 1.8, y: 0, z: 0}, normal: {x: -1, y: 0.2, z: 0}},
                ],
                lifetimeLoss: 1,
            }),
        ],
    }),
    {at: [10, 40, 70, 120]}
);
each(
    'ringBufferMode of what an ApplyCollision ends in a corner',
    () => ({
        looping: true,
        emissionBursts: [],
        emissionOverTime: constant(75),
        startSpeed: constant(60),
        maxParticles: 60,
        ringBufferMode: 'pauseUntilReplaced',
        shape: new CircleEmitter({radius: 1, thickness: 0, mode: EmitterMode.Loop, speed: constant(0.7)}),
        behaviors: [
            // Some meet both in one step, a unit long, and none has another step of its life left.
            new ApplyCollision(undefined, 0.5, {
                planes: [
                    {position: {x: 1.8, y: 0, z: 0}, normal: {x: -1, y: 0, z: 0}},
                    {position: {x: 0, y: -1.8, z: 0}, normal: {x: 0, y: 1, z: 0}},
                ],
                lifetimeLoss: 0.98,
            }),
        ],
    }),
    {at: [10, 40, 70, 120]}
);
each(
    'ringBufferMode on meshes',
    (scene) => ({
        ...boxGeometry(scene),
        looping: true,
        emissionBursts: [],
        emissionOverTime: constant(75),
        startLife: constant(0.5),
        maxParticles: 60,
        ringBufferMode: 'pauseUntilReplaced',
        shape: new CircleEmitter({radius: 1, thickness: 0, mode: EmitterMode.Loop, speed: constant(0.7)}),
        behaviors: turning(),
    }),
    {at: [10, 40, 70, 120]}
);
each(
    'ringBufferMode, maxParticles lowered',
    () => ({
        looping: true,
        emissionBursts: [],
        emissionOverTime: constant(75),
        startLife: constant(0.5),
        maxParticles: 60,
        ringBufferMode: 'pauseUntilReplaced',
        shape: new CircleEmitter({radius: 1, thickness: 0, mode: EmitterMode.Loop, speed: constant(0.7)}),
    }),
    {at: [10, 40, 60, 70, 120], drive: (system, time) => (system.maxParticles = time > 0.9 ? 25 : 60)}
);

// Particles from elsewhere: from code, and from the particles of another system.
for (const worldSpace of [false, true]) {
    each(
        `emitParticles, ${worldSpace ? 'world' : 'local'} space`,
        () => ({
            worldSpace,
            behaviors: behaviors['several together'](),
            shape: new CircleEmitter({radius: 1, thickness: 0, mode: EmitterMode.Loop, speed: constant(0.7)}),
        }),
        {
            drive: (system, time) => {
                tilted(system);
                const nth = Math.round(time * 60);
                if (nth === 3) {
                    system.emitParticles(1, {position: v(1, 0, 0), velocity: v(0, 3, 0), startSize: 2});
                } else if (nth === 5) {
                    system.emitParticles(1, {startLifetime: 0.4, startColor: rgba(0, 1, 0, 1)});
                } else if (nth % 12 === 0) {
                    system.emitParticles(1, {
                        position: v(0, time, 0),
                        applyShapeToPosition: true,
                        velocity: v(time, 0, 1),
                    });
                }
            },
        }
    );
}
for (const mode of [SubParticleEmitMode.Death, SubParticleEmitMode.Birth, SubParticleEmitMode.Frame]) {
    for (const inherit of [[], ['color', 'size', 'rotation', 'lifetime']] as SubEmitterInheritance[][]) {
        each(
            `sub emitter, ${SubParticleEmitMode[mode]}, ${inherit.length > 0 ? 'inheriting' : 'on its own'}`,
            () => ({
                duration: 0.3,
                worldSpace: true,
                onlyUsedByOther: true,
                emissionOverTime: constant(20),
                emissionBursts: [{time: 0, count: constant(4), cycle: 1, interval: 0.01, probability: 1}],
                // Birth and Frame emissions start their rate's particles at random points of an arc.
                shape: new EdgeEmitter({radius: 0}),
                startLife: constant(0.4),
                behaviors: behaviors['several together'](),
            }),
            {
                at: [2, 20, 45, 60],
                start: (system, renderer) => {
                    const parent = new ParticleSystem({
                        ...ring(),
                        emissionBursts: [{time: 0, count: constant(5), cycle: 1, interval: 0.01, probability: 1}],
                        startLife: constant(0.5),
                        startSpeed: constant(3),
                        startSize: constant(0.8),
                        renderMode: RenderMode.HorizontalBillBoard,
                        behaviors: [new ColorOverLife(ramp()), new SizeOverLife(twoPieces())],
                        scene: system.emitter.getScene(),
                    });
                    parent.behaviors.push(
                        new EmitSubParticleSystem(parent, true, system.emitter, mode, 1, inherit, false)
                    );
                    renderer.addSystem(parent);
                    return () => parent.dispose();
                },
            }
        );
    }
}

// What happens to a system while it plays.
each(
    'started before its kernels are ready',
    () => ({behaviors: [...behaviors['several together'](), new GravityForce(v(0.3, 0.2, 0.5), 1)]}),
    {
        cold: true,
        at: [30, 45],
    }
);
each('far more particles than its own emission has', () => ({behaviors: behaviors['several together']()}), {
    at: [10, 40],
    drive: (system, time) => {
        const nth = Math.round(time * 60);
        if (nth > 1 && nth < 10) {
            for (let i = 0; i < 90; i++) {
                system.emitParticles(1, {position: v(i / 90, nth, 0), velocity: v(0, i / 30, 1)});
            }
        }
    },
});
each('a behavior more while it plays', () => ({behaviors: [new ApplyForce(v(0, -3, 0), constant(1))]}), {
    drive: (system, time) => {
        if (time === 0) {
            system.behaviors.length = 1;
        } else if (time > 0.4 && system.behaviors.length === 1) {
            system.behaviors.push(new ColorOverLife(ramp()));
        }
    },
});
each(
    'a mesh the behaviors come to turn while it plays',
    (scene) => ({...boxGeometry(scene), behaviors: [new ApplyForce(v(0, -3, 0), constant(1))]}),
    {
        drive: (system, time) => {
            if (time === 0) {
                system.behaviors = system.behaviors.slice(-1);
            } else if (time > 0.4 && system.behaviors.length === 1) {
                system.behaviors.unshift(new OrbitOverLife(constant(2)), new RotationOverLife(constant(3)));
            }
        },
    }
);
each('numbers changed while it plays', () => ({behaviors: [new ApplyForce(v(0, -3, 0), constant(1))]}), {
    drive: (system, time) => {
        const force = system.behaviors[0] as ApplyForce;
        force.magnitude = constant(1 + time * 3);
        system.startColor = new ConstantColor(rgba(time, 1, 0, 1));
    },
});
each('cleared while it plays', () => ({looping: true, duration: 0.5}), {
    at: [5, 20, 60],
    drive: (system, time) => {
        if (Math.round(time * 60) === 15) {
            system.clear();
        }
    },
});
each(
    'maxParticles',
    () => ({
        looping: true,
        emissionBursts: [],
        emissionOverTime: constant(200),
        maxParticles: 50,
        shape: new CircleEmitter({radius: 1, thickness: 0, mode: EmitterMode.Loop, speed: constant(0.7)}),
    }),
    {at: [10, 40, 90]}
);

// Particles that follow one another: each is there, at the end of its life, until the next one is.
// They stand still, as the box around a single one that moves is mostly the way the GPU allows it.
const frames = (first: number, count: number) => Array.from({length: count}, (_, i) => first + i);
const following: Record<string, () => Partial<ParticleSystemParameters>> = {
    'a rate': () => ({
        emissionOverTime: constant(1 / 0.3),
        emissionBursts: [],
        // A burst's place on the circle goes by its number, a rate's is rolled; this one goes by the time.
        shape: new CircleEmitter({radius: 1, thickness: 0, mode: EmitterMode.Loop, speed: constant(0.7)}),
    }),
    'a burst each loop': () => ({
        duration: 0.3,
        emissionBursts: [{time: 0, count: constant(1), cycle: 1, interval: 0.01, probability: 1}],
    }),
};
for (const [from, emission] of Object.entries(following)) {
    each(
        `one after another, from ${from}`,
        () => ({
            looping: true,
            startLife: constant(0.3),
            startSpeed: constant(0),
            behaviors: [new SizeOverLife(curve(0.7, 1, 0.8, 0.5))],
            ...emission(),
        }),
        {at: frames(24, 24)}
    );
    // Each dies in the step the next one is born in, and leaves it its place.
    each(
        `one after another, from ${from}, maxParticles`,
        () => ({looping: true, startLife: constant(0.31), startSpeed: constant(0), ...emission(), maxParticles: 1}),
        {at: frames(24, 24)}
    );
}

// By a rate, so that each spawn goes on where the one before it stopped, in the middle of a row.
each('Grid, cell by cell', () => ({
    looping: true,
    emissionBursts: [],
    emissionOverTime: constant(75),
    shape: new GridEmitter({width: 4, height: 2, column: 8, row: 5, sampling: GridSampling.Sequential}),
}));

// Shapes and generators that roll.
const {Random} = EmitterMode;
const shapes: Record<string, Make> = {
    Point: () => ({shape: new PointEmitter()}),
    Sphere: () => ({shape: new SphereEmitter({radius: 2, thickness: 0.4, arc: 4})}),
    Hemisphere: () => ({shape: new HemisphereEmitter({radius: 2, thickness: 1})}),
    Circle: () => ({shape: new CircleEmitter({radius: 2, thickness: 0.5, arc: 3, mode: Random})}),
    'Circle, spread': () => ({shape: new CircleEmitter({radius: 2, thickness: 0.5, spread: 0.125})}),
    Cone: () => ({shape: new ConeEmitter({radius: 1, angle: 0.6, thickness: 0.7})}),
    'Cone volume': () => ({shape: new ConeEmitter({radius: 1, angle: 0.6, emitFrom: ConeEmitFrom.Volume, length: 4})}),
    Donut: () => ({shape: new DonutEmitter({radius: 3, donutRadius: 0.5, thickness: 0.5})}),
    Edge: () => ({shape: new EdgeEmitter({radius: 3})}),
    Rectangle: () => ({shape: new RectangleEmitter({width: 4, height: 2, thickness: 0.3})}),
    Box: () => ({shape: new BoxEmitter({width: 1, height: 2, depth: 3})}),
    'Box shell': () => ({
        shape: new BoxEmitter({
            width: 1,
            height: 2,
            depth: 3,
            emitFrom: BoxEmitFrom.Shell,
            boxThickness: [0.2, 0.3, 0.1],
        }),
    }),
    'Box edge': () => ({shape: new BoxEmitter({width: 1, height: 2, depth: 3, emitFrom: BoxEmitFrom.Edge})}),
    Grid: () => ({shape: new GridEmitter({width: 4, height: 2, column: 8, row: 5})}),
    'Cone, moved, turned and scaled': () => {
        const shape = new ConeEmitter({radius: 1, angle: 0.6, thickness: 0.7});
        shape.transform = new ShapeTransform(v(3, -1, 2), {x: 0.5, y: 0.5, z: -0.5, w: 0.5}, v(1, 2, -0.5));
        return {shape};
    },
    MeshSurface: (scene) => {
        const mesh = CreateBox('surface', {width: 1, height: 2, depth: 3}, scene);
        mesh.isVisible = false;
        return {shape: new MeshSurfaceEmitter(mesh)};
    },
};
for (const [name, make] of Object.entries(shapes)) {
    for (const worldSpace of [false, true]) {
        spread(`${name} (${worldSpace ? 'world' : 'local'} space)`, (scene) => ({...make(scene), worldSpace}), {
            drive: tilted,
            at: [1, 40],
        });
    }
}
const other = () =>
    new Gradient(
        [
            [{r: 0, g: 1, b: 0.4}, 0],
            [{r: 1, g: 1, b: 0}, 1],
        ],
        [
            [0.2, 0],
            [0.9, 1],
        ]
    );
const rolled: Record<string, Make> = {
    'start intervals': () => ({
        startSpeed: new IntervalValue(1, 5),
        startSize: new IntervalValue(0.2, 1),
        startRotation: new IntervalValue(-1, 2),
        startColor: new ColorRange(rgba(1, 0, 0, 1), rgba(0, 1, 0.5, 0.2)),
    }),
    'start size axes': () => ({
        startSize: new Vector3Function(new IntervalValue(0.2, 1), new IntervalValue(1, 2), constant(3)),
        startColor: new RandomColor(rgba(1, 0, 0, 1), rgba(0, 1, 0.5, 0.2)),
    }),
    'start colour between gradients': () => ({startColor: new RandomColorBetweenGradient(ramp(), other())}),
    flip: () => ({flip: {x: 0.3, y: 0.8} as never}),
    'behaviors with intervals': () => ({
        behaviors: [
            new ApplyForce(v(0, -3, 0), new IntervalValue(1, 3)),
            new RotationOverLife(new IntervalValue(-2, 2)),
            new ForceOverLife(new IntervalValue(-3, 3), new IntervalValue(-3, 3), constant(0), 'world', true),
            new ColorOverLife(new RandomColorBetweenGradient(ramp(), other())),
        ],
    }),
    'a size between curves': () => ({
        behaviors: [new SizeOverLife(new RandomBetweenCurves(twoPieces(), curve(2, 1, 1, 2)))],
    }),
    'one generator in several places': () => {
        const shared = new IntervalValue(-3, 3);
        return {
            startSpeed: constant(0),
            // Goes one way or the other as a whole: where x is, y and z are.
            behaviors: [
                new ApplyForce(v(1, 0, 0), shared),
                new ForceOverLife(constant(0), shared, constant(0)),
                new VelocityOverLife(constant(0), constant(0), shared),
                new ApplyForce(v(-1, 0, 0), shared),
            ],
        };
    },
    'Noise, several': () => ({
        behaviors: [
            new Noise(constant(1.5), constant(2), constant(1), constant(0.5)),
            new Noise(constant(4), constant(1), constant(0.5), constant(0.5), constant(1)),
        ],
        shape: new CircleEmitter({radius: 0.1}),
        startSpeed: constant(0),
    }),
    Noise: () => ({
        behaviors: [new Noise(constant(1.5), constant(2), constant(1), constant(0.5), constant(0.3))],
        shape: new CircleEmitter({radius: 0.1}),
        startSpeed: constant(0),
    }),
    'Noise, remapped': () => ({
        behaviors: [new Noise(constant(1.5), constant(2), constant(1), constant(0.5), constant(0), curve(0, 0, 1, 1))],
        shape: new CircleEmitter({radius: 0.1}),
        startSpeed: constant(0),
    }),
    'Noise on meshes': (scene) => ({
        ...boxGeometry(scene),
        behaviors: [new Noise(constant(1.5), constant(2), constant(1), constant(0.5))],
    }),
    ChangeEmitDirection: () => ({
        behaviors: [new ChangeEmitDirection(new IntervalValue(0, 0.8))],
        shape: new ConeEmitter({radius: 0, angle: 0}),
    }),
    RandomizeDirection: () => ({
        behaviors: [new RandomizeDirection(0.4)],
        shape: new ConeEmitter({radius: 0, angle: 0}),
    }),
    'random turns': (scene) => ({...boxGeometry(scene), startRotation: new RandomQuatGenerator()}),
    'random turns over life': (scene) => ({
        ...boxGeometry(scene),
        behaviors: [
            new Rotation3DOverLife(new EulerGenerator(new IntervalValue(0, 2), constant(1), new IntervalValue(-3, 0))),
        ],
    }),
    'random flipbook': () => ({
        uTileCount: 4,
        vTileCount: 4,
        startTileIndex: new IntervalValue(0, 3),
        behaviors: [new FrameOverLife(constant(0), {fps: 24, frameCount: 16, random: true})],
    }),
};
for (const [name, make] of Object.entries(rolled)) {
    spread(name, make, {at: [1, 40, 80]});
}
spread(
    'any row crossfaded from any frame',
    () => ({
        uTileCount: 4,
        vTileCount: 4,
        blendTiles: true,
        behaviors: [
            // From its last frame on, a row stays there.
            new FrameOverLife(new IntervalValue(0, 4), {
                fps: 24,
                startFrame: new IntervalValue(0, 2),
                frameCount: 2,
                rowLength: 4,
                rowCount: 4,
                randomRow: true,
            }),
        ],
    }),
    {at: [1, 40, 80], attribute: ['uvTile', 2]}
);

/** The behavior a case has taken out of each of its systems. */
const removed = new WeakMap<ParticleSystem, Behavior>();

// Noise takes back each step what it added the step before, so it shows when what it keeps is lost.
const noisy = (): Partial<ParticleSystemParameters> => ({
    behaviors: [new Noise(constant(1.5), constant(2), constant(1), constant(0.5))],
    shape: new CircleEmitter({radius: 0.1}),
    startSpeed: constant(0),
});
spread('Noise replaced by its copy while it plays', noisy, {
    at: [1, 40, 80],
    drive: (system, time) => {
        if (time > 0.3 && time < 0.4) {
            system.behaviors = system.behaviors.map((behavior) => behavior.clone());
        }
    },
});
spread('Noise turned off and on around another edit', noisy, {
    // Not right after it is on again: all of it at once is a jump the bounds are not padded for.
    at: [1, 80],
    drive: (system, time) => {
        const noise = system.behaviors[system.behaviors.length - 1] as Noise;
        const off = time > 0.3 && time < 0.6;
        noise.positionAmount = constant(off ? 0 : 1);
        noise.rotationAmount = constant(off ? 0 : 0.5);
        const edited = time > 0.45;
        if (edited !== system.behaviors.length > 1) {
            system.behaviors = edited ? [new SizeOverLife(twoPieces()), noise] : [noise];
        }
    },
});

spread('Noise taken out and put back', noisy, {
    at: [1, 80],
    drive: (system, time) => {
        const out = time > 0.3 && time < 0.6;
        if (out !== system.behaviors[0] instanceof SizeOverLife) {
            const kept = system.behaviors[0];
            system.behaviors = [out ? new SizeOverLife(curve(1, 1, 1, 1)) : removed.get(system)!];
            removed.set(system, kept);
        }
    },
});

// The order a `sortMode` has the particles drawn in. They are born one after another, as a burst has one
// age and no order by it, and turn at a steady speed, by which the page tells how old each is.
const queue = (): Partial<ParticleSystemParameters> => ({
    looping: true,
    emissionBursts: [],
    emissionOverTime: constant(75),
    shape: new CircleEmitter({radius: 1, thickness: 0, mode: EmitterMode.Loop, speed: constant(0.7)}),
    behaviors: [new ApplyForce(v(0, -2, 1), constant(1)), new RotationOverLife(constant(2))],
});
const byAge = ['oldestInFront', 'youngestInFront'] as const;
for (const [name, make] of Object.entries<Make>({...modes, Beam: () => ({renderMode: RenderMode.Beam})})) {
    for (const worldSpace of [false, true]) {
        each(
            `sortMode distance, ${name}, ${worldSpace ? 'world' : 'local'} space`,
            (scene) => ({...queue(), ...make(scene), worldSpace, sortMode: 'distance'}),
            {drive: tilted, at: [13, 45, 110]}
        );
    }
}
for (const sortMode of byAge) {
    for (const worldSpace of [false, true]) {
        each(
            `sortMode ${sortMode}, ${worldSpace ? 'world' : 'local'} space`,
            () => ({...queue(), worldSpace, sortMode}),
            {drive: tilted, at: [13, 45, 110]}
        );
    }
}
// With nothing done to them while they play, so that a warm-up has to have made all it takes.
for (const sortMode of ['distance', ...byAge] as const) {
    each(
        `sortMode ${sortMode}, left alone`,
        () => {
            const shape = new CircleEmitter({radius: 1, thickness: 0, mode: EmitterMode.Loop, speed: constant(0.7)});
            shape.transform = new ShapeTransform(v(3, 1, 2), {x: 0.5, y: 0.5, z: -0.5, w: 0.5}, v(1, 1, 1));
            return {...queue(), shape, sortMode};
        },
        {at: [13, 45, 110]}
    );
}
each('sortMode distance, cameraOffset', () => ({...queue(), cameraOffset: 4, sortMode: 'distance'}), {
    drive: tilted,
    at: [13, 45, 110],
});
each('sortMode distance, from a camera that moves', () => ({...queue(), sortMode: 'distance'}), {
    at: [13, 45, 80, 110],
    start: (system) => {
        const camera = system.emitter.getScene().activeCamera!;
        const position = camera.position.clone();
        return () => camera.position.copyFrom(position);
    },
    drive: (system, time) => {
        // To the other side and back.
        const around = new BVector3(Math.sin(time * 4), 0.3, Math.cos(time * 4));
        system.emitter.getScene().activeCamera!.position.copyFrom(around.scaleInPlace(-20));
    },
});
for (const ringBufferMode of ['pauseUntilReplaced', 'loopUntilReplaced'] as const) {
    each(
        `sortMode distance, ringBufferMode ${ringBufferMode}`,
        () => ({
            ...queue(),
            startLife: constant(0.5),
            maxParticles: 60,
            ringBufferMode,
            ringBufferLoopRange: {x: 0.25, y: 0.75},
            sortMode: 'distance',
        }),
        {drive: tilted, at: [10, 40, 70, 120], tolerance: 0.05}
    );
}
each(
    'sortMode distance, ApplyCollision lifetimeLoss',
    () => ({
        ...queue(),
        behaviors: behaviors['ApplyCollision lifetimeLoss'](),
        sortMode: 'distance',
    }),
    {drive: tilted, at: [13, 45, 110], tolerance: 0.02}
);
each('sortMode, another while it plays', () => ({...queue(), sortMode: 'distance'}), {
    at: [20, 45, 70, 110],
    drive: (system, time) => {
        tilted(system);
        system.sortMode = time < 0.5 ? 'distance' : time < 0.9 ? 'youngestInFront' : time < 1.4 ? 'none' : 'distance';
    },
});
each('sortMode of far more particles than its own emission has', () => ({...queue(), sortMode: 'distance'}), {
    at: [10, 40],
    drive: (system, time) => {
        tilted(system);
        const nth = Math.round(time * 60);
        if (nth > 1 && nth < 8) {
            for (let i = 0; i < 60; i++) {
                system.emitParticles(1, {position: v(i / 30, nth, i / 20), velocity: v(0, i / 30, 1)});
            }
        }
    },
});
// Enough for several blocks of keys, and for more of those than a workgroup of the sort takes.
for (const sortMode of ['distance', ...byAge] as const) {
    for (const count of [5000, 20000]) {
        spread(
            `sortMode ${sortMode}, ${count} particles`,
            () => ({
                looping: true,
                prewarm: true,
                duration: 2,
                emissionBursts: [],
                emissionOverTime: constant(count / 1.6),
                shape: new SphereEmitter({radius: 3, thickness: 1}),
                behaviors: [new RotationOverLife(constant(2))],
                sortMode,
            }),
            {at: [1, 20]}
        );
    }
}

// Classes of an author's own, with their work in WGSL beside the JavaScript (`gpuCustomCode.ts`).
const custom = (name: string, make: Make, more: Partial<ParityCase> = {}) => each(`Custom code: ${name}`, make, more);
const pulse = () => new Pulse(0.3, curve(2, 1, 3, 0.5));
const force = () => new ApplyForce(v(0, -3, 1), constant(2));
const placed = () => new ShapeTransform(v(1, -2, 0.5), {x: 0.5, y: -0.5, z: 0.5, w: 0.5}, v(3, 0.5, 1));
const written: Record<string, () => Behavior[]> = {
    'a number': () => [new Drag(1.5)],
    'before and after a stock behavior': () => [new Drag(3), force(), new Drag(1)],
    'a constant': () => [new Updraft(constant(4))],
    'a curve and a gradient': () => [new Updraft(curve(0, 9, -9, 20), ramp())],
    'a generator of its own in one': () => [new Updraft(new Pulse(-3, pulse()), new Dim(ramp(), pulse()))],
    'memory, a clock and an early return': () => [new Whirl(), force()],
    'a size and a colour': () => [new Swell()],
    'a size and a colour after stock ones': () => [
        new SizeOverLife(twoPieces()),
        new ColorOverLife(ramp()),
        new Swell(),
    ],
    'a size and a colour before stock ones': () => [
        new Swell(),
        new SizeOverLife(twoPieces()),
        new ColorOverLife(ramp()),
    ],
    'a size and a colour between stock ones': () => [
        new ColorOverLife(ramp()),
        new Swell(),
        force(),
        new SizeBySpeed(curve(0, 1, 2, 3), new IntervalValue(1, 4)),
    ],
    'an early end': () => [new Floor(-1.23), force(), new SizeOverLife(twoPieces())],
    'a size that hits a plane': () => [
        new ApplyForce(v(0, -5, 0), constant(1)),
        new Swell(),
        new ApplyCollision(undefined, 0.6, {
            planes: [{position: {x: 0, y: -1.4, z: 0}, normal: {x: 0, y: 1, z: 0}}],
            radiusScale: 0.8,
        }),
        new Drag(0.5),
    ],
    'a generator': () => [new SizeOverLife(pulse()), new ColorOverLife(new Dim(ramp(), pulse()))],
    'generators in one another': () => [
        new SizeOverLife(new Pulse(1, pulse())),
        new ColorOverLife(new Dim(new Dim(ramp(), pulse()), new Pulse(0, pulse()))),
    ],
    'a generator for the motion': () => [
        new ForceOverLife(pulse(), constant(1), pulse(), 'local'),
        new SpeedOverLife(pulse()),
        new RotationOverLife(pulse()),
    ],
    'a generator by the speed': () => [
        force(),
        new SizeBySpeed(pulse(), new IntervalValue(0, 6)),
        new ColorBySpeed(new Dim(ramp(), constant(0.2)), new IntervalValue(0, 6)),
    ],
    // Nothing of the first is called: a table it alone reads would void the whole frame.
    'a generator whose size is replaced': () => [
        new SizeOverLife(pulse()),
        new SizeOverLife(new Vector3Function(constant(1), constant(2), constant(1))),
    ],
    'a generator whose colour is replaced': () => [
        new ColorOverLife(new Dim(ramp(), pulse())),
        new ColorOverLife(new Dim(new ConstantColor(rgba(1, 0.5, 0, 1)), constant(0.1))),
    ],
};
for (const [name, make] of Object.entries(written)) {
    for (const worldSpace of [false, true]) {
        custom(`${name} (${worldSpace ? 'world' : 'local'} space)`, () => ({behaviors: make(), worldSpace}), {
            drive: tilted,
            tolerance: name.endsWith('a plane') ? 0.02 : undefined,
        });
    }
}
const everything = () => [
    new Whirl(),
    new SizeOverLife(new Vector3Function(pulse(), constant(1), pulse())),
    new Swell(),
    new ColorOverLife(new Dim(ramp(), pulse())),
    force(),
    new Drag(2),
    new RotationOverLife(pulse()),
];
const drawnModes: Record<string, Make> = {...modes, Beam: () => ({renderMode: RenderMode.Beam})};
for (const [name, make] of Object.entries(drawnModes)) {
    for (const worldSpace of [false, true]) {
        custom(
            `all of it, ${name}, ${worldSpace ? 'world' : 'local'} space`,
            (scene) => ({behaviors: everything(), worldSpace, ...make(scene)}),
            {drive: worldSpace ? mirrored : tilted}
        );
    }
}
for (const scalingMode of ['local', 'hierarchy', 'shape'] as const) {
    for (const worldSpace of [false, true]) {
        custom(
            `a shape, ${worldSpace ? 'world' : 'local'} space, scalingMode ${scalingMode}`,
            () => ({shape: new Nozzle(placed()), behaviors: [force()], worldSpace, scalingMode}),
            {drive: worldSpace ? moving : tilted}
        );
    }
}
custom('a shape at no speed', () => ({shape: new Nozzle(), startSpeed: constant(0), behaviors: [force()]}));
custom('a shape with a generator', () => ({
    shape: new Nozzle(placed(), new Pulse(1, pulse())),
    behaviors: [new Drag(1)],
}));
custom('a shape, one after another', () => ({
    ...queue(),
    shape: new Nozzle(placed(), curve(1, 2, 3, 4)),
}));
custom(
    'a shape, StretchedBillBoard',
    (scene) => ({shape: new Nozzle(placed()), behaviors: [force()], ...modes.StretchedBillBoard(scene)}),
    {drive: tilted}
);
custom(
    'a shape, Mesh about the way it sends them',
    (scene) => ({
        ...boxGeometry(scene),
        shape: new Nozzle(placed()),
        rotationAxis: 'emission',
        startSpeed: constant(-2),
        behaviors: [new RotationOverLife(constant(3))],
    }),
    {drive: tilted}
);
for (const sortMode of ['distance', ...byAge] as const) {
    custom(
        `sortMode ${sortMode}`,
        () => ({
            ...queue(),
            behaviors: [force(), new Drag(1), new Swell(), new RotationOverLife(constant(2))],
            sortMode,
        }),
        {drive: tilted, at: [13, 45, 110]}
    );
}
custom(
    'sortMode distance, with an early end',
    () => ({...queue(), behaviors: [new Floor(-0.6), ...queue().behaviors!], sortMode: 'distance'}),
    {drive: tilted, at: [13, 45, 110]}
);
for (const ringBufferMode of ['pauseUntilReplaced', 'loopUntilReplaced'] as const) {
    custom(
        `ringBufferMode ${ringBufferMode}`,
        () => ({
            ...queue(),
            startLife: constant(0.5),
            maxParticles: 60,
            ringBufferMode,
            ringBufferLoopRange: {x: 0.25, y: 0.75},
            behaviors: [new SizeOverLife(pulse()), new Swell(), new Drag(1)],
        }),
        {drive: tilted, at: [10, 40, 70, 120], tolerance: 0.05}
    );
}
custom('an input edited while it plays', () => ({behaviors: [new Drag(0), new Updraft(constant(1))]}), {
    drive: (system, time) => {
        const [drag, updraft] = system.behaviors as [Drag, Updraft];
        drag.drag = time * 4;
        updraft.strength = constant(time * 9);
    },
});

const customSpread = (name: string, make: Make, more: Partial<ParityCase> = {}) =>
    spread(`Custom code: ${name}`, make, {at: [1, 40, 80], ...more});
for (const worldSpace of [false, true]) {
    const space = `${worldSpace ? 'world' : 'local'} space`;
    customSpread(`random numbers, ${space}`, () => ({behaviors: [new Jitter()], worldSpace}), {drive: tilted});
    customSpread(`random numbers in a shape, ${space}`, () => ({shape: new Strip(placed()), worldSpace}), {
        drive: tilted,
    });
}
customSpread('random numbers on meshes, with an early end', (scene) => ({
    ...boxGeometry(scene),
    startRotation: new IntervalValue(-1, 2),
    behaviors: [new Jitter(), new Floor(-1.5), new Drag(1)],
}));
customSpread('a random range in a generator', () => ({
    behaviors: [
        new SizeOverLife(new Ebb(new Ebb(new IntervalValue(1, 4)))),
        new ColorOverLife(new Dim(new ConstantColor(rgba(1, 0.8, 0.6, 1)), new Ebb(new IntervalValue(0, 0.9)))),
    ],
}));
customSpread('a random range in a behavior and a shape', () => ({
    behaviors: [new Updraft(new Ebb(new IntervalValue(-6, 6)))],
    shape: new Nozzle(placed(), new IntervalValue(0.5, 3)),
}));
customSpread(
    'sortMode distance, 5000 particles',
    () => ({
        looping: true,
        prewarm: true,
        duration: 2,
        emissionBursts: [],
        emissionOverTime: constant(5000 / 1.6),
        shape: new Strip(placed()),
        behaviors: [new Jitter()],
        sortMode: 'distance',
    }),
    {at: [1, 20]}
);

export const PARITY_CASES: readonly ParityCase[] = cases;
