import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Scene} from '@babylonjs/core/scene';
import {
    Behavior,
    Bezier,
    ConstantColor,
    ConstantValue,
    createSeededRandom,
    EmitSubParticleSystem,
    IntervalValue,
    Particle,
    PiecewiseBezier,
    PointEmitter,
    SizeOverLife,
    SphereEmitter,
    SubParticleEmitMode,
    Vector4,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import type {ParticleSystemParameters} from '../src/ParticleSystem';
import {ParticleSystem} from '../src/ParticleSystem';
import {SpriteBatch} from '../src/SpriteBatch';
import {RenderMode} from '../src/VFXBatch';
import {instancesOf} from './instancesOf';

/**
 * An emitter whose rate times lifetime is a whole number holds that many
 * particles — one a second living a second holds one. On the fixed 1/60 clock
 * a particle is a step old at the end of the step it is born in, so it reaches
 * the end of its life one step before the next one is born. It stays for that
 * step, at the end of its life. Not ageing newborns instead broke Birth
 * sub-emitters and trails, and living longer would show two at once in files
 * that carry a step of slack already: the Unity exporter writes life + 1/60 on
 * this edge, the same workaround Unity documents as "life 1.01".
 */
let engine: NullEngine;
let scene: Scene;

/** What these runs gave in 1.5.0, which held no particle. */
const TRAIL = 'abd93b28';
const CAPPED = 462;
const DENSE = 167.302;
const SEEDED = ['150 38dcd135', '750 ddf786d5', '1379 2c47c726', '59 7e5316c6'];
const DEATHS = ['1474 81623f99', '2356 5320b3f9', '146 c36ecb0f'];
const DROPS = [119, 179, 239, 299];
const MANY = 44.388333333333335;
const ONCE = 30;

beforeEach(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
});

afterEach(() => {
    scene.dispose();
    engine.dispose();
});

function makeSystem(rate: number, life: number): ParticleSystem {
    return new ParticleSystem({
        scene,
        duration: 1,
        looping: true,
        worldSpace: true,
        startLife: new ConstantValue(life),
        startSpeed: new ConstantValue(0),
        startSize: new ConstantValue(1),
        startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
        emissionOverTime: new ConstantValue(rate),
        emissionBursts: [],
        shape: new PointEmitter(),
        renderMode: RenderMode.BillBoard,
    });
}

/** Frames with no particles at all, once the first has been emitted. */
function blankFrames(system: ParticleSystem, seconds: number): number {
    const renderer = new BatchedRenderer('continuity', scene);
    renderer.addSystem(system);
    system.play();
    let blank = 0;
    let started = false;
    for (let i = 0; i < seconds * 60; i++) {
        renderer.update(1 / 60);
        if (system.particleNum > 0) started = true;
        else if (started) blank++;
    }
    renderer.dispose();
    return blank;
}

describe('emission continuity at whole-number occupancy', () => {
    it('stays continuous when life has one simulation step of slack', () => {
        // BlackHole beam/ring and the Unity exporter use life + 1/60 on this edge.
        expect(blankFrames(makeSystem(1, 1 + 1 / 60), 20)).toBe(0);
    });

    it('never empties an emitter of five a second living a fifth', () => {
        expect(blankFrames(makeSystem(5, 0.2), 20)).toBe(0);
    });

    it('never empties an emitter of two a second living one and a half', () => {
        // Occupancy of three, so the gap would be one particle short rather
        // than empty — the count must never dip below the steady state.
        const system = makeSystem(2, 1.5);
        const renderer = new BatchedRenderer('continuity-3', scene);
        renderer.addSystem(system);
        system.play();
        const counts: number[] = [];
        for (let i = 0; i < 20 * 60; i++) {
            renderer.update(1 / 60);
            if (i > 3 * 60) counts.push(system.particleNum);
        }
        expect(Math.min(...counts)).toBe(3);
        renderer.dispose();
    });
});

describe('a particle that takes over from the last', () => {
    /** Frames of `frame` seconds with no particle in `system`, from its first one on. */
    function blank(system: ParticleSystem, frame: number, maxSimulationStep = 1 / 60): number {
        const renderer = new BatchedRenderer('handover', scene);
        renderer.maxSimulationStep = maxSimulationStep;
        renderer.addSystem(system);
        let blank = 0;
        let started = false;
        for (let time = 0; time < 12; time += frame) {
            renderer.update(frame);
            started ||= system.particleNum > 0;
            blank += started && system.particleNum === 0 ? 1 : 0;
        }
        renderer.dispose();
        expect(started).toBe(true);
        return blank;
    }

    it('finds it there when it comes from a burst in the last step of the loop', () => {
        const system = makeSystem(0, 1);
        system.emissionBursts = [{time: 0.99, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1}];
        expect(blank(system, 1 / 60)).toBe(0);
    });

    it('has its place under maxParticles in a long step too', () => {
        const system = makeSystem(1, 1.04);
        system.maxParticles = 1;
        expect(blank(system, 0.05, 0.1)).toBe(0);
    });
});

describe('the step that emits a particle', () => {
    it('leaves age at zero for exactly one step', () => {
        // Behaviors keyed on a particle being new — a sub emitter in Birth mode
        // is the one that ships — fire once per particle only if age reads zero
        // on a single step. Freezing a newborn for its first step makes it read
        // zero on two, and every such behavior fires twice.
        //
        // Only a behavior can see this: from outside, the step has already aged
        // the particle by the time the frame returns.
        const runs = new Map<object, {current: number; longest: number}>();
        class WatchAge implements Behavior {
            type = 'WatchAge';
            initialize(): void {}
            frameUpdate(): void {}
            update(particle: Particle): void {
                let state = runs.get(particle);
                if (!state) {
                    state = {current: 0, longest: 0};
                    runs.set(particle, state);
                }
                if (particle.age === 0) {
                    state.current++;
                    state.longest = Math.max(state.longest, state.current);
                } else {
                    state.current = 0;
                }
            }
            toJSON() {
                return {type: this.type};
            }
            clone(): Behavior {
                return new WatchAge();
            }
            reset(): void {}
        }

        const system = makeSystem(20, 1);
        system.addBehavior(new WatchAge());
        const renderer = new BatchedRenderer('age-zero', scene);
        renderer.addSystem(system);
        system.play();
        for (let i = 0; i < 300; i++) renderer.update(1 / 60);

        expect(runs.size).toBeGreaterThan(10);
        for (const state of runs.values()) {
            expect(state.longest).toBe(1);
        }
        renderer.dispose();
    });
});

type Parameters = Partial<ParticleSystemParameters>;
const STEP = 1 / 60;
const constant = (value: number) => new ConstantValue(value);
const burst = (count = 1, time = 0) => ({time, count: constant(count), cycle: 1, interval: 0.01, probability: 1});

function system(parameters: Parameters): ParticleSystem {
    return new ParticleSystem({
        scene,
        duration: 1,
        looping: true,
        startSpeed: constant(0),
        startSize: constant(1),
        emissionOverTime: constant(0),
        shape: new PointEmitter(),
        renderMode: RenderMode.BillBoard,
        ...parameters,
    });
}

/** Particles follow one another: one is emitted every `life` seconds, by a rate or by a burst each loop. */
const following: Record<string, (life: number) => Parameters> = {
    'a rate': (life) => ({startLife: constant(life), emissionOverTime: constant(1 / life)}),
    'a burst each loop': (life) => ({startLife: constant(life), duration: life, emissionBursts: [burst()]}),
};

/** The live count after each of `frames` frames, from the first with a particle on. */
function counts(ps: ParticleSystem, frames: number, delta: () => number = () => STEP, drive?: () => void): number[] {
    const renderer = new BatchedRenderer('counts', scene);
    renderer.addSystem(ps);
    const alive: number[] = [];
    for (let i = 0; i < frames; i++) {
        drive?.();
        renderer.update(delta());
        if (alive.length > 0 || ps.particleNum > 0) {
            alive.push(ps.particleNum);
        }
    }
    renderer.dispose();
    ps.dispose();
    expect(alive.length).toBeGreaterThan(frames / 2);
    return alive;
}

/** Which counts there were. */
const distinct = (alive: number[]) => [...new Set(alive)].sort((a, b) => a - b);

/** A digest of numbers, for runs that have to be the same as in 1.5.0. */
function digest(values: number[]): string {
    let hash = 0x811c9dc5;
    for (const byte of new Uint8Array(new Float32Array(values).buffer)) {
        hash = Math.imul(hash ^ byte, 0x01000193);
    }
    return (hash >>> 0).toString(16);
}

/** Notes the birth of every particle of the system: the step, its life, its size and where it is. */
class Births implements Behavior {
    type = 'Births';
    readonly log: number[] = [];
    private step = 0;
    initialize(): void {}
    frameUpdate(): void {
        this.step++;
    }
    update({age, life, startSize, position}: Particle): void {
        if (age === 0) {
            this.log.push(this.step, life, startSize.x, position.x, position.y, position.z);
        }
    }
    toJSON() {
        return {type: this.type};
    }
    clone(): Behavior {
        return this;
    }
    reset(): void {}
}

describe('a particle that follows the last', () => {
    const uneven = () => {
        const random = createSeededRandom(4);
        return () => 0.002 + random() * 0.03;
    };
    const paces: Record<string, () => () => number> = {
        '60 fps': () => () => STEP,
        '144 fps': () => () => 1 / 144,
        '30 fps': () => () => 1 / 30,
        'uneven frames': uneven,
    };

    describe.each(Object.entries(following))('from %s', (_, emission) => {
        it.each([0.1, 0.5, 0.51, 1, 1.3, 2])('of %f seconds is there in every frame, alone', (life) => {
            for (const pace of Object.values(paces)) {
                expect(distinct(counts(system(emission(life)), 900, pace()))).toEqual([1]);
            }
        });

        it('is there from the first frame on in a prewarmed system', () => {
            for (const life of [0.1, 0.5, 0.51, 1, 1.3, 2]) {
                const duration = emission(life).duration ?? 1;
                const alive = counts(system({...emission(life), duration, prewarm: true}), 600);
                // A rate gives its first particle after a whole life, which may be longer than the cycle.
                expect([life, distinct(alive)]).toEqual([life, [1]]);
                expect(duration < life || alive.length === 600).toBe(true);
            }
        });

        it('is there in world space, with an emitter that moves', () => {
            const ps = system({...emission(1), worldSpace: true});
            expect(
                distinct(
                    counts(
                        ps,
                        900,
                        () => 1 / 144,
                        () => (ps.emitter.position.x += 0.1)
                    )
                )
            ).toEqual([1]);
        });

        it.each([RenderMode.BillBoard, RenderMode.StretchedBillBoard, RenderMode.Mesh, RenderMode.Beam])(
            'is drawn in every frame in render mode %i',
            (renderMode) => {
                const ps = system({...emission(0.5), renderMode});
                const renderer = new BatchedRenderer('drawn', scene);
                renderer.addSystem(ps);
                let first = -1;
                for (let i = 0; i < 200; i++) {
                    renderer.update(STEP);
                    const drawn = (renderer.batches[0] as SpriteBatch)['drawnInstances']();
                    first = first < 0 && drawn > 0 ? i : first;
                    expect([i, drawn]).toEqual([i, first < 0 ? 0 : 1]);
                }
                expect(first).toBeLessThan(40);
                renderer.dispose();
            }
        );

        it('is there twice no more often than it was, where a longer life bridges the gap', () => {
            // A step more, as the Unity exporter writes, and the 1% that Unity's users add.
            const runs = [0.5, 1, 1.3].flatMap((life) =>
                [life + STEP, life * 1.01].map((longer) =>
                    counts(system({...emission(life), startLife: constant(longer)}), 900)
                )
            );
            // As in 1.5.0: half a second and a step rounds to a little more than 31 steps.
            expect(runs.map((alive) => alive.filter((count) => count > 1).length)).toEqual([28, 0, 0, 0, 0, 0]);
            expect(runs.map((alive) => alive.includes(0))).toEqual(runs.map(() => false));
        });
    });

    it('leaves as many as there were, where several are alive at once', () => {
        for (const [rate, life] of [
            [3, 1],
            [30, 1],
            [10, 0.3],
        ]) {
            const alive = counts(system({emissionOverTime: constant(rate), startLife: constant(life)}), 600);
            expect(distinct(alive.slice(Math.ceil(life * 60) + 1))).toEqual([Math.round(rate * life)]);
        }
    });

    it('is drawn at the end of its life while the next is due, and no further', () => {
        const over = (end: number) => new SizeOverLife(new PiecewiseBezier([[new Bezier(1, 1, 1, end), 0]]));
        const sizes = (behaviors: Behavior[], pace: () => number) => {
            const ps = system({...following['a rate'](1), behaviors});
            const renderer = new BatchedRenderer('sizes', scene);
            renderer.addSystem(ps);
            const seen: number[] = [];
            for (let i = 0; i < 700; i++) {
                renderer.update(pace());
                const batch = renderer.batches[0] as SpriteBatch;
                if (ps.particleNum > 0) {
                    expect(ps.particleNum).toBe(1);
                    seen.push(instancesOf(batch).size[0]);
                }
            }
            renderer.dispose();
            ps.dispose();
            return seen;
        };
        for (const pace of [() => STEP, () => 1 / 144, uneven()]) {
            expect(distinct(sizes([], pace))).toEqual([1]);
            const shrinking = sizes([over(0)], pace);
            expect(Math.min(...shrinking)).toBe(0);
            expect(Math.max(...shrinking)).toBeLessThanOrEqual(1);
        }
    });

    it('makes nothing last longer that nothing follows', () => {
        const last = (parameters: Parameters) => {
            const ps = system({looping: false, ...parameters});
            const finished = jest.fn();
            ps.addEventListener('finished', finished);
            const alive = counts(ps, 80);
            expect(finished).toHaveBeenCalledTimes(1);
            return alive.lastIndexOf(Math.max(...alive)) + 1;
        };
        // One is due by the rate at the very end, when the system emits no more.
        const life = 0.98;
        expect(
            last({duration: life, startLife: constant(life), emissionOverTime: constant(1), emissionBursts: [burst()]})
        ).toBe(58);
        // The lives of 1.5.0, a step for the birth's own.
        expect(last({startLife: constant(0.5), emissionBursts: [burst(5)]})).toBe(30);
    });

    it('is not waited for by one that code or a behavior has ended', () => {
        const ps = system(following['a rate'](1));
        const renderer = new BatchedRenderer('ended', scene);
        renderer.addSystem(ps);
        let steps = 0;
        const ender = new Births();
        ender.update = (particle) => {
            // In the step before the next is born, a step before its own end.
            if (particle.age > 0.9 && steps === 118) {
                particle.age = particle.life;
            }
        };
        ps.addBehavior(ender);
        const alive: number[] = [];
        for (; steps < 121; steps++) {
            renderer.update(STEP);
            alive.push(ps.particleNum);
        }
        expect(alive.slice(117)).toEqual([1, 0, 1, 1]);
        renderer.dispose();
    });

    it('is held for a step at most, when the birth that was due does not come', () => {
        const never = {...burst(1, 0), probability: 0};
        const ps = system({duration: 0.5, startLife: constant(0.5), emissionBursts: [never]});
        const renderer = new BatchedRenderer('never', scene);
        renderer.addSystem(ps);
        ps.emitParticles(1);
        const alive: number[] = [];
        for (let i = 0; i < 100; i++) {
            renderer.update(STEP);
            alive.push(ps.particleNum);
        }
        expect(alive.lastIndexOf(1)).toBeLessThanOrEqual(31);
        renderer.dispose();
    });

    it('does not make dense emission denser', () => {
        const mean = (parameters: Parameters) => {
            const alive = counts(system({seed: 3, ...parameters}), 1200).slice(200);
            return alive.reduce((sum, count) => sum + count, 0) / alive.length;
        };
        // As in 1.5.0.
        expect(mean({emissionOverTime: constant(1000), startLife: new IntervalValue(0.05, 0.3)})).toBeCloseTo(
            DENSE,
            10
        );
    });
});

/** An effect whose every start value is rolled. */
const rolled = (parameters: Parameters): Parameters => ({
    seed: 7,
    startLife: new IntervalValue(0.3, 0.8),
    startSize: new IntervalValue(0.5, 2),
    startSpeed: new IntervalValue(0.5, 1),
    shape: new SphereEmitter(),
    ...parameters,
});

describe('what a held particle leaves as it was', () => {
    /** The digest of the births in `watched` while all of `systems` play for `frames` frames. */
    function births(systems: ParticleSystem[], watched: ParticleSystem, frames = 1800): string {
        const log = new Births();
        watched.addBehavior(log);
        const renderer = new BatchedRenderer('births', scene);
        systems.forEach((ps) => renderer.addSystem(ps));
        for (let i = 0; i < frames; i++) {
            renderer.update(STEP);
        }
        renderer.dispose();
        expect(log.log.length).toBeGreaterThan(100);
        return `${log.log.length / 6} ${digest(log.log)}`;
    }

    it('is the births of a seeded system, all the same as in 1.5.0', () => {
        const runs = [
            rolled({emissionOverTime: constant(5)}),
            rolled({emissionOverTime: constant(25)}),
            rolled({emissionOverTime: constant(40), emissionBursts: [burst(6, 0.3)]}),
            rolled({emissionOverTime: constant(2), startLife: constant(0.5), worldSpace: true}),
        ].map((parameters) => {
            const ps = system(parameters);
            return births([ps], ps);
        });
        expect(runs).toEqual(SEEDED);
    });

    it('is the births of its Death sub emitters, in the order they were in 1.5.0', () => {
        const runs = [
            [25, 1],
            [40, 1],
            [5, 0.5],
        ].map(([rate, probability]) => {
            const parent = system(rolled({emissionOverTime: constant(rate), worldSpace: true}));
            const child = system(rolled({seed: 8, emissionBursts: [burst(2)], looping: false, worldSpace: true}));
            parent.addBehavior(
                new EmitSubParticleSystem(parent, false, child.emitter, SubParticleEmitMode.Death, probability)
            );
            return births([parent, child], child);
        });
        expect(runs).toEqual(DEATHS);
    });

    it('is told of once, when it leaves the picture, and its Death sub emitters when they were', () => {
        const parent = system(following['a rate'](1));
        const child = system({looping: false, startLife: constant(0.2), emissionBursts: [burst(3)]});
        parent.addBehavior(new EmitSubParticleSystem(parent, false, child.emitter, SubParticleEmitMode.Death));
        let frame = 0;
        const died: number[] = [];
        const drops: number[] = [];
        parent.addEventListener('particleDied', ({particle}) => {
            expect(particle!.died).toBe(true);
            died.push(frame);
        });
        const renderer = new BatchedRenderer('told', scene);
        renderer.addSystem(parent);
        renderer.addSystem(child);
        let before = 0;
        for (; frame < 300; frame++) {
            renderer.update(STEP);
            if (child.particleNum > before) drops.push(frame);
            before = child.particleNum;
        }
        // Born in frames 59, 119, 179 and 239: the last lives until 299 and goes with the next birth.
        expect(died).toEqual([119, 179, 239, 299]);
        expect(drops).toEqual(DROPS);
        renderer.dispose();
    });

    it('has a listener stop, clear, restart or fill the system as it goes', () => {
        const acts: Array<[(ps: ParticleSystem) => void, number]> = [
            [(ps) => ps.stop(), 0],
            [(ps) => ps.clear(), 1],
            [(ps) => ps.restart(), 0],
            [(ps) => ps.dispose(), 0],
            // With the one the rate gives in this frame.
            [(ps) => ps.emitParticles(4), 5],
        ];
        for (const [act, left] of acts) {
            const ps = system(following['a rate'](1));
            const heard = jest.fn(() => act(ps));
            ps.addEventListener('particleDied', heard);
            const renderer = new BatchedRenderer('acts', scene);
            renderer.addSystem(ps);
            for (let i = 0; i < 119; i++) renderer.update(STEP);
            expect([heard.mock.calls.length, ps.particleNum]).toEqual([0, 1]);
            renderer.update(STEP);
            expect([heard.mock.calls.length, ps.particleNum]).toEqual([1, left]);
            renderer.dispose();
        }
    });

    it('has a listener dispose a sub emitter as its parent emits into it, which bears no more', () => {
        const target = system(following['a rate'](0.3));
        const parent = system({startLife: constant(1e4), looping: false, emissionBursts: [burst()]});
        parent.addBehavior(new EmitSubParticleSystem(parent, false, target.emitter, SubParticleEmitMode.Birth));
        const heard = jest.fn(() => target.dispose());
        target.addEventListener('particleDied', heard);
        const renderer = new BatchedRenderer('disposed', scene);
        renderer.addSystem(parent);
        renderer.addSystem(target);
        for (let i = 0; i < 100; i++) renderer.update(STEP);
        expect([heard.mock.calls.length, target.isDisposed, target.particleNum]).toEqual([1, true, 0]);
        renderer.dispose();
    });

    it('is a particle emitted from code, which takes its place at once', () => {
        const ps = system({...following['a rate'](1), maxParticles: 1});
        const renderer = new BatchedRenderer('code', scene);
        renderer.addSystem(ps);
        for (let i = 0; i < 119; i++) renderer.update(STEP);
        expect([ps.particleNum, ps.particles[0].died]).toEqual([1, true]);
        ps.emitParticles(1);
        expect([ps.particleNum, ps.particles[0].died]).toEqual([1, false]);
        renderer.dispose();
    });

    it('is gone after clear() and restart(), and holds nobody after them', () => {
        for (const act of ['clear', 'restart'] as const) {
            const ps = system(following['a rate'](1));
            const renderer = new BatchedRenderer('gone', scene);
            renderer.addSystem(ps);
            for (let i = 0; i < 119; i++) renderer.update(STEP);
            expect(ps.particles[0].died).toBe(true);
            ps[act]();
            expect(ps.particleNum).toBe(0);
            ps.emitParticles(3);
            ps.particles[1].life = 0;
            renderer.update(STEP);
            expect(ps.particleNum).toBe(act === 'clear' ? 3 : 2);
            renderer.dispose();
        }
    });
});

describe('a system at its maxParticles', () => {
    /** The live count after every frame, which is never over the limit. */
    const capped = (parameters: Parameters, frames = 600, act?: (ps: ParticleSystem, frame: number) => void) => {
        const ps = system(parameters);
        const renderer = new BatchedRenderer('capped', scene);
        renderer.addSystem(ps);
        const alive: number[] = [];
        for (let i = 0; i < frames; i++) {
            act?.(ps, i);
            renderer.update(STEP);
            expect(ps.particleNum).toBeLessThanOrEqual(ps.maxParticles!);
            alive.push(ps.particleNum);
        }
        renderer.dispose();
        ps.dispose();
        return alive;
    };

    it.each(Object.entries(following))('of one is never without it, from %s', (_, emission) => {
        // Whole steps, lives that end within the step the next one is born in, and a step more than whole.
        const lives = [0.1, 0.5, 0.51, 0.77, 1, 1.3, 2].map((life) => [life, life]);
        for (const [life, longer] of [...lives, [1, 1 + STEP], [1.3, 1.3 + STEP]]) {
            const alive = capped({...emission(life), startLife: constant(longer), maxParticles: 1}, 900);
            const from = alive.indexOf(1);
            expect(from).toBeLessThan(life * 60 + 2);
            expect([life, longer, distinct(alive.slice(from))]).toEqual([life, longer, [1]]);
        }
    });

    it('stays full while it emits more than there is room for', () => {
        for (const startLife of [constant(0.3), new IntervalValue(0.05, 0.4)]) {
            const alive = capped({seed: 3, emissionOverTime: constant(1000), startLife, maxParticles: 12});
            expect(distinct(alive.slice(1))).toEqual([12]);
        }
    });

    it('takes no more than it has room for, however soon they die', () => {
        const born = new Births();
        capped({startLife: constant(0.001), emissionOverTime: constant(6000), maxParticles: 3}, 20, (ps, frame) => {
            if (frame === 0) ps.addBehavior(born);
        });
        // Each lasts one step, and has its place for all of it.
        expect(born.log.length / 6).toBe(20 * 3);
    });

    it('leaves no room to emitParticles, which adds to what is drawn now', () => {
        const ps = system({maxParticles: 1, startLife: constant(0.5), looping: false});
        const renderer = new BatchedRenderer('code', scene);
        renderer.addSystem(ps);
        ps.emitParticles(1);
        for (let i = 0; i < 40; i++) {
            const before = ps.particleNum;
            ps.emitParticles(1);
            expect([before, ps.particleNum]).toEqual([before, 1]);
            expect(ps.particles[0].age).toBeCloseTo((i % 31) * STEP, 5);
            renderer.update(STEP);
        }
        renderer.dispose();
        ps.dispose();
    });

    it('keeps the place of a trail until its ribbon is gone', () => {
        const alive = capped(
            {
                ...following['a rate'](0.51),
                maxParticles: 1,
                worldSpace: true,
                startSpeed: constant(2),
                renderMode: RenderMode.Trail,
                rendererEmitterSettings: {startLength: constant(5), followLocalOrigin: false},
            },
            300
        );
        // The births of 1.5.0.
        expect(digest(alive)).toBe(TRAIL);
    });

    it('is at it in every frame when a parent emits into it, whichever of the two steps first', () => {
        const run = (parameters: Parameters, startDelay: number, pace: number, playbackSpeed = 1) => {
            const target = system({...parameters, playbackSpeed});
            const parent = system({
                startLife: constant(1e4),
                startDelay: constant(startDelay),
                looping: false,
                emissionBursts: [burst()],
            });
            parent.addBehavior(new EmitSubParticleSystem(parent, false, target.emitter, SubParticleEmitMode.Birth));
            const renderer = new BatchedRenderer('sub', scene);
            renderer.addSystem(parent);
            renderer.addSystem(target);
            const alive: number[] = [];
            for (let i = 0; i < 900; i++) {
                renderer.update(pace);
                alive.push(target.particleNum);
            }
            renderer.dispose();
            [parent, target].forEach((ps) => ps.dispose());
            return alive;
        };
        const dense = {startLife: constant(0.31), emissionOverTime: constant(1000), maxParticles: 100};
        const single = {...following['a rate'](0.3), startLife: constant(0.31), maxParticles: 1};
        for (const parameters of [dense, single]) {
            for (const [delay, pace, speed] of [
                [0, STEP],
                [0.255, 1 / 144],
                [0, STEP, 0.1],
            ]) {
                expect(Math.max(...run(parameters, delay, pace, speed))).toBe(parameters.maxParticles);
            }
        }
        // One that is held for the next makes room for it all the same.
        const alive = run({...following['a rate'](1), maxParticles: 1}, 0, STEP);
        expect(distinct(alive.slice(alive.indexOf(1)))).toEqual([1]);
    });

    it('has a seeded effect play otherwise than in 1.5.0, with more births, and the same each time', () => {
        const run = (maxParticles: number) => {
            const born = new Births();
            capped(rolled({emissionOverTime: constant(25), maxParticles}), 1800, (ps, frame) => {
                if (frame === 0) ps.addBehavior(born);
            });
            return born.log;
        };
        expect(run(9).length / 6).toBeGreaterThan(CAPPED);
        expect(run(9)).toEqual(run(9));
        // Never full, it is as it was.
        expect(run(40).length).toBe(run(1000).length);
    });
});

describe('a sub emitter target', () => {
    const parents = (count: number, target: ParticleSystem, parameters: Parameters = {}) => {
        const ps = system({
            startLife: constant(1e4),
            looping: false,
            emissionBursts: [burst(count)],
            ...parameters,
        });
        ps.addBehavior(new EmitSubParticleSystem(ps, false, target.emitter, SubParticleEmitMode.Birth));
        return ps;
    };

    it.each(Object.entries(following))('has a particle in every frame from %s of its parent', (_, emission) => {
        for (const pace of [STEP, 1 / 144]) {
            const target = system(emission(0.5));
            const parent = parents(1, target);
            const renderer = new BatchedRenderer('sub', scene);
            renderer.addSystem(parent);
            renderer.addSystem(target);
            const alive: number[] = [];
            for (let i = 0; i < 900; i++) {
                renderer.update(pace);
                alive.push(target.particleNum);
            }
            expect(distinct(alive.slice(alive.indexOf(1)))).toEqual([1]);
            renderer.dispose();
        }
    });

    it('is no fuller for many parents, some of which always have a birth due', () => {
        const target = system({
            seed: 2,
            startLife: new IntervalValue(0.07, 0.13),
            emissionOverTime: constant(10),
        });
        const parent = parents(1, target, {
            seed: 5,
            looping: true,
            startLife: new IntervalValue(1, 3),
            emissionBursts: [],
            emissionOverTime: constant(25),
        });
        const renderer = new BatchedRenderer('many', scene);
        renderer.addSystem(parent);
        renderer.addSystem(target);
        let sum = 0;
        for (let i = 0; i < 2400; i++) {
            renderer.update(STEP);
            sum += i < 600 ? 0 : target.particleNum;
        }
        // In 1.5.0; with every parent holding particles for itself, it would be 15% more.
        expect(sum / 1800 / MANY).toBeGreaterThan(1);
        expect(sum / 1800 / MANY).toBeLessThan(1.04);
        renderer.dispose();
    });

    it('goes on as it would have after a pause its parent ran through', () => {
        const target = system({startLife: constant(1), emissionOverTime: constant(10), maxParticles: 5});
        const parent = parents(1, target);
        const renderer = new BatchedRenderer('paused', scene);
        renderer.addSystem(parent);
        renderer.addSystem(target);
        target.pause();
        for (let i = 0; i < 600; i++) renderer.update(STEP);
        expect(target.particleNum).toBe(5);
        target.play();
        for (let i = 0; i < 120; i++) {
            renderer.update(STEP);
            expect(target.particleNum).toBeLessThanOrEqual(5);
        }
        expect(target.particleNum).toBeGreaterThan(3);
        renderer.dispose();
    });

    it('holds none past the end of an emission that runs once', () => {
        // The target loops, but for a parent that died it runs a single cycle, and its burst with it.
        const target = system({duration: 0.5, startLife: constant(0.5), emissionBursts: [burst()]});
        const parent = system({looping: false, startLife: constant(0.1), emissionBursts: [burst()]});
        parent.addBehavior(new EmitSubParticleSystem(parent, false, target.emitter, SubParticleEmitMode.Death));
        const renderer = new BatchedRenderer('once', scene);
        renderer.addSystem(parent);
        renderer.addSystem(target);
        let frames = 0;
        for (let i = 0; i < 120; i++) {
            renderer.update(STEP);
            frames += target.particleNum;
        }
        expect(frames).toBe(ONCE);
        renderer.dispose();
    });
});
