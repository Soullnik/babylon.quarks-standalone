import {Camera} from '@babylonjs/core/Cameras/camera';
import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {ShaderMaterial} from '@babylonjs/core/Materials/shaderMaterial';
import {RenderTargetTexture} from '@babylonjs/core/Materials/Textures/renderTargetTexture';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import type {AbstractMesh} from '@babylonjs/core/Meshes/abstractMesh';
import type {Mesh} from '@babylonjs/core/Meshes/mesh';
import {MeshBuilder} from '@babylonjs/core/Meshes/meshBuilder';
import {Scene, ScenePerformancePriority} from '@babylonjs/core/scene';
import {ConstantColor, ConstantValue, PointEmitter, Vector4} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {RenderMode} from '../src/VFXBatch';
import {FakeComputeEngine, loadCompute} from './fakeCompute';

/**
 * Effects in a scene that froze its active meshes, or draws with the Aggressive performance
 * priority: Babylon keeps the lists of what it draws there, and effects are still drawn as in any
 * other scene. Each case is played in both kinds of frozen scene and in one that is not, and what
 * reaches the engine is compared draw by draw.
 */

type Freeze = 'not at all' | 'its active meshes' | 'as its priority is Aggressive';
const FREEZES: Freeze[] = ['its active meshes', 'as its priority is Aggressive'];

type Kind = 'sprites' | 'trails' | 'sprites on the GPU';

const STEP = 1 / 60;
let engine: FakeComputeEngine;

beforeEach(async () => {
    engine = new FakeComputeEngine();
    await loadCompute(engine);
});

afterEach(() => {
    expect(engine.gpu.problems).toEqual([]);
    engine.dispose();
});

/** A scene with a level in it, one camera and one renderer, and what each frame drew. */
class Stage {
    readonly scene = new Scene(engine);
    readonly camera = new FreeCamera('eye', new BVector3(0, 0, -10), this.scene);
    /** A triangle fan of nine indices, which no draw of an effect has. */
    readonly level: Mesh;
    readonly renderer: BatchedRenderer;
    /** The indices and the instances of each draw of an effect. */
    readonly frames: string[][] = [];
    /** How often each frame drew the level. */
    readonly levels: number[] = [];

    constructor(private readonly kind: Freeze) {
        this.camera.setTarget(BVector3.Zero());
        // Babylon goes on filling its lists while they are empty, frozen or not. A material that is
        // ready at once: a scene freezes when all of it is.
        this.level = MeshBuilder.CreateDisc('level', {radius: 1, tessellation: 3}, this.scene);
        this.level.material = new ShaderMaterial('level', this.scene, {vertexSource: ' ', fragmentSource: ' '}, {});
        this.renderer = new BatchedRenderer('effects', this.scene);
    }

    freeze(): void {
        if (this.kind === 'its active meshes') {
            this.scene.freezeActiveMeshes();
            expect(this.scene._activeMeshesFrozen).toBe(true);
        } else if (this.kind === 'as its priority is Aggressive') {
            this.scene.performancePriority = ScenePerformancePriority.Aggressive;
        }
    }

    thaw(): void {
        this.scene.unfreezeActiveMeshes();
        this.scene.performancePriority = ScenePerformancePriority.BackwardCompatible;
    }

    /** Thirty particles a second that live for a fifth of one, or as many ribbons. */
    system(kind: Kind, parameters: Partial<ParticleSystemParameters> = {}): ParticleSystem {
        return new ParticleSystem({
            scene: this.scene,
            duration: 0.5,
            looping: true,
            startLife: new ConstantValue(0.2),
            startSpeed: new ConstantValue(1),
            startSize: new ConstantValue(1),
            startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
            emissionOverTime: new ConstantValue(30),
            shape: new PointEmitter(),
            ...(kind === 'trails'
                ? {renderMode: RenderMode.Trail, rendererEmitterSettings: {startLength: new ConstantValue(8)}}
                : {}),
            ...(kind === 'sprites on the GPU' ? {simulationTarget: 'gpu'} : {}),
            ...parameters,
        });
    }

    play(kind: Kind, parameters: Partial<ParticleSystemParameters> = {}, z = 0): ParticleSystem {
        const system = this.system(kind, parameters);
        system.emitter.position.z = z;
        this.renderer.addSystem(system);
        return system;
    }

    remove(system: ParticleSystem): void {
        this.renderer.deleteSystem(system);
        system.dispose();
    }

    run(count: number): void {
        const draws = jest.spyOn(engine, 'drawElementsType');
        const levelIndices = this.level.getTotalIndices();
        for (let i = 0; i < count; i++) {
            draws.mockClear();
            this.renderer.update(STEP);
            this.scene.render();
            engine.endFrame();
            const drawn = draws.mock.calls
                .filter(([, , indices]) => indices !== levelIndices)
                .map(([, , indices, instances]) => `${indices} indices x ${instances ?? 1}`);
            this.frames.push(drawn);
            this.levels.push(draws.mock.calls.length - drawn.length);
        }
        draws.mockRestore();
    }

    /**
     * Plays on with the camera turned away from the level, to another mesh, for longer than the
     * batches of `systems`, which are gone, are kept, and says whether the level is drawn after.
     */
    keepsLevelAsGone(systems: ParticleSystem[]): boolean {
        const other = this.level.clone('behind the camera');
        other.position.z = -30;
        this.camera.setTarget(other.position);
        this.run(5);
        systems.forEach((system) => this.remove(system));
        this.run(LONG);
        expect(this.renderer.batches).toHaveLength(0);
        this.camera.setTarget(BVector3.Zero());
        this.run(1);
        return this.scene.getActiveMeshes().contains(this.level);
    }

    /** Adds a camera that sees `layerMask` alone, from where the first one is. */
    view(layerMask: number): FreeCamera {
        const camera = new FreeCamera('view', this.camera.position.clone(), this.scene);
        camera.setTarget(BVector3.Zero());
        camera.layerMask = layerMask;
        return camera;
    }

    /** Adds a texture of the scene, drawn before it: of `meshes`, or of what is active when null. */
    map(meshes: AbstractMesh[] | null): RenderTargetTexture {
        const map = this.plan(meshes);
        this.scene.customRenderTargets.push(map);
        return map;
    }

    /** A texture of `meshes` that is drawn when it is told to. */
    plan(meshes: AbstractMesh[] | null): RenderTargetTexture {
        const map = new RenderTargetTexture('map', 64, this.scene);
        map.renderList = meshes;
        return map;
    }

    /** How many draws a frame made, the last one unless given. */
    draws(frame = this.frames.length - 1): number {
        return this.frames[frame].length;
    }

    /** How many meshes the scene has active, and draws of transparent ones in its lists. */
    get listed(): {meshes: number; draws: number} {
        let draws = 0;
        for (const group of this.scene.renderingManager.renderingGroups) {
            draws += group?._transparentSubMeshes.length ?? 0;
        }
        return {meshes: this.scene.getActiveMeshes().length, draws};
    }
}

/** Plays `script` in a scene frozen as `kind` says where the script does so, and returns its stage. */
function played(kind: Freeze, script: (stage: Stage) => void): Stage {
    const stage = new Stage(kind);
    script(stage);
    return stage;
}

/** Longer than a batch no system is left in is kept for the next. */
const LONG = 130;

/** The layer of an interface that is drawn by a camera of its own. */
const INTERFACE = 0x10000000;

const KINDS: Kind[] = ['sprites', 'trails', 'sprites on the GPU'];

describe.each(FREEZES)('a scene that froze %s draws as any other', (freeze) => {
    /** The stage of a frozen scene, once `script` has drawn the same there as in one that is not. */
    const expectSame = (script: (stage: Stage) => void): Stage => {
        const usual = played('not at all', script);
        const frozen = played(freeze, script);
        expect(frozen.frames).toEqual(usual.frames);
        expect(frozen.levels).toEqual(usual.levels);
        usual.scene.dispose();
        return frozen;
    };

    describe.each(KINDS)('%s', (kind) => {
        it('that end, and play again', () => {
            const stage = expectSame((t) => {
                const system = t.play(kind, {looping: false});
                t.run(5);
                t.freeze();
                t.run(90);
                expect(t.draws(20)).toBe(1);
                expect(t.draws()).toBe(0);
                system.restart();
                t.run(20);
                expect(t.draws()).toBe(1);
            });
            stage.scene.dispose();
        });

        it('that are removed and disposed while they play', () => {
            const stage = expectSame((t) => {
                const system = t.play(kind);
                t.run(20);
                t.freeze();
                t.run(20);
                expect(t.draws()).toBe(1);
                t.remove(system);
                t.run(20);
                expect(t.draws()).toBe(0);
            });
            stage.scene.dispose();
        });

        it('first played since, and again after a pause, leaving nothing in its lists', () => {
            const stage = expectSame((t) => {
                t.run(5);
                t.freeze();
                for (let round = 0; round < 3; round++) {
                    const system = t.play(kind);
                    t.run(20);
                    expect(t.draws()).toBe(1);
                    t.remove(system);
                    t.run(LONG);
                    expect(t.renderer.batches).toHaveLength(0);
                }
            });
            // The level, which is opaque.
            expect(stage.listed).toEqual({meshes: 1, draws: 0});
            stage.scene.dispose();
        });

        it('whose renderer is disabled for a while', () => {
            const stage = expectSame((t) => {
                t.play(kind);
                t.run(20);
                t.freeze();
                t.run(5);
                t.renderer.setEnabled(false);
                t.run(5);
                expect(t.draws()).toBe(0);
                t.renderer.setEnabled(true);
                t.run(20);
                expect(t.draws()).toBe(1);
            });
            stage.scene.dispose();
        });

        it('that no camera has the layer of', () => {
            const stage = expectSame((t) => {
                t.run(5);
                t.freeze();
                t.play(kind, {layerMask: INTERFACE});
                t.run(20);
                expect(t.draws()).toBe(0);
            });
            stage.scene.dispose();
        });

        it.each([
            ['before', (eye: Camera, other: Camera) => [eye, other]],
            ['after', (eye: Camera, other: Camera) => [other, eye]],
        ])('for the camera that sees them, %s one that does not', (_when, order) => {
            const stage = expectSame((t) => {
                t.scene.activeCameras = order(t.camera, t.view(INTERFACE));
                // Babylon draws a mesh it keeps for each camera: this one is for both.
                t.level.layerMask |= INTERFACE;
                t.play(kind);
                t.run(20);
                t.freeze();
                t.run(20);
                expect(t.draws()).toBe(1);
                t.play(kind, {blendMode: 2}, 3);
                t.run(20);
                expect(t.draws()).toBe(2);
            });
            stage.scene.dispose();
        });

        it('first played since, in the scene as in a map of all meshes', () => {
            const stage = expectSame((t) => {
                // Its list is all that counts, whatever its camera sees.
                t.map(t.scene.meshes).activeCamera = t.view(INTERFACE);
                t.run(5);
                t.freeze();
                t.play(kind);
                t.run(20);
                expect(t.draws()).toBe(2);
            });
            stage.scene.dispose();
        });

        it('in a map drawn by hand, whatever the last camera sees', () => {
            const stage = expectSame((t) => {
                const map = t.plan(t.scene.meshes);
                t.scene.activeCameras = [t.camera, t.view(INTERFACE)];
                t.level.layerMask |= INTERFACE;
                t.play(kind);
                t.run(20);
                // It has its programs made first.
                map.render();
                t.freeze();
                t.run(5);
                const draws = jest.spyOn(engine, 'drawElementsType');
                map.render();
                // The level, and the effect.
                expect(draws).toHaveBeenCalledTimes(2);
                draws.mockRestore();
            });
            stage.scene.dispose();
        });

        it('that go, and all else that a map drawn before it shows', () => {
            const stage = expectSame((t) => {
                const map = t.map([t.level]);
                const system = t.play(kind);
                t.run(20);
                t.freeze();
                t.run(20);
                const free = jest.spyOn(map, 'freeRenderingGroups');
                t.remove(system);
                t.run(LONG);
                expect(t.renderer.batches).toHaveLength(0);
                // It let go of the mesh too.
                expect(free).toHaveBeenCalled();
            });
            // In the map, and in the scene.
            expect(stage.levels.slice(20).every((draws) => draws === 2)).toBe(true);
            stage.scene.dispose();
        });

        it('that go while the level is out of view, and the level once it is back', () => {
            const stage = played(freeze, (t) => {
                const system = t.play(kind);
                t.run(20);
                t.freeze();
                t.run(5);
                expect(t.keepsLevelAsGone([system])).toBe(true);
            });
            stage.scene.dispose();
        });

        it('hidden as it is frozen, and unfrozen in between', () => {
            const stage = expectSame((t) => {
                const first = t.play(kind);
                t.run(20);
                t.freeze();
                t.run(20);
                t.remove(first);
                t.run(LONG);
                t.thaw();
                const second = t.play(kind);
                t.run(20);
                second.emitter.visible = false;
                t.run(40);
                t.freeze();
                t.run(5);
                expect(t.draws()).toBe(0);
                second.emitter.visible = true;
                t.run(20);
                expect(t.draws()).toBe(1);
            });
            stage.scene.dispose();
        });
    });

    describe.each(['sprites', 'trails'] as const)('%s of one batch', (kind) => {
        it.each([
            ['behind', 'between', 1, 2],
            ['between', 'behind', 2, 1],
        ])('as another system moves from %s two of them to %s', (_from, _to, first, then) => {
            const stage = expectSame((t) => {
                t.play(kind, {}, 4);
                t.play(kind, {}, 0);
                const fire = t.play('sprites', {blendMode: 2}, first === 2 ? 2 : 6);
                t.run(20);
                t.freeze();
                t.run(5);
                expect(t.draws()).toBe(first + 1);
                for (let turn = 0; turn < 2; turn++) {
                    fire.emitter.position.z = then === 2 ? 2 : 6;
                    t.run(20);
                    expect(t.draws()).toBe(then + 1);
                    fire.emitter.position.z = first === 2 ? 2 : 6;
                    t.run(20);
                    expect(t.draws()).toBe(first + 1);
                }
                for (const batch of t.renderer.batches) {
                    for (const system of batch.systems) (system as ParticleSystem).stop();
                }
                t.run(70);
                expect(t.draws()).toBe(0);
            });
            stage.scene.dispose();
        });

        it('in the scene as in a map of it, once another system moves between two of them', () => {
            const stage = played(freeze, (t) => {
                t.map(null);
                t.play(kind, {}, 4);
                t.play(kind, {}, 0);
                const fire = t.play('sprites', {blendMode: 2}, 6);
                t.run(20);
                t.freeze();
                t.run(5);
                expect(t.draws()).toBe(4);
                fire.emitter.position.z = 2;
                t.run(20);
                expect(t.draws()).toBe(6);
            });
            stage.scene.dispose();
        });

        it('that go in two draws while the level is out of view, and the level once it is back', () => {
            const stage = played(freeze, (t) => {
                const systems = [t.play(kind, {}, 4), t.play(kind, {}, 0), t.play('sprites', {blendMode: 2}, 2)];
                t.run(20);
                t.freeze();
                t.run(5);
                expect(t.draws()).toBe(3);
                expect(t.keepsLevelAsGone(systems)).toBe(true);
            });
            expect(stage.listed.draws).toBe(0);
            stage.scene.dispose();
        });
    });

    describe('trails', () => {
        const growing = {emissionOverTime: new ConstantValue(300), startLife: new ConstantValue(2)};

        it.each<[string, number, (stage: Stage) => void]>([
            ['one camera', 1, () => {}],
            [
                'two cameras',
                2,
                ({scene, camera}) => {
                    const second = new FreeCamera('second', new BVector3(0, 1, -10), scene);
                    second.setTarget(BVector3.Zero());
                    scene.activeCameras = [camera, second];
                },
            ],
            [
                'the two eyes of a stereo camera',
                2,
                ({camera}) =>
                    camera.setCameraRigMode(Camera.RIG_MODE_STEREOSCOPIC_SIDEBYSIDE_PARALLEL, {
                        interaxialDistance: 0.06,
                    }),
            ],
            [
                'a camera and a map',
                2,
                (t) => {
                    t.map(null);
                },
            ],
        ])('that outgrow their buffers, before %s', (_name, count, look) => {
            const stage = expectSame((t) => {
                look(t);
                t.play('trails', growing);
                t.run(3);
                const batch = t.renderer.batches[0];
                const capacity = batch['maxParticles'];
                t.freeze();
                t.run(60);
                expect(batch['maxParticles']).toBeGreaterThan(capacity);
                expect(t.draws()).toBe(count);
            });
            stage.scene.dispose();
        });

        it('that have not been drawn yet', () => {
            const stage = expectSame((t) => {
                t.play('trails', growing);
                t.freeze();
                t.run(60);
                expect(t.draws()).toBe(1);
            });
            expect(stage.listed).toEqual({meshes: 2, draws: 1});
            stage.scene.dispose();
        });
    });

    it('a map without a list of its own that shows effects first played since', () => {
        const stage = expectSame((t) => {
            t.map(null);
            t.run(5);
            t.freeze();
            t.play('sprites');
            t.play('trails', {}, 3);
            t.run(20);
            expect(t.draws()).toBe(4);
        });
        stage.scene.dispose();
    });
});

it.each<Freeze>(['not at all', ...FREEZES])(
    'a map of what is active is never without the level as an effect goes, in a scene that froze %s',
    (freeze) => {
        const stage = new Stage(freeze);
        stage.map(null);
        const system = stage.play('sprites');
        stage.run(20);
        stage.freeze();
        stage.remove(system);
        stage.run(LONG);
        expect(stage.renderer.batches).toHaveLength(0);
        // The first frame had no active meshes before it.
        expect(stage.levels.slice(1).every((draws) => draws === 2)).toBe(true);
        stage.scene.dispose();
    }
);

it.each<Freeze>(['not at all', ...FREEZES])(
    'a map of what is active misses no frame of an effect, in a scene that froze %s',
    (freeze) => {
        const stage = new Stage(freeze);
        stage.map(null);
        stage.run(2);
        stage.freeze();
        // Each particle is gone before the next is born.
        const sparse = {emissionOverTime: new ConstantValue(4)};
        for (const kind of KINDS) stage.play(kind, sparse, 8);
        stage.play('sprites', {}, 4);
        stage.play('sprites', {}, 0);
        const fire = stage.play('sprites', {blendMode: 2}, 6);
        stage.run(60);
        // Two draws of the batch it was behind, from now on.
        fire.emitter.position.z = 2;
        stage.run(60);
        for (const drawn of stage.frames) {
            const inMap = drawn.slice(0, drawn.length / 2);
            expect(drawn.slice(drawn.length / 2).sort()).toEqual(inMap.sort());
        }
        stage.scene.dispose();
    }
);

it.each<[string, (stage: Stage) => Partial<ParticleSystemParameters>]>([
    [
        'out of its view',
        (stage) => {
            stage.camera.setTarget(new BVector3(0, 0, -30));
            return {};
        },
    ],
    ['on a layer it does not see', () => ({layerMask: INTERFACE})],
    [
        'that the application keeps from it',
        (stage) => {
            stage.scene.getActiveMeshCandidates = () => ({data: [stage.level], length: 1});
            return {};
        },
    ],
])('a map of what is active to the scene never shows an effect %s', (_what, arrange) => {
    const stage = new Stage('not at all');
    const map = stage.map(null);
    map.activeCamera = stage.view(0xffffffff);
    const parameters = {emissionOverTime: new ConstantValue(4), ...arrange(stage)};
    // Not on the GPU: what is not measured yet is drawn wherever it is.
    for (const kind of ['sprites', 'trails'] as const) stage.play(kind, parameters);
    stage.run(120);
    expect(stage.frames.flat()).toEqual([]);
    stage.scene.dispose();
});

describe('a scene that froze its active meshes', () => {
    it('before it had any still finds the level that comes with an effect', () => {
        const stage = new Stage('its active meshes');
        stage.level.setEnabled(false);
        stage.run(2);
        stage.freeze();
        // Drawn from its first frame on.
        stage.play('sprites', {
            emissionBursts: [{time: 0, count: new ConstantValue(5), cycle: 1, interval: 0, probability: 1}],
        });
        stage.level.setEnabled(true);
        stage.run(1);
        expect(stage.scene.getActiveMeshes().contains(stage.level)).toBe(true);
        expect(stage.draws()).toBe(1);
        stage.scene.dispose();
    });

    it('draws an effect first played while it had no camera', () => {
        const stage = new Stage('its active meshes');
        stage.run(5);
        stage.freeze();
        stage.play('sprites');
        const {camera} = stage;
        stage.scene.activeCamera = null;
        for (let i = 0; i < 10; i++) {
            stage.renderer.update(STEP);
        }
        stage.scene.activeCamera = camera;
        stage.run(1);
        expect(stage.draws()).toBe(1);
        stage.scene.dispose();
    });

    it.each([false, true])('has its lists let go for other meshes as before when an effect went (%s)', (held) => {
        const stage = new Stage('its active meshes');
        const {scene} = stage;
        const other = stage.level.clone('other');
        const system = stage.play('sprites');
        stage.run(20);
        stage.freeze();
        scene.blockfreeActiveMeshesAndRenderingGroups = held;
        stage.run(5);
        const mesh = stage.renderer.batches[0].mesh;
        expect(scene.getActiveMeshes().contains(mesh)).toBe(true);
        stage.remove(system);
        stage.renderer.dispose();
        expect(mesh.isDisposed()).toBe(true);
        expect(scene.getActiveMeshes().contains(mesh)).toBe(false);
        expect(stage.camera.getActiveMeshes().contains(mesh)).toBe(false);
        expect(stage.listed).toEqual({meshes: 2, draws: 0});
        expect(scene.blockfreeActiveMeshesAndRenderingGroups).toBe(held);
        other.dispose();
        expect(stage.listed.meshes).toBe(held ? 2 : 0);
        scene.dispose();
    });

    it('and keeps its lists otherwise has nothing in them twice once an effect went', () => {
        const stage = new Stage('its active meshes');
        const {scene} = stage;
        const system = stage.play('sprites');
        stage.run(20);
        scene.renderingManager.maintainStateBetweenFrames = true;
        stage.freeze();
        stage.run(5);
        stage.remove(system);
        stage.run(LONG);
        expect(stage.renderer.batches).toHaveLength(0);
        expect(scene.renderingManager.maintainStateBetweenFrames).toBe(true);
        scene.unfreezeActiveMeshes();
        stage.run(5);
        expect(stage.levels.every((draws) => draws === 1)).toBe(true);
        scene.dispose();
    });

    it.each([
        ['at once', true],
        ['later', false],
    ])('or keeps its lists finds the level again once an application had them emptied, let go %s', (_when, atOnce) => {
        const stage = new Stage('as its priority is Aggressive');
        const {scene} = stage;
        const [system, other] = [stage.play('sprites'), stage.play('trails')];
        stage.run(20);
        stage.freeze();
        stage.run(5);
        const usual = stage.draws();
        // Babylon's way to free several meshes in a row.
        scene.blockfreeActiveMeshesAndRenderingGroups = true;
        stage.remove(system);
        if (atOnce) {
            scene.blockfreeActiveMeshesAndRenderingGroups = false;
        }
        stage.run(LONG);
        scene.blockfreeActiveMeshesAndRenderingGroups = false;
        stage.run(5);
        expect(stage.renderer.batches).toHaveLength(1);
        expect(stage.levels.slice(-5)).toEqual([1, 1, 1, 1, 1]);
        expect(stage.draws()).toBe(usual - 1);
        stage.remove(other);
        scene.dispose();
    });

    it('but keeps its frustum culling draws what starts anew elsewhere as any other', () => {
        const flash = {
            looping: false,
            duration: 0.1,
            emissionOverTime: new ConstantValue(0),
            emissionBursts: [{time: 0, count: new ConstantValue(5), cycle: 1, interval: 0, probability: 1}],
        };
        for (const kind of KINDS) {
            const [usual, culling] = [false, true].map((freezes) => {
                const stage = new Stage('its active meshes');
                const {scene, camera} = stage;
                const system = stage.play(kind, flash);
                stage.run(5);
                if (freezes) {
                    scene.freezeActiveMeshes(false, undefined, undefined, true, true);
                }
                stage.run(20);
                for (const x of [500, 1000]) {
                    system.emitter.position.x = x;
                    camera.position.x = x;
                    camera.setTarget(new BVector3(x, 0, 0));
                    system.restart();
                    stage.run(20);
                }
                // Behind the camera.
                camera.setTarget(new BVector3(1000, 0, -30));
                system.restart();
                stage.run(20);
                scene.dispose();
                return stage;
            });
            expect(culling.frames).toEqual(usual.frames);
            // The GPU's measure is never back before the flash is over, so its last one is drawn too.
            expect(usual.frames.map((frame) => frame.length).join('')).toMatch(
                kind === 'sprites on the GPU' ? /^0?(1+0+){4}$/ : /^0?(1+0+){3}$/
            );
            // The level stays behind.
            expect(culling.levels).toEqual(usual.levels);
        }
    });

    it('lists no effect twice when its Babylon keeps the lists elsewhere', () => {
        const stage = new Stage('its active meshes');
        stage.run(5);
        stage.freeze();
        const group = stage.scene.renderingManager.renderingGroups[0] as {_transparentSubMeshes?: unknown};
        const list = group._transparentSubMeshes;
        const dispatch = jest.spyOn(stage.scene.renderingManager, 'dispatch');
        stage.play('sprites');
        group._transparentSubMeshes = undefined;
        for (let i = 0; i < 10; i++) {
            stage.renderer.update(STEP);
        }
        group._transparentSubMeshes = list;
        expect(dispatch).not.toHaveBeenCalled();
        stage.scene.dispose();
    });
});
