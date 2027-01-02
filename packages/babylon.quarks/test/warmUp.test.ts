import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import type {ShaderMaterial} from '@babylonjs/core/Materials/shaderMaterial';
import {StandardMaterial} from '@babylonjs/core/Materials/standardMaterial';
import {BaseTexture} from '@babylonjs/core/Materials/Textures/baseTexture';
import {RawTexture} from '@babylonjs/core/Materials/Textures/rawTexture';
import type {Texture} from '@babylonjs/core/Materials/Textures/texture';
import {Vector3} from '@babylonjs/core/Maths/math.vector';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {Scene} from '@babylonjs/core/scene';
import {ConstantColor, ConstantValue, PointEmitter, Vector4} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {envAtlasBuilder} from '../src/envAtlas';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import type {ProgramCompiledInfo} from '../src/programCache';
import {QuarksUtil} from '../src/QuarksUtil';
import {SpriteBatch} from '../src/SpriteBatch';
import {RenderMode} from '../src/VFXBatch';
import {forceSet} from './internals';

/**
 * Shader warm-up: every program a system draws with compiled before it draws, kept compiled
 * after its batch is gone, and each compile reported once.
 */
const STEP = 1 / 60;
let engine: NullEngine;
let scene: Scene;

beforeEach(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
    scene.activeCamera = new FreeCamera('eye', new Vector3(0, 0, -10), scene);
    // The null engine never finishes a raw texture; a browser has it at once.
    loaded(SpriteBatch['whiteTexture'](scene), true);
});

afterEach(() => {
    scene.dispose();
    engine.dispose();
});

function system(parameters: Partial<ParticleSystemParameters> = {}): ParticleSystem {
    return new ParticleSystem({
        scene,
        duration: 1,
        looping: true,
        startLife: new ConstantValue(0.5),
        startSpeed: new ConstantValue(1),
        startSize: new ConstantValue(1),
        startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
        emissionOverTime: new ConstantValue(30),
        shape: new PointEmitter(),
        ...parameters,
    });
}

function texture(): RawTexture {
    return RawTexture.CreateRGBATexture(new Uint8Array(4), 1, 1, scene);
}

function loaded(texture: RawTexture, ready: boolean): RawTexture {
    texture.getInternalTexture()!.isReady = ready;
    return texture;
}

/** Loads `texture` as a KTX2 in an sRGB format does: its texels come out linear. */
function loadedAsSRGB(texture: RawTexture): void {
    const internal = texture.getInternalTexture()!;
    internal._useSRGBBuffer = true;
    internal.isReady = true;
    texture.onLoadObservable.notifyObservers(texture);
}

function batchDefines(renderer: BatchedRenderer): string[] {
    return (renderer.batches[0].mesh.material as ShaderMaterial).options.defines;
}

/** The keys of the programs the engine has compiled and not freed. */
function programs(): Set<string> {
    return new Set(Object.keys(engine['_compiledEffects']));
}

function added(before: Set<string>): string[] {
    return [...programs()].filter((key) => !before.has(key));
}

/** Draws the systems of `renderer` until each has particles. */
function drawFull(renderer: BatchedRenderer): void {
    for (let i = 0; i < 20; i++) {
        renderer.update(STEP);
        scene.render();
    }
}

/** Plays `ps` in `renderer` and draws it with particles, then without. */
function drawFullThenEmpty(renderer: BatchedRenderer, ps: ParticleSystem): void {
    renderer.addSystem(ps);
    drawFull(renderer);
    expect(ps.particleNum).toBeGreaterThan(0);
    ps.stop();
    for (let i = 0; i < 3; i++) {
        renderer.update(STEP);
        scene.render();
    }
    expect(ps.particleNum).toBe(0);
}

const MODES: Array<[string, RenderMode]> = [
    ['billboard', RenderMode.BillBoard],
    ['stretched', RenderMode.StretchedBillBoard],
    ['mesh', RenderMode.Mesh],
    ['trail', RenderMode.Trail],
    ['beam', RenderMode.Beam],
];

describe('BatchedRenderer.warmUp', () => {
    it('makes a draw compile the programs it was not warmed up with', () => {
        const before = programs();
        drawFullThenEmpty(new BatchedRenderer('cold', scene), system());
        expect(added(before).filter((key) => key.startsWith('quarksParticle'))).toHaveLength(1);
    });

    it.each(MODES)('compiles the program a %s system draws with, before it draws', async (_, renderMode) => {
        const renderer = new BatchedRenderer('warm', scene);
        const ps = system({renderMode});
        const report = await renderer.warmUp([ps]);
        expect(report).toEqual({compiled: 1, cached: 0});
        expect(renderer.batches[0].systems.size).toBe(0);

        const before = programs();
        drawFullThenEmpty(renderer, ps);
        expect(added(before)).toEqual([]);
    });

    it('warms up the batches the renderer has when given no systems', async () => {
        const renderer = new BatchedRenderer('existing', scene);
        const ps = system();
        renderer.addSystem(ps);
        expect(await renderer.warmUp()).toEqual({compiled: 1, cached: 0});
        const before = programs();
        drawFullThenEmpty(renderer, ps);
        expect(added(before)).toEqual([]);
    });

    it.each(MODES)('leaves a scene that waits to be ready nothing to compile for a %s', async (_, renderMode) => {
        // As in a browser. The null engine has none, and would ask for the plain program of every mesh.
        engine.getCaps().instancedArrays = true;
        const renderer = new BatchedRenderer('ready', scene);
        renderer.addSystem(system({renderMode}));
        await renderer.warmUp();
        const before = programs();
        await scene.whenReadyAsync();
        expect(added(before)).toEqual([]);
    });

    it('counts what was compiled already as cached', async () => {
        const renderer = new BatchedRenderer('twice', scene);
        await renderer.warmUp([system()]);
        expect(await renderer.warmUp([system()])).toEqual({compiled: 0, cached: 1});
    });

    it('warms up every system under an effect root', async () => {
        const renderer = new BatchedRenderer('root', scene);
        const root = new TransformNode('effect', scene);
        system().emitter.parent = root;
        system({renderMode: RenderMode.Trail}).emitter.parent = root;
        expect(await QuarksUtil.warmUp(root, renderer)).toEqual({compiled: 2, cached: 0});
    });

    it('waits for a texture the material samples, then compiles', async () => {
        const map = loaded(texture(), false);
        const renderer = new BatchedRenderer('texture', scene);
        let settled = false;
        const warming = renderer.warmUp([system({texture: map})]).then((report) => {
            settled = true;
            return report;
        });
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(settled).toBe(false);
        loaded(map, true);
        expect(await warming).toEqual({compiled: 1, cached: 0});
    });

    it('does not wait for a texture that failed to load, which nothing will draw', async () => {
        const map = loaded(texture(), false);
        const renderer = new BatchedRenderer('broken', scene);
        const warming = renderer.warmUp([system({texture: map})], {signal: AbortSignal.timeout(2000)});
        await new Promise((resolve) => setTimeout(resolve, 40));
        map['_loadingError'] = true;
        await expect(warming).resolves.toEqual({compiled: 0, cached: 0});
        expect(map.onLoadObservable.hasObservers()).toBe(false);
    });

    it('stops waiting when its signal is aborted', async () => {
        const renderer = new BatchedRenderer('abort', scene);
        const controller = new AbortController();
        const reason = new Error('cancelled');
        const warming = renderer.warmUp([system({texture: loaded(texture(), false)})], {signal: controller.signal});
        controller.abort(reason);
        await expect(warming).rejects.toBe(reason);
    });

    it('keeps a batch it waits on past the grace frames', async () => {
        const map = loaded(texture(), false);
        const renderer = new BatchedRenderer('grace', scene);
        const warming = renderer.warmUp([system({texture: map})]);
        for (let i = 0; i < 200; i++) {
            renderer.update(STEP);
        }
        expect(renderer.batches).toHaveLength(1);
        loaded(map, true);
        await warming;
        for (let i = 0; i < 200; i++) {
            renderer.update(STEP);
        }
        expect(renderer.batches).toHaveLength(0);
    });

    it('waits for a mesh batch to be rebuilt with its reflection atlas', async () => {
        const atlas = loaded(texture(), false);
        const renderer = new BatchedRenderer('atlas', scene);
        const ps = system({renderMode: RenderMode.Mesh});
        ps.getRendererSettings().reflectionAtlas = atlas;
        let settled = false;
        const warming = renderer.warmUp([ps]).then((report) => {
            settled = true;
            return report;
        });
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(settled).toBe(false);
        loaded(atlas, true);
        atlas.onLoadObservable.notifyObservers(atlas);
        expect(await warming).toEqual({compiled: 1, cached: 0});

        const before = programs();
        drawFullThenEmpty(renderer, ps);
        expect(added(before)).toEqual([]);
    });

    it('waits for the atlas of a cube map still being built, and warms up the batch it moves to', async () => {
        const cube = new BaseTexture(scene);
        cube['isCube'] = true;
        forceSet(cube, '_files', ['px', 'py', 'pz', 'nx', 'ny', 'nz']);
        jest.spyOn(cube, 'isReady').mockReturnValue(true);
        let finish!: (atlas: Texture) => void;
        const build = jest
            .spyOn(envAtlasBuilder, 'createFromFaceUrls')
            .mockImplementation(() => new Promise<Texture>((resolve) => (finish = resolve)));
        try {
            const material = new StandardMaterial('env', scene);
            material.reflectionTexture = cube;
            const renderer = new BatchedRenderer('atlas-built', scene);
            const ps = system({renderMode: RenderMode.Mesh, material});
            expect(ps.getRendererSettings().reflectionAtlas).toBeNull();
            let settled = false;
            const warming = renderer.warmUp([ps]).then((report) => {
                settled = true;
                return report;
            });
            await new Promise((resolve) => setTimeout(resolve, 40));
            expect(settled).toBe(false);
            finish(loaded(texture(), true));
            expect(await warming).toEqual({compiled: 2, cached: 0});

            const before = programs();
            drawFullThenEmpty(renderer, ps);
            expect(added(before)).toEqual([]);
        } finally {
            build.mockRestore();
        }
    });

    it('stops waiting for an atlas disposed before it loaded', async () => {
        const atlas = loaded(texture(), false);
        const renderer = new BatchedRenderer('atlas-gone', scene);
        const ps = system({renderMode: RenderMode.Mesh});
        ps.getRendererSettings().reflectionAtlas = atlas;
        const warming = renderer.warmUp([ps], {signal: AbortSignal.timeout(2000)});
        await new Promise((resolve) => setTimeout(resolve, 40));
        atlas.dispose();
        await expect(warming).resolves.toEqual({compiled: 1, cached: 0});
    });

    it.each([
        ['billboard map', RenderMode.BillBoard, 'map'],
        ['trail map', RenderMode.Trail, 'map'],
        ['gradient ramp', RenderMode.BillBoard, 'ramp'],
    ])('stops waiting for a %s disposed before it loaded', async (_, renderMode, slot) => {
        const pending = loaded(texture(), false);
        const renderer = new BatchedRenderer('texture-gone', scene);
        const ps = system({
            renderMode,
            ...(slot === 'map' ? {texture: pending} : {gradientMap: {ramp: pending, channel: 'r' as const}}),
        });
        const warming = renderer.warmUp([ps], {signal: AbortSignal.timeout(2000)});
        await new Promise((resolve) => setTimeout(resolve, 40));
        pending.dispose();
        await expect(warming).resolves.toEqual({compiled: 0, cached: 0});
    });

    it('does not wait for an atlas disposed before the batch was rebuilt', async () => {
        const atlas = loaded(texture(), false);
        const renderer = new BatchedRenderer('atlas-rebuilt', scene);
        const ps = system({renderMode: RenderMode.Mesh, softParticles: true});
        ps.getRendererSettings().reflectionAtlas = atlas;
        renderer.addSystem(ps);
        atlas.dispose();
        // Attaching a depth texture rebuilds a soft batch's material.
        renderer.setDepthTexture(loaded(texture(), true));
        await expect(renderer.warmUp(undefined, {signal: AbortSignal.timeout(2000)})).resolves.toEqual({
            compiled: 1,
            cached: 0,
        });
    });

    it.each([
        ['billboard', RenderMode.BillBoard],
        ['trail', RenderMode.Trail],
    ])('compiles a %s map in the colour space it turns out to have once loaded', async (_, renderMode) => {
        const map = loaded(texture(), false);
        const renderer = new BatchedRenderer('srgb', scene);
        const ps = system({renderMode, texture: map});
        const warming = renderer.warmUp([ps]);
        await new Promise((resolve) => setTimeout(resolve, 40));
        loadedAsSRGB(map);
        expect((await warming).compiled).toBe(1);
        expect(batchDefines(renderer)).toContain('MAP_LINEAR');

        const before = programs();
        drawFullThenEmpty(renderer, ps);
        expect(added(before)).toEqual([]);
    });

    it('rebuilds for a map that turned sRGB without telling, before compiling', async () => {
        const map = loaded(texture(), false);
        const renderer = new BatchedRenderer('srgb-quiet', scene);
        const ps = system({texture: map});
        const warming = renderer.warmUp([ps]);
        await new Promise((resolve) => setTimeout(resolve, 40));
        const internal = map.getInternalTexture()!;
        internal._useSRGBBuffer = true;
        internal.isReady = true;
        expect(await warming).toEqual({compiled: 1, cached: 0});
        expect(batchDefines(renderer)).toContain('MAP_LINEAR');
        expect(map.onLoadObservable.hasObservers()).toBe(false);

        const before = programs();
        drawFullThenEmpty(renderer, ps);
        expect(added(before)).toEqual([]);
    });

    it('rebuilds a drawn batch for a map that turned sRGB without telling', () => {
        const map = loaded(texture(), false);
        const renderer = new BatchedRenderer('srgb-drawn', scene);
        renderer.addSystem(system({texture: map}));
        expect(batchDefines(renderer)).not.toContain('MAP_LINEAR');
        const internal = map.getInternalTexture()!;
        internal._useSRGBBuffer = true;
        internal.isReady = true;
        renderer.update(STEP);
        expect(batchDefines(renderer)).toContain('MAP_LINEAR');
        expect(map.onLoadObservable.hasObservers()).toBe(false);
    });

    it('lets go of a load it waits for when the batch is disposed', async () => {
        const map = loaded(texture(), false);
        const renderer = new BatchedRenderer('srgb-gone', scene);
        renderer.addSystem(system({texture: map}));
        renderer.batches[0].dispose();
        expect(map.onLoadObservable.hasObservers()).toBe(false);
        expect(map.onDisposeObservable.hasObservers()).toBe(false);
    });

    it('lets its batches go when a warm-up is started from inside its own compile', async () => {
        const renderer = new BatchedRenderer('nested', scene);
        const shared = system();
        const slow = loaded(texture(), false);
        let inner: Promise<unknown> | null = null;
        renderer.onProgramCompiledObservable.add(() => {
            inner ??= renderer.warmUp([shared, system({texture: slow})]);
        });
        await renderer.warmUp([shared]);
        loaded(slow, true);
        await inner;
        for (let i = 0; i < 200; i++) {
            renderer.update(STEP);
        }
        expect(renderer.batches).toHaveLength(0);
    });

    it('keeps a batch while any warm-up waits on it', async () => {
        const map = loaded(texture(), false);
        const renderer = new BatchedRenderer('overlap', scene);
        const ps = system({texture: map});
        const controller = new AbortController();
        const first = renderer.warmUp([ps], {signal: controller.signal});
        const second = renderer.warmUp([ps]);
        controller.abort(new Error('cancelled'));
        await expect(first).rejects.toThrow('cancelled');
        for (let i = 0; i < 200; i++) {
            renderer.update(STEP);
        }
        expect(renderer.batches).toHaveLength(1);
        loaded(map, true);
        expect(await second).toEqual({compiled: 1, cached: 0});
    });

    it('counts a draw of a batch it waits on as its own', async () => {
        const map = loaded(texture(), false);
        const renderer = new BatchedRenderer('drawn', scene);
        const seen: ProgramCompiledInfo[] = [];
        renderer.onProgramCompiledObservable.add((info) => seen.push(info));
        const ps = system({texture: map});
        ps.emitter.name = 'flash';
        renderer.addSystem(ps);
        const warming = renderer.warmUp([ps]);
        loaded(map, true);
        // Drawn before the warm-up looks again, so it is the draw that asks for the program.
        drawFull(renderer);
        expect(seen).toHaveLength(1);
        expect(await warming).toEqual({compiled: 1, cached: 0});
        expect(seen.map((info) => [info.warmUp, info.systems])).toEqual([[true, ['flash']]]);
    });

    it('warms up the new programs after the image processing changes', async () => {
        const renderer = new BatchedRenderer('processing', scene);
        const ps = system();
        await renderer.warmUp([ps]);
        scene.imageProcessingConfiguration.toneMappingEnabled = true;
        expect(await renderer.warmUp([ps])).toEqual({compiled: 1, cached: 0});
        const before = programs();
        drawFullThenEmpty(renderer, ps);
        expect(added(before)).toEqual([]);
    });

    it('warms up the new programs after a depth texture is attached', async () => {
        const renderer = new BatchedRenderer('depth', scene);
        const ps = system({softParticles: true});
        await renderer.warmUp([ps]);
        renderer.setDepthTexture(loaded(texture(), true));
        expect(await renderer.warmUp([ps])).toEqual({compiled: 1, cached: 0});
        const before = programs();
        drawFullThenEmpty(renderer, ps);
        expect(added(before)).toEqual([]);
    });

    it('rejects when the renderer is disposed while it waits', async () => {
        const renderer = new BatchedRenderer('gone', scene);
        const warming = renderer.warmUp([system({texture: loaded(texture(), false)})]);
        renderer.dispose();
        await expect(warming).rejects.toThrow('disposed');
    });

    it('rejects a system of another scene and a disposed renderer', async () => {
        const other = new Scene(engine);
        const renderer = new BatchedRenderer('scenes', scene);
        const stranger = new ParticleSystem({
            scene: other,
            emissionOverTime: new ConstantValue(1),
            shape: new PointEmitter(),
        });
        await expect(renderer.warmUp([stranger])).rejects.toThrow('another scene');
        renderer.dispose();
        await expect(renderer.warmUp([system()])).rejects.toThrow('disposed');
        other.dispose();
    });
});

describe('BatchedRenderer program keeping', () => {
    it.each(MODES)('keeps the program of a %s after its batch is disposed, for the next play', (_, renderMode) => {
        const renderer = new BatchedRenderer('keep', scene);
        const before = programs();
        const first = system({renderMode});
        drawFullThenEmpty(renderer, first);
        const drawn = added(before);
        expect(drawn).toHaveLength(1);
        first.dispose();
        for (let i = 0; i < 200; i++) {
            renderer.update(STEP);
        }
        expect(renderer.batches).toHaveLength(0);
        expect(added(before)).toEqual(drawn);

        const again = programs();
        drawFullThenEmpty(renderer, system({renderMode}));
        expect(added(again)).toEqual([]);
    });

    it.each(MODES)('lets a released program of a %s go with its batch', (_, renderMode) => {
        const renderer = new BatchedRenderer('let-go', scene);
        const before = programs();
        const ps = system({renderMode});
        drawFullThenEmpty(renderer, ps);
        expect(added(before)).toHaveLength(1);
        renderer.releasePrograms();
        expect(added(before)).toHaveLength(1);
        ps.dispose();
        for (let i = 0; i < 200; i++) {
            renderer.update(STEP);
        }
        expect(added(before)).toEqual([]);
    });

    it('frees what no batch draws with on releasePrograms, and keeps what one does', async () => {
        const renderer = new BatchedRenderer('release', scene);
        const before = programs();
        await renderer.warmUp([system()]);
        const warmed = added(before);
        expect(warmed).toHaveLength(1);
        // The warmed batch is left empty and disposed; a batch drawing other programs stays.
        for (let i = 0; i < 200; i++) {
            renderer.update(STEP);
        }
        expect(renderer.batches).toHaveLength(0);
        const drawingBefore = programs();
        renderer.addSystem(system({uTileCount: 4, vTileCount: 4}));
        drawFull(renderer);
        const drawing = added(drawingBefore);
        expect(drawing.length).toBeGreaterThan(0);

        renderer.releasePrograms();
        const left = programs();
        for (const key of warmed) {
            expect(left.has(key)).toBe(false);
        }
        for (const key of drawing) {
            expect(left.has(key)).toBe(true);
        }
    });

    it('keeps through releasePrograms what a running warm-up compiled', async () => {
        const renderer = new BatchedRenderer('release-warming', scene);
        const map = loaded(texture(), false);
        const ready = system();
        const warming = renderer.warmUp([ready, system({texture: map})]);
        renderer.releasePrograms();
        loaded(map, true);
        expect(await warming).toEqual({compiled: 2, cached: 0});
        const before = programs();
        drawFullThenEmpty(renderer, ready);
        expect(added(before)).toEqual([]);
    });

    it('frees the programs with the renderer', async () => {
        const renderer = new BatchedRenderer('dispose', scene);
        const before = programs();
        await renderer.warmUp([system()]);
        renderer.dispose();
        expect(added(before)).toEqual([]);
    });
});

describe('BatchedRenderer.onProgramCompiledObservable', () => {
    it('reports each program once, with what asked for it', async () => {
        const renderer = new BatchedRenderer('report', scene);
        const seen: ProgramCompiledInfo[] = [];
        renderer.onProgramCompiledObservable.add((info) => seen.push(info));
        const warmed = system();
        warmed.emitter.name = 'smoke';
        await renderer.warmUp([warmed]);
        expect(seen).toHaveLength(1);
        expect(seen[0]).toMatchObject({renderMode: RenderMode.BillBoard, systems: ['smoke'], warmUp: true});
        expect(seen[0].defines).toContain('INSTANCES');
        expect(seen[0].defines.some((define) => define.startsWith('#define'))).toBe(false);

        drawFullThenEmpty(renderer, warmed);
        expect(seen).toHaveLength(1);

        const cold = system({uTileCount: 4, vTileCount: 4});
        cold.emitter.name = 'sparks';
        drawFullThenEmpty(renderer, cold);
        expect(seen).toHaveLength(2);
        expect(seen[1]).toMatchObject({systems: ['sparks'], warmUp: false});
    });
});

describe('a batch made before its map loaded', () => {
    it.each([
        ['billboard', RenderMode.BillBoard],
        ['trail', RenderMode.Trail],
    ])('draws a %s in the colour space the map turns out to have', (_, renderMode) => {
        const map = loaded(texture(), false);
        const renderer = new BatchedRenderer('late-map', scene);
        renderer.addSystem(system({renderMode, texture: map}));
        expect(batchDefines(renderer)).not.toContain('MAP_LINEAR');
        loadedAsSRGB(map);
        expect(batchDefines(renderer)).toContain('MAP_LINEAR');
    });

    it('draws a map made with an engine, not a scene, in the colour space it turns out to have', () => {
        const map = loaded(RawTexture.CreateRGBATexture(new Uint8Array(4), 1, 1, engine), false);
        const renderer = new BatchedRenderer('engine-map', scene);
        renderer.addSystem(system({texture: map}));
        loadedAsSRGB(map);
        expect(batchDefines(renderer)).toContain('MAP_LINEAR');
    });

    it('keeps its material when the map loads in the space it was built for', () => {
        const map = loaded(texture(), false);
        const renderer = new BatchedRenderer('same-space', scene);
        renderer.addSystem(system({texture: map}));
        const material = renderer.batches[0].mesh.material;
        loaded(map, true);
        map.onLoadObservable.notifyObservers(map);
        expect(renderer.batches[0].mesh.material).toBe(material);
    });

    it('draws a gradient ramp in the colour space it turns out to have', () => {
        const ramp = loaded(texture(), false);
        const renderer = new BatchedRenderer('late-ramp', scene);
        const ps = system();
        ps.gradientMap = {ramp};
        renderer.addSystem(ps);
        expect(batchDefines(renderer)).toContain('GRADIENT_MAP');
        expect(batchDefines(renderer)).not.toContain('GRADIENT_MAP_RAMP_LINEAR');
        loadedAsSRGB(ramp);
        expect(batchDefines(renderer)).toContain('GRADIENT_MAP_RAMP_LINEAR');
    });
});
