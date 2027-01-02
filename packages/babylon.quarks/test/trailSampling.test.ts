import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Scene} from '@babylonjs/core/scene';
import {
    ApplyCollision,
    Behavior,
    ConstantColor,
    ConstantValue,
    IntervalValue,
    Particle,
    PointEmitter,
    TrailParticle,
    TrailSettings,
    Vector3,
    Vector4,
    VelocityOverLife,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleEmitter} from '../src/ParticleEmitter';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {QuarksLoader} from '../src/QuarksLoader';
import {serializeEffect} from '../src/QuarksSerializer';
import type {BabylonMetaData} from '../src/system/types';
import {trailLifetime, trailMinVertexDistance, trailTextureMode, trailTextureScale} from '../src/trailSettings';
import {RenderMode} from '../src/VFXBatch';

/**
 * How a trail samples its path and lays its texture along it: Unity's TrailRenderer texture
 * modes and scale, minimum vertex distance and time, and clearing the trails (`Clear()`).
 */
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

const STEP = 1 / 60;
const SPEED = 6;
const META = (): BabylonMetaData => ({geometries: {}, materials: {}, textures: {}});
/** The system's clock, to draw a frame between steps. */
const clockOf = (system: ParticleSystem) => (system as unknown as {clock: {accumulator: number}}).clock;

/** One trail particle in world space, speed 6 along +Z, with the trail `settings`. */
function trailSystem(
    settings: Partial<TrailSettings> = {},
    overrides: Partial<ParticleSystemParameters> = {}
): ParticleSystem {
    return new ParticleSystem({
        scene,
        duration: 100,
        looping: true,
        worldSpace: true,
        startLife: new ConstantValue(50),
        startSpeed: new ConstantValue(SPEED),
        startSize: new ConstantValue(1),
        startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
        emissionOverTime: new ConstantValue(0),
        emissionBursts: [{time: 0, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1}],
        shape: new PointEmitter(),
        renderMode: RenderMode.Trail,
        rendererEmitterSettings: {startLength: new ConstantValue(30), followLocalOrigin: false, ...settings},
        ...overrides,
    });
}

/** Ends a particle once it is `age` seconds old, after `last` was done to it. */
function endsAfter(age: number, last: (particle: Particle) => void = () => {}): Behavior {
    const behavior: Behavior = {
        type: 'EndsAfter',
        initialize: () => {},
        update: (particle) => {
            if (particle.age >= age) {
                last(particle);
                particle.life = particle.age;
            }
        },
        frameUpdate: () => {},
        reset: () => {},
        toJSON: () => ({type: 'EndsAfter'}),
        clone: () => behavior,
    };
    return behavior;
}

/** The system in a renderer, its one particle sent straight along +Z, stepped `steps` times. */
function flown(settings: Partial<TrailSettings> = {}, steps = 10, overrides: Partial<ParticleSystemParameters> = {}) {
    const system = trailSystem(settings, overrides);
    const renderer = new BatchedRenderer('trail', scene);
    renderer.addSystem(system);
    renderer.update(STEP);
    const particle = system.particles[0] as TrailParticle;
    particle.position.set(0, 0, 0);
    particle.velocity.set(0, 0, SPEED);
    particle.resetHistory();
    for (let i = 0; i < steps; i++) renderer.update(STEP);
    return {system, renderer, particle};
}

const buffers = (renderer: BatchedRenderer) =>
    renderer.batches[0] as unknown as {
        uvBuffer: Float32Array;
        positionBuffer: Float32Array;
        colorBuffer: Float32Array;
        maxParticles: number;
    };
/** U of drawn pair k. */
const drawnU = (renderer: BatchedRenderer, k: number) => buffers(renderer).uvBuffer[k * 4];
/** Z of drawn pair k. */
const drawnZ = (renderer: BatchedRenderer, k: number) => buffers(renderer).positionBuffer[k * 6 + 2];
/** How many pairs the batch drew. */
const drawnPairs = (renderer: BatchedRenderer) => {
    const mesh = renderer.batches[0].mesh;
    return (mesh.subMeshes?.[0]?.indexCount ?? 0) / 6 + 1;
};
const recordedZ = (particle: TrailParticle, i: number) =>
    particle.historyPositions[particle.getHistoryIndex(i) * 3 + 2];
const recordedDistance = (particle: TrailParticle, i: number) => particle.historyDistances[particle.getHistoryIndex(i)];

/**
 * A trail pinned to the emitter (`followLocalOrigin`), the emitter moved along +Z by `moves`
 * one step at a time, so the samples lie unevenly apart and no live tip is drawn.
 */
function walked(settings: Partial<TrailSettings>, moves: number[]) {
    const system = trailSystem({followLocalOrigin: true, ...settings}, {startSpeed: new ConstantValue(0)});
    const renderer = new BatchedRenderer('walk', scene);
    renderer.addSystem(system);
    renderer.update(STEP);
    (system.particles[0] as TrailParticle).resetHistory();
    for (const move of moves) {
        system.emitter.position.z += move;
        // The simulation reads the emitter's matrix as it stands, so bring it up to date as a frame would.
        system.emitter.computeWorldMatrix(true);
        renderer.update(STEP);
    }
    return {system, renderer, particle: system.particles[0] as TrailParticle};
}

describe('the texture along a trail', () => {
    // Four short steps then four long ones: 8 samples, the second half of them three times as far apart.
    const MOVES = [0, 1, 1, 1, 1, 3, 3, 3];

    it('stretches once along the ribbon by distance by default', () => {
        const {renderer, particle} = walked({}, MOVES);
        expect(particle.historyCount).toBe(MOVES.length);
        expect(drawnPairs(renderer)).toBe(MOVES.length);
        // 13 units in all: the middle sample, 4 units in, sits at 4/13, not at the half way of the samples.
        expect(drawnU(renderer, 0)).toBeCloseTo(0);
        expect(drawnU(renderer, 4)).toBeCloseTo(4 / 13);
        expect(drawnU(renderer, 7)).toBeCloseTo(1);
        renderer.dispose();
    });

    it('distributes the texture per segment when asked, as it did before', () => {
        const {renderer} = walked({textureMode: 'distributePerSegment'}, MOVES);
        expect(drawnU(renderer, 4)).toBeCloseTo(4 / 7);
        expect(drawnU(renderer, 7)).toBeCloseTo(1);
        renderer.dispose();
    });

    it('tiles the texture per world unit, anchored where the particle was born', () => {
        const {renderer} = walked({textureMode: 'tile', textureScale: 0.5}, MOVES);
        expect(drawnU(renderer, 0)).toBeCloseTo(0);
        expect(drawnU(renderer, 4)).toBeCloseTo(4 * 0.5);
        expect(drawnU(renderer, 7)).toBeCloseTo(13 * 0.5);
        renderer.dispose();
    });

    it('tiles from the particle back with uvFromHead', () => {
        const {renderer} = walked({textureMode: 'tile', uvFromHead: true}, MOVES);
        expect(drawnU(renderer, 7)).toBeCloseTo(0);
        expect(drawnU(renderer, 4)).toBeCloseTo(9);
        expect(drawnU(renderer, 0)).toBeCloseTo(13);
        renderer.dispose();
    });

    it('keeps a tiled sample at its U while the trail grows', () => {
        const {system, renderer} = flown({textureMode: 'tile'}, 10);
        const before = [drawnU(renderer, 0), drawnU(renderer, 3)];
        for (let i = 0; i < 5; i++) renderer.update(STEP);
        expect(drawnU(renderer, 0)).toBeCloseTo(before[0]);
        expect(drawnU(renderer, 3)).toBeCloseTo(before[1]);
        // One repeat every unit of the particle's travel.
        expect(drawnU(renderer, 10) - drawnU(renderer, 0)).toBeCloseTo(SPEED * STEP * 10, 4);
        renderer.dispose();
        system.dispose();
    });

    it('tiles in world units behind a scaled local-space emitter recording in world space', () => {
        const system = trailSystem(
            {textureMode: 'tile', recordWorldSpace: true},
            {worldSpace: false, startSpeed: new ConstantValue(0)}
        );
        system.emitter.scaling.setAll(2);
        system.emitter.computeWorldMatrix(true);
        const renderer = new BatchedRenderer('scaled', scene);
        renderer.addSystem(system);
        renderer.update(STEP);
        const particle = system.particles[0] as TrailParticle;
        particle.position.set(0, 0, 0);
        particle.velocity.set(0, 0, 1); // 1 local unit a second: 2 world units
        particle.resetHistory();
        for (let i = 0; i < 10; i++) renderer.update(STEP);
        // The ribbon spans 9 steps, 0.3 world units: U counts world units, not local ones doubled.
        expect(drawnZ(renderer, 9) - drawnZ(renderer, 0)).toBeCloseTo(0.3, 4);
        expect(drawnU(renderer, 9) - drawnU(renderer, 0)).toBeCloseTo(0.3, 4);
        renderer.dispose();
        system.dispose();
    });

    it('keeps tile U small however far the particle has travelled', () => {
        const {system, renderer, particle} = flown({textureMode: 'tile', lifetime: 0.1}, 10);
        // 10 000 units behind the tail already: U starts within the first repeat.
        for (let i = 0; i < particle.historyCapacity; i++) particle.historyDistances[i] += 10000.25;
        renderer.batches[0].update();
        expect(drawnU(renderer, 0)).toBeGreaterThanOrEqual(0);
        expect(drawnU(renderer, 0)).toBeLessThan(1);
        // Within the float32 resolution of a distance in the ten thousands.
        expect(drawnU(renderer, 6) - drawnU(renderer, 0)).toBeCloseTo(6 * SPEED * STEP, 2);
        renderer.dispose();
        system.dispose();
    });

    it('runs tile U on through a tessellated ribbon', () => {
        const {system, renderer} = flown({textureMode: 'tile', tessellation: 3}, 10);
        const pairs = drawnPairs(renderer);
        expect(pairs).toBe(9 * 4 + 1);
        for (let k = 1; k < pairs; k++) {
            expect(drawnU(renderer, k) - drawnU(renderer, k - 1)).toBeCloseTo((SPEED * STEP) / 4, 4);
        }
        renderer.dispose();
        system.dispose();
    });

    it('repeats the texture once per segment, scaled', () => {
        const {renderer} = walked({textureMode: 'repeatPerSegment', textureScale: 2}, MOVES);
        expect(drawnU(renderer, 0)).toBeCloseTo(0);
        expect(drawnU(renderer, 3)).toBeCloseTo(6);
        expect(drawnU(renderer, 7)).toBeCloseTo(14);
        renderer.dispose();
    });

    it('scales the stretched texture over the ribbon', () => {
        const {renderer} = walked({textureScale: 3}, MOVES);
        expect(drawnU(renderer, 7)).toBeCloseTo(3);
        const head = walked({textureScale: 3, uvFromHead: true}, MOVES);
        expect(drawnU(head.renderer, 0)).toBeCloseTo(3);
        expect(drawnU(head.renderer, 7)).toBeCloseTo(0);
        renderer.dispose();
        head.renderer.dispose();
    });

    it('records each sample its distance along the trail, the live tip included', () => {
        const {system, renderer, particle} = flown({}, 10);
        const perStep = SPEED * STEP;
        expect(recordedDistance(particle, 0)).toBe(0);
        expect(recordedDistance(particle, 5)).toBeCloseTo(5 * perStep, 4);
        // Drawn between steps, the tip runs ahead by the residual and the stretch spans it too.
        clockOf(system).accumulator = STEP / 2;
        renderer.batches[0].update();
        const pairs = drawnPairs(renderer);
        expect(pairs).toBe(particle.historyCount + 1);
        expect(drawnU(renderer, pairs - 1)).toBeCloseTo(1);
        // Nine segments recorded and half a step of tip: the head sits at 9 / 9.5.
        expect(drawnU(renderer, pairs - 2)).toBeCloseTo(9 / 9.5, 3);
        renderer.dispose();
        system.dispose();
    });

    it('lays a ribbon that has not moved out per segment rather than at one U', () => {
        const {system, renderer} = flown({uvFromHead: true}, 10, {startSpeed: new ConstantValue(0)});
        const particle = system.particles[0] as TrailParticle;
        particle.velocity.set(0, 0, 0);
        for (let i = 0; i < 5; i++) renderer.update(STEP);
        expect(drawnU(renderer, 0)).toBeCloseTo(1);
        expect(drawnU(renderer, drawnPairs(renderer) - 1)).toBeCloseTo(0);
        renderer.dispose();
        system.dispose();
    });
});

describe('how a trail samples its path', () => {
    it('records a sample every step by default', () => {
        const {system, renderer, particle} = flown({}, 10);
        expect(particle.historyCount).toBe(10);
        renderer.dispose();
        system.dispose();
    });

    it('fixes a sample only every minVertexDistance, the head following the particle meanwhile', () => {
        // 0.1 a step; a sample is fixed once the particle is 0.25 from the last fixed one: every
        // third step, so 30 steps fix ten samples 0.3 apart, and the head follows.
        const {system, renderer, particle} = flown({minVertexDistance: 0.25}, 30);
        const count = particle.historyCount;
        expect(count).toBe(11);
        for (let i = 1; i + 1 < count; i++) {
            expect(recordedZ(particle, i) - recordedZ(particle, i - 1)).toBeCloseTo(0.3, 4);
        }
        // The newest sample is where the particle is now, whatever its distance from the one before.
        expect(recordedZ(particle, count - 1)).toBeCloseTo(particle.position.z, 5);
        // Distances follow the moves, not the steps.
        expect(recordedDistance(particle, count - 1)).toBeCloseTo(particle.position.z - recordedZ(particle, 0), 4);
        renderer.dispose();
        system.dispose();
    });

    it('draws the head back by the step that ran ahead, not by the segment it is following', () => {
        // The head follows the particle over 1 unit; a frame half a step behind the last step pulls
        // it back half a step (0.05), not half the segment.
        const {system, renderer, particle} = flown({minVertexDistance: 1}, 8);
        expect(particle.historyCount).toBe(2);
        const head = particle.position.z;
        clockOf(system).accumulator = -STEP / 2;
        renderer.batches[0].update();
        const pairs = drawnPairs(renderer);
        expect(pairs).toBe(2);
        expect(drawnZ(renderer, 1)).toBeCloseTo(head - (SPEED * STEP) / 2, 4);
        renderer.dispose();
        system.dispose();
    });

    it('keeps a standing particle at two samples instead of filling its history', () => {
        const {system, renderer, particle} = flown({minVertexDistance: 0.15}, 2);
        particle.velocity.set(0, 0, 0);
        for (let i = 0; i < 40; i++) renderer.update(STEP);
        expect(particle.historyCount).toBe(2);
        renderer.dispose();
        system.dispose();
    });

    it('drops samples older than the lifetime', () => {
        // Samples a step apart: 0.1 s keeps the last seven (ages 0 to 6 steps) of the 30 the history could hold.
        const {system, renderer, particle} = flown({lifetime: 0.1}, 20);
        expect(particle.historyCount).toBe(7);
        // The oldest kept is 6 steps behind the head.
        expect(recordedZ(particle, 6) - recordedZ(particle, 0)).toBeCloseTo(6 * SPEED * STEP, 4);
        renderer.dispose();
        system.dispose();
    });

    it('keeps aging a dead particle out, samples expiring as they would alive', () => {
        const {system, renderer, particle} = flown({lifetime: 0.05}, 10, {startLife: new ConstantValue(0.3)});
        expect(particle.historyCount).toBe(4);
        // Dead at 0.3 s: the samples left expire within the lifetime, and the particle with them.
        for (let i = 0; i < 12; i++) renderer.update(STEP);
        expect(system.particleNum).toBe(0);
        renderer.dispose();
        system.dispose();
    });

    it.each([0, 0.05, 0.2])('keeps the samples of a time through a hit that costs %p of the life', (lifetimeLoss) => {
        const wall = new ApplyCollision(undefined, 1, {
            planes: [{position: {x: 0, y: 0, z: 2}, normal: {x: 0, y: 0, z: -1}}],
            lifetimeLoss,
            radiusScale: 0,
        });
        const {renderer, particle} = flown({lifetime: 0.4, startLength: new ConstantValue(60)}, 30, {
            startLife: new ConstantValue(3),
            behaviors: [wall],
        });
        expect(particle.velocity.z).toBeLessThan(0);
        // 0.4 s at a sample a step, and one more or less for the rounding.
        expect(particle.historyCount).toBeGreaterThanOrEqual(24);
        expect(particle.historyCount).toBeLessThanOrEqual(25);
        renderer.dispose();
    });

    describe.each<[string, boolean, Partial<TrailSettings>]>([
        ['in local space', false, {}],
        ['in world space', true, {}],
        ['recorded in the world', false, {recordWorldSpace: true}],
        ['with a minimum distance between samples', true, {minVertexDistance: 0.35}],
    ])('ends the ribbon %s where its particle does', (_name, worldSpace, settings) => {
        const WALL = 1.05;
        /** Where the emitter is, along the way of the particle: its planes go by it, and its frame. */
        const AWAY = 3;
        const shift = settings.recordWorldSpace ? AWAY : 0;

        /** Flies until the particle, ended by `behaviors` or of age, has died; what was told and is drawn of it. */
        function end(overrides: Partial<ParticleSystemParameters>) {
            let toldAt = NaN;
            const told: Behavior = {
                type: 'Told',
                initialize: () => {},
                update: () => {},
                frameUpdate: () => {},
                reset: () => {},
                toJSON: () => ({type: 'Told'}),
                clone: () => told,
                particleDied: ({position}) => (toldAt = position.z),
            };
            const {behaviors = [], ...others} = overrides;
            const flight = flown(settings, 0, {worldSpace, behaviors: [...behaviors, told], ...others});
            const {system, renderer, particle} = flight;
            system.emitter.position.z = AWAY;
            system.emitter.computeWorldMatrix(true);
            let before: number[] = [];
            const recorded = () => Array.from({length: particle.historyCount}, (_, i) => recordedZ(particle, i));
            while (!particle.died) {
                before = recorded();
                renderer.update(STEP);
            }
            const samples = recorded();
            expect(samples.length).toBeGreaterThan(2);
            // It goes one way, with no sample twice.
            samples.slice(1).forEach((z, i) => expect(z - samples[i]).toBeGreaterThan(1e-3));
            // Where a sub emitter's burst starts, and the event of the system tells.
            expect(samples[samples.length - 1]).toBeCloseTo(toldAt + shift, 6);
            expect(particle.position.z).toBeCloseTo(toldAt, 6);
            return {...flight, samples, before};
        }

        it('on a wall, which it stays at as it fades', () => {
            const wall = new ApplyCollision(undefined, 0.5, {
                planes: [{position: {x: 0, y: 0, z: WALL}, normal: {x: 0, y: 0, z: -1}}],
                lifetimeLoss: 1,
                radiusScale: 0,
            });
            const died = jest.fn();
            const {system, renderer, particle, samples} = end({behaviors: [wall]});
            system.addEventListener('particleDied', (event) => died(event.particle!.position.z));
            const place = worldSpace ? WALL + AWAY : WALL;
            expect(particle.position.z).toBeCloseTo(place, 5);
            renderer.update(STEP);
            expect(recordedZ(particle, 0) - samples[0]).toBeCloseTo(SPEED * STEP, 3);
            for (let i = 0; i < 40; i++) renderer.update(STEP);
            expect(system.particleNum).toBe(0);
            expect(died.mock.calls).toEqual([[expect.closeTo(place, 5)]]);
            renderer.dispose();
        });

        it('on a collider that a resolver finds, not in it and back', () => {
            const resolver = {
                resolve(position: {z: number}, normal: {x: number; y: number; z: number}) {
                    normal.x = normal.y = 0;
                    normal.z = -1;
                    return position.z > WALL;
                },
            };
            const {renderer, particle} = end({
                behaviors: [new ApplyCollision(resolver, 0.5, {lifetimeLoss: 1})],
            });
            expect(particle.position.z).toBeLessThanOrEqual(WALL);
            expect(particle.position.z).toBeGreaterThan(WALL - (SPEED * STEP) / 60);
            renderer.dispose();
        });

        it.each([
            ['of age', {startLife: new ConstantValue(0.2)}],
            ['in the last step of its life', {startLife: new ConstantValue(0.21)}],
            ['ended by a behavior', {behaviors: [endsAfter(0.2)]}],
        ])('dying %s, with no sample more', (_way, overrides) => {
            const {renderer, before, samples} = end(overrides);
            expect(samples[samples.length - 1]).toBe(before[before.length - 1]);
            // It fades from that step on.
            expect(samples[0] - before[0]).toBeCloseTo(SPEED * STEP, 3);
            expect(samples).toHaveLength(settings.minVertexDistance ? before.length : before.length - 1);
            renderer.dispose();
        });
    });

    describe('with a particle that something carries', () => {
        const across = () => new VelocityOverLife(new ConstantValue(2), new ConstantValue(0), new ConstantValue(0));

        it.each<[string, number, Partial<TrailSettings>, Partial<ParticleSystemParameters>, number]>([
            ['by its behaviors', 0.2, {}, {behaviors: [across()]}, 0],
            // Thirty steps, which add up to a hair less.
            ['by its behaviors', 0.5, {}, {behaviors: [across()]}, 0],
            ['by its emitter, recorded in the world', 0.2, {recordWorldSpace: true}, {worldSpace: false}, 2],
        ])('%s, takes no last sample as it dies of age (%d)', (_way, life, settings, overrides, speed) => {
            const {system, renderer, particle} = flown(settings, 0, {startLife: new ConstantValue(life), ...overrides});
            let before = 0;
            while (!particle.died) {
                before = particle.historyCount;
                system.emitter.position.x += speed * STEP;
                system.emitter.computeWorldMatrix(true);
                renderer.update(STEP);
            }
            expect(before).toBeGreaterThan(8);
            expect(particle.historyCount).toBe(before - 1);
            renderer.dispose();
        });

        it.each<[string, Partial<TrailSettings>, Partial<ParticleSystemParameters>]>([
            ['in local space', {}, {worldSpace: false}],
            ['in world space', {}, {}],
            ['recorded in the world', {recordWorldSpace: true}, {worldSpace: false}],
        ])('%s, ends at the plane that carries it in, not behind it and back', (_way, settings, overrides) => {
            const AWAY = 3;
            for (let wall = 1; wall < 1.25; wall += 0.03) {
                const hit = new ApplyCollision(undefined, 0.5, {
                    planes: [{position: {x: 0, y: 0, z: wall}, normal: {x: 0, y: 0, z: -1}}],
                    lifetimeLoss: 1,
                    radiusScale: 0,
                });
                const rush = new VelocityOverLife(new ConstantValue(0), new ConstantValue(0), new ConstantValue(9));
                const {system, renderer, particle} = flown(settings, 0, {behaviors: [hit, rush], ...overrides});
                // The planes go with the emitter.
                system.emitter.position.z = AWAY;
                system.emitter.computeWorldMatrix(true);
                while (!particle.died) renderer.update(STEP);
                const recorded = wall + (system.worldSpace || settings.recordWorldSpace ? AWAY : 0);
                const samples = Array.from({length: particle.historyCount}, (_, i) => recordedZ(particle, i));
                expect(samples.length).toBeGreaterThan(2);
                expect(samples).toEqual(samples.slice().sort((a, b) => a - b));
                expect(samples[samples.length - 1]).toBeGreaterThan(recorded - 0.25 / 32);
                expect(samples[samples.length - 1]).toBeLessThan(recorded + 0.25 / 32);
                renderer.dispose();
            }
        });
    });

    describe('fading once its particle has died', () => {
        /** The ends of the ribbon as drawn and how many steps it took to run out, from the step before the death on. */
        function fade(settings: Partial<TrailSettings>, overrides: Partial<ParticleSystemParameters> = {}) {
            const long = {startLength: new ConstantValue(600), ...settings};
            const flight = flown(long, 0, {startLife: new ConstantValue(1), ...overrides});
            const {system, renderer, particle} = flight;
            const drawn = () => ({tail: drawnZ(renderer, 0), head: drawnZ(renderer, drawnPairs(renderer) - 1)});
            let before = drawn();
            while (!particle.died) {
                before = drawn();
                if (settings.followLocalOrigin) {
                    system.emitter.position.z += SPEED * STEP;
                    system.emitter.computeWorldMatrix(true);
                }
                renderer.update(STEP);
            }
            const ends = [before];
            let steps = 1;
            for (; system.particleNum > 0; steps++) {
                // A ribbon of one point is not drawn.
                if (particle.historyCount > 1) ends.push(drawn());
                renderer.update(STEP);
            }
            renderer.dispose();
            return {steps, ends};
        }

        const DISTANCES = [0, 0.05, 0.2, 0.35, 1, 4];

        it.each(DISTANCES)('runs out at the pace it was laid, with points %d apart', (minVertexDistance) => {
            const {steps, ends} = fade({minVertexDistance});
            expect(steps).toBe(fade({}).steps);
            expect(steps).toBeGreaterThanOrEqual(57);
            expect(steps).toBeLessThanOrEqual(60);
            expect(ends.length).toBeGreaterThan(55);
            ends.slice(1).forEach(({tail, head}, i) => {
                expect(tail - ends[i].tail).toBeCloseTo(SPEED * STEP, 3);
                expect(head).toBeCloseTo(ends[0].head, 5);
            });
        });

        it.each(DISTANCES)('has the points last their lifetime, %d apart', (minVertexDistance) => {
            const {steps, ends} = fade({minVertexDistance, lifetime: 0.5});
            expect(steps).toBeGreaterThanOrEqual(30);
            expect(steps).toBeLessThanOrEqual(31);
            ends.slice(2).forEach(({tail}, i) => {
                expect(tail - ends[i + 1].tail).toBeGreaterThan(-1e-5);
                expect(tail - ends[i + 1].tail).toBeLessThan(SPEED * STEP + 1e-3);
            });
        });

        it.each<[string, Partial<TrailSettings>]>([
            ['in local space', {}],
            ['recorded in the world', {recordWorldSpace: true}],
            ['pinned to an emitter on its way', {followLocalOrigin: true, recordWorldSpace: true}],
        ])('runs out alike %s', (_space, settings) => {
            const steps = (minVertexDistance: number) =>
                fade({...settings, minVertexDistance}, {worldSpace: false}).steps;
            expect(steps(0.35)).toBe(steps(0));
        });

        it('takes as long as its points span where there is no room for more', () => {
            // Ten points a third of a unit and more apart: four steps each, and the one that follows.
            const {steps} = fade({minVertexDistance: 0.35, startLength: new ConstantValue(10)});
            expect(steps).toBeGreaterThan(32);
            expect(steps).toBeLessThanOrEqual(37);
            expect(fade({startLength: new ConstantValue(10)}).steps).toBe(10);
        });

        /** Ends its particle on a wall at z = 8, far enough that a history of eight samples was full. */
        const wallAhead = (kind: string) => {
            const resolver = {
                resolve(position: {z: number}, normal: {x: number; y: number; z: number}) {
                    normal.x = normal.y = 0;
                    normal.z = -1;
                    return position.z > 8;
                },
            };
            const planes = [{position: {x: 0, y: 0, z: 8}, normal: {x: 0, y: 0, z: -1}}];
            return kind === 'a resolver'
                ? new ApplyCollision(resolver, 0.5, {lifetimeLoss: 1})
                : new ApplyCollision(undefined, 0.5, {planes, lifetimeLoss: 1, radiusScale: 0});
        };

        it.each([
            ['a resolver', 0.05],
            ['a resolver', 0.35],
            ['a plane', 0.05],
            ['a plane', 0.35],
        ])('moves on at once after a collision with %s cut a full history short, points %d apart', (kind, distance) => {
            const overrides = {startLife: new ConstantValue(50), behaviors: [wallAhead(kind)]};
            const settings = {minVertexDistance: distance, startLength: new ConstantValue(8)};
            const {steps, ends} = fade({...settings, lifetime: 5}, overrides);
            expect(steps).toBe(fade(settings, overrides).steps);
            expect(steps).toBeLessThan(40);
            ends.slice(2).forEach(({tail}, i) => expect(tail - ends[i + 1].tail).toBeGreaterThan(0.03));
        });

        it('goes by the lifetime its last point had, not by a longer one it was given since', () => {
            const {system, renderer, particle} = flown({minVertexDistance: 0.35, lifetime: 0.3}, 0, {
                startLife: new ConstantValue(1),
            });
            for (let i = 0; i < 55; i++) renderer.update(STEP);
            (system.rendererEmitterSettings as TrailSettings).lifetime = 5;
            while (!particle.died) renderer.update(STEP);
            let steps = 0;
            for (; system.particleNum > 0; steps++) renderer.update(STEP);
            expect(steps).toBeLessThan(30);
            renderer.dispose();
        });

        describe('behind a particle that stood still at its end', () => {
            /** Goes for half a second, then stands. */
            const stops: Behavior = {
                ...endsAfter(Infinity),
                update: (particle) => particle.velocity.set(0, 0, particle.age < 0.5 ? SPEED : 0),
            };
            const overrides = {startLife: new ConstantValue(4), behaviors: [stops]};
            const startLength = new ConstantValue(30);

            it.each([0.1, 0.35, 1])('takes no longer for that, points %d apart', (minVertexDistance) => {
                const {steps, ends} = fade({minVertexDistance, startLength}, overrides);
                expect(fade({startLength}, overrides).steps).toBe(30);
                expect(Math.abs(steps - 30)).toBeLessThanOrEqual(1);
                // To its very end at the pace it was laid.
                ends.slice(1).forEach(({tail}, i) => expect(tail - ends[i].tail).toBeCloseTo(SPEED * STEP, 3));
            });

            it('goes sooner where its points have lasted for some of their lifetime', () => {
                // It stood for half a second of the 0.8 that the last point has.
                const {steps} = fade(
                    {minVertexDistance: 0.35, startLength, lifetime: 0.8},
                    {...overrides, startLife: new ConstantValue(1)}
                );
                expect(steps).toBeGreaterThanOrEqual(17);
                expect(steps).toBeLessThanOrEqual(21);
                // And at once where all of them have.
                expect(fade({minVertexDistance: 0.35, startLength, lifetime: 0.8}, overrides).steps).toBe(1);
            });

            it('goes at once where it never went anywhere', () => {
                const still = {
                    startLife: new ConstantValue(1),
                    behaviors: [{...stops, update: (particle: Particle) => particle.velocity.set(0, 0, 0)}],
                };
                expect(fade({minVertexDistance: 0.35, startLength}, still).steps).toBe(1);
            });

            it.each([
                ['in the world', true, {}],
                ['in local space, recorded in the world', false, {recordWorldSpace: true}],
            ])('pinned to an emitter that rested %s', (_space, worldSpace, settings) => {
                const {system, renderer, particle} = flown(
                    {minVertexDistance: 0.35, followLocalOrigin: true, startLength, ...settings},
                    0,
                    {startLife: new ConstantValue(4), worldSpace}
                );
                for (let i = 0; !particle.died; i++) {
                    if (i < 20) {
                        system.emitter.position.z += SPEED * STEP;
                        system.emitter.computeWorldMatrix(true);
                    }
                    renderer.update(STEP);
                }
                let steps = 1;
                for (; system.particleNum > 0; steps++) renderer.update(STEP);
                expect(steps).toBeGreaterThanOrEqual(19);
                expect(steps).toBeLessThanOrEqual(21);
                renderer.dispose();
            });

            it('has one that creeps on keep its pace', () => {
                const creeps: Behavior = {
                    ...stops,
                    update: (particle) => particle.velocity.set(0, 0, particle.age < 0.5 ? SPEED : 0.06),
                };
                // Three and a half seconds for the last fifth of a unit, a thousandth a step.
                const {steps} = fade({minVertexDistance: 0.35}, {...overrides, behaviors: [creeps]});
                expect(steps).toBeGreaterThan(230);
                expect(steps).toBeLessThanOrEqual(241);
            });
        });

        describe('with its texture laid out per segment', () => {
            /** The U of each drawn pair in the steps after the death, with the number of points. */
            function layout(settings: Partial<TrailSettings>) {
                const {renderer, particle} = flown(
                    {minVertexDistance: 1, startLength: new ConstantValue(600), ...settings},
                    0,
                    {startLife: new ConstantValue(1)}
                );
                while (!particle.died) renderer.update(STEP);
                const frames: {points: number; u: number[]; z: number[]}[] = [];
                while (particle.historyCount > 1) {
                    const pairs = Array.from({length: drawnPairs(renderer)}, (_, k) => k);
                    frames.push({
                        points: particle.historyCount,
                        u: pairs.map((k) => drawnU(renderer, k)),
                        z: pairs.map((k) => drawnZ(renderer, k)),
                    });
                    renderer.update(STEP);
                }
                renderer.dispose();
                expect(frames.length).toBeGreaterThan(50);
                return frames;
            }

            it.each([0, 3])('cuts the repeat of a segment with it, tessellation %d', (tessellation) => {
                const per = tessellation + 1;
                const frames = layout({textureMode: 'repeatPerSegment', tessellation});
                let cut = 0;
                for (const {points, u, z} of frames) {
                    // Each point at its own repeat, and the tail as far into the first as it has been cut.
                    for (let i = 1; i < points; i++) expect(u[i * per]).toBeCloseTo(i, 4);
                    for (let k = 1; k <= per; k++) expect(u[k] - u[0]).toBeCloseTo(((1 - u[0]) * k) / per, 4);
                    if (points > 2 && u[0] < 0.95) {
                        // As dense as where nothing was cut: a segment is 1 to 1.1 units long.
                        const length = (z[per] - z[0]) / (1 - u[0]);
                        expect(length).toBeGreaterThan(0.99);
                        expect(length).toBeLessThan(1.11);
                    }
                    if (u[0] > 0.5) cut++;
                }
                expect(cut).toBeGreaterThan(15);
            });

            it('cuts it alike where U runs from the head', () => {
                for (const {points, u} of layout({textureMode: 'repeatPerSegment', uvFromHead: true})) {
                    for (let i = 1; i < points; i++) expect(u[i]).toBeCloseTo(points - 1 - i, 4);
                    expect(u[0]).toBeGreaterThan(points - 2);
                    expect(u[0]).toBeLessThanOrEqual(points - 1);
                }
            });

            it.each([0, 3])('moves the texture over the ribbon without a jump, tessellation %d', (tessellation) => {
                const frames = layout({textureMode: 'distributePerSegment', tessellation});
                for (let f = 1; f < frames.length; f++) {
                    const [before, now] = [frames[f - 1], frames[f]];
                    expect(now.u[0]).toBe(0);
                    expect(now.u[now.u.length - 1]).toBeCloseTo(1, 4);
                    if (now.points < 3) continue;
                    // From the head back, the points that both have.
                    for (let k = 1; k < now.u.length - 1; k++) {
                        const moved = before.u[before.u.length - k] - now.u[now.u.length - k];
                        expect(moved).toBeGreaterThan(-1e-4);
                        expect(moved).toBeLessThan(0.1);
                    }
                }
            });
        });

        it('keeps to a pace that changed on the way', () => {
            const brake: Behavior = {
                ...endsAfter(Infinity),
                update: (particle) => particle.velocity.set(0, 0, particle.age < 0.5 ? SPEED : SPEED / 4),
            };
            const {steps, ends} = fade({minVertexDistance: 0.35}, {behaviors: [brake]});
            expect(steps).toBe(fade({}).steps);
            const paces = ends.slice(1).map(({tail}, i) => tail - ends[i].tail);
            expect(paces[10]).toBeCloseTo(SPEED * STEP, 3);
            expect(paces[45]).toBeCloseTo((SPEED * STEP) / 4, 3);
        });

        it.each([0, 0.35])('goes once its particle does where it dies with it (points %d apart)', (distance) => {
            expect(fade({minVertexDistance: distance, dieWithParticle: true}).steps).toBe(1);
        });

        it('takes a shorter lifetime up on the way, and stands still while paused', () => {
            const {system, renderer, particle} = flown({minVertexDistance: 0.35}, 0, {startLife: new ConstantValue(1)});
            while (!particle.died) renderer.update(STEP);
            for (let i = 0; i < 10; i++) renderer.update(STEP);
            const tail = recordedZ(particle, 0);
            system.pause();
            for (let i = 0; i < 30; i++) renderer.update(STEP);
            expect(recordedZ(particle, 0)).toBe(tail);
            system.play();
            (system.rendererEmitterSettings as TrailSettings).lifetime = 0.3;
            renderer.update(STEP);
            // 18 steps behind now, which is 12 after the last point.
            expect(recordedZ(particle, particle.historyCount - 1) - recordedZ(particle, 0)).toBeCloseTo(0.6, 1);
            renderer.dispose();
        });

        it.each([0, 0.35])('has the system finish, and stop, after it (points %d apart)', (minVertexDistance) => {
            const finished = jest.fn();
            const {system, renderer, particle} = flown({minVertexDistance, startLength: new ConstantValue(600)}, 0, {
                startLife: new ConstantValue(1),
                duration: 0.5,
                looping: false,
                stopAction: 'destroy',
            });
            system.addEventListener('finished', finished);
            while (!particle.died) renderer.update(STEP);
            for (let i = 0; i < 55; i++) renderer.update(STEP);
            expect(finished).not.toHaveBeenCalled();
            expect(system.isDisposed).toBe(false);
            for (let i = 0; i < 8; i++) renderer.update(STEP);
            expect(finished).toHaveBeenCalledTimes(1);
            expect(system.isDisposed).toBe(true);
            renderer.dispose();
        });

        it('keeps the side of a swept ribbon that ends on a wall', () => {
            const wall = new ApplyCollision(undefined, 1, {
                planes: [{position: {x: 0, y: 0, z: 1.05}, normal: {x: 0, y: 0, z: -1}}],
                lifetimeLoss: 1,
                radiusScale: 0,
            });
            const {system, renderer, particle} = flown({minVertexDistance: 0.9, sideAxis: {x: 1, y: 0, z: 0}}, 0, {
                behaviors: [wall],
            });
            while (!particle.died) renderer.update(STEP);
            for (let steps = 0; system.particleNum > 0; steps++) {
                expect(steps).toBeLessThan(15);
                for (let i = 0; i < particle.historyCount; i++) {
                    const at = particle.getHistoryIndex(i) * 3;
                    expect(Array.from(particle.historySides.subarray(at, at + 3))).toEqual([1, 0, 0]);
                }
                renderer.update(STEP);
            }
            renderer.dispose();
        });

        it('cuts the width, colour, side and distance of its end with it', () => {
            const {renderer, particle} = flown(
                {
                    minVertexDistance: 1,
                    sideAxis: {x: 1, y: 0, z: 0},
                    textureMode: 'tile',
                    startLength: new ConstantValue(600),
                },
                0,
                {startLife: new ConstantValue(1)}
            );
            while (!particle.died) renderer.update(STEP);
            // The oldest piece as if it were laid from wide, red and along X to thin, blue and along Y.
            const [tail, next] = [particle.getHistoryIndex(0), particle.getHistoryIndex(1)];
            particle.historySizes.set([3], tail);
            particle.historySizes.set([1], next);
            particle.historyColors.set([1, 0, 0, 1], tail * 4);
            particle.historyColors.set([0, 0, 1, 0], next * 4);
            particle.historySides.set([1, 0, 0], tail * 3);
            particle.historySides.set([0, 1, 0], next * 3);
            const from = recordedZ(particle, 0);
            const whole = recordedZ(particle, 1) - from;
            renderer.update(STEP);
            const cut = (recordedZ(particle, 0) - from) / whole;
            expect(cut).toBeGreaterThan(0.05);
            expect(cut).toBeLessThan(0.3);
            expect(particle.historySizes[tail]).toBeCloseTo(3 - 2 * cut, 5);
            const color = [1 - cut, 0, cut, 1 - cut].map((value) => expect.closeTo(value, 5));
            expect(Array.from(particle.historyColors.subarray(tail * 4, tail * 4 + 4))).toEqual(color);
            const side = [1 - cut, cut, 0].map((value) => expect.closeTo(value, 5));
            expect(Array.from(particle.historySides.subarray(tail * 3, tail * 3 + 3))).toEqual(side);
            expect(recordedDistance(particle, 1) - recordedDistance(particle, 0)).toBeCloseTo(whole * (1 - cut), 5);
            renderer.dispose();
        });
    });

    it('drops all that a plane which comes at its particle passed since', () => {
        const hit = new ApplyCollision(undefined, 0.5, {
            planes: [{position: {x: 0, y: 0, z: 6.05}, normal: {x: 0, y: 0, z: -1}}],
            lifetimeLoss: 1,
            radiusScale: 0,
        });
        const {system, renderer, particle} = flown({}, 0, {behaviors: [hit]});
        while (!particle.died) {
            // Four times as fast as the particle.
            system.emitter.position.z -= 4 * SPEED * STEP;
            system.emitter.computeWorldMatrix(true);
            renderer.update(STEP);
        }
        const samples = Array.from({length: particle.historyCount}, (_, i) => recordedZ(particle, i));
        expect(samples.length).toBeGreaterThan(5);
        expect(samples).toEqual(samples.slice().sort((a, b) => a - b));
        renderer.dispose();
    });

    it('keeps the ribbon of a particle that slid along the plane it ends on', () => {
        const ground = new ApplyCollision(undefined, 0, {
            planes: [{position: {x: 0, y: -1, z: 0}, normal: {x: 0.6, y: 0.8, z: 0}}],
            lifetimeLoss: 0.05,
            radiusScale: 0,
        });
        const {renderer, particle} = flown({}, 0, {behaviors: [ground]});
        particle.position.set(0, -1, 0);
        while (!particle.died) {
            // Something presses it on.
            particle.velocity.x -= 0.6;
            particle.velocity.y -= 0.8;
            renderer.update(STEP);
        }
        expect(particle.historyCount).toBeGreaterThan(15);
        renderer.dispose();
    });

    it.each([1e-6, 1e-3, 2.5e-3])(
        'takes no last sample a hair from the one before, on a surface %d past it',
        (past) => {
            const WALL = 1 + past;
            const resolver = {
                resolve(position: {z: number}, normal: {x: number; y: number; z: number}) {
                    normal.x = normal.y = 0;
                    normal.z = -1;
                    return position.z > WALL;
                },
            };
            const {renderer, particle} = flown({}, 0, {
                behaviors: [new ApplyCollision(resolver, 0.5, {lifetimeLoss: 1})],
            });
            while (!particle.died) renderer.update(STEP);
            const samples = Array.from({length: particle.historyCount}, (_, i) => recordedZ(particle, i));
            samples.slice(1).forEach((z, i) => expect(z - samples[i]).toBeCloseTo(SPEED * STEP, 4));
            expect(samples[samples.length - 1]).toBeCloseTo(1, 4);
            renderer.dispose();
        }
    );

    it.each([false, true])('goes with a behavior that moves its particle as it dies (pinned: %s)', (pinned) => {
        const jump: Behavior = endsAfter(0.2, (particle) => (particle.position.z += 1));
        const {system, renderer, particle} = flown({followLocalOrigin: pinned}, 0, {behaviors: [jump]});
        let before = 0;
        while (!particle.died) {
            before = particle.historyCount;
            if (pinned) {
                system.emitter.position.z += SPEED * STEP;
                system.emitter.computeWorldMatrix(true);
            }
            renderer.update(STEP);
        }
        const count = particle.historyCount;
        expect(recordedZ(particle, count - 1) - recordedZ(particle, count - 2)).toBeCloseTo(1, 5);
        // It fades from that step on, for all that it gets one sample more.
        expect(count).toBe(before);
        renderer.update(STEP);
        expect(particle.historyCount).toBe(count - 1);
        renderer.dispose();
    });

    it('leaves a pinned trail where its particle died, the emitter going on', () => {
        const {system, renderer, particle} = walked({}, [0, 1, 1]);
        particle.age = particle.life;
        for (let i = 0; i < 2; i++) {
            system.emitter.position.z += 1;
            system.emitter.computeWorldMatrix(true);
            renderer.update(STEP);
        }
        expect(particle.position.z).toBeCloseTo(2, 5);
        renderer.dispose();
    });

    it('records nothing at the end of life, and fades from then on', () => {
        const particle = new TrailParticle();
        particle.length = 4;
        particle.life = 1;
        particle.age = 0;
        particle.update();
        particle.update();
        expect(particle.historyCount).toBe(2);
        particle.age = 1;
        particle.update();
        expect(particle.historyCount).toBe(1);
        expect(particle.died).toBe(true);
    });

    it('keeps the history buffers it has for a shorter or random length', () => {
        const particle = new TrailParticle();
        expect(particle.length).toBe(30);
        particle.ensureHistoryCapacity(40);
        const buffers = [
            particle.historyPositions,
            particle.historySizes,
            particle.historyColors,
            particle.historyAges,
        ];
        particle.ensureHistoryCapacity(20);
        expect(particle.historyCapacity).toBe(20);
        expect([
            particle.historyPositions,
            particle.historySizes,
            particle.historyColors,
            particle.historyAges,
        ]).toEqual(buffers);
        particle.ensureHistoryCapacity(50);
        expect(particle.historyPositions).not.toBe(buffers[0]);
        expect(particle.historyPositions.length).toBe(150);
    });

    it('re-emits a trail of random length without reallocating its history', () => {
        const system = trailSystem(
            {startLength: new IntervalValue(5, 20)},
            {
                startLife: new ConstantValue(0.05),
                emissionOverTime: new ConstantValue(60),
                emissionBursts: [],
            }
        );
        const renderer = new BatchedRenderer('random-length', scene);
        renderer.addSystem(system);
        for (let i = 0; i < 30; i++) renderer.update(STEP);
        const particle = system.particles[0] as TrailParticle;
        let sizes = particle.historySizes;
        let changes = 0;
        for (let i = 0; i < 120; i++) {
            renderer.update(STEP);
            if (particle.historySizes !== sizes) {
                // Only ever a longer buffer, never one per emission.
                expect(particle.historySizes.length).toBeGreaterThan(sizes.length);
                changes++;
                sizes = particle.historySizes;
            }
        }
        expect(changes).toBeLessThan(10);
        expect(particle.historySizes.length).toBeLessThanOrEqual(20);
        renderer.dispose();
        system.dispose();
    });

    it('walks a tessellated straight segment evenly at tension 1', () => {
        const {system, renderer} = flown({tessellation: 3, curveTension: 1}, 10);
        const z = [0, 1, 2, 3, 4].map((k) => drawnZ(renderer, k));
        const step = z[4] - z[0];
        for (let k = 1; k <= 4; k++) {
            expect(z[k] - z[0]).toBeCloseTo((step * k) / 4, 5);
        }
        renderer.dispose();
        system.dispose();
    });
});

describe('clearing the trails', () => {
    it('drops every ribbon and keeps the particles, which start new ones where they are', () => {
        const {system, renderer, particle} = flown({}, 10);
        expect(particle.historyCount).toBe(10);
        system.clearTrails();
        expect(particle.historyCount).toBe(0);
        expect(system.particleNum).toBe(1);
        renderer.update(STEP);
        expect(particle.historyCount).toBe(1);
        expect(recordedZ(particle, 0)).toBeCloseTo(particle.position.z);
        renderer.dispose();
        system.dispose();
    });

    it('draws no ribbon across a teleport: pause, move, play, clear', () => {
        const {system, renderer, particle} = flown({}, 10);
        system.pause();
        system.emitter.position.x += 100;
        particle.position.x += 100;
        system.play();
        system.clearTrails();
        renderer.update(STEP);
        renderer.update(STEP);
        const positions = buffers(renderer).positionBuffer;
        const pairs = drawnPairs(renderer);
        expect(pairs).toBeGreaterThan(1);
        for (let k = 1; k < pairs; k++) {
            const dx = positions[k * 6] - positions[(k - 1) * 6];
            const dz = positions[k * 6 + 2] - positions[(k - 1) * 6 + 2];
            expect(Math.sqrt(dx * dx + dz * dz)).toBeLessThanOrEqual(SPEED * STEP * 2);
        }
        renderer.dispose();
        system.dispose();
    });

    it('does nothing on a system that draws no trails', () => {
        const system = new ParticleSystem({scene, emissionOverTime: new ConstantValue(0)});
        expect(() => system.clearTrails()).not.toThrow();
        system.dispose();
    });
});

describe('trail settings in JSON, clones and the loader', () => {
    it('normalise their inputs', () => {
        expect(trailTextureMode({textureMode: 'tile'} as TrailSettings)).toBe('tile');
        expect(trailTextureMode({textureMode: 'wrap'} as unknown as TrailSettings)).toBe('stretch');
        expect(trailTextureMode(undefined)).toBe('stretch');
        expect(trailTextureScale({textureScale: 0} as TrailSettings)).toBe(1);
        expect(trailTextureScale({textureScale: NaN} as TrailSettings)).toBe(1);
        expect(trailTextureScale({textureScale: 2.5} as TrailSettings)).toBe(2.5);
        expect(trailMinVertexDistance({minVertexDistance: -1} as TrailSettings)).toBe(0);
        expect(trailMinVertexDistance({minVertexDistance: Infinity} as TrailSettings)).toBe(0);
        expect(trailMinVertexDistance({minVertexDistance: 0.3} as TrailSettings)).toBe(0.3);
        expect(trailLifetime({lifetime: NaN} as TrailSettings)).toBe(Infinity);
        expect(trailLifetime({lifetime: 0} as TrailSettings)).toBe(Infinity);
        expect(trailLifetime({lifetime: -2} as TrailSettings)).toBe(Infinity);
        expect(trailLifetime({lifetime: 0.5} as TrailSettings)).toBe(0.5);
    });

    it('write only the settings that are set, and read them back through fromJSON and clone', () => {
        const system = trailSystem({
            textureMode: 'tile',
            textureScale: 0.5,
            minVertexDistance: 0.2,
            lifetime: 0.4,
            followLocalOrigin: true,
        });
        const json = system.toJSON(META()).rendererEmitterSettings as Record<string, unknown>;
        expect(json).toEqual({
            startLength: {type: 'ConstantValue', value: 30},
            followLocalOrigin: true,
            textureMode: 'tile',
            textureScale: 0.5,
            minVertexDistance: 0.2,
            lifetime: 0.4,
        });
        for (const copy of [ParticleSystem.fromJSON(system.toJSON(META()), META(), scene), system.clone()]) {
            expect(copy.rendererEmitterSettings).toMatchObject({
                textureMode: 'tile',
                textureScale: 0.5,
                minVertexDistance: 0.2,
                lifetime: 0.4,
                followLocalOrigin: true,
            });
            copy.dispose();
        }
        // Defaults, spelled out or not, stay out of the file.
        const plain = trailSystem({textureMode: 'stretch', textureScale: 1, minVertexDistance: 0, lifetime: 0});
        expect(Object.keys(plain.toJSON(META()).rendererEmitterSettings as Record<string, unknown>)).toEqual([
            'startLength',
        ]);
        plain.dispose();
        system.dispose();
    });

    it('round-trip through serializeEffect and QuarksLoader', () => {
        const system = trailSystem({
            textureMode: 'repeatPerSegment',
            textureScale: 2,
            minVertexDistance: 0.1,
            lifetime: 1.5,
            uvFromHead: true,
            recordWorldSpace: true,
            tessellation: 4,
            curveTension: 0.5,
            sideAxis: new Vector3(0, 1, 0),
        });
        const root = new QuarksLoader(scene).parse(JSON.parse(JSON.stringify(serializeEffect(system.emitter))));
        const loaded = (root as ParticleEmitter).system as ParticleSystem;
        expect(loaded.renderMode).toBe(RenderMode.Trail);
        const settings = loaded.rendererEmitterSettings as TrailSettings;
        expect(settings).toMatchObject({
            textureMode: 'repeatPerSegment',
            textureScale: 2,
            minVertexDistance: 0.1,
            lifetime: 1.5,
            uvFromHead: true,
            recordWorldSpace: true,
            tessellation: 4,
            curveTension: 0.5,
        });
        expect([settings.sideAxis!.x, settings.sideAxis!.y, settings.sideAxis!.z]).toEqual([0, 1, 0]);
        expect((settings.startLength as ConstantValue).value).toBe(30);
        loaded.dispose();
        system.dispose();
    });

    it('drop a side axis that is not a direction, with a warning', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const json = trailSystem().toJSON(META());
        // A hand-edited file can hold anything as the axis.
        const load = (sideAxis: unknown) => {
            const rendererEmitterSettings = {...json.rendererEmitterSettings};
            Reflect.set(rendererEmitterSettings, 'sideAxis', sideAxis);
            return ParticleSystem.fromJSON({...json, rendererEmitterSettings}, META(), scene);
        };
        for (const bad of [[0, 0, 0], {x: 'a'}, [1, NaN, 0], 'up', [1]]) {
            const loaded = load(bad);
            expect((loaded.rendererEmitterSettings as TrailSettings).sideAxis).toBeUndefined();
            loaded.dispose();
        }
        expect(warn).toHaveBeenCalledTimes(5);
        expect(warn.mock.calls[0][0]).toContain('[quarks] sideAxis');
        const good = load({x: 0, y: 0, z: 2});
        expect((good.rendererEmitterSettings as TrailSettings).sideAxis!.z).toBe(2);
        good.dispose();
        warn.mockRestore();
    });
});

describe('the trail batch', () => {
    it("tints a system's ribbons and leaves another's alone", () => {
        const tinted = trailSystem();
        const plain = trailSystem();
        tinted.tint = {r: 1, g: 0.5, b: 0.25, a: 0.5};
        const renderer = new BatchedRenderer('tint', scene);
        renderer.addSystem(tinted);
        renderer.addSystem(plain);
        for (let i = 0; i < 5; i++) renderer.update(STEP);
        expect(renderer.batches.length).toBe(1);
        const colors = buffers(renderer).colorBuffer;
        const tintedVertices = (tinted.particles[0] as TrailParticle).historyCount * 2;
        const plainVertices = (plain.particles[0] as TrailParticle).historyCount * 2;
        expect(tintedVertices).toBeGreaterThan(2);
        const vertexColors: string[] = [];
        for (let v = 0; v < tintedVertices + plainVertices; v++) {
            vertexColors.push(Array.from(colors.subarray(v * 4, v * 4 + 4)).join(','));
        }
        // One system's ribbon then the other's, whichever the batch draws first.
        expect(vertexColors.filter((c) => c === '1,0.5,0.25,0.5').length).toBe(tintedVertices);
        expect(vertexColors.filter((c) => c === '1,1,1,1').length).toBe(plainVertices);
        renderer.dispose();
        tinted.dispose();
        plain.dispose();
    });

    it('sizes its buffers in vertices, two per drawn point', () => {
        const {system, renderer} = flown({}, 10);
        const batch = buffers(renderer);
        expect(batch.positionBuffer.length).toBe(batch.maxParticles * 3);
        expect(batch.uvBuffer.length).toBe(batch.maxParticles * 2);
        expect(batch.colorBuffer.length).toBe(batch.maxParticles * 4);
        const dense = trailSystem({}, {emissionOverTime: new ConstantValue(1000), emissionBursts: []});
        renderer.addSystem(dense);
        for (let i = 0; i < 30; i++) renderer.update(STEP);
        let vertices = 0;
        for (const s of [system, dense]) {
            for (let i = 0; i < s.particleNum; i++) vertices += (s.particles[i] as TrailParticle).historyCount * 2;
        }
        expect(vertices).toBeGreaterThan(1024);
        expect(batch.maxParticles).toBeGreaterThanOrEqual(vertices);
        expect(batch.positionBuffer.length).toBe(batch.maxParticles * 3);
        renderer.dispose();
        system.dispose();
        dense.dispose();
    });
});
