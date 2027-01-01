import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import type {Mesh} from '@babylonjs/core/Meshes/mesh';
import {Scene} from '@babylonjs/core/scene';
import {ConstantColor, ConstantValue, Particle, PointEmitter, Vector4} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {SpriteBatch} from '../src/SpriteBatch';
import {RenderMode} from '../src/VFXBatch';
import {restoreContext} from './internals';

/**
 * A sprite batch draws from one interleaved instance buffer per draw, packed from its arrays
 * each frame: one upload a draw, where a buffer per attribute took one each.
 */
let engine: NullEngine;
let scene: Scene;

beforeEach(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
    const camera = new FreeCamera('cam', new BVector3(0, 0, -10), scene);
    camera.setTarget(BVector3.Zero());
});

afterEach(() => {
    scene.dispose();
    engine.dispose();
});

/** `count` particles at z `z`, the i-th at x = i, with colour (i, 0.5, 0.25, 1). */
function system(
    z: number,
    count: number,
    renderMode: RenderMode,
    parameters: Partial<ParticleSystemParameters> = {}
): ParticleSystem {
    let next = 0;
    const shape = new PointEmitter();
    shape.initialize = (p: Particle) => {
        p.position.set(next++, 0, 0);
        p.velocity.set(0, 0, 0);
    };
    const ps = new ParticleSystem({
        scene,
        worldSpace: true,
        startLife: new ConstantValue(5),
        startSpeed: new ConstantValue(0),
        startSize: new ConstantValue(2),
        startColor: new ConstantColor(new Vector4(1, 0.5, 0.25, 1)),
        emissionOverTime: new ConstantValue(0),
        emissionBursts: [{time: 0, count: new ConstantValue(count), cycle: 1, interval: 0, probability: 1}],
        maxParticles: Math.max(count, 1),
        shape,
        renderMode,
        ...parameters,
    });
    ps.emitter.position.set(0, 0, z);
    return ps;
}

/** The values of `kind` for each instance `mesh` draws, read through its view of the buffer. */
function read(mesh: Mesh, kind: string): number[][] {
    const view = mesh.getVertexBuffer(kind)!;
    const data = view.getData() as Float32Array;
    const stride = view.byteStride / 4;
    const offset = view.byteOffset / 4;
    const size = view.getSize();
    const out: number[][] = [];
    for (let i = 0; i < mesh.forcedInstanceCount; i++) {
        out.push(Array.from(data.subarray(offset + i * stride, offset + i * stride + size)));
    }
    return out;
}

/** The meshes the renderer draws this frame. */
function draws(): Mesh[] {
    return (scene.meshes as Mesh[]).filter(
        (mesh) =>
            (mesh.name === 'spriteBatch' || mesh.name === 'spriteBatchRun') &&
            mesh.isVisible &&
            mesh.forcedInstanceCount > 0
    );
}

/** Counts the instance uploads of the frames `frames` runs. */
function uploadsOf(frames: () => void): number {
    const uploads = jest.spyOn(engine, 'updateDynamicVertexBuffer');
    frames();
    const count = uploads.mock.calls.length;
    uploads.mockRestore();
    return count;
}

describe('the instance pack', () => {
    it.each([RenderMode.BillBoard, RenderMode.StretchedBillBoard, RenderMode.Mesh])(
        'binds every instance attribute of a draw to one buffer (mode %s)',
        (renderMode) => {
            const renderer = new BatchedRenderer('one', scene);
            renderer.addSystem(system(0, 3, renderMode));
            renderer.update(1 / 60);
            const mesh = renderer.batches[0].mesh;
            const buffer = mesh.getVertexBuffer('offset')!.getBuffer();
            const kinds = ['offset', 'size', 'color', 'uvTile', 'rotation'];
            if (renderMode === RenderMode.StretchedBillBoard) kinds.push('velocity');
            if (renderMode === RenderMode.Mesh) kinds.push('stretchX', 'stretchY', 'stretchZ');
            for (const kind of kinds) {
                expect(mesh.getVertexBuffer(kind)!.getBuffer()).toBe(buffer);
                expect(mesh.getVertexBuffer(kind)!.getIsInstanced()).toBe(true);
            }
            renderer.dispose();
        }
    );

    it('packs each instance’s attributes as the batch filled them', () => {
        const renderer = new BatchedRenderer('values', scene);
        renderer.addSystem(system(0, 5, RenderMode.BillBoard));
        renderer.update(1 / 60);
        const mesh = renderer.batches[0].mesh;
        expect(mesh.forcedInstanceCount).toBe(5);
        expect(read(mesh, 'offset').map(([x, , z]) => [Math.round(x), z])).toEqual([
            [0, 0],
            [1, 0],
            [2, 0],
            [3, 0],
            [4, 0],
        ]);
        for (const color of read(mesh, 'color')) {
            expect(color).toEqual([1, 0.5, 0.25, 1]);
        }
        for (const size of read(mesh, 'size')) {
            expect(size.slice(0, 2)).toEqual([2, 2]);
        }
        renderer.dispose();
    });

    it('uploads once a frame for a batch drawn once', () => {
        const renderer = new BatchedRenderer('once', scene);
        renderer.addSystem(system(0, 5, RenderMode.BillBoard));
        renderer.addSystem(system(1, 5, RenderMode.BillBoard));
        renderer.update(1 / 60);
        expect(draws()).toHaveLength(1);
        expect(uploadsOf(() => renderer.update(1 / 60))).toBe(1);
        renderer.dispose();
    });

    it('uploads once a draw for a batch drawn in runs, each run its own systems', () => {
        const renderer = new BatchedRenderer('runs', scene);
        // Two systems of one batch with a system of another between them: three draws.
        renderer.addSystem(system(0, 2, RenderMode.BillBoard));
        renderer.addSystem(system(5, 3, RenderMode.BillBoard));
        renderer.addSystem(system(2.5, 1, RenderMode.BillBoard, {blendMode: 2}));
        renderer.update(1 / 60);
        expect(draws()).toHaveLength(3);
        expect(uploadsOf(() => renderer.update(1 / 60))).toBe(3);
        const zs = draws()
            .filter((mesh) => mesh.material === renderer.batches[0].mesh.material)
            .map((mesh) => read(mesh, 'offset').map(([, , z]) => z));
        expect(zs.sort((a, b) => a.length - b.length)).toEqual([
            [0, 0],
            [5, 5, 5],
        ]);
        renderer.dispose();
    });

    it('grows past its first capacity and keeps drawing what was filled', () => {
        const renderer = new BatchedRenderer('grow', scene);
        renderer.addSystem(system(0, 3, RenderMode.BillBoard));
        renderer.update(1 / 60);
        const before = renderer.batches[0].mesh.getVertexBuffer('offset')!.getBuffer();
        // Past the 1024 a batch's pack starts with (its first 1000 particles, doubled from 64).
        renderer.addSystem(system(0, 1100, RenderMode.BillBoard));
        renderer.update(1 / 60);
        const mesh = renderer.batches[0].mesh;
        expect(mesh.forcedInstanceCount).toBe(1103);
        expect(mesh.getVertexBuffer('offset')!.getBuffer()).not.toBe(before);
        expect(mesh.getVertexBuffer('color')!.getBuffer()).toBe(mesh.getVertexBuffer('offset')!.getBuffer());
        expect(read(mesh, 'color').every((color) => color[3] === 1)).toBe(true);
        renderer.dispose();
    });

    it('is laid out whole again after a lost context and drawn without another step', () => {
        const renderer = new BatchedRenderer('lost', scene);
        renderer.addSystem(system(0, 3, RenderMode.BillBoard));
        renderer.update(1 / 60);
        const batch = renderer.batches[0] as SpriteBatch;
        const made = restoreContext(engine);
        const mesh = batch.mesh;
        // The three drawn went up as one chunk of 256 values; the buffer is made from all of them.
        expect(made.get(mesh.getVertexBuffer('offset')!.getBuffer()!)).toHaveLength(1024 * batch['stride']);
        expect(mesh.getVertexBuffer('color')!.getBuffer()).toBe(mesh.getVertexBuffer('offset')!.getBuffer());
        expect(read(mesh, 'offset').map(([x]) => Math.round(x))).toEqual([0, 1, 2]);
        renderer.dispose();
    });

    it('lays every run out whole again after a lost context and draws it without another step', () => {
        const renderer = new BatchedRenderer('lost-runs', scene);
        renderer.addSystem(system(0, 2, RenderMode.BillBoard));
        renderer.addSystem(system(5, 3, RenderMode.BillBoard));
        renderer.addSystem(system(2.5, 1, RenderMode.BillBoard, {blendMode: 2}));
        renderer.update(1 / 60);
        const runs = (renderer.batches[0] as SpriteBatch)['runs'];
        expect(runs).toHaveLength(1);
        const made = restoreContext(engine);
        expect(made.get(runs[0].mesh.getVertexBuffer('offset')!.getBuffer()!)).toHaveLength(64 * runs[0]['stride']);
        // Drawn far to near, the run is the nearest system: two particles at x 0 and 1, z 0.
        expect(read(runs[0].mesh, 'offset').map(([x, , z]) => [Math.round(x), z])).toEqual([
            [0, 0],
            [1, 0],
        ]);
        renderer.dispose();
    });

    it('stops listening for a restored context once disposed', () => {
        const renderer = new BatchedRenderer('lost-disposed', scene);
        const observers = engine.onContextRestoredObservable.observers.length;
        renderer.dispose();
        expect(engine.onContextRestoredObservable.observers).toHaveLength(observers - 1);
    });

    it('lets go of every draw’s buffer with the renderer', () => {
        const renderer = new BatchedRenderer('freed', scene);
        renderer.addSystem(system(0, 2, RenderMode.BillBoard));
        renderer.addSystem(system(5, 3, RenderMode.BillBoard));
        renderer.addSystem(system(2.5, 1, RenderMode.BillBoard, {blendMode: 2}));
        renderer.update(1 / 60);
        const buffers = draws().map((mesh) => mesh.getVertexBuffer('offset')!.getBuffer()!);
        expect(new Set(buffers).size).toBe(3);
        const released = jest.spyOn(engine, '_releaseBuffer');
        renderer.dispose();
        for (const buffer of buffers) {
            expect(released.mock.calls.some(([b]) => b === buffer)).toBe(true);
        }
        released.mockRestore();
    });
});
