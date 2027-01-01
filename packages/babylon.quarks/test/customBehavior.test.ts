import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Scene} from '@babylonjs/core/scene';
import {Behavior, ConstantValue, IntervalValue, Particle, PointEmitter} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem} from '../src/ParticleSystem';

const STEP = 1 / 60;

/** A behavior of the user's own, of `hooks` alone. */
function own(hooks: Partial<Behavior>): Behavior {
    const behavior: Behavior = {
        type: 'test.Own',
        initialize() {},
        update() {},
        frameUpdate() {},
        toJSON: () => ({type: 'test.Own'}),
        clone: () => own(hooks),
        reset() {},
        ...hooks,
    };
    return behavior;
}

describe('a behavior that keeps the particles it was given', () => {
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

    it('finds each with its own values, however deaths and growth move the others', () => {
        interface Kept {
            particle: Particle;
            serial: number | undefined;
            /** A mark of its own in every kind of field: a vector, a colour, a scalar. */
            mark: number;
        }
        const alive = new Map<Particle, Kept>();
        let born = 0;
        let died = 0;
        let compared = 0;
        const check = ({particle, serial, mark}: Kept): void => {
            expect(particle.serial).toBe(serial);
            expect([particle.startSize.x, particle.startColor.y, particle.uvTile, particle.velocity.z]).toEqual([
                mark,
                mark,
                mark,
                mark,
            ]);
            compared++;
        };
        const behavior = own({
            initialize(particle) {
                const mark = ++born;
                particle.startSize.x = mark;
                particle.startColor.y = mark;
                particle.uvTile = mark;
                particle.velocity.set(0, 0, mark);
                alive.set(particle, {particle, serial: particle.serial, mark});
            },
            frameUpdate() {
                alive.forEach(check);
            },
            particleDied(particle) {
                check(alive.get(particle)!);
                alive.delete(particle);
                died++;
            },
        });
        const system = new ParticleSystem({
            scene,
            looping: true,
            startLife: new IntervalValue(0.05, 0.6),
            emissionOverTime: new ConstantValue(600),
            shape: new PointEmitter(),
            behaviors: [behavior],
        });
        const renderer = new BatchedRenderer('renderer', scene);
        renderer.addSystem(system);
        system.play();
        for (let i = 0; i < 60; i++) {
            renderer.update(STEP);
        }
        // Past the rows a store starts with, and past the lives of most.
        expect(system.particleNum).toBeGreaterThan(64);
        expect(died).toBeGreaterThan(200);
        expect(compared).toBeGreaterThan(5000);
        renderer.dispose();
    });
});
