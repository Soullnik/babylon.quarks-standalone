import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {RawTexture} from '@babylonjs/core/Materials/Textures/rawTexture';
import {Texture} from '@babylonjs/core/Materials/Textures/texture';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {Scene} from '@babylonjs/core/scene';
import {
    Behavior,
    BehaviorJSON,
    Bezier,
    ConstantColor,
    ConstantValue,
    FrameOverLife,
    FrameOverLifeOptions,
    Particle,
    PiecewiseBezier,
    PointEmitter,
    SizeOverLife,
    Vector4,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {instanceLayoutOf} from '../src/SpriteBatch';
import {RenderMode} from '../src/VFXBatch';
import {shaderOptions} from './internals';

/**
 * A flipbook that comes back to the first frame of a row or of a part of its sheet, in a system that
 * blends its cells: what each render mode gives the shader, and that systems share their batches
 * whatever they play. Which cell a frame fades into is tested with the behavior, in quarks.core, and
 * the kernels that write it on the GPU in gpuCodecs.test.ts.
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

/**
 * What the shader is given of the frame of each particle in the batch of `ps`, or of another
 * attribute, all rounded to a hundredth.
 */
function drawn(renderer: BatchedRenderer, ps: ParticleSystem, attribute = 'uvTile'): number[][] {
    const {mesh} = renderer.batches[renderer.systemToBatchIndex.get(ps)!];
    const buffer = mesh.getVertexBuffer(attribute)!;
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

    it.each(['none', 'distance', 'oldestInFront', 'youngestInFront'] as const)(
        'says so for each particle of each system of a batch, sorted by %s',
        (sortMode) => {
            const systems = [2, 1, 2].map((count, index) =>
                system({
                    sortMode,
                    emissionBursts: [
                        {time: 0, count: new ConstantValue(count), probability: 1, interval: 0.1, cycle: count},
                    ],
                    startSpeed: new ConstantValue(0),
                    behaviors: [flipbook({...row, row: index})],
                })
            );
            systems[2].emitter.position.z = 5;
            // One or two particles of each are 21 steps old, the other two of the outer ones 14.
            const renderer = played(systems, 21);
            expect(renderer.batches).toHaveLength(1);
            expect(drawn(renderer, systems[0]).sort(([a], [b]) => a - b)).toEqual([
                [2.33, 1],
                [2.33, 1],
                [3.5, -3],
                [3.5, -3],
                [7.5, -3],
                [10.33, 1],
                [10.33, 1],
                [11.5, -3],
                [11.5, -3],
            ]);
        }
    );

    it('says so for as many as there are, in a batch that grows with them', () => {
        const count = new ConstantValue(1500);
        const ps = system({emissionBursts: [{time: 0, count, probability: 1, interval: 0, cycle: 1}]});
        const frames = drawn(played([ps], 21), ps);
        expect(frames).toHaveLength(1500);
        expect(frames.filter(([frame, step]) => frame !== 11.5 || step !== -3)).toEqual([]);
    });

    it.each<[string, ParticleSystemParameters, number[]]>([
        ['back to the first of its row', {}, [11.25, -3]],
        ['on to the next cell', {behaviors: [flipbook({fps: 10, frameCount: 16})]}, [5, 1]],
        ['cell by cell', {blendTiles: false}, [11.25]],
    ])('is drawn %s for a host that keeps its particles in no store', (_name, parameters, expected) => {
        const ps = system(parameters);
        const renderer = played([ps], 21);
        // Another frame than the one it was at, for the batch to take from the particle.
        ps.pause();
        Object.defineProperty(ps, 'store', {value: undefined});
        ps.particles[0].uvTile = expected[0];
        renderer.update(STEP);
        expect(drawn(renderer, ps)).toEqual([expected]);
    });

    it.each([
        ['after', 0, 4],
        ['before', 4, 3],
    ])('stays at the cell %s those that loop, where code sets it in a paused system', (_name, first, tile) => {
        const ps = system({behaviors: [flipbook({fps: 10, frameCount: 4}, new ConstantValue(first))]});
        const renderer = played([ps], 21);
        expect(drawn(renderer, ps)).toEqual([[first + 3.5, -3]]);
        ps.pause();
        ps.particles[0].uvTile = tile;
        renderer.update(STEP);
        expect(drawn(renderer, ps)).toEqual([[tile, 1]]);
    });

    it('is the first again in a paused system, too, from a first frame between two cells', () => {
        // Cells 2 to 4 loop from 2.5 on, so that 5.33 is what comes after the last of them.
        const ps = system({behaviors: [flipbook({fps: 10, frameCount: 3}, new ConstantValue(2.5))]});
        const renderer = played([ps], 17);
        expect(drawn(renderer, ps)).toEqual([[2.33, 1]]);
        ps.pause();
        renderer.update(STEP);
        expect(drawn(renderer, ps)).toEqual([[2.33, 1]]);
    });

    describe("beside a host's own code", () => {
        /** Moves the frame it finds on by some. */
        class Shift implements Behavior {
            type = 'test.Shift';
            constructor(private readonly frames: number) {}
            initialize(): void {}
            update(particle: Particle): void {
                particle.uvTile += this.frames;
            }
            frameUpdate(): void {}
            toJSON(): BehaviorJSON {
                return {type: this.type};
            }
            clone(): Behavior {
                return new Shift(this.frames);
            }
            reset(): void {}
        }
        /** The same, by a flipbook of its own kind. */
        class Shifted extends FrameOverLife {
            frames = 0;
            override frameAt(particle: Particle, age: number, t: number): number {
                return super.frameAt(particle, age, t) + this.frames;
            }
        }
        const shifted = (frames: number) => Object.assign(new Shifted(new ConstantValue(0), row), {frames});
        /** What is drawn in each of the first 60 steps: the row plays two and a half times. */
        const film = (behaviors: Behavior[]) => {
            const ps = system({behaviors});
            const renderer = played([ps], 0);
            return Array.from({length: 60}, () => {
                renderer.update(STEP);
                return drawn(renderer, ps)[0];
            });
        };

        it('plays as it does alone where that leaves its frame, or sets one before it', () => {
            const alone = film([flipbook()]);
            expect(new Set(alone.map(([, step]) => step))).toEqual(new Set([1, -3]));
            expect(film([flipbook(), new Shift(0)])).toEqual(alone);
            expect(film([new Shift(4), flipbook()])).toEqual(alone);
            expect(film([shifted(0)])).toEqual(alone);
        });

        it.each([1, 4])('fades a frame that it has moved on by %d into the next cell of the sheet', (frames) => {
            // Which frames that one belongs to is not known, such as another row's.
            const expected = Array.from({length: 60}, (_, i) => {
                const frame = 8 + (((i + 1) / 6) % 4) + frames;
                return [Math.round(frame * 100) / 100, 1];
            });
            expect(film([flipbook(), new Shift(frames)])).toEqual(expected);
            expect(film([shifted(frames)])).toEqual(expected);
        });
    });
});

describe('the step to the next cell', () => {
    it('goes along with the frame wherever cells blend, in no attribute of its own', () => {
        const sizes = (parameters: ParticleSystemParameters) =>
            instanceLayoutOf(system(parameters).getRendererSettings()).map(([kind, size]) => `${kind} ${size}`);
        const blended = ['offset 3', 'size 3', 'color 4', 'uvTile 2', 'rotation 1'];
        // Whatever plays, so that a flipbook changes nothing of a batch.
        for (const behaviors of [[flipbook()], [flipbook({fps: 10, frameCount: 16})], []]) {
            expect(sizes({behaviors})).toEqual(blended);
        }
        const cut = blended.map((attribute) => attribute.replace('uvTile 2', 'uvTile 1'));
        expect(sizes({blendTiles: false})).toEqual(cut);
        // A sheet of one cell has no other to blend into, and a trail cuts its own.
        expect(sizes({uTileCount: 1, vTileCount: 1})).toEqual(cut);
        expect(sizes({renderMode: RenderMode.Trail})).toContain('uvTile 1');
    });

    it('is what the shader reads where it blends', () => {
        for (const blendTiles of [true, false]) {
            const {mesh, settings} = played([system({blendTiles})]).batches[0];
            expect(settings.blendTiles).toBe(blendTiles);
            expect(shaderOptions(mesh.material).defines!.join().includes('TILE_BLEND')).toBe(blendTiles);
            expect(mesh.getVertexBuffer('uvTile')!.getSize()).toBe(blendTiles ? 2 : 1);
        }
    });

    it('is 1 for a system that plays no part of its sheet', () => {
        const sheetWide = flipbook({fps: 10, frameCount: 16});
        const steps = (behaviors: Behavior[]) => {
            const ps = system({behaviors});
            const renderer = played([ps], 0);
            const seen = new Set<number>();
            for (let i = 0; i < 100; i++) {
                renderer.update(STEP);
                seen.add(drawn(renderer, ps)[0][1]);
            }
            return [...seen].sort();
        };
        expect(steps([])).toEqual([1]);
        // The shader wraps the frame after the last of the sheet by itself.
        expect(steps([sheetWide])).toEqual([1]);
        expect(steps([flipbook({...row, loop: false})])).toEqual([1]);
        // The last flipbook sets the frame.
        expect(steps([flipbook(), sheetWide])).toEqual([1]);
        expect(steps([sheetWide, flipbook(), new SizeOverLife(line(1, 1))])).toEqual([-3, 1]);
    });

    it('leaves the layers of one sheet in one draw and in their order, whatever each of them plays', () => {
        // Flames that loop a row and smoke that plays another one once, as torches have them.
        const flame = () => [flipbook({...row, row: 0})];
        const smoke = () => [new FrameOverLife(line(0, 3), {rowLength: 4, rowCount: 4, row: 1})];
        const sheetWide = () => [flipbook({fps: 10, frameCount: 16})];
        /** The layers in the order one draw has them in, each marked by its colour, and its step. */
        const layers = (plays: Array<() => Behavior[]>) => {
            const systems = plays.map((behaviors, i) => {
                const startColor = new ConstantColor(new Vector4(i, 1, 1, 1));
                return system({behaviors: behaviors(), startColor, startSpeed: new ConstantValue(0)});
            });
            const renderer = played(systems, 21);
            expect(renderer.batches).toHaveLength(1);
            const [batch] = renderer.batches;
            expect([batch.drawnInstances(), batch.mesh.forcedInstanceCount]).toEqual([plays.length, plays.length]);
            const steps = drawn(renderer, systems[0]).map(([, step]) => step);
            return {order: drawn(renderer, systems[0], 'color').map(([red]) => red), steps};
        };
        const {order, steps} = layers([flame, smoke, sheetWide, () => [], flame, smoke]);
        expect(order).toEqual(layers(Array(6).fill(sheetWide)).order);
        // Each flame is in the last frame of its row.
        expect(steps).toEqual(order.map((layer) => (layer === 0 || layer === 4 ? -3 : 1)));
    });

    it('changes no batch, buffer or shader when a flipbook that plays is edited', () => {
        const curve = line(0, 3);
        const behavior = new FrameOverLife(curve, {rowLength: 4, rowCount: 4, row: 2, cycles: 10});
        const ps = system({behaviors: [behavior]});
        const renderer = played([ps], 3);
        const seen = () => {
            renderer.update(STEP);
            const batch = renderer.batches[renderer.systemToBatchIndex.get(ps)!];
            const {mesh} = batch;
            return [renderer.batches.length, batch, mesh, mesh.material, mesh.getVertexBuffer('uvTile')!.getBuffer()];
        };
        const before = seen();
        const edits: Array<() => void> = [
            // The last frame of the row fades into its first now, at the end of the life as well.
            () => (curve.functions[0][0].p[3] = 4),
            () => (behavior.loop = true),
            () => (behavior.rowLength = 0),
            () => (behavior.frameCount = 4),
            () => (behavior.fps = 10),
            () => (behavior.loop = false),
            () => (behavior.frameCount = 16),
            () => (ps.behaviors.length = 0),
            () => ps.addBehavior(flipbook()),
        ];
        for (const edit of edits) {
            edit();
            expect(ps.neededToUpdateRender).toBe(false);
            seen().forEach((now, i) => expect(now).toBe(before[i]));
        }
        expect(drawn(renderer, ps)[0]).toHaveLength(2);
    });

    it('is one for a system that lost its flipbook while it was paused', () => {
        const ps = system();
        const renderer = played([ps], 21);
        expect(drawn(renderer, ps)).toEqual([[11.5, -3]]);
        ps.pause();
        ps.behaviors.length = 0;
        renderer.update(STEP);
        expect(drawn(renderer, ps)).toEqual([[11.5, 1]]);
    });
});
