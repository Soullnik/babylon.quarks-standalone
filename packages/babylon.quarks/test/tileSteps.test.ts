import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {RawTexture} from '@babylonjs/core/Materials/Textures/rawTexture';
import {Texture} from '@babylonjs/core/Materials/Textures/texture';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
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
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {serializeEffect} from '../src/QuarksSerializer';
import {instanceLayoutOf} from '../src/SpriteBatch';
import {RenderMode} from '../src/VFXBatch';
import {emptyMeta, shaderOptions} from './internals';

/**
 * A flipbook that comes back to the first frame of a row or of a part of its sheet, in a system that
 * blends its cells: what each render mode gives the shader, which systems do, and what batches they
 * share. Which cell a frame fades into is tested with the behavior, in quarks.core, and the kernels
 * that write it on the GPU in gpuCodecs.test.ts.
 */
const STEP = 1 / 60;
let engine: NullEngine;
let scene: Scene;
let texture: Texture;

beforeAll(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
    texture = RawTexture.CreateRGBATexture(new Uint8Array(16), 2, 2, scene);
    new FreeCamera('camera', new BVector3(0, 0, -10), scene).setTarget(BVector3.Zero());
});

afterAll(() => {
    scene.dispose();
    engine.dispose();
});

const line = (from: number, to: number) =>
    new PiecewiseBezier([[new Bezier(from, from + (to - from) / 3, from + ((to - from) * 2) / 3, to), 0]]);
/** The third row of a 4 x 4 sheet at a frame every six steps of the simulation. */
const row: FrameOverLifeOptions = {rowLength: 4, rowCount: 4, row: 2, fps: 10, frameCount: 4};
const flipbook = (options = row, frame = new ConstantValue(0)) => new FrameOverLife(frame, options);

/** One particle of a 4 x 4 sheet, its cells blended, that lives ten seconds. */
function system(parameters: ParticleSystemParameters = {}): ParticleSystem {
    return new ParticleSystem({
        scene,
        duration: 20,
        looping: false,
        startLife: new ConstantValue(10),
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
        behaviors: [flipbook()],
        ...parameters,
    });
}

/** `systems` in a renderer of their own, `steps` of the simulation in. */
function played(systems: ParticleSystem[], steps = 1): BatchedRenderer {
    const renderer = new BatchedRenderer('flipbooks', scene);
    systems.forEach((ps) => renderer.addSystem(ps));
    for (let i = 0; i < steps; i++) {
        renderer.update(STEP);
    }
    return renderer;
}

/** What the shader is given of the frame of each particle `ps` draws, all rounded to a hundredth. */
function drawn(renderer: BatchedRenderer, ps: ParticleSystem): number[][] {
    const {mesh} = renderer.batches[renderer.systemToBatchIndex.get(ps)!];
    const buffer = mesh.getVertexBuffer('uvTile')!;
    const data = buffer.getData() as Float32Array;
    return Array.from({length: mesh.forcedInstanceCount}, (_, i) => {
        const at = (buffer.byteOffset + i * buffer.byteStride) / 4;
        return Array.from(data.subarray(at, at + buffer.getSize()), (x) => Math.round(x * 100) / 100);
    });
}

const MODES: Array<[string, RenderMode]> = [
    ['billboard', RenderMode.BillBoard],
    ['stretched billboard', RenderMode.StretchedBillBoard],
    ['mesh', RenderMode.Mesh],
    ['horizontal billboard', RenderMode.HorizontalBillBoard],
    ['vertical billboard', RenderMode.VerticalBillBoard],
    ['beam', RenderMode.Beam],
];

describe('a flipbook that comes back to the first frame of a row', () => {
    it.each(MODES)('says so for each frame it draws, as a %s', (_name, renderMode) => {
        const ps = system({renderMode});
        const renderer = played([ps], 15);
        // Half of cell 10 and of the next, then of cell 11 and of cell 8, the first of the row.
        expect(drawn(renderer, ps)).toEqual([[10.5, 1]]);
        for (let i = 0; i < 6; i++) renderer.update(STEP);
        expect(drawn(renderer, ps)).toEqual([[11.5, -3]]);
        for (let i = 0; i < 6; i++) renderer.update(STEP);
        expect(drawn(renderer, ps)).toEqual([[8.5, 1]]);
    });

    it('says nothing as a trail, which does not blend', () => {
        const ps = system({renderMode: RenderMode.Trail});
        const renderer = played([ps], 21);
        expect(ps.getRendererSettings().tileSteps ?? false).toBe(false);
        expect(renderer.batches[0].settings.tileSteps).toBe(false);
    });

    it.each(['none', 'distance', 'oldestInFront', 'youngestInFront'] as const)(
        'says so for each particle of each system of a batch, sorted by %s',
        (sortMode) => {
            const systems = [0, 1].map((index) =>
                system({
                    sortMode,
                    emissionBursts: [{time: 0, count: new ConstantValue(2), probability: 1, interval: 0.1, cycle: 2}],
                    startSpeed: new ConstantValue(0),
                    behaviors: [flipbook({...row, row: index})],
                })
            );
            systems[1].emitter.position.z = 5;
            // Two particles of each are 21 steps old, the other two 14.
            const renderer = played(systems, 21);
            expect(renderer.batches).toHaveLength(1);
            expect(drawn(renderer, systems[0]).sort(([a], [b]) => a - b)).toEqual([
                [2.33, 1],
                [2.33, 1],
                [3.5, -3],
                [3.5, -3],
                [6.33, 1],
                [6.33, 1],
                [7.5, -3],
                [7.5, -3],
            ]);
        }
    );

    it('goes by the frame a behavior after it has given the particle', () => {
        class NextFrame extends SizeOverLife {
            override update(particle: {uvTile: number}): void {
                particle.uvTile += 1;
            }
            override updateAll(particles: Array<{uvTile: number}>, count: number): void {
                particles.slice(0, count).forEach((particle) => this.update(particle));
            }
        }
        const ps = system({behaviors: [flipbook(), new NextFrame(line(1, 1))]});
        expect(drawn(played([ps], 15), ps)).toEqual([[11.5, -3]]);
    });
});

describe('the step to the next cell', () => {
    /** Whether the instances of `ps` have it, which its settings and its batch must agree on. */
    const steps = (ps: ParticleSystem) => {
        const renderer = played([ps]);
        const {settings, mesh} = renderer.batches[0];
        expect(settings.tileSteps).toBe(ps.getRendererSettings().tileSteps === true);
        const defines = shaderOptions(mesh.material).defines!.join();
        expect([defines.includes('TILE_BLEND'), defines.includes('TILE_STEP')]).toEqual([
            settings.blendTiles,
            settings.tileSteps,
        ]);
        expect(mesh.getVertexBuffer('uvTile')!.getSize()).toBe(settings.tileSteps ? 2 : 1);
        return settings.tileSteps;
    };

    it('is given only by a system that blends its cells and comes back to another than the next', () => {
        const sheetWide = flipbook({fps: 10, frameCount: 16});
        expect(steps(system())).toBe(true);
        expect(steps(system({blendTiles: false}))).toBe(false);
        expect(steps(system({behaviors: []}))).toBe(false);
        expect(steps(system({behaviors: [sheetWide]}))).toBe(false);
        expect(steps(system({behaviors: [flipbook({...row, loop: false})]}))).toBe(false);
        // The row is the sheet, or there is no sheet.
        expect(steps(system({vTileCount: 1}))).toBe(false);
        expect(steps(system({uTileCount: 1, vTileCount: 1}))).toBe(false);
        // The last flipbook sets the frame.
        expect(steps(system({behaviors: [flipbook(), sheetWide]}))).toBe(false);
        expect(steps(system({behaviors: [sheetWide, flipbook(), new SizeOverLife(line(1, 1))]}))).toBe(true);
    });

    it('splits no batch of systems that need none, and is shared by those that do', () => {
        const others = [system({behaviors: []}), system({behaviors: [flipbook({fps: 10, frameCount: 16})]})];
        const withSteps = [system(), system({behaviors: [flipbook({fps: 5, frameCount: 3})]})];
        const renderer = played([others[0], withSteps[0], others[1], withSteps[1]], 2);
        const drawnBy = renderer.batches.map(({systems}) =>
            [others, withSteps].map((some) => some.filter((ps) => systems.has(ps)).length)
        );
        expect(drawnBy).toEqual([
            [2, 0],
            [0, 2],
        ]);
    });

    it('comes and goes with what the flipbook is while it plays', () => {
        const curve = line(0, 3);
        const behavior = new FrameOverLife(curve, {rowLength: 4, rowCount: 4, row: 2, cycles: 10});
        const ps = system({behaviors: []});
        const renderer = played([ps], 3);
        const now = () => {
            renderer.update(STEP);
            const [frame] = drawn(renderer, ps);
            const {settings, systems} = renderer.batches[renderer.systemToBatchIndex.get(ps)!];
            expect(systems.has(ps)).toBe(true);
            expect(frame).toHaveLength(settings.tileSteps ? 2 : 1);
            return settings.tileSteps;
        };
        expect(now()).toBe(false);
        // Ends on the last frame of the row, whole.
        ps.addBehavior(behavior);
        expect(now()).toBe(false);
        curve.functions[0][0].p[3] = 4;
        expect(now()).toBe(true);
        ps.blendTiles = false;
        expect(now()).toBe(false);
        ps.blendTiles = true;
        expect(now()).toBe(true);
        ps.vTileCount = 1;
        expect(now()).toBe(false);
        ps.vTileCount = 4;
        expect(now()).toBe(true);
        behavior.rowLength = 0;
        expect(now()).toBe(false);
        behavior.frameCount = 4;
        expect(now()).toBe(true);
        // Another number of frames is no other shader.
        const batch = renderer.systemToBatchIndex.get(ps);
        behavior.frameCount = 3.5;
        behavior.frame = line(0, 3.5);
        expect(now()).toBe(true);
        expect(renderer.systemToBatchIndex.get(ps)).toBe(batch);
        ps.behaviors.length = 0;
        expect(now()).toBe(false);
    });

    it('stays for a system that is paused until it plays on, whatever its flipbook is meanwhile', () => {
        const behavior = flipbook();
        const ps = system({behaviors: [behavior]});
        const renderer = played([ps], 21);
        ps.pause();
        behavior.loop = false;
        renderer.update(STEP);
        // Its last frame is held now, so it fades into no other; the frame itself is the last step's.
        expect(drawn(renderer, ps)).toEqual([[11.5, 0]]);
        ps.play();
        renderer.update(STEP);
        expect(drawn(renderer, ps)).toEqual([[11]]);
    });

    it('is not saved: a loaded system and a copy each work it out for themselves', () => {
        const ps = system({texture: null});
        expect(ps.getRendererSettings().tileSteps).toBe(true);
        const meta = emptyMeta();
        const json = JSON.parse(JSON.stringify(ps.toJSON(meta)));
        expect(JSON.stringify([json, serializeEffect(ps.emitter)])).not.toContain('tileSteps');
        const copies = [ParticleSystem.fromJSON(json, meta, scene), ps.clone()];
        expect(copies.map((copy) => copy.getRendererSettings().tileSteps)).toEqual([true, true]);
        ps.behaviors.length = 0;
        expect(ps.getRendererSettings().tileSteps).toBe(false);
        expect(copies.map((copy) => copy.getRendererSettings().tileSteps)).toEqual([true, true]);
    });

    it('goes along with the frame, in no attribute of its own', () => {
        const settings = system().getRendererSettings();
        const sizes = (tileSteps: boolean) =>
            instanceLayoutOf({...settings, tileSteps}).map(([kind, size]) => `${kind} ${size}`);
        expect(sizes(true)).toEqual(['offset 3', 'size 3', 'color 4', 'uvTile 2', 'rotation 1']);
        expect(sizes(false)).toEqual(['offset 3', 'size 3', 'color 4', 'uvTile 1', 'rotation 1']);
    });
});
