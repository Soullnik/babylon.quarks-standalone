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

describe("a behavior of the user's own", () => {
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

    it('finds each particle it kept with its own values, however deaths and growth move the others', () => {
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

    it.each([1, 64, 65, 200])('is given each of %d live particles once a step, in their order', (count) => {
        const seen: Particle[] = [];
        // Every third ends at once, by the behavior before; the last is ended by the first one's update.
        const ends = own({
            update(particle) {
                if (system.particles.indexOf(particle) % 3 === 1) {
                    particle.age = particle.life;
                }
            },
        });
        const sees = own({
            update(particle) {
                seen.push(particle);
                if (count > 1) {
                    system.particles[count - 1].age = 10;
                }
            },
        });
        const system: ParticleSystem = new ParticleSystem({
            scene,
            startLife: new ConstantValue(10),
            emissionOverTime: new ConstantValue(0),
            emissionBursts: [{time: 0, count: new ConstantValue(count), cycle: 1, interval: 1, probability: 1}],
            shape: new PointEmitter(),
            behaviors: [ends, sees],
        });
        let expected: Particle[] = [];
        sees.frameUpdate = () => {
            expected = system.particles.filter((particle, i) => particle.age < particle.life && i !== count - 1);
            if (count === 1) {
                expected = [system.particles[0]];
            }
        };
        const renderer = new BatchedRenderer('renderer', scene);
        renderer.addSystem(system);
        system.play();
        renderer.update(STEP);
        expect(seen).toHaveLength(expected.length);
        expect(seen.every((particle, i) => particle === expected[i])).toBe(true);
        renderer.dispose();
    });

    it('hears of a death once, and again when the particle it gave more life dies later', () => {
        const told = new Map<Particle, number>();
        const behavior = own({
            particleDied(particle) {
                const times = (told.get(particle) ?? 0) + 1;
                told.set(particle, times);
                if (times === 1) {
                    particle.life += 0.2;
                }
            },
        });
        const system = new ParticleSystem({
            scene,
            looping: false,
            duration: 0.1,
            startLife: new IntervalValue(0.1, 0.3),
            emissionOverTime: new ConstantValue(0),
            emissionBursts: [{time: 0, count: new ConstantValue(100), cycle: 1, interval: 1, probability: 1}],
            shape: new PointEmitter(),
            behaviors: [behavior],
        });
        const renderer = new BatchedRenderer('renderer', scene);
        renderer.addSystem(system);
        system.play();
        for (let i = 0; i < 60; i++) {
            renderer.update(STEP);
        }
        expect(system.particleNum).toBe(0);
        expect(told.size).toBe(100);
        expect([...told.values()].every((times) => times === 2)).toBe(true);
        renderer.dispose();
    });
});
