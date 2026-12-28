import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Vector3 as BVector3, Quaternion} from '@babylonjs/core/Maths/math.vector';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {Scene} from '@babylonjs/core/scene';
import {
    ApplyCollision,
    ApplyForce,
    Behavior,
    ConstantColor,
    ConstantValue,
    ForceOverLife,
    InheritVelocity,
    IParticleSystem,
    LimitSpeedOverLife,
    OrbitOverLife,
    SphereEmitter,
    TurbulenceField,
    Vector3,
    Vector3Function,
    Vector4,
    VelocityOverLife,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem} from '../src/ParticleSystem';
import {SharedEffect} from '../src/SharedEffect';

// A behavior converts between the emitter's space and the one the system simulates in, for which it
// has to know the system. One that joins a system already playing sees no particle born, and has to
// know it all the same.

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

/** Five particles on their way, all born at once, under a turned, scaled emitter, and nothing after them. */
function playing(worldSpace: boolean, scale = 1): {system: ParticleSystem; step: (count: number) => void} {
    const system = new ParticleSystem({
        scene,
        duration: 1,
        looping: false,
        seed: 7,
        worldSpace,
        startLife: new ConstantValue(100),
        startSpeed: new ConstantValue(1),
        startSize: new ConstantValue(1),
        startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
        emissionOverTime: new ConstantValue(0),
        emissionBursts: [{time: 0, count: new ConstantValue(5), cycle: 1, interval: 0, probability: 1}],
        shape: new SphereEmitter({radius: 1}),
    });
    system.emitter.position.set(3, -1, 2);
    system.emitter.rotation.set(Math.PI / 2, 0.3, 0);
    system.emitter.scaling.set(scale, scale, scale);
    const renderer = new BatchedRenderer('renderer', scene);
    renderer.addSystem(system);
    const step = (count: number) => {
        for (let i = 0; i < count; i++) {
            system.emitter.position.x += 0.05;
            // As a rendered frame does before the particles are updated.
            system.emitter.computeWorldMatrix(true);
            renderer.update(STEP);
        }
    };
    step(5);
    expect(system.particleNum).toBe(5);
    return {system, step};
}

const constant = (value: number) => new ConstantValue(value);

const BEHAVIORS: Record<string, () => Behavior> = {
    'ApplyForce, world': () => new ApplyForce(new Vector3(0, -1, 0), constant(9), 'world'),
    'ApplyForce, local': () => new ApplyForce(new Vector3(0, -1, 0), constant(9), 'local'),
    'ForceOverLife, world': () => new ForceOverLife(constant(1), constant(-9), constant(2), 'world'),
    'ForceOverLife, local': () => new ForceOverLife(constant(1), constant(-9), constant(2), 'local'),
    'VelocityOverLife, world': () => velocity('world'),
    'VelocityOverLife, local': () => velocity('local'),
    'OrbitOverLife, world': () => new OrbitOverLife(constant(2), new Vector3(0, 1, 0), 'world'),
    'OrbitOverLife, local': () => new OrbitOverLife(constant(2), new Vector3(0, 1, 0), 'local'),
    'LimitSpeedOverLife, world': () => limit('world'),
    'LimitSpeedOverLife, local': () => limit('local'),
    'InheritVelocity, current': () => new InheritVelocity(constant(1), 'current'),
    ApplyCollision: () =>
        new ApplyCollision(undefined, 0.5, {planes: [{position: new Vector3(), normal: new Vector3(0, 1, 0)}]}),
};

function velocity(space: 'world' | 'local'): Behavior {
    const [x, y, z] = [constant(1), constant(-2), constant(3)];
    return new VelocityOverLife(x, y, z, constant(0), constant(1), constant(0), space);
}

function limit(space: 'world' | 'local'): Behavior {
    return new LimitSpeedOverLife(new Vector3Function(constant(0.1), constant(0.4), constant(2)), 0.5, space);
}

/** The ways a behavior runs: in the compiled pass, and by its own methods. */
const PASSES: Record<string, (behavior: Behavior) => Behavior> = {
    compiled: (behavior) => behavior,
    // A method set on the instance keeps it out of the compiled pass.
    'on its own': (behavior) => Object.assign(behavior, {frameUpdate: behavior.frameUpdate}),
    'particle by particle': (behavior) => Object.assign(behavior, {update: behavior.update}),
};

const JOINS: Record<string, (system: ParticleSystem, behavior: Behavior) => void> = {
    addBehavior: (system, behavior) => system.addBehavior(behavior),
    'a list of its own': (system, behavior) => (system.behaviors = [behavior]),
};

/** Where the first five particles are and how fast they go. */
const motion = (system: ParticleSystem) =>
    system.particles.slice(0, 5).flatMap(({position: p, velocity: v}) => [p.x, p.y, p.z, v.x, v.y, v.z]);

describe.each(Object.keys(BEHAVIORS))('%s, joining a system that plays', (name) => {
    describe.each([false, true])('worldSpace: %p', (worldSpace) => {
        test.each(Object.keys(PASSES).flatMap((pass) => Object.keys(JOINS).map((join) => [pass, join])))(
            '%s, by %s: moves the particles as it does once one is born',
            (pass, join) => {
                const [without, withBirth, untouched] = [0, 1, 2].map(() => playing(worldSpace, 2));
                for (const {system} of [without, withBirth]) {
                    JOINS[join](system, PASSES[pass](BEHAVIORS[name]()));
                }
                // A birth tells the behavior its system, and is no business of the particles before it.
                withBirth.system.emitParticles(1);
                for (const {step} of [without, withBirth, untouched]) step(20);
                expect(motion(without.system)).toEqual(motion(withBirth.system));
                expect(motion(without.system)).not.toEqual(motion(untouched.system));
            }
        );
    });
});

describe('a world-space force that joins a system that plays', () => {
    test.each([false, true])('pushes along the world axis from the first step, worldSpace: %p', (worldSpace) => {
        const {system, step} = playing(worldSpace);
        const before = system.particles.slice(0, 5).map((p) => p.velocity.clone());
        system.addBehavior(new ApplyForce(new Vector3(0, -1, 0), constant(6), 'world'));
        step(1);
        const toWorld = system.emitter.getWorldMatrix();
        for (let i = 0; i < 5; i++) {
            const {x, y, z} = system.particles[i].velocity.clone().sub(before[i]);
            const gained = new BVector3(x, y, z);
            const inWorld = worldSpace ? gained : BVector3.TransformNormal(gained, toWorld);
            expect(inWorld.x).toBeCloseTo(0, 5);
            expect(inWorld.y).toBeCloseTo(-6 * STEP, 5);
            expect(inWorld.z).toBeCloseTo(0, 5);
        }
    });
});

test('a local-space force that joins the system of a SharedEffect pushes each play along its own axis', () => {
    const {system, step} = playing(true);
    system.clear();
    const root = new TransformNode('effect', scene);
    system.emitter.parent = root;
    const shared = new SharedEffect(root);
    const plays = [0, 1].map((side) =>
        shared.play({position: new BVector3(side * 9, 0, 0), rotation: new BVector3(0, 0, (side * Math.PI) / 2)})
    );
    step(3);
    const velocities = () =>
        plays.map((play) => {
            const all: Array<[number, number, number]> = [];
            play.forEachParticle(({velocity: {x, y, z}}) => all.push([x, y, z]));
            return all;
        });
    const before = velocities();
    expect(before.map((of) => of.length)).toEqual([5, 5]);
    system.addBehavior(new ApplyForce(new Vector3(0, -1, 0), constant(6), 'local'));
    step(1);
    const gained = velocities().map((of, i) =>
        of.map((v, j) => BVector3.FromArray(v.map((n, k) => n - before[i][j][k])))
    );
    const [upright, turned] = gained;
    const quarter = Quaternion.RotationAxis(BVector3.Forward(), Math.PI / 2);
    for (let i = 0; i < 5; i++) {
        expect(upright[i].length()).toBeCloseTo(6 * STEP, 5);
        // The second play is the first one turned by a quarter about Z.
        const expected = upright[i].applyRotationQuaternion(quarter);
        expect(BVector3.Distance(turned[i], expected)).toBeCloseTo(0, 5);
        expect(BVector3.Distance(turned[i], upright[i])).toBeGreaterThan(0.01);
    }
});

test('a turbulence field is told the system by every frameUpdate, and drifts on as another play is prewarmed', () => {
    const told: unknown[] = [];
    class Fast extends TurbulenceField {
        override frameUpdate(delta: number, system?: IParticleSystem): void {
            super.frameUpdate(delta * 2);
            told.push(system);
        }
    }
    const one = new Vector3(1, 1, 1);
    const drift = [1, 2].map((plays) => {
        const {system, step} = playing(true);
        system.looping = system.prewarm = true;
        const field = new Fast(one, 1, one, one);
        const start = field.timeOffset.x;
        system.behaviors = [field];
        const root = new TransformNode('effect', scene);
        system.emitter.parent = root;
        const shared = new SharedEffect(root);
        for (let i = 0; i < plays; i++) {
            shared.play({position: new BVector3(i * 9, 0, 0)});
            step(2);
        }
        step(4 - plays * 2);
        expect(told.length).toBeGreaterThan(60 * plays);
        expect(new Set(told.splice(0))).toEqual(new Set([system]));
        return field.timeOffset.x - start;
    });
    expect(drift[1]).toBeCloseTo(drift[0], 5);
});
