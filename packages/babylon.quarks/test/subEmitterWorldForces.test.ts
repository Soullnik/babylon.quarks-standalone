import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Quaternion as BQuaternion, Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {Scene} from '@babylonjs/core/scene';
import {
    ApplyForce,
    AxisAngleGenerator,
    Behavior,
    ColorOverLife,
    ConeEmitter,
    ConstantValue,
    EmitSubParticleSystem,
    ForceOverLife,
    Gradient,
    InheritVelocity,
    LimitSpeedOverLife,
    Matrix3,
    OrbitOverLife,
    PointEmitter,
    Quaternion,
    ShapeTransform,
    SubParticleEmitMode,
    Vector3,
    Vector3Function,
    VelocityOverLife,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {SharedEffect} from '../src/SharedEffect';
import {RenderMode} from '../src/VFXBatch';

/**
 * Forces and velocities authored in world space, in a sub emitter simulated in local space: each
 * of its particles lives in the frame of its own parent particle, so that is the frame the world's
 * axes have to be taken into.
 */
const STEP = 1 / 60;
let engine: NullEngine;
let scene: Scene;

beforeEach(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
});

afterEach(() => {
    scene.dispose();
    engine.dispose();
});

function system(parameters: Partial<ParticleSystemParameters> = {}): ParticleSystem {
    return new ParticleSystem({
        scene,
        duration: 10,
        looping: true,
        startLife: new ConstantValue(10),
        startSpeed: new ConstantValue(0),
        startSize: new ConstantValue(1),
        emissionOverTime: new ConstantValue(0),
        emissionBursts: [{time: 0, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1}],
        shape: new PointEmitter(),
        renderMode: RenderMode.BillBoard,
        texture: null,
        worldSpace: false,
        ...parameters,
    });
}

interface Pose {
    /** The turn of the parent particle, about Z for a billboard. */
    turn?: number;
    /** The same about another axis, for a mesh. */
    axis?: Vector3;
    scale?: [number, number, number];
    emitterTurn?: BQuaternion;
}

function parentOf(
    child: ParticleSystem,
    {turn = 0, axis, scale = [1, 1, 1], emitterTurn}: Pose,
    settings: Partial<ParticleSystemParameters> = {},
    useVelocityAsBasis = false
): ParticleSystem {
    const parent = system({
        renderMode: axis === undefined ? RenderMode.BillBoard : RenderMode.Mesh,
        startRotation:
            axis === undefined ? new ConstantValue(turn) : new AxisAngleGenerator(axis, new ConstantValue(turn)),
        ...settings,
    });
    parent.emitter.position.set(3, 4, 5);
    parent.emitter.scaling.set(...scale);
    parent.emitter.rotationQuaternion = emitterTurn ?? null;
    parent.emitter.computeWorldMatrix(true);
    parent.addBehavior(new EmitSubParticleSystem(parent, useVelocityAsBasis, child.emitter, SubParticleEmitMode.Birth));
    return parent;
}

function play(...systems: ParticleSystem[]): BatchedRenderer {
    const renderer = new BatchedRenderer('world-forces', scene);
    for (const ps of systems) renderer.addSystem(ps);
    for (const ps of systems) ps.play();
    for (let i = 0; i < 2; i++) renderer.update(STEP);
    return renderer;
}

/** Where the particles of `ps` are in the world. */
function places(ps: ParticleSystem): Vector3[] {
    return ps.particles
        .slice(0, ps.particleNum)
        .map((p) => p.position.clone().applyMatrix4(p.parentMatrix ?? ps.emitter.matrixWorld));
}

/** The way the particles of `child` go in the world in some steps, each with its parent in one of `poses`. */
function ways(behaviors: () => Behavior[], poses: Pose[], settings: Partial<ParticleSystemParameters> = {}): Vector3[] {
    const child = system(settings);
    for (const behavior of behaviors()) child.addBehavior(behavior);
    const renderer = play(...poses.map((pose) => parentOf(child, pose)), child);
    expect(child.particleNum).toBe(poses.length);
    const from = places(child);
    for (let i = 0; i < 20; i++) renderer.update(STEP);
    const gone = places(child).map((to, i) => to.sub(from[i]));
    renderer.dispose();
    return gone;
}

const poses: Array<[string, Pose]> = [
    ['as it is', {}],
    ['turned a quarter', {turn: Math.PI / 2}],
    ['turned by some angle', {turn: 0.7}],
    ['a mesh turned in 3D', {turn: 2, axis: new Vector3(1, 2, -1).normalize()}],
    ['from a turned emitter', {turn: 0.4, emitterTurn: BQuaternion.RotationYawPitchRoll(0.5, 1.3, 0.7)}],
    ['from an emitter of another size', {turn: 1, scale: [2, 2, 2]}],
    ['from a stretched emitter', {turn: 0.7, scale: [1, 3, 0.5]}],
    ['from a mirrored emitter', {turn: Math.PI / 2, scale: [-1, 1, 1]}],
    ['from a flattened emitter', {turn: 0.7, axis: new Vector3(1, 1, 0).normalize(), scale: [1, 1, 0]}],
];

const DOWN = new Vector3(0, -1, 0);
/** The same force that each behavior with a world space gives, in units per second squared. */
const forces: Array<[string, () => Behavior[]]> = [
    ['ApplyForce', () => [new ApplyForce(DOWN, 6, 'world', false)]],
    ['ForceOverLife', () => [new ForceOverLife(0, -6, 0, 'world', false, false)]],
    ['ApplyForce among others', () => [new ColorOverLife(new Gradient()), new ApplyForce(DOWN, 6, 'world', false)]],
];

describe('a world force in a local-space sub emitter', () => {
    describe.each(forces)('%s', (_, behaviors) => {
        it.each(poses)('pulls straight down by its own strength with the parent %s', (_name, pose) => {
            const [way] = ways(behaviors, [pose]);
            const [plain] = ways(behaviors, [{}]);
            expect(plain.y).toBeLessThan(-0.1);
            expect(way.x).toBeCloseTo(0, 5);
            expect(way.y).toBeCloseTo(plain.y, 5);
            expect(way.z).toBeCloseTo(0, 5);
        });
    });

    it('takes each particle of one system by its own frame', () => {
        const gone = ways(
            forces[0][1],
            poses.map(([, pose]) => pose)
        );
        for (const way of gone) {
            expect(way.x).toBeCloseTo(0, 5);
            expect(way.y).toBeCloseTo(gone[0].y, 5);
            expect(way.z).toBeCloseTo(0, 5);
        }
    });

    it.each(poses)('scales with the frame by default, and still pulls down, with the parent %s', (_name, pose) => {
        const scaled = () => [new ApplyForce(DOWN, 6), new ForceOverLife(0, -6, 0)];
        const [way] = ways(scaled, [{...pose, emitterTurn: undefined}]);
        const [plain] = ways(scaled, [{}]);
        expect(way.x).toBeCloseTo(0, 5);
        expect(way.y).toBeCloseTo(plain.y * Math.abs(pose.scale?.[1] ?? 1), 5);
        expect(way.z).toBeCloseTo(0, 5);
    });

    it.each([
        ['stretched billboard', {renderMode: RenderMode.StretchedBillBoard}],
        ['mesh', {renderMode: RenderMode.Mesh}],
        ['trail', {renderMode: RenderMode.Trail, rendererEmitterSettings: {startLength: new ConstantValue(8)}}],
    ])('does in a %s as in a billboard', (_name, settings) => {
        const [way] = ways(forces[0][1], [{turn: 1}], settings);
        const [plain] = ways(forces[0][1], [{turn: 1}]);
        expect(way.distanceTo(plain)).toBeLessThan(1e-5);
        expect(way.x).toBeCloseTo(0, 5);
    });

    it.each([
        ['useVelocityAsBasis', {}, true],
        [
            'a parent drawn as a trail',
            {renderMode: RenderMode.Trail, rendererEmitterSettings: {startLength: new ConstantValue(8)}},
            false,
        ],
    ])('pulls straight down in a frame along the flight of the parent: %s', (_name, settings, basis) => {
        const child = system();
        child.addBehavior(new ApplyForce(DOWN, 6, 'world', false));
        // A cone without an angle sends every parent along the Z axis of its shape, turned here to the side.
        const sideways = new ConeEmitter({
            radius: 0,
            angle: 0,
            transform: new ShapeTransform(undefined, new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 1.2)),
        });
        const flying = {startSpeed: new ConstantValue(2), shape: sideways, ...settings};
        const parent = parentOf(child, {}, flying, basis);
        const renderer = play(parent, child);
        const {elements} = child.particles[0].parentMatrix!;
        expect(elements[8]).toBeCloseTo(Math.sin(1.2), 5);
        expect(elements[10]).toBeCloseTo(Math.cos(1.2), 5);
        // The particle rides along with its parent: what the force does is the way between the two.
        const apart = () => places(child)[0].sub(places(parent)[0]);
        const from = apart();
        for (let i = 0; i < 20; i++) renderer.update(STEP);
        const way = apart().sub(from);
        const [plain] = ways(forces[0][1], [{}]);
        expect(way.x).toBeCloseTo(0, 5);
        expect(way.y).toBeCloseTo(plain.y, 5);
        expect(way.z).toBeCloseTo(0, 5);
        renderer.dispose();
    });

    it('goes on pulling down as the parent turns after the birth', () => {
        const child = system();
        child.addBehavior(new ApplyForce(DOWN, 6, 'world', false));
        const parent = parentOf(child, {});
        const renderer = play(parent, child);
        const {velocity} = child.particles[0];
        for (const roll of [0.5, 1.5, 3]) {
            parent.emitter.rotationQuaternion = BQuaternion.RotationAxis(BVector3.Forward(), roll);
            parent.emitter.computeWorldMatrix(true);
            renderer.update(STEP);
            renderer.update(STEP);
            velocity.set(0, 0, 0);
            renderer.update(STEP);
            const pull = velocity.clone().applyMatrix3(new Matrix3().setFromMatrix4(child.particles[0].parentMatrix!));
            expect(pull.x).toBeCloseTo(0, 5);
            expect(pull.y).toBeCloseTo(-6 * STEP, 5);
        }
        renderer.dispose();
    });
});

describe('other behaviors with a world space in a local-space sub emitter', () => {
    it.each(poses)('VelocityOverLife moves along the world axes with the parent %s', (_name, pose) => {
        const [way] = ways(() => [new VelocityOverLife(0, -3, 0, 0, 0, 0, 'world')], [pose]);
        expect(way.x).toBeCloseTo(0, 5);
        expect(way.y).toBeCloseTo(-3 * 20 * STEP, 5);
        expect(way.z).toBeCloseTo(0, 5);
    });

    it.each(poses)('LimitSpeedOverLife limits the speed along the world axes with the parent %s', (_name, pose) => {
        // Falls along -y, held to 1 along it and to nothing along the others.
        const limit = new Vector3Function(new ConstantValue(0), new ConstantValue(1), new ConstantValue(0));
        const [way] = ways(
            () => [new ApplyForce(DOWN, 600, 'world', false), new LimitSpeedOverLife(limit, 1, 'world')],
            [pose]
        );
        expect(way.x).toBeCloseTo(0, 5);
        expect(way.y).toBeCloseTo(-20 * STEP, 5);
        expect(way.z).toBeCloseTo(0, 5);
    });

    /** Where a particle orbiting the world's `axis` by half a turn a second is, and where half a second later. */
    const orbited = (axis: Vector3, pose: Pose): [Vector3, Vector3] => {
        const child = system();
        child.addBehavior(new OrbitOverLife(Math.PI, axis, 'world'));
        const renderer = play(parentOf(child, pose), child);
        const [from] = places(child);
        for (let i = 0; i < 30; i++) renderer.update(STEP);
        const [to] = places(child);
        renderer.dispose();
        return [from, to];
    };

    it.each<[string, Pose]>([
        // A frame flattened to a plane has no way out of it, as an orbit across the plane has to go.
        ...poses.filter(([, {scale}]) => scale === undefined || scale[2] !== 0),
        [
            'from a stretched emitter that is turned',
            {scale: [1, 3, 1], emitterTurn: BQuaternion.RotationAxis(BVector3.Forward(), 0.6)},
        ],
    ])('OrbitOverLife goes around the world origin with the parent %s', (_name, pose) => {
        const [from, to] = orbited(new Vector3(0, 2, 0), pose);
        // A quarter turn about +y: x goes to -z and z to x.
        expect(to.x).toBeCloseTo(from.z, 4);
        expect(to.y).toBeCloseTo(from.y, 4);
        expect(to.z).toBeCloseTo(-from.x, 4);
    });

    it.each(poses)(
        'OrbitOverLife goes around the axis a frame may be flattened along, with the parent %s',
        (_, pose) => {
            const [from, to] = orbited(new Vector3(0, 0, 1), pose);
            expect(to.x).toBeCloseTo(-from.y, 4);
            expect(to.y).toBeCloseTo(from.x, 4);
            expect(to.z).toBeCloseTo(from.z, 4);
        }
    );

    it.each(['initial', 'current'] as const)('InheritVelocity (%s) goes the way the emitter does', (mode) => {
        for (const [, pose] of poses) {
            const child = system({duration: 10});
            child.addBehavior(new InheritVelocity(1, mode));
            const parent = parentOf(child, pose);
            parent.emissionBursts[0].time = 0.2;
            const renderer = new BatchedRenderer('inherit', scene);
            for (const ps of [parent, child]) renderer.addSystem(ps);
            const step = () => {
                child.emitter.position.x += 3 * STEP;
                child.emitter.computeWorldMatrix(true);
                renderer.update(STEP);
            };
            for (let i = 0; i < 20; i++) step();
            const [from] = places(child);
            for (let i = 0; i < 20; i++) step();
            const way = places(child)[0].sub(from);
            expect(way.x).toBeCloseTo(3 * 20 * STEP, 4);
            expect(way.y).toBeCloseTo(0, 4);
            expect(way.z).toBeCloseTo(0, 4);
            renderer.dispose();
        }
    });

    it('follows the frames of sub emissions in every play of a SharedEffect', () => {
        const child = system();
        for (const behavior of [
            new ApplyForce(DOWN, 6, 'world', false),
            new InheritVelocity(1, 'current'),
            new VelocityOverLife(0, -1, 0, 0, 0, 0, 'world'),
        ]) {
            child.addBehavior(behavior);
        }
        const parent = parentOf(child, {turn: 0.7});
        const renderer = new BatchedRenderer('plays', scene);
        const root = new TransformNode('root', scene);
        for (const ps of [parent, child]) {
            ps.emitter.parent = root;
            renderer.addSystem(ps);
        }
        const shared = new SharedEffect(root);
        for (const roll of [0, 1, 2.5]) {
            shared.play({
                position: new BVector3(roll * 10, 0, 0),
                rotation: new BVector3(roll / 2, roll, roll),
            });
        }
        for (let i = 0; i < 3; i++) renderer.update(STEP);
        expect(child.particleNum).toBe(3);
        const from = places(child);
        for (let i = 0; i < 20; i++) renderer.update(STEP);
        const gone = places(child).map((to, i) => to.sub(from[i]));
        for (const way of gone) {
            expect(way.x).toBeCloseTo(0, 4);
            expect(way.y).toBeCloseTo(gone[0].y, 4);
            expect(way.y).toBeLessThan(-0.5);
            expect(way.z).toBeCloseTo(0, 4);
        }
        renderer.dispose();
    });
});
