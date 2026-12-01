import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Vector3} from '@babylonjs/core/Maths/math.vector';
import {Scene} from '@babylonjs/core/scene';
import {ConstantColor, ConstantValue, PointEmitter, Vector4} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem} from '../src/ParticleSystem';
import {SpriteBatch} from '../src/SpriteBatch';
import {RenderMode, VFXBatch} from '../src/VFXBatch';

const FRAME = 1 / 60;
const IDLE = VFXBatch.IDLE_FRAMES_BEFORE_HIDING;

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

    function system(renderMode: RenderMode): ParticleSystem {
        return new ParticleSystem({
            scene,
            looping: true,
            duration: 1,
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
        return scene.getActiveMeshes().data.includes(batch.mesh);
    }

    it.each(MODES)('keeps drawing a %s through a short gap', (_name, mode) => {
        const {system: played, renderer, batch} = mount(mode);
        expect(batch.mesh.isVisible).toBe(true);
        park(played);
        for (let i = 0; i < IDLE; i++) renderer.update(FRAME);
        expect(batch.mesh.isVisible).toBe(true);
    });

    it.each(MODES)(
        'stops drawing a %s left idle, and draws it again in the frame it has something to draw',
        (_name, mode, history) => {
            const {system: played, renderer, batch} = mount(mode);
            park(played);
            for (let i = 0; i <= IDLE; i++) renderer.update(FRAME);
            expect(drawn(batch)).toBe(false);

            played.emitter.setEnabled(true);
            played.play();
            for (let i = 0; i < 3 && played.particleNum === 0; i++) renderer.update(FRAME);
            expect(played.particleNum).toBeGreaterThan(0);
            for (let i = 0; i < history; i++) renderer.update(FRAME);
            expect(drawn(batch)).toBe(true);
        }
    );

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
