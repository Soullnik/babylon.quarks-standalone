import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Vector3} from '@babylonjs/core/Maths/math.vector';
import {Scene} from '@babylonjs/core/scene';
import {
    ApplyCollision,
    ApplyCollisionOptions,
    Behavior,
    ConeEmitter,
    ConstantValue,
    Vector3 as CoreVector3,
    EmitSubParticleSystem,
    Particle,
    PointEmitter,
    SubParticleEmitMode,
} from 'quarks.core';
import type {BurstParameters} from '../src';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {SharedEffect} from '../src/SharedEffect';
import {RenderMode} from '../src/VFXBatch';

/**
 * A Death sub emitter fires once for every parent particle that dies, whatever it dies of: a drop
 * that a collision ends splashes where it lands.
 */
const STEP = 1 / 60;
const DROPS = 10;
const SPLASH = 5;
const HEIGHT = 2;

let engine: NullEngine;
let scene: Scene;
let renderer: BatchedRenderer;

beforeEach(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
    renderer = new BatchedRenderer('deaths', scene);
});

afterEach(() => {
    scene.dispose();
    engine.dispose();
});

const burst = (count: number): BurstParameters[] => [
    {time: 0, count: new ConstantValue(count), cycle: 1, interval: 1, probability: 1},
];

function system(parameters: Partial<ParticleSystemParameters>): ParticleSystem {
    return new ParticleSystem({
        scene,
        duration: 1,
        looping: false,
        worldSpace: true,
        startLife: new ConstantValue(10),
        startSpeed: new ConstantValue(0),
        startSize: new ConstantValue(0.2),
        emissionOverTime: new ConstantValue(0),
        shape: new PointEmitter(),
        ...parameters,
    });
}

/** Emits along the emitter's +Z. */
const straight = () => new ConeEmitter({radius: 0, angle: 0});

/** Drops falling at 10 m/s from {@link HEIGHT}, dying of age just before they would land, and their splash. */
function rain(behaviors: Behavior[], parameters: Partial<ParticleSystemParameters> = {}, position: 'first' | 'last') {
    const splash = system({emissionBursts: burst(SPLASH)});
    const drops = system({
        startLife: new ConstantValue(1),
        startSpeed: new ConstantValue(10),
        emissionBursts: burst(DROPS),
        shape: straight(),
        behaviors,
        ...parameters,
    });
    drops.emitter.rotation.x = Math.PI / 2;
    drops.emitter.position.y = HEIGHT;
    const onDeath = new EmitSubParticleSystem(drops, false, splash.emitter, SubParticleEmitMode.Death);
    drops.behaviors.splice(position === 'first' ? 0 : drops.behaviors.length, 0, onDeath);
    renderer.addSystem(drops);
    renderer.addSystem(splash);
    drops.play();
    return {drops, splash};
}

/** The ground at y = 0, as the emitter of {@link rain} sees it. */
const ground = (options: ApplyCollisionOptions, bounce = 0.5) =>
    new ApplyCollision(undefined, bounce, {
        planes: [{position: {x: 0, y: 0, z: HEIGHT}, normal: {x: 0, y: 0, z: -1}}],
        ...options,
    });

/** A behavior of a user's own, with only what it needs. */
const custom = (methods: Partial<Behavior>): Behavior => {
    const behavior: Behavior = {
        type: 'Custom',
        initialize: () => {},
        update: () => {},
        frameUpdate: () => {},
        reset: () => {},
        toJSON: () => ({type: 'Custom'}),
        clone: () => behavior,
        ...methods,
    };
    return behavior;
};
const endsAt = (age: number, end: (particle: Particle) => void) =>
    custom({
        update: (particle) => {
            if (particle.age >= age) end(particle);
        },
    });

const frames = (count: number) => {
    for (let i = 0; i < count; i++) renderer.update(STEP);
};

const WAYS: Array<[string, () => Behavior[]]> = [
    ['of age', () => []],
    ['by a collision that takes all its life', () => [ground({lifetimeLoss: 1})]],
    ['by the second collision, each taking 40%', () => [ground({lifetimeLoss: 0.4}, -0.5)]],
    ['by a collision a resolver finds', () => [new ApplyCollision({resolve: hitsGround}, 0.5, {lifetimeLoss: 1})]],
    ['by a behavior that ages it', () => [endsAt(0.1, (particle) => (particle.age = particle.life))]],
    ['by a behavior that cuts its life', () => [endsAt(0.1, (particle) => (particle.life = particle.age))]],
    ['by a behavior that leaves it less than a step', () => [endsAt(0.1, (p) => (p.life = p.age + STEP / 2))]],
];

function hitsGround(position: {y: number}, normal: {x: number; y: number; z: number}): boolean {
    if (position.y > 0) return false;
    normal.x = normal.z = 0;
    normal.y = 1;
    return true;
}

describe('a Death sub emitter', () => {
    describe.each(['first', 'last'] as const)('listed %s', (position) => {
        it.each(WAYS)('fires once for each particle that dies %s', (_name, behaviors) => {
            const died = jest.fn();
            const {drops, splash} = rain(behaviors(), {}, position);
            drops.addEventListener('particleDied', died);
            frames(90);
            expect(died).toHaveBeenCalledTimes(DROPS);
            expect(splash.particleNum).toBe(DROPS * SPLASH);
        });

        it('fires once for one that dies of age in the step something else ends it', () => {
            const ends = Math.round(1 / STEP) - 1;
            let step = -1;
            const end = custom({
                frameUpdate: () => step++,
                update: (particle) => {
                    if (step === ends) particle.age = particle.life;
                },
            });
            const {drops, splash} = rain([end], {}, position);
            frames(ends);
            expect([drops.particleNum, splash.particleNum]).toEqual([DROPS, 0]);
            frames(3);
            expect([drops.particleNum, splash.particleNum]).toEqual([0, DROPS * SPLASH]);
        });

        it.each([
            ['in time', 0.9],
            ['in what was its last step', 1 - 1.5 * STEP],
        ])('does not fire for one that was given more life %s', (_when, age) => {
            const again = endsAt(age, (particle) => (particle.age = 0.5));
            const {drops, splash} = rain([again], {}, position);
            frames(180);
            expect([drops.particleNum, splash.particleNum]).toEqual([DROPS, 0]);
        });
    });

    it('fires for a particle that code ends between two frames', () => {
        const {drops, splash} = rain([], {}, 'first');
        frames(5);
        drops.particles[3].age = drops.particles[3].life;
        frames(2);
        expect([drops.particleNum, splash.particleNum]).toEqual([DROPS - 1, SPLASH]);
    });

    it.each(['first', 'last'] as const)('listed %s, has a drop splash where it touches the plane', (position) => {
        const collision = ground({lifetimeLoss: 1, radiusScale: 0});
        const {drops, splash} = rain([collision], {}, position);
        let deathAt: number | undefined;
        drops.addEventListener('particleDied', ({particle}) => (deathAt = particle!.position.y));
        frames(30);
        expect(splash.particleNum).toBe(DROPS * SPLASH);
        expect(splash.particles[0].position.y).toBeCloseTo(0, 5);
        expect(deathAt).toBeCloseTo(0, 5);
    });

    it.each([true, false])('has a drop splash on the ground a resolver finds, with worldSpace %s', (worldSpace) => {
        const lands = new ApplyCollision({space: 'world', resolve: hitsGround}, 0.5, {lifetimeLoss: 1});
        const {drops, splash} = rain([lands], {worldSpace}, 'first');
        let deathAt: number | undefined;
        drops.addEventListener('particleDied', ({particle}) => {
            const {x, y, z} = particle!.position;
            const at = new CoreVector3(x, y, z);
            deathAt = (worldSpace ? at : at.applyMatrix4(drops.emitter.matrixWorld)).y;
        });
        frames(30);
        expect(splash.particleNum).toBe(DROPS * SPLASH);
        // Not in it: a drop falls 10/60 in a step, and the ground would hide what starts below.
        for (const height of [deathAt!, splash.particles[0].position.y]) {
            expect(height).toBeGreaterThan(0);
            expect(height).toBeLessThan(0.01);
        }
    });

    it('has a drop end on the plane when the hit leaves it less than a step of its life', () => {
        // It lands after 0.2 s, and 0.505 of its second goes with that.
        const collision = ground({lifetimeLoss: 0.505, radiusScale: 0}, 1);
        const {drops, splash} = rain([collision], {startLife: new ConstantValue(0.4149)}, 'last');
        let deathAt: number | undefined;
        drops.addEventListener('particleDied', ({particle}) => (deathAt = particle!.position.y));
        let seen = 0;
        drops.addBehavior(custom({update: ({age}) => (seen = Math.max(seen, age))}));
        while (splash.particleNum === 0) frames(1);
        expect(splash.particles[0].position.y).toBeCloseTo(0, 5);
        expect(deathAt).toBeCloseTo(0, 5);
        // The behaviors after the collision do not see it at the end of its life.
        expect(seen).toBeLessThan(0.21);
    });

    it('has the parent system wait for the splash of its last drop', () => {
        const {drops, splash} = rain([ground({lifetimeLoss: 1})], {}, 'last');
        splash.emissionBursts[0].time = 0.5;
        const finished = jest.fn();
        drops.addEventListener('finished', finished);
        // The drops land after 0.2 s and are gone; the system emits no more after 1 s.
        frames(40);
        expect([drops.particleNum, splash.particleNum]).toEqual([0, 0]);
        frames(10);
        expect(splash.particleNum).toBe(DROPS * SPLASH);
        frames(20);
        expect(finished).toHaveBeenCalledTimes(1);
    });

    it('fires as a trail lands, and not again as it fades', () => {
        const trail = {renderMode: RenderMode.Trail, rendererEmitterSettings: {startLength: new ConstantValue(20)}};
        const {drops, splash} = rain([ground({lifetimeLoss: 1})], trail, 'last');
        while (drops.particles[0]?.age === undefined || drops.particles[0].age < drops.particles[0].life) {
            frames(1);
        }
        frames(1);
        expect([drops.particleNum, splash.particleNum]).toEqual([DROPS, DROPS * SPLASH]);
        frames(40);
        expect([drops.particleNum, splash.particleNum]).toEqual([0, DROPS * SPLASH]);
    });

    it.each(['pauseUntilReplaced', 'loopUntilReplaced'] as const)(
        'does not fire for the particles of a ring buffer, %s',
        (ringBufferMode) => {
            const ring = {ringBufferMode, maxParticles: DROPS};
            const {drops, splash} = rain([ground({lifetimeLoss: 1})], ring, 'last');
            frames(90);
            expect([drops.particleNum, splash.particleNum]).toEqual([DROPS, 0]);
        }
    );

    it('does not fire for particles that are removed', () => {
        const {drops, splash} = rain([ground({lifetimeLoss: 1})], {}, 'last');
        frames(5);
        drops.clear();
        frames(5);
        drops.restart();
        frames(5);
        drops.restart();
        frames(2);
        expect(splash.particleNum).toBe(0);
    });

    it('splashes for the play of a shared effect the drop belonged to, which lasts until that is over', () => {
        const lands = new ApplyCollision({resolve: hitsGround}, 0.5, {lifetimeLoss: 1});
        const {drops, splash} = rain([lands], {}, 'last');
        splash.startLife = new ConstantValue(0.5);
        splash.emitter.parent = drops.emitter;
        const shared = new SharedEffect(drops.emitter);
        const rotation = new Vector3(Math.PI / 2, 0, 0);
        const plays = [2, 4].map((y) => shared.play({position: new Vector3(0, y, 0), rotation}));
        const finished = plays.map((play) => {
            const listener = jest.fn();
            play.onFinishedObservable.add(listener);
            return listener;
        });
        frames(16);
        const splashes = plays.map((play) => {
            let count = 0;
            play.forEachParticle((_particle, of) => (count += Number(of === splash)));
            return count;
        });
        expect(splashes).toEqual([DROPS * SPLASH, 0]);
        expect(finished.map((listener) => listener.mock.calls.length)).toEqual([0, 0]);
        frames(120);
        expect(finished.map((listener) => listener.mock.calls.length)).toEqual([1, 1]);
    });
});

describe('Behavior.particleDied', () => {
    it('is called once for each particle, where it died, before its object goes to another', () => {
        const heights: number[] = [];
        const told = custom({particleDied: (particle) => heights.push(particle.position.y)});
        const {drops} = rain([ground({lifetimeLoss: 1, radiusScale: 0}), told], {looping: true, duration: 0.1}, 'last');
        frames(60);
        expect(heights.length).toBeGreaterThan(DROPS * 3);
        heights.forEach((height) => expect(height).toBeCloseTo(0, 5));
        expect(drops.particleNum).toBeGreaterThan(0);
    });

    it.each([
        ['a behavior', {}],
        ['a listener', {}],
        ['a behavior', {renderMode: RenderMode.Trail, rendererEmitterSettings: {dieWithParticle: true}}],
        ['a listener', {renderMode: RenderMode.Trail, rendererEmitterSettings: {dieWithParticle: true}}],
    ])('has %s that ends the others set all of them off, %j', (who, look) => {
        const MINES = 5;
        for (let first = 0; first < MINES; first++) {
            const blast = system({emissionBursts: burst(1)});
            const mines = system({emissionBursts: burst(MINES), ...look});
            const setOff = () => {
                for (let i = 0; i < mines.particleNum; i++) mines.particles[i].age = mines.particles[i].life;
            };
            if (who === 'a behavior') mines.addBehavior(custom({particleDied: setOff}));
            else mines.addEventListener('particleDied', setOff);
            mines.addBehavior(new EmitSubParticleSystem(mines, false, blast.emitter, SubParticleEmitMode.Death));
            renderer.addSystem(mines);
            renderer.addSystem(blast);
            mines.play();
            frames(3);
            mines.particles[first].age = mines.particles[first].life;
            frames(4);
            expect([mines.particleNum, blast.particleNum]).toEqual([0, MINES]);
        }
    });

    it.each([
        ['some more life', 0.05],
        ['another step of life', 0.1 - 1.5 * STEP],
    ])('is called again for a particle that it gave %s', (_name, age) => {
        let lives = 3;
        const told = jest.fn((particle: Particle) => {
            if (--lives > 0) particle.age = age;
        });
        const ps = system({startLife: new ConstantValue(0.1), emissionBursts: burst(1)});
        ps.addBehavior(custom({particleDied: told}));
        renderer.addSystem(ps);
        ps.play();
        frames(30);
        expect(told).toHaveBeenCalledTimes(3);
        expect(ps.particleNum).toBe(0);
    });

    it('may throw, and what is emitted after that is born at once', () => {
        const ps = system({startLife: new ConstantValue(0.1), emissionBursts: burst(1)});
        ps.addBehavior(
            custom({
                particleDied: () => {
                    throw new Error('of the behavior');
                },
            })
        );
        renderer.addSystem(ps);
        ps.play();
        expect(() => frames(12)).toThrow('of the behavior');
        const {particleNum} = ps;
        ps.emitParticles(1);
        expect(ps.particleNum).toBe(particleNum + 1);
    });

    it('is not called for particles that it clears', () => {
        const ps = system({startLife: new ConstantValue(0.1), emissionBursts: burst(DROPS)});
        const told = jest.fn(() => ps.clear());
        ps.addBehavior(custom({particleDied: told}));
        renderer.addSystem(ps);
        ps.play();
        frames(12);
        expect(ps.particleNum).toBe(0);
        expect(told).toHaveBeenCalledTimes(1);
    });

    it('is not called for a trail that was fading as the behavior joined', () => {
        const ps = system({
            startLife: new ConstantValue(0.1),
            startSpeed: new ConstantValue(1),
            emissionBursts: burst(1),
            renderMode: RenderMode.Trail,
            rendererEmitterSettings: {startLength: new ConstantValue(60)},
        });
        renderer.addSystem(ps);
        ps.play();
        frames(8);
        expect(ps.particles[0].age).toBeGreaterThan(ps.particles[0].life);
        const told = jest.fn();
        ps.addBehavior(custom({particleDied: told}));
        frames(12);
        expect(ps.particleNum).toBe(0);
        expect(told).not.toHaveBeenCalled();
    });

    it.each(['a behavior', 'a listener'])(
        'has what %s emits in place of a particle born once the step is over',
        (who) => {
            const flare = system({emissionBursts: burst(1)});
            const shots = system({startLife: new ConstantValue(0.1), emissionBursts: burst(3), maxParticles: 3});
            shots.addBehavior(new EmitSubParticleSystem(shots, false, flare.emitter, SubParticleEmitMode.Birth));
            let left = 3;
            const replace = () => {
                if (left-- > 0) shots.emitParticles(1);
            };
            if (who === 'a behavior') shots.addBehavior(custom({particleDied: replace}));
            else shots.addEventListener('particleDied', replace);
            renderer.addSystem(shots);
            renderer.addSystem(flare);
            shots.play();
            while (left > 0) frames(1);
            // The full system has room for them, and they have not aged.
            expect(shots.particles.slice(0, shots.particleNum).map(({age}) => age)).toEqual([0, 0, 0]);
            frames(3);
            expect(flare.particleNum).toBe(6);
        }
    );

    it('may emit into the system itself', () => {
        const ps = system({startLife: new ConstantValue(0.1), emissionBursts: burst(DROPS)});
        let generations = 0;
        ps.addBehavior(
            custom({
                particleDied: () => {
                    if (generations++ < 100) ps.emitParticles(2);
                },
            })
        );
        renderer.addSystem(ps);
        ps.play();
        frames(9);
        expect(ps.particleNum).toBe(DROPS * 2);
        frames(7);
        expect(ps.particleNum).toBe(DROPS * 4);
    });

    it('may dispose the system', () => {
        const ps = system({startLife: new ConstantValue(0.1), emissionBursts: burst(DROPS)});
        const told = jest.fn(() => ps.dispose());
        ps.addBehavior(custom({particleDied: told}));
        renderer.addSystem(ps);
        ps.play();
        frames(12);
        expect(ps.particleNum).toBe(0);
        expect(ps.isDisposed).toBe(true);
    });
});
