import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {Scene} from '@babylonjs/core/scene';
import {
    ConstantColor,
    ConstantValue,
    EmitSubParticleSystem,
    PointEmitter,
    SubParticleEmitMode,
    Vector4,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import type {ParticleEmitter} from '../src/ParticleEmitter';
import type {ParticleSystemParameters} from '../src/ParticleSystem';
import {ParticleSystem} from '../src/ParticleSystem';
import {RenderMode} from '../src/VFXBatch';
import {emptyMeta, forceSet} from './internals';

let engine: NullEngine;
let scene: Scene;
let camera: FreeCamera;

beforeEach(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
    camera = new FreeCamera('cam', new BVector3(0, 0, -10), scene);
    camera.setTarget(BVector3.Zero());
});

afterEach(() => {
    scene.dispose();
    engine.dispose();
});

const STEP = 1 / 60;

function system(parameters: Partial<ParticleSystemParameters> = {}): ParticleSystem {
    return new ParticleSystem({
        scene,
        duration: 1,
        looping: true,
        startLife: new ConstantValue(10),
        startSpeed: new ConstantValue(0),
        startSize: new ConstantValue(0.2),
        startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
        emissionOverTime: new ConstantValue(0),
        emissionBursts: [{time: 0, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1}],
        shape: new PointEmitter(),
        renderMode: RenderMode.BillBoard,
        texture: null,
        ...parameters,
    });
}

function frames(renderer: BatchedRenderer, count: number): void {
    for (let i = 0; i < count; i++) {
        renderer.update(STEP);
    }
}

/** How many particles the renderer's batches draw this frame. */
function drawn(renderer: BatchedRenderer): number {
    return renderer.batches.reduce(
        (sum, batch) => sum + (batch.systems.size > 0 ? batch.mesh.forcedInstanceCount : 0),
        0
    );
}

describe('rendererEnabled', () => {
    test('is true by default, and only false turns it off', () => {
        expect(system().rendererEnabled).toBe(true);
        expect(system({rendererEnabled: false}).rendererEnabled).toBe(false);
        const ps = system();
        forceSet(ps, 'rendererEnabled', 0);
        expect(ps.rendererEnabled).toBe(true);
    });

    test('a system that does not draw simulates in no batch', () => {
        const renderer = new BatchedRenderer('off', scene);
        const ps = system({rendererEnabled: false});
        renderer.addSystem(ps);
        frames(renderer, 5);
        expect(ps.particleNum).toBe(1);
        expect(ps.particles[0].age).toBeCloseTo(5 * STEP, 6);
        expect(renderer.batches).toHaveLength(0);
        expect(renderer.systemToBatchIndex.has(ps)).toBe(false);
        renderer.dispose();
    });

    test('turned off, it leaves its batch at once, paused or not; turned on, it draws again', () => {
        const renderer = new BatchedRenderer('toggle', scene);
        const ps = system();
        renderer.addSystem(ps);
        frames(renderer, 2);
        expect(drawn(renderer)).toBe(1);

        ps.pause();
        ps.rendererEnabled = false;
        expect(renderer.systemToBatchIndex.has(ps)).toBe(false);
        frames(renderer, 1);
        expect(drawn(renderer)).toBe(0);

        ps.rendererEnabled = true;
        expect(renderer.systemToBatchIndex.has(ps)).toBe(true);
        frames(renderer, 1);
        expect(drawn(renderer)).toBe(1);
        renderer.dispose();
    });

    test('setting the value it has changes nothing', () => {
        const renderer = new BatchedRenderer('same', scene);
        const ps = system();
        renderer.addSystem(ps);
        const spy = jest.spyOn(renderer, 'updateSystem');
        ps.rendererEnabled = true;
        expect(spy).not.toHaveBeenCalled();
        renderer.dispose();
    });

    test('a system without a renderer takes the value and keeps it when added', () => {
        const ps = system();
        ps.rendererEnabled = false;
        const renderer = new BatchedRenderer('later', scene);
        renderer.addSystem(ps);
        frames(renderer, 1);
        expect(renderer.batches).toHaveLength(0);
        renderer.dispose();
    });

    test('a system that draws nothing is never paused off screen', () => {
        const renderer = new BatchedRenderer('culling', scene);
        const ps = system({rendererEnabled: false, cullingMode: 'pause'});
        renderer.addSystem(ps);
        camera.setTarget(new BVector3(0, 0, -20));
        frames(renderer, 5);
        expect(ps.culled).toBe(false);
        expect(ps.particles[0].age).toBeCloseTo(5 * STEP, 6);
        renderer.dispose();
    });

    test('a warm-up compiles nothing for it', async () => {
        const renderer = new BatchedRenderer('warm', scene);
        const report = await renderer.warmUp([system({rendererEnabled: false})]);
        expect(report).toEqual({compiled: 0, cached: 0});
        expect(renderer.batches).toHaveLength(0);
        renderer.dispose();
    });

    test('a driver that draws nothing still starts its sub emitter, which draws', () => {
        const renderer = new BatchedRenderer('driver', scene);
        const hit = system({onlyUsedByOther: true, worldSpace: true});
        const driver = system({rendererEnabled: false, emissionBursts: []});
        driver.addBehavior(
            new EmitSubParticleSystem(driver, false, hit.emitter as ParticleEmitter, SubParticleEmitMode.Birth)
        );
        renderer.addSystem(driver);
        renderer.addSystem(hit);

        driver.emitParticles(3);
        frames(renderer, 2);
        expect(hit.particleNum).toBe(3);
        expect(renderer.batches).toHaveLength(1);
        expect([...renderer.batches[0].systems]).toEqual([hit]);
        expect(drawn(renderer)).toBe(3);
        renderer.dispose();
    });

    test('is written only when false, and read back, cloned and kept', () => {
        expect(system().toJSON(emptyMeta())).not.toHaveProperty('rendererEnabled');
        const off = system({rendererEnabled: false});
        const meta = emptyMeta();
        const json = off.toJSON(meta);
        expect(json.rendererEnabled).toBe(false);
        expect(ParticleSystem.fromJSON(json, meta, scene).rendererEnabled).toBe(false);
        expect(off.clone().rendererEnabled).toBe(false);
    });

    test('a disposed or removed system is not put back by toggling it', () => {
        const renderer = new BatchedRenderer('gone', scene);
        const disposed = system();
        const removed = system();
        renderer.addSystem(disposed);
        renderer.addSystem(removed);
        frames(renderer, 1);
        disposed.dispose();
        renderer.deleteSystem(removed);
        for (const ps of [disposed, removed]) {
            ps.rendererEnabled = false;
            ps.rendererEnabled = true;
            expect(renderer.systemToBatchIndex.has(ps)).toBe(false);
        }
        frames(renderer, 1);
        expect(drawn(renderer)).toBe(0);
        renderer.dispose();
    });
});
