import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Scene} from '@babylonjs/core/scene';
import {ConstantValue, EmitSubParticleSystem, PointEmitter, SubParticleEmitMode} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';

const STEP = 1 / 60;
const SPEED = 6;
const PER_METRE = 10;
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

function system(parameters: Partial<ParticleSystemParameters>): ParticleSystem {
    return new ParticleSystem({
        scene,
        duration: 5,
        looping: false,
        startLife: new ConstantValue(5),
        startSpeed: new ConstantValue(0),
        emissionOverTime: new ConstantValue(0),
        shape: new PointEmitter(),
        texture: null,
        ...parameters,
    });
}

describe('a sub emission by distance', () => {
    it.each([
        ['world', true],
        ['local', false],
    ])('owes a %s-space target every metre from where its parent started', (_, worldSpace) => {
        const target = system({worldSpace, onlyUsedByOther: true, emissionOverDistance: new ConstantValue(PER_METRE)});
        const parent = system({
            worldSpace: true,
            startSpeed: new ConstantValue(SPEED),
            emissionBursts: [{time: 0, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1}],
        });
        parent.addBehavior(new EmitSubParticleSystem(parent, false, target.emitter, SubParticleEmitMode.Birth));
        const renderer = new BatchedRenderer('distance', scene);
        renderer.addSystem(parent);
        renderer.addSystem(target);
        parent.play();
        for (let i = 0; i < 30; i++) renderer.update(STEP);
        const parentParticle = parent.particles[0];
        const travelled = parentParticle.position.length();
        expect(travelled).toBeGreaterThan(1);
        // The last step's way is owed at the next one, when the emission catches up with the parent.
        // That is a whole number of births here, which single precision reaches or just misses.
        const owed = travelled - SPEED * STEP;
        expect(target.particleNum).toBeGreaterThanOrEqual(Math.floor(owed * PER_METRE - 1e-3));
        expect(target.particleNum).toBeLessThanOrEqual(Math.ceil(travelled * PER_METRE));
        renderer.dispose();
    });
});
