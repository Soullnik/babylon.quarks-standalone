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
 * A flipbook that holds its last frame (`FrameOverLife.clampBlending`) in a system: what each
 * render mode draws, what the setting leaves alone, and what a file keeps of it. The frames
 * themselves are tested with the behavior, in quarks.core.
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
/** Frames that go past the last of a 4 x 4 sheet: 15 at 5/6 of the life, 18 at its end. */
const past = () => curve(0, 6, 12, 18);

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
        behaviors: [new SizeOverLife(curve(1, 1, 1, 1)), new FrameOverLife(past(), options)],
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

describe('a flipbook that holds its last frame', () => {
    it.each([
        ['billboard', RenderMode.BillBoard],
        ['stretched billboard', RenderMode.StretchedBillBoard],
        ['mesh', RenderMode.Mesh],
        ['horizontal billboard', RenderMode.HorizontalBillBoard],
        ['vertical billboard', RenderMode.VerticalBillBoard],
        ['beam', RenderMode.Beam],
    ])('stays on it, whole, to the end of the life as a %s', (_name, renderMode) => {
        const held = played(system({clampBlending: true}, {renderMode}), LIFE / 2);
        expect(drawnFrame(held)).toBeCloseTo(9, 5);
        for (let i = LIFE / 2; i < LIFE - 1; i++) held.update(1 / 60);
        // No fraction left, so nothing of the next cell: the shader would take the sheet's first.
        expect(drawnFrame(held)).toBe(15);
        expect(drawnFrame(played(system({}, {renderMode}), LIFE - 1))).toBeCloseTo(17.7, 4);
    });

    it('stays on it as a trail, which cuts its cell on the CPU', () => {
        const trail = (options: FrameOverLifeOptions) =>
            played(system(options, {renderMode: RenderMode.Trail}), LIFE - 1);
        expect(drawnCell(trail({clampBlending: true}))).toEqual([3, 3]);
        // Frame 17 of 16: the second cell of the sheet.
        expect(drawnCell(trail({}))).toEqual([1, 0]);
    });

    it('stays on it for as long as a ring buffer keeps the particle past its life', () => {
        const kept: ParticleSystemParameters = {ringBufferMode: 'pauseUntilReplaced', maxParticles: 1};
        expect(drawnFrame(played(system({clampBlending: true}, kept), 3 * LIFE))).toBe(15);
        expect(drawnFrame(played(system({}, kept), 3 * LIFE))).toBe(18);
    });

    it('goes by the sheet the system has at the time', () => {
        const ps = system({clampBlending: true});
        const renderer = played(ps, LIFE - 2);
        expect(ps.particles[0].uvTile).toBe(15);
        ps.vTileCount = 2;
        renderer.update(1 / 60);
        expect(ps.particles[0].uvTile).toBe(7);
    });

    it('is drawn in one batch with one that does not, by the same shader', () => {
        const renderer = new BatchedRenderer('shared', scene);
        const systems = [system(), system({clampBlending: true})];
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
            const ps = system({clampBlending: true, cycles: 2}, {texture: null});
            const {written, read} = throughFile(ps);
            expect(written).toEqual({
                type: 'FrameOverLife',
                frame: expect.anything(),
                cycles: 2,
                clampBlending: true,
            });
            expect(read.clampBlending).toBe(true);
            const meta = emptyMeta();
            const systemJSON = JSON.parse(JSON.stringify(ps.toJSON(meta)));
            expect(flipbook(ParticleSystem.fromJSON(systemJSON, meta, scene)).clampBlending).toBe(true);
            expect(flipbook(ps.clone()).clampBlending).toBe(true);
            expect(warn).not.toHaveBeenCalled();
        });

        it('is written only when it is on, and read as off from a file without it', () => {
            const {written, read} = throughFile(system());
            expect(written).toEqual({type: 'FrameOverLife', frame: expect.anything()});
            expect(read.clampBlending).toBe(false);
        });
    });
});
