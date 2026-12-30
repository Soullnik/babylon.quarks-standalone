import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {ShaderMaterial} from '@babylonjs/core/Materials/shaderMaterial';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import '@babylonjs/core/Meshes/instancedMesh';
import type {Mesh} from '@babylonjs/core/Meshes/mesh';
import {MeshBuilder} from '@babylonjs/core/Meshes/meshBuilder';
import {SubMesh} from '@babylonjs/core/Meshes/subMesh';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {Logger} from '@babylonjs/core/Misc/logger';
import type {Observer} from '@babylonjs/core/Misc/observable';
import {Scene, ScenePerformancePriority} from '@babylonjs/core/scene';
import {ConstantColor, ConstantValue, createSeededRandom, Particle, PointEmitter, Vector3, Vector4} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {isDrawMesh} from '../src/frozenScene';
import {GpuSpriteBatch} from '../src/gpu/GpuSpriteBatch';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {quarksSortDistance, quarksTransparentSortCompare, sceneMeshesOf} from '../src/transparentSort';
import {RenderMode} from '../src/VFXBatch';
import {FakeComputeEngine, loadCompute} from './fakeCompute';

/**
 * `BatchedRenderer.sortWithSceneMeshes`: Unity and Unreal sort particle systems, water and glass
 * together, by order and then by distance, and an object that was given no order has order 0. Babylon
 * draws a transparent mesh without an alpha index after everything else. What is compared here is the
 * order that Babylon renders the sub meshes in, frame by frame, seen by a camera at z = -10.
 */
let engine: FakeComputeEngine;
let scene: Scene;
let camera: FreeCamera;
let renderer: BatchedRenderer;

beforeEach(async () => {
    engine = new FakeComputeEngine();
    await loadCompute(engine);
    scene = new Scene(engine);
    camera = eye(-10);
    renderer = playing();
});

afterEach(() => {
    jest.restoreAllMocks();
    scene.dispose();
    expect(engine.gpu.problems).toEqual([]);
    engine.dispose();
});

/** A camera at z `z` that looks at the origin. */
function eye(z: number): FreeCamera {
    const each = new FreeCamera('eye', new BVector3(0, 0, z), scene);
    each.setTarget(BVector3.Zero());
    return each;
}

/** A renderer updated the way the docs say. */
function playing(): BatchedRenderer {
    const each = new BatchedRenderer('effects', scene);
    scene.onBeforeRenderObservable.add(() => each.update(1 / 60));
    return each;
}

/** One particle that stands at z `z`, or drifts along X where the render mode needs a length. */
function play(z: number, parameters: Partial<ParticleSystemParameters> = {}, on = renderer): ParticleSystem {
    const {renderMode} = parameters;
    const moves = renderMode === RenderMode.Trail || renderMode === RenderMode.StretchedBillBoard;
    const shape = new PointEmitter();
    shape.initialize = (p: Particle) => {
        p.position.set(0, 0, 0);
        p.velocity.set(moves ? 0.01 : 0, 0, 0);
    };
    const system = new ParticleSystem({
        scene,
        worldSpace: true,
        startLife: new ConstantValue(100),
        startSpeed: new ConstantValue(0),
        startSize: new ConstantValue(1),
        startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
        emissionOverTime: new ConstantValue(0),
        emissionBursts: [{time: 0, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1}],
        shape,
        ...parameters,
    });
    system.emitter.position.z = z;
    on.addSystem(system);
    return system;
}

/** A material that is ready at once, which a scene waits for to freeze. */
function material(needAlphaBlending: boolean): ShaderMaterial {
    return new ShaderMaterial('plain', scene, {vertexSource: ' ', fragmentSource: ' '}, {needAlphaBlending});
}

/** A pane of glass at z `z`, with the alpha index Babylon gives it unless another is set. */
function pane(z: number, alphaIndex?: number, name = 'glass'): Mesh {
    const mesh = MeshBuilder.CreatePlane(name, {size: 2}, scene);
    mesh.position.z = z;
    mesh.material = material(true);
    if (alphaIndex !== undefined) {
        mesh.alphaIndex = alphaIndex;
    }
    return mesh;
}

/** The z of the particles that `subMesh` of a batch draws now. */
function particlesOf(mesh: Mesh, subMesh: SubMesh): number[] {
    const batch = renderer.batches.find((each) => each.mesh === mesh);
    if (batch instanceof GpuSpriteBatch) {
        return [...batch.systems].map((system) => (system as ParticleSystem).emitter.position.z);
    }
    if (mesh.name === 'trailBatch') {
        return [mesh.getVerticesData('position')![subMesh.verticesStart * 3 + 2]];
    }
    const offset = mesh.getVertexBuffer('offset')!;
    const data = offset.getData() as Float32Array;
    return Array.from(
        {length: mesh.forcedInstanceCount},
        (_, i) => data[(offset.byteOffset + i * offset.byteStride) / 4 + 2]
    );
}

/** Renders `frames` frames and says what the last drew: a mesh by its name, a draw of particles by their z. */
function drawn(frames = 1): Array<string | number[]> {
    let log: Array<string | number[]> = [];
    const render = SubMesh.prototype.render;
    const spy = jest.spyOn(SubMesh.prototype, 'render').mockImplementation(function (this: SubMesh, enableAlphaMode) {
        const mesh = this.getMesh() as Mesh;
        if (!isDrawMesh(mesh)) {
            // Not on to the engine, which has no matrices for a mesh with instances here; what its render
            // does first is all that the next frame needs.
            log.push(mesh.name);
            mesh._internalAbstractMeshDataInfo._isActive = false;
            return this;
        }
        if (mesh.isVisible && this.indexCount > 0) {
            const zs = particlesOf(mesh, this).map((z) => Math.round(z * 10) / 10);
            if (zs.length > 0) {
                log.push(zs);
            }
        }
        return render.call(this, enableAlphaMode);
    });
    for (let i = 0; i < frames; i++) {
        log = [];
        scene.render();
        engine.endFrame();
    }
    spy.mockRestore();
    return log;
}

type Compares = Record<'opaque' | 'alphaTest' | 'transparent', unknown>;

/** The compares `scene` keeps for `group`; private in Babylon. */
function comparesOf(group = 0): Compares {
    const manager = scene.renderingManager as unknown as Record<string, Record<number, unknown>>;
    return {
        opaque: manager._customOpaqueSortCompareFn[group],
        alphaTest: manager._customAlphaTestSortCompareFn[group],
        transparent: manager._customTransparentSortCompareFn[group],
    };
}

/** Whether anything of the library still looks at what the scene draws. */
function isWatched(): boolean {
    return scene.onAfterActiveMeshesEvaluationObservable.observers.some((each) => !each._willBeUnregistered);
}

describe('without sortWithSceneMeshes', () => {
    it('is off, and draws the scene as Babylon has it', () => {
        expect(renderer.sortWithSceneMeshes).toBe(false);
        play(-5);
        play(5);
        const glass = pane(8);
        // After every system, those in front of it too.
        expect(drawn(3)).toEqual([[5, -5], 'glass']);
        // Sorted with them by distance, on one side of the whole batch.
        glass.alphaIndex = 0;
        expect(drawn()).toEqual(['glass', [5, -5]]);
        glass.position.z = 0;
        expect(drawn(3)).toEqual([[5, -5], 'glass']);
        expect(comparesOf().transparent).toBe(quarksTransparentSortCompare);
        expect(isWatched()).toBe(false);
    });
});

describe('with sortWithSceneMeshes', () => {
    beforeEach(() => {
        renderer.sortWithSceneMeshes = true;
    });

    it.each<[string, Partial<ParticleSystemParameters>]>([
        ['billboards', {renderMode: RenderMode.BillBoard}],
        ['stretched billboards', {renderMode: RenderMode.StretchedBillBoard}],
        ['horizontal billboards', {renderMode: RenderMode.HorizontalBillBoard}],
        ['vertical billboards', {renderMode: RenderMode.VerticalBillBoard}],
        ['meshes', {renderMode: RenderMode.Mesh}],
        ['trails', {renderMode: RenderMode.Trail, rendererEmitterSettings: {startLength: new ConstantValue(8)}}],
        ['beams', {renderMode: RenderMode.Beam}],
        ['billboards simulated on the GPU', {simulationTarget: 'gpu'}],
    ])('draws a pane of glass between two systems of %s, from either side', (_name, parameters) => {
        for (const z of [-5, 5]) {
            const system = play(z, parameters);
            if (parameters.renderMode === RenderMode.Beam) {
                system.beamEnd = new Vector3(1, 0, z);
            }
        }
        pane(0);
        expect(drawn(8)).toEqual([[5], 'glass', [-5]]);
        camera.position.z = 10;
        camera.setTarget(BVector3.Zero());
        expect(drawn()).toEqual([[-5], 'glass', [5]]);
    });

    it('keeps the systems on one side of a pane in one draw', () => {
        play(-5);
        play(5);
        const glass = pane(8);
        expect(drawn(3)).toEqual(['glass', [5, -5]]);
        glass.position.z = -8;
        expect(drawn()).toEqual([[5, -5], 'glass']);
        // At the very distance of a system it comes after it.
        glass.position.z = -5;
        expect(drawn()).toEqual([[5, -5], 'glass']);
    });

    it('keeps two systems at the distance of a pane together, whatever Babylon lists first', () => {
        const glass = pane(5);
        play(5);
        play(5, {blendMode: 2});
        play(5);
        expect(drawn(3)).toEqual([[5, 5], [5], 'glass']);
        glass.dispose();
        pane(5, 0);
        expect(drawn(3)).toEqual([[5, 5], [5], 'glass']);
    });

    it('goes by an alpha index and a render order before distance', () => {
        play(-5);
        play(5);
        const glass = pane(0, 0);
        expect(drawn(3)).toEqual([[5], 'glass', [-5]]);
        glass.alphaIndex = -1;
        expect(drawn()).toEqual(['glass', [5, -5]]);
        glass.alphaIndex = 5;
        expect(drawn()).toEqual([[5, -5], 'glass']);
        // As a layer above: over the glass it stands behind.
        glass.alphaIndex = Number.MAX_VALUE;
        play(8, {renderOrder: 1});
        expect(drawn(3)).toEqual([[5], 'glass', [-5], [8]]);
        // The highest index there is stays a system's own, and draws it last.
        play(9, {renderOrder: Number.MAX_VALUE});
        expect(drawn(3)).toEqual([[5], 'glass', [-5], [8], [9]]);
    });

    it('sorts a mesh without an alpha index before those with one above 0', () => {
        play(-5);
        pane(0, 5, 'numbered');
        pane(0);
        expect(drawn(3)).toEqual(['glass', [-5], 'numbered']);
        renderer.sortWithSceneMeshes = false;
        expect(drawn()).toEqual([[-5], 'numbered', 'glass']);
    });

    it('counts the sorting fudge of a system', () => {
        play(-5);
        play(5, {sortingFudge: -7});
        pane(0);
        expect(drawn(3)).toEqual(['glass', [5], [-5]]);
    });

    it('is not parted by what does not come between', () => {
        play(-5);
        play(5);
        const other = pane(0, undefined, 'overlay');
        other.renderingGroupId = 1;
        const wall = pane(0, undefined, 'wall');
        wall.material = material(false);
        expect(drawn(3)).toEqual(['wall', [5, -5], 'overlay']);
        const glass = pane(0);
        expect(drawn(2)).toEqual(['wall', [5], 'glass', [-5], 'overlay']);
        // From the frame on that it is gone.
        glass.setEnabled(false);
        expect(drawn()).toEqual(['wall', [5, -5], 'overlay']);
        glass.setEnabled(true);
        expect(drawn(2)).toContain('glass');
        glass.isVisible = false;
        expect(drawn()).toEqual(['wall', [5, -5], 'overlay']);
        glass.isVisible = true;
        expect(drawn(2)).toContain('glass');
        glass.dispose();
        expect(drawn()).toEqual(['wall', [5, -5], 'overlay']);
    });

    it('leaves opaque systems and one alone be', () => {
        play(-5, {transparent: false});
        play(5, {transparent: false});
        const glass = pane(0);
        const moved = jest.spyOn(glass, 'computeWorldMatrix');
        const parted = () => {
            renderer.update(1 / 60);
            return moved.mock.calls.length > 0;
        };
        const opaque = expect.arrayContaining([-5, 5]);
        expect(drawn(3)).toEqual([opaque, 'glass']);
        play(-3);
        play(3, {blendMode: 2});
        expect(drawn(3)).toEqual([opaque, [3], 'glass', [-3]]);
        moved.mockClear();
        glass.position.z = 1;
        // Nothing to part, so the scene is not asked where its glass is.
        expect(parted()).toBe(false);
        play(4);
        expect(parted()).toBe(true);
    });

    it('sees a pane where it is this frame, moved by itself or by what it hangs on', () => {
        play(-5);
        play(5);
        const outer = new TransformNode('outer', scene);
        const inner = new TransformNode('inner', scene);
        inner.parent = outer;
        const glass = pane(8);
        expect(drawn(3)).toEqual(['glass', [5, -5]]);
        glass.position.z = 0;
        expect(drawn()).toEqual([[5], 'glass', [-5]]);
        glass.position = new BVector3(0, 0, 8);
        expect(drawn()).toEqual(['glass', [5, -5]]);
        // A vector another node was placed by already, which says nothing of having changed.
        outer.computeWorldMatrix(true);
        glass.position = outer.position;
        expect(drawn()).toEqual([[5], 'glass', [-5]]);
        glass.position = new BVector3(0, 0, 8);
        glass.parent = inner;
        expect(drawn()).toEqual(['glass', [5, -5]]);
        outer.position.z = -8;
        expect(drawn()).toEqual([[5], 'glass', [-5]]);
        inner.position.z = 8;
        expect(drawn()).toEqual(['glass', [5, -5]]);
        // Back and forth across the near system, every frame.
        inner.position.z = 0;
        for (const z of [2, 4, 2, 4]) {
            glass.position.z = z;
            expect(drawn()).toEqual(z === 4 ? [[5], 'glass', [-5]] : [[5, -5], 'glass']);
        }
    });

    it('goes by where the camera is as the frame is drawn, without culling too', () => {
        renderer.cullingEnabled = false;
        play(0);
        play(5);
        pane(0.5);
        expect(drawn(3)).toEqual([[5], 'glass', [0]]);
        // By the application, once the scene has updated its cameras, and farther in a frame than the glass
        // stands behind the near system.
        const forward = () => (camera.position.z += 1);
        scene.onBeforeRenderObservable.add(forward, undefined, true);
        for (let i = 0; i < 4; i++) {
            expect(drawn()).toEqual([[5], 'glass', [0]]);
        }
    });

    it('parts a batch in every frame, whatever meshes the scene disposes', () => {
        play(-5);
        play(5);
        pane(0);
        drawn(2);
        for (let i = 0; i < 4; i++) {
            MeshBuilder.CreateBox('box', {size: 0.1}, scene).dispose();
            expect(drawn()).toEqual([[5], 'glass', [-5]]);
        }
    });

    it('goes by the first of several cameras, for a pane that it alone sees', () => {
        play(-5);
        play(5);
        pane(0);
        const away = eye(-10);
        away.setTarget(new BVector3(0, 0, -20));
        scene.activeCameras = [camera, away];
        // Each camera draws all systems here, and the second no glass.
        renderer.cullingEnabled = false;
        expect(drawn(3).slice(0, 3)).toEqual([[5], 'glass', [-5]]);
        // One that the second sees alone parts nothing.
        scene.activeCameras = [away, camera];
        expect(drawn(3).slice(-2)).toEqual([[5, -5], 'glass']);
    });

    // With what is told of the draws when the systems are not parted: of a trail its first point alone.
    it.each<[string, Partial<ParticleSystemParameters>, number[][]]>([
        ['billboards', {}, [[5, -5]]],
        ['trails', {renderMode: RenderMode.Trail, rendererEmitterSettings: {startLength: new ConstantValue(8)}}, [[5]]],
        ['billboards simulated on the GPU', {simulationTarget: 'gpu'}, [[5], [-5]]],
    ])('sorts the draws of %s in each of several views from its own camera', (_name, parameters, systems) => {
        renderer.cullingEnabled = false;
        play(-5, parameters);
        play(5, parameters);
        const glass = pane(0);
        const viewsOf = (z: number) => {
            scene.activeCameras = [camera, eye(z)];
            return drawn(8);
        };
        const parted = [[5], 'glass', [-5]];
        // Farther away on the same side, nearer, and across.
        expect(viewsOf(-60)).toEqual([...parted, ...parted]);
        expect(viewsOf(-7)).toEqual([...parted, ...parted]);
        expect(viewsOf(60)).toEqual([...parted, [-5], 'glass', [5]]);
        // In front of both systems, or behind them, as each camera sees it.
        glass.position.z = -8;
        expect(viewsOf(-60)).toEqual([...systems, 'glass', ...systems, 'glass']);
        expect(viewsOf(60).slice(systems.length + 1)[0]).toBe('glass');
    });

    it('counts the sorting fudge in every view, and gives an own compare the distances of the view', () => {
        renderer.cullingEnabled = false;
        play(-5);
        play(5, {sortingFudge: -7});
        pane(0);
        const views: number[][] = [];
        scene.onAfterRenderCameraObservable.add(() => {
            const list = scene.renderingManager.renderingGroups[0]['_transparentSubMeshes'];
            views.push(
                list.data
                    .slice(0, list.length)
                    .map(quarksSortDistance)
                    .sort((a, b) => a - b)
            );
        });
        scene.activeCameras = [camera, eye(-60)];
        expect(drawn(3)).toEqual(['glass', [5], [-5], 'glass', [5], [-5]]);
        expect(views.slice(-2)).toEqual([
            [5, 8, 10],
            [55, 58, 60],
        ]);
        // As the renderer measured them from the first camera, for both, once it is off.
        renderer.sortWithSceneMeshes = false;
        drawn();
        expect(views.slice(-2)).toEqual([
            [5, 8, 10],
            [5, 8, 60],
        ]);
    });

    it('takes what either eye of a camera sees', () => {
        const left = eye(-10);
        const right = eye(-10);
        left.rigParent = right.rigParent = camera;
        camera._rigCameras = [left, right];
        camera.cameraRigMode = 22; // Camera.RIG_MODE_CUSTOM
        left.layerMask = 0x0ffffffe;
        right.layerMask = 0x0ffffffd;
        play(-5);
        play(5);
        const glass = pane(0);
        const parted = [[5], 'glass', [-5]];
        for (const activeCameras of [[camera], null]) {
            scene.activeCameras = activeCameras;
            glass.layerMask = 0x0fffffff;
            expect(drawn(3)).toEqual([...parted, ...parted]);
            // Once, though both see it.
            expect(sceneMeshesOf(scene)).toHaveLength(1);
            glass.layerMask = 2;
            expect(drawn(3)).toEqual([...parted, [5], [-5]]);
            glass.layerMask = 1;
            expect(drawn(3)).toEqual([[5], [-5], ...parted]);
        }
    });

    it.each(['its active meshes', 'as its priority is Aggressive'])('holds in a scene that froze %s', (freeze) => {
        play(-5);
        play(5);
        const glass = pane(0);
        const box = MeshBuilder.CreateBox('box', {size: 0.1}, scene);
        box.material = material(false);
        const parted = [[5], 'glass', [-5]];
        const particles = () => drawn().filter((each) => each !== 'box');
        drawn(3);
        if (freeze === 'its active meshes') {
            scene.freezeActiveMeshes();
            expect(scene._activeMeshesFrozen).toBe(true);
        } else {
            scene.performancePriority = ScenePerformancePriority.Aggressive;
        }
        for (let i = 0; i < 3; i++) {
            expect(particles()).toEqual(parted);
        }
        // Drawn on, as it is in the lists.
        glass.isVisible = false;
        expect(particles()).toEqual(parted);
        glass.isVisible = true;
        box.dispose();
        for (let i = 0; i < 3; i++) {
            expect(particles()).toEqual(parted);
        }
    });

    it('can be switched on in a scene that is frozen', () => {
        renderer.sortWithSceneMeshes = false;
        play(-5);
        play(5);
        pane(0);
        expect(drawn(3)).toEqual([[5, -5], 'glass']);
        scene.freezeActiveMeshes();
        drawn();
        renderer.sortWithSceneMeshes = true;
        expect(drawn()).toEqual([[5], 'glass', [-5]]);
    });

    it('is parted by a hidden mesh drawn for its instances, and by a level of detail', () => {
        play(-5);
        play(5);
        const source = pane(0);
        source.createInstance('instance').position.x = 1;
        source.isVisible = false;
        expect(drawn(3)).toEqual([[5], 'glass', [-5]]);
        source.dispose();
        const detailed = pane(0, undefined, 'detailed');
        const rough = pane(0, undefined, 'rough');
        detailed.addLODLevel(5, rough);
        rough.isVisible = false;
        expect(drawn(3)).toEqual([[5], 'rough', [-5]]);
        detailed.isVisible = false;
        expect(drawn()).toEqual([[5, -5]]);
    });

    it('holds for every renderer of the scene until the last lets go', () => {
        const other = playing();
        play(-5, {}, other);
        play(5, {}, other);
        pane(0);
        expect(other.sortWithSceneMeshes).toBe(false);
        expect(drawn(3)).toEqual([[5], 'glass', [-5]]);
        other.sortWithSceneMeshes = true;
        other.sortWithSceneMeshes = true;
        renderer.sortWithSceneMeshes = false;
        expect(drawn()).toEqual([[5], 'glass', [-5]]);
        other.dispose();
        expect(other.sortWithSceneMeshes).toBe(false);
        expect(comparesOf().transparent).toBe(quarksTransparentSortCompare);
        // Not taken up again by one that is gone.
        other.sortWithSceneMeshes = true;
        expect(other.sortWithSceneMeshes).toBe(false);
        expect(isWatched()).toBe(false);
    });

    it('switches off and on at any time, and leaves nothing behind', () => {
        const opaque = () => 0;
        const alphaTest = () => 0;
        play(-5);
        play(5);
        scene.setRenderingOrder(2, opaque, alphaTest);
        play(-5, {renderingGroupId: 2});
        pane(0);
        expect(drawn(3)).toEqual([[5], 'glass', [-5], [-5]]);
        const own = {opaque, alphaTest, transparent: quarksTransparentSortCompare};
        expect(comparesOf(2)).toEqual(own);
        renderer.sortWithSceneMeshes = false;
        expect(drawn()).toEqual([[5, -5], 'glass', [-5]]);
        expect(comparesOf(2)).toEqual(own);
        expect(isWatched()).toBe(false);
        renderer.sortWithSceneMeshes = true;
        // What was drawn last is known at once.
        expect(drawn()).toEqual([[5], 'glass', [-5], [-5]]);
        renderer.dispose();
        expect(comparesOf(2)).toEqual(own);
        expect(isWatched()).toBe(false);
    });

    it.each(['before it is on', 'before there are systems', 'after them'])(
        "holds where the application set the library's compare itself, %s",
        (when) => {
            const set = () => scene.setRenderingOrder(0, () => 0, null, quarksTransparentSortCompare);
            if (when === 'before it is on') {
                renderer.sortWithSceneMeshes = false;
                set();
                renderer.sortWithSceneMeshes = true;
            } else if (when === 'before there are systems') {
                set();
            }
            play(-5);
            play(5);
            if (when === 'after them') {
                set();
            }
            pane(0);
            expect(drawn(3)).toEqual([[5], 'glass', [-5]]);
        }
    );

    it("leaves an application's own compare, and parts the batches for it", () => {
        const warn = jest.spyOn(Logger, 'Warn').mockImplementation(() => {});
        const own = jest.fn((a: SubMesh, b: SubMesh) => {
            for (const each of [a, b]) {
                each._alphaIndex = each._alphaIndex === Number.MAX_VALUE ? 0 : each._alphaIndex;
            }
            return quarksTransparentSortCompare(a, b);
        });
        scene.setRenderingOrder(0, null, null, own);
        play(-5);
        play(5);
        pane(0);
        expect(drawn(3)).toEqual([[5], 'glass', [-5]]);
        renderer.sortWithSceneMeshes = false;
        expect(comparesOf().transparent).toBe(own);
        expect(warn).toHaveBeenCalledTimes(1);
        warn.mockRestore();
    });

    it('is one order, wherever the sort starts from', () => {
        const random = createSeededRandom(7);
        const pick = <T>(from: readonly T[]) => from[Math.floor(random() * from.length)];
        const orders = [0, 0, 0, 1, -1, 3];
        for (let i = 0; i < 24; i++) {
            play(pick([-6, -3, 0, 3, 6]), {blendMode: pick([1, 2]), renderOrder: pick(orders)});
            pane(pick([-6, -3, 0, 3, 6]), pick([undefined, ...orders]), `glass ${i}`);
        }
        drawn(3);
        const compare = comparesOf().transparent as (a: SubMesh, b: SubMesh) => number;
        const list = scene.renderingManager.renderingGroups[0]['_transparentSubMeshes'];
        const sorted = list.data.slice(0, list.length).sort(compare);
        expect(sorted.length).toBeGreaterThan(30);
        for (let i = 0; i < sorted.length; i++) {
            for (let j = i + 1; j < sorted.length; j++) {
                // Two panes at one place are in no order; every other two are in this one.
                const tie = !isDrawMesh(sorted[i].getMesh()) && !isDrawMesh(sorted[j].getMesh());
                expect(compare(sorted[i], sorted[j])).toBeLessThanOrEqual(tie ? 0 : -Number.MIN_VALUE);
                expect(compare(sorted[j], sorted[i])).toBeGreaterThanOrEqual(tie ? 0 : Number.MIN_VALUE);
            }
        }
    });

    it('is no part of an effect file', () => {
        const system = play(0);
        const meta = () => ({textures: {}, materials: {}, geometries: {}});
        const json = JSON.stringify(system.toJSON(meta()));
        expect(json).not.toContain('sortWithSceneMeshes');
        renderer.sortWithSceneMeshes = false;
        expect(JSON.stringify(system.toJSON(meta()))).toBe(json);
    });

    it('survives an application that takes a system away as its glass moves', () => {
        play(-5);
        const taken = play(5);
        const glass = pane(8);
        drawn(3);
        const observer: Observer<TransformNode> = glass.onAfterWorldMatrixUpdateObservable.add(() => {
            observer.remove();
            renderer.deleteSystem(taken);
        });
        glass.position.z = 0;
        expect(drawn()).toEqual(['glass', [-5]]);
    });
});
