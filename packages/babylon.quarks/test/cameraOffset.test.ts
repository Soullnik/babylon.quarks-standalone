import {Camera} from '@babylonjs/core/Cameras/camera';
import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Vector3} from '@babylonjs/core/Maths/math.vector';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {Scene} from '@babylonjs/core/scene';
import {ConeEmitter, ConstantValue, Vector3 as CoreVector3} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {SharedEffect} from '../src/SharedEffect';
import {RenderMode} from '../src/VFXBatch';
import {instancesOf} from './instancesOf';

/** Unreal Niagara's Camera Offset: each particle is drawn nearer to the camera along its line of sight. */
describe('camera offset', () => {
    let engine: NullEngine;
    let scene: Scene;
    let camera: FreeCamera;
    let renderer: BatchedRenderer;

    beforeEach(() => {
        engine = new NullEngine();
        scene = new Scene(engine);
        camera = new FreeCamera('eye', new Vector3(3, 4, -10), scene);
        camera.setTarget(Vector3.Zero());
        camera.computeWorldMatrix();
        renderer = new BatchedRenderer('stage', scene);
    });

    afterEach(() => {
        scene.dispose();
        engine.dispose();
    });

    function system(parameters: Partial<ParticleSystemParameters> = {}): ParticleSystem {
        const made = new ParticleSystem({
            scene,
            duration: 1,
            startLife: new ConstantValue(2),
            startSpeed: new ConstantValue(3),
            startSize: new ConstantValue(1),
            emissionOverTime: new ConstantValue(0),
            emissionBursts: [{time: 0, count: new ConstantValue(3), cycle: 1, interval: 0, probability: 1}],
            shape: new ConeEmitter({radius: 0.5}),
            seed: 5,
            ...parameters,
        });
        made.emitter.position.set(1, 2, 3);
        made.emitter.scaling.setAll(2);
        renderer.addSystem(made);
        return made;
    }

    /** Where the only batch draws: each instance's place, or each vertex's of a ribbon. */
    function drawn(of = renderer): Vector3[] {
        const batch = of.batches[0] as unknown as Record<string, Float32Array> & (typeof of.batches)[0];
        const ribbon = batch.settings.renderMode === RenderMode.Trail;
        const points = ribbon ? batch.positionBuffer : instancesOf(batch).offset;
        const count = ribbon ? batch.mesh.subMeshes[0].verticesCount : batch.drawnInstances();
        return Array.from({length: count}, (_, i) => Vector3.FromArray(points, i * 3));
    }

    const run = (frames: number): void => {
        for (let i = 0; i < frames; i++) {
            scene.incrementRenderId();
            renderer.update(1 / 60);
        }
    };

    const near = (point: Vector3, by: number, eye = camera.globalPosition): Vector3 =>
        point.add(eye.subtract(point).normalize().scale(by));

    function expectPoints(actual: Vector3[], expected: Vector3[]): void {
        expect(actual).toHaveLength(expected.length);
        actual.forEach((point, i) => expect(Vector3.Distance(point, expected[i])).toBeLessThan(1e-4));
    }

    it.each(
        [RenderMode.BillBoard, RenderMode.StretchedBillBoard, RenderMode.Mesh, RenderMode.Trail].flatMap((mode) => [
            [RenderMode[mode], 'local', mode, false] as const,
            [RenderMode[mode], 'world', mode, true] as const,
        ])
    )(
        "draws %s nearer along the line of sight, in the emitter's units (%s space)",
        (_mode, _space, renderMode, worldSpace) => {
            const made = system({renderMode, worldSpace, texture: null});
            run(4);
            const plain = drawn();
            expect(plain.length).toBeGreaterThan(2);
            for (const offset of [1.5, -4]) {
                made.cameraOffset = offset;
                renderer.refreshBatches();
                expectPoints(
                    drawn(),
                    plain.map((point) => near(point, offset * 2))
                );
            }
            expect(renderer.batches).toHaveLength(1);
            made.cameraOffset = 0;
            renderer.refreshBatches();
            expectPoints(drawn(), plain);
        }
    );

    it('draws both ends of a beam nearer, so that it keeps its line on screen', () => {
        const made = system({renderMode: RenderMode.Beam});
        const aim = new Vector3(9, 0, 0);
        made.beamEnd = aim;
        const ends = (): Vector3[] => {
            const velocity = instancesOf(renderer.batches[0]).velocity!;
            return drawn().map((start, i) => start.add(Vector3.FromArray(velocity, i * 4)));
        };
        run(2);
        expectPoints(ends(), [aim, aim, aim]);
        made.cameraOffset = 1;
        renderer.refreshBatches();
        expectPoints(ends(), [near(aim, 2), near(aim, 2), near(aim, 2)]);
    });

    it.each(
        [
            ['billboards', {renderMode: RenderMode.BillBoard}] as const,
            ['beams', {renderMode: RenderMode.Beam}] as const,
            ['trails', {renderMode: RenderMode.Trail}] as const,
            [
                'swept trails',
                {
                    renderMode: RenderMode.Trail,
                    startSize: new ConstantValue(9),
                    rendererEmitterSettings: {startLength: new ConstantValue(5), sideAxis: new CoreVector3(0, 1, 0)},
                },
            ] as const,
        ].flatMap(([name, parameters]) => [
            [name, 'an emitter', parameters, false] as const,
            [name, 'the plays of a shared effect', parameters, true] as const,
        ])
    )('bounds what is drawn and sorts %s of %s by where they are', (_name, _by, parameters, shared) => {
        const made = system({...parameters, texture: null, scalingMode: 'hierarchy'});
        made.beamEnd = new Vector3(1, 2, 9);
        if (shared) {
            const root = new TransformNode('effect', scene);
            made.emitter.parent = root;
            const effect = new SharedEffect(root);
            effect.play({position: Vector3.Zero(), scaling: new Vector3(3, 3, 3)});
            effect.play({position: new Vector3(4, 0, 0)});
        }
        const bounds = (): {min: Vector3; max: Vector3} => {
            const [min, max] = [new Vector3(), new Vector3()];
            expect(made.getWorldBounds(min, max)).toBe(true);
            return {min, max};
        };
        run(4);
        const plain = bounds();
        for (const offset of [4, -4]) {
            made.cameraOffset = offset;
            run(1);
            made.pause();
            renderer.refreshBatches();
            const {min, max} = bounds();
            for (const {x, y, z} of drawn()) {
                expect([x >= min.x, y >= min.y, z >= min.z, x <= max.x, y <= max.y, z <= max.z]).not.toContain(false);
            }
            // The centre is what the system is sorted by; a step of its own motion moves it a little.
            const moved = Vector3.Distance(min.add(max), plain.min.add(plain.max)) / 2;
            expect(moved).toBeLessThan(0.5);
            made.play();
        }
    });

    it('goes by the camera as it is when a paused scene is refreshed', () => {
        const made = system();
        run(3);
        const plain = drawn();
        made.cameraOffset = 1;
        camera.position.set(-20, 1, 6);
        camera.computeWorldMatrix();
        renderer.refreshBatches();
        expectPoints(
            drawn(),
            plain.map((point) => near(point, 2, new Vector3(-20, 1, 6)))
        );
    });

    it.each([false, true])('goes straight back to an orthographic camera (right-handed: %s)', (rightHanded) => {
        scene.useRightHandedSystem = rightHanded;
        camera = new FreeCamera('plan', new Vector3(3, 4, -10), scene);
        scene.activeCamera = camera;
        camera.mode = Camera.ORTHOGRAPHIC_CAMERA;
        camera.setTarget(new Vector3(0, 1, 5));
        const back = new Vector3(3, 3, -15).normalize().scale(2);
        const made = system();
        run(3);
        const plain = drawn();
        made.cameraOffset = 1;
        camera.getViewMatrix(true);
        renderer.refreshBatches();
        expectPoints(
            drawn(),
            plain.map((point) => point.add(back))
        );
    });

    it('scales with each play of a shared effect by itself', () => {
        const made = system({scalingMode: 'hierarchy', startSpeed: new ConstantValue(0), shape: undefined});
        const root = new TransformNode('effect', scene);
        made.emitter.parent = root;
        const shared = new SharedEffect(root);
        shared.play({position: Vector3.Zero()});
        shared.play({position: new Vector3(4, 0, 0), scaling: new Vector3(3, 3, 3)});
        run(2);
        const plain = drawn();
        made.cameraOffset = 1;
        renderer.refreshBatches();
        expectPoints(
            drawn(),
            plain.map((point, i) => near(point, i < 3 ? 2 : 6))
        );
    });

    it('changes nothing without a camera', () => {
        const made = system();
        run(3);
        const plain = drawn();
        scene.activeCamera = null;
        made.cameraOffset = 5;
        renderer.refreshBatches();
        expectPoints(drawn(), plain);
    });

    it('is saved only when set, and is 0 for anything but a number', () => {
        const meta = () => ({textures: {}, materials: {}, geometries: {}});
        expect(system().toJSON(meta())).not.toHaveProperty('cameraOffset');
        const made = system({cameraOffset: -2});
        expect(made.toJSON(meta()).cameraOffset).toBe(-2);
        expect(made.clone().cameraOffset).toBe(-2);
        made.cameraOffset = NaN;
        expect(made.cameraOffset).toBe(0);
    });
});
