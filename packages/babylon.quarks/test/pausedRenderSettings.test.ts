import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {Constants} from '@babylonjs/core/Engines/constants';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {RawTexture} from '@babylonjs/core/Materials/Textures/rawTexture';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {Scene} from '@babylonjs/core/scene';
import {ConstantColor, ConstantValue, PointEmitter, Vector4} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {RenderMode, VFXBatch} from '../src/VFXBatch';

/**
 * A system takes its changed render settings up, and moves to the batch that draws them, as it
 * updates. A paused one runs no update, and one that changed after its update has had its own: both
 * were drawn by their old batch, which cannot read the particles of every other render mode.
 */
const STEP = 1 / 60;
let engine: NullEngine;
let scene: Scene;
let renderer: BatchedRenderer;

beforeEach(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
    new FreeCamera('camera', new BVector3(0, 0, -10), scene).setTarget(BVector3.Zero());
    renderer = new BatchedRenderer('renderer', scene);
});

afterEach(() => {
    renderer.dispose();
    scene.dispose();
    engine.dispose();
});

/** A system that emits only what it is told to. */
function add(parameters: Partial<ParticleSystemParameters> = {}): ParticleSystem {
    const system = new ParticleSystem({
        scene,
        looping: true,
        startLife: new ConstantValue(100),
        startSpeed: new ConstantValue(1),
        startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
        emissionOverTime: new ConstantValue(0),
        shape: new PointEmitter(),
        ...parameters,
    });
    renderer.addSystem(system);
    return system;
}

const batchOf = (system: ParticleSystem): VFXBatch => renderer.batches[renderer.systemToBatchIndex.get(system)!];

/** What is drawn of a system that has its batch alone. */
const drawn = (system: ParticleSystem) => {
    const {settings, mesh} = batchOf(system);
    return {mode: settings.renderMode, visible: mesh.isVisible};
};

/** What is drawn of a paused system given particles in `mode`: a ribbon is laid by the steps to come. */
const inMode = (mode: RenderMode) => ({mode, visible: mode !== RenderMode.Trail});

const MODES = (Object.keys(RenderMode) as Array<keyof typeof RenderMode>).filter(
    (name) => typeof RenderMode[name] === 'number'
);
const CHANGES = MODES.flatMap((from) => MODES.filter((to) => to !== from).map((to) => [from, to] as const));

const FRAMES: Array<[string, () => void]> = [
    ['update', () => renderer.update(STEP)],
    ['refreshBatches', () => renderer.refreshBatches()],
];

describe.each(FRAMES)('a render setting changed while the system is paused, at the next %s', (_name, frame) => {
    it.each(CHANGES)('draws %s as %s', (from, to) => {
        for (const alive of [0, 3]) {
            const system = add({renderMode: RenderMode[from]});
            system.emitParticles(alive);
            renderer.update(STEP);
            system.pause();
            system.renderMode = RenderMode[to];
            const kept = system.particleNum;
            system.emitParticles(2);
            frame();
            expect(drawn(system)).toEqual(inMode(RenderMode[to]));
            expect([system.particleNum, system.paused, system.neededToUpdateRender]).toEqual([kept + 2, true, false]);
            system.play();
            renderer.update(STEP);
            renderer.update(STEP);
            expect(drawn(system)).toEqual({mode: RenderMode[to], visible: true});
            system.dispose();
        }
    });

    it('draws a mode changed before the system had any particle', () => {
        for (const [from, to] of CHANGES) {
            const system = add({renderMode: RenderMode[from]});
            system.pause();
            system.renderMode = RenderMode[to];
            system.emitParticles(1);
            frame();
            expect(drawn(system)).toEqual(inMode(RenderMode[to]));
            system.dispose();
        }
    });

    it.each<[string, (system: ParticleSystem) => void, (batch: VFXBatch) => unknown, unknown]>([
        ['blending', (s) => (s.blending = Constants.ALPHA_COMBINE), (b) => b.settings.materialBlendMode, 2],
        ['renderOrder', (s) => (s.renderOrder = 7), (b) => b.mesh.alphaIndex, 7],
        ['layers.mask', (s) => (s.layers.mask = 2), (b) => b.mesh.layerMask, 2],
        ['alphaTest', (s) => (s.alphaTest = 0.5), (b) => b.settings.materialAlphaTest, 0.5],
        ['uTileCount', (s) => (s.uTileCount = 4), (b) => b.settings.uTileCount, 4],
        ['sortMode', (s) => (s.sortMode = 'distance'), (b) => b.settings.sortMode, 'distance'],
        ['materialColorScale', (s) => (s.materialColorScale = 3), (b) => b.settings.materialColorScale, 3],
        [
            'a field of its renderer settings',
            (s) => {
                s.getRendererSettings().materialBlendMode = Constants.ALPHA_COMBINE;
                s.neededToUpdateRender = true;
            },
            (b) => b.settings.materialBlendMode,
            2,
        ],
    ])('shows %s, and holds the particles where they are', (_setting, edit, read, value) => {
        const system = add();
        system.emitParticles(3);
        renderer.update(STEP);
        renderer.update(STEP);
        system.pause();
        const held = system.particles.map(({age, position}) => [age, position.x, position.y, position.z]);
        const {time} = system;
        edit(system);
        frame();
        expect(read(batchOf(system))).toBe(value);
        expect(batchOf(system).drawnInstances()).toBe(3);
        expect(system.particles.map(({age, position}) => [age, position.x, position.y, position.z])).toEqual(held);
        expect([system.time, system.paused]).toEqual([time, true]);
    });

    it('shows its texture, its geometry and its trails', () => {
        const system = add({renderMode: RenderMode.Mesh});
        system.emitParticles(3);
        renderer.update(STEP);
        system.pause();
        const texture = RawTexture.CreateRGBATexture(new Uint8Array(4), 1, 1, scene);
        system.texture = texture;
        frame();
        expect(batchOf(system).settings.texture).toBe(texture);
        const geometry = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
        system.instancingGeometry = geometry;
        system.emitParticles(2);
        frame();
        expect(batchOf(system).settings.instancingGeometry).toBe(geometry);
        expect(batchOf(system).drawnInstances()).toBe(2);
        system.trails = {};
        frame();
        expect(system._ribbons!.batch!.settings.renderMode).toBe(RenderMode.Trail);
        system.trails = undefined;
        frame();
        expect(system._ribbons?.batch).toBeUndefined();
    });

    it.each([
        ['one batch', [0, 0, 0, 0]],
        ['several batches', [0, 1, 0, 2]],
    ])('moves systems of %s in the order playing ones go, which tells those at one place apart', (_what, batches) => {
        const blendings = [Constants.ALPHA_ADD, Constants.ALPHA_COMBINE, Constants.ALPHA_SUBTRACT];
        const [played, paused] = [false, true].map((pauses) => {
            const systems = batches.map((batch) => add({blendMode: blendings[batch]}));
            systems.forEach((system) => system.emitParticles(1));
            renderer.update(STEP);
            for (const i of [0, 1, 3]) {
                systems[i].blending = Constants.ALPHA_MULTIPLY;
            }
            if (pauses) {
                systems.forEach((system) => system.pause());
                frame();
            } else {
                renderer.update(STEP);
            }
            const edited = batchOf(systems[0]);
            expect([batchOf(systems[2]).drawnInstances(), edited.drawnInstances()]).toEqual([1, 3]);
            const order = [...edited.systems].map((each) => systems.indexOf(each as ParticleSystem));
            systems.forEach((system) => system.dispose());
            return order;
        });
        expect(paused).toEqual(played);
    });
});

describe('a render setting changed after the system had its update', () => {
    it('is drawn by refreshBatches', () => {
        const system = add({renderMode: RenderMode.Trail});
        system.emitParticles(1);
        renderer.update(STEP);
        system.renderMode = RenderMode.BillBoard;
        system.emitParticles(2);
        renderer.refreshBatches();
        expect(drawn(system)).toEqual({mode: RenderMode.BillBoard, visible: true});
        expect(system.paused).toBe(false);
    });

    it('is drawn in the same frame when a listener of another system changed it', () => {
        // The system added last is stepped first: the other has had its update when the listener runs.
        const dying = add({startLife: new ConstantValue(0.05), renderOrder: 1});
        const system = add({renderMode: RenderMode.Trail});
        const after = add({renderOrder: 2});
        after.emitParticles(4);
        dying.emitParticles(1);
        let told = 0;
        dying.addEventListener('particleDied', () => {
            told++;
            system.renderMode = RenderMode.BillBoard;
            system.emitParticles(1);
        });
        for (let i = 0; i < 10; i++) {
            renderer.update(STEP);
            // One that cannot be filled kept those after it from being filled as well.
            expect(batchOf(after).drawnInstances()).toBe(4);
        }
        expect(told).toBe(1);
        expect(drawn(system)).toEqual({mode: RenderMode.BillBoard, visible: true});
    });

    it('is drawn for a system added in between, which no update has placed yet', () => {
        const system = add({renderMode: RenderMode.Trail});
        system.renderMode = RenderMode.BillBoard;
        system.emitParticles(1);
        renderer.refreshBatches();
        expect(drawn(system)).toEqual({mode: RenderMode.BillBoard, visible: true});
    });
});

describe('a system that is not drawn', () => {
    it('takes a changed setting up once its emitter is enabled, and has no batch made for it before', () => {
        const system = add({renderMode: RenderMode.Trail});
        renderer.update(STEP);
        system.pause();
        system.emitter.setEnabled(false);
        system.renderMode = RenderMode.BillBoard;
        system.emitParticles(2);
        renderer.update(STEP);
        renderer.refreshBatches();
        expect(renderer.batches).toHaveLength(1);
        system.emitter.setEnabled(true);
        renderer.refreshBatches();
        expect(drawn(system)).toEqual({mode: RenderMode.BillBoard, visible: true});
    });

    it('takes it up once a camera sees it again', () => {
        const system = add({cullingMode: 'pause'});
        system.emitParticles(3);
        renderer.update(STEP);
        renderer.update(STEP);
        system.pause();
        system.emitter.position.x = 1e4;
        system.emitter.computeWorldMatrix(true);
        renderer.update(STEP);
        renderer.update(STEP);
        expect(system.culled).toBe(true);
        system.blending = Constants.ALPHA_COMBINE;
        renderer.update(STEP);
        expect(batchOf(system).settings.materialBlendMode).toBe(Constants.ALPHA_ADD);
        system.emitter.position.x = 0;
        system.emitter.computeWorldMatrix(true);
        renderer.update(STEP);
        renderer.update(STEP);
        expect(system.culled).toBe(false);
        expect(batchOf(system).settings.materialBlendMode).toBe(Constants.ALPHA_COMBINE);
        expect(batchOf(system).drawnInstances()).toBe(3);
    });
});
