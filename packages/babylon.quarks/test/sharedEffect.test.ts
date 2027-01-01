import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Quaternion, Vector3} from '@babylonjs/core/Maths/math.vector';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {Scene} from '@babylonjs/core/scene';
import {
    ApplyCollision,
    ApplyForce,
    type Behavior,
    Bezier,
    CircleEmitter,
    ColorOverLife,
    ConeEmitter,
    ConstantValue,
    Vector3 as CoreVector3,
    EdgeEmitter,
    EmitSubParticleSystem,
    EmitterMode,
    type EmitterShape,
    EulerGenerator,
    ForceOverLife,
    Gradient,
    GridEmitter,
    GridSampling,
    InheritVelocity,
    IntervalValue,
    type IParticleSystem,
    LimitSpeedOverLife,
    Noise,
    OrbitOverLife,
    type Particle,
    ParticleStore,
    PiecewiseBezier,
    PointEmitter,
    RotationOverLife,
    setRandomSource,
    SizeOverLife,
    SpeedOverLife,
    type SpriteParticle,
    SubParticleEmitMode,
    type TrailParticle,
    TurbulenceField,
    Vector3Function,
    Vector4,
    VelocityOverLife,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import type {EffectPlacement} from '../src/effectPlacement';
import {EffectPool} from '../src/EffectPool';
import {ParticleSystem} from '../src/ParticleSystem';
import {QuarksUtil} from '../src/QuarksUtil';
import {type EffectPlay, SharedEffect} from '../src/SharedEffect';
import {SpriteBatch} from '../src/SpriteBatch';
import {ParticleSpawner} from '../src/system/ParticleSpawner';
import {RenderMode} from '../src/VFXBatch';
import {instancesOf} from './instancesOf';

const FRAME = 1 / 60;

/** Pulls particles of a local-space system towards the world's origin, of a world-space one towards the emitter. */
class TowardsEmitter implements Behavior {
    type = 'TowardsEmitter';
    private system?: IParticleSystem;
    private readonly to = new CoreVector3();
    initialize(_particle: Particle, system: IParticleSystem): void {
        this.system = system;
    }
    frameUpdate(): void {
        this.followEmitter();
    }
    followEmitter(): boolean {
        if (this.system !== undefined) {
            const {elements} = this.system.emitter.matrixWorld;
            this.to.set(elements[12], elements[13], elements[14]);
        }
        return true;
    }
    update(particle: Particle, delta: number): void {
        particle.position.lerp(this.to, delta * 3);
    }
    toJSON() {
        return {type: this.type};
    }
    clone(): Behavior {
        return new TowardsEmitter();
    }
    reset(): void {}
}

type Settings = Partial<ConstructorParameters<typeof ParticleSystem>[0]>;

interface Stage {
    scene: Scene;
    renderer: BatchedRenderer;
    run(frames: number, seconds?: number): void;
}

describe('SharedEffect', () => {
    const engines: NullEngine[] = [];
    let stage: Stage;

    beforeEach(() => {
        stage = makeStage();
    });

    afterEach(() => {
        setRandomSource(null);
        for (const engine of engines.splice(0)) {
            engine.dispose();
        }
    });

    function makeStage(): Stage {
        const engine = new NullEngine();
        engines.push(engine);
        const scene = new Scene(engine);
        scene.activeCamera = new FreeCamera('eye', new Vector3(0, 0, -10), scene);
        SpriteBatch['whiteTexture'](scene).getInternalTexture()!.isReady = true;
        const renderer = new BatchedRenderer('stage', scene);
        return {
            scene,
            renderer,
            run: (frames, seconds = FRAME) => {
                for (let i = 0; i < frames; i++) {
                    // As a render does; nodes read their world matrices again from there.
                    scene.incrementRenderId();
                    renderer.update(seconds);
                }
            },
        };
    }

    function makeSystem(scene: Scene, settings: Settings = {}): ParticleSystem {
        return new ParticleSystem({
            scene,
            looping: false,
            duration: 0.5,
            startLife: new ConstantValue(0.25),
            startSpeed: new ConstantValue(2),
            startSize: new ConstantValue(1),
            emissionOverTime: new ConstantValue(0),
            emissionBursts: [{time: 0, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1}],
            // All from one point along Z.
            shape: new ConeEmitter({radius: 0, angle: 0}),
            texture: null,
            ...settings,
        });
    }

    /** A root with the systems under a turned and scaled node, all in the stage's renderer. */
    function makeEffect({scene, renderer}: Stage, ...systems: ParticleSystem[]): TransformNode {
        const root = new TransformNode('effect', scene);
        const arm = new TransformNode('arm', scene);
        arm.parent = root;
        arm.position.set(0, 1, 0);
        arm.rotation.set(0.3, 0.8, 0);
        arm.scaling.set(1, 2, 1);
        systems.forEach((system, i) => {
            system.emitter.name = `layer ${i}`;
            system.emitter.parent = arm;
            system.emitter.position.set(i, 0, 0);
            system.emitter.rotation.set(0, 0.4, 0.2);
        });
        QuarksUtil.addToBatchRenderer(root, renderer);
        return root;
    }

    /** What every batch draws, a row of numbers per particle, or per vertex of a ribbon. */
    function drawn({renderer}: Stage): number[][] {
        const rows: number[][] = [];
        for (const batch of renderer.batches) {
            const read = batch as unknown as Record<string, Float32Array | undefined>;
            const ribbon = batch.settings.renderMode === RenderMode.Trail;
            const instances = ribbon ? undefined : instancesOf(batch);
            const sources: Array<[Float32Array | undefined, number]> = ribbon
                ? [
                      [read.positionBuffer, 3],
                      [read.colorBuffer, 4],
                      [read.sideWidthBuffer, 2],
                  ]
                : [
                      [instances?.offset, 3],
                      [instances?.size, 3],
                      [instances?.color, 4],
                      [instances?.velocity, 4],
                      [instances?.stretch, 9],
                      [instances?.rotation, batch.settings.renderMode === RenderMode.Mesh ? 4 : 1],
                  ];
            const count = ribbon
                ? batch.mesh.subMeshes.reduce((n, s) => n + s.verticesCount, 0)
                : batch.drawnInstances();
            for (let i = 0; i < count; i++) {
                rows.push(
                    sources.flatMap(([source, width]) =>
                        source === undefined
                            ? []
                            : [...source.subarray(i * width, (i + 1) * width)].map((n) => Math.round(n * 1e3) / 1e3 + 0)
                    )
                );
            }
        }
        return rows;
    }

    /** The world positions of what a stage draws, rounded, in order of x. */
    function places(at: Stage): number[][] {
        return drawn(at)
            .map((row) => row.slice(0, 3))
            .sort((a, b) => a[0] - b[0]);
    }

    const looks: Array<[string, Settings]> = [
        ['local billboards', {}],
        ['world billboards', {worldSpace: true}],
        ['local meshes', {renderMode: RenderMode.Mesh}],
        ['world meshes', {renderMode: RenderMode.Mesh, worldSpace: true}],
        [
            'world meshes aligned with the emitter',
            {renderMode: RenderMode.Mesh, worldSpace: true, renderAlignment: 'local'},
        ],
        ['stretched billboards', {renderMode: RenderMode.StretchedBillBoard}],
        [
            'world trails',
            {
                renderMode: RenderMode.Trail,
                worldSpace: true,
                rendererEmitterSettings: {startLength: new ConstantValue(5)},
            },
        ],
        ['local trails', {renderMode: RenderMode.Trail, rendererEmitterSettings: {startLength: new ConstantValue(5)}}],
        [
            'pinned swept trails',
            {
                renderMode: RenderMode.Trail,
                worldSpace: true,
                rendererEmitterSettings: {
                    startLength: new ConstantValue(5),
                    followLocalOrigin: true,
                    sideAxis: new CoreVector3(1, 0, 0),
                },
            },
        ],
        ['a shape scaled alone', {scalingMode: 'shape'}],
        ['its own scale alone', {scalingMode: 'local'}],
    ];

    const course: Settings = {
        seed: 7,
        startDelay: new ConstantValue(0.1),
        startLife: new IntervalValue(0.1, 0.3),
        startSpeed: new IntervalValue(1, 3),
        shape: new ConeEmitter({radius: 0.5}),
        emissionOverTime: new IntervalValue(20, 60),
        emissionOverDistance: new ConstantValue(3),
        emissionBursts: [{time: 0.1, count: new IntervalValue(2, 5), cycle: 2, interval: 0.05, probability: 0.8}],
    };

    /** Does something to the root of a play before the frame `frame`. */
    type Direction = (root: TransformNode, frame: number) => void;

    /** Plays the effect of `systems` in a stage of its own, by `play`, moving along; what each frame draws. */
    function film(
        systems: (scene: Scene) => ParticleSystem[],
        play: (effect: TransformNode, at: Stage) => {root: TransformNode; over(): boolean},
        longFrames: boolean,
        direct?: Direction
    ): string[][] {
        const at = makeStage();
        const {root, over} = play(makeEffect(at, ...systems(at.scene)), at);
        const frames: string[][] = [];
        for (let i = 0; i < 200 && !over(); i++) {
            root.position.x += 0.05;
            root.rotation.y += 0.02;
            direct?.(root, i);
            at.run(1, longFrames && i % 3 === 2 ? 3 * FRAME : FRAME);
            frames.push(drawn(at).map((row) => row.join(' ')));
        }
        return frames;
    }

    const placement: EffectPlacement = {position: new Vector3(3, 0, 1), rotation: new Vector3(0, 0.5, 0)};

    /**
     * One play of a shared effect against a copy of its own, to the frame each is finished in.
     * With `longFrames` every third frame takes several steps.
     */
    function expectSame(
        systems: (scene: Scene) => ParticleSystem[],
        longFrames: boolean,
        direct?: Direction
    ): string[][] {
        const asCopy = (effect: TransformNode, at: Stage) => {
            const pool = new EffectPool(effect, {renderer: at.renderer});
            effect.setEnabled(false);
            const root = pool.acquire(placement)!;
            return {root, over: () => pool.activeCount === 0};
        };
        const asPlay = (effect: TransformNode) => {
            const play = new SharedEffect(effect).play(placement);
            return {root: play.root, over: () => play.isFinished};
        };
        const copied = film(systems, asCopy, longFrames, direct);
        const shared = film(systems, asPlay, longFrames, direct);
        expect(copied.length).toBeGreaterThan(20);
        expect(copied.some((rows) => rows.length > 5)).toBe(true);
        // The first row that differs alone: Jest takes minutes to diff two whole films.
        for (let i = 0; i < copied.length; i++) {
            const row = copied[i].findIndex((drawnRow, r) => drawnRow !== shared[i]?.[r]);
            expect({frame: i, row, drawn: shared[i]?.[row]}).toEqual({frame: i, row: -1, drawn: undefined});
            expect(shared[i]).toHaveLength(copied[i].length);
        }
        expect(shared).toHaveLength(copied.length);
        return shared;
    }

    it.each(looks)('draws one play of %s as a copy of its own does, frame by frame', (_name, settings) => {
        expectSame((scene) => {
            const system = makeSystem(scene, {...course, ...settings});
            system.addBehavior(new InheritVelocity(new ConstantValue(0.5), 'initial'));
            return [system];
        }, true);
    });

    it.each(
        (['hierarchy', 'local', 'shape'] as const).flatMap((scalingMode) =>
            [false, true].map((worldSpace) => [scalingMode, worldSpace ? 'world' : 'local', worldSpace] as const)
        )
    )('mirrors the meshes of a play as a copy placed there does (%s, %s space)', (scalingMode, _name, worldSpace) => {
        const turning = (): ParticleSystem =>
            spark({
                renderMode: RenderMode.Mesh,
                renderAlignment: 'local',
                scalingMode,
                worldSpace,
                startRotation: new EulerGenerator(
                    new ConstantValue(0.3),
                    new ConstantValue(0.6),
                    new ConstantValue(0.9),
                    'YXZ'
                ),
            });
        const places: EffectPlacement[] = [
            {position: new Vector3(-6, 0, 0), scaling: new Vector3(-1, 1, 1)},
            {position: new Vector3(0, 0, 0)},
            {position: new Vector3(6, 0, 0), scaling: new Vector3(1.5, 1.5, -1.5), rotation: new Vector3(0.4, 1, 0)},
        ];
        const effect = makeEffect(stage, turning());
        effect.getChildTransformNodes(false).find((node) => node.name === 'layer 0')!.scaling.y = -1;
        const pool = new EffectPool(effect, {renderer: stage.renderer});
        for (const placement of places) pool.acquire(placement);
        effect.setEnabled(false);
        stage.run(4);
        const byPlace = (): number[][] => drawn(stage).sort((a, b) => a[0] - b[0]);
        const copied = byPlace();
        expect(copied).toHaveLength(3);
        pool.dispose();
        effect.setEnabled(true);
        const shared = new SharedEffect(effect);
        for (const placement of places) shared.play(placement);
        stage.run(4);
        expect(byPlace()).toEqual(copied);
    });

    const kin: Array<[string, Settings, boolean]> = [
        ['local space', {}, false],
        ['world space', {worldSpace: true}, false],
        ['local space, dying with their parents', {}, true],
    ];

    /** A parent with a Birth sub emitter that has a Death one. */
    const ofKin =
        (space: Settings, dieWithParent: boolean, perUnit = 0) =>
        (scene: Scene): ParticleSystem[] => {
            const family = {
                ...course,
                ...space,
                startDelay: new ConstantValue(0.05),
                duration: 0.3,
                emissionOverTime: new IntervalValue(10, 20),
                emissionOverDistance: new ConstantValue(perUnit),
            };
            const [parent, child, spark] = [0, 1, 2].map((i) =>
                makeSystem(scene, {...family, seed: 3 + i, renderOrder: i})
            );
            parent.addBehavior(
                new EmitSubParticleSystem(parent, true, child.emitter, SubParticleEmitMode.Birth, 1, [], dieWithParent)
            );
            child.addBehavior(new EmitSubParticleSystem(child, false, spark.emitter, SubParticleEmitMode.Death));
            return [parent, child, spark];
        };

    it.each(kin)('draws sub emitters of sub emitters as a copy does (%s)', (_name, space, dieWithParent) => {
        // In a long frame a copy starts sub emissions from where its emitter is at the end of it,
        // a play from where it is at each step.
        expectSame(ofKin(space, dieWithParent), false);
    });

    /** Systems with nothing random, so that plays can be told apart by where they are. */
    function spark(settings: Settings = {}): ParticleSystem {
        return makeSystem(stage.scene, settings);
    }

    function share(...systems: ParticleSystem[]): SharedEffect {
        const root = new TransformNode('effect', stage.scene);
        for (const system of systems) {
            system.emitter.parent = root;
        }
        QuarksUtil.addToBatchRenderer(root, stage.renderer);
        return new SharedEffect(root);
    }

    const at = (x: number): EffectPlacement => ({position: new Vector3(x, 0, 0)});

    it.each([
        ['local', false],
        ['world', true],
    ])('plays it in many places at once, each from its own beginning (%s space)', (_name, worldSpace) => {
        const system = spark({worldSpace});
        const shared = share(system);
        shared.play(at(0));
        stage.run(6);
        shared.play(at(10));
        stage.run(3);
        shared.play(at(20));
        stage.run(3);
        expect(shared.activeCount).toBe(3);
        expect(stage.renderer.batches).toHaveLength(1);
        const [first, second, third] = places(stage);
        expect(first[0]).toBeCloseTo(0);
        expect(second[0]).toBeCloseTo(10);
        expect(third[0]).toBeCloseTo(20);
        // They go along Z at 2 a second.
        expect(first[2] - second[2]).toBeCloseTo((2 * 6) / 60);
        expect(second[2] - third[2]).toBeCloseTo((2 * 3) / 60);
    });

    it('turns, scales and moves each play with its own node', () => {
        const parent = new TransformNode('carrier', stage.scene);
        const shared = share(
            spark({startSpeed: new ConstantValue(0), startLife: new ConstantValue(1), scalingMode: 'hierarchy'})
        );
        const still = shared.play(at(0));
        const scaled = shared.play({position: new Vector3(5, 0, 0), scaling: new Vector3(3, 3, 3)});
        const carried = shared.play({parent, rotationQuaternion: Quaternion.RotationAxis(Vector3.Up(), 1)});
        parent.position.set(10, 0, 0);
        stage.run(2);
        expect(places(stage).map((row) => row[0])).toEqual([0, 5, 10]);
        expect(
            drawn(stage)
                .map((row) => row[3])
                .sort()
        ).toEqual([1, 1, 3]);
        still.root.position.y = 2;
        parent.position.x = 12;
        stage.run(1);
        expect(places(stage)).toEqual([
            [0, 2, 0],
            [5, 0, 0],
            [12, 0, 0],
        ]);
        expect(scaled.root.scaling.x).toBe(3);
        expect(carried.root.parent).toBe(parent);
    });

    it('emits the same for each play of a seeded system, whatever else plays', () => {
        const shared = share(spark({...course, emissionOverDistance: new ConstantValue(0)}), spark({seed: 9}));
        const films = [0, 1, 2].map(() => [] as string[][]);
        const plays: EffectPlay[] = [];
        for (let i = 0; i < 40; i++) {
            if (i % 5 === 0 && plays.length < films.length) {
                plays.push(shared.play(at(plays.length * 10)));
            }
            stage.run(1);
            plays.forEach((play, p) => films[p].push(aliveIn(play)));
        }
        expect(films[0].some((particles) => particles.length > 5)).toBe(true);
        expect(films[1]).toEqual(films[0].slice(0, 35));
        expect(films[2]).toEqual(films[0].slice(0, 30));
    });

    /** The particles `play` has alive, a line of text for each, in an order that hangs on nothing else. */
    function aliveIn(play: EffectPlay): string[] {
        const particles: string[] = [];
        play.forEachParticle(({position, velocity, startSize, life, age}) =>
            particles.push(
                [...position.toArray([]), ...velocity.toArray([]), startSize.x, life, age]
                    .map((n) => (n + 1e-9).toFixed(3))
                    .join()
            )
        );
        return particles.sort();
    }

    it.each([
        ['from where it was placed', true, 0, [1, 2, 3, 4]],
        ['from where the first update finds it, with no placement', false, 0, []],
        ['from the end of its start delay', true, 0.05, []],
    ])('trails emission over distance %s', (_name, placed, delay, trail) => {
        const system = makeSystem(stage.scene, {
            worldSpace: true,
            startDelay: new ConstantValue(delay),
            startSpeed: new ConstantValue(0),
            startLife: new ConstantValue(5),
            emissionBursts: [],
            emissionOverDistance: new ConstantValue(1),
        });
        const root = new TransformNode('trail', stage.scene);
        system.emitter.parent = root;
        QuarksUtil.addToBatchRenderer(root, stage.renderer);
        const shared = new SharedEffect(root);
        const play = placed ? shared.play({position: new Vector3(0, 0, 0)}) : shared.play();
        play.root.position.x = 4;
        stage.run(1, 2 * FRAME);
        const xs = (): number[] => places(stage).map(([x]) => x);
        expect(xs()).toEqual(trail);
        stage.run(8);
        play.root.position.x = 6;
        stage.run(1);
        expect(xs()).toEqual([...trail, 5, 6]);
    });

    it('counts the way from where the node it is placed on was put in the same frame', () => {
        const system = spark({worldSpace: true, emissionBursts: [], emissionOverDistance: new ConstantValue(1)});
        const shared = share(system);
        const world = new TransformNode('world', stage.scene);
        const muzzle = new TransformNode('muzzle', stage.scene);
        muzzle.parent = world;
        stage.run(2);
        muzzle.computeWorldMatrix(true);
        world.position.x = 50;
        const play = shared.play({parent: muzzle});
        stage.run(1);
        expect(aliveIn(play)).toEqual([]);
        world.position.x = 53;
        stage.run(1);
        expect(aliveIn(play)).toHaveLength(3);
    });

    it('gives what is born in the first frame the velocity it was moved with', () => {
        const system = spark({worldSpace: true, startSpeed: new ConstantValue(0)});
        system.addBehavior(new InheritVelocity(new ConstantValue(1), 'initial'));
        const play = share(system).play(at(0));
        play.root.position.x += 1;
        stage.run(1);
        play.forEachParticle(({velocity}) => expect(velocity.x).toBeCloseTo(1 / FRAME, 3));
        expect(play.root.position.x).toBe(1);
        expect(system.particleNum).toBe(1);
    });

    /**
     * Disables the play, moves it off and enables it: it stands still from frame 12 to 20. Then its
     * parent and it once more, and at last both at once between two frames.
     */
    const switching: Direction = (root, frame) => {
        const far = (): void => {
            root.position.y += 5;
            root.rotation.x += 0.4;
        };
        if (frame === 12) {
            root.setEnabled(false);
        } else if (frame === 15) {
            far();
        } else if (frame === 20) {
            root.setEnabled(true);
        } else if (frame === 23) {
            const room = new TransformNode('room', root.getScene());
            room.setEnabled(false);
            root.parent = room;
        } else if (frame === 26) {
            (root.parent as TransformNode).setEnabled(true);
        } else if (frame === 29) {
            root.setEnabled(false);
            far();
            root.setEnabled(true);
        }
    };

    it.each(looks)('has a play of %s stand still while disabled as a copy does, frame by frame', (_name, settings) => {
        const frames = expectSame(
            (scene) => {
                const system = makeSystem(scene, {...course, ...settings});
                system.addBehavior(new InheritVelocity(new ConstantValue(0.5), 'initial'));
                return [system];
            },
            true,
            switching
        );
        // A batch of trails with none to draw is left with one vertex.
        const shown = frames.slice(0, 30).map((rows) => rows.length > 1);
        const stood = (frame: number): boolean => (frame >= 12 && frame < 20) || (frame >= 23 && frame < 26);
        expect(shown.slice(10)).toEqual(shown.slice(10).map((_, i) => !stood(i + 10)));
    });

    it.each(kin)('has sub emitters of sub emitters stand still as a copy does (%s)', (_name, space, dieWithParent) => {
        expectSame(ofKin(space, dieWithParent), false, switching);
        // Nor do they owe anything to the way they were carried meanwhile.
        expectSame(ofKin(space, dieWithParent, 1), false, switching);
    });

    const loop: Settings = {...course, looping: true, prewarm: true, startDelay: new ConstantValue(0.2)};

    it.each<[string, Settings]>([
        ['prewarmed', loop],
        ['delayed', {...course, startDelay: new ConstantValue(0.2)}],
    ])('has a %s play begin once its node is enabled, as a copy does', (_name, settings) => {
        const frames = expectSame(
            (scene) => [makeSystem(scene, settings)],
            false,
            (root, frame) => {
                if (frame === 0) root.setEnabled(false);
                if (frame === 9) root.setEnabled(true);
            }
        );
        const first = frames.findIndex((rows) => rows.length > 0);
        expect(first).toBeGreaterThanOrEqual(9);
        // A prewarmed one waits for nothing more.
        expect(first === 9).toBe(settings.prewarm === true);
    });

    it.each(looks)('prewarms a play of %s as a copy of its own is, frame by frame', (_name, settings) => {
        expectSame((scene) => [makeSystem(scene, {...loop, ...settings})], false);
    });

    it('prewarms the end of a cycle, as a copy does', () => {
        const [time, burst] = [0.2, loop.emissionBursts![0]];
        expectSame((scene) => [makeSystem(scene, {...loop, prewarmTime: time, emissionBursts: [burst]})], true);
    });

    it('prewarms a play among others as one alone', () => {
        const shared = share(spark({...loop, emissionOverDistance: new ConstantValue(0)}));
        const films = [0, 1].map(() => [] as string[][]);
        const plays: EffectPlay[] = [];
        for (let i = 0; i < 60; i++) {
            if (i === 0 || i === 20) {
                plays.push(shared.play(at(plays.length * 10)));
            }
            stage.run(1);
            plays.forEach((play, p) => films[p].push(aliveIn(play)));
        }
        expect(films[0][0].length).toBeGreaterThan(2);
        expect(films[1]).toEqual(films[0].slice(0, 40));
    });

    it.each<[string, (system: ParticleSystem) => void]>([
        [
            'fields that scroll',
            (system) => {
                const one = new ConstantValue(1);
                system.addBehavior(new Noise(one, one, one, new ConstantValue(0), one));
                const [scale, speed] = [new CoreVector3(1, 1, 1), new CoreVector3(3, 3, 3)];
                system.addBehavior(new TurbulenceField(scale, 1, new CoreVector3(2, 2, 2), speed));
            },
        ],
        [
            'sub emitters',
            (system) => {
                const child = spark({looping: true, emissionOverTime: new ConstantValue(30)});
                child.emitter.parent = system.emitter;
                system.addBehavior(new EmitSubParticleSystem(system, false, child.emitter, SubParticleEmitMode.Birth));
            },
        ],
    ])('leaves the other plays as they are while it prewarms one (%s)', (_name, add) => {
        const filmOf = (others: boolean): string[][] => {
            stage = makeStage();
            const system = spark({
                looping: true,
                prewarm: true,
                seed: 3,
                emissionOverTime: new ConstantValue(20),
                startLife: new ConstantValue(0.6),
            });
            add(system);
            const shared = share(system);
            const play = shared.play(at(0));
            return Array.from({length: 40}, (_, i) => {
                if (others && i % 10 === 7) {
                    shared.play(at(i));
                }
                stage.run(1);
                return aliveIn(play);
            });
        };
        const alone = filmOf(false);
        expect(alone[0].length).toBeGreaterThan(5);
        expect(filmOf(true)).toEqual(alone);
    });

    describe('the behaviors changed as a play is prewarmed', () => {
        /** Has one play run, changes the behaviors and starts another at once, or none. */
        const change = (
            make: () => Behavior[],
            edit: (system: ParticleSystem) => void,
            another: boolean,
            settings: Settings = {}
        ) => {
            stage = makeStage();
            const system = spark({
                looping: true,
                prewarm: true,
                seed: 3,
                startSpeed: new ConstantValue(0),
                startLife: new ConstantValue(100),
                ...settings,
            });
            for (const behavior of make()) system.addBehavior(behavior);
            const shared = share(system);
            const first = shared.play(at(0));
            stage.run(10);
            edit(system);
            if (another) shared.play(at(5));
            stage.run(10);
            return system.particles.slice(0, system.particleNum).filter(({play}) => (play as unknown) === first);
        };
        const one = new ConstantValue(1);
        const noise = () => [new Noise(one, new ConstantValue(2), one, one)];
        const copies = (system: ParticleSystem) => (system.behaviors = system.behaviors.map((each) => each.clone()));
        const place = ({position}: Particle) => [position.x, position.y, position.z];

        it('go on moving the particles of the others where they were', () => {
            const alone = change(noise, copies, false).map(place);
            expect(alone.length).toBeGreaterThan(0);
            expect(alone).not.toEqual(change(noise, (system) => (system.behaviors = []), false).map(place));
            expect(change(noise, copies, true).map(place)).toEqual(alone);
        });

        it('also by a listener while it is', () => {
            const alone = change(noise, copies, false).map(place);
            let edits = 0;
            const listening = change(
                noise,
                (system) => {
                    // A short one of the new play's dies in the middle of its warm-up.
                    system.startLife = new ConstantValue(0.1);
                    system.addEventListener('particleDied', () => {
                        if (edits++ === 0) copies(system);
                    });
                },
                true
            );
            expect(edits).toBeGreaterThan(0);
            expect(listening.map(place)).toEqual(alone);
        });

        it('leave the particles of the others what they had rolled', () => {
            const rolling = () => [
                new SizeOverLife(new IntervalValue(1, 2) as never),
                new RotationOverLife(new IntervalValue(1, 9)),
            ];
            const rolls = ({size, angularVelocity}: SpriteParticle) => [size.x, angularVelocity];
            const read = (edit: (system: ParticleSystem) => void, another: boolean) =>
                (change(rolling, edit, another, {emissionOverTime: new ConstantValue(60)}) as SpriteParticle[]).map(
                    rolls
                );
            const unedited = read(() => {}, false);
            const first = (system: ParticleSystem) =>
                (system.behaviors = [new SpeedOverLife(new IntervalValue(1, 3) as never), ...system.behaviors]);
            // Those born before the change; the ones after it roll one number more each.
            const old = unedited.slice(0, 35);
            expect(new Set(old.flat()).size).toBe(70);
            expect(read(first, false).slice(0, 35)).toEqual(old);
            expect(read(first, true).slice(0, 35)).toEqual(old);
            // By a listener in the middle of the new play's warm-up, whose first ones live for a moment.
            let edits = 0;
            const listening = (system: ParticleSystem) => {
                system.startLife = new ConstantValue(0.1);
                system.addEventListener('particleDied', () => {
                    if (edits++ === 0) first(system);
                });
            };
            expect(read(listening, true).slice(0, 35)).toEqual(old);
            expect(edits).toBeGreaterThan(0);
        });

        it('by its shape, as the last of the warm-up are born, leave those what they rolled', () => {
            /** A range that keeps account of what it rolled. */
            class Range extends IntervalValue {
                readonly rolled = new Map<number[], number>();
                override startGen(memory: number[]): void {
                    super.startGen(memory);
                    this.rolled.set(memory, 1 + 2 * memory[memory.length - 1]);
                }
            }
            /** Has the size turn random as the particle `last` of the second play is born. */
            const born = (last: number) => {
                stage = makeStage();
                const [sizes, speeds] = [new Range(1, 3), new Range(1, 3)];
                const size = new SizeOverLife(new ConstantValue(1) as never);
                let left = Infinity;
                class Changing extends PointEmitter {
                    override initialize(particle: Particle): void {
                        super.initialize(particle);
                        if (--left === 0) size.size = sizes as never;
                    }
                }
                const system = spark({
                    looping: true,
                    prewarm: true,
                    prewarmTime: 0.1,
                    startLife: new ConstantValue(100),
                    emissionOverTime: new ConstantValue(120),
                    shape: new Changing(),
                });
                system.behaviors = [size, new SpeedOverLife(speeds as never)];
                const shared = share(system);
                shared.play(at(0));
                stage.run(1);
                const {particleNum} = system;
                left = last;
                shared.play(at(5));
                stage.run(1);
                system.emitParticles(1);
                stage.run(1);
                const alive = system.particles.slice(0, system.particleNum);
                const wrong = alive.filter(({size: {x}, speedModifier, memory}) => {
                    const own = sizes.rolled.get(memory) ?? 2;
                    return (
                        Math.abs(speedModifier - speeds.rolled.get(memory)!) > 1e-5 ||
                        (last < Infinity && Math.abs(x - own) > 1e-5)
                    );
                });
                expect({last, wrong: wrong.length}).toEqual({last, wrong: 0});
                return alive.length - particleNum;
            };
            const count = born(Infinity);
            expect(count).toBeGreaterThan(12);
            for (let last = 1; last <= 14; last++) born(last);
        });

        it.each([false, true])('leave no turn to the particles once none turns them, another play: %s', (another) => {
            const turning = () => [new RotationOverLife(new ConstantValue(5))];
            const [particle] = change(turning, (system) => (system.behaviors = []), another);
            expect((particle as SpriteParticle).angularVelocity).toBe(0);
        });
    });

    it('drops a system disposed while it prewarms a play, with the particles of all of them', () => {
        const system = spark({looping: true, prewarm: true, startLife: new ConstantValue(0.1)});
        const shared = share(system);
        const first = shared.play(at(0));
        stage.run(1);
        shared.play(at(5));
        system.addEventListener('particleDied', () => system.dispose());
        stage.run(1);
        expect(system.isDisposed).toBe(true);
        expect(system.particleNum).toBe(0);
        expect(aliveIn(first)).toEqual([]);
        expect(shared.activeCount).toBe(0);
    });

    it('finishes a play though a system of it is disposed before the first step', () => {
        const [gone, left] = [spark({looping: true}), spark({renderOrder: 1})];
        const play = share(gone, left).play();
        gone.dispose();
        stage.run(1);
        expect(play.isFinished).toBe(false);
        stage.run(20);
        expect(play.isFinished).toBe(true);
    });

    it('starts a play given no placement where its node is by its first step, as a copy does', () => {
        const trails = [true, false].map((asCopy) => {
            const at = makeStage();
            const effect = makeEffect(
                at,
                makeSystem(at.scene, {
                    worldSpace: true,
                    startSpeed: new ConstantValue(0),
                    startLife: new ConstantValue(1),
                    emissionBursts: [],
                    emissionOverDistance: new ConstantValue(10),
                })
            );
            const root = asCopy
                ? new EffectPool(effect, {renderer: at.renderer}).acquire()!
                : new SharedEffect(effect).play().root;
            effect.setEnabled(false);
            root.position.x = 4;
            for (let i = 0; i < 4; i++) {
                root.position.x += 0.5;
                // The first step comes in the frame it is placed in, before a render.
                if (i === 0) {
                    at.renderer.update(FRAME);
                } else {
                    at.run(1);
                }
            }
            return places(at);
        });
        expect(trails[0].length).toBeGreaterThan(10);
        expect(trails[1]).toEqual(trails[0]);
    });

    it('finishes each play with its own last particle and parks the effect after the last', () => {
        const system = spark();
        const shared = share(system);
        const root = system.emitter.parent as TransformNode;
        const over: number[] = [];
        const first = shared.play(at(0));
        first.onFinishedObservable.add(() => over.push(1));
        expect(root.isEnabled()).toBe(false);
        stage.run(8);
        expect(root.isEnabled()).toBe(true);
        const second = shared.play(at(10));
        second.onFinishedObservable.add(() => over.push(2));
        stage.run(9);
        expect(over).toEqual([1]);
        expect([first.isFinished, second.isFinished]).toEqual([true, false]);
        expect(system.isFinished()).toBe(false);
        stage.run(8);
        expect(over).toEqual([1, 2]);
        expect(shared.activeCount).toBe(0);
        expect(root.isEnabled()).toBe(false);
        // A later play stands on the nodes of an earlier one, and starts where it is told to.
        const third = shared.play();
        expect([first.root, second.root]).toContain(third.root);
        stage.run(1);
        expect(places(stage)[0][0]).toBe(0);
    });

    it('waits out the start delay of each system from the start of the play', () => {
        const shared = share(spark({startDelay: new ConstantValue(0.1)}));
        shared.play();
        const counts: number[] = [];
        for (let i = 0; i < 8; i++) {
            stage.run(1);
            counts.push(drawn(stage).length);
        }
        expect(counts).toEqual([0, 0, 0, 0, 0, 0, 1, 1]);
    });

    it('loops a looping effect until it is stopped, and lets its particles live out', () => {
        const system = spark({looping: true, duration: 0.1, startLife: new ConstantValue(0.05)});
        const shared = share(system);
        const kept = shared.play(at(0));
        const stopped = shared.play(at(10));
        stage.run(30);
        expect(shared.activeCount).toBe(2);
        stopped.stop();
        stage.run(4);
        expect(stopped.isFinished).toBe(true);
        let seen = 0;
        for (let i = 0; i < 12; i++) {
            stage.run(1);
            seen += places(stage).length;
            expect(places(stage).every(([x]) => x === 0)).toBe(true);
        }
        expect(seen).toBeGreaterThan(0);
        expect(kept.isFinished).toBe(false);
    });

    it('clears the particles of one play, of the systems asked for', () => {
        const local = spark({startLife: new ConstantValue(1)});
        const world = spark({startLife: new ConstantValue(1), worldSpace: true, renderOrder: 1});
        const shared = share(local, world);
        const play = shared.play(at(0));
        shared.play(at(10));
        stage.run(2);
        play.stop();
        play.clear((system) => !system.worldSpace);
        expect([local.particleNum, world.particleNum]).toEqual([1, 2]);
        stage.run(1);
        expect(play.isFinished).toBe(false);
        play.clear();
        stage.run(1);
        expect(play.isFinished).toBe(true);
        expect(places(stage).map(([x]) => x)).toEqual([10, 10]);
        // Over, it asks nothing of the effect any more.
        play.clear();
        play.stop();
        expect([local.particleNum, world.particleNum]).toEqual([1, 1]);
    });

    it('visits the particles of one play, those its sub emitters gave it too', () => {
        const parent = spark({
            emissionBursts: [{time: 0, count: new ConstantValue(2), cycle: 1, interval: 0, probability: 1}],
        });
        const child = spark();
        parent.addBehavior(new EmitSubParticleSystem(parent, false, child.emitter, SubParticleEmitMode.Birth));
        const shared = share(parent, child);
        const plays = [shared.play(at(0)), shared.play(at(50))];
        const seen = (play: EffectPlay): Array<[ParticleSystem, number]> => {
            const found: Array<[ParticleSystem, number]> = [];
            play.forEachParticle((particle, system) => found.push([system, particle.parentMatrix!.elements[12]]));
            return found;
        };
        expect(seen(plays[0])).toEqual([]);
        stage.run(3);
        for (const [i, play] of plays.entries()) {
            const found = seen(play);
            expect(found.map(([system]) => system)).toEqual([parent, parent, child, child]);
            expect(found.every(([, x]) => Math.round(x) === i * 50)).toBe(true);
        }
        stage.run(60);
        expect(plays.flatMap(seen)).toEqual([]);
    });

    it('clears after the update when asked from inside it', () => {
        const system = spark({
            startLife: new ConstantValue(1),
            emissionBursts: [
                {time: 0, count: new ConstantValue(4), cycle: 1, interval: 0, probability: 1},
                {time: 0.1, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1},
            ],
        });
        const shared = share(system, spark({startLife: new ConstantValue(0.05), renderOrder: 1}));
        const play = shared.play();
        const short = [...stage.renderer.systemToBatchIndex.keys()].find((s) => s !== system)! as ParticleSystem;
        short.addEventListener('particleDied', () => {
            play.stop();
            play.clear();
            expect(system.particleNum).toBe(4);
        });
        stage.run(5);
        expect(system.particleNum).toBe(0);
        expect(play.isFinished).toBe(true);
    });

    it('keeps the order of the particles left, a ring buffer that replaces the oldest included', () => {
        const system = spark({
            startLife: new ConstantValue(10),
            startSpeed: new ConstantValue(0),
            maxParticles: 3,
            ringBufferMode: 'pauseUntilReplaced',
            looping: true,
            duration: 1 / 60,
        });
        const shared = share(system);
        const first = shared.play(at(0));
        const second = shared.play(at(10));
        stage.run(8);
        // One ring for both.
        expect(system.particleNum).toBe(3);
        const ages = (): number[] => system.particles.slice(0, system.particleNum).map((particle) => particle.age);
        first.stop();
        first.clear();
        expect(ages()).toEqual([...ages()].sort((a, b) => b - a));
        stage.run(3);
        expect([first.isFinished, system.particleNum]).toEqual([true, 3]);
        second.stop();
        second.clear();
        stage.run(1);
        expect(shared.activeCount).toBe(0);
    });

    it('gives each play its full maxParticles', () => {
        const system = spark({
            maxParticles: 2,
            startLife: new ConstantValue(0.3),
            emissionBursts: [{time: 0, count: new ConstantValue(5), cycle: 1, interval: 0, probability: 1}],
        });
        const shared = share(system);
        shared.play(at(0));
        shared.play(at(10));
        stage.run(1);
        expect(places(stage).map(([x]) => x)).toEqual([0, 0, 10, 10]);
    });

    it('counts those born earlier in the same step against the maxParticles of their play', () => {
        const system = spark({
            maxParticles: 3,
            looping: true,
            startLife: new ConstantValue(5),
            emissionOverTime: new ConstantValue(60),
            emissionBursts: [{time: 0, count: new ConstantValue(5), cycle: 1, interval: 0, probability: 1}],
        });
        const shared = share(system);
        shared.play(at(0));
        shared.play(at(10));
        stage.run(5);
        expect(places(stage).map(([x]) => Math.round(x / 10))).toEqual([0, 0, 0, 1, 1, 1]);
    });

    it('has room again for a play whose particles a ring buffer took', () => {
        const smoke = spark({
            maxParticles: 3,
            startLife: new ConstantValue(5),
            emissionBursts: [],
            onlyUsedByOther: true,
        });
        const rocket = spark({
            looping: true,
            duration: 10,
            startLife: new ConstantValue(10),
            behaviors: [],
        });
        const burst = {time: 0, count: new ConstantValue(3), cycle: 50, interval: 0.05, probability: 1};
        smoke.emissionBursts = [burst];
        rocket.addBehavior(new EmitSubParticleSystem(rocket, false, smoke.emitter, SubParticleEmitMode.Frame));
        stage.renderer.addSystem(smoke);
        const shared = share(rocket);
        shared.play(at(0));
        stage.run(2);
        expect(smoke.particleNum).toBe(3);
        smoke.pause();
        stage.run(20);
        smoke.ringBufferMode = 'pauseUntilReplaced';
        stage.run(1, 0.0001);
        smoke.ringBufferMode = 'disabled';
        stage.run(20);
        expect(smoke.particleNum).toBe(6);
    });

    it.each(['resumed', 'prewarmed'])('draws a play that is %s between the steps, size and colour included', (how) => {
        const system = spark({
            looping: true,
            duration: 1,
            prewarm: how === 'prewarmed',
            worldSpace: true,
            startLife: new ConstantValue(1),
            startSpeed: new ConstantValue(0),
            emissionBursts: [{time: 0.5, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1}],
            behaviors: [
                new SizeOverLife(new PiecewiseBezier([[new Bezier(1, 2, 3, 4), 0]])),
                new ColorOverLife(
                    new Gradient([
                        [new Vector4(0, 0, 0, 1), 0],
                        [new Vector4(1, 1, 1, 1), 1],
                    ])
                ),
            ],
        });
        const shared = share(system);
        const play = shared.play(at(0));
        if (how === 'resumed') {
            stage.run(40);
            play.root.setEnabled(false);
            stage.run(2);
            play.root.setEnabled(true);
        }
        const look = (): number[] => {
            const {size, color} = instancesOf(stage.renderer.batches[0]);
            return [size[0], color[0]];
        };
        stage.run(1, FRAME / 5);
        const first = look();
        stage.run(1, FRAME / 5);
        const second = look();
        stage.run(1, FRAME / 5);
        const third = look();
        for (const k of [0, 1]) {
            expect(second[k]).toBeGreaterThan(first[k]);
            expect(third[k] - second[k]).toBeCloseTo(second[k] - first[k], 3);
        }
    });

    it('goes through the particles once a step to see what room the plays have, however many they are', () => {
        const system = spark({
            maxParticles: 2,
            looping: true,
            startLife: new ConstantValue(0.31),
            startSpeed: new ConstantValue(0),
            emissionOverTime: new ConstantValue(60),
            emissionBursts: [],
        });
        const shared = share(system);
        for (let i = 0; i < 20; i++) {
            shared.play(at(i));
        }
        stage.run(10);
        expect(system.particleNum).toBe(40);
        const asked = jest.spyOn(ParticleSpawner.prototype as unknown as {endsNext(row: number): boolean}, 'endsNext');
        stage.run(1);
        const times = asked.mock.calls.length;
        asked.mockRestore();
        expect(times).toBeGreaterThan(0);
        expect(times).toBeLessThanOrEqual(40);
    });

    it('has a birth take the place of a particle of its own play that dies in the same step', () => {
        const system = spark({
            maxParticles: 1,
            looping: true,
            startLife: new ConstantValue(0.31),
            startSpeed: new ConstantValue(0),
            emissionOverTime: new ConstantValue(1 / 0.31),
            emissionBursts: [],
        });
        const shared = share(system);
        shared.play(at(0));
        stage.run(7);
        shared.play(at(10));
        stage.run(20);
        for (let i = 0; i < 90; i++) {
            stage.run(1);
            expect(places(stage).map(([x]) => x)).toEqual([0, 10]);
        }
    });

    it('leaves a ring buffer the particles that stand at the end of their life when a play wakes', () => {
        const system = spark({
            duration: 100,
            maxParticles: 6,
            ringBufferMode: 'pauseUntilReplaced',
            startLife: new ConstantValue(0.1),
            emissionBursts: [{time: 0, count: new ConstantValue(3), cycle: 1, interval: 1, probability: 1}],
        });
        const died = jest.fn();
        system.addEventListener('particleDied', died);
        const shared = share(system);
        const room = new TransformNode('room', stage.scene);
        shared.play(at(0));
        shared.play({...at(10), parent: room});
        const counted = [30, 3, 2].map((frames, i) => {
            room.setEnabled(i !== 1);
            stage.run(frames);
            return system.particleNum;
        });
        expect(counted).toEqual([6, 3, 6]);
        expect(places(stage).map(([x]) => x)).toEqual([0, 0, 0, 10, 10, 10]);
        expect(died).not.toHaveBeenCalled();
    });

    it('has a particle of every play in every frame, where they follow one another', () => {
        for (const settings of [
            {emissionOverTime: new ConstantValue(1 / 0.3), emissionBursts: []},
            {duration: 0.3},
            {duration: 0.3, worldSpace: true},
        ]) {
            const stages = [makeStage(), makeStage()];
            const [shared, alone] = stages.map((stage) => {
                const system = makeSystem(stage.scene, {looping: true, startLife: new ConstantValue(0.3), ...settings});
                return {stage, system, shared: new SharedEffect(makeEffect(stage, system))};
            });
            // Started a few frames apart, none is held for the birth of another.
            const room = new TransformNode('room', shared.stage.scene);
            const plays = [0, 10, 20].map((x) => {
                const play = shared.shared.play({...at(x), parent: x === 10 ? room : null});
                shared.stage.run(4);
                return play;
            });
            alone.shared.play(at(0));
            alone.stage.run(12);
            stages.forEach((each) => each.run(20));
            for (let i = 0; i < 60; i++) {
                stages.forEach((each) => each.run(1));
                expect([shared.system.particleNum, alone.system.particleNum]).toEqual([3, 1]);
                const near = places(shared.stage).map(([x]) => Math.round(x / 10));
                expect(near).toEqual([0, 1, 2]);
            }
            // Off after any step of its life, the one it is held in too, it goes on from there.
            for (let i = 0; i < 40; i++) {
                room.setEnabled(false);
                shared.stage.run(3);
                expect(places(shared.stage).map(([x]) => Math.round(x / 10))).toEqual([0, 2]);
                room.setEnabled(true);
                shared.stage.run(1);
                expect(places(shared.stage).map(([x]) => Math.round(x / 10))).toEqual([0, 1, 2]);
            }
            plays[0].stop();
            shared.stage.run(20);
            expect(shared.system.particleNum).toBe(2);
            stages.forEach((each) => each.renderer.dispose());
        }
    });

    /** A slow parent that emits a child for as long as it lives, and one more where it dies. */
    function family(space: Settings): [ParticleSystem, ParticleSystem, ParticleSystem] {
        const child = spark({
            ...space,
            startSpeed: new ConstantValue(0),
            startLife: new ConstantValue(0.2),
            renderOrder: 1,
        });
        const last = spark({
            ...space,
            startSpeed: new ConstantValue(0),
            startLife: new ConstantValue(0.2),
            renderOrder: 2,
        });
        const parent = spark({...space, startSpeed: new ConstantValue(6)});
        parent.addBehavior(new EmitSubParticleSystem(parent, false, child.emitter, SubParticleEmitMode.Birth));
        parent.addBehavior(new EmitSubParticleSystem(parent, false, last.emitter, SubParticleEmitMode.Death));
        return [parent, child, last];
    }

    it.each([
        ['local', {}],
        ['world', {worldSpace: true}],
    ])('carries sub emitters to where each play is, and waits for them (%s space)', (_name, space) => {
        const [parent, child, last] = family(space);
        const shared = share(parent, child, last);
        const over: number[] = [];
        const plays = [0, 10].map((x) => shared.play({...at(x), rotation: new Vector3(0, Math.PI / 2, 0)}));
        plays.forEach((play, i) => play.onFinishedObservable.add(() => over.push(i)));
        stage.run(4);
        expect(child.particleNum).toBe(2);
        // Turned a quarter, the play sends its parent along X.
        for (const [x] of places(stage)) {
            expect(Math.min(Math.abs(x - 0.4), Math.abs(x - 10.4))).toBeLessThan(0.4001);
        }
        stage.run(13);
        expect(parent.particleNum).toBe(0);
        expect(last.particleNum).toBe(2);
        expect(places(stage).slice(-1)[0][0]).toBeCloseTo(11.5, 0);
        expect(over).toEqual([]);
        stage.run(14);
        expect(over.sort()).toEqual([0, 1]);
    });

    it('drops the sub emissions of a play it clears, and no other', () => {
        const [parent, child, last] = family({});
        child.emissionOverTime = new ConstantValue(60);
        const shared = share(parent, child, last);
        const play = shared.play(at(0));
        shared.play(at(10));
        stage.run(4);
        play.stop();
        play.clear();
        stage.run(1);
        expect(play.isFinished).toBe(true);
        stage.run(3);
        expect(places(stage).length).toBeGreaterThan(3);
        expect(places(stage).every(([x]) => x === 10)).toBe(true);
    });

    const zero = new ConstantValue(0);
    const one = new ConstantValue(1);
    const spaces: Array<[string, Settings]> = [
        ['local space', {scalingMode: 'hierarchy'}],
        ['world space', {scalingMode: 'hierarchy', worldSpace: true}],
        ['world space, its own scale', {scalingMode: 'local', worldSpace: true}],
    ];
    const byEmitter: Array<[string, () => Behavior]> = [
        ['a world force', () => new ForceOverLife(one, new ConstantValue(-20), zero, 'world')],
        ['a local force', () => new ForceOverLife(one, new ConstantValue(-20), zero, 'local')],
        ['gravity', () => new ForceOverLife(zero, new ConstantValue(-20), zero, 'world', false, false)],
        ['a wind', () => new ApplyForce(new CoreVector3(1, 0, 2), new ConstantValue(9), 'world')],
        ['a wind of its own', () => new ApplyForce(new CoreVector3(1, 0, 2), new ConstantValue(9), 'local', false)],
        ['a world velocity', () => new VelocityOverLife(one, one, zero, zero, zero, zero, 'world', one)],
        [
            'orbital velocity',
            () =>
                new VelocityOverLife(zero, one, zero, one, new ConstantValue(4), zero, 'local', one, {
                    x: 1,
                    y: 0,
                    z: 0,
                }),
        ],
        ['a local orbit', () => new OrbitOverLife(new ConstantValue(5), {x: 0, y: 1, z: 1}, 'local')],
        ['a world orbit', () => new OrbitOverLife(new ConstantValue(5), {x: 0, y: 1, z: 1}, 'world')],
        ['limits per axis', () => new LimitSpeedOverLife(new Vector3Function(one, one, one), 0.3, 'local')],
        ['world limits per axis', () => new LimitSpeedOverLife(new Vector3Function(one, one, one), 0.3, 'world')],
        [
            'a floor',
            () =>
                new ApplyCollision(undefined, 0.5, {
                    planes: [{position: {x: 0, y: 0, z: 0.3}, normal: {x: 0, y: 0.6, z: -0.8}}],
                }),
        ],
        ['velocity handed on', () => new InheritVelocity(one, 'current')],
        ['velocity handed on at birth', () => new InheritVelocity(one, 'initial')],
        // Alone it is a pass of its own, with an update for each particle.
        ['a behavior of another kind', () => new TowardsEmitter()],
    ];

    it.each(
        spaces.flatMap(([space, settings]) => byEmitter.map(([name, make]) => [name, space, settings, make] as const))
    )(
        'moves particles by %s as a copy for each play does, however turned and scaled (%s)',
        (_name, _space, settings, make) => {
            expectPlaysLikeCopies((scene) => {
                const system = makeSystem(scene, {emissionOverTime: new ConstantValue(20), ...settings});
                system.addBehavior(make());
                return [system];
            });
        }
    );

    /** Plays of a shared effect, one started while another runs, against as many copies. */
    function expectPlaysLikeCopies(systems: (scene: Scene) => ParticleSystem[]): void {
        const placements: EffectPlacement[] = [
            {position: new Vector3(0, 0, 0)},
            {position: new Vector3(5, 1, 0), rotation: new Vector3(0.4, 1, 0.2)},
            {position: new Vector3(-5, 0, 2), rotation: new Vector3(0, 2.5, 0), scaling: new Vector3(2, 2, 2)},
        ];
        const films = [true, false].map((asCopies) => {
            const at = makeStage();
            const effect = makeEffect(at, ...systems(at.scene));
            const pool = new EffectPool(effect, {renderer: at.renderer});
            const shared = asCopies ? undefined : new SharedEffect(effect);
            effect.setEnabled(false);
            const roots: TransformNode[] = [];
            const frames: number[][][] = [];
            for (let i = 0; i < 24; i++) {
                // Those placed in an earlier frame: a copy takes no notice of a move before its first update.
                roots.forEach((root, r) => (root.position.x += 0.02 * (r + 1)));
                // One after another, so that their particles are of different ages.
                if (i % 4 === 0 && roots.length < placements.length) {
                    const place = placements[roots.length];
                    roots.push(shared?.play(place).root ?? pool.acquire(place)!);
                }
                at.run(1);
                frames.push(drawn(at));
            }
            return frames;
        });
        const [copied, shared] = films;
        expect(copied[copied.length - 1].length).toBeGreaterThan(10);
        copied.forEach((rows, frame) => {
            // Copies draw in batches or an order of their own, so each row takes the one like it.
            const left = [...shared[frame]];
            const missing = rows.find((row) => {
                const like = left.findIndex((other) => other.every((n, c) => Math.abs(n - row[c]) < 3e-3));
                return like < 0 || left.splice(like, 1).length === 0;
            });
            expect({frame, missing, left: left.length}).toEqual({frame, missing: undefined, left: 0});
        });
    }

    const rising = (): PiecewiseBezier => new PiecewiseBezier([[new Bezier(0, 4 / 3, 8 / 3, 4), 0]]);
    const inOrder: Array<[string, () => EmitterShape]> = [
        ['a swept circle', () => new CircleEmitter({radius: 1, thickness: 0, mode: EmitterMode.Loop, speed: one})],
        [
            'an edge swept there and back, ever faster',
            () => new EdgeEmitter({radius: 1, mode: EmitterMode.PingPong, speed: rising()}),
        ],
        [
            'a grid filled cell by cell',
            () => new GridEmitter({width: 2, height: 2, column: 3, row: 3, sampling: GridSampling.Sequential}),
        ],
    ];

    const atRandomSpeed = (): EmitterShape =>
        new CircleEmitter({radius: 1, thickness: 0, mode: EmitterMode.Loop, speed: new IntervalValue(0.5, 3)});

    it.each([...inOrder, ['a circle swept at a random speed', atRandomSpeed] as const])(
        'goes through %s from its start for each play, as a copy does',
        (_name, make) => {
            expectPlaysLikeCopies((scene) => [
                makeSystem(scene, {
                    seed: 5,
                    startSpeed: zero,
                    startLife: one,
                    startDelay: new ConstantValue(0.05),
                    emissionOverTime: new ConstantValue(30),
                    shape: make(),
                }),
            ]);
        }
    );

    it('updates the shape itself too, for what no play emits and a subclass with an update of its own', () => {
        class Growing extends CircleEmitter {
            update(system: IParticleSystem, delta: number): void {
                super.update(system, delta);
                this.radius += delta;
            }
        }
        const shape = new Growing({radius: 1, thickness: 0, mode: EmitterMode.Loop, speed: one});
        const system = spark({startSpeed: zero, startLife: one, shape});
        share(system).play(at(0));
        stage.run(30);
        expect(shape.radius).toBeCloseTo(1.5);
        system.emitParticles(1);
        const {x, y} = system.particles[system.particleNum - 1].position;
        expect(Math.abs(Math.atan2(y, x))).toBeCloseTo(Math.PI);
    });

    it.each(inOrder)('goes through %s for the sub emissions of each play alike', (_name, make) => {
        const steady = {startSpeed: zero, startLife: new ConstantValue(0.2)};
        const child = spark({...steady, emissionOverTime: new ConstantValue(40), shape: make(), renderOrder: 1});
        const parent = spark({...steady, startDelay: new ConstantValue(0.1), emissionOverTime: new ConstantValue(8)});
        parent.addBehavior(new EmitSubParticleSystem(parent, false, child.emitter, SubParticleEmitMode.Birth));
        const shared = share(parent, child);
        const films = [0, 1].map(() => [] as string[][]);
        const plays: EffectPlay[] = [];
        for (let i = 0; i < 40; i++) {
            if (i === 0 || i === 9) {
                plays.push(shared.play(at(plays.length * 10)));
            }
            stage.run(1);
            plays.forEach((play, p) => films[p].push(aliveIn(play)));
        }
        expect(Math.max(...films[0].map((particles) => particles.length))).toBeGreaterThan(8);
        expect(films[1]).toEqual(films[0].slice(0, 31));
    });

    describe('goes over its particles', () => {
        /** Notes the scale it is told of for each particle, and how often a step asks where the emitter is. */
        class ByScale implements Behavior {
            type = 'ByScale';
            asked = 0;
            readonly seen = new Map<Particle, number>();
            private system?: IParticleSystem;
            initialize(_particle: Particle, system: IParticleSystem): void {
                this.system = system;
            }
            frameUpdate(): void {
                this.asked = 0;
                this.seen.clear();
            }
            followEmitter(): boolean {
                this.asked++;
                return true;
            }
            followsScaleOnly(): boolean {
                return true;
            }
            update(particle: Particle): void {
                this.seen.set(particle, this.system!.motionScale ?? 1);
            }
            toJSON() {
                return {type: this.type};
            }
            clone(): Behavior {
                return new ByScale();
            }
            reset(): void {}
        }

        /** The scale each play was updated with, and the passes its particles were updated in. */
        function passes(scales: number[], ...more: Behavior[]): {seen: number[]; asked: number} {
            stage = makeStage();
            const system = spark({
                worldSpace: true,
                scalingMode: 'hierarchy',
                startLife: one,
                emissionBursts: [{time: 0, count: new ConstantValue(3), cycle: 1, interval: 0, probability: 1}],
            });
            const byScale = new ByScale();
            system.addBehavior(byScale);
            more.forEach((behavior) => system.addBehavior(behavior));
            const shared = share(system);
            const plays = scales.map((scale, i) =>
                shared.play({
                    position: new Vector3(i * 4, 0, 0),
                    rotation: new Vector3(0, i, 0),
                    scaling: new Vector3(scale, scale, scale),
                })
            );
            stage.run(3);
            const seen = plays.map((play) => {
                const told = new Set<number>();
                play.forEachParticle((particle) => told.add(Math.round(byScale.seen.get(particle)! * 1e5) / 1e5));
                expect(told.size).toBe(1);
                return [...told][0];
            });
            expect(byScale.seen.size).toBe(3 * scales.length);
            return {seen, asked: byScale.asked};
        }

        it('once for all the plays of one scale, when a behavior goes by nothing but that', () => {
            const same = passes([1, 1, 1, 1]);
            expect(same.seen).toEqual([1, 1, 1, 1]);
            const two = passes([1, 2, 1, 2, 1]);
            expect(two.seen).toEqual([1, 2, 1, 2, 1]);
            const all = passes([1, 2, 3, 4, 5]);
            expect(all.seen).toEqual([1, 2, 3, 4, 5]);
            // Asked once whether it goes by it at all, and then for each pass.
            expect([same, two, all].map(({asked}) => asked)).toEqual([2, 3, 6]);
        });

        it('once for each play beside one that goes by the place', () => {
            // The two are of a kind and run in one step: each play is a pass for both.
            const {seen, asked} = passes([1, 2, 1], new TowardsEmitter());
            expect(seen).toEqual([1, 2, 1]);
            expect(asked).toBeGreaterThan(2);
        });

        it('with a particle that is of no play beside those of the latest', () => {
            const system = spark({worldSpace: true, scalingMode: 'hierarchy', startLife: one});
            const byScale = new ByScale();
            system.addBehavior(byScale);
            const shared = share(system);
            shared.play({position: new Vector3(0, 0, 0), scaling: new Vector3(2, 2, 2)});
            shared.play(at(5));
            system.emitParticles(1);
            stage.run(1);
            system.emitParticles(1);
            stage.run(1);
            // By hand, one of each play, by hand.
            const live = system.particles.slice(0, system.particleNum);
            expect(live.map((particle) => byScale.seen.get(particle))).toEqual([1, 2, 1, 1]);
        });

        it.each([
            ['one scale', [1, 1, 1]],
            ['two scales', [1, 2, 1]],
        ])('and is at the latest play after, with plays of %s', (_name, scales) => {
            const system = spark({worldSpace: true, scalingMode: 'hierarchy', startLife: one});
            const seen: number[][] = [];
            /** Goes by where it finds the emitter, as one that knows of no plays does. */
            class Looks extends ByScale {
                type = 'Looks';
                followEmitter(): boolean {
                    return false;
                }
                frameUpdate(): void {
                    super.frameUpdate();
                    seen.push([system.emitter.matrixWorld.elements[12], system.motionScale]);
                }
            }
            system.addBehavior(new ByScale());
            system.addBehavior(new Looks());
            const shared = share(system);
            scales.forEach((scale, i) =>
                shared.play({position: new Vector3(i * 5, 0, 0), scaling: new Vector3(scale, scale, scale)})
            );
            stage.run(2);
            expect(seen).toEqual([
                [10, 1],
                [10, 1],
            ]);
            system.emitParticles(1);
            expect(system.particles[system.particleNum - 1].position.x).toBeCloseTo(10, 5);
        });
    });

    it('puts one node into the scene for each play, whatever there is under the effect', () => {
        const effect = makeEffect(stage, spark({startLife: one}), spark({startLife: one, seed: 2}));
        const shared = new SharedEffect(effect);
        const before = stage.scene.transformNodes.length;
        const plays = [0, 1, 2].map((i) => shared.play(at(i * 5)));
        stage.run(1);
        expect(stage.scene.transformNodes.length).toBe(before + 3);
        expect(plays.every(({root}) => root.getChildren().length === 0)).toBe(true);
        // What is under it goes along all the same, a parent of the root's included.
        const [first] = places(stage);
        const carrier = new TransformNode('carrier', stage.scene);
        plays[0].root.parent = carrier;
        carrier.position.set(-20, 3, 0);
        stage.run(1);
        const [moved] = places(stage);
        // Less than the way it flies in one frame.
        expect(Math.abs(moved[0] - first[0] + 20)).toBeLessThan(0.1);
    });

    it('starts sub emissions where, and as fast as, their own play goes', () => {
        expectPlaysLikeCopies((scene) => {
            const ring = new CircleEmitter({radius: 1, thickness: 0, mode: EmitterMode.Burst});
            const child = makeSystem(scene, {
                scalingMode: 'shape',
                worldSpace: true,
                startSpeed: zero,
                emissionBursts: [{time: 0, count: new ConstantValue(4), cycle: 1, interval: 0, probability: 1}],
                shape: ring,
            });
            child.addBehavior(new InheritVelocity(one, 'initial'));
            const parent = makeSystem(scene, {emissionOverTime: new ConstantValue(20)});
            parent.addBehavior(new EmitSubParticleSystem(parent, false, child.emitter, SubParticleEmitMode.Birth));
            return [parent, child];
        });
    });

    it.each<[string, (parent: ParticleSystem, child: ParticleSystem) => void]>([
        ['have nothing to emit', (_parent, child) => (child.emissionBursts = [])],
        ['lose the system they emit into', (_parent, child) => child.dispose()],
        ['lose the system that runs them', (parent) => parent.dispose()],
    ])('finishes a play whose sub emissions %s', (_name, change) => {
        for (const mode of [SubParticleEmitMode.Birth, SubParticleEmitMode.Death]) {
            stage = makeStage();
            const child = spark({emissionBursts: [{...spark().emissionBursts[0], time: 0.4}], renderOrder: 1});
            const parent = spark({startLife: new ConstantValue(0.1), looping: true, emissionOverTime: one});
            parent.addBehavior(new EmitSubParticleSystem(parent, false, child.emitter, mode));
            const shared = share(parent, child);
            const play = shared.play();
            stage.run(8);
            change(parent, child);
            if (!parent.isDisposed) {
                play.stop();
            }
            stage.run(60);
            expect([play.isFinished, shared.activeCount]).toEqual([true, 0]);
            // A system that is gone keeps no later play either.
            const later = shared.play();
            later.stop();
            stage.run(60);
            expect(later.isFinished).toBe(true);
        }
    });

    it('ends a play whose node, or a parent of it, is disposed, whenever it is', () => {
        const parent = new TransformNode('figure', stage.scene);
        const system = spark({startLife: new ConstantValue(1)});
        const shared = share(system);
        const over: EffectPlay[] = [];
        const [carried, waiting, kept] = [{parent}, at(5), at(10)].map((place) => {
            const play = shared.play(place);
            play.onFinishedObservable.add((finished) => over.push(finished));
            return play;
        });
        waiting.root.dispose();
        stage.run(2);
        expect(over).toEqual([waiting]);
        parent.dispose();
        expect(system.particleNum).toBe(1);
        stage.run(1);
        expect(over).toEqual([waiting, carried]);
        expect(kept.isFinished).toBe(false);
        // Nodes that are gone are not stood on again.
        expect(shared.play().root.isDisposed()).toBe(false);
    });

    it('finishes a play at once when what leaves nothing of it is outside an update', () => {
        const system = spark({looping: true, startLife: one});
        const shared = share(system);
        const [cleared, disposed, unstarted, stopped] = [0, 1, 2, 3].map((x) => {
            if (x === 2) {
                stage.run(3);
            }
            return shared.play(at(x));
        });
        const over: EffectPlay[] = [];
        for (const play of [cleared, disposed, unstarted, stopped]) {
            play.onFinishedObservable.add((finished) => over.push(finished));
        }
        cleared.stop();
        expect(over).toEqual([]);
        cleared.clear();
        disposed.root.dispose();
        unstarted.stop();
        expect(over).toEqual([cleared, disposed, unstarted]);
        expect([shared.activeCount, system.particleNum]).toEqual([1, 0]);
        // As a tab does that lies hidden, with the renderer never updated: nothing piles up.
        const nodes = stage.scene.transformNodes.length;
        for (let i = 0; i < 5; i++) {
            const play = shared.play(at(i));
            play.stop();
            play.clear();
        }
        expect(stage.scene.transformNodes).toHaveLength(nodes);
    });

    it('gives everything back before it tells of the plays it drops, whatever a listener does', () => {
        const system = spark({looping: true});
        const shared = share(system);
        const plays = [0, 1, 2].map((x) => shared.play(at(x)));
        const told: number[] = [];
        plays.forEach((play, i) =>
            play.onFinishedObservable.add(() => {
                told.push(i);
                shared.play(at(5));
            })
        );
        stage.run(3);
        expect(() => shared.dispose()).toThrow('disposed');
        expect(told).toEqual([0, 1, 2]);
        expect(plays.map((play) => play.isFinished)).toEqual([true, true, true]);
        const effect = stage.scene.getTransformNodeByName('effect')!;
        expect([system._isShared, system.particleNum, effect.isEnabled()]).toEqual([false, 0, true]);
        expect(() => shared.dispose()).not.toThrow();
    });

    it('runs what waited for the end of an update once, though a listener throws', () => {
        const long = spark({looping: true});
        const short = spark({startLife: new ConstantValue(0.05), renderOrder: 1});
        const shared = share(long, short);
        const play = shared.play();
        play.onFinishedObservable.add(() => shared.play());
        short.addEventListener('particleDied', () => {
            play.stop();
            play.clear();
            shared.dispose();
        });
        expect(() => stage.run(10)).toThrow('disposed');
        expect(long._isShared).toBe(false);
        expect(() => stage.run(10)).not.toThrow();
    });

    it('stands no play on a node disposed since its last one', () => {
        const system = spark({startLife: new ConstantValue(0.05)});
        const shared = share(system);
        shared.play(at(3)).onFinishedObservable.add((play) => play.root.dispose());
        stage.run(10);
        const play = shared.play(at(7));
        expect(play.root.isDisposed()).toBe(false);
        stage.run(1);
        expect(places(stage)[0][0]).toBe(7);
    });

    it('leaves a paused system paused', () => {
        const system = spark();
        const shared = share(system);
        system.pause();
        shared.play();
        stage.run(3);
        expect([system.paused, system.particleNum]).toEqual([true, 0]);
        system.play();
        stage.run(3);
        expect(system.particleNum).toBe(1);
    });

    it('takes in how the effect is put together as each play starts, and its scaling mode at once', () => {
        const system = spark({startLife: one, startSpeed: zero, scalingMode: 'local'});
        const shared = share(system);
        shared.play(at(0));
        stage.run(70);
        expect(shared.activeCount).toBe(0);
        system.emitter.position.x = 5;
        // One stands where the first did, the other anew.
        shared.play(at(0));
        shared.play({position: new Vector3(10, 0, 0), scaling: new Vector3(3, 3, 3)});
        stage.run(1);
        expect(places(stage).map(([x]) => x)).toEqual([5, 25]);
        const sizes = (): number[] =>
            drawn(stage)
                .sort((a, b) => a[0] - b[0])
                .map((row) => row[3]);
        expect(sizes()).toEqual([1, 1]);
        system.scalingMode = 'hierarchy';
        stage.run(1);
        expect(sizes()).toEqual([1, 3]);
    });

    it('gives the effect back as it was when disposed', () => {
        const system = spark({looping: true});
        const home = new TransformNode('home', stage.scene);
        const root = new TransformNode('effect', stage.scene);
        root.parent = home;
        system.emitter.parent = root;
        system.emitter.position.x = 3;
        stage.renderer.addSystem(system);
        const nodes = stage.scene.transformNodes.length;
        const shared = new SharedEffect(root);
        const play = shared.play(at(10));
        const pending = shared.play(at(20));
        stage.run(3);
        shared.play(at(30));
        shared.dispose();
        shared.dispose();
        expect([play.isFinished, pending.isFinished, shared.activeCount]).toEqual([true, true, 0]);
        expect(stage.scene.transformNodes).toHaveLength(nodes);
        expect([root.parent, root.isEnabled(), system.particleNum]).toEqual([home, true, 0]);
        stage.run(3);
        expect(places(stage)).toHaveLength(1);
        expect(places(stage)[0][0]).toBe(3);
        expect(() => shared.play()).toThrow('disposed');
    });

    describe('has a play whose node is disabled', () => {
        /** Lives on, and shows by its age how long it has. */
        const lasting: Settings = {
            startSpeed: new ConstantValue(0),
            startLife: new ConstantValue(100),
            looping: true,
            emissionBursts: [],
            emissionOverTime: new ConstantValue(60),
        };
        const agesOf = (play: EffectPlay): number[] => {
            const ages: number[] = [];
            play.forEachParticle(({age}) => ages.push(Math.round(age * 60)));
            return ages;
        };

        it('stand still while the others go on, and then go on where it left off', () => {
            const system = spark(lasting);
            const shared = share(system);
            const room = new TransformNode('room', stage.scene);
            const hidden = shared.play({...at(10), parent: room});
            const shown = shared.play(at(0));
            stage.run(5);
            const before = agesOf(hidden);
            expect(before).toEqual(agesOf(shown));
            room.setEnabled(false);
            stage.run(4);
            expect(places(stage).map(([x]) => x)).toEqual(Array.from({length: agesOf(shown).length}, () => 0));
            expect(agesOf(shown)).toHaveLength(before.length + 4);
            // Its particles are its own still, as they are a copy's.
            expect(agesOf(hidden)).toEqual(before);
            expect([system.particleNum, shared.activeCount, hidden.isFinished]).toEqual([before.length + 4, 2, false]);
            room.setEnabled(true);
            stage.run(1);
            expect(agesOf(hidden)).toEqual([...before.map((age) => age + 1), 1]);
            expect(places(stage).filter(([x]) => x === 10)).toHaveLength(before.length + 1);
        });

        it('leave the others the dead particles there are to be born from', () => {
            const system = spark({
                ...lasting,
                startLife: new ConstantValue(0.05),
                emissionBursts: [{time: 0, count: new ConstantValue(10), cycle: 1, interval: 0, probability: 1}],
            });
            const shared = share(system);
            const hidden = shared.play(at(10));
            const shown = shared.play(at(0));
            stage.run(6);
            expect(system.particles.length).toBeGreaterThan(20);
            const before = agesOf(hidden);
            hidden.root.setEnabled(false);
            stage.run(1);
            system.startLife = new ConstantValue(100);
            stage.run(15);
            const {particles, particleNum} = system;
            particles.forEach((particle, row) => expect((particle as SpriteParticle).storeIndex).toBe(row));
            expect(new Set(agesOf(shown)).size).toBe(particleNum);
            hidden.root.setEnabled(true);
            stage.run(1);
            particles.forEach((particle, row) => expect((particle as SpriteParticle).storeIndex).toBe(row));
            // Those of its own that this step does not end, and one more.
            const left = before.map((age) => age + 1).filter((age) => age < 3);
            expect(left.length).toBeGreaterThan(0);
            expect(agesOf(hidden).sort()).toEqual([1, ...left].sort());
        });

        it('find nothing of a dead particle on its own', () => {
            /** Gives those born from now on custom data. */
            class Marking extends SpeedOverLife {
                override initialize(particle: Particle): void {
                    particle.customData1!.x = 7;
                }
            }
            const system = spark({...lasting, startLife: new ConstantValue(0.05)});
            const shared = share(system);
            const hidden = shared.play(at(10));
            stage.run(2);
            const own: Particle[] = [];
            hidden.forEachParticle((particle) => own.push(particle));
            hidden.root.setEnabled(false);
            stage.run(1);
            system.addBehavior(new Marking(new ConstantValue(1) as never));
            const other = shared.play(at(0));
            stage.run(8);
            other.stop();
            stage.run(8);
            expect(system.particleNum).toBe(0);
            hidden.root.setEnabled(true);
            stage.run(1);
            expect(own.map(({customData1}) => customData1!.x)).toEqual(own.map(() => 0));
        });

        it('begin once it is enabled, when it starts under a disabled one', () => {
            const system = spark({worldSpace: true, emissionOverDistance: new ConstantValue(1)});
            const shared = share(system);
            const room = new TransformNode('room', stage.scene);
            room.setEnabled(false);
            const play = shared.play({position: new Vector3(3, 0, 0), parent: room});
            stage.run(30);
            expect([system.particleNum, play.isFinished]).toEqual([0, false]);
            room.position.x = 40;
            room.setEnabled(true);
            stage.run(1);
            // Its burst, and nothing for the way there.
            expect(places(stage).map(([x]) => x)).toEqual([43]);
            stage.run(30);
            expect(play.isFinished).toBe(true);
        });

        it('wait with what it has left when it is stopped, and be over at once when cleared too', () => {
            const system = spark(lasting);
            const shared = share(system, spark({...lasting, renderOrder: 1}));
            const [stopped, cleared, empty] = [0, 10, 20].map((x) => shared.play(at(x)));
            stage.run(3);
            for (const {root} of [stopped, cleared, empty]) root.setEnabled(false);
            empty.clear();
            stage.run(1);
            system.startLife = new ConstantValue(0.1);
            stopped.stop();
            cleared.stop();
            cleared.clear((each) => each === system);
            expect([stopped, cleared, empty].map((play) => play.isFinished)).toEqual([false, false, false]);
            expect(agesOf(cleared)).toHaveLength(agesOf(stopped).length / 2);
            cleared.clear();
            empty.stop();
            expect([stopped, cleared, empty].map((play) => play.isFinished)).toEqual([false, true, true]);
            stage.run(5);
            const left = agesOf(stopped);
            expect([left.length > 0, system.particleNum]).toEqual([true, 0]);
            stopped.root.setEnabled(true);
            stage.run(1);
            expect(agesOf(stopped)).toEqual(left.map((age) => age + 1));
            stopped.clear();
            expect(shared.activeCount).toBe(0);
        });

        it('leave its node enabled for the next play there', () => {
            const shared = share(spark());
            const first = shared.play(at(0));
            stage.run(2);
            first.root.setEnabled(false);
            stage.run(1);
            first.stop();
            first.clear();
            const second = shared.play(at(5));
            expect(second.root).toBe(first.root);
            stage.run(1);
            expect(places(stage).map(([x]) => x)).toEqual([5]);
        });

        it('leave the particles it has in systems outside the effect to live out', () => {
            const outside = spark({startLife: new ConstantValue(0.2), startSpeed: new ConstantValue(0)});
            stage.renderer.addSystem(outside);
            const parent = spark({...lasting, renderOrder: 1});
            // Its own again, aimed at by the one outside.
            const back = spark({...lasting, renderOrder: 2});
            parent.addBehavior(new EmitSubParticleSystem(parent, false, outside.emitter, SubParticleEmitMode.Birth));
            outside.addBehavior(new EmitSubParticleSystem(outside, false, back.emitter, SubParticleEmitMode.Death));
            const shared = share(parent, back);
            const play = shared.play(at(0));
            stage.run(4);
            expect(outside.particleNum).toBeGreaterThan(1);
            play.root.setEnabled(false);
            stage.run(20);
            expect([outside.particleNum, back.particleNum, play.isFinished]).toEqual([0, 0, false]);
            expect(drawn(stage)).toEqual([]);
            play.root.setEnabled(true);
            stage.run(1);
            expect(parent.particleNum).toBeGreaterThan(0);
        });

        it.each([
            ['with others there', true],
            ['alone', false],
        ])('take a changed list of behaviors as if it had been there (%s)', (_name, others) => {
            const rolling = () => [
                new SizeOverLife(new IntervalValue(1, 2) as never),
                new RotationOverLife(new IntervalValue(1, 9)),
                new Noise(new ConstantValue(1), new ConstantValue(1), new ConstantValue(1), new ConstantValue(1)),
            ];
            const read = (hold: boolean): number[][] => {
                stage = makeStage();
                const system = spark({...lasting, seed: 5});
                for (const behavior of rolling()) system.addBehavior(behavior);
                const shared = share(system);
                const play = shared.play(at(0));
                stage.run(12);
                const born: SpriteParticle[] = [];
                play.forEachParticle((particle) => born.push(particle as SpriteParticle));
                if (others) shared.play(at(50));
                if (hold) play.root.setEnabled(false);
                stage.run(1);
                // One more roll before theirs, a copy in the place of each, then none that turns them.
                system.behaviors = [
                    new SpeedOverLife(new IntervalValue(1, 3) as never),
                    ...system.behaviors.map((behavior) => behavior.clone()),
                ];
                stage.run(3);
                system.behaviors = system.behaviors.filter((behavior) => !(behavior instanceof RotationOverLife));
                stage.run(3);
                play.root.setEnabled(true);
                stage.run(1);
                return born.map(({size, angularVelocity}) => [size.x, angularVelocity as number]);
            };
            const there = read(false);
            expect(new Set(there.map(([size]) => size)).size).toBeGreaterThan(8);
            expect(read(true)).toEqual(there);
        });

        it('keep its particles through a change of render mode that keeps them, with what that reads', () => {
            const system = spark({...lasting, startSpeed: new ConstantValue(1)});
            const shared = share(system);
            const play = shared.play(at(0));
            shared.play(at(5));
            stage.run(3);
            play.root.setEnabled(false);
            stage.run(1);
            system.renderMode = RenderMode.StretchedBillBoard;
            stage.run(2);
            play.root.setEnabled(true);
            stage.run(1);
            const rows = drawn(stage);
            expect(rows.filter(([x]) => x === 0)).toHaveLength(agesOf(play).length);
            expect(rows.flat().every(Number.isFinite)).toBe(true);
        });

        it('give the places it had in a ring buffer to the others, and take them again from the oldest', () => {
            const system = spark({...lasting, maxParticles: 6, ringBufferMode: 'pauseUntilReplaced'});
            const shared = share(system);
            const [hidden, shown] = [shared.play(at(0)), shared.play(at(10))];
            stage.run(8);
            expect([agesOf(hidden).length, agesOf(shown).length]).toEqual([3, 3]);
            const inOrder = (ages: number[]): number[] => ages.sort((a, b) => b - a);
            const before = inOrder(agesOf(hidden));
            hidden.root.setEnabled(false);
            stage.run(2);
            expect([agesOf(hidden), agesOf(shown).length, system.particleNum]).toEqual([before, 5, 5]);
            stage.run(6);
            expect(system.particleNum).toBe(6);
            const youngest = Math.min(...agesOf(shown));
            hidden.root.setEnabled(true);
            stage.run(1);
            // Those three, one more of each play, and the last but one of the other.
            expect(inOrder(agesOf(hidden))).toEqual([...before.map((age) => age + 1), 1]);
            expect(inOrder(agesOf(shown))).toEqual([youngest + 1, 1]);
            // Its oldest is the next to go after that one.
            stage.run(1);
            expect(inOrder(agesOf(hidden))).toEqual([...before.slice(1).map((age) => age + 2), 2, 1]);
            stage.run(5);
            expect([agesOf(hidden).length, agesOf(shown).length]).toEqual([3, 3]);
        });

        it('go out of the system together, in one pass over its particles', () => {
            const system = spark(lasting);
            const shared = share(system);
            const room = new TransformNode('room', stage.scene);
            const isInRoom = (i: number): boolean => i % 3 !== 0;
            const plays = Array.from({length: 12}, (_, i) =>
                shared.play(isInRoom(i) ? {...at(i), parent: room} : at(i))
            );
            stage.run(6);
            const before = plays.map(agesOf);
            const older = (ages: number[]): number[] => [...ages.map((age) => age + 1), 1];
            const swaps = jest.spyOn(ParticleStore.prototype, 'swapRows');
            room.setEnabled(false);
            stage.run(1);
            // No more than one a particle that stays, however many plays do not.
            expect(swaps.mock.calls.length).toBeLessThanOrEqual(system.particleNum);
            swaps.mockRestore();
            const between = before.map((ages, i) => (isInRoom(i) ? ages : older(ages)));
            expect(plays.map(agesOf)).toEqual(between);
            room.setEnabled(true);
            stage.run(1);
            expect(plays.map(agesOf)).toEqual(between.map(older));
        });

        it.each([
            ['Birth', SubParticleEmitMode.Birth],
            ['Frame', SubParticleEmitMode.Frame],
        ])('leave the smoke of a particle that has just died in another play where it is (%s)', (_name, mode) => {
            const smoke = spark({
                ...lasting,
                worldSpace: true,
                duration: 0.1,
                startLife: new ConstantValue(0.1),
                looping: mode === SubParticleEmitMode.Birth,
                renderOrder: 1,
            });
            const rocket = spark({
                worldSpace: true,
                startLife: new ConstantValue(0.2),
                startSpeed: new ConstantValue(0),
            });
            rocket.addBehavior(new EmitSubParticleSystem(rocket, false, smoke.emitter, mode));
            const shared = share(rocket, smoke);
            const placesIn = (play: EffectPlay, of: ParticleSystem): number[] => {
                const xs: number[] = [];
                play.forEachParticle(({position}, system) => system === of && xs.push(Math.round(position.x)));
                return xs;
            };
            const first = shared.play(at(0));
            stage.run(4);
            const second = shared.play(at(100));
            do {
                stage.run(1);
            } while (placesIn(first, rocket).length > 0);
            expect([placesIn(first, smoke).length > 0, placesIn(second, rocket).length]).toEqual([true, 1]);
            // The rocket of this one leaves its row to the one that died.
            second.root.setEnabled(false);
            for (let i = 0; i < 20; i++) {
                stage.run(1);
                expect(new Set(placesIn(first, smoke)).has(100)).toBe(false);
            }
            expect([first.isFinished, second.isFinished]).toEqual([true, false]);
        });

        it('leave nothing of theirs waiting once they are over', () => {
            const splash = spark({startLife: new ConstantValue(0.05), duration: 5, renderOrder: 1});
            const drip = spark({startLife: new ConstantValue(0.05), looping: true, duration: 5});
            const splashing = new EmitSubParticleSystem(drip, false, splash.emitter, SubParticleEmitMode.Death);
            drip.addBehavior(splashing);
            const play = share(drip, splash).play();
            stage.run(20);
            expect([drip.particleNum, splash.particleNum, play.isFinished]).toEqual([0, 0, false]);
            play.root.setEnabled(false);
            stage.run(1);
            const {held} = splashing as unknown as {held: unknown[]};
            expect(held).toHaveLength(1);
            play.stop();
            expect(play.isFinished).toBe(true);
            expect((splashing as unknown as {held: unknown[]}).held).toEqual([]);
        });

        it('vanish from the picture of a paused scene that is only drawn again, and come back', () => {
            const system = spark(lasting);
            const shared = share(system);
            const play = shared.play(at(0));
            shared.play(at(5));
            stage.run(3);
            const all = places(stage);
            const drawAgain = (): number[][] => {
                stage.scene.incrementRenderId();
                stage.renderer.refreshBatches();
                return places(stage);
            };
            expect(drawAgain()).toEqual(all);
            play.root.setEnabled(false);
            expect(drawAgain()).toEqual(all.slice(3));
            play.root.setEnabled(true);
            play.root.position.x = 2;
            // Local space: they go where their root does.
            expect(drawAgain()).toEqual(all.map(([x, ...rest]) => [x === 0 ? 2 : x, ...rest]));
        });

        it('are seen at once when they are back, alone in view, though no step has measured them', () => {
            const shared = share(spark({...lasting, worldSpace: true}));
            shared.play(at(1000));
            const play = shared.play(at(0));
            stage.run(3);
            play.root.setEnabled(false);
            stage.run(1);
            const {mesh} = stage.renderer.batches[0];
            // By the bounds of the one far off, no camera sees any of it.
            expect(mesh.alwaysSelectAsActiveMesh).toBe(false);
            expect(mesh.getBoundingInfo().boundingBox.minimumWorld.x).toBeGreaterThan(900);
            play.root.setEnabled(true);
            // Too short for a step.
            stage.run(1, 1e-3);
            expect(mesh.alwaysSelectAsActiveMesh).toBe(true);
            stage.run(1);
            expect(mesh.alwaysSelectAsActiveMesh).toBe(false);
            expect(mesh.getBoundingInfo().boundingBox.minimumWorld.x).toBeLessThan(0);
        });

        it('keep their particles in the step that runs, though a picture is asked for from inside it', () => {
            const system = spark({...lasting, startLife: new ConstantValue(0.1)});
            const play = share(system).play();
            stage.run(6);
            const before = system.particleNum;
            expect(before).toBeGreaterThan(3);
            const listener = jest.fn(() => {
                play.root.setEnabled(false);
                stage.renderer.refreshBatches();
            });
            system.addEventListener('particleDied', listener);
            stage.run(1);
            // One was born in it, one died.
            expect([system.particleNum, listener.mock.calls.length]).toEqual([before, 1]);
            stage.run(1);
            expect([system.particleNum, agesOf(play).length]).toEqual([0, before]);
        });

        it('count as alive, and have their trails cleared with the others', () => {
            const system = spark({
                ...lasting,
                startSpeed: new ConstantValue(5),
                renderMode: RenderMode.Trail,
                rendererEmitterSettings: {startLength: new ConstantValue(20)},
            });
            const play = share(system).play();
            stage.run(6);
            const alive = system.particleNum;
            expect(stage.renderer.liveParticleCount).toBe(alive);
            play.root.setEnabled(false);
            stage.run(1);
            expect([system.particleNum, stage.renderer.liveParticleCount]).toEqual([0, alive]);
            const samples = (): number[] => {
                const counts: number[] = [];
                play.forEachParticle((particle) => counts.push((particle as TrailParticle).historyCount));
                return counts;
            };
            expect(Math.max(...samples())).toBeGreaterThan(3);
            system.clearTrails();
            expect(samples()).toEqual(Array.from({length: alive}, () => 0));
        });

        it('go with a system that is cleared, restarted or disposed, and with the shared effect', () => {
            const [cleared, restarted, disposed] = [0, 1, 2].map((renderOrder) => spark({...lasting, renderOrder}));
            const shared = share(cleared, restarted, disposed);
            const play = shared.play(at(0));
            const has = (): ParticleSystem[] => {
                const systems = new Set<ParticleSystem>();
                play.forEachParticle((_particle, system) => systems.add(system));
                return [...systems];
            };
            stage.run(3);
            play.root.setEnabled(false);
            stage.run(1);
            expect(has()).toEqual([cleared, restarted, disposed]);
            cleared.clear();
            expect(has()).toEqual([restarted, disposed]);
            restarted.restart();
            expect(has()).toEqual([disposed]);
            disposed.dispose();
            expect(has()).toEqual([]);
            play.root.setEnabled(true);
            stage.run(2);
            expect(has()).toEqual([cleared, restarted]);
            play.root.setEnabled(false);
            stage.run(1);
            const over = jest.fn();
            play.onFinishedObservable.add(over);
            shared.dispose();
            expect([over.mock.calls.length, cleared.particleNum]).toEqual([1, 0]);
            expect(cleared._heldOf(play as never)).toBeUndefined();
            stage.run(2);
            // Its own again.
            expect(cleared.particleNum).toBeGreaterThan(0);
        });

        it('vanish from a paused system too', () => {
            const system = spark(lasting);
            const shared = share(system);
            const play = shared.play(at(0));
            shared.play(at(5));
            stage.run(3);
            const all = places(stage);
            expect(all.map(([x]) => x)).toEqual([0, 0, 0, 5, 5, 5]);
            system.pause();
            play.root.setEnabled(false);
            stage.run(1);
            expect(places(stage)).toEqual(all.slice(3));
            play.root.setEnabled(true);
            stage.run(1);
            expect(places(stage)).toEqual(all);
        });
    });

    describe.each([
        ['one of its own systems', true],
        ['a system outside it', false],
    ])('a sub emitter taken out of %s while a play runs', (_name, own) => {
        it.each([
            ['Birth', SubParticleEmitMode.Birth, false],
            ['Birth', SubParticleEmitMode.Birth, true],
            ['Death', SubParticleEmitMode.Death, false],
        ])('has the play finish without what it had running (%s, disabled meanwhile: %s)', (_mode, mode, disabled) => {
            const smoke = spark({
                duration: 3,
                startLife: new ConstantValue(0.1),
                emissionOverTime: new ConstantValue(60),
                renderOrder: 2,
            });
            const rocket = spark({startLife: new ConstantValue(0.2), renderOrder: 1});
            const trailing = new EmitSubParticleSystem(rocket, false, smoke.emitter, mode);
            rocket.addBehavior(trailing);
            const pad = spark({startLife: new ConstantValue(0.1)});
            pad.addBehavior(new EmitSubParticleSystem(pad, false, rocket.emitter, SubParticleEmitMode.Birth));
            if (!own) {
                stage.renderer.addSystem(rocket);
                stage.renderer.addSystem(smoke);
            }
            const shared = share(...(own ? [pad, rocket, smoke] : [pad]));
            const play = shared.play();
            stage.run(mode === SubParticleEmitMode.Death ? 25 : 8);
            expect(smoke.particleNum).toBeGreaterThan(3);
            if (disabled) {
                play.root.setEnabled(false);
                stage.run(2);
            }
            rocket.behaviors = [];
            stage.run(1);
            play.root.setEnabled(true);
            stage.run(30);
            expect([smoke.particleNum, play.isFinished, shared.activeCount]).toEqual([0, true, 0]);
        });
    });

    it('is disposed after the update when that is asked from inside it', () => {
        const system = spark();
        const shared = share(system);
        const play = shared.play();
        system.addEventListener('particleDied', () => {
            shared.dispose();
            expect(play.isFinished).toBe(false);
            expect(() => shared.play()).toThrow('disposed');
        });
        stage.run(20);
        expect([play.isFinished, shared.activeCount]).toEqual([true, 0]);
    });

    it('goes with its effect', () => {
        const system = spark();
        const shared = share(system);
        const play = shared.play();
        stage.run(2);
        QuarksUtil.runOnAllParticleEmitters(stage.scene.getTransformNodeByName('effect')!, () => {});
        stage.scene.getTransformNodeByName('effect')!.dispose();
        expect(play.isFinished).toBe(true);
        expect(() => shared.play()).toThrow('disposed');
        stage.run(2);
        expect(drawn(stage)).toEqual([]);
    });

    it('shares a copy a pool gave, which goes back when released', () => {
        const template = makeEffect(stage, spark());
        template.setEnabled(false);
        const pool = new EffectPool(template, {renderer: stage.renderer});
        const copy = pool.acquire()!;
        const shared = new SharedEffect(copy);
        shared.play(at(4));
        stage.run(40);
        expect(shared.activeCount).toBe(0);
        expect(pool.activeCount).toBe(1);
        shared.dispose();
        pool.release(copy);
        expect([pool.activeCount, pool.idleCount]).toEqual([0, 1]);
        pool.acquire({position: new Vector3(7, 0, 0)});
        stage.run(1);
        expect(places(stage)).toHaveLength(1);
    });

    it('takes an effect whose systems are in one renderer, and shares it once', () => {
        const system = spark();
        const root = new TransformNode('effect', stage.scene);
        system.emitter.parent = root;
        const other = spark();
        other.emitter.parent = root;
        expect(() => new SharedEffect(new TransformNode('empty', stage.scene))).toThrow('in one renderer');
        expect(() => new SharedEffect(root)).toThrow('in one renderer');
        stage.renderer.addSystem(system);
        expect(() => new SharedEffect(root)).toThrow('in one renderer');
        new BatchedRenderer('other', stage.scene).addSystem(other);
        expect(() => new SharedEffect(root)).toThrow('in one renderer');
        stage.renderer.addSystem(other);
        const shared = new SharedEffect(root);
        expect(() => new SharedEffect(root)).toThrow('already');
        shared.dispose();
        expect(() => new SharedEffect(root).dispose()).not.toThrow();
    });

    it('plays on where no camera sees the first play, and bounds what all of them draw', () => {
        const system = spark({
            cullingMode: 'pause',
            scalingMode: 'hierarchy',
            startLife: new ConstantValue(1),
            startSize: new ConstantValue(2),
        });
        const shared = share(system);
        shared.play({position: new Vector3(0, 0, -1000)});
        shared.play({position: new Vector3(5, 0, 0), scaling: new Vector3(4, 4, 4)});
        stage.run(3);
        expect(system.culled).toBe(false);
        const min = {x: 0, y: 0, z: 0};
        const max = {x: 0, y: 0, z: 0};
        expect(system.getWorldBounds(min, max)).toBe(true);
        expect(min.z).toBeLessThan(-1000);
        expect(max.z).toBeGreaterThan(0);
        // Half of a quad of 2 scaled 4 times, its corner included.
        expect(max.x).toBeGreaterThan(5 + 4 * Math.SQRT2);
        expect(max.x).toBeLessThan(5 + 16);
    });

    describe.each([
        ['in one batch', 1],
        ['in two batches', 2],
    ])('with its layers %s', (_name, blendMode) => {
        it.each([
            ['', false],
            [' that prewarm', true],
        ])('draws them in their order as plays%s come and go', (_kind, prewarm) => {
            // On one node, so that nothing but their particles tells which is behind the other.
            const layer = (speed: number, settings: Settings): ParticleSystem =>
                spark({
                    looping: true,
                    prewarm,
                    startLife: new ConstantValue(1),
                    startSpeed: new ConstantValue(speed),
                    emissionOverTime: new ConstantValue(20),
                    ...settings,
                });
            const flames = layer(0.5, {});
            const smoke = layer(12, {blendMode});
            const shared = share(flames, smoke);
            const {batches} = stage.renderer;
            expect(batches).toHaveLength(blendMode);
            const inOrder = (): IParticleSystem[] => {
                const runs = batches.flatMap((batch) =>
                    Array.from({length: batch['runCount']}, (_, run) => ({
                        place: batch['runSequences'][run],
                        systems: batch['visibleSystems'].slice(
                            run === 0 ? 0 : batch['runEnds'][run - 1],
                            batch['runEnds'][run]
                        ),
                    }))
                );
                return runs.sort((a, b) => a.place - b.place).flatMap(({systems}) => systems);
            };
            const stays = (): void => {
                // Every third frame or so without a step.
                for (let i = 0; i < 8; i++) {
                    stage.run(1, 1 / 144);
                    expect(inOrder()).toEqual([smoke, flames]);
                }
            };
            shared.play(at(-3));
            const play = shared.play(at(3));
            stage.run(60);
            stays();
            play.root.setEnabled(false);
            stays();
            play.root.setEnabled(true);
            stays();
            play.clear();
            stays();
            shared.play(at(6)).root.setEnabled(false);
            stays();
            play.root.dispose();
            stays();
            shared.play(at(0));
            stays();
        });
    });

    it.each([
        ['in local space, cleared', {}, true],
        ['in local space, off for a while', {}, false],
        ['trails, cleared', {renderMode: RenderMode.Trail}, true],
        ['trails, off for a while', {renderMode: RenderMode.Trail}, false],
    ])('sorts a play by where it goes on, not by where it was: %s', (_name, settings, cleared) => {
        const fire = spark({
            looping: true,
            startLife: new ConstantValue(1),
            emissionOverTime: new ConstantValue(120),
            ...settings,
        });
        const wall = spark({looping: true, startLife: new ConstantValue(1), blendMode: 2});
        stage.renderer.addSystem(wall);
        const play = share(fire).play({position: new Vector3(0, 0, 5)});
        stage.run(30);
        /** The systems from the back to the front. */
        const drawn = (): IParticleSystem[] =>
            stage.renderer.batches
                .map((batch) => ({place: batch['runSequences'][0], system: batch['visibleSystems'][0]}))
                .sort((a, b) => a.place - b.place)
                .map(({system}) => system);
        expect(drawn()).toEqual([fire, wall]);
        if (cleared) {
            play.clear();
        } else {
            play.root.setEnabled(false);
            stage.run(3);
        }
        play.root.position.z = -5;
        play.root.setEnabled(true);
        for (let i = 0; i < 3; i++) {
            stage.run(1);
            expect(fire.particleNum).toBeGreaterThan(0);
            expect(drawn()).toEqual([wall, fire]);
        }
    });

    it.each([0, 0.35])('has the ribbons of dead particles run out play by play (points %d apart)', (distance) => {
        const system = spark({
            renderMode: RenderMode.Trail,
            startLife: new ConstantValue(1),
            startSpeed: new ConstantValue(6),
            rendererEmitterSettings: {
                startLength: new ConstantValue(600),
                followLocalOrigin: false,
                minVertexDistance: distance,
            },
        });
        const shared = share(system);
        const held = shared.play({position: new Vector3()});
        const other = shared.play({position: new Vector3(0, 0, 5)});
        // Both particles die, and half of their ribbons goes.
        stage.run(90);
        expect([held.isFinished, other.isFinished]).toEqual([false, false]);
        held.root.setEnabled(false);
        stage.run(40);
        expect([held.isFinished, other.isFinished]).toEqual([false, true]);
        // It goes on where it stood, not by the time that has passed.
        held.root.setEnabled(true);
        stage.run(15);
        expect(held.isFinished).toBe(false);
        stage.run(25);
        expect(held.isFinished).toBe(true);
    });

    describe('keeps bounds of what it draws', () => {
        /** The least x of the bounds, those out of date too, and whether they are not. */
        const boundsOf = (system: ParticleSystem): [number, boolean] | undefined => {
            const min = {x: 0, y: 0, z: 0};
            const max = {x: 0, y: 0, z: 0};
            return system._lastWorldBounds(min, max)
                ? [Math.round(min.x / 100) * 100 + 0, system.getWorldBounds(min, max)]
                : undefined;
        };
        /** Shorter than a step, so that none measures them. */
        const MOMENT = 1e-3;

        it('until the last of it is gone, the next play somewhere else', () => {
            const system = spark({looping: true, startLife: new ConstantValue(1)});
            const shared = share(system);
            const first = shared.play(at(500));
            stage.run(5);
            expect(boundsOf(system)).toEqual([500, true]);
            first.root.setEnabled(false);
            stage.run(1);
            shared.play(at(0));
            stage.run(1, MOMENT);
            expect(boundsOf(system)).toBeUndefined();
        });

        it('out of date, but none of a play alone, as that is warmed up', () => {
            const system = spark({
                looping: true,
                prewarm: true,
                worldSpace: true,
                startLife: new ConstantValue(1),
                emissionOverTime: new ConstantValue(20),
            });
            const shared = share(system);
            shared.play(at(500));
            stage.run(5);
            const alive = system.particleNum;
            shared.play(at(0));
            stage.run(1, MOMENT);
            expect(system.particleNum).toBeGreaterThan(alive);
            expect(boundsOf(system)).toEqual([500, false]);
            stage.run(1);
            expect(boundsOf(system)).toEqual([0, true]);
        });
    });

    it('costs a frame nothing while nothing plays, and steps no system that has nothing to do', () => {
        const long = spark({startLife: new ConstantValue(1)});
        const short = spark({startLife: new ConstantValue(0.05), renderOrder: 1});
        const shared = share(long, short);
        const steps = (system: ParticleSystem): number => {
            const step = jest.spyOn(system as unknown as {stepOnce(): void}, 'stepOnce');
            stage.run(5);
            const count = step.mock.calls.length;
            step.mockRestore();
            return count;
        };
        const hooks = (): number => stage.renderer['frameParts'].size;
        expect([steps(long), steps(short), hooks()]).toEqual([0, 0, 0]);
        shared.play();
        expect(hooks()).toBe(1);
        stage.run(5);
        expect([steps(long), steps(short)]).toEqual([5, 0]);
        // One that starts while the first plays wakes it.
        shared.play();
        expect(steps(short)).toBeGreaterThan(0);
        stage.run(70);
        expect([shared.activeCount, hooks()]).toEqual([0, 0]);
    });
});
