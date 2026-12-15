import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {StandardMaterial} from '@babylonjs/core/Materials/standardMaterial';
import {Texture} from '@babylonjs/core/Materials/Textures/texture';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {Scene} from '@babylonjs/core/scene';
import {
    ConstantValue,
    createSeededRandom,
    EmitSubParticleSystem,
    getRandomSource,
    IntervalValue,
    PointEmitter,
    setRandomSource,
    SphereEmitter,
    SubParticleEmitMode,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {EffectPool} from '../src/EffectPool';
import {disposeEffect, retainEffectResources} from '../src/effectResources';
import {ParticleEmitter} from '../src/ParticleEmitter';
import {ParticleSystem} from '../src/ParticleSystem';
import {QuarksUtil} from '../src/QuarksUtil';
import {RenderMode} from '../src/VFXBatch';

describe('seeded systems, instantiate and the effect pool', () => {
    let engine: NullEngine;
    let scene: Scene;
    const STEP = 1 / 60;

    beforeEach(() => {
        engine = new NullEngine();
        scene = new Scene(engine);
    });

    afterEach(() => {
        setRandomSource(null);
        engine.dispose();
    });

    function makeSystem(parameters: Partial<ConstructorParameters<typeof ParticleSystem>[0]> = {}): ParticleSystem {
        return new ParticleSystem({
            scene,
            looping: false,
            emissionOverTime: new ConstantValue(0),
            emissionBursts: [{time: 0, count: new ConstantValue(5), cycle: 1, interval: 0, probability: 1}],
            startLife: new IntervalValue(0.2, 0.4),
            startSpeed: new IntervalValue(1, 3),
            startSize: new IntervalValue(0.1, 0.3),
            shape: new SphereEmitter({radius: 1}),
            renderMode: RenderMode.BillBoard,
            texture: null,
            ...parameters,
        });
    }

    /** Positions, sizes and ages of a system's particles after `frames` updates. */
    function snapshot(system: ParticleSystem, frames: number): number[] {
        for (let i = 0; i < frames; i++) {
            system.update(STEP);
        }
        const out: number[] = [];
        for (let i = 0; i < system.particleNum; i++) {
            const p = system.particles[i];
            out.push(p.position.x, p.position.y, p.position.z, p.size.x, p.age, p.life);
        }
        return out;
    }

    it('plays identically under the same seed and differently under another', () => {
        const a = snapshot(makeSystem({seed: 11}), 6);
        const b = snapshot(makeSystem({seed: 11}), 6);
        const c = snapshot(makeSystem({seed: 12}), 6);
        expect(a.length).toBeGreaterThan(0);
        expect(b).toEqual(a);
        expect(c).not.toEqual(a);
    });

    it('replays the same effect after a restart and leaves the global source alone', () => {
        const system = makeSystem({seed: 5, looping: false});
        const first = snapshot(system, 6);
        system.restart();
        expect(snapshot(system, 6)).toEqual(first);

        const marker = () => 0.5;
        setRandomSource(marker);
        system.restart();
        system.update(STEP);
        expect(getRandomSource()).toBe(marker);
    });

    it('makes unseeded systems reproducible through the global source', () => {
        setRandomSource(createSeededRandom(99));
        const a = snapshot(makeSystem(), 6);
        setRandomSource(createSeededRandom(99));
        const b = snapshot(makeSystem(), 6);
        expect(b).toEqual(a);
    });

    it('round-trips the seed through JSON only when set', () => {
        expect(makeSystem().toJSON().seed).toBeUndefined();
        const json = makeSystem({seed: 3}).toJSON();
        expect(json.seed).toBe(3);
        const loaded = ParticleSystem.fromJSON(json, {textures: {}, materials: {}, geometries: {}}, scene);
        expect(loaded.seed).toBe(3);
        expect(loaded.clone().seed).toBe(3);
    });

    /** A root with a parent system that emits into a sub system on death. */
    function makeEffect(): {root: TransformNode; parent: ParticleSystem; sub: ParticleSystem} {
        const root = new TransformNode('effect', scene);
        const sub = makeSystem({
            onlyUsedByOther: true,
            shape: new PointEmitter(),
            emissionBursts: [{time: 0, count: new ConstantValue(2), cycle: 1, interval: 0, probability: 1}],
        });
        const parent = makeSystem({shape: new PointEmitter()});
        parent.addBehavior(new EmitSubParticleSystem(parent, false, sub.emitter, SubParticleEmitMode.Death, 1));
        parent.emitter.parent = root;
        sub.emitter.parent = root;
        return {root, parent, sub};
    }

    it('instantiate copies the tree and points sub emitters at the copies', () => {
        const {root, parent, sub} = makeEffect();
        parent.emitter.position.set(1, 2, 3);
        const copy = QuarksUtil.instantiate(root, 'copy');
        expect(copy.name).toBe('copy');
        const emitters = copy.getChildren().filter((n) => n instanceof ParticleEmitter) as ParticleEmitter[];
        expect(emitters).toHaveLength(2);
        expect(emitters.map((e) => e.system)).not.toContain(parent);
        expect(emitters.map((e) => e.system)).not.toContain(sub);
        const copiedParent = emitters.find((e) => !(e.system as ParticleSystem).onlyUsedByOther)!;
        const copiedSub = emitters.find((e) => (e.system as ParticleSystem).onlyUsedByOther)!;
        expect(copiedParent.position.asArray()).toEqual([1, 2, 3]);
        const behavior = (copiedParent.system as ParticleSystem).behaviors[0] as EmitSubParticleSystem;
        expect(behavior.subParticleSystem).toBe(copiedSub);
        expect(behavior.particleSystem).toBe(copiedParent.system);

        // The copy plays on its own: the original stays untouched.
        for (let i = 0; i < 40; i++) {
            (copiedParent.system as ParticleSystem).update(STEP);
            (copiedSub.system as ParticleSystem).update(STEP);
        }
        expect(parent.particleNum).toBe(0);
        expect(sub.particleNum).toBe(0);
    });

    it('isEffectFinished counts a looping system as finished once its emission ended and died out', () => {
        const root = new TransformNode('fx', scene);
        const system = makeSystem({looping: true, emissionOverTime: new ConstantValue(30), emissionBursts: []});
        system.emitter.parent = root;
        for (let i = 0; i < 10; i++) system.update(STEP);
        expect(QuarksUtil.isEffectFinished(root)).toBe(false);
        QuarksUtil.endEmit(root);
        expect(QuarksUtil.isEffectFinished(root)).toBe(false);
        for (let i = 0; i < 60; i++) system.update(STEP);
        expect(system.particleNum).toBe(0);
        expect(QuarksUtil.isEffectFinished(root)).toBe(true);
    });

    it('acquires, plays, auto-releases and reuses copies', () => {
        const renderer = new BatchedRenderer('r', scene);
        const {root} = makeEffect();
        root.setEnabled(false);
        const pool = new EffectPool(root, {renderer, prewarm: 2});
        expect(pool.idleCount).toBe(2);
        expect(renderer.batches.length).toBeGreaterThan(0);

        const anchor = new TransformNode('anchor', scene);
        const copy = pool.acquire(new BVector3(4, 0, 0), anchor)!;
        expect(copy).not.toBeNull();
        expect(copy.parent).toBe(anchor);
        expect(copy.position.x).toBe(4);
        expect(copy.isEnabled()).toBe(true);
        expect(pool.activeCount).toBe(1);
        expect(pool.idleCount).toBe(1);

        renderer.update(STEP);
        const systems: ParticleSystem[] = [];
        QuarksUtil.runOnAllParticleEmitters(copy, (e) => systems.push(e.system as ParticleSystem));
        expect(systems.some((s) => s.particleNum > 0)).toBe(true);

        // Parent particles live up to 0.4 s, then the sub particles another 0.4 s.
        for (let i = 0; i < 70; i++) renderer.update(STEP);
        expect(pool.activeCount).toBe(0);
        expect(pool.idleCount).toBe(2);
        expect(copy.isEnabled()).toBe(false);
        expect(copy.parent).toBeNull();

        // The same copy comes back and plays again from the start.
        const again = pool.acquire();
        expect(again).toBe(copy);
        renderer.update(STEP);
        expect(systems.some((s) => s.particleNum > 0)).toBe(true);
        pool.dispose();
        renderer.dispose();
    });

    it.each(['destroy', 'disable'] as const)('replays copies whose systems have stop action %s', (stopAction) => {
        const renderer = new BatchedRenderer('r', scene);
        const root = new TransformNode('fx', scene);
        const system = makeSystem({looping: false, stopAction});
        system.emitter.parent = root;
        const pool = new EffectPool(root, {renderer, maxSize: 1});
        for (let round = 0; round < 2; round++) {
            const copy = pool.acquire()!;
            expect(copy).not.toBeNull();
            let systemOfCopy: ParticleSystem | undefined;
            QuarksUtil.runOnAllParticleEmitters(copy, (e) => (systemOfCopy = e.system as ParticleSystem));
            // The pool keeps the authored stop action and skips it.
            expect(systemOfCopy!.stopAction).toBe(stopAction);
            for (let i = 0; i < 120; i++) renderer.update(STEP);
            expect(pool.activeCount).toBe(0);
            expect(copy.isDisposed()).toBe(false);
            expect(systemOfCopy!.emitter.isEnabled(false)).toBe(true);
        }
    });

    it('stops a looping copy gracefully, releases on demand, and respects maxSize', () => {
        const renderer = new BatchedRenderer('r', scene);
        const root = new TransformNode('fx', scene);
        const system = makeSystem({looping: true, emissionOverTime: new ConstantValue(30), emissionBursts: []});
        system.emitter.parent = root;
        const pool = new EffectPool(root, {renderer, maxSize: 1});

        const copy = pool.acquire()!;
        expect(pool.acquire()).toBeNull();
        for (let i = 0; i < 20; i++) renderer.update(STEP);
        expect(pool.activeCount).toBe(1);
        pool.stop(copy);
        // Still playing out its particles.
        renderer.update(STEP);
        expect(pool.activeCount).toBe(1);
        for (let i = 0; i < 60; i++) renderer.update(STEP);
        expect(pool.activeCount).toBe(0);
        expect(pool.idleCount).toBe(1);

        const next = pool.acquire()!;
        expect(next).toBe(copy);
        for (let i = 0; i < 5; i++) renderer.update(STEP);
        pool.release(next);
        expect(pool.activeCount).toBe(0);
        expect(next.isEnabled()).toBe(false);
        let live = 0;
        QuarksUtil.runOnAllParticleEmitters(next, (e) => (live += e.system.particleNum));
        expect(live).toBe(0);

        pool.dispose();
        expect(pool.acquire()).toBeNull();
        renderer.dispose();
    });

    describe('reserve and trim', () => {
        /** A pool of a one-system, one-shot effect, and its renderer. */
        function makePool(options: {prewarm?: number; maxSize?: number} = {}): {
            pool: EffectPool;
            renderer: BatchedRenderer;
            template: TransformNode;
        } {
            const renderer = new BatchedRenderer('r', scene);
            const template = new TransformNode('fx', scene);
            makeSystem().emitter.parent = template;
            template.setEnabled(false);
            return {pool: new EffectPool(template, {renderer, ...options}), renderer, template};
        }

        /** The systems of a copy. */
        function systemsOf(copy: TransformNode): ParticleSystem[] {
            const systems: ParticleSystem[] = [];
            QuarksUtil.runOnAllParticleEmitters(copy, (e) => systems.push(e.system as ParticleSystem));
            return systems;
        }

        /** Acquires `n` copies. */
        function acquireAll(pool: EffectPool, n: number): TransformNode[] {
            return Array.from({length: n}, () => pool.acquire()!);
        }

        it('reserve grows the pool to the count, counting playing copies, and never shrinks it', () => {
            const {pool, renderer} = makePool();
            expect(pool.reserve(3)).toBe(3);
            expect(pool.idleCount).toBe(3);
            expect(renderer.systemToBatchIndex.size).toBe(3);

            const playing = acquireAll(pool, 2);
            expect(pool.reserve(4)).toBe(4);
            expect(pool.activeCount).toBe(2);
            expect(pool.idleCount).toBe(2);

            expect(pool.reserve(1)).toBe(4);
            expect(pool.idleCount).toBe(2);
            playing.forEach((copy) => pool.release(copy));
            expect(pool.idleCount).toBe(4);

            // Reserved copies play: acquiring them makes nothing new.
            const again = acquireAll(pool, 4);
            expect(new Set(again).size).toBe(4);
            expect(renderer.systemToBatchIndex.size).toBe(4);
            pool.dispose();
            renderer.dispose();
        });

        it('reserve stops at maxSize and acquire still respects it', () => {
            const {pool, renderer} = makePool({maxSize: 2});
            expect(pool.reserve(5)).toBe(2);
            expect(pool.idleCount).toBe(2);
            expect(pool.reserve(Infinity)).toBe(2);
            acquireAll(pool, 2);
            expect(pool.acquire()).toBeNull();
            pool.dispose();
            renderer.dispose();
        });

        it('reserve(Infinity) fills a bounded pool and refuses an unbounded one', () => {
            const bounded = makePool({maxSize: 3});
            expect(bounded.pool.reserve(Infinity)).toBe(3);
            const unbounded = makePool();
            expect(() => unbounded.pool.reserve(Infinity)).toThrow(RangeError);
            expect(unbounded.pool.idleCount).toBe(0);
            for (const {pool, renderer} of [bounded, unbounded]) {
                pool.dispose();
                renderer.dispose();
            }
        });

        it('rounds maxSize down and reads a NaN maxSize as unlimited', () => {
            const fractional = makePool({maxSize: 2.5});
            expect(fractional.pool.reserve(Infinity)).toBe(2);
            acquireAll(fractional.pool, 2);
            expect(fractional.pool.acquire()).toBeNull();
            const nan = makePool({maxSize: NaN});
            expect(nan.pool.reserve(3)).toBe(3);
            expect(() => nan.pool.reserve(Infinity)).toThrow(RangeError);
            for (const {pool, renderer} of [fractional, nan]) {
                pool.dispose();
                renderer.dispose();
            }
        });

        it('rounds counts down and reads a negative or NaN count as 0', () => {
            const {pool, renderer} = makePool();
            expect(pool.reserve(2.9)).toBe(2);
            expect(pool.reserve(-1)).toBe(2);
            expect(pool.reserve(NaN)).toBe(2);
            expect(pool.trim(1.9)).toBe(1);
            expect(pool.trim(NaN)).toBe(0);
            expect(pool.reserve(1)).toBe(1);
            expect(pool.trim(-3)).toBe(0);
            expect(renderer.systemToBatchIndex.size).toBe(0);
            pool.dispose();
            renderer.dispose();
        });

        it('trim disposes idle copies over the count, oldest parked first, and their systems leave the renderer', () => {
            const {pool, renderer} = makePool({prewarm: 4});
            const copies = acquireAll(pool, 4);
            // Parked in this order: copies[0] longest.
            copies.forEach((copy) => pool.release(copy));
            const systems = copies.map(systemsOf);
            expect(renderer.systemToBatchIndex.size).toBe(4);

            expect(pool.trim(2)).toBe(2);
            expect(pool.idleCount).toBe(2);
            expect(copies.map((copy) => copy.isDisposed())).toEqual([true, true, false, false]);
            for (const system of [...systems[0], ...systems[1]]) {
                expect(renderer.systemToBatchIndex.has(system)).toBe(false);
            }
            expect(renderer.systemToBatchIndex.size).toBe(2);

            expect(pool.trim(Infinity)).toBe(2);
            expect(pool.trim(5)).toBe(2);
            pool.dispose();
            renderer.dispose();
        });

        it('trim never touches playing copies; trimming again once they return brings the pool down', () => {
            const {pool, renderer} = makePool({prewarm: 3});
            const playing = acquireAll(pool, 2);
            expect(pool.trim(1)).toBe(2);
            expect(pool.activeCount).toBe(2);
            expect(pool.idleCount).toBe(0);
            expect(playing.every((copy) => !copy.isDisposed() && copy.isEnabled())).toBe(true);
            renderer.update(STEP);
            expect(playing.every((copy) => systemsOf(copy).some((s) => s.particleNum > 0))).toBe(true);

            // Played out, the copies come back idle; the pool holds 2 until trimmed again.
            for (let i = 0; i < 40; i++) renderer.update(STEP);
            expect(pool.activeCount).toBe(0);
            expect(pool.idleCount).toBe(2);
            expect(pool.trim(1)).toBe(1);
            expect(pool.trim(0)).toBe(0);
            pool.dispose();
            renderer.dispose();
        });

        it('makes new copies from the template after a trim to 0, and leaves the template alone', () => {
            const {pool, renderer, template} = makePool({prewarm: 2});
            expect(pool.trim(0)).toBe(0);
            expect(template.isDisposed()).toBe(false);
            expect(systemsOf(template).every((s) => !s.emitter.isDisposed())).toBe(true);
            expect(pool.reserve(1)).toBe(1);
            const copy = pool.acquire()!;
            expect(copy).not.toBeNull();
            renderer.update(STEP);
            expect(systemsOf(copy).some((s) => s.particleNum > 0)).toBe(true);
            pool.dispose();
            renderer.dispose();
        });

        it('does nothing once the pool is disposed', () => {
            const {pool, renderer} = makePool({prewarm: 2});
            pool.dispose();
            expect(pool.reserve(5)).toBe(0);
            expect(pool.trim(0)).toBe(0);
            expect(pool.idleCount).toBe(0);
            expect(renderer.systemToBatchIndex.size).toBe(0);
            renderer.dispose();
        });

        it('trim lets go of the shared textures and materials, and the template keeps its hold', () => {
            const {pool, renderer, template} = makePool({prewarm: 2});
            const texture = new Texture(null, scene);
            const material = new StandardMaterial('fx-material', scene);
            // As QuarksLoader records it for a loaded effect; copies made after share the hold.
            retainEffectResources(template, [texture], [material]);
            expect(pool.trim(0)).toBe(0);
            expect(pool.reserve(2)).toBe(2);
            expect(pool.trim(0)).toBe(0);
            expect(scene.materials).toContain(material);
            expect(scene.textures).toContain(texture);
            disposeEffect(template);
            expect(scene.materials).not.toContain(material);
            expect(scene.textures).not.toContain(texture);
            pool.dispose();
            renderer.dispose();
        });

        it('prewarm goes through reserve: rounded down and capped by maxSize', () => {
            for (const [options, expected] of [
                [{prewarm: 3}, 3],
                [{prewarm: 2.5}, 2],
                [{prewarm: 5, maxSize: 2}, 2],
                [{prewarm: -1}, 0],
            ] as const) {
                const {pool, renderer} = makePool(options);
                expect(pool.idleCount).toBe(expected);
                pool.dispose();
                renderer.dispose();
            }
        });
    });
});
