import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {RenderTargetTexture} from '@babylonjs/core/Materials/Textures/renderTargetTexture';
import {Vector3} from '@babylonjs/core/Maths/math.vector';
import {Scene} from '@babylonjs/core/scene';
import {ConstantColor, ConstantValue, PointEmitter, Vector4} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem} from '../src/ParticleSystem';
import {SpriteBatch} from '../src/SpriteBatch';
import {RenderMode, VFXBatch} from '../src/VFXBatch';

const FRAME = 1 / 60;

const MODES: Array<[string, RenderMode, number]> = [
    ['billboard', RenderMode.BillBoard, 0],
    ['stretched', RenderMode.StretchedBillBoard, 0],
    ['mesh', RenderMode.Mesh, 0],
    // A trail has no triangle until a particle has two points of history.
    ['trail', RenderMode.Trail, 2],
    ['beam', RenderMode.Beam, 0],
];

describe('a batch with nothing to draw', () => {
    let engine: NullEngine;
    let scene: Scene;

    beforeEach(() => {
        engine = new NullEngine();
        scene = new Scene(engine);
        scene.activeCamera = new FreeCamera('eye', new Vector3(0, 0, -10), scene);
        // The null engine never finishes a raw texture; a browser has it at once.
        SpriteBatch['whiteTexture'](scene).getInternalTexture()!.isReady = true;
    });

    afterEach(() => {
        scene.dispose();
        engine.dispose();
    });

    function system(renderMode: RenderMode, startDelay = 0): ParticleSystem {
        return new ParticleSystem({
            scene,
            looping: true,
            duration: 1,
            startDelay: new ConstantValue(startDelay),
            startLife: new ConstantValue(1),
            startSpeed: new ConstantValue(1),
            startSize: new ConstantValue(1),
            startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
            emissionOverTime: new ConstantValue(60),
            shape: new PointEmitter(),
            renderMode,
            ...(renderMode === RenderMode.Trail ? {rendererEmitterSettings: {startLength: new ConstantValue(4)}} : {}),
        });
    }

    function mount(renderMode: RenderMode) {
        const played = system(renderMode);
        const renderer = new BatchedRenderer('idle', scene);
        renderer.addSystem(played);
        played.play();
        for (let i = 0; i < 10; i++) renderer.update(FRAME);
        const batch = renderer.batches[0];
        return {system: played, renderer, batch};
    }

    /** As a pool parks an effect: hidden, its particles gone. */
    function park(parked: ParticleSystem): void {
        parked.emitter.setEnabled(false);
        parked.stop();
        parked.clear();
    }

    function drawn(batch: VFXBatch): boolean {
        scene.render();
        return scene.getActiveMeshes().contains(batch.mesh);
    }

    it.each(MODES)('is not drawn as a new %s before it has a particle, and compiles one program', (_name, mode) => {
        const waiting = system(mode, 0.2);
        const renderer = new BatchedRenderer('new', scene);
        let programs = 0;
        renderer.onProgramCompiledObservable.add(() => programs++);
        renderer.addSystem(waiting);
        const batch = renderer.batches[0];
        expect(drawn(batch)).toBe(false);
        waiting.play();
        for (let i = 0; i < 5; i++) {
            renderer.update(FRAME);
            expect(drawn(batch)).toBe(false);
        }
        expect(programs).toBe(0);
        for (let i = 0; i < 20; i++) renderer.update(FRAME);
        expect(drawn(batch)).toBe(true);
        park(waiting);
        renderer.update(FRAME);
        scene.render();
        expect(programs).toBe(1);
    });

    it.each(MODES)(
        'stops drawing a %s in the frame it is empty, and draws it again in the frame it is not',
        (_name, mode, history) => {
            const {system: played, renderer, batch} = mount(mode);
            expect(drawn(batch)).toBe(true);
            park(played);
            renderer.update(FRAME);
            expect(drawn(batch)).toBe(false);

            played.emitter.setEnabled(true);
            played.play();
            for (let i = 0; i < 3 && played.particleNum === 0; i++) renderer.update(FRAME);
            expect(played.particleNum).toBeGreaterThan(0);
            for (let i = 0; i < history; i++) renderer.update(FRAME);
            expect(drawn(batch)).toBe(true);
        }
    );

    it.each(MODES)('draws the first frame of a %s in a texture of what is active too', (_name, mode, history) => {
        const map = new RenderTargetTexture('map', 16, scene);
        map.renderList = null;
        scene.customRenderTargets.push(map);
        const played = system(mode, 0.2);
        const renderer = new BatchedRenderer('mapped', scene);
        renderer.addSystem(played);
        played.play();
        const batch = renderer.batches[0];
        const draws = jest.spyOn(engine, 'drawElementsType');
        const drawsOfNextFrame = (): number => {
            renderer.update(FRAME);
            draws.mockClear();
            scene.render();
            return draws.mock.calls.length;
        };
        for (let round = 0; round < 2; round++) {
            let first = 0;
            for (let i = 0; i < 20 + history && first === 0; i++) first = drawsOfNextFrame();
            expect(first).toBe(2);
            expect(drawsOfNextFrame()).toBe(2);
            park(played);
            expect(drawsOfNextFrame()).toBe(0);
            played.emitter.setEnabled(true);
            played.play();
        }
        expect(batch.mesh.isVisible).toBe(false);
    });

    it('stops drawing a batch at once when no system is left in it', () => {
        const {system: played, renderer, batch} = mount(RenderMode.BillBoard);
        played.dispose();
        renderer.update(FRAME);
        expect(drawn(batch)).toBe(false);
    });

    it('never draws the batches a warm-up made', async () => {
        const renderer = new BatchedRenderer('warmed', scene);
        const warming = renderer.warmUp(MODES.map(([, mode]) => system(mode)));
        for (const batch of renderer.batches) {
            expect(drawn(batch)).toBe(false);
        }
        await warming;
        renderer.update(FRAME);
        expect(renderer.batches).toHaveLength(MODES.length);
        for (const batch of renderer.batches) {
            expect(drawn(batch)).toBe(false);
        }
    });
});
