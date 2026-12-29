import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {Scene} from '@babylonjs/core/scene';
import {
    ApplyCollision,
    ConeEmitter,
    ConstantValue,
    EmitSubParticleSystem,
    PhysicsResolver,
    SubParticleEmitMode,
    Vector3,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {SharedEffect} from '../src/SharedEffect';

/** A ground of the scene stops the particles where it is, whatever space their system simulates in. */
const STEP = 1 / 60;
const ground: PhysicsResolver = {
    space: 'world',
    resolve(position, normal) {
        if (position.y > 0) return false;
        normal.x = normal.z = 0;
        normal.y = 1;
        return true;
    },
};

let engine: NullEngine;
let scene: Scene;
let renderer: BatchedRenderer;

beforeEach(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
    renderer = new BatchedRenderer('ground', scene);
});

afterEach(() => {
    scene.dispose();
    engine.dispose();
});

/** One particle that goes along the emitter's +Z at 3 units a second and stays where it lands. */
function system(parameters: Partial<ParticleSystemParameters> = {}): ParticleSystem {
    return new ParticleSystem({
        scene,
        duration: 1,
        looping: false,
        worldSpace: false,
        startLife: new ConstantValue(10),
        startSpeed: new ConstantValue(3),
        startSize: new ConstantValue(0.1),
        emissionOverTime: new ConstantValue(0),
        emissionBursts: [{time: 0, count: new ConstantValue(1), cycle: 1, interval: 1, probability: 1}],
        shape: new ConeEmitter({radius: 0, angle: 0}),
        behaviors: [new ApplyCollision(ground, 0)],
        ...parameters,
    });
}

const frames = (count: number) => {
    for (let i = 0; i < count; i++) renderer.update(STEP);
};
const DOWN = new BVector3(Math.PI / 2, 0, 0);
/** One step at 3 units a second, the farthest it can get into the ground. */
const DEPTH = 3 * STEP + 1e-6;

describe('a resolver of the world', () => {
    it.each([true, false])('stops the particles on the ground, with worldSpace %s', (worldSpace) => {
        const ps = system({worldSpace});
        ps.emitter.position.y = 3;
        ps.emitter.rotation.copyFrom(DOWN);
        renderer.addSystem(ps);
        ps.play();
        frames(30);
        const height = () => {
            const {x, y, z} = ps.particles[0].position;
            const at = new Vector3(x, y, z);
            return (worldSpace ? at : at.applyMatrix4(ps.emitter.matrixWorld)).y;
        };
        expect(height()).toBeCloseTo(1.5, 1);
        frames(60);
        expect(height()).toBeLessThanOrEqual(0);
        expect(height()).toBeGreaterThanOrEqual(-DEPTH);
    });

    it('stops those of each play of a shared effect, and of a sub emitter their parents carry', () => {
        const drop = system();
        const crumbs = system();
        crumbs.emitter.parent = drop.emitter;
        drop.addBehavior(new EmitSubParticleSystem(drop, false, crumbs.emitter, SubParticleEmitMode.Death));
        drop.startLife = new ConstantValue(0.5);
        renderer.addSystem(drop);
        renderer.addSystem(crumbs);
        const shared = new SharedEffect(drop.emitter);
        const plays = [2, 4].map((y) => shared.play({position: new BVector3(0, y, 0), rotation: DOWN}));
        frames(120);
        for (const play of plays) {
            const heights: number[] = [];
            play.forEachParticle(({position, parentMatrix}) => {
                heights.push(new Vector3().copy(position).applyMatrix4(parentMatrix!).y);
            });
            expect(heights).toHaveLength(1);
            expect(heights[0]).toBeLessThanOrEqual(0);
            expect(heights[0]).toBeGreaterThanOrEqual(-DEPTH);
        }
    });
});
