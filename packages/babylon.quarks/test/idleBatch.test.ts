import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Scene} from '@babylonjs/core/scene';
import {ConstantColor, ConstantValue, PointEmitter, Vector4} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem} from '../src/ParticleSystem';
import {RenderMode, VFXBatch} from '../src/VFXBatch';

const FRAME = 1 / 60;
const IDLE = VFXBatch.IDLE_FRAMES_BEFORE_HIDING;

describe('a batch with nothing to draw', () => {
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

    function mount(renderMode: RenderMode) {
        const system = new ParticleSystem({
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
        const renderer = new BatchedRenderer('idle', scene);
        renderer.addSystem(system);
        system.play();
        for (let i = 0; i < 10; i++) renderer.update(FRAME);
        const batch = renderer.batches[0];
        return {system, renderer, batch};
    }

    /** As a pool parks an effect: hidden, its particles gone. */
    function park(system: ParticleSystem): void {
        system.emitter.setEnabled(false);
        system.stop();
        system.clear();
    }

    it.each([
        ['billboard', RenderMode.BillBoard],
        ['trail', RenderMode.Trail],
    ])('keeps drawing a %s through a short gap', (_name, mode) => {
        const {system, renderer, batch} = mount(mode);
        expect(batch.mesh.isVisible).toBe(true);
        park(system);
        for (let i = 0; i < IDLE; i++) renderer.update(FRAME);
        expect(batch.mesh.isVisible).toBe(true);
    });

    it.each([
        ['billboard', RenderMode.BillBoard, 0],
        // A trail has no triangle until a particle has two points of history.
        ['trail', RenderMode.Trail, 2],
    ])('stops drawing a %s left idle, and draws it again once it has something to draw', (_name, mode, history) => {
        const {system, renderer, batch} = mount(mode);
        park(system);
        for (let i = 0; i <= IDLE; i++) renderer.update(FRAME);
        expect(batch.mesh.isVisible).toBe(false);

        system.emitter.setEnabled(true);
        system.play();
        for (let i = 0; i < 3 && system.particleNum === 0; i++) renderer.update(FRAME);
        expect(system.particleNum).toBeGreaterThan(0);
        for (let i = 0; i < history; i++) renderer.update(FRAME);
        expect(batch.mesh.isVisible).toBe(true);
    });
});
