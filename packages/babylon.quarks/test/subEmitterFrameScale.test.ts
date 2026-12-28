import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Quaternion as BQuaternion} from '@babylonjs/core/Maths/math.vector';
import {Scene} from '@babylonjs/core/scene';
import {ConstantValue, EmitSubParticleSystem, PointEmitter, Quaternion, SubParticleEmitMode} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import type {SpriteBatch} from '../src/SpriteBatch';
import type {TrailBatch} from '../src/TrailBatch';
import {RenderMode} from '../src/VFXBatch';

const STEP = 1 / 60;
const START_SIZE = 2;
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

function system(parameters: Partial<ParticleSystemParameters> = {}): ParticleSystem {
    return new ParticleSystem({
        scene,
        duration: 10,
        looping: true,
        startLife: new ConstantValue(10),
        startSpeed: new ConstantValue(0),
        startSize: new ConstantValue(START_SIZE),
        emissionOverTime: new ConstantValue(0),
        emissionBursts: [{time: 0, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1}],
        shape: new PointEmitter(),
        renderMode: RenderMode.BillBoard,
        texture: null,
        worldSpace: false,
        ...parameters,
    });
}

/**
 * A still, undrawn parent particle at the emitter, its emitter scaled by `scale`, driving `child`
 * as it is born. Undrawn, it keeps out of the child's batch.
 */
function parentOf(child: ParticleSystem, scale: number, turn?: BQuaternion): ParticleSystem {
    const parent = system();
    parent.rendererEnabled = false;
    parent.emitter.scaling.setAll(scale);
    if (turn) parent.emitter.rotationQuaternion = turn;
    parent.emitter.computeWorldMatrix(true);
    parent.addBehavior(new EmitSubParticleSystem(parent, false, child.emitter, SubParticleEmitMode.Birth));
    return parent;
}

function play(...systems: ParticleSystem[]): BatchedRenderer {
    const renderer = new BatchedRenderer('frame-scale', scene);
    for (const ps of systems) renderer.addSystem(ps);
    for (const ps of systems) ps.play();
    for (let i = 0; i < 2; i++) renderer.update(STEP);
    return renderer;
}

function batchOf<T>(renderer: BatchedRenderer, ps: ParticleSystem): T {
    return renderer.batches[renderer.systemToBatchIndex.get(ps)!] as T;
}

function drawnSizes(renderer: BatchedRenderer, ps: ParticleSystem): number[] {
    const sizes = batchOf<SpriteBatch>(renderer, ps)['sizeBuffer'] as Float32Array;
    const out: number[] = [];
    for (let i = 0; i < ps.particleNum; i++) out.push(sizes[i * 3]);
    return out.sort((a, b) => a - b);
}

describe("a local sub emission draws at its parent particle's frame's scale", () => {
    it.each([
        ['billboard', RenderMode.BillBoard],
        ['stretched billboard', RenderMode.StretchedBillBoard],
    ])('scales a %s by it, as a world-space one takes it at birth', (_, renderMode) => {
        for (const worldSpace of [false, true]) {
            const child = system({renderMode, worldSpace});
            const renderer = play(parentOf(child, 0.5), child);
            expect(drawnSizes(renderer, child)).toEqual([START_SIZE * 0.5]);
            renderer.dispose();
        }
    });

    it('leaves a frame of scale 1 as it was', () => {
        const child = system();
        const renderer = play(parentOf(child, 1), child);
        expect(drawnSizes(renderer, child)).toEqual([START_SIZE]);
        renderer.dispose();
    });

    it('reads each emission its own frame within one batch', () => {
        const child = system();
        const renderer = play(parentOf(child, 0.5), parentOf(child, 2), child);
        expect(drawnSizes(renderer, child)).toEqual([START_SIZE * 0.5, START_SIZE * 2]);
        renderer.dispose();
    });

    it('follows a frame rewritten in place as its parent rescales', () => {
        const child = system();
        const parent = parentOf(child, 0.5);
        const renderer = play(parent, child);
        parent.emitter.scaling.setAll(0.25);
        parent.emitter.computeWorldMatrix(true);
        renderer.update(STEP);
        expect(drawnSizes(renderer, child)).toEqual([START_SIZE * 0.25]);
        renderer.dispose();
    });

    it("stretches a mesh by it, turned by the frame's turn alone", () => {
        const turn = BQuaternion.RotationYawPitchRoll(0.5, 0.3, 0.7);
        const child = system({renderMode: RenderMode.Mesh});
        const renderer = play(parentOf(child, 0.5, turn), child);
        const batch = batchOf<SpriteBatch>(renderer, child);
        const stretch = Array.from((batch['stretchBuffer'] as Float32Array).slice(0, 9));
        [0.5, 0, 0, 0, 0.5, 0, 0, 0, 0.5].forEach((value, k) => expect(stretch[k]).toBeCloseTo(value, 5));
        const r = batch['rotationBuffer'] as Float32Array;
        const drawn = new Quaternion(r[0], r[1], r[2], r[3]);
        expect(Math.hypot(drawn.x, drawn.y, drawn.z, drawn.w)).toBeCloseTo(1, 5);
        expect(Math.abs(drawn.x * turn.x + drawn.y * turn.y + drawn.z * turn.z + drawn.w * turn.w)).toBeCloseTo(1, 5);
        renderer.dispose();
    });

    it('widens a trail by it, and keeps following it as it rescales', () => {
        const trail = (): ParticleSystem =>
            system({
                renderMode: RenderMode.Trail,
                emissionOverTime: new ConstantValue(0),
                rendererEmitterSettings: {startLength: new ConstantValue(8), followLocalOrigin: false},
            });
        const child = trail();
        const parent = parentOf(child, 0.5);
        const renderer = play(parent, child);
        const widths = batchOf<TrailBatch>(renderer, child)['sideWidthBuffer'] as Float32Array;
        expect(child.particleNum).toBe(1);
        expect(widths[1]).toBeCloseTo(START_SIZE * 0.5, 5);
        parent.emitter.scaling.setAll(0.25);
        parent.emitter.computeWorldMatrix(true);
        renderer.update(STEP);
        expect(widths[1]).toBeCloseTo(START_SIZE * 0.25, 5);
        renderer.dispose();
    });

    it("tiles a trail's texture over its length in the frame", () => {
        const tiledLength = (scale: number): number => {
            const child = system({
                renderMode: RenderMode.Trail,
                startSpeed: new ConstantValue(1),
                rendererEmitterSettings: {startLength: new ConstantValue(60), textureMode: 'tile'},
            });
            const parent = parentOf(child, scale);
            const renderer = play(parent, child);
            for (let i = 0; i < 30; i++) renderer.update(STEP);
            const batch = batchOf<TrailBatch>(renderer, child);
            const uv = batch['uvBuffer'] as Float32Array;
            let u = 0;
            for (let i = 0; i < uv.length; i += 2) u = Math.max(u, uv[i]);
            renderer.dispose();
            return u;
        };
        const whole = tiledLength(1);
        expect(whole).toBeGreaterThan(0.2);
        expect(tiledLength(0.5)).toBeCloseTo(whole * 0.5, 3);
    });

    it('leaves a world-space mesh at the size it was born with, whatever frame it last had', () => {
        const child = system({renderMode: RenderMode.Mesh});
        const parent = parentOf(child, 0.5);
        const renderer = play(parent, child);
        child.worldSpace = true;
        child.restart();
        parent.restart();
        renderer.update(STEP);
        renderer.update(STEP);
        expect(child.particleNum).toBe(1);
        expect(child.particles[0].parentMatrix).toBeUndefined();
        renderer.dispose();
    });

    it('sends on what its particles emit from where they are drawn', () => {
        for (const worldSpace of [false, true]) {
            const spark = system({worldSpace});
            const child = system();
            child.addBehavior(new EmitSubParticleSystem(child, false, spark.emitter, SubParticleEmitMode.Birth));
            const parent = parentOf(child, 0.5);
            parent.emitter.position.x = 10;
            parent.emitter.computeWorldMatrix(true);
            child.emitter.position.x = -3;
            const renderer = play(parent, child, spark);
            renderer.update(STEP);
            const offsets = batchOf<SpriteBatch>(renderer, spark)['offsetBuffer'] as Float32Array;
            const xs = Array.from({length: child.particleNum + spark.particleNum}, (_, i) => offsets[i * 3]);
            expect(xs).toEqual([10, 10]);
            renderer.dispose();
        }
    });

    it.each([
        ['billboard', {}],
        ['mesh', {renderMode: RenderMode.Mesh}],
        ['trail', {renderMode: RenderMode.Trail, rendererEmitterSettings: {startLength: new ConstantValue(8)}}],
    ])('is bounded by where its frame puts it, not by the emitter of its system (%s)', (_, settings) => {
        const child = system(settings);
        child.emitter.position.x = -100;
        const parent = parentOf(child, 0.5);
        parent.emitter.position.x = 10;
        parent.emitter.computeWorldMatrix(true);
        const renderer = play(parent, child);
        const min = {x: 0, y: 0, z: 0};
        const max = {x: 0, y: 0, z: 0};
        expect(child.getWorldBounds(min, max)).toBe(true);
        for (const [low, high, at] of [
            [min.x, max.x, 10],
            [min.y, max.y, 0],
        ]) {
            expect(low).toBeLessThanOrEqual(at - START_SIZE * 0.25);
            expect(high).toBeGreaterThanOrEqual(at + START_SIZE * 0.25);
            expect(high - low).toBeLessThan(6);
        }
        renderer.dispose();
    });
});
