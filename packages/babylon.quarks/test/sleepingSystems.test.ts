import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Vector3} from '@babylonjs/core/Maths/math.vector';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {Scene} from '@babylonjs/core/scene';
import {ConstantColor, ConstantValue, PointEmitter, Vector4} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {EffectPool} from '../src/EffectPool';
import {ParticleEmitter} from '../src/ParticleEmitter';
import {ParticleSystem} from '../src/ParticleSystem';
import {SpriteBatch} from '../src/SpriteBatch';
import {RenderMode, VFXBatch} from '../src/VFXBatch';

const FRAME = 1 / 60;
const SETTLED = VFXBatch.IDLE_FRAMES_BEFORE_HIDING + 2;

const MODES: Array<[string, RenderMode]> = [
    ['billboard', RenderMode.BillBoard],
    ['mesh', RenderMode.Mesh],
    ['trail', RenderMode.Trail],
];

describe('systems whose emitters are disabled', () => {
    let engine: NullEngine;
    let scene: Scene;
    let renderer: BatchedRenderer;

    beforeEach(() => {
        engine = new NullEngine();
        scene = new Scene(engine);
        scene.activeCamera = new FreeCamera('eye', new Vector3(0, 0, -10), scene);
        SpriteBatch['whiteTexture'](scene).getInternalTexture()!.isReady = true;
        renderer = new BatchedRenderer('sleeping', scene);
    });

    afterEach(() => {
        scene.dispose();
        engine.dispose();
    });

    function system(renderMode = RenderMode.BillBoard, rate = 60, transparent = true): ParticleSystem {
        const made = new ParticleSystem({
            scene,
            looping: true,
            duration: 1,
            startLife: new ConstantValue(1),
            startSpeed: new ConstantValue(1),
            startSize: new ConstantValue(1),
            startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
            emissionOverTime: new ConstantValue(rate),
            shape: new PointEmitter(),
            renderMode,
            transparent,
            ...(renderMode === RenderMode.Trail ? {rendererEmitterSettings: {startLength: new ConstantValue(4)}} : {}),
        });
        made.play();
        return made;
    }

    function run(frames: number): void {
        for (let i = 0; i < frames; i++) {
            renderer.update(FRAME);
        }
    }

    /** How many times `during` reads whether an emitter is enabled. */
    function asked(during: () => void): number {
        const enabled = jest.spyOn(ParticleEmitter.prototype, 'visible', 'get');
        during();
        const count = enabled.mock.calls.length;
        enabled.mockRestore();
        return count;
    }

    it.each(MODES)('cost a frame no question and no fill, once a %s batch has settled', (_name, mode) => {
        const parked = system(mode);
        renderer.addSystem(parked);
        run(10);
        parked.emitter.setEnabled(false);
        run(SETTLED);
        const batch = renderer.batches[0];
        const fill = jest.spyOn(batch, 'update');
        expect(asked(() => run(5))).toBe(0);
        expect(fill).not.toHaveBeenCalled();
        expect(batch.mesh.isVisible).toBe(false);
    });

    it.each(MODES)('draw a %s again in the frame they are enabled', (_name, mode) => {
        const parked = system(mode);
        renderer.addSystem(parked);
        run(10);
        const held = parked.particleNum;
        parked.emitter.setEnabled(false);
        run(SETTLED);
        expect(parked.particleNum).toBe(held);
        parked.emitter.setEnabled(true);
        run(1);
        expect(renderer.batches[0].mesh.isVisible).toBe(true);
        expect(parked.particleNum).toBeGreaterThanOrEqual(held);
    });

    it('sleep and wake with a parent, and when moved under a disabled one', () => {
        const root = new TransformNode('root', scene);
        const played = system();
        played.emitter.parent = root;
        renderer.addSystem(played);
        const batch = renderer.batches[0];
        expect(batch.enabledSystems().length).toBe(1);
        root.setEnabled(false);
        expect(batch.enabledSystems().length).toBe(0);
        // Its own flag changes nothing under a disabled parent.
        played.emitter.setEnabled(false);
        played.emitter.setEnabled(true);
        expect(batch.enabledSystems().length).toBe(0);
        played.emitter.parent = null;
        expect(batch.enabledSystems().length).toBe(1);
        played.emitter.parent = root;
        expect(batch.enabledSystems().length).toBe(0);
        root.setEnabled(true);
        expect(batch.enabledSystems().length).toBe(1);
    });

    it('added while disabled, start when enabled', () => {
        const late = system();
        late.emitter.setEnabled(false);
        renderer.addSystem(late);
        run(10);
        expect(late.particleNum).toBe(0);
        late.emitter.setEnabled(true);
        run(10);
        expect(late.particleNum).toBeGreaterThan(0);
        expect(renderer.batches[0].drawnInstances()).toBe(late.particleNum);
    });

    it('leave the others in their batch drawing', () => {
        const stays = system();
        const parked = system();
        renderer.addSystem(stays);
        renderer.addSystem(parked);
        run(10);
        parked.emitter.setEnabled(false);
        run(SETTLED);
        expect(renderer.batches).toHaveLength(1);
        expect(renderer.batches[0].drawnInstances()).toBe(stays.particleNum);
    });

    it('take their place in the new batch when their settings change', () => {
        const moved = system();
        const other = system();
        renderer.addSystem(moved);
        renderer.addSystem(other);
        moved.emitter.setEnabled(false);
        moved.renderOrder = 3;
        renderer.updateSystem(moved);
        const [first, second] = renderer.batches;
        expect([first.enabledSystems().length, second.enabledSystems().length]).toEqual([1, 0]);
        moved.emitter.setEnabled(true);
        expect([first.enabledSystems().length, second.enabledSystems().length]).toEqual([1, 1]);
        run(10);
        expect(second.drawnInstances()).toBe(moved.particleNum);
    });

    it('are let go of when removed, and counted again when added back', () => {
        const removed = system();
        renderer.addSystem(removed);
        const batch = renderer.batches[0];
        renderer.deleteSystem(removed);
        expect(batch.enabledSystems().length).toBe(0);
        expect(removed.emitter.onEffectiveEnabledStateChangedObservable.hasObservers()).toBe(false);
        removed.emitter.setEnabled(false);
        removed.emitter.setEnabled(true);
        expect(batch.enabledSystems().length).toBe(0);
        renderer.addSystem(removed);
        renderer.addSystem(removed);
        expect(batch.enabledSystems().length).toBe(1);
        renderer.dispose();
        expect(removed.emitter.onEffectiveEnabledStateChangedObservable.hasObservers()).toBe(false);
    });

    it('give back the buffers a burst grew before their batch settles', () => {
        const burst = system(RenderMode.BillBoard, 3000);
        renderer.addSystem(burst);
        run(60);
        const batch = renderer.batches[0];
        expect(batch['maxParticles']).toBeGreaterThan(batch['initialCapacity']);
        burst.emitter.setEnabled(false);
        run(SETTLED);
        expect(batch.isSettled()).toBe(false);
        run(VFXBatch.SHRINK_AFTER_FILLS * 3);
        expect(batch.isSettled()).toBe(true);
        expect(batch['maxParticles']).toBe(batch['initialCapacity']);
    });

    it('enabled by a system stepped before them, are stepped in the same frame', () => {
        const first = system();
        const second = system();
        renderer.addSystem(first);
        renderer.addSystem(second);
        // The renderer steps the later of two unrelated systems first.
        const [leads, follows] = [second, first];
        follows.emitter.setEnabled(false);
        run(1);
        const step = jest.spyOn(follows, 'update');
        const lead = leads.update.bind(leads);
        jest.spyOn(leads, 'update').mockImplementation((...args) => {
            lead(...args);
            follows.emitter.setEnabled(true);
        });
        run(1);
        expect(step).toHaveBeenCalledTimes(1);
    });

    it('set back by an observer told first, stay as the emitter is', () => {
        const refused = system();
        refused.emitter.setEnabled(false);
        refused.emitter.onEffectiveEnabledStateChangedObservable.add((enabled) => {
            if (enabled) refused.emitter.setEnabled(false);
        });
        renderer.addSystem(refused);
        refused.emitter.setEnabled(true);
        expect(refused.emitter.isEnabled()).toBe(false);
        expect(renderer.batches[0].enabledSystems().length).toBe(0);
        run(5);
        expect(refused.particleNum).toBe(0);
    });

    it('follow an emitter disposed under them by the system of its parent', () => {
        const parent = system();
        const playing = system();
        const waiting = system();
        playing.emitter.parent = parent.emitter;
        waiting.emitter.parent = parent.emitter;
        waiting.emitter.setEnabled(false);
        for (const each of [parent, playing, waiting]) renderer.addSystem(each);
        run(10);
        parent.dispose();
        expect(playing.emitter.isDisposed()).toBe(true);
        waiting.emitter.setEnabled(true);
        playing.emitter.setEnabled(false);
        const held = playing.particleNum;
        run(10);
        expect(waiting.particleNum).toBeGreaterThan(0);
        expect(playing.particleNum).toBe(held);
        expect(renderer.batches[0].enabledSystems()).toEqual([waiting]);
    });

    it('can be added and removed by an observer of their own emitter', () => {
        const own = system();
        own.emitter.setEnabled(false);
        let calls = 0;
        own.emitter.onEffectiveEnabledStateChangedObservable.add((enabled) => {
            if (++calls > 10) throw new Error('called without end');
            if (enabled) renderer.addSystem(own);
            else renderer.deleteSystem(own);
        });
        own.emitter.setEnabled(true);
        expect(calls).toBe(1);
        run(10);
        expect(own.particleNum).toBeGreaterThan(0);
        own.emitter.setEnabled(false);
        expect(calls).toBe(2);
        expect(renderer.batches[0].systems.size).toBe(0);
    });

    it('are watched once, however often their settings change', () => {
        const changed = system();
        renderer.addSystem(changed);
        const add = jest.spyOn(changed.emitter.onEffectiveEnabledStateChangedObservable, 'add');
        for (let i = 1; i <= 5; i++) {
            changed.renderOrder = i;
            renderer.updateSystem(changed);
            renderer.addSystem(changed);
        }
        expect(add).not.toHaveBeenCalled();
        changed.emitter.setEnabled(false);
        expect(renderer.batches.every((batch) => batch.enabledSystems().length === 0)).toBe(true);
    });

    it('disabled again before their renderer hears of it, are not drawn', () => {
        const stays = system();
        const flickers = system();
        flickers.emitter.setEnabled(false);
        renderer.addSystem(stays);
        renderer.addSystem(flickers);
        const batch = renderer.batches[0];
        // This observable speaks before the one the renderer listens to.
        flickers.emitter.onEnabledStateChangedObservable.add((enabled) => {
            if (!enabled) return;
            batch.enabledChanged();
            expect(batch.enabledSystems()).toContain(flickers);
            flickers.emitter.setEnabled(false);
        });
        flickers.emitter.setEnabled(true);
        expect(flickers.emitter.isEnabled()).toBe(false);
        expect(batch.enabledSystems()).toEqual([stays]);
    });

    it('may be disposed while their batch is being filled', () => {
        const [first, second, third] = [0, 1, 2].map(() => {
            const made = system(RenderMode.BillBoard, 60, false);
            renderer.addSystem(made);
            return made;
        });
        run(5);
        const batch = renderer.batches[0];
        for (const each of [first, second, third]) each.pause();
        first.emitter.position.x = 1;
        // The node's matrix is computed anew when the fill, the first to ask in this frame, reads it.
        scene.incrementRenderId();
        first.emitter.onAfterWorldMatrixUpdateObservable.addOnce(() => third.dispose());
        expect(() => run(1)).not.toThrow();
        expect(batch.systems.has(third)).toBe(false);
        run(1);
        expect(batch.drawnInstances()).toBe(first.particleNum + second.particleNum);
    });

    it('follow another emitter once added again', () => {
        const moved = system();
        renderer.addSystem(moved);
        const before = moved.emitter;
        moved.emitter = new ParticleEmitter(moved, scene);
        moved.emitter.setEnabled(false);
        renderer.addSystem(moved);
        run(10);
        expect(moved.particleNum).toBe(0);
        before.setEnabled(false);
        before.setEnabled(true);
        expect(renderer.batches[0].enabledSystems()).toEqual([]);
        before.dispose();
    });

    it('do not make a batch at rest hold a system removed from it', () => {
        const stays = system();
        const gone = system(RenderMode.BillBoard, 0);
        stays.emitter.setEnabled(false);
        renderer.addSystem(stays);
        renderer.addSystem(gone);
        run(SETTLED);
        gone.emitter.setEnabled(false);
        renderer.deleteSystem(gone);
        run(1);
        const batch = renderer.batches[0];
        expect(batch['visibleSystems']).not.toContain(gone);
        expect(batch.enabledSystems()).not.toContain(gone);
    });

    it('parked by a pool, are passed over until acquired', () => {
        const template = new TransformNode('effect', scene);
        const templateSystem = system();
        templateSystem.emitter.parent = template;
        const pool = new EffectPool(template, {renderer, prewarm: 50});
        run(SETTLED);
        expect(asked(() => run(1))).toBe(0);
        const copy = pool.acquire()!;
        run(10);
        // One of fifty plays: only it is asked about.
        expect(asked(() => run(1))).toBeLessThanOrEqual(1);
        expect(renderer.batches[0].enabledSystems().length).toBe(1);
        expect(renderer.batches[0].drawnInstances()).toBeGreaterThan(0);
        pool.release(copy);
        expect(renderer.batches[0].enabledSystems().length).toBe(0);
    });
});
