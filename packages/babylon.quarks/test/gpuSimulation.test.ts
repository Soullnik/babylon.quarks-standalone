import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {MeshBuilder} from '@babylonjs/core/Meshes/meshBuilder';
import {Scene} from '@babylonjs/core/scene';
import {
    ApplyCollision,
    ApplyForce,
    Behavior,
    Bezier,
    ColorOverLife,
    ConeEmitter,
    ConstantValue,
    createSeededRandom,
    EmissionState,
    ForceOverLife,
    FrameOverLife,
    Gradient,
    InheritVelocity,
    IntervalValue,
    Matrix4,
    Noise,
    PiecewiseBezier,
    PointEmitter,
    RandomBetweenCurves,
    RotationOverLife,
    SizeOverLife,
    SphereEmitter,
    SpriteParticle,
    SubEmitterInheritMask,
    TurbulenceField,
    ValueGenerator,
    Vector3,
    Vector3Function,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {gpuHash, gpuRoll, LIFE_ROLL} from '../src/gpu/gpuRandom';
import {GpuSimulation} from '../src/gpu/GpuSimulation';
import {GpuSpriteBatch} from '../src/gpu/GpuSpriteBatch';
import {lifeInSteps} from '../src/gpu/LifeLedger';
import {HEADER, RECORD} from '../src/gpu/ProgramBuilder';
import {WordWriter} from '../src/gpu/wordWriter';
import {MeshSurfaceEmitter} from '../src/MeshSurfaceEmitter';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import type {SpawnOverrides} from '../src/system/ParticleSpawner';
import {RenderMode} from '../src/VFXBatch';
import {
    computeModules,
    drawnFrom,
    FakeBuffer,
    FakeComputeEngine,
    FakeGpu,
    FakeLimits,
    loadCompute,
    particlesOf,
    settled,
    updatesOf,
} from './fakeCompute';
import {forceSet, restoreContext} from './internals';

const STEP = 1 / 60;

let engine: FakeComputeEngine;
let gpu: FakeGpu;
let scene: Scene;
let warn: jest.SpyInstance;
/** The simulations a test drives itself, which no system disposes. */
const driven: GpuSimulation[] = [];

function open(limits: Partial<FakeLimits> = {}): void {
    engine = new FakeComputeEngine(limits);
    gpu = engine.gpu;
    scene = new Scene(engine);
}

function close(): void {
    for (const simulation of driven.splice(0)) {
        simulation.dispose();
    }
    scene.dispose();
    engine.dispose();
}

/** The engine of a test that needs other limits than the ones every test starts with. */
async function reopen(limits: Partial<FakeLimits>): Promise<void> {
    close();
    open(limits);
    await loadCompute(engine);
}

beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    open();
});

afterEach(() => {
    close();
    // Whatever the test was about: nothing the GPU would refuse, and nothing left on it.
    expect(gpu.problems).toEqual([]);
    expect(gpu.liveBuffers).toEqual([]);
    warn.mockRestore();
    computeModules.broken = false;
});

/** What the library itself has warned of. */
function warnings(): string[] {
    return warn.mock.calls.map(([text]) => String(text)).filter((text) => text.startsWith('[babylon.quarks]'));
}

function makeSystem(parameters: Partial<ParticleSystemParameters> = {}): ParticleSystem {
    return new ParticleSystem({
        scene,
        duration: 1,
        looping: true,
        startLife: new ConstantValue(1),
        startSpeed: new ConstantValue(0),
        emissionOverTime: new ConstantValue(0),
        shape: new PointEmitter(),
        seed: 5,
        ...parameters,
    });
}

/** A simulation driven by hand, without the clock and the emission of the system it is of. */
function simulate(parameters: Partial<ParticleSystemParameters> = {}, expected = 10): GpuSimulation {
    const simulation = new GpuSimulation(makeSystem(parameters), expected);
    driven.push(simulation);
    return simulation;
}

const CALM: EmissionState = {
    burstIndex: 0,
    burstWaveIndex: 0,
    burstParticleIndex: 0,
    burstParticleCount: 0,
    isBursting: false,
    time: 0,
    waitEmiting: 0,
    travelDistance: 0,
};
const HERE = new Matrix4();

function spawn(simulation: GpuSimulation, count: number, overrides: Partial<SpawnOverrides> = {}): void {
    simulation.spawn(count, CALM, HERE, {
        position: undefined,
        addShapePosition: false,
        velocity: undefined,
        worldPosition: undefined,
        worldVelocity: undefined,
        life: undefined,
        size: undefined,
        color: undefined,
        ...overrides,
    });
}

function step(simulation: GpuSimulation, steps = 1): void {
    for (let i = 0; i < steps; i++) {
        simulation.step(STEP);
    }
}

/** Draws a frame: sends what is recorded and has the GPU run it. Returns how many instances are drawn. */
function draw(simulation: GpuSimulation, ahead = 0): number {
    const drawn = simulation.commit(ahead);
    engine.endFrame();
    return drawn;
}

/** The serial number and the age of each living particle, in slot order. */
function ages(of: GpuSimulation | ParticleSystem): Array<[serial: number, age: number]> {
    return particlesOf(of).map(({serial, age}) => [serial, age]);
}

function serials(of: GpuSimulation): number[] {
    return particlesOf(of).map(({serial}) => serial);
}

function bufferOf(simulation: GpuSimulation, name: string): FakeBuffer {
    const updates = updatesOf(simulation);
    return updates[updates.length - 1].buffers[name];
}

function flat(value: number): PiecewiseBezier {
    return new PiecewiseBezier([[new Bezier(value, value, value, value), 0]]);
}

describe('before there is a device', () => {
    // First in this file: Babylon's classes stay once they are loaded, and the last test loads them.
    it('fails when they cannot be loaded, and stays so', async () => {
        computeModules.broken = true;
        const simulation = simulate();
        expect(simulation.poll()).toBe('loading');
        await settled();
        spawn(simulation, 1);
        expect([simulation.poll(), simulation.commit()]).toEqual(['failed', 0]);
        expect(simulation.poll()).toBe('failed');
        expect(simulation.instances).toBeUndefined();
        simulation.dispose();
    });

    it('collects spawns and steps, and draws nothing', async () => {
        const simulation = simulate();
        spawn(simulation, 2);
        step(simulation, 3);
        expect([simulation.poll(), draw(simulation), simulation.live]).toEqual(['loading', 0, 2]);
        expect([simulation.started, simulation.instances, gpu.buffers]).toEqual([false, undefined, []]);
        await settled();
        expect([simulation.poll(), draw(simulation)]).toEqual(['ready', 2]);
        expect(simulation.started).toBe(true);
        expect(ages(simulation)).toEqual([
            [0, 3],
            [1, 3],
        ]);
    });
});

describe('with a device', () => {
    beforeEach(() => loadCompute(engine));

    describe('the steps of a frame', () => {
        it('run in one dispatch, each newborn from the step it is born on', () => {
            const simulation = simulate();
            spawn(simulation, 2);
            step(simulation, 2);
            spawn(simulation, 1);
            step(simulation);
            expect(draw(simulation)).toBe(3);
            expect(ages(simulation)).toEqual([
                [0, 3],
                [1, 3],
                [2, 1],
            ]);
            step(simulation);
            expect(draw(simulation)).toBe(3);
            expect(ages(simulation)).toEqual([
                [0, 4],
                [1, 4],
                [2, 2],
            ]);
            expect(gpu.ran('emit')).toHaveLength(1);
            expect(gpu.ran('update').map(({upload}) => [upload[HEADER.firstStep], upload[HEADER.steps]])).toEqual([
                [0, 3],
                [3, 1],
            ]);
        });

        it('are of 1/60 s each, however long a step the renderer allows', () => {
            const system = makeSystem({
                simulationTarget: 'gpu',
                emissionBursts: [{time: 0, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1}],
            });
            const renderer = new BatchedRenderer('renderer', scene);
            renderer.maxSimulationStep = 0.1;
            renderer.addSystem(system);
            renderer.update(STEP);
            renderer.update(5 * STEP);
            engine.endFrame();
            expect(ages(system)).toEqual([[0, 6]]);
            expect(system.simulationStep).toBe(STEP);
            renderer.dispose();
            system.dispose();
        });

        it('wait for the kernels to compile', () => {
            gpu.holdsCompiles = true;
            const simulation = simulate();
            spawn(simulation, 1);
            step(simulation, 5);
            expect([simulation.poll(), draw(simulation)]).toEqual(['loading', 0]);
            spawn(simulation, 1);
            step(simulation, 5);
            gpu.finishCompiles();
            expect(draw(simulation)).toBe(2);
            expect(ages(simulation)).toEqual([
                [0, 10],
                [1, 5],
            ]);
        });

        it('are no more than the queue holds: then they are sent, or time stops', () => {
            gpu.holdsCompiles = true;
            const simulation = simulate({startLife: new ConstantValue(10)});
            spawn(simulation, 1);
            for (let i = 0; i < 64; i++) {
                expect(simulation.makeRoom()).toBe(true);
                step(simulation);
            }
            expect(simulation.makeRoom()).toBe(false);
            gpu.finishCompiles();
            expect(simulation.makeRoom()).toBe(true);
            expect(simulation.started).toBe(true);
            step(simulation, 10);
            draw(simulation);
            expect(ages(simulation)).toEqual([[0, 74]]);
            expect(gpu.ran('update').map(({upload}) => upload[HEADER.steps])).toEqual([64, 10]);
        });

        it('sent twice in one frame read each their own records', () => {
            const simulation = simulate();
            spawn(simulation, 1);
            step(simulation, 3);
            const {submissions} = gpu;
            simulation.commit();
            expect(gpu.submissions).toBe(submissions);
            spawn(simulation, 2);
            step(simulation, 2);
            // A write lands before what is recorded already, which has to go out first.
            simulation.commit();
            expect(gpu.submissions).toBe(submissions + 1);
            engine.endFrame();
            expect(ages(simulation)).toEqual([
                [0, 5],
                [1, 2],
                [2, 2],
            ]);
        });

        it('carry each its own parameters', () => {
            const simulation = simulate({
                worldSpace: true,
                behaviors: [
                    new ApplyForce(new Vector3(0, 1, 0), new ConstantValue(1)),
                    new ForceOverLife(new ConstantValue(1), new ConstantValue(0), new ConstantValue(0), 'local'),
                ],
            });
            const system = simulation['system'];
            spawn(simulation, 1);
            for (const scale of [1, 2, 3]) {
                system.emitter.scaling.setAll(scale);
                system.emitter.computeWorldMatrix(true);
                system.motionScale = scale;
                step(simulation);
            }
            draw(simulation);
            const [{kernel, upload}] = updatesOf(simulation);
            const floats = new Float32Array(upload.buffer);
            const words = (k: number) => {
                const at = upload[HEADER.stepsAt] + k * kernel.stepWords;
                return Array.from(floats.subarray(at, at + 2), (word) => word * 60);
            };
            // The force's own factor, then the first of the matrix that turns the local one.
            expect([words(0), words(1), words(2)].flat()).toEqual(
                [1, 1, 2, 2, 3, 3].map((scale) => expect.closeTo(scale, 5))
            );
        });

        it('go up however many records there are', () => {
            gpu.holdsCompiles = true;
            const simulation = simulate({startLife: new ConstantValue(5)});
            simulation.poll();
            for (let i = 0; i < 64; i++) {
                spawn(simulation, 1);
                step(simulation);
            }
            gpu.finishCompiles();
            const frames = () => gpu.liveBuffers.filter(({label}) => label === 'quarks frame');
            expect(draw(simulation)).toBe(64);
            expect(ages(simulation)).toEqual(Array.from({length: 64}, (_, i) => [i, 64 - i]));
            expect(frames()).toHaveLength(1);
            expect(frames()[0].u32.length).toBeGreaterThan(1024);
            step(simulation);
            draw(simulation);
            expect(ages(simulation)[63]).toEqual([63, 2]);
        });
    });

    describe('a frame', () => {
        it('with nothing new in it is not sent again', () => {
            const simulation = simulate({worldSpace: false});
            const {emitter} = simulation['system'];
            spawn(simulation, 2);
            step(simulation);
            const sends = (ahead = 0) => {
                const before = gpu.ran('update').length;
                expect(draw(simulation, ahead)).toBe(2);
                return gpu.ran('update').length - before;
            };
            expect([sends(), sends(), sends()]).toEqual([1, 0, 0]);
            // The display has moved on between two steps, or the emitter has.
            expect([sends(0.5), sends(0.5), sends()]).toEqual([1, 0, 1]);
            emitter.position.x = 3;
            emitter.computeWorldMatrix(true);
            expect([sends(), sends()]).toEqual([1, 0]);
            spawn(simulation, 0);
            expect(sends()).toBe(0);
            expect(ages(simulation)).toEqual([
                [0, 1],
                [1, 1],
            ]);
        });

        it('with no particles sends nothing, and the steps are over', () => {
            const simulation = simulate();
            step(simulation, 100);
            expect(draw(simulation)).toBe(0);
            expect([gpu.executed, simulation.started]).toEqual([[], false]);
            spawn(simulation, 1);
            step(simulation, 2);
            draw(simulation);
            expect(ages(simulation)).toEqual([[0, 2]]);
        });

        it('leaves out particles that are gone before it is drawn', () => {
            const simulation = simulate({startLife: new IntervalValue(0, 0.05)});
            spawn(simulation, 5);
            spawn(simulation, 1, {life: 0.03});
            step(simulation, 6);
            expect(simulation.live).toBe(0);
            // Nor are the bounds asked for: a copy alone would land in the render pass Babylon has open.
            expect([simulation.commit(0), gpu.pendingCommands]).toEqual([0, 0]);
            expect(draw(simulation)).toBe(0);
            expect(gpu.executed).toEqual([]);
            spawn(simulation, 1, {life: 0.5});
            step(simulation, 1);
            expect(draw(simulation)).toBe(1);
            expect(ages(simulation)).toEqual([[6, 1]]);
        });

        it('draws where the particles are ahead of their last step', () => {
            gpu.newborn = ({velocity}) => (velocity[1] = 60);
            const simulation = simulate();
            spawn(simulation, 1);
            step(simulation, 2);
            draw(simulation, 0.25);
            expect([...bufferOf(simulation, 'instances').f32.subarray(0, 6)]).toEqual([0, 2.25, 0, 1, 1, 1]);
            step(simulation, 57);
            spawn(simulation, 1);
            step(simulation);
            // One is dead: an instance of no size.
            expect(draw(simulation)).toBe(2);
            expect([...bufferOf(simulation, 'instances').u32.subarray(0, 6)]).toEqual([0, 0, 0, 0, 0, 0]);
        });

        it('sends nothing for a system whose particles are all gone', () => {
            const simulation = simulate({startLife: new ConstantValue(0.1)});
            spawn(simulation, 3);
            step(simulation);
            expect(draw(simulation)).toBe(3);
            const {length} = gpu.executed;
            step(simulation, 6);
            expect([simulation.live, draw(simulation), gpu.executed.length]).toEqual([0, 0, length]);
            // Nor do the ones left in the buffer, which the GPU never saw die, come back with the next.
            spawn(simulation, 1);
            step(simulation);
            expect(draw(simulation)).toBe(1);
            step(simulation, 2);
            spawn(simulation, 4);
            step(simulation);
            expect(draw(simulation)).toBe(5);
            expect(serials(simulation)).toEqual([3, 4, 5, 6, 7]);
        });
    });

    describe('spawning', () => {
        /** For each record of a dispatch of newborns, how many it starts and the shape's numbers it reads. */
        function births(simulation: GpuSimulation): Array<[count: number, settings: number[]]>[] {
            return gpu.ran('emit').map(({upload}) => {
                const {recordWords, builder} = simulation['program'];
                const floats = new Float32Array(upload.buffer, upload.byteOffset, upload.length);
                const starts = Array.from({length: upload[HEADER.records]}, (_, i) => {
                    const at = upload[HEADER.recordsAt] + i * recordWords;
                    return [upload[at + RECORD.first], upload[at + RECORD.emitAt]];
                });
                return starts.map(([first, at], i) => [
                    (starts[i + 1]?.[0] ?? upload[HEADER.spawns]) - first,
                    [...floats.subarray(at, at + builder.emitBlock.size)],
                ]);
            });
        }

        it('reads the shape as it is at the call, and stores it once for the spawns that share it', () => {
            const shape = new SphereEmitter({radius: 1, thickness: 0});
            const simulation = simulate({shape, scalingMode: 'shape'});
            const {emitter} = simulation['system'];
            spawn(simulation, 4);
            spawn(simulation, 2);
            shape.radius = 5;
            spawn(simulation, 3);
            emitter.scaling.set(7, 7, 7);
            emitter.computeWorldMatrix(true);
            expect(emitter.matrixWorld).toBeDefined();
            spawn(simulation, 1);
            step(simulation);
            draw(simulation);
            const [records] = births(simulation);
            expect(records.map(([count]) => count)).toEqual([4, 2, 3, 1]);
            const [first, second, third, fourth] = records.map(([, settings]) => settings);
            expect(first).toContain(1);
            expect(second).toEqual(first);
            expect(third).toContain(5);
            expect([third.includes(7), fourth.includes(7)]).toEqual([false, true]);
            const {upload} = gpu.ran('emit')[0];
            const {builder} = simulation['program'];
            const shared = upload[HEADER.recordsAt] - HEADER.size - builder.frameBlock.size;
            expect(shared).toBe(3 * builder.emitBlock.size);
            // Only a spawn reads it: with nothing born, an edit is nothing to run the kernels for.
            shape.radius = 9;
            draw(simulation);
            expect(gpu.ran('update')).toHaveLength(1);
        });

        it('starts particles from the shape there was at the call when another takes its place', () => {
            const simulation = simulate({shape: new SphereEmitter({radius: 3})});
            const system = simulation['system'];
            expect(simulation.poll()).toBe('ready');
            spawn(simulation, 2);
            step(simulation);
            system.emitterShape = new ConeEmitter({radius: 4});
            const emitted = simulation['program'].emitSource;
            expect(simulation.refresh()).toBe(true);
            spawn(simulation, 1);
            step(simulation, 2);
            system.emitterShape = new PointEmitter();
            expect(simulation.refresh()).toBe(true);
            expect(draw(simulation)).toBe(3);
            const ran = gpu.ran('emit');
            expect(ran.map(({upload}) => upload[HEADER.spawns])).toEqual([2, 1]);
            // Written by the kernels of the sphere, before those of the cone took over.
            expect(ran.map(({kernel}) => kernel.source === emitted)).toEqual([true, false]);
            expect(ages(simulation)).toEqual([
                [0, 3],
                [1, 3],
                [2, 2],
            ]);
            expect(simulation.live).toBe(3);
        });

        it('starts them from the one there is once the kernels have compiled, when none have before', () => {
            gpu.holdsCompiles = true;
            const shape = new SphereEmitter({radius: 3});
            const simulation = simulate({shape});
            const system = simulation['system'];
            spawn(simulation, 2);
            shape.radius = 6;
            spawn(simulation, 1);
            simulation.poll();
            // Read by the same code: each keeps its own.
            system.behaviors = [new SizeOverLife(new PiecewiseBezier([[new Bezier(1, 1, 1, 1), 0]]))];
            expect(simulation.refresh()).toBe(true);
            gpu.finishCompiles();
            simulation.poll();
            gpu.finishCompiles();
            step(simulation);
            expect(draw(simulation)).toBe(3);
            const [records] = births(simulation);
            expect(records.map(([count, settings]) => [count, settings.includes(3)])).toEqual([
                [2, true],
                [1, false],
            ]);

            const other = simulate({shape});
            spawn(other, 2);
            other['system'].emitterShape = new ConeEmitter({radius: 4});
            other.refresh();
            other.poll();
            gpu.finishCompiles();
            step(other);
            expect(draw(other)).toBe(2);
            const [, [[count, settings]]] = births(other);
            expect([count, settings.includes(4)]).toEqual([2, true]);
        });

        it('takes nothing more in once time stands still for the kernels', () => {
            gpu.holdsCompiles = true;
            const system = makeSystem({simulationTarget: 'gpu', startLife: new ConstantValue(0.3)});
            const twin = makeSystem({startLife: new ConstantValue(0.3)});
            const renderer = new BatchedRenderer('hits', scene);
            renderer.addSystem(system);
            renderer.addSystem(twin);
            const frame = () => {
                for (const each of [system, twin]) {
                    each.emitParticles(10);
                }
                renderer.update(STEP);
                engine.endFrame();
            };
            for (let i = 0; i < 240; i++) {
                frame();
            }
            expect(system.particleNum).toBe(twin.particleNum);
            gpu.finishCompiles();
            for (let i = 0; i < 30; i++) {
                frame();
            }
            expect(system.particleNum).toBe(twin.particleNum);
            expect(particlesOf(system)).toHaveLength(twin.particleNum);
        });

        it('stops at maxParticles, and rounds a fraction up', () => {
            const simulation = simulate({maxParticles: 5});
            spawn(simulation, 2.2);
            expect(simulation.live).toBe(3);
            for (const none of [0, -3, NaN]) {
                spawn(simulation, none);
            }
            expect(simulation.live).toBe(3);
            spawn(simulation, 10);
            expect([simulation.live, simulation['system'].particleNum]).toEqual([5, 5]);
            step(simulation, 59);
            draw(simulation);
            expect(serials(simulation)).toEqual([0, 1, 2, 3, 4]);
            step(simulation);
            spawn(simulation, 1);
            expect(simulation.live).toBe(1);
        });

        it('keeps the count the GPU comes to, whatever the lives, with no slot given away early', () => {
            const random = createSeededRandom(3);
            const pick = (below: number) => Math.floor(random() * below);
            for (let round = 0; round < 6; round++) {
                const simulation = simulate({startLife: new IntervalValue(0.1 * round, 1.5), seed: round});
                /** The step each particle dies on, by its serial number. */
                let dies = new Map<number, number>();
                let serial = 0;
                let now = 0;
                const [low, high] = [6 * round, 90].map(Math.fround);
                const give = () => {
                    const count = 1 + pick(random() < 0.05 ? 300 : 12);
                    const life = random() < 0.4 ? random() * 3 : undefined;
                    spawn(simulation, count, {life});
                    for (let i = 0; i < count; i++, serial++) {
                        const roll = gpuRoll(gpuHash(simulation['seed'], serial), LIFE_ROLL);
                        const lasts =
                            life === undefined
                                ? Math.max(Math.fround(low + Math.fround((high - low) * roll)), 0.001)
                                : Math.fround(lifeInSteps(life));
                        dies.set(serial, now + Math.ceil(lasts) - 1);
                    }
                };
                for (let frame = 0; frame < 400; frame++) {
                    for (let commits = random() < 0.1 ? 2 : 1; commits > 0; commits--) {
                        for (let steps = pick(4); steps > 0; steps--) {
                            while (random() < 0.5) {
                                give();
                            }
                            step(simulation);
                            now++;
                        }
                        if (random() < 0.1) {
                            // Between two steps: drawn before it has lived one.
                            give();
                        }
                        simulation.commit(random());
                    }
                    if (random() < 0.8) {
                        // A slow device settles nothing for frames on end.
                        void gpu.settleReads();
                    }
                    engine.endFrame();
                    dies = new Map([...dies].filter(([, last]) => last >= now));
                    expect(simulation.live).toBe(dies.size);
                    const living = particlesOf(simulation);
                    const present = living.map((particle) => particle.serial).sort((a, b) => a - b);
                    expect(present.join()).toBe([...dies.keys()].join());
                    expect(living.every(({age, birth}) => age === now - birth)).toBe(true);
                    if (random() < 0.01) {
                        simulation.clear();
                        dies.clear();
                    } else if (random() < 0.02) {
                        simulation.restart();
                        dies.clear();
                        serial = 0;
                    }
                }
                expect(gpu.problems).toEqual([]);
            }
        });

        it('keeps the count through a system of its own, at any frame rate', () => {
            const renderer = new BatchedRenderer('play', scene);
            const random = createSeededRandom(8);
            const systems = [0, 1, 2].map((i) =>
                makeSystem({
                    simulationTarget: 'gpu',
                    startLife: new IntervalValue(0.05, 0.4 * (i + 1)),
                    emissionOverTime: new ConstantValue(100 * i),
                    emissionBursts: [
                        {time: 0.3, count: new ConstantValue(40), cycle: 3, interval: 0.1, probability: 1},
                    ],
                    worldSpace: i === 1,
                    maxParticles: i === 2 ? 60 : undefined,
                })
            );
            systems.forEach((system) => renderer.addSystem(system));
            for (let frame = 0; frame < 300; frame++) {
                renderer.update(random() * (random() < 0.1 ? 0.2 : 0.03));
                engine.endFrame();
                for (const system of systems) {
                    expect(particlesOf(system)).toHaveLength(system.particleNum);
                }
                if (frame % 90 === 89) {
                    systems[frame % 3].restart();
                    systems[(frame + 1) % 3].clear();
                }
            }
            expect(systems.map((system) => system.activeSimulationTarget)).toEqual(['gpu', 'gpu', 'gpu']);
            expect(new Set(renderer.batches).size).toBe(3);
        });
    });

    describe('starting over', () => {
        it('clears the particles before the next ones are written', () => {
            const simulation = simulate();
            spawn(simulation, 5);
            step(simulation);
            draw(simulation);
            spawn(simulation, 3);
            step(simulation);
            simulation.clear();
            expect([simulation.live, simulation['system'].particleNum]).toEqual([0, 0]);
            const {length} = gpu.executed;
            expect([draw(simulation), gpu.executed.length]).toEqual([0, length]);
            spawn(simulation, 2);
            step(simulation, 2);
            expect(draw(simulation)).toBe(2);
            // The three recorded before it never came to be.
            expect(ages(simulation)).toEqual([
                [8, 2],
                [9, 2],
            ]);
            step(simulation);
            draw(simulation);
            expect(particlesOf(simulation)).toHaveLength(2);
        });

        it('replays the same particles with a seed, and others without', () => {
            const rolls = (simulation: GpuSimulation) => {
                spawn(simulation, 3);
                step(simulation);
                draw(simulation);
                return particlesOf(simulation).map(({seed}) => seed);
            };
            for (const seed of [12, undefined]) {
                const simulation = simulate({seed});
                const first = rolls(simulation);
                expect(new Set(first).size).toBe(3);
                simulation.restart();
                expect(simulation.started).toBe(false);
                const again = rolls(simulation);
                if (seed === undefined) {
                    expect(again).not.toEqual(first);
                } else {
                    expect(again).toEqual(first);
                    expect(rolls(simulate({seed}))).toEqual(first);
                    expect(rolls(simulate({seed: 13}))).not.toEqual(first);
                }
            }
        });
    });

    describe('kernels for other settings', () => {
        /** Rebuilds for `behaviors`, and tells whether that was a new program. */
        function change(simulation: GpuSimulation, ...behaviors: ParticleSystem['behaviors']): boolean {
            simulation['system'].behaviors = behaviors;
            expect(simulation.isCurrent()).toBe(false);
            const supported = simulation.refresh();
            expect(simulation.isCurrent()).toBe(true);
            return supported;
        }

        it('take the particles over when they are kept the same way', () => {
            const simulation = simulate();
            spawn(simulation, 3);
            step(simulation, 4);
            draw(simulation);
            const particles = bufferOf(simulation, 'particles');
            const {length} = gpu.liveBuffers;
            expect(change(simulation, new SizeOverLife(flat(1)))).toBe(true);
            expect(simulation.live).toBe(3);
            step(simulation);
            expect(draw(simulation)).toBe(3);
            expect(bufferOf(simulation, 'particles')).toBe(particles);
            expect(ages(simulation)).toEqual([
                [0, 5],
                [1, 5],
                [2, 5],
            ]);
            // One more than before: the curve's table. Without it, as many again.
            expect(gpu.liveBuffers).toHaveLength(length + 1);
            change(simulation);
            step(simulation);
            draw(simulation);
            expect(gpu.liveBuffers).toHaveLength(length);
            expect(simulation.refresh()).toBe(true);
            expect(gpu.liveBuffers).toHaveLength(length);
        });

        it('draw them again though no step has passed', () => {
            gpu.newborn = ({position}) => (position[0] = 4);
            const size = new SizeOverLife(flat(1));
            const simulation = simulate({behaviors: [size]});
            spawn(simulation, 1);
            step(simulation);
            draw(simulation);
            for (const behaviors of [[], [size]]) {
                change(simulation, ...behaviors);
                expect(draw(simulation)).toBe(1);
                expect(bufferOf(simulation, 'instances').f32[0]).toBe(4);
                expect(ages(simulation)).toEqual([[0, 1]]);
            }
        });

        it('take them over when they are kept in another way, with what is new to them', () => {
            gpu.newborn = ({serial, position}) => (position[0] = 10 + serial);
            const simulation = simulate({behaviors: [new Noise(new ConstantValue(1), new ConstantValue(1))]});
            const wordsOf = () => updatesOf(simulation).pop()!.kernel.particleWords;
            spawn(simulation, 3);
            step(simulation, 4);
            draw(simulation);
            const old = wordsOf();
            const {length} = gpu.liveBuffers;
            expect(change(simulation, new RotationOverLife(new ConstantValue(1)))).toBe(true);
            // Steps and spawns from before the change are not lost either.
            step(simulation);
            spawn(simulation, 1);
            expect(change(simulation)).toBe(true);
            step(simulation);
            expect([simulation.live, draw(simulation)]).toEqual([4, 4]);
            expect(ages(simulation)).toEqual([
                [0, 6],
                [1, 6],
                [2, 6],
                [3, 1],
            ]);
            const {f32} = bufferOf(simulation, 'instances');
            const words = updatesOf(simulation).pop()!.kernel.instanceWords;
            expect([0, 1, 2, 3].map((slot) => f32[slot * words])).toEqual([10, 11, 12, 13]);
            // Two tables less: the noise fields.
            expect(gpu.liveBuffers).toHaveLength(length - 1);
            // What the noise has done to them they keep until they are gone, should it come back.
            expect(wordsOf()).toBe(old);
            simulation.restart();
            expect(simulation.refresh()).toBe(true);
            spawn(simulation, 1);
            step(simulation);
            draw(simulation);
            expect(wordsOf()).toBeLessThan(old);
        });

        it('leave the particles standing while they compile, also with births that need more room', () => {
            for (const parameters of [{}, {ringBufferMode: 'pauseUntilReplaced' as const, maxParticles: 1000}]) {
                const simulation = simulate(parameters);
                spawn(simulation, 200);
                step(simulation);
                expect(draw(simulation)).toBe(200);
                const {instances} = simulation;
                gpu.holdsCompiles = true;
                spawn(simulation, 100);
                change(simulation, new RotationOverLife(new ConstantValue(1)));
                for (let frame = 0; frame < 5; frame++) {
                    step(simulation);
                    expect([draw(simulation), simulation.live]).toEqual([200, 300]);
                    expect(simulation.instances).toBe(instances);
                }
                gpu.finishCompiles();
                step(simulation);
                expect(draw(simulation)).toBe(300);
                expect(particlesOf(simulation)).toHaveLength(300);
                // They go on growing.
                spawn(simulation, 500);
                step(simulation);
                expect([draw(simulation), particlesOf(simulation).length]).toEqual([800, 800]);
                change(simulation);
                gpu.holdsCompiles = false;
                gpu.finishCompiles();
            }
        });

        it('leave a frame that is recorded as it was, with births between it and the change', () => {
            const simulation = simulate();
            spawn(simulation, 3);
            step(simulation, 4);
            simulation.commit(0);
            spawn(simulation, 2);
            change(simulation, new RotationOverLife(new ConstantValue(1)));
            engine.endFrame();
            step(simulation);
            expect(draw(simulation)).toBe(5);
            expect(ages(simulation)).toEqual([
                [0, 5],
                [1, 5],
                [2, 5],
                [3, 1],
                [4, 1],
            ]);
        });

        it('start the queued newborns on the shape there is now when its tables are others', () => {
            gpu.holdsCompiles = true;
            const surface = (size: number, faces: number) =>
                new MeshSurfaceEmitter(
                    faces === 12
                        ? MeshBuilder.CreateBox('box', {size}, scene)
                        : MeshBuilder.CreatePlane('plane', {size}, scene)
                );
            for (const [before, after] of [
                [12, 2],
                [2, 12],
            ]) {
                // Not the kernels of the time before, which have compiled.
                const behaviors = before === 2 ? [new SizeOverLife(flat(1))] : [];
                const simulation = simulate({shape: surface(1, before), behaviors});
                spawn(simulation, 40);
                step(simulation);
                expect(simulation.poll()).toBe('loading');
                simulation['system'].emitterShape = surface(1, after);
                expect(simulation.refresh()).toBe(true);
                gpu.finishCompiles();
                expect(draw(simulation)).toBe(40);
                const {upload} = gpu.ran('emit').pop()!;
                const {emitBlock} = simulation['program'].builder;
                const words = new WordWriter();
                emitBlock.appendTo(words);
                const at = upload[upload[HEADER.recordsAt] + RECORD.emitAt];
                expect([...upload.subarray(at, at + emitBlock.size)]).toEqual([...words.u32.subarray(0, words.length)]);
            }
        });

        it('roll as those of a new system once it starts over, whatever was edited before', () => {
            const force = () => new ApplyForce(new Vector3(0, 1, 0), new IntervalValue(1, 9));
            const jitter = () => new Noise(new ConstantValue(1), new ConstantValue(1));
            /** The numbers of the rolls, and all else that holds for a frame. */
            const play = (simulation: GpuSimulation) => {
                spawn(simulation, 3);
                step(simulation, 2);
                draw(simulation);
                const {upload, kernel} = updatesOf(simulation).pop()!;
                const {size} = simulation['program'].builder.frameBlock;
                return [kernel.source, ...upload.subarray(HEADER.size, HEADER.size + size)];
            };
            const simulation = simulate({behaviors: [force()]});
            const first = play(simulation);
            const {program} = simulation as unknown as {program: object};
            simulation.restart();
            expect(simulation.refresh()).toBe(true);
            // Nothing was edited: nothing is written.
            expect(simulation['program']).toBe(program);
            expect(play(simulation)).toEqual(first);

            for (const behaviors of [[jitter(), force()], [force()], [jitter()], [], [force()]]) {
                change(simulation, ...behaviors);
                play(simulation);
            }
            expect(play(simulation)).not.toEqual(first);
            simulation.restart();
            expect(simulation.refresh()).toBe(true);
            expect(play(simulation)).toEqual(first);

            // Nor does an edit count that no particle was there to see.
            change(simulation, jitter());
            simulation.clear();
            change(simulation, force());
            expect(play(simulation)).toEqual(first);
        });

        it('keep what was recorded before anything was drawn', () => {
            const simulation = simulate();
            spawn(simulation, 3, {life: 0.5});
            step(simulation);
            change(simulation, new SizeOverLife(flat(1)));
            step(simulation);
            expect([simulation.live, draw(simulation)]).toEqual([3, 3]);
            expect(ages(simulation)).toEqual([
                [0, 2],
                [1, 2],
                [2, 2],
            ]);
            // Not the second the system gives them.
            const steps = lifeInSteps(0.5);
            expect(new Set(particlesOf(simulation).map(({life}) => life))).toEqual(new Set([Math.fround(steps)]));
            step(simulation, Math.ceil(steps) - 2);
            expect([simulation.live, draw(simulation)]).toEqual([0, 0]);
        });

        it('drop the ones drawn when a ring buffer starts or ends, and keep those that wait', () => {
            const simulation = simulate({maxParticles: 5});
            spawn(simulation, 3);
            step(simulation);
            draw(simulation);
            spawn(simulation, 2);
            step(simulation);
            const system = simulation['system'];
            system.ringBufferMode = 'pauseUntilReplaced';
            expect([simulation.refresh(), simulation.live, system.particleNum]).toEqual([true, 2, 2]);
            step(simulation, 100);
            draw(simulation);
            expect(serials(simulation)).toEqual([3, 4]);
            spawn(simulation, 1);
            system.ringBufferMode = 'disabled';
            expect([simulation.refresh(), simulation.live]).toEqual([true, 1]);
            step(simulation);
            draw(simulation);
            expect(ages(simulation)).toEqual([[5, 1]]);
        });

        it('leave out of a ring buffer that starts the newborns whose life ended while they waited', () => {
            for (const [life, count] of [
                [new ConstantValue(0.1), 3],
                [new IntervalValue(0.05, 1), 40],
            ] as const) {
                gpu.holdsCompiles = true;
                const simulation = simulate({startLife: life, maxParticles: 1000, seed: 11});
                const system = simulation['system'];
                system.simulationTarget = 'gpu';
                for (let i = 0; i < 20; i++) {
                    spawn(simulation, count);
                    step(simulation);
                }
                const {live} = simulation;
                expect(live).toBeGreaterThan(count);
                expect(live).toBeLessThan(20 * count);
                system.ringBufferMode = 'pauseUntilReplaced';
                expect([simulation.refresh(), simulation.live, system.particleNum]).toEqual([true, live, live]);
                // Counted by what the kernels make of them, with the numbers and so the lives they had.
                simulation.poll();
                gpu.finishCompiles();
                step(simulation);
                expect(draw(simulation)).toBeGreaterThanOrEqual(live);
                const particles = particlesOf(simulation);
                expect(particles).toHaveLength(live);
                expect(new Set(serials(simulation)).size).toBe(live);
                for (const {serial, age, life: steps} of particles) {
                    const lived = 20 - Math.floor(serial / count);
                    expect(Math.ceil(steps)).toBeGreaterThan(lived);
                    // The ring holds one at the end of its life.
                    expect(age).toBe(Math.min(lived + 1, steps));
                }
                gpu.holdsCompiles = false;
            }
            // Nothing is left to hold of what has died to the last.
            gpu.holdsCompiles = true;
            const over = simulate({startLife: new ConstantValue(0.1), maxParticles: 50});
            spawn(over, 30);
            step(over, 10);
            over['system'].ringBufferMode = 'pauseUntilReplaced';
            expect([over.refresh(), over.live, over['waiting']]).toEqual([true, 0, 0]);
        });

        it('start the queued newborns on the shape they were born with when the emit kernel is the same', () => {
            const field = () =>
                new TurbulenceField(new Vector3(1, 1, 1), 2, new Vector3(1, 1, 1), new Vector3(1, 1, 1));
            for (const before of [[], [new RotationOverLife(new ConstantValue(1))]]) {
                gpu.holdsCompiles = true;
                const shape = new SphereEmitter({radius: 1});
                const simulation = simulate({shape, behaviors: before});
                for (let radius = 1; radius <= 4; radius++) {
                    shape.radius = radius;
                    spawn(simulation, 2);
                    step(simulation);
                }
                change(simulation, ...before, field());
                simulation.poll();
                gpu.finishCompiles();
                expect(draw(simulation)).toBe(8);
                const {upload} = gpu.ran('emit').pop()!;
                const {recordWords} = simulation['program'];
                const {size} = simulation['program'].builder.emitBlock;
                const floats = new Float32Array(upload.buffer, upload.byteOffset, upload.length);
                for (let i = 0; i < 4; i++) {
                    const at = upload[upload[HEADER.recordsAt] + i * recordWords + RECORD.emitAt];
                    expect([...floats.subarray(at, at + size)]).toContain(i + 1);
                }
            }
        });

        it('show nothing of particles long dead when others are born before they have compiled', () => {
            const renderer = new BatchedRenderer('hits', scene);
            const system = makeSystem({simulationTarget: 'gpu', startLife: new ConstantValue(0.1)});
            renderer.addSystem(system);
            const frame = (count = 1) => {
                for (let i = 0; i < count; i++) {
                    renderer.update(STEP);
                    engine.endFrame();
                }
            };
            const visible = () => renderer.batches[0].mesh.isVisible;
            system.emitParticles(20);
            frame(2);
            expect(visible()).toBe(true);
            gpu.holdsCompiles = true;
            system.behaviors = [new RotationOverLife(new ConstantValue(1))];
            // Those alive stand still until they die.
            frame();
            expect(visible()).toBe(true);
            frame(10);
            expect([system.particleNum, visible()]).toEqual([0, false]);
            system.emitParticles(1);
            frame();
            expect([system.particleNum, visible()]).toEqual([1, false]);
            gpu.finishCompiles();
            frame();
            expect([particlesOf(system).length, visible()]).toEqual([1, true]);
        });

        it('hold a play that had not begun until they are compiled', () => {
            const renderer = new BatchedRenderer('play', scene);
            const system = makeSystem({
                simulationTarget: 'gpu',
                emissionBursts: [{time: 0, count: new ConstantValue(7), cycle: 1, interval: 1, probability: 1}],
            });
            renderer.addSystem(system);
            gpu.holdsCompiles = true;
            renderer.update(STEP);
            engine.endFrame();
            expect(system.particleNum).toBe(7);
            system.behaviors = [new RotationOverLife(new ConstantValue(1))];
            renderer.update(STEP);
            expect(system.particleNum).toBe(7);
            gpu.finishCompiles();
            renderer.update(STEP);
            engine.endFrame();
            expect(particlesOf(system)).toHaveLength(7);
        });

        it('are none when the GPU cannot run the system as it is', () => {
            const simulation = simulate();
            expect(simulation.unsupported).toEqual([]);
            simulation['system'].trails = {};
            expect(simulation.refresh()).toBe(false);
            expect(simulation.unsupported).toEqual(['trails behind the particles']);
            simulation['system'].trails = undefined;
            expect(simulation.refresh()).toBe(true);
            expect(simulation.unsupported).toEqual([]);
        });

        it('write instances as the batch draws them', () => {
            const simulation = simulate();
            const system = simulation['system'];
            spawn(simulation, 1);
            step(simulation);
            draw(simulation);
            const kernels = gpu.ran('update').map(({kernel}) => kernel);
            const {layout} = simulation;
            expect(kernels[0].instanceWords).toBe(12);
            expect(simulation.refreshLayout()).toBe(true);
            expect(simulation.layout).toBe(layout);
            system.renderMode = RenderMode.StretchedBillBoard;
            expect(simulation.refreshLayout()).toBe(true);
            expect(simulation.layout.map(([kind]) => kind)).toContain('velocity');
            spawn(simulation, 1);
            step(simulation);
            draw(simulation);
            expect(gpu.ran('update')[1].kernel.instanceWords).toBe(16);
            system.renderMode = RenderMode.Trail;
            expect(simulation.refreshLayout()).toBe(false);
            expect(simulation.unsupported).toContain('trails');
        });

        it('fail for good when they do not compile', () => {
            jest.spyOn(console, 'error').mockImplementation(() => {});
            gpu.failing = ({kind}) => kind === 'update';
            const simulation = simulate();
            spawn(simulation, 1);
            step(simulation);
            expect([simulation.poll(), draw(simulation)]).toEqual(['loading', 0]);
            expect([simulation.poll(), draw(simulation)]).toEqual(['failed', 0]);
            gpu.failing = () => false;
            gpu.finishCompiles();
            expect(simulation.poll()).toBe('failed');
            simulation.dispose();
            expect(gpu.liveBuffers).toEqual([]);
        });
    });

    describe('the buffers', () => {
        const capacity = (simulation: GpuSimulation) =>
            bufferOf(simulation, 'particles').u32.length / updatesOf(simulation)[0].kernel.particleWords;

        function start(simulation: GpuSimulation, count = 1): number {
            spawn(simulation, count);
            step(simulation);
            draw(simulation);
            return capacity(simulation);
        }

        it('start out as large as the system is likely to need', () => {
            expect(start(simulate({}, 3))).toBe(256);
            expect(start(simulate({}, 1000.2))).toBe(1001);
            expect(start(simulate({}, 1e9))).toBeLessThan(2 ** 25);
            // A ring is as large as it gets.
            expect(start(simulate({ringBufferMode: 'pauseUntilReplaced', maxParticles: 40}))).toBe(40);
        });

        it('grow with the particles in them', () => {
            gpu.newborn = ({serial, position}) => (position[0] = serial);
            const simulation = simulate({startLife: new ConstantValue(2)});
            expect(start(simulation, 200)).toBe(256);
            step(simulation, 3);
            draw(simulation);
            spawn(simulation, 100);
            step(simulation);
            expect(draw(simulation)).toBe(300);
            expect(capacity(simulation)).toBe(512);
            expect(ages(simulation)).toEqual(Array.from({length: 300}, (_, i) => [i, i < 200 ? 5 : 1]));
            const {f32} = bufferOf(simulation, 'instances');
            const words = gpu.ran('update')[0].kernel.instanceWords;
            expect(Array.from({length: 300}, (_, i) => f32[i * words])).toEqual(Array.from({length: 300}, (_, i) => i));
            // More than twice as many at once.
            spawn(simulation, 5000);
            step(simulation);
            draw(simulation);
            expect(capacity(simulation)).toBe(5300);
            expect(simulation.live).toBe(particlesOf(simulation).length);
            // The buffers they were in, and the copies' parameters, are gone.
            expect(gpu.liveBuffers.map(({label}) => label).sort()).toEqual([
                'quarks frame',
                'quarks instances',
                'quarks measured',
                'quarks particles',
            ]);
        });

        it('have nothing to copy before the first particles', () => {
            const simulation = simulate();
            expect(start(simulation, 1000)).toBe(1000);
            expect(gpu.ran('copy')).toEqual([]);
            expect(particlesOf(simulation)).toHaveLength(1000);
        });

        it('are as large as the device allows, which is told once', async () => {
            const words = 32;
            await reopen({maxStorageBufferBindingSize: 300 * words * 4});
            const simulation = simulate({startLife: new ConstantValue(0.1)});
            const most = start(simulation, 1000);
            expect(gpu.ran('update')[0].kernel.particleWords).toBeLessThanOrEqual(words);
            expect(most).toBeGreaterThanOrEqual(300);
            expect(most).toBeLessThan(1000);
            expect(serials(simulation)).toEqual(Array.from({length: most}, (_, i) => i));
            expect(warnings()).toEqual([
                expect.stringContaining(`takes all ${most} places that this GPU's buffers have`),
            ]);
            spawn(simulation, 5);
            step(simulation);
            draw(simulation);
            expect(particlesOf(simulation)).toHaveLength(most);
            expect(warnings()).toHaveLength(1);
            // Their slots are given again once they are over.
            step(simulation, 6);
            draw(simulation);
            spawn(simulation, 20);
            step(simulation);
            draw(simulation);
            expect(particlesOf(simulation)).toHaveLength(20);
        });

        describe('of a system at its maxParticles', () => {
            /** Plays 200 frames; the slots the buffers have by then, and how many particles there are on average. */
            const played = (maxParticles: number, rate: number, life: number) => {
                const system = makeSystem({
                    simulationTarget: 'gpu',
                    emissionOverTime: new ConstantValue(rate),
                    startLife: new ConstantValue(life),
                    maxParticles,
                });
                const renderer = new BatchedRenderer('full', scene);
                renderer.addSystem(system);
                let sum = 0;
                for (let i = 0; i < 200; i++) {
                    renderer.update(STEP);
                    engine.endFrame();
                    sum += i < 100 ? 0 : system.particleNum;
                }
                const simulation = system._simulation.simulation!;
                const most = simulation['deviceLimit'];
                const slots = simulation['slots'].size;
                renderer.dispose();
                system.dispose();
                return {slots, most, mean: sum / 100};
            };

            it('have room for a step of births more, not twice as many', () => {
                expect(played(1000, 6000, 0.31)).toMatchObject({slots: 1250, mean: 1000});
                expect(played(1000, 3000, 2)).toMatchObject({slots: 1250, mean: 1000});
            });

            it('are not short of places when the device has no more than that', async () => {
                await reopen({maxStorageBufferBindingSize: 65536});
                const {most} = played(10, 100, 0.3);
                expect(most).toBeLessThan(1000);
                expect(played(most, 6000, 0.31)).toMatchObject({slots: most, most});
                expect(warnings()).toEqual([]);
                // With some to spare, as many of the dying leave their place as there are.
                expect(played(most - 20, 6000, 0.31)).toMatchObject({slots: most, most});
                expect(warnings()).toEqual([]);
            });
        });

        const noise = () => new Noise(new ConstantValue(1), new ConstantValue(1), new ConstantValue(1));

        it.each([false, true])('move into what an edit leaves room for, a ring buffer: %s', async (ringed) => {
            // 350 particles of 24 words, or 300 of 28.
            await reopen({maxStorageBufferBindingSize: 300 * 28 * 4});
            const edited = (count: number, startLife = new ConstantValue(100)) => {
                const simulation = simulate({
                    startLife,
                    shape: new SphereEmitter({radius: 1}),
                    ...(ringed ? {ringBufferMode: 'pauseUntilReplaced', maxParticles: 5000} : {}),
                });
                start(simulation, 200);
                spawn(simulation, count - 200);
                step(simulation);
                draw(simulation);
                expect([particlesOf(simulation).length, simulation['slots'].size]).toEqual([count, 350]);
                simulation['system'].behaviors.push(noise());
                expect(simulation.refresh()).toBe(true);
                step(simulation);
                draw(simulation);
                return simulation;
            };
            for (const count of [260, 300]) {
                const simulation = edited(count);
                expect(serials(simulation)).toEqual(Array.from({length: count}, (_, i) => i));
                expect([simulation.live, simulation['slots'].size]).toEqual([count, 300]);
            }
            expect(warnings()).toEqual(ringed ? [expect.stringContaining('takes all 300 places')] : []);
            warn.mockClear();
            // Not all of them any more: a ring gives up its oldest, others have no order to go by.
            const over = edited(310);
            const kept = ringed ? 300 : 0;
            expect(serials(over)).toEqual(Array.from({length: kept}, (_, i) => i + 10));
            expect([over.live, over['system'].particleNum]).toEqual([kept, kept]);
            expect(warnings()).toEqual([
                expect.stringContaining(
                    ringed ? 'takes all 300 places' : '300 places, and its 310 particles are spread over more'
                ),
            ]);
            spawn(over, 20);
            step(over);
            draw(over);
            expect(particlesOf(over)).toHaveLength(Math.min(kept + 20, 300));
        });

        it('are not held to how many there once were by an edit', async () => {
            await reopen({maxStorageBufferBindingSize: 300 * 28 * 4});
            /** 20 that last and 320 that do not, one after the other, and an edit in the frame after those died. */
            const edited = (lives: number[]) => {
                const simulation = simulate();
                for (const life of lives) {
                    spawn(simulation, life === LASTING ? 20 : 320, {life});
                }
                step(simulation);
                draw(simulation);
                expect(simulation['slots'].size).toBeGreaterThan(300);
                step(simulation, 10);
                draw(simulation);
                expect(simulation.live).toBe(20);
                simulation['system'].behaviors.push(noise());
                expect(simulation.refresh()).toBe(true);
                step(simulation);
                draw(simulation);
                return simulation;
            };
            const LASTING = 100;
            const first = edited([LASTING, 0.1]);
            expect([first.live, serials(first)]).toEqual([20, Array.from({length: 20}, (_, i) => i)]);
            expect(warnings()).toEqual([]);
            // In places the smaller buffers do not have, they are lost, however few: nothing moves them.
            const last = edited([0.1, LASTING]);
            expect([last.live, serials(last)]).toEqual([0, []]);
            expect(warnings()).toEqual([expect.stringContaining('300 places, and its 20 particles are spread over')]);
        });

        it('hold no more than one dispatch can visit', async () => {
            await reopen({maxComputeWorkgroupsPerDimension: 5});
            expect(start(simulate({}, 1e6))).toBe(320);
            const full = simulate();
            spawn(full, 200, {life: 0.5});
            spawn(full, 200, {life: 2});
            step(full);
            draw(full);
            // What there was no room for is not counted either.
            expect([full.live, particlesOf(full).length]).toEqual([320, 320]);
            step(full, 40);
            draw(full);
            expect([full.live, particlesOf(full).length]).toEqual([120, 120]);
            expect(start(simulate({ringBufferMode: 'pauseUntilReplaced', maxParticles: 1000}, 1000))).toBe(320);
        });
    });

    describe('a ring buffer', () => {
        function ring(maxParticles: number, parameters: Partial<ParticleSystemParameters> = {}): GpuSimulation {
            return simulate({
                ringBufferMode: 'pauseUntilReplaced',
                maxParticles,
                startLife: new ConstantValue(0.1),
                ...parameters,
            });
        }

        it('keeps its particles until others take their places in turn', () => {
            const simulation = ring(4);
            spawn(simulation, 3);
            step(simulation, 20);
            expect([draw(simulation), simulation.live]).toEqual([3, 3]);
            expect(particlesOf(simulation).map(({age, life}) => age === life)).toEqual([true, true, true]);
            spawn(simulation, 3);
            step(simulation);
            expect([draw(simulation), simulation.live]).toEqual([4, 4]);
            expect(ages(simulation)).toEqual([
                [4, 1],
                [5, 1],
                [2, expect.closeTo(6.001, 4)],
                [3, 1],
            ]);
        });

        it('writes only the last of more newborns than it has room for', () => {
            const simulation = ring(4);
            spawn(simulation, 9);
            expect(simulation.live).toBe(4);
            step(simulation);
            spawn(simulation, 3);
            step(simulation);
            spawn(simulation, 2);
            step(simulation);
            draw(simulation);
            expect(gpu.ran('emit').map(({upload}) => upload[HEADER.spawns])).toEqual([4]);
            // Four, three and two, of which the first five went at once.
            expect(ages(simulation)).toEqual([
                [5, 2],
                [6, 2],
                [7, 1],
                [8, 1],
            ]);
        });

        it('starts at its first slot again once cleared', () => {
            const simulation = ring(5);
            spawn(simulation, 3);
            step(simulation);
            draw(simulation);
            simulation.clear();
            spawn(simulation, 2);
            step(simulation);
            expect(draw(simulation)).toBe(2);
            expect(particlesOf(simulation).map(({slot, serial}) => [slot, serial])).toEqual([
                [0, 3],
                [1, 4],
            ]);
        });

        it('is drawn from its new buffers when resized between two steps', () => {
            gpu.newborn = ({serial, position}) => (position[0] = serial);
            const simulation = ring(3);
            spawn(simulation, 3);
            step(simulation);
            draw(simulation);
            simulation['system'].maxParticles = 2;
            // As on the CPU, it is a step that makes it smaller.
            expect([draw(simulation), simulation.live]).toEqual([3, 3]);
            step(simulation);
            expect([draw(simulation), simulation.live]).toEqual([2, 2]);
            const {f32} = bufferOf(simulation, 'instances');
            expect([f32[0], f32[gpu.ran('update')[0].kernel.instanceWords]]).toEqual([1, 2]);
        });

        it('has no more particles than it counts when maxParticles grows over newborns that wait', () => {
            const simulation = ring(5);
            const system = simulation['system'];
            spawn(simulation, 5);
            step(simulation);
            draw(simulation);
            for (let i = 0; i < 3; i++) {
                spawn(simulation, 5);
            }
            system.maxParticles = 100;
            step(simulation);
            draw(simulation);
            expect(simulation.live).toBe(5);
            expect(serials(simulation)).toEqual([15, 16, 17, 18, 19]);

            // Made smaller for a step, and larger again before a frame is drawn.
            system.maxParticles = 2;
            step(simulation);
            system.maxParticles = 5;
            step(simulation);
            draw(simulation);
            expect(simulation.live).toBe(2);
            expect(serials(simulation)).toEqual([18, 19]);
        });

        it('counts and holds as many as one on the CPU, whatever becomes of maxParticles and when', () => {
            const random = createSeededRandom(8);
            const pick = (below: number) => Math.floor(random() * below);
            const renderer = new BatchedRenderer('rings', scene);
            const [cpu, onGpu] = (['cpu', 'gpu'] as const).map((simulationTarget) => {
                const system = makeSystem({
                    simulationTarget,
                    ringBufferMode: 'pauseUntilReplaced',
                    maxParticles: 5,
                    startLife: new ConstantValue(0.1),
                });
                renderer.addSystem(system);
                return system;
            });
            const wrong: number[][] = [];
            for (let frame = 0; frame < 600; frame++) {
                for (let edits = pick(4); edits > 0; edits--) {
                    if (random() < 0.3) {
                        cpu.maxParticles = onGpu.maxParticles = 1 + pick(40);
                    } else if (random() < 0.1) {
                        for (const system of [cpu, onGpu]) {
                            if (system.paused) {
                                system.play();
                            } else {
                                system.pause();
                            }
                        }
                    } else {
                        const count = 1 + pick(12);
                        cpu.emitParticles(count);
                        onGpu.emitParticles(count);
                    }
                }
                renderer.update(STEP * pick(3));
                engine.endFrame();
                const counts = [cpu.particleNum, onGpu.particleNum, particlesOf(onGpu).length];
                if (new Set(counts).size > 1) {
                    wrong.push([frame, ...counts]);
                }
            }
            expect(wrong).toEqual([]);
        });

        it('takes its newest particles along when maxParticles changes', () => {
            const simulation = ring(5);
            const system = simulation['system'];
            spawn(simulation, 5);
            step(simulation);
            draw(simulation);
            spawn(simulation, 2);
            step(simulation);
            draw(simulation);
            expect(serials(simulation)).toEqual([5, 6, 2, 3, 4]);
            system.maxParticles = 3;
            step(simulation);
            expect([draw(simulation), simulation.live]).toEqual([3, 3]);
            expect(serials(simulation)).toEqual([4, 5, 6]);
            system.maxParticles = 6;
            spawn(simulation, 1);
            step(simulation);
            expect([draw(simulation), simulation.live]).toEqual([4, 4]);
            expect(ages(simulation)).toEqual([
                [4, 4],
                [5, 3],
                [6, 3],
                [7, 1],
            ]);
            system.maxParticles = 2;
            simulation.clear();
            spawn(simulation, 2);
            step(simulation);
            draw(simulation);
            expect(serials(simulation)).toEqual([8, 9]);
        });

        it('holds the newest in the order they came, however it is filled and resized', () => {
            const random = createSeededRandom(21);
            const pick = (below: number) => Math.floor(random() * below);
            for (let round = 0; round < 10; round++) {
                let most = 1 + pick(30);
                const simulation = ring(most);
                let held: number[] = [];
                let serial = 0;
                for (let frame = 0; frame < 150; frame++) {
                    if (random() < 0.1) {
                        most = 1 + pick(40);
                        simulation['system'].maxParticles = most;
                    }
                    const born: number[] = [];
                    for (let steps = 1 + pick(3); steps > 0; steps--) {
                        while (random() < 0.4) {
                            const count = 1 + pick(12);
                            spawn(simulation, count);
                            for (let i = 0; i < Math.min(count, most); i++) {
                                born.push(serial++);
                            }
                        }
                        step(simulation);
                    }
                    draw(simulation);
                    held = [...held.slice(-most), ...born].slice(-most);
                    const slots = particlesOf(simulation).sort((a, b) => a.serial - b.serial);
                    expect(slots.map((particle) => particle.serial).join()).toBe(held.join());
                    expect(simulation.live).toBe(held.length);
                    const {size} = simulation['slots'];
                    expect(slots.every(({slot}, i) => slot === (slots[0].slot + i) % size)).toBe(true);
                    if (random() < 0.02) {
                        simulation.clear();
                        held = [];
                    }
                }
            }
        });

        it('has none of its particles alive while maxParticles is 0', () => {
            const simulation = ring(0);
            spawn(simulation, 3);
            step(simulation);
            expect([simulation.live, draw(simulation), gpu.executed]).toEqual([0, 0, []]);
            simulation['system'].maxParticles = 2;
            spawn(simulation, 3);
            step(simulation);
            expect([simulation.live, draw(simulation)]).toEqual([2, 2]);
            simulation['system'].maxParticles = 0;
            step(simulation);
            expect([simulation.live, draw(simulation)]).toEqual([0, 0]);
        });

        it('has as many as the device holds of more than that', async () => {
            await reopen({maxStorageBufferBindingSize: 50 * 32 * 4});
            const simulation = ring(1000);
            for (let i = 0; i < 4; i++) {
                spawn(simulation, 30);
                step(simulation);
                draw(simulation);
            }
            expect(simulation.live).toBe(particlesOf(simulation).length);
            expect(simulation['system'].particleNum).toBe(simulation.live);
            expect(simulation.live).toBeLessThan(100);
            expect(warnings()).toEqual([
                expect.stringContaining('for its particles; the oldest are replaced sooner than maxParticles says.'),
            ]);
        });

        it('has no more than that from before the device was known, with maxParticles lowered since', async () => {
            close();
            open({maxStorageBufferBindingSize: 50 * 32 * 4});
            const simulation = ring(5000);
            spawn(simulation, 1000);
            await loadCompute(engine);
            simulation['system'].maxParticles = 20;
            // Drawn before the step that has the count follow.
            draw(simulation);
            const most = simulation['mostSlots'](simulation['resources']!.device);
            expect(most).toBeGreaterThan(20);
            expect([simulation.live, simulation['system'].particleNum]).toEqual([most, most]);
            expect(serials(simulation)).toHaveLength(most);
            step(simulation);
            draw(simulation);
            expect([simulation.live, particlesOf(simulation).length]).toEqual([20, 20]);
        });

        it('takes the room its particles need, not all that maxParticles allows', () => {
            for (const most of [2_000_000, 1e12]) {
                const simulation = ring(most);
                const bytes = () => gpu.liveBuffers.reduce((sum, {capacity}) => sum + capacity, 0);
                spawn(simulation, 5);
                step(simulation);
                expect(draw(simulation)).toBe(5);
                expect(bytes()).toBeLessThan(2 ** 17);
                for (let i = 0; i < 20; i++) {
                    spawn(simulation, 200);
                    step(simulation);
                    expect(draw(simulation)).toBe(5 + 200 * (i + 1));
                }
                // Not one has been replaced on the way.
                expect(serials(simulation)).toEqual(Array.from({length: 4005}, (_, i) => i));
                expect(bytes()).toBeLessThan(2 ** 22);
                simulation.dispose();
            }
            expect(warnings()).toEqual([]);
        });

        it('leaves no more than maxParticles when it ends over newborns that wait', () => {
            for (const [emits, count] of [
                [3, 5],
                [4, 4],
                [1, 9],
            ]) {
                const simulation = ring(5, {startLife: new IntervalValue(0.5, 0.9)});
                for (let i = 0; i < emits; i++) {
                    spawn(simulation, count);
                }
                expect(simulation.live).toBe(5);
                simulation['system'].ringBufferMode = 'disabled';
                expect(simulation.refresh()).toBe(true);
                expect(simulation.live).toBe(5);
                step(simulation);
                draw(simulation);
                const last = emits * Math.min(count, 5);
                expect(serials(simulation)).toEqual([5, 4, 3, 2, 1].map((back) => last - back));
                // And back again, over ones it never gave up.
                spawn(simulation, 0);
                simulation['system'].ringBufferMode = 'pauseUntilReplaced';
                expect(simulation.refresh()).toBe(true);
                step(simulation, 2);
                expect([simulation.live, draw(simulation)]).toEqual([0, 0]);
            }
        });

        it('is another buffer than the one of particles that die', () => {
            const simulation = simulate({maxParticles: 300});
            const system = simulation['system'];
            spawn(simulation, 10);
            step(simulation);
            draw(simulation);
            system.ringBufferMode = 'pauseUntilReplaced';
            expect(simulation.refresh()).toBe(true);
            expect(simulation.live).toBe(0);
            spawn(simulation, 10);
            step(simulation, 100);
            draw(simulation);
            expect([simulation.live, particlesOf(simulation).length]).toEqual([10, 10]);
            system.ringBufferMode = 'disabled';
            expect(simulation.refresh()).toBe(true);
            spawn(simulation, 10);
            step(simulation, 100);
            draw(simulation);
            expect(simulation.live).toBe(0);
        });
    });

    describe('the tables of the curves', () => {
        const tablesOf = (simulation: GpuSimulation) => bufferOf(simulation, 'tables');

        function next(simulation: GpuSimulation): void {
            step(simulation);
            draw(simulation);
        }

        it('go up once, and again when a curve is edited', () => {
            const size = flat(0.5);
            const color = new Gradient();
            const simulation = simulate({
                behaviors: [new SizeOverLife(size), new ColorOverLife(color), new Noise(flat(1), flat(1))],
            });
            spawn(simulation, 1);
            next(simulation);
            const {f32, u32} = tablesOf(simulation);
            expect([f32[0], f32[256], f32[257]]).toEqual([0.5, 0.5, 1]);
            const noiseAt = simulation['program'].builder.staticTables[0].at;
            expect(u32.subarray(noiseAt).some((word) => word !== 0)).toBe(true);

            // What is not written again keeps the mark.
            u32.fill(7);
            next(simulation);
            expect(u32.every((word) => word === 7)).toBe(true);
            size.functions[0][0].p[0] = 2;
            next(simulation);
            expect(f32[0]).toBe(2);
            expect(u32.subarray(257).every((word) => word === 7)).toBe(true);
            // Seen without a step too: the frame is not the one drawn before.
            size.functions[0][0].p[0] = 3;
            draw(simulation);
            expect(f32[0]).toBe(3);
        });

        it('are zeros for a curve with nothing in it', () => {
            const size = flat(1);
            const simulation = simulate({behaviors: [new SizeOverLife(size)]});
            spawn(simulation, 1);
            next(simulation);
            expect(tablesOf(simulation).f32[100]).toBe(1);
            size.functions.length = 0;
            next(simulation);
            expect(tablesOf(simulation).f32.every((word) => word === 0)).toBe(true);
        });

        it('are bound to the kernel that reads them', () => {
            const born = simulate({behaviors: [new InheritVelocity(flat(1))]});
            spawn(born, 1);
            next(born);
            expect(Object.keys(updatesOf(born)[0].buffers)).not.toContain('tables');
            const [emitted] = gpu.ran('emit');
            expect(emitted.buffers.tables.f32[0]).toBe(1);
            // The frame is made larger, and every kernel bound anew.
            for (let i = 0; i < 64; i++) {
                spawn(born, 1);
            }
            next(born);
            expect(particlesOf(born)).toHaveLength(65);
        });

        it('are dropped from the curves with the simulation', () => {
            const size = flat(1);
            const simulation = simulate({behaviors: [new SizeOverLife(size)]});
            spawn(simulation, 1);
            next(simulation);
            expect(size.sampledTable()).not.toBeNull();
            simulation.dispose();
            expect(size.sampledTable()).toBeNull();
        });
    });

    describe('the bounds', () => {
        /** Draws a step and has what is measured of it come back. */
        async function measure(simulation: GpuSimulation): Promise<void> {
            step(simulation);
            draw(simulation);
            await gpu.settleReads();
        }

        const box = ({bounds: {min, max}}: ParticleSystem) => [min.x, min.y, min.z, max.x, max.y, max.z];

        it('are those of the living particles, once the GPU has answered', async () => {
            gpu.newborn = ({serial, position, size}) => {
                position.splice(0, 3, serial, -serial, 2);
                size.splice(0, 3, 0.5, 0.25, 0.75);
            };
            const simulation = simulate({startSize: new ConstantValue(0)});
            const system = simulation['system'];
            spawn(simulation, 4);
            step(simulation);
            draw(simulation);
            expect(system.bounds.valid).toBe(false);
            await gpu.settleReads();
            expect(system.bounds.valid).toBe(true);
            // The origin as well, where a spawn is taken to start until it is measured again.
            expect(box(system)).toEqual([0, -3, 2, 3, 0, 2].map((value) => expect.closeTo(value, 5)));
            expect(system.bounds.maxSize).toBe(0.75);
            expect(system.bounds.maxSpeedSq).toBe(0);
        });

        it('hold every particle at every step, however late the answer is', async () => {
            const random = createSeededRandom(17);
            for (const worldSpace of [false, true]) {
                const births: Vector3[] = [];
                gpu.newborn = ({serial, position, velocity}) => {
                    const at = births[serial];
                    for (let axis = 0; axis < 3; axis++) {
                        position[axis] = at.getComponent(axis) + (random() - 0.5) * 2.2;
                        velocity[axis] = (random() - 0.5) * 11;
                    }
                };
                const simulation = simulate({
                    worldSpace,
                    startLife: new IntervalValue(0.1, 1),
                    startSpeed: new IntervalValue(-10, 0),
                    shape: new SphereEmitter({radius: 2}),
                });
                const {bounds} = simulation['system'];
                const matrix = new Matrix4();
                let checked = 0;
                for (let frame = 0; frame < 250; frame++) {
                    const count = Math.floor(random() * 4);
                    if (worldSpace) {
                        matrix.setPosition(Math.sin(frame / 30) * 20, frame / 10, 0);
                    }
                    const e = matrix.elements;
                    for (let i = 0; i < count; i++) {
                        births.push(new Vector3(e[12], e[13], e[14]));
                    }
                    simulation.spawn(count, CALM, matrix);
                    step(simulation, 1 + Math.floor(random() * 2));
                    draw(simulation, random());
                    if (random() < 0.15) {
                        await gpu.settleReads();
                    }
                    if (!bounds.valid) {
                        continue;
                    }
                    const {min, max, padding} = bounds;
                    const reach = padding + 1e-4;
                    const updates = updatesOf(simulation);
                    const {buffers, kernel} = updates[updates.length - 1];
                    const outside = particlesOf(simulation).filter(({slot}) => {
                        const at = slot * kernel.particleWords;
                        const [x, y, z] = buffers.particles.f32.subarray(at, at + 3);
                        checked++;
                        return (
                            Math.min(x - min.x, y - min.y, z - min.z) < -reach ||
                            Math.max(x - max.x, y - max.y, z - max.z) > reach
                        );
                    });
                    expect(outside).toEqual([]);
                }
                expect(checked).toBeGreaterThan(500);
            }
        });

        it('are no larger for an answer that comes late than for one that comes at once', async () => {
            gpu.newborn = ({velocity, size}) => {
                velocity[0] = 3;
                size.fill(0.5);
            };
            const reach = async (late: boolean) => {
                const simulation = simulate({startSpeed: new ConstantValue(3), startSize: new ConstantValue(0.5)});
                spawn(simulation, 4);
                step(simulation);
                draw(simulation);
                if (!late) {
                    await gpu.settleReads();
                }
                for (let i = 0; i < 12; i++) {
                    step(simulation);
                }
                draw(simulation);
                if (late) {
                    await gpu.settleReads();
                }
                const {bounds} = simulation['system'];
                expect(bounds.valid).toBe(true);
                return [...box(simulation['system']), bounds.maxSize, bounds.padding];
            };
            const prompt = await reach(false);
            expect(await reach(true)).toEqual(prompt.map((value) => expect.closeTo(value, 5)));
            // As far as they fly in 13 steps, their size, and some margin.
            expect(prompt[7]).toBeGreaterThan((3 * 13) / 60);
            expect(prompt[7]).toBeLessThan(3);
        });

        it('take particles that speed up as far the second time a system fills as the first', async () => {
            // Sent off at no speed, and found at 30 when they are measured.
            gpu.newborn = ({velocity}) => (velocity[0] = 30);
            const simulation = simulate({startLife: new ConstantValue(0.2)});
            const {bounds} = simulation['system'];
            const speeds: number[] = [];
            for (let round = 0; round < 3; round++) {
                spawn(simulation, 1);
                expect(bounds.valid).toBe(false);
                step(simulation, 2);
                await measure(simulation);
                step(simulation, 3);
                expect(bounds.valid).toBe(true);
                speeds.push(Math.sqrt(bounds.maxSpeedSq));
                step(simulation, 100 * (round + 1));
                draw(simulation);
            }
            expect(speeds[0]).toBeGreaterThan(45);
            expect(speeds[1]).toBeCloseTo(speeds[0], 4);
            expect(speeds[2]).toBeCloseTo(speeds[0], 4);
        });

        it('are as large as the particles will be at their largest, however small they were measured', async () => {
            // A number that is no curve works too, whatever the type says.
            const grown = async (size: SizeOverLife['size'] | ValueGenerator, startSize = new ConstantValue(2)) => {
                const behaviors = [new SizeOverLife(size as SizeOverLife['size'])];
                const simulation = simulate({startSize, behaviors});
                const {bounds} = simulation['system'];
                spawn(simulation, 1);
                await measure(simulation);
                const first = bounds.maxSize;
                spawn(simulation, 1, {size: 3});
                step(simulation);
                const then = bounds.maxSize;
                simulation.clear();
                spawn(simulation, 1, {size: 1});
                await measure(simulation);
                return [first, then, bounds.maxSize];
            };
            gpu.newborn = ({size}) => size.fill(0.1);
            const line = (from: number, to: number) =>
                new PiecewiseBezier([[new Bezier(from, (2 * from + to) / 3, (from + 2 * to) / 3, to), 0]]);
            expect(await grown(line(0, 4))).toEqual([8, 12, 4]);
            expect(await grown(line(1, -4))).toEqual([8, 12, 4]);
            expect(await grown(new RandomBetweenCurves(line(0, 1), line(0, 4)))).toEqual([8, 12, 4]);
            expect(await grown(new IntervalValue(-4, 1))).toEqual([8, 12, 4]);
            expect(await grown(new ConstantValue(4))).toEqual([8, 12, 4]);
            const axes = new Vector3Function(line(0, 1), line(0, 4), new ConstantValue(2));
            expect(await grown(axes)).toEqual([8, 12, 4]);
            // A curve with nothing in it leaves what was measured.
            expect((await grown(new PiecewiseBezier([])))[0]).toBeCloseTo(0.1, 5);
        });

        it('close in again when the particles far out are gone', async () => {
            gpu.newborn = ({serial, position}) => (position[0] = serial === 0 ? 50 : 1);
            const simulation = simulate({startLife: new ConstantValue(3), startSize: new ConstantValue(0)});
            const system = simulation['system'];
            spawn(simulation, 1, {life: 0.1, position: new Vector3(50, 0, 0)});
            spawn(simulation, 1);
            await measure(simulation);
            expect(system.bounds.max.x).toBe(50);
            for (let i = 0; i < 16; i++) {
                await measure(simulation);
            }
            expect([system.bounds.min.x, system.bounds.max.x]).toEqual([1, 1]);
        });

        it('are measured every few steps, one measurement at a time', async () => {
            const simulation = simulate({startLife: new ConstantValue(100)});
            const measurements = () => gpu.ran('measure').length;
            spawn(simulation, 1);
            for (let i = 0; i < 20; i++) {
                step(simulation);
                draw(simulation);
            }
            expect(measurements()).toBe(1);
            await gpu.settleReads();
            // Overdue: the last one was of twenty steps ago.
            await measure(simulation);
            expect(measurements()).toBe(2);
            for (let i = 0; i < 7; i++) {
                await measure(simulation);
            }
            expect(measurements()).toBe(2);
            await measure(simulation);
            expect(measurements()).toBe(3);
        });

        it('are asked for again when the answer is lost', async () => {
            const simulation = simulate();
            const {bounds} = simulation['system'];
            spawn(simulation, 1);
            step(simulation);
            draw(simulation);
            await gpu.settleReads(new Error('the buffer was destroyed'));
            expect(bounds.valid).toBe(false);
            await measure(simulation);
            expect(bounds.valid).toBe(true);
        });

        it('do not come from a measurement of particles that are gone', async () => {
            gpu.newborn = ({position}) => (position[0] = 100);
            const simulation = simulate();
            const {bounds} = simulation['system'];
            spawn(simulation, 1);
            step(simulation);
            draw(simulation);
            simulation.clear();
            await gpu.settleReads();
            expect(bounds.valid).toBe(false);

            spawn(simulation, 1);
            step(simulation);
            draw(simulation);
            simulation.restart();
            await gpu.settleReads();
            expect(bounds.valid).toBe(false);

            // Nor from where those were.
            gpu.newborn = () => {};
            spawn(simulation, 1);
            await measure(simulation);
            expect(bounds.max.x).toBeLessThan(1);
        });

        it('take in what is emitted from code at once, without a look at everything else', async () => {
            const simulation = simulate();
            const {bounds} = simulation['system'];
            spawn(simulation, 1);
            await measure(simulation);
            const {padding} = bounds;
            spawn(simulation, 1, {position: new Vector3(50, 0, 0)});
            expect(bounds.valid).toBe(true);
            expect(bounds.max.x).toBeGreaterThanOrEqual(50);
            expect(bounds.max.x).toBeLessThan(60);
            expect(bounds.padding).toBeCloseTo(padding, 5);
        });

        class Scatter implements Behavior {
            static readonly wgsl = {initialize: 'particle.position *= 100.0;'};
            type = 'Scatter';
            initialize(): void {}
            update(): void {}
            frameUpdate(): void {}
            reset(): void {}
            toJSON() {
                return {type: this.type};
            }
            clone(): Behavior {
                return new Scatter();
            }
        }
        class Far extends PointEmitter {
            static readonly wgsl = {initialize: 'particle.position = vec3f(100.0);'};
        }

        it.each([
            ['behavior', () => ({behaviors: [new Scatter()]})],
            ['shape', () => ({shape: new Far()})],
        ])('are open while a custom %s starts particles, until those are measured', async (_, custom) => {
            const measurements = () => gpu.ran('measure').length;
            gpu.newborn = ({position}) => (position[0] = 100);
            const simulation = simulate({...custom(), startLife: new ConstantValue(100)});
            const {bounds} = simulation['system'];
            spawn(simulation, 1);
            let asked = measurements();
            for (let i = 1; i <= 8; i++) {
                expect(bounds.valid).toBe(false);
                await measure(simulation);
                // Not each frame, though the bounds are not valid.
                expect(measurements() - asked).toBe(i === 8 ? 1 : 0);
            }
            expect(bounds.valid).toBe(true);
            expect(bounds.max.x).toBe(100);

            // One born while a measurement is under way is not in it.
            step(simulation, 7);
            draw(simulation);
            asked = measurements();
            step(simulation);
            draw(simulation);
            expect(measurements() - asked).toBe(1);
            spawn(simulation, 1);
            expect(bounds.valid).toBe(false);
            await gpu.settleReads();
            expect(bounds.valid).toBe(false);
            step(simulation);
            expect(bounds.valid).toBe(false);
            // The draw order goes by where the others were.
            expect(bounds.known).toBe(true);
            step(simulation, 7);
            await measure(simulation);
            expect(bounds.valid).toBe(true);

            // With no particles there is nothing open.
            simulation.restart();
            simulation['system'].behaviors = [];
            simulation['system'].emitterShape = new PointEmitter();
            simulation.refresh();
            spawn(simulation, 1);
            await measure(simulation);
            expect(bounds.valid).toBe(true);
        });

        it('are none of particles that are all dead, or that have no end', async () => {
            const simulation = simulate({startLife: new ConstantValue(0.04)});
            const {bounds} = simulation['system'];
            spawn(simulation, 1);
            await measure(simulation);
            expect(bounds.valid).toBe(true);
            step(simulation, 3);
            expect(bounds.valid).toBe(false);
            // One slot still held, for a particle that has just died.
            spawn(simulation, 1);
            step(simulation, 1);
            draw(simulation);
            step(simulation, 2);
            draw(simulation);
            await gpu.settleReads();
            expect(simulation.live).toBe(0);
            expect(bounds.valid).toBe(false);

            gpu.newborn = ({size}) => size.fill(Infinity);
            spawn(simulation, 1);
            await measure(simulation);
            expect(bounds.valid).toBe(false);
        });

        it('are none of a particle that dies in the very frame it goes up in', async () => {
            const simulation = simulate({startLife: new IntervalValue(0.02, 0.03)});
            spawn(simulation, 1);
            step(simulation, 2);
            expect([simulation.live, draw(simulation)]).toEqual([0, 1]);
            expect(particlesOf(simulation)).toEqual([]);
            await gpu.settleReads();
            expect(simulation['system'].bounds.valid).toBe(false);
        });

        it('are in the particles own units under a scaled emitter', async () => {
            const sizes: number[] = [];
            const cases: Array<[scale: number, parameters: Partial<ParticleSystemParameters>]> = [
                [2, {}],
                [2, {worldSpace: true}],
                [2, {renderMode: RenderMode.Mesh}],
                [0, {}],
            ];
            // As the kernel draws a size of 1 under an emitter twice as large.
            gpu.newborn = ({size}) => size.fill(2);
            for (const [scale, parameters] of cases) {
                const simulation = simulate(parameters);
                const {emitter, bounds} = simulation['system'];
                emitter.scaling.setAll(scale);
                emitter.computeWorldMatrix(true);
                spawn(simulation, 1, {size: 0});
                await measure(simulation);
                expect(bounds.valid).toBe(true);
                sizes.push(bounds.maxSize);
            }
            expect(sizes).toEqual([1, 2, 2, 2]);
        });

        describe('take in a spawn before it is measured', () => {
            /** What the bounds become when a spawn follows a measurement of one particle at the origin. */
            async function born(
                parameters: Partial<ParticleSystemParameters>,
                overrides: Partial<SpawnOverrides> = {},
                matrix = HERE,
                from?: Vector3
            ) {
                const simulation = simulate({
                    startSize: new ConstantValue(0),
                    startLife: new ConstantValue(9),
                    ...parameters,
                });
                const system = simulation['system'];
                spawn(simulation, 1, {position: new Vector3(), velocity: new Vector3(), size: 0});
                await measure(simulation);
                const all = {position: undefined, addShapePosition: false, velocity: undefined, size: undefined};
                simulation.spawn(
                    1,
                    CALM,
                    matrix,
                    {
                        worldPosition: undefined,
                        worldVelocity: undefined,
                        life: undefined,
                        color: undefined,
                        ...all,
                        ...overrides,
                    },
                    from
                );
                step(simulation);
                const {maxSize, maxSpeedSq} = system.bounds;
                // Speeds are taken half again as fast as they were.
                return {box: box(system), size: maxSize, speed: Math.sqrt(maxSpeedSq) / 1.5};
            }

            beforeEach(() => (gpu.newborn = ({size}) => size.fill(0)));

            it('where the shape puts it', async () => {
                const ball = {shape: new SphereEmitter({radius: 2}), startSpeed: new IntervalValue(-4, 3)};
                expect((await born(ball)).box).toEqual([-2, -2, -2, 2, 2, 2]);
                expect((await born(ball)).speed).toBeCloseTo(4, 5);
                const scaled = makeSystem({...ball, scalingMode: 'shape'});
                expect(scaled.scalingMode).toBe('shape');
                const {emitter} = scaled;
                emitter.scaling.set(1, -3, 1);
                const simulation = new GpuSimulation(scaled, 10);
                driven.push(simulation);
                spawn(simulation, 1);
                await measure(simulation);
                spawn(simulation, 1);
                step(simulation);
                expect(box(scaled)).toEqual([-6, -6, -6, 6, 6, 6]);
            });

            it('as large as the size it takes from its parent makes it', async () => {
                const parent = Object.assign(new SpriteParticle(), {size: new Vector3(1, -20, 3)});
                for (const [inherit, expected] of [
                    [SubEmitterInheritMask.size, 40],
                    [SubEmitterInheritMask.color, 2],
                ]) {
                    const simulation = simulate({worldSpace: true, startSize: new ConstantValue(2)});
                    spawn(simulation, 1, {size: 0});
                    await measure(simulation);
                    simulation.spawn(1, {...CALM, particle: parent, inherit}, new Matrix4());
                    step(simulation);
                    expect(simulation['system'].bounds.maxSize).toBe(expected);
                }
            });

            it('along the way an emitter has gone, with its scale, in world space', async () => {
                const matrix = new Matrix4().makeScale(1, 3, 1).setPosition(10, 0, 0);
                const ball = {
                    worldSpace: true,
                    shape: new SphereEmitter({radius: 1}),
                    startSpeed: new ConstantValue(2),
                    startSize: new Vector3Function(
                        new ConstantValue(1),
                        new IntervalValue(-2, 1),
                        new ConstantValue(0)
                    ),
                };
                const {box: all, size, speed} = await born(ball, {}, matrix, new Vector3(-10, 0, 5));
                expect(all).toEqual([-13, -3, -3, 13, 3, 8]);
                expect(size).toBe(6);
                expect(speed).toBeCloseTo(6, 5);
            });

            it('where it is told to start', async () => {
                const ball = {shape: new SphereEmitter({radius: 1})};
                const position = new Vector3(0, 4, 3);
                const velocity = new Vector3(0, 0, 8);
                const told = await born(ball, {position, velocity, size: 3});
                expect(told.box).toEqual([-5, -5, -5, 5, 5, 5]);
                expect(told.size).toBe(3);
                expect(told.speed).toBeCloseTo(8, 5);
                const added = await born(ball, {position, addShapePosition: true});
                expect(added.box).toEqual([-6, -6, -6, 6, 6, 6]);

                const matrix = new Matrix4().makeScale(2, 2, 2).setPosition(50, 0, 0);
                const worldPosition = new Vector3(1, 2, 3);
                const world = {worldPosition, worldVelocity: velocity, position, velocity};
                const placed = await born({...ball, worldSpace: true}, world, matrix);
                expect(placed.box).toEqual([0, 0, 0, 1, 2, 3]);
                expect(placed.speed).toBeCloseTo(8, 5);
            });
        });

        it('are padded for an emitter that takes its particles along', async () => {
            const speeds: number[] = [];
            const cases: Array<[scale: number, parameters: Partial<ParticleSystemParameters>]> = [
                [1, {}],
                [1, {worldSpace: true}],
                [2, {behaviors: [new RotationOverLife(flat(0)), new InheritVelocity()]}],
                [0, {behaviors: [new InheritVelocity()]}],
            ];
            for (const [scale, parameters] of cases) {
                const simulation = simulate(parameters);
                const {emitter, emitterVelocity, bounds} = simulation['system'];
                emitter.scaling.setAll(scale);
                emitter.computeWorldMatrix(true);
                emitterVelocity.set(0, 6, 8);
                spawn(simulation, 1);
                await measure(simulation);
                speeds.push(Math.sqrt(bounds.maxSpeedSq));
            }
            expect(speeds).toEqual([0, 10, 5, 0]);
        });
    });

    describe('a sortMode', () => {
        const PASS = ['histogram', 'scan', 'scatter'];
        const sorting = (passes: number) => [...Array.from({length: passes}, () => PASS).flat(), 'gather'];
        /** The dispatches that `run` makes, but for those that measure. */
        function dispatched(run: () => void): string[] {
            const {length} = gpu.executed;
            run();
            return gpu.executed
                .slice(length)
                .map(({kernel}) => kernel.kind)
                .filter((kind) => kind !== 'measure');
        }
        const labels = () => gpu.liveBuffers.map(({label}) => label).sort();
        const SORT_BUFFERS = [
            'quarks sort counts',
            'quarks sort pairs',
            'quarks sort pairs',
            'quarks sort sums',
            'quarks sorted instances',
        ];
        const BUFFERS = ['quarks frame', 'quarks instances', 'quarks measured', 'quarks particles'];
        /** As many parameters as a sorter of so many passes has: a digit each, and the stride. */
        const withSort = (passes: number) =>
            [...BUFFERS, ...SORT_BUFFERS, ...new Array<string>(passes + 1).fill('quarks sort parameter')].sort();

        it('has the instances sorted once they are written, and drawn from there', () => {
            gpu.newborn = ({serial, position}) => (position[0] = serial + 1);
            const simulation = simulate({sortMode: 'distance'});
            spawn(simulation, 3);
            step(simulation);
            expect(dispatched(() => expect(draw(simulation)).toBe(3))).toEqual(['emit', 'update', ...sorting(8)]);
            const drawn = drawnFrom(simulation);
            expect([drawn.label, drawn.vertex]).toEqual(['quarks sorted instances', true]);
            const {instanceWords} = gpu.ran('update')[0].kernel;
            expect([0, 1, 2].map((i) => drawn.f32[i * instanceWords])).toEqual([1, 2, 3]);
            expect(labels()).toEqual(withSort(8));
        });

        it('costs a system without one nothing', () => {
            const simulation = simulate();
            spawn(simulation, 3);
            step(simulation);
            expect(dispatched(() => draw(simulation))).toEqual(['emit', 'update']);
            expect(simulation.instances).toBe(bufferOf(simulation, 'instances'));
            expect(gpu.ran('update')[0].kernel.bindings).not.toHaveProperty('pairs');
            expect(labels()).toEqual(BUFFERS);
        });

        it('sorts nothing while the frame is the same', () => {
            const simulation = simulate({sortMode: 'oldestInFront'});
            spawn(simulation, 3);
            step(simulation);
            draw(simulation);
            expect(dispatched(() => expect(draw(simulation)).toBe(3))).toEqual([]);
            expect(dispatched(() => expect(draw(simulation, 0.5)).toBe(3))).toEqual(['update', ...sorting(4)]);
        });

        it('takes half the passes for ages in whole steps, as long as none gets too old', () => {
            const passes = (simulation: GpuSimulation) => {
                step(simulation);
                return dispatched(() => draw(simulation)).filter((kind) => kind === 'scan').length;
            };
            const byAge = {sortMode: 'youngestInFront'} as const;
            const simulation = simulate({...byAge, startLife: new ConstantValue(1000)});
            spawn(simulation, 1);
            expect(passes(simulation)).toBe(4);
            // 72000 steps, and what never dies.
            spawn(simulation, 1, {life: 1200});
            expect(passes(simulation)).toBe(8);
            simulation.clear();
            spawn(simulation, 1, {life: 0.1});
            expect(passes(simulation)).toBe(4);
            spawn(simulation, 1, {life: Infinity});
            expect(passes(simulation)).toBe(8);
            const ring = simulate({...byAge, ringBufferMode: 'pauseUntilReplaced', maxParticles: 5});
            spawn(ring, 1);
            expect(passes(ring)).toBe(8);
            // A collision may have made some older by less than a step, also once it is taken out.
            const plane = {position: {x: 0, y: -9, z: 0}, normal: {x: 0, y: 1, z: 0}};
            const hit = simulate({
                ...byAge,
                behaviors: [new ApplyCollision(undefined, 1, {planes: [plane], lifetimeLoss: 0.01})],
            });
            spawn(hit, 1);
            expect(passes(hit)).toBe(8);
            hit['system'].behaviors = [];
            hit.refresh();
            expect(passes(hit)).toBe(8);
            step(hit, 60);
            expect(hit.live).toBe(0);
            spawn(hit, 1);
            expect(passes(hit)).toBe(4);
        });

        it('has room for as many as there are, and lets go of what was drawn before', () => {
            const gone: unknown[] = [];
            const simulation = simulate({sortMode: 'distance', startLife: new ConstantValue(2)}, 200);
            simulation.onInstancesGone = (instances) => gone.push(instances);
            spawn(simulation, 200);
            step(simulation);
            draw(simulation);
            const before = drawnFrom(simulation);
            expect(gone).toEqual([]);
            // So many that the upload outgrows its buffer, too.
            for (let i = 0; i < 300; i++) {
                spawn(simulation, 20);
            }
            step(simulation);
            expect(draw(simulation)).toBe(6200);
            expect(gone).toContain(before);
            expect(drawnFrom(simulation)).not.toBe(before);
            const {kernel, buffers} = gpu.ran('gather').pop()!;
            expect(kernel.kind).toBe('gather');
            expect(buffers.sorted).toBe(drawnFrom(simulation));
            expect(buffers.instances).toBe(bufferOf(simulation, 'instances'));
            expect(buffers.pairs.u32).toHaveLength(simulation['slots'].size * 2);
            expect(labels()).toEqual(withSort(8));
        });

        it('sorts both times when drawn twice in a frame, each of its own', () => {
            const simulation = simulate({sortMode: 'oldestInFront'});
            spawn(simulation, 3);
            step(simulation);
            const kinds = dispatched(() => {
                simulation.commit();
                spawn(simulation, 2);
                step(simulation);
                expect(draw(simulation)).toBe(5);
            });
            expect(kinds).toEqual(['emit', 'update', ...sorting(4), 'emit', 'update', ...sorting(4)]);
            expect(gpu.ran('update').map(({upload}) => upload[HEADER.slots])).toEqual([3, 5]);
        });

        it('sorts nothing of what nobody sees: the steps sent for others to have room', () => {
            const simulation = simulate({sortMode: 'distance', startLife: new ConstantValue(4)});
            spawn(simulation, 3);
            step(simulation);
            draw(simulation);
            const before = drawnFrom(simulation);
            const kinds = dispatched(() => {
                step(simulation, 64);
                expect(simulation.makeRoom()).toBe(true);
                engine.endFrame();
            });
            expect(kinds).toEqual(['update']);
            // As many of the instances sorted before are there to be drawn, should the kernels be others now.
            expect(simulation['lastDrawn']).toBe(3);
            expect(drawnFrom(simulation)).toBe(before);
            // With no step since: the instances are still to be sorted.
            expect(dispatched(() => expect(draw(simulation)).toBe(3))).toEqual(['update', ...sorting(8)]);

            step(simulation, 300);
            expect(simulation.makeRoom()).toBe(true);
            expect(simulation['lastDrawn']).toBe(0);
            expect(draw(simulation)).toBe(0);
        });

        it('sorts once what a prewarm of many steps comes to', () => {
            const renderer = new BatchedRenderer('play', scene);
            const system = makeSystem({
                simulationTarget: 'gpu',
                sortMode: 'youngestInFront',
                prewarm: true,
                duration: 6,
                emissionOverTime: new ConstantValue(60),
            });
            renderer.addSystem(system);
            renderer.update(STEP);
            engine.endFrame();
            expect(gpu.ran('update').length).toBeGreaterThan(4);
            expect(gpu.ran('gather')).toHaveLength(1);
            expect(particlesOf(system)).toHaveLength(system.particleNum);
            expect(renderer.batches[0].drawnInstances()).toBeGreaterThanOrEqual(system.particleNum);
        });

        it('comes back with a lost device', async () => {
            const simulation = simulate({sortMode: 'distance'});
            spawn(simulation, 3);
            step(simulation);
            draw(simulation);
            const before = drawnFrom(simulation);
            restoreContext(engine);
            await settled();
            simulation.poll();
            expect(drawnFrom(simulation)).not.toBe(before);
            engine.endFrame();
            spawn(simulation, 2);
            step(simulation);
            expect(dispatched(() => expect(draw(simulation)).toBe(2))).toEqual(['emit', 'update', ...sorting(8)]);
            expect(labels()).toEqual(withSort(8));
        });

        it('leaves nothing behind when an edit drops the particles the buffers have no more room for', async () => {
            // 350 particles of 24 words, or 300 of 28.
            await reopen({maxStorageBufferBindingSize: 300 * 28 * 4});
            const noise = () =>
                new Noise(new ConstantValue(1), new ConstantValue(1), new ConstantValue(1), new ConstantValue(0));
            for (const count of [260, 310]) {
                const simulation = simulate({
                    sortMode: 'distance',
                    startLife: new ConstantValue(100),
                    shape: new SphereEmitter({radius: 1}),
                });
                // In two goes: what the buffers start out with has to be too little.
                spawn(simulation, 200);
                step(simulation);
                draw(simulation);
                spawn(simulation, count - 200);
                step(simulation);
                draw(simulation);
                expect(simulation['slots'].size).toBe(350);
                simulation['system'].behaviors.push(noise());
                expect(simulation.refresh()).toBe(true);
                spawn(simulation, 1);
                step(simulation);
                const kept = count === 260 ? 260 : 0;
                expect(dispatched(() => expect(draw(simulation)).toBe(kept + 1)).slice(-25)).toEqual(sorting(8));
                expect(gpu.ran('gather').pop()!.buffers.sorted).toBe(drawnFrom(simulation));
                expect(drawnFrom(simulation).u32.length).toBe(
                    (kept === 0 ? 256 : 300) * simulation['program'].instanceWords
                );
                simulation.dispose();
                expect(gpu.liveBuffers).toEqual([]);
            }
        });

        describe('that is edited', () => {
            let renderer: BatchedRenderer;

            beforeEach(() => {
                renderer = new BatchedRenderer('play', scene);
            });

            function frame(): void {
                renderer.update(STEP);
                engine.endFrame();
            }

            function add(sortMode: ParticleSystem['sortMode']): ParticleSystem {
                const system = makeSystem({
                    simulationTarget: 'gpu',
                    emissionOverTime: new ConstantValue(60),
                    startLife: new ConstantValue(5),
                    sortMode,
                });
                renderer.addSystem(system);
                for (let i = 0; i < 5; i++) {
                    frame();
                }
                return system;
            }

            /** How many instances the system's mesh draws, and the buffer it has them from. */
            function drawing(system: ParticleSystem): [count: number, from: FakeBuffer | undefined] {
                const {mesh} = renderer.batches[renderer.systemToBatchIndex.get(system)!];
                const buffer = mesh.getVertexBuffer('offset')?.getBuffer() as FakeBuffer | undefined;
                expect(buffer?.released ?? false).toBe(false);
                return mesh.isVisible ? [mesh.forcedInstanceCount, buffer] : [0, undefined];
            }

            it.each([
                ['distance', 'oldestInFront'],
                ['oldestInFront', 'youngestInFront'],
            ] as const)('draws the order of before until the kernels have compiled: %s to %s', (before, after) => {
                const system = add(before);
                const [, from] = drawing(system);
                const all = labels();
                expect(from!.label).toBe('quarks sorted instances');
                gpu.holdsCompiles = true;
                system.sortMode = after;
                for (let i = 0; i < 3; i++) {
                    frame();
                    expect(drawing(system)).toEqual([5, from]);
                }
                gpu.finishCompiles();
                frame();
                expect(drawing(system)).toEqual([9, from]);
                expect(labels()).toEqual(all);
            });

            it('draws the same particles as they lie in the buffer once they are not sorted any more', () => {
                const system = add('distance');
                const unsorted = bufferOf(system._simulation.simulation!, 'instances');
                expect(drawing(system)[1]).not.toBe(unsorted);
                gpu.holdsCompiles = true;
                system.sortMode = 'none';
                frame();
                expect(drawing(system)).toEqual([5, unsorted]);
                expect(labels()).toEqual(BUFFERS);
                gpu.finishCompiles();
                frame();
                expect(drawing(system)).toEqual([7, unsorted]);
            });

            it('draws them as they lie there until they are sorted for the first time', () => {
                const system = add('none');
                const unsorted = bufferOf(system._simulation.simulation!, 'instances');
                gpu.holdsCompiles = true;
                system.sortMode = 'distance';
                frame();
                expect(drawing(system)).toEqual([5, unsorted]);
                gpu.finishCompiles();
                frame();
                expect(drawing(system)).toEqual([7, drawnFrom(system)]);
                expect(drawnFrom(system)).not.toBe(unsorted);
                expect(labels()).toEqual(withSort(8));
            });

            it.each([
                ['distance', 'distance'],
                ['distance', 'none'],
                ['none', 'distance'],
            ] as const)('draws nothing of instances that are laid out otherwise: %s to %s', (before, after) => {
                const system = add(before);
                gpu.holdsCompiles = true;
                system.sortMode = after;
                system.renderMode = RenderMode.StretchedBillBoard;
                frame();
                expect(drawing(system)).toEqual([0, undefined]);
                gpu.finishCompiles();
                frame();
                expect(drawing(system)).toEqual([7, drawnFrom(system)]);
                expect(drawnFrom(system).label).toBe(`quarks ${after === 'none' ? '' : 'sorted '}instances`);
                expect(gpu.ran('gather').pop()?.buffers.stride.u32[0] ?? 16).toBe(after === 'none' ? 12 : 16);
                expect(labels()).toEqual(after === 'none' ? BUFFERS : withSort(8));
            });

            it('draws on as the system grows, starts over and ends', () => {
                const system = add('youngestInFront');
                system.emitParticles(1000);
                frame();
                expect(drawing(system)).toEqual([system.particleNum, drawnFrom(system)]);
                system.restart();
                frame();
                frame();
                expect(drawing(system)).toEqual([system.particleNum, drawnFrom(system)]);
                system.simulationTarget = 'cpu';
                frame();
                expect(gpu.liveBuffers).toEqual([]);
            });
        });
    });

    describe('a lost device', () => {
        it('comes back with none of the particles, and the play goes on', async () => {
            const renderer = new BatchedRenderer('play', scene);
            const system = makeSystem({simulationTarget: 'gpu', emissionOverTime: new ConstantValue(60)});
            renderer.addSystem(system);
            const frame = () => {
                renderer.update(STEP);
                engine.endFrame();
            };
            for (let i = 0; i < 30; i++) {
                frame();
            }
            expect(particlesOf(system)).toHaveLength(system.particleNum);
            const {length} = gpu.liveBuffers;
            // Something still to be sent, which goes with the rest.
            system.emitParticles(5);
            restoreContext(engine);
            await settled();
            // The kernels compile again first.
            frame();
            for (let i = 0; i < 10; i++) {
                frame();
                expect(particlesOf(system)).toHaveLength(system.particleNum);
            }
            expect(system.particleNum).toBeGreaterThan(5);
            expect(system.particleNum).toBeLessThan(13);
            expect(gpu.liveBuffers).toHaveLength(length);
            expect(system.activeSimulationTarget).toBe('gpu');
        });

        it('is given the tables again', async () => {
            const simulation = simulate({behaviors: [new SizeOverLife(flat(0.5))]});
            const play = () => {
                spawn(simulation, 1);
                step(simulation);
                draw(simulation);
            };
            play();
            const before = bufferOf(simulation, 'tables');
            restoreContext(engine);
            await settled();
            simulation.poll();
            engine.endFrame();
            play();
            expect(bufferOf(simulation, 'tables')).not.toBe(before);
            expect(bufferOf(simulation, 'tables').f32[0]).toBe(0.5);
        });

        it('takes what it measured with it', async () => {
            const simulation = simulate();
            const {bounds} = simulation['system'];
            spawn(simulation, 1);
            step(simulation);
            draw(simulation);
            // The answer was on its way already.
            const arriving = gpu.settleReads();
            restoreContext(engine);
            await arriving;
            expect(bounds.valid).toBe(false);
            expect(simulation.live).toBe(1);
            expect(simulation.poll()).toBe('loading');
            expect(simulation.live).toBe(0);
        });
    });

    describe('once disposed', () => {
        it('has nothing left on the GPU', async () => {
            const simulation = simulate({behaviors: [new SizeOverLife(flat(1))]});
            simulation.dispose();
            expect(gpu.buffers).toEqual([]);
            // Nor does it make anything again.
            spawn(simulation, 1);
            step(simulation);
            expect([simulation.poll(), draw(simulation), gpu.buffers]).toEqual(['failed', 0, []]);

            const other = simulate({behaviors: [new SizeOverLife(flat(1))]});
            spawn(other, 1);
            step(other);
            draw(other);
            expect(gpu.liveBuffers).toHaveLength(5);
            other.dispose();
            expect(gpu.liveBuffers).toEqual([]);
            expect(other.instances).toBeUndefined();
            await gpu.settleReads();
            expect(other['system'].bounds.valid).toBe(false);
            other.dispose();
        });

        it('leaves nothing behind when the engine goes with a measurement under way', async () => {
            const rejected = jest.fn();
            process.on('unhandledRejection', rejected);
            const renderer = new BatchedRenderer('play', scene);
            const system = makeSystem({simulationTarget: 'gpu', emissionOverTime: new ConstantValue(60)});
            renderer.addSystem(system);
            renderer.update(STEP);
            engine.endFrame();
            expect(gpu.pendingReads).toBe(1);
            engine.dispose();
            await settled();
            expect(system.isDisposed).toBe(true);
            expect(gpu.liveBuffers).toEqual([]);
            expect(rejected).not.toHaveBeenCalled();
            process.off('unhandledRejection', rejected);
        });
    });

    describe('the batch', () => {
        let renderer: BatchedRenderer;

        beforeEach(() => {
            renderer = new BatchedRenderer('play', scene);
            scene.activeCamera = new FreeCamera('eye', new BVector3(0, 0, -10), scene);
        });

        function frame(): void {
            renderer.update(STEP);
            engine.endFrame();
        }

        function add(parameters: Partial<ParticleSystemParameters> = {}): [ParticleSystem, GpuSpriteBatch] {
            const system = makeSystem({
                simulationTarget: 'gpu',
                emissionOverTime: new ConstantValue(60),
                ...parameters,
            });
            renderer.addSystem(system);
            const batch = renderer.batches[renderer.systemToBatchIndex.get(system)!];
            expect(batch).toBeInstanceOf(GpuSpriteBatch);
            return [system, batch as GpuSpriteBatch];
        }

        const bound = ({mesh}: GpuSpriteBatch, kind = 'offset') => mesh.getVertexBuffer(kind)?.getBuffer();

        it('draws the instances where the simulation wrote them', () => {
            const [system, batch] = add();
            expect(batch.vacant).toBe(false);
            frame();
            const instances = system._simulation.simulation!.instances as FakeBuffer;
            expect(instances.vertex).toBe(true);
            const {mesh} = batch;
            const layout = ['offset', 'size', 'color', 'uvTile', 'rotation'].map((kind) => {
                expect(bound(batch, kind)).toBe(instances);
                const buffer = mesh.getVertexBuffer(kind)!;
                expect([buffer.getIsInstanced(), buffer.byteStride]).toEqual([true, 48]);
                return [buffer.byteOffset / 4, buffer.getSize()];
            });
            expect(layout).toEqual([
                [0, 3],
                [3, 3],
                [6, 4],
                [10, 1],
                [11, 1],
            ]);
            expect([mesh.isVisible, mesh.forcedInstanceCount, batch.drawnInstances()]).toEqual([true, 1, 1]);
            expect(batch.isSettled()).toBe(false);
        });

        it('takes the buffer that replaces one the particles have outgrown', () => {
            const [system, batch] = add({startLife: new ConstantValue(5)});
            frame();
            const before = bound(batch);
            frame();
            expect(bound(batch)).toBe(before);
            system.emitParticles(1000);
            frame();
            expect(bound(batch)).not.toBe(before);
            expect(bound(batch)).toBe(system._simulation.simulation!.instances);
            expect(batch.drawnInstances()).toBe(system.particleNum);
        });

        it('is hidden at once when the instances go, which may be between two frames', () => {
            const [system, first] = add({startLife: new ConstantValue(5)});
            frame();
            expect(first.mesh.isVisible).toBe(true);
            // Laid out anew by a call from outside the renderer's update.
            system.renderMode = RenderMode.StretchedBillBoard;
            system.emitParticles(1);
            expect(first.mesh.isVisible).toBe(false);
            frame();
            const batch = renderer.batches[renderer.systemToBatchIndex.get(system)!] as GpuSpriteBatch;
            const visible = () => batch.mesh.isVisible;
            expect([visible(), batch.drawnInstances()]).toEqual([true, 3]);
            expect(bound(batch)).toBe(system._simulation.simulation!.instances);

            system.simulationTarget = 'cpu';
            system.emitParticles(1);
            expect([visible(), batch.drawnInstances()]).toEqual([false, 0]);
            const [other, itsBatch] = add();
            frame();
            expect(itsBatch.mesh.isVisible).toBe(true);
            other.dispose();
            expect(itsBatch.mesh.isVisible).toBe(false);
        });

        it('draws a paused system as it was edited', () => {
            const [system, batch] = add();
            frame();
            system.pause();
            system.behaviors = [new RotationOverLife(new ConstantValue(1))];
            frame();
            expect(system._simulation.simulation!.isCurrent()).toBe(true);
            expect([batch.mesh.isVisible, batch.drawnInstances()]).toEqual([true, 1]);
            system.trails = {};
            frame();
            expect(system.activeSimulationTarget).toBe('cpu');
            expect([batch.mesh.isVisible, batch.systems.size]).toEqual([false, 0]);
            expect(gpu.liveBuffers).toEqual([]);
            // And with what it emits while it is paused still.
            system.emitParticles(2);
            frame();
            const now = renderer.batches[renderer.systemToBatchIndex.get(system)!];
            expect(now).not.toBeInstanceOf(GpuSpriteBatch);
            expect(now.mesh.isVisible).toBe(true);
        });

        it.each<[string, (system: ParticleSystem) => void]>([
            ['a stretched billboard', (system) => (system.renderMode = RenderMode.StretchedBillBoard)],
            ['a mesh', (system) => (system.renderMode = RenderMode.Mesh)],
            ['aligned with its emitter', (system) => (system.rendererSettings.renderAlignment = 'local')],
        ])('draws a paused system edited to be %s, whether time goes on for others or not', (_what, edit) => {
            for (const refreshes of [false, true]) {
                const [system] = add({looping: false});
                frame();
                system.emitParticles(5);
                frame();
                const {particleNum} = system;
                system.pause();
                edit(system);
                system.neededToUpdateRender = true;
                for (let i = 0; i < 3; i++) {
                    if (refreshes) {
                        renderer.refreshBatches();
                        engine.endFrame();
                    } else {
                        frame();
                    }
                    const batch = renderer.batches[renderer.systemToBatchIndex.get(system)!];
                    expect(batch).toBeInstanceOf(GpuSpriteBatch);
                    expect([batch.mesh.isVisible, batch.drawnInstances()]).toEqual([true, particleNum]);
                }
                expect(system.neededToUpdateRender).toBe(false);
            }
        });

        it('draws on, in the same batch, a system whose flipbook is edited to come back to another first frame', () => {
            const flipbook = new FrameOverLife(new ConstantValue(0), {fps: 60, frameCount: 16});
            const sheet = {uTileCount: 4, vTileCount: 4, blendTiles: true};
            const [system, batch] = add({...sheet, startLife: new ConstantValue(5), behaviors: [flipbook]});
            for (let i = 0; i < 5; i++) {
                frame();
            }
            const {material} = batch.mesh;
            const instances = system._simulation.simulation!.instances;
            for (const paused of [false, true]) {
                if (paused) {
                    system.pause();
                }
                for (const frameCount of [16, 5, 16]) {
                    flipbook.frameCount = frameCount;
                    frame();
                    expect(renderer.batches[renderer.systemToBatchIndex.get(system)!]).toBe(batch);
                    expect([batch.mesh.isVisible, batch.drawnInstances() > 0]).toEqual([true, true]);
                    expect([batch.mesh.material, bound(batch, 'uvTile')]).toEqual([material, instances]);
                    expect(batch.mesh.getVertexBuffer('uvTile')!.getSize()).toBe(2);
                }
            }
        });

        it('draws the particles where they stood while the kernels of an edit compile', () => {
            const [system, batch] = add({startLife: new ConstantValue(5)});
            for (let i = 0; i < 5; i++) {
                frame();
            }
            const instances = system._simulation.simulation!.instances;
            gpu.holdsCompiles = true;
            system.addBehavior(new RotationOverLife(new ConstantValue(1)));
            for (let i = 0; i < 4; i++) {
                frame();
                expect([batch.mesh.isVisible, batch.drawnInstances()]).toEqual([true, 5]);
                expect(bound(batch)).toBe(instances);
            }
            expect(system.particleNum).toBe(9);
            gpu.finishCompiles();
            frame();
            expect([batch.drawnInstances(), particlesOf(system).length]).toEqual([10, 10]);
            expect(bound(batch)).toBe(instances);

            // Not once they are gone, though.
            system.addBehavior(new SizeOverLife(flat(1)));
            frame();
            expect(batch.drawnInstances()).toBe(10);
            system.clear();
            system.pause();
            frame();
            expect([batch.mesh.isVisible, batch.drawnInstances()]).toEqual([false, 0]);
            gpu.finishCompiles();
        });

        it('is hidden while there is nothing to draw', () => {
            gpu.holdsCompiles = true;
            const [system, batch] = add();
            frame();
            expect([batch.mesh.isVisible, batch.drawnInstances(), batch.isSettled()]).toEqual([false, 0, true]);
            gpu.finishCompiles();
            frame();
            expect([batch.mesh.isVisible, batch.drawnInstances()]).toEqual([true, 2]);
            system.clear();
            system.pause();
            frame();
            expect([batch.mesh.isVisible, batch.drawnInstances()]).toEqual([false, 0]);
        });

        it('draws no instances laid out for other settings', () => {
            const [system, batch] = add();
            frame();
            // Not taken up yet: that is done at the start of the system's next update.
            forceSet(batch, 'instanceLayout', [['offset', 3]]);
            batch.update();
            expect([batch.mesh.isVisible, batch.drawnInstances()]).toEqual([false, 0]);

            system.renderMode = RenderMode.StretchedBillBoard;
            for (let i = 0; i < 3; i++) {
                frame();
            }
            const drawing = renderer.batches[renderer.systemToBatchIndex.get(system)!] as GpuSpriteBatch;
            expect(drawing.drawnInstances()).toBe(system.particleNum);
            expect(bound(drawing, 'velocity')).toBe(system._simulation.simulation!.instances);
        });

        it('binds again after its own buffers were made anew', () => {
            const [system, batch] = add();
            frame();
            batch.setupBuffers();
            expect(bound(batch)).not.toBe(system._simulation.simulation!.instances);
            frame();
            expect(bound(batch)).toBe(system._simulation.simulation!.instances);
            batch.restoreBuffers();
            frame();
            expect(bound(batch)).toBe(system._simulation.simulation!.instances);
        });

        it('is left to the next system, and never shared', () => {
            const [first, batch] = add();
            const [, other] = add();
            expect(other).not.toBe(batch);
            frame();
            first.dispose();
            expect(batch.vacant).toBe(true);
            frame();
            expect([batch.mesh.isVisible, batch.drawnInstances()]).toEqual([false, 0]);
            const [third, again] = add();
            expect(again).toBe(batch);
            frame();
            expect(bound(batch)).toBe(third._simulation.simulation!.instances);
        });
    });
});
