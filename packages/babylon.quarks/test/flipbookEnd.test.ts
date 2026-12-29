import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {RawTexture} from '@babylonjs/core/Materials/Textures/rawTexture';
import {Texture} from '@babylonjs/core/Materials/Textures/texture';
import {Scene} from '@babylonjs/core/scene';
import {
    Bezier,
    ConstantColor,
    ConstantValue,
    FrameOverLife,
    FrameOverLifeOptions,
    PiecewiseBezier,
    PointEmitter,
    SizeOverLife,
    Vector4,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleEmitter} from '../src/ParticleEmitter';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {QuarksLoader} from '../src/QuarksLoader';
import {serializeEffect} from '../src/QuarksSerializer';
import {RenderMode} from '../src/VFXBatch';
import {emptyMeta, shaderOptions} from './internals';

/**
 * How a flipbook over the life ends in a system, on its last frame or, with `FrameOverLife.loop`, on
 * the way back to its first: what each render mode draws, what the setting leaves alone, and what a
 * file keeps of it. The frames themselves are tested with the behavior, in quarks.core.
 */
let engine: NullEngine;
let scene: Scene;
let texture: Texture;

beforeAll(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
    texture = RawTexture.CreateRGBATexture(new Uint8Array(16), 2, 2, scene);
});

afterAll(() => {
    scene.dispose();
    engine.dispose();
});

/** Steps of the simulation in a second, which is what a particle lives here. */
const LIFE = 60;

const curve = (a: number, b: number, c: number, d: number) => new PiecewiseBezier([[new Bezier(a, b, c, d), 0]]);
/** Once through a 4 x 4 sheet, each frame of which has its share of the life: the last from 15/16 on. */
const once = () => curve(0, 16 / 3, 32 / 3, 16);
/** Once through it, a third of a frame past the end of it at 3/4 of the life. */
const eased = () => curve(0, 8, 20, 16);

/** One particle of a 4 x 4 sheet, its cells blended, that lives a second. */
function system(options: FrameOverLifeOptions = {}, parameters: ParticleSystemParameters = {}): ParticleSystem {
    return new ParticleSystem({
        scene,
        duration: 2,
        looping: false,
        startLife: new ConstantValue(1),
        startSpeed: new ConstantValue(1),
        startSize: new ConstantValue(1),
        startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
        emissionOverTime: new ConstantValue(0),
        emissionBursts: [{time: 0, count: new ConstantValue(1), probability: 1, interval: 0, cycle: 1}],
        shape: new PointEmitter(),
        texture,
        uTileCount: 4,
        vTileCount: 4,
        blendTiles: true,
        behaviors: [new SizeOverLife(curve(1, 1, 1, 1)), new FrameOverLife(once(), options)],
        ...parameters,
    });
}

/** `ps` in a renderer of its own, `steps` of the simulation in. */
function played(ps: ParticleSystem, steps: number): BatchedRenderer {
    const renderer = new BatchedRenderer('flipbook', scene);
    renderer.addSystem(ps);
    for (let i = 0; i < steps; i++) {
        renderer.update(1 / 60);
    }
    return renderer;
}

/** The frame the first particle `renderer` draws is given to the shader with. */
function drawnFrame(renderer: BatchedRenderer): number {
    const {mesh} = renderer.batches[0];
    expect(mesh.forcedInstanceCount).toBe(1);
    const buffer = mesh.getVertexBuffer('uvTile')!;
    return (buffer.getData() as Float32Array)[buffer.byteOffset / 4];
}

/** Column and row of the cell a trail's vertices are cut from, counted from the sheet's top left. */
function drawnCell(renderer: BatchedRenderer): number[] {
    const uv = (renderer.batches[0].mesh.getVerticesData('uv') as Float32Array).subarray(0, 4);
    return [Math.floor(Math.min(uv[0], uv[2]) * 4), 4 - Math.round(Math.max(uv[1], uv[3]) * 4)];
}

describe('a flipbook over the life', () => {
    it.each([
        ['billboard', RenderMode.BillBoard],
        ['stretched billboard', RenderMode.StretchedBillBoard],
        ['mesh', RenderMode.Mesh],
        ['horizontal billboard', RenderMode.HorizontalBillBoard],
        ['vertical billboard', RenderMode.VerticalBillBoard],
        ['beam', RenderMode.Beam],
    ])('ends on its last frame, whole, as a %s', (_name, renderMode) => {
        const once = played(system({}, {renderMode}), LIFE / 2);
        expect(drawnFrame(once)).toBeCloseTo(8, 5);
        for (let i = LIFE / 2; i < LIFE - 1; i++) once.update(1 / 60);
        // No fraction left, so nothing of the next cell: the shader would take the sheet's first.
        expect(drawnFrame(once)).toBe(15);
        expect(drawnFrame(played(system({loop: true}, {renderMode}), LIFE - 1))).toBeCloseTo((16 * 59) / 60, 4);
    });

    it('ends on it as a trail, which cuts its cell on the CPU', () => {
        const trail = (options: FrameOverLifeOptions, steps: number) => {
            const behaviors = [new SizeOverLife(curve(1, 1, 1, 1)), new FrameOverLife(eased(), options)];
            return drawnCell(played(system({}, {renderMode: RenderMode.Trail, behaviors}), steps));
        };
        expect(trail({}, 45)).toEqual([3, 3]);
        expect(trail({}, LIFE - 1)).toEqual([3, 3]);
        // Frame 16 of 16: the first cell of the sheet.
        expect(trail({loop: true}, 45)).toEqual([0, 0]);
    });

    it('shows no cell after a part of the sheet where nothing fades that into the first, as on a trail', () => {
        /** Right between the two rounds of a life, backwards through the first ten cells. */
        const seam = (parameters: ParticleSystemParameters) => {
            const flipbook = new FrameOverLife(curve(10, 20 / 3, 10 / 3, 0), {cycles: 2, frameCount: 10});
            const behaviors = [new SizeOverLife(curve(1, 1, 1, 1)), flipbook];
            return played(system({}, {startLife: new ConstantValue(20 / LIFE), behaviors, ...parameters}), 10);
        };
        expect(drawnFrame(seam({blendTiles: false}))).toBe(9);
        expect(drawnCell(seam({renderMode: RenderMode.Trail}))).toEqual([1, 2]);
        // Blended, it is the first cell, that the shader comes from.
        expect(drawnFrame(seam({}))).toBe(0);
    });

    it('stays on it for as long as a ring buffer keeps the particle, and goes round while that repeats its life', () => {
        const inBuffer = (ringBufferMode: 'pauseUntilReplaced' | 'loopUntilReplaced', steps: number) =>
            drawnFrame(played(system({}, {ringBufferMode, maxParticles: 1}), steps));
        expect(inBuffer('pauseUntilReplaced', LIFE - 1)).toBe(15);
        expect(inBuffer('pauseUntilReplaced', 3 * LIFE)).toBe(15);
        expect(inBuffer('loopUntilReplaced', LIFE - 1)).toBeCloseTo((16 * 59) / 60, 4);
        expect(inBuffer('loopUntilReplaced', 2 * LIFE - 1)).toBeCloseTo((16 * 59) / 60, 3);
    });

    it('goes by the sheet the system has at the time', () => {
        const ps = system();
        const renderer = played(ps, LIFE - 3);
        /** The frame at the next step, of a sheet of 4 columns and `rows` rows. */
        const next = (rows: number) => {
            ps.vTileCount = rows;
            renderer.update(1 / 60);
            return ps.particles[0].uvTile;
        };
        expect(ps.particles[0].uvTile).toBe(15);
        // Of twice as many cells it is one in the middle, which fades into the next.
        expect(next(8)).toBeCloseTo((16 * 58) / 60, 4);
        // Of half as many it is the last again, a round later.
        expect(next(2)).toBe(15);
    });

    it('is drawn in one batch with one that loops, by the same shader', () => {
        const renderer = new BatchedRenderer('shared', scene);
        const systems = [system(), system({loop: true})];
        systems.forEach((ps) => renderer.addSystem(ps));
        expect(renderer.batches).toHaveLength(1);
        const alone = (ps: ParticleSystem) => shaderOptions(played(ps, 1).batches[0].mesh.material);
        expect(alone(systems[1].clone()).defines).toEqual(alone(systems[0].clone()).defines);
    });

    describe('in a file', () => {
        let warn: jest.SpyInstance;
        beforeEach(() => (warn = jest.spyOn(console, 'warn').mockImplementation(() => {})));
        afterEach(() => warn.mockRestore());

        const flipbook = (ps: ParticleSystem) =>
            ps.behaviors.find((behavior) => behavior instanceof FrameOverLife) as FrameOverLife;
        /** What a file written of `ps` has for its flipbook, and the flipbook read back from it. */
        const throughFile = (ps: ParticleSystem) => {
            const json = JSON.parse(JSON.stringify(serializeEffect(ps.emitter)));
            const loaded = new QuarksLoader(scene).parse(json) as ParticleEmitter;
            const written = json.object.ps.behaviors.find(({type}: {type: string}) => type === 'FrameOverLife');
            return {written, read: flipbook(loaded.system as ParticleSystem)};
        };

        it('survives serializeEffect and QuarksLoader, toJSON and fromJSON, and clone', () => {
            const ps = system({loop: true, cycles: 2}, {texture: null});
            const {written, read} = throughFile(ps);
            expect(written).toEqual({
                type: 'FrameOverLife',
                frame: expect.anything(),
                cycles: 2,
                loop: true,
            });
            expect(read.loop).toBe(true);
            const meta = emptyMeta();
            const systemJSON = JSON.parse(JSON.stringify(ps.toJSON(meta)));
            expect(flipbook(ParticleSystem.fromJSON(systemJSON, meta, scene)).loop).toBe(true);
            expect(flipbook(ps.clone()).loop).toBe(true);
            expect(warn).not.toHaveBeenCalled();
        });

        it('is written only when it is set, and ends from a file without it', () => {
            const {written, read} = throughFile(system());
            expect(written).toEqual({type: 'FrameOverLife', frame: expect.anything()});
            expect(read.loop).toBe(false);
        });
    });
});
