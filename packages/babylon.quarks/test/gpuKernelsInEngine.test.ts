import {Camera} from '@babylonjs/core/Cameras/camera';
import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Vector3} from '@babylonjs/core/Maths/math.vector';
import {MeshBuilder} from '@babylonjs/core/Meshes/meshBuilder';
import {Scene} from '@babylonjs/core/scene';
import {
    ApplyForce,
    Behavior,
    CircleEmitter,
    ColorOverLife,
    EmitSubParticleSystem,
    EmitterMode,
    Gradient,
    GridEmitter,
    GridSampling,
    Noise,
    PointEmitter,
    SizeOverLife,
    SubParticleEmitMode,
    TurbulenceField,
    Vector3Function,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {HEADER, RECORD} from '../src/gpu/ProgramBuilder';
import {MeshSurfaceEmitter} from '../src/MeshSurfaceEmitter';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {RenderMode} from '../src/VFXBatch';
import {FakeComputeEngine, loadCompute, updatesOf} from './fakeCompute';
import {burstSystem, constant, curve, drawnInstances, runSource, spread, tilt, v} from './gpuTestUtils';

/**
 * The kernels' own source, run on the records, steps and tables `GpuSimulation` writes for them:
 * a system played on the GPU this way draws what it draws when it is played on the CPU.
 */
let cpu: NullEngine;
let gpu: FakeComputeEngine;

beforeEach(async () => {
    cpu = new NullEngine();
    gpu = new FakeComputeEngine();
    gpu.gpu.interpret = runSource;
    await loadCompute(gpu);
});

afterEach(() => {
    gpu.dispose();
    cpu.dispose();
    expect(gpu.gpu.problems).toEqual([]);
});

type Parameters = Partial<ParticleSystemParameters>;

interface Play {
    frames: number;
    /** Seconds a frame lasts: a step and a half unless given. */
    delta?: number;
    /** Called before every frame. */
    drive?: (system: ParticleSystem, frame: number) => void;
}

/** One system each way, and the instances the two draw after some frames, those of the dead left out. */
class Pair {
    readonly systems: ParticleSystem[];
    private readonly renderers: BatchedRenderer[];

    constructor(make: (scene: Scene) => Parameters) {
        const scenes = [new Scene(cpu), new Scene(gpu)];
        this.systems = scenes.map((scene, i) =>
            burstSystem(scene, {simulationTarget: i === 0 ? 'cpu' : 'gpu', ...make(scene)})
        );
        this.renderers = scenes.map((scene, i) => {
            const renderer = new BatchedRenderer('quarks', scene);
            renderer.addSystem(this.systems[i]);
            return renderer;
        });
    }

    play({frames, delta = 1 / 40, drive = tilt}: Play): this {
        for (let frame = 0; frame < frames; frame++) {
            for (const system of this.systems) {
                drive(system, frame);
                system.emitter.computeWorldMatrix(true);
            }
            this.renderers.forEach((renderer) => renderer.update(delta));
            gpu.endFrame();
        }
        const [onCpu, onGpu] = this.systems;
        expect([onCpu.activeSimulationTarget, onGpu.activeSimulationTarget]).toEqual(['cpu', 'gpu']);
        return this;
    }

    drawn(): [onCpu: number[][], onGpu: number[][]] {
        const [, onGpu] = this.systems;
        const simulation = onGpu._simulation.simulation!;
        const {layout} = simulation;
        const updates = updatesOf(onGpu);
        const {f32} = updates[updates.length - 1].buffers.instances;
        const stride = layout.reduce((sum, [, size]) => sum + size, 0);
        const rows = Array.from({length: simulation['drawnSlots']}, (_, i) => [
            ...f32.subarray(i * stride, (i + 1) * stride),
        ]);
        const sizeAt = layout[0][1];
        expect(layout.slice(0, 2).map(([kind]) => kind)).toEqual(['offset', 'size']);
        return [
            drawnInstances(this.renderers[0].batches[0].mesh, layout),
            rows.filter((row) => row.slice(sizeAt, sizeAt + 3).some((size) => size !== 0)),
        ];
    }

    /** Expects the same instances of both, in whatever order. */
    expectSame(tolerance = 2e-3): this {
        const [onCpu, onGpu] = this.drawn();
        expect(onCpu.length).toBeGreaterThan(0);
        expect(onGpu).toHaveLength(onCpu.length);
        const off = (a: number[], b: number[]) =>
            Math.max(...a.map((x, i) => Math.abs(x - b[i]) / Math.max(1, Math.abs(x))));
        for (const row of onCpu) {
            const distances = onGpu.map((other) => off(row, other));
            const nearest = distances.indexOf(Math.min(...distances));
            if (!(distances[nearest] <= tolerance)) {
                throw new Error(`${distances[nearest]} off:\n${row}\n${onGpu[nearest]}`);
            }
            onGpu.splice(nearest, 1);
        }
        return this;
    }

    dispose(): void {
        this.renderers.forEach((renderer) => renderer.dispose());
        this.systems.forEach((system) => system.dispose());
    }
}

/** Every spawn record the emit kernel was sent, by the word asked for. */
function records(word: keyof typeof RECORD): number[] {
    return gpu.gpu.ran('emit').flatMap(({upload, kernel}) => {
        const at = upload[HEADER.recordsAt] + RECORD[word];
        return Array.from({length: upload[HEADER.records]}, (_, i) => upload[at + i * kernel.recordWords]);
    });
}

const ramp = () =>
    new Gradient(
        [
            [{r: 1, g: 0.2, b: 0}, 0],
            [{r: 0, g: 0.5, b: 1}, 1],
        ],
        [
            [1, 0],
            [0.3, 1],
        ]
    );
/** Bursts of 7 around a circle, a tenth of a second apart: where each particle starts is its place in its burst. */
const bursts = (): Parameters => ({
    duration: 1,
    looping: true,
    emissionBursts: [{time: 0, count: constant(7), cycle: 9, interval: 0.1, probability: 1}],
    shape: new CircleEmitter({radius: 1, thickness: 0, mode: EmitterMode.Burst}),
});

describe('the kernels, run on what the engine writes for them', () => {
    it('start a burst that is parted over several free slots around the whole circle', () => {
        // Between two that last, one that comes free before a larger one is born.
        const at = (time: number, count: number) => ({
            time,
            count: constant(count),
            cycle: 1,
            interval: 0,
            probability: 1,
        });
        const pair = new Pair(() => ({
            ...bursts(),
            startLife: curve(2, 0.2, 0.2, 0.2),
            emissionBursts: [at(0, 7), at(0.6, 4), at(0.75, 7), at(0.93, 7)],
        }));
        for (let i = 0; i < 6; i++) {
            pair.play({frames: 13}).expectSame();
        }
        expect(records('index').some((index) => index > 0)).toBe(true);
        pair.dispose();
    });

    it('read the start values where the emission is in its cycle', () => {
        const pair = new Pair(() => ({
            ...bursts(),
            startSpeed: curve(1, 2, 3, 4),
            startSize: new Vector3Function(curve(0.1, 0.2, 0.3, 0.4), constant(1), constant(2)),
            startColor: ramp(),
            startRotation: curve(0, 1, 2, 3),
        }));
        pair.play({frames: 17}).expectSame().play({frames: 30}).expectSame();
        pair.dispose();
    });

    it('fill a grid cell by cell from one spawn to the next', () => {
        const pair = new Pair(() => ({
            looping: true,
            emissionBursts: [],
            emissionOverTime: constant(70),
            shape: new GridEmitter({width: 4, height: 2, column: 5, row: 3, sampling: GridSampling.Sequential}),
        }));
        pair.play({frames: 9}).expectSame().play({frames: 40}).expectSame();
        pair.dispose();
    });

    it.each(['pauseUntilReplaced', 'loopUntilReplaced'] as const)('write a ring buffer over (%s)', (ringBufferMode) => {
        const pair = new Pair(() => ({...bursts(), maxParticles: 17, ringBufferMode, startLife: constant(0.25)}));
        for (let i = 0; i < 4; i++) {
            pair.play({frames: 11}).expectSame();
        }
        expect(records('index').some((index) => index > 0)).toBe(true);
        pair.dispose();
    });

    /** Particles that follow one another, which keep moving and shrinking until the next one is there. */
    const following = (parameters: Parameters): Parameters => ({
        looping: true,
        startLife: constant(0.3),
        startSpeed: constant(2),
        emissionBursts: [],
        shape: new CircleEmitter({radius: 1, thickness: 0, mode: EmitterMode.PingPong}),
        behaviors: [...moving(), new SizeOverLife(curve(1, 1, 0.5, 0.25))],
        ...parameters,
    });
    const once = {time: 0, count: constant(1), cycle: 1, interval: 0, probability: 1};
    const handovers: Array<[string, Parameters]> = [
        ['a rate', following({emissionOverTime: constant(1 / 0.3)})],
        ['a burst each loop', following({duration: 0.3, emissionBursts: [once]})],
        ['a rate, in world space', following({emissionOverTime: constant(1 / 0.3), worldSpace: true})],
        ['meshes', following({emissionOverTime: constant(1 / 0.3), renderMode: RenderMode.Mesh})],
    ];

    it.each(handovers)('hold a particle until the next one is there, from %s', (_name, parameters) => {
        // A step a frame, frames without a step, and three steps a frame.
        // Between two steps the CPU draws a size from the last two, the GPU from the age.
        for (const [delta, frames, tolerance] of [
            [1 / 60, 60, 2e-3],
            [1 / 150, 150, 0.025],
            [1 / 20, 40, 2e-3],
        ]) {
            const pair = new Pair(() => ({
                ...parameters,
                shape: parameters.shape!.clone(),
                behaviors: parameters.behaviors!.map((behavior) => behavior.clone()),
            }));
            pair.play({frames: Math.ceil(0.35 / delta), delta});
            for (let i = 0; i < frames; i++) {
                pair.play({frames: 1, delta}).expectSame(tolerance);
                expect(pair.drawn().map((rows) => rows.length)).toEqual([1, 1]);
                expect(pair.systems.map((system) => system.particleNum)).toEqual([1, 1]);
            }
            pair.dispose();
        }
    });

    it('hold the particle in the steps that waited for the kernels of an edit', () => {
        for (let wait = 1; wait < 20; wait++) {
            const pair = new Pair(() =>
                following({emissionOverTime: constant(1 / 0.3), behaviors: moving().slice(0, 1)})
            );
            const delta = 1 / 60;
            pair.play({frames: 24, delta});
            gpu.gpu.holdsCompiles = true;
            pair.systems.forEach((system) => system.addBehavior(moving()[1].clone()));
            pair.play({frames: wait, delta});
            pair.systems.forEach((system) => system.addBehavior(new SizeOverLife(curve(1, 1, 0.5, 0.25))));
            pair.play({frames: 1, delta});
            gpu.gpu.finishCompiles();
            gpu.gpu.holdsCompiles = false;
            pair.play({frames: 1, delta});
            expect([wait, ...pair.drawn().map((rows) => rows.length)]).toEqual([wait, 1, 1]);
            pair.dispose();
        }
    });

    it('count as the CPU does in every step', () => {
        const moves = ({emitter}: ParticleSystem, frame: number) => {
            emitter.position.set(Math.sin(frame / 9) * 3, 0, frame % 50 > 25 ? frame / 20 : 0);
        };
        const counted: Array<Parameters> = [
            {emissionOverTime: constant(1 / 0.3)},
            {emissionOverTime: constant(37), startLife: constant(0.3)},
            {emissionOverTime: constant(37), startLife: constant(0.3), maxParticles: 8},
            {emissionOverTime: constant(1 / 0.31), startLife: constant(0.31), maxParticles: 1},
            {duration: 0.31, startLife: constant(0.31), emissionBursts: [once], maxParticles: 1},
            {emissionOverTime: constant(300), startLife: constant(0.01), maxParticles: 3},
            {emissionOverDistance: constant(9), startLife: constant(0.2), worldSpace: true, maxParticles: 2},
            {emissionOverDistance: constant(4), worldSpace: true},
            {emissionOverDistance: constant(4), emissionOverTime: constant(1 / 0.3), worldSpace: true},
            {emissionOverTime: constant(3), emissionBursts: [once, {...once, time: 0.4, cycle: 3, interval: 0.2}]},
            {duration: 0.55, looping: false, emissionOverTime: constant(1 / 0.3), emissionBursts: [once]},
        ];
        for (const parameters of counted) {
            const pair = new Pair(() => following({...parameters, behaviors: []}));
            for (let frame = 0; frame < 150; frame++) {
                pair.play({frames: 1, delta: 1 / 60, drive: (system) => moves(system, frame)});
                const [onCpu, onGpu] = pair.systems.map((system) => system.particleNum);
                expect([frame, onGpu]).toEqual([frame, onCpu]);
                if (updatesOf(pair.systems[1]).length > 0) {
                    expect(pair.drawn().map((rows) => rows.length)).toEqual([onCpu, onCpu]);
                }
            }
            pair.dispose();
        }
    });

    it('count as the CPU does what a parent emits, in step with it or not, and never past the limit', () => {
        for (const [startDelay, maxParticles, rate, startLife] of [
            [0, 100, 1000, 0.31],
            [0.255, 100, 1000, 0.31],
            [0.255, 1, 1 / 0.3, 0.31],
            [0.255, 1, 1 / 0.3, 0.3],
        ]) {
            const pair = new Pair(() => ({
                looping: true,
                worldSpace: true,
                emissionBursts: [],
                emissionOverTime: constant(rate),
                startLife: constant(startLife),
                maxParticles,
            }));
            pair.systems.forEach((target, i) => {
                const parent = burstSystem(target.emitter.getScene(), {
                    startDelay: constant(startDelay),
                    startLife: constant(1e4),
                    emissionBursts: [once],
                });
                parent.addBehavior(new EmitSubParticleSystem(parent, false, target.emitter, SubParticleEmitMode.Birth));
                pair['renderers'][i].addSystem(parent);
            });
            let most = 0;
            for (let frame = 0; frame < 400; frame++) {
                pair.play({frames: 1, delta: 1 / 144});
                const [onCpu, onGpu] = pair.systems.map((system) => system.particleNum);
                expect([frame, onGpu]).toEqual([frame, onCpu]);
                most = Math.max(most, onCpu);
            }
            expect(most).toBe(maxParticles);
            pair.dispose();
        }
    });

    it.each([false, true])('spread what is emitted by distance along the way, in world space: %s', (worldSpace) => {
        const pair = new Pair(() => ({
            looping: true,
            worldSpace,
            emissionBursts: [],
            emissionOverDistance: constant(8),
            startSpeed: constant(0),
            shape: new PointEmitter(),
        }));
        const drive = ({emitter}: ParticleSystem, frame: number) =>
            emitter.position.set(frame * 0.3, Math.sin(frame / 5), 0);
        pair.play({frames: 23, drive}).expectSame();
        expect(records('first').some((first) => first > 0)).toBe(true);
        pair.dispose();
    });

    it('keep the newest end of the way in a ring buffer that one step overfills', () => {
        const pair = new Pair(() => ({
            looping: true,
            worldSpace: true,
            emissionBursts: [],
            emissionOverDistance: constant(40),
            maxParticles: 7,
            ringBufferMode: 'pauseUntilReplaced',
            startSpeed: constant(0),
            shape: new PointEmitter(),
        }));
        const drive = ({emitter}: ParticleSystem, frame: number) => emitter.position.set(frame * 0.6, 0, 0);
        pair.play({frames: 9, drive}).expectSame();
        pair.dispose();
    });

    it('take each step with its own settings, and the particles from the step they are born on', () => {
        const pair = new Pair(() => ({...bursts(), behaviors: moving()}));
        const drive = (system: ParticleSystem, frame: number) => {
            system.emitter.position.x = frame / 7;
            system.emitter.rotation.z = frame / 11;
        };
        // Three steps a frame, then frames that have none.
        pair.play({frames: 9, delta: 1 / 20, drive}).expectSame();
        pair.play({frames: 9, delta: 1 / 150, drive}).expectSame(6e-3);
        pair.dispose();
    });

    it('carry the particles over to the kernels of an edit', () => {
        const pair = new Pair(() => ({...bursts(), behaviors: moving().slice(0, 1)}));
        const delta = 1 / 30;
        const edit = (added: Behavior[], from: number) =>
            pair.systems.forEach(
                (system) => (system.behaviors = [...system.behaviors.slice(from), ...added.map((b) => b.clone())])
            );
        pair.play({frames: 7, delta}).expectSame();
        edit(moving().slice(1), 0);
        pair.play({frames: 9, delta}).expectSame();
        edit([], 2);
        pair.play({frames: 9, delta}).expectSame();
        pair.dispose();
    });

    it('take the steps that waited for the kernels of an edit by how the emitter stands', () => {
        const pair = new Pair(() => ({...bursts(), behaviors: moving().slice(0, 1)}));
        const drive = ({emitter}: ParticleSystem) => emitter.rotation.set(0.5, -0.3, 0.9);
        const delta = 1 / 30;
        pair.play({frames: 7, delta, drive}).expectSame();
        gpu.gpu.holdsCompiles = true;
        const waiting = gpu.gpu.ran('update').length;
        // Nothing here depends on the time: all of those steps take the settings of the edit.
        for (const behavior of moving().slice(2)) {
            pair.systems.forEach((system) => system.addBehavior(behavior.clone()));
            pair.play({frames: 2, delta, drive});
        }
        expect(gpu.gpu.ran('update')).toHaveLength(waiting);
        gpu.gpu.finishCompiles();
        pair.play({frames: 1, delta, drive}).expectSame();
        pair.dispose();
    });

    it('read the table of a mesh, with that of the noise after it', () => {
        const still = {frames: 6, delta: 1 / 60, drive: () => {}};
        const half = [0.5, 1, 1.5];
        const on = (scene: Scene): Parameters => ({
            emissionBursts: [{time: 0, count: constant(400), cycle: 1, interval: 0, probability: 1}],
            startSpeed: constant(1),
            startLife: constant(1),
            shape: new MeshSurfaceEmitter(MeshBuilder.CreateBox('box', {width: 1, height: 2, depth: 3}, scene)),
        });
        const plain = new Pair(on).play(still);
        const sides = new Set<string>();
        const [, born] = plain.drawn();
        expect(born).toHaveLength(400);
        for (const place of born) {
            const past = half.map((extent, axis) => Math.abs(place[axis]) - extent);
            const axis = past.findIndex((by) => by > 0.01);
            // Six steps along the way out of its side.
            expect(past[axis]).toBeCloseTo(0.1, 3);
            sides.add(`${axis} ${Math.sign(place[axis])}`);
        }
        expect(sides.size).toBe(6);
        plain.dispose();

        const noisy = new Pair((scene) => ({
            ...on(scene),
            behaviors: [new Noise(constant(1.5), constant(4), constant(1), constant(0.5))],
        })).play({...still, frames: 30});
        const [onCpu, onGpu] = noisy.drawn().map((rows) => rows.map((row) => row.slice(0, 3)));
        expect(onGpu).toHaveLength(400);
        for (const axis of [0, 1, 2]) {
            const [ours, theirs] = [onGpu, onCpu].map((rows) => spread(rows.map((row) => row[axis])));
            expect(theirs[1]).toBeGreaterThan(1.5);
            expect(Math.abs(ours[1] - theirs[1])).toBeLessThan(0.25 * theirs[1]);
        }
        noisy.dispose();
    });
});

describe('cameraOffset in the kernels', () => {
    const look = (scene: Scene, mode: number, rightHanded = false): void => {
        scene.useRightHandedSystem = rightHanded;
        const camera = new FreeCamera('eye', new Vector3(3, 4, -9), scene);
        camera.setTarget(Vector3.Zero());
        camera.mode = mode;
    };
    /** Moves the camera of every scene before each frame, as a player looking round. */
    const drive = (system: ParticleSystem, frame: number): void => {
        tilt(system);
        const scene = system.emitter.getScene();
        const camera = scene.activeCamera as FreeCamera;
        camera.position.x = 3 + frame / 4;
        scene.incrementRenderId();
        camera.computeWorldMatrix();
        camera.getViewMatrix(true);
    };
    const looks = {
        BillBoard: {renderMode: RenderMode.BillBoard},
        StretchedBillBoard: {
            renderMode: RenderMode.StretchedBillBoard,
            rendererEmitterSettings: {speedFactor: 0.2, lengthFactor: 1.5},
        },
        Mesh: {renderMode: RenderMode.Mesh},
        Beam: {renderMode: RenderMode.Beam, beamEnd: {x: 6, y: -1, z: 2}},
    };
    const {PERSPECTIVE_CAMERA, ORTHOGRAPHIC_CAMERA} = Camera;

    it.each(
        Object.entries(looks).flatMap(([name, settings]) =>
            [false, true].flatMap((worldSpace) => [
                [name, 'perspective', worldSpace, settings, PERSPECTIVE_CAMERA] as const,
                [name, 'orthographic', worldSpace, settings, ORTHOGRAPHIC_CAMERA] as const,
            ])
        )
    )('draws %s as the CPU does, through a %s camera, in world space: %s', (_n, _c, worldSpace, settings, mode) => {
        const {beamEnd, ...parameters} = settings as Parameters & {beamEnd?: ParticleSystem['beamEnd']};
        const pair = new Pair((scene) => {
            look(scene, mode);
            return {...parameters, worldSpace, cameraOffset: 1.5};
        });
        pair.systems.forEach((system) => (system.beamEnd = beamEnd));
        pair.play({frames: 5, drive}).expectSame();
        pair.systems.forEach((system) => (system.cameraOffset = -3));
        pair.play({frames: 4, drive}).expectSame();
        pair.dispose();
    });

    it('goes along the view of a right-handed scene too', () => {
        const pair = new Pair((scene) => {
            look(scene, ORTHOGRAPHIC_CAMERA, true);
            return {cameraOffset: 2};
        });
        pair.play({frames: 5, drive}).expectSame();
        pair.dispose();
    });

    it('moves nothing in a scene without a camera', () => {
        const pair = new Pair(() => ({cameraOffset: 2}));
        pair.play({frames: 5}).expectSame();
        const [onCpu] = pair.drawn();
        pair.systems.forEach((system) => (system.cameraOffset = 0));
        pair.play({frames: 1, delta: 0}).expectSame();
        expect(pair.drawn()[0]).toEqual(onCpu);
        pair.dispose();
    });

    it('is taken in while the system is paused and the camera moves, and costs nothing while unset', () => {
        const pair = new Pair((scene) => {
            look(scene, PERSPECTIVE_CAMERA);
            return {};
        });
        pair.play({frames: 5, drive});
        const [, system] = pair.systems;
        const source = () => system._simulation.simulation!['program'].updateSource;
        expect(source()).not.toContain('pull(');
        pair.systems.forEach((ps) => ps.pause());
        pair.play({frames: 1, drive});
        const dispatches = () => gpu.gpu.ran('update').length;
        const still = dispatches();
        pair.play({frames: 3, drive});
        expect(dispatches()).toBe(still);

        pair.systems.forEach((ps) => (ps.cameraOffset = 1));
        pair.play({frames: 3, drive}).expectSame();
        expect(source()).toContain('pull(');
        expect(dispatches()).toBe(still + 3);
        pair.dispose();
    });
});

/** One that goes by how the emitter stands at each step, and behaviors with a table each. */
function moving(): Behavior[] {
    return [
        new ApplyForce(v(0, 4, 9), constant(1), 'world'),
        new TurbulenceField(v(2, 3, 4), 2, v(3, 2, 1), v(0.5, 1, 0.3), 7),
        new SizeOverLife(curve(0.2, 1, 0.5, 2)),
        new ColorOverLife(ramp()),
    ];
}
