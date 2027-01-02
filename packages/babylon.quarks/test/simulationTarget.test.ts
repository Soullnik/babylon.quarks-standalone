import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {Constants} from '@babylonjs/core/Engines/constants';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {RawTexture} from '@babylonjs/core/Materials/Textures/rawTexture';
import {Texture} from '@babylonjs/core/Materials/Textures/texture';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {Mesh} from '@babylonjs/core/Meshes/mesh';
import {VertexData} from '@babylonjs/core/Meshes/mesh.vertexData';
import {MeshBuilder} from '@babylonjs/core/Meshes/meshBuilder';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {Scene} from '@babylonjs/core/scene';
import {
    ApplyCollision,
    ApplyForce,
    ApplySequences,
    AxisAngleGenerator,
    Behavior,
    Bezier,
    ColorOverLife,
    ConstantColor,
    ConstantValue,
    createSeededRandom,
    CustomData,
    EmitSubParticleSystem,
    Gradient,
    InheritVelocity,
    IntervalValue,
    Matrix4,
    PiecewiseBezier,
    PointEmitter,
    RandomBetweenCurves,
    Rotation3DOverLife,
    RotationOverLife,
    setRandomSource,
    ShapeJSON,
    SizeOverLife,
    SpriteParticle,
    SubParticleEmitMode,
    Vector3,
    Vector3Function,
    Vector4,
} from 'quarks.core';
import type {BurstParameters} from '../src';
import {BatchedRenderer} from '../src/BatchedRenderer';
import * as devices from '../src/gpu/ComputeDevice';
import {GpuSpriteBatch} from '../src/gpu/GpuSpriteBatch';
import {MeshSurfaceEmitter} from '../src/MeshSurfaceEmitter';
import {ParticleEmitter} from '../src/ParticleEmitter';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {QuarksLoader} from '../src/QuarksLoader';
import {serializeEffect} from '../src/QuarksSerializer';
import {type EffectPlay, SharedEffect} from '../src/SharedEffect';
import {SpriteBatch} from '../src/SpriteBatch';
import {RenderMode, VFXBatch} from '../src/VFXBatch';
import {computeModules, FakeComputeEngine, loadCompute, particlesOf, updatesOf} from './fakeCompute';
import {emptyMeta, restoreContext} from './internals';

/**
 * Where a system is simulated, as its user sees it: what `simulationTarget` asks for, what the
 * system runs on and why, and what becomes of its particles and its batch when that changes. The
 * GPU is the fake one of fakeCompute.ts; what the kernels compute is compared with the CPU on a
 * real one by the parity page.
 */
const STEP = 1 / 60;
let engine: FakeComputeEngine;
let scene: Scene;
let renderer: BatchedRenderer;
let warn: jest.SpyInstance;

beforeEach(async () => {
    engine = new FakeComputeEngine();
    scene = new Scene(engine);
    renderer = new BatchedRenderer('effects', scene);
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await loadCompute(engine);
});

afterEach(() => {
    expect(engine.gpu.problems).toEqual([]);
    warn.mockRestore();
    scene.dispose();
    engine.dispose();
});

const burst = (count: number, time = 0): BurstParameters => ({
    time,
    count: new ConstantValue(count),
    cycle: 1,
    interval: 0,
    probability: 1,
});

/** Sixty particles a second that live for half of one, on the target the renderer says. */
function system(parameters: Partial<ParticleSystemParameters> = {}): ParticleSystem {
    return new ParticleSystem({
        scene,
        duration: 1,
        looping: true,
        startLife: new ConstantValue(0.5),
        startSpeed: new ConstantValue(1),
        startSize: new ConstantValue(1),
        startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
        emissionOverTime: new ConstantValue(60),
        shape: new PointEmitter(),
        ...parameters,
    });
}

const seconds = (value: number) => new ConstantValue(value);

const onGpu = (parameters: Partial<ParticleSystemParameters> = {}) => system({simulationTarget: 'gpu', ...parameters});

const heard = () => {};
/** Keeps a system on the CPU until {@link unheard}, and returns it. */
function listened(ps: ParticleSystem): ParticleSystem {
    ps.addEventListener('particleDied', heard);
    return ps;
}
const unheard = (ps: ParticleSystem) => ps.removeEventListener('particleDied', heard);
/** The reason that gives. */
const LISTENED = 'a particleDied listener';

/** Adds a system to the renderer and returns it. */
function play(ps: ParticleSystem): ParticleSystem {
    renderer.addSystem(ps);
    return ps;
}

function frames(count: number): void {
    for (let i = 0; i < count; i++) {
        renderer.update(STEP);
        engine.endFrame();
    }
}

/** The batch that draws `ps`. */
const batchOf = (ps: ParticleSystem) => renderer.batches.find((batch) => batch.systems.has(ps));

/** Buffers of the simulations that are still on the GPU. */
const buffers = () => engine.gpu.liveBuffers.map((buffer) => buffer.label);

/** Slows particles down; a behavior from outside the library. */
class Drag implements Behavior {
    type = 'Drag';
    initialize(): void {}
    update(particle: SpriteParticle, delta: number): void {
        particle.velocity.multiplyScalar(1 - delta);
    }
    frameUpdate(): void {}
    toJSON() {
        return {type: this.type};
    }
    clone(): Behavior {
        return new Drag();
    }
    reset(): void {}
}

/** A shape from outside the library. */
class LineEmitter extends PointEmitter {
    override type = 'line';
    override toJSON(): ShapeJSON {
        return {type: 'line'};
    }
}

/** A generator from outside the library. */
class Twice extends ConstantValue {
    override genValue(): number {
        return this.value * 2;
    }
}
class Dawn extends Gradient {}
class Stretch extends Vector3Function {}
class Swing extends AxisAngleGenerator {}

const ones = () => [new ConstantValue(1), new ConstantValue(1), new ConstantValue(1)] as const;

describe('simulationTarget', () => {
    it('is unset by default, takes the three targets and drops anything else', () => {
        expect(system().simulationTarget).toBeUndefined();
        for (const simulationTarget of ['cpu', 'gpu', 'auto'] as const) {
            expect(system({simulationTarget}).simulationTarget).toBe(simulationTarget);
        }
        for (const wrong of ['GPU', '', 1, true, null, {}]) {
            expect(system({simulationTarget: wrong as never}).simulationTarget).toBeUndefined();
        }
    });

    it('is the CPU for anything that is not one of them, on the renderer too', () => {
        renderer.simulationTarget = 'GPU' as never;
        const ps = play(system());
        const own = play(onGpu());
        own.simulationTarget = true as never;
        frames(1);
        expect([ps.activeSimulationTarget, own.activeSimulationTarget]).toEqual(['cpu', 'cpu']);
        expect(own.simulationFallbackReasons).toEqual([]);
    });

    it('is the renderer’s while unset, and that is the CPU until told otherwise', () => {
        expect(renderer.simulationTarget).toBe('cpu');
        const [follows, stays] = [play(system()), play(system({simulationTarget: 'cpu'}))];
        const own = play(onGpu());
        const targets = () => [follows, stays, own].map((ps) => ps.activeSimulationTarget);
        expect(targets()).toEqual(['cpu', 'cpu', 'gpu']);

        renderer.simulationTarget = 'gpu';
        frames(1);
        expect(targets()).toEqual(['gpu', 'cpu', 'gpu']);
        renderer.simulationTarget = 'cpu';
        frames(1);
        expect(targets()).toEqual(['cpu', 'cpu', 'gpu']);

        // And back to the renderer's once unset again.
        own.simulationTarget = undefined;
        frames(1);
        expect(targets()).toEqual(['cpu', 'cpu', 'cpu']);
        expect(warn).not.toHaveBeenCalled();
    });

    it('is the one of the renderer the system is moved to', () => {
        const other = new BatchedRenderer('other', scene);
        other.simulationTarget = 'gpu';
        const ps = play(system());
        frames(5);
        expect(ps.activeSimulationTarget).toBe('cpu');
        other.addSystem(ps);
        expect(ps.activeSimulationTarget).toBe('gpu');
        expect(ps.particleNum).toBe(0);
        expect(other.batches[0]).toBeInstanceOf(GpuSpriteBatch);
        renderer.addSystem(ps);
        expect(ps.activeSimulationTarget).toBe('cpu');
        expect(buffers()).toEqual([]);
    });

    it('holds for a system updated by hand, in no renderer', () => {
        const unset = system();
        const told = onGpu();
        for (let i = 0; i < 10; i++) {
            unset.update(STEP);
            told.update(STEP);
        }
        expect(unset.activeSimulationTarget).toBe('cpu');
        expect(told.activeSimulationTarget).toBe('gpu');
        expect(told.particleNum).toBe(unset.particleNum);
        expect(told.particleNum).toBeGreaterThan(0);
    });

    it('is copied by clone(), given to the constructor or set later', () => {
        const ps = onGpu();
        expect(ps.clone().simulationTarget).toBe('gpu');
        ps.simulationTarget = 'auto';
        expect(ps.clone().simulationTarget).toBe('auto');
        ps.simulationTarget = undefined;
        expect(ps.clone().simulationTarget).toBeUndefined();
        const copy = (play(onGpu()).emitter.clone('copy') as ParticleEmitter).system as ParticleSystem;
        expect(copy.simulationTarget).toBe('gpu');
    });

    it('is not a part of the effect: never written, and not read from a file that has it', () => {
        const ps = play(onGpu());
        frames(3);
        const json = ps.toJSON(emptyMeta());
        expect(json).not.toHaveProperty('simulationTarget');
        expect(json).toEqual(system().toJSON(emptyMeta()));
        const document = JSON.stringify(serializeEffect(ps.emitter));
        expect(document).not.toContain('simulation');

        const given = {...json, simulationTarget: 'gpu'};
        expect(ParticleSystem.fromJSON(given, emptyMeta(), scene).simulationTarget).toBeUndefined();
        const loaded = new QuarksLoader(scene).parse(JSON.parse(document)) as ParticleEmitter;
        expect((loaded.system as ParticleSystem).simulationTarget).toBeUndefined();
    });
});

describe('a system on the GPU', () => {
    it('is there once added, keeps no particles on the CPU, and counts them as the CPU does', () => {
        const parameters = {startLife: new ConstantValue(0.2), emissionBursts: [burst(7, 0.1)]};
        const ps = play(onGpu(parameters));
        const reference = play(system(parameters));
        expect(ps.activeSimulationTarget).toBe('gpu');
        expect(ps.simulationFallbackReasons).toEqual([]);
        const counts = new Set<number>();
        for (let i = 0; i < 90; i++) {
            frames(1);
            expect(ps.particleNum).toBe(reference.particleNum);
            expect(particlesOf(ps)).toHaveLength(ps.particleNum);
            expect(ps.particles).toHaveLength(0);
            counts.add(ps.particleNum);
        }
        expect(counts.size).toBeGreaterThan(5);
        expect(renderer.liveParticleCount).toBe(2 * ps.particleNum);
        expect(warn).not.toHaveBeenCalled();
    });

    it('plays to its end and stops as on the CPU', () => {
        const events: Record<string, string[]> = {cpu: [], gpu: []};
        const systems = (['cpu', 'gpu'] as const).map((simulationTarget) => {
            const ps = play(system({simulationTarget, looping: false, stopAction: 'destroy', prewarm: false}));
            ps.addEventListener('finished', () => events[simulationTarget].push(`finished ${frame}`));
            ps.addEventListener('destroy', () => events[simulationTarget].push(`destroy ${frame}`));
            return ps;
        });
        let frame = 0;
        for (; frame < 120; frame++) frames(1);
        expect(events.gpu).toEqual(events.cpu);
        expect(events.gpu).toHaveLength(2);
        expect(systems.every((ps) => ps.isDisposed)).toBe(true);
        expect(buffers()).toEqual([]);
    });

    it('drops its particles on clear(), and starts over on restart()', () => {
        const ps = play(onGpu());
        frames(20);
        const {particleNum} = ps;
        ps.clear();
        expect(ps.particleNum).toBe(0);
        frames(1);
        expect(ps.particleNum).toBeLessThan(3);
        expect(particlesOf(ps)).toHaveLength(ps.particleNum);
        ps.restart();
        expect(ps.particleNum).toBe(0);
        frames(20);
        expect(ps.particleNum).toBe(particleNum);
        expect(particlesOf(ps)).toHaveLength(particleNum);
        expect(ps.activeSimulationTarget).toBe('gpu');
    });

    it('is known to a behavior that joins it as it plays, and sees no particle born', () => {
        const ps = play(onGpu({looping: false, emissionOverTime: seconds(0), emissionBursts: [burst(5)]}));
        frames(3);
        const force = new ApplyForce(new Vector3(0, -1, 0), seconds(1));
        ps.addBehavior(force);
        frames(3);
        expect(ps.activeSimulationTarget).toBe('gpu');
        expect(force.ps).toBe(ps);
    });
});

describe('the random numbers of a system on the GPU', () => {
    const quiet = {emissionOverTime: new ConstantValue(0), emissionBursts: [burst(3)]};
    const seeds = (ps: ParticleSystem) => particlesOf(ps).map(({seed}) => seed);

    it('are those of its seed in its first play too, whenever that is set', () => {
        const first = play(onGpu({...quiet, seed: 5}));
        const later = play(onGpu(quiet));
        const changed = play(onGpu({...quiet, seed: 1}));
        later.seed = changed.seed = 5;
        frames(2);
        const expected = seeds(first);
        expect(new Set(expected).size).toBe(3);
        for (const ps of [first, later, changed]) {
            expect(seeds(ps)).toEqual(expected);
            ps.restart();
        }
        frames(2);
        for (const ps of [first, later, changed]) {
            expect(seeds(ps)).toEqual(expected);
        }
    });

    it('are others from a new seed on, for those not spawned yet', () => {
        const lives = {startLife: new IntervalValue(0.1, 2), emissionBursts: [burst(200)], seed: 1};
        engine.gpu.holdsCompiles = true;
        const [ps, reference] = [play(onGpu({...quiet, ...lives})), play(onGpu({...quiet, ...lives}))];
        frames(2);
        ps.seed = 9;
        engine.gpu.finishCompiles();
        for (let i = 0; i < 100; i++) {
            frames(1);
            // The count is of the lives the GPU rolls too.
            expect(particlesOf(ps)).toHaveLength(ps.particleNum);
        }
        expect(seeds(ps)).not.toEqual([]);
        expect(ps.particleNum).toBeGreaterThan(0);
        frames(200);
        for (const each of [ps, reference]) {
            each.emitParticles(4);
        }
        frames(1);
        expect(seeds(ps)).not.toEqual(seeds(reference));
    });

    it('come from the source of the library without a seed', () => {
        const rolled = () => {
            setRandomSource(createSeededRandom(11));
            try {
                const ps = play(onGpu(quiet));
                frames(2);
                return seeds(ps);
            } finally {
                setRandomSource(null);
            }
        };
        expect(rolled()).toEqual(rolled());
    });
});

describe('an engine without compute shaders', () => {
    const REASON = 'the engine has no compute shaders, which take WebGPU';

    it('plays a system told to run on the GPU on the CPU, without a word', () => {
        const webgl = new NullEngine();
        const plain = new Scene(webgl);
        const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
            jest.spyOn(console, method).mockImplementation(() => {})
        );
        const loads = computeModules.loads;
        const effects = new BatchedRenderer('webgl', plain);
        const play = (simulationTarget?: 'cpu' | 'gpu' | 'auto') => {
            const ps = system({scene: plain, simulationTarget, seed: 5});
            effects.addSystem(ps);
            return ps;
        };
        const [cpu, gpu, auto, unset] = [play('cpu'), play('gpu'), play('auto'), play()];
        effects.simulationTarget = 'gpu';
        for (let i = 0; i < 30; i++) effects.update(STEP);
        gpu.restart();
        cpu.restart();
        for (let i = 0; i < 30; i++) effects.update(STEP);

        const state = (ps: ParticleSystem) =>
            ps.particles.slice(0, ps.particleNum).map(({position, age}) => [position.x, position.y, position.z, age]);
        expect(cpu.particleNum).toBeGreaterThan(20);
        expect(state(gpu)).toEqual(state(cpu));
        for (const ps of [cpu, gpu, auto, unset]) {
            expect(ps.activeSimulationTarget).toBe('cpu');
            expect(ps.simulationFallbackReasons).toEqual(ps === cpu ? [] : [REASON]);
        }
        // All share a batch, as without a word of the GPU.
        expect(effects.batches).toHaveLength(1);
        expect(computeModules.loads).toBe(loads);
        for (const spy of spies) {
            expect(spy).not.toHaveBeenCalled();
            spy.mockRestore();
        }
        plain.dispose();
        webgl.dispose();
    });

    it('is one on WebGPU without them, too', () => {
        engine.getCaps().supportComputeShaders = false;
        const ps = play(onGpu());
        expect(ps.simulationFallbackReasons).toEqual([REASON]);
        expect(ps.activeSimulationTarget).toBe('cpu');
        ps.simulationTarget = 'cpu';
        frames(1);
        expect(ps.simulationFallbackReasons).toEqual([]);
        expect(warn).not.toHaveBeenCalled();
    });
});

/** Everything that keeps a system on the CPU, with the reason it gives. */
const REJECTED: Array<[string, () => ParticleSystem, string]> = [
    ['trails', () => onGpu({renderMode: RenderMode.Trail}), 'trails'],
    ['trails of its particles', () => onGpu({trails: {}}), 'trails behind the particles'],
    ['a listener of the particles’ deaths', () => listened(onGpu()), LISTENED],
    [
        'a behavior from outside the library',
        () => onGpu({behaviors: [new Drag()]}),
        'a behavior of its own kind (Drag)',
    ],
    [
        'a shape from outside the library',
        () => onGpu({shape: new LineEmitter()}),
        'an emitter shape of its own kind (line)',
    ],
    [
        'a start value from outside the library',
        () => onGpu({startSpeed: new Twice(1)}),
        'startSpeed: a generator of its own kind',
    ],
    [
        'a behavior’s value from outside the library',
        () => onGpu({behaviors: [new RotationOverLife(new Twice(1))]}),
        'a value generator of its own kind (Twice)',
    ],
    [
        'collisions with the host’s physics',
        () => onGpu({behaviors: [new ApplyCollision({resolve: () => false}, 0.5)]}),
        'ApplyCollision with a physics resolver',
    ],
    [
        'a behavior’s colour from outside the library',
        () => onGpu({behaviors: [new ColorOverLife(new Dawn())]}),
        'a colour generator of its own kind (Dawn)',
    ],
    [
        'a behavior’s vector from outside the library',
        () => onGpu({behaviors: [new SizeOverLife(new Stretch(...ones()))]}),
        'a vector generator of its own kind (Stretch)',
    ],
    [
        'a behavior’s rotation from outside the library',
        () =>
            onGpu({
                renderMode: RenderMode.Mesh,
                behaviors: [new Rotation3DOverLife(new Swing(new Vector3(0, 1, 0), new ConstantValue(1)))],
            }),
        'a rotation generator of its own kind (Swing)',
    ],
    [
        'a start rotation from outside the library',
        () =>
            onGpu({
                renderMode: RenderMode.Mesh,
                startRotation: new Swing(new Vector3(0, 1, 0), new ConstantValue(1)),
            }),
        'startRotation: a generator of its own kind',
    ],
    ['sequences', () => onGpu({behaviors: [new ApplySequences(0.1)]}), 'ApplySequences'],
    [
        'sub emitters',
        () => {
            const ps = onGpu();
            ps.addBehavior(new EmitSubParticleSystem(ps, false, system().emitter, SubParticleEmitMode.Death));
            return ps;
        },
        'EmitSubParticleSystem: its sub emitters follow the particles on the CPU',
    ],
    [
        'being a sub emitter in local space',
        () => onGpu({onlyUsedByOther: true}),
        'a sub emitter simulated in local space, whose particles follow their parents',
    ],
];

describe('what cannot run on the GPU', () => {
    it.each(REJECTED)('stays on the CPU and says why, once: %s', (_name, make, reason) => {
        const ps = make();
        ps.emitter.name = 'embers';
        play(ps);
        expect(ps.simulationTarget).toBe('gpu');
        expect(ps.activeSimulationTarget).toBe('cpu');
        expect(ps.simulationFallbackReasons).toEqual([reason]);
        frames(20);
        ps.restart();
        frames(20);
        expect(ps.simulationFallbackReasons).toEqual([reason]);
        expect(ps.particles.slice(0, ps.particleNum)).toHaveLength(ps.onlyUsedByOther ? 0 : 20);
        expect(batchOf(ps)).not.toBeInstanceOf(GpuSpriteBatch);
        expect(warn.mock.calls).toEqual([
            [`[babylon.quarks] "embers" is simulated on the CPU, not the GPU it asked for: ${reason}.`],
        ]);
        expect(buffers()).toEqual([]);
    });

    it('gives every reason there is', () => {
        const ps = play(onGpu({trails: {}, behaviors: [new Drag(), new Drag(), new ApplySequences(1)]}));
        const reasons = ['trails behind the particles', 'a behavior of its own kind (Drag)', 'ApplySequences'];
        expect(ps.simulationFallbackReasons).toEqual(reasons);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain(`${reasons.join('; ')}.`);
    });

    it('warns for the "gpu" of the system alone: a renderer’s, or "auto", asks for what can be', () => {
        const auto = play(listened(system({simulationTarget: 'auto', emissionOverTime: new ConstantValue(5000)})));
        expect(auto.simulationFallbackReasons).toEqual([LISTENED]);
        expect(warn).not.toHaveBeenCalled();
        renderer.simulationTarget = 'gpu';
        const unset = play(listened(system()));
        expect(unset.simulationFallbackReasons).toEqual([LISTENED]);
        expect(warn).not.toHaveBeenCalled();
        play(listened(onGpu()));
        expect(warn).toHaveBeenCalledTimes(1);
    });

    it('warns for a system that comes to ask for itself, whoever asked for it before', () => {
        const makers = [
            () => {
                renderer.simulationTarget = 'gpu';
                return play(listened(system()));
            },
            () => {
                renderer.simulationTarget = 'cpu';
                const emissionOverTime = new ConstantValue(5000);
                return play(listened(system({simulationTarget: 'auto', emissionOverTime})));
            },
        ];
        for (const make of makers) {
            warn.mockClear();
            const ps = make();
            frames(3);
            expect(ps.simulationFallbackReasons).toEqual([LISTENED]);
            expect(warn).not.toHaveBeenCalled();
            ps.simulationTarget = 'gpu';
            frames(3);
            ps.restart();
            frames(3);
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0][0]).toContain(LISTENED);
            renderer.deleteSystem(ps);
        }
    });

    it('is left when it goes together with the target, also while the system is paused', () => {
        const ps = play(onGpu());
        frames(5);
        ps.pause();
        listened(ps);
        ps.simulationTarget = 'cpu';
        ps.emitParticles(3);
        expect([ps.activeSimulationTarget, ps.particleNum]).toEqual(['cpu', 3]);
        unheard(ps);
        ps.simulationTarget = 'gpu';
        ps.play();
        frames(3);
        expect([ps.activeSimulationTarget, ps.simulationFallbackReasons]).toEqual(['gpu', []]);
        expect(particlesOf(ps)).toHaveLength(ps.particleNum);
    });

    it('moves to the CPU when it comes up mid-play, and back once it is gone', () => {
        const ps = play(onGpu());
        frames(20);
        const listener = jest.fn();
        ps.addEventListener('particleDied', listener);
        frames(1);
        expect(ps.activeSimulationTarget).toBe('cpu');
        expect(ps.simulationFallbackReasons).toEqual(['a particleDied listener']);
        expect(buffers()).toEqual([]);
        frames(40);
        expect(listener).toHaveBeenCalled();

        ps.removeEventListener('particleDied', listener);
        frames(1);
        expect(ps.activeSimulationTarget).toBe('gpu');
        expect(ps.simulationFallbackReasons).toEqual([]);
        frames(10);
        expect(particlesOf(ps)).toHaveLength(ps.particleNum);
        expect(warn).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['a listener', listened, LISTENED],
        ['renderMode', (ps: ParticleSystem) => (ps.renderMode = RenderMode.Trail), 'trails'],
        ['trails', (ps: ParticleSystem) => (ps.trails = {}), 'trails behind the particles'],
        ['behaviors', (ps: ParticleSystem) => ps.addBehavior(new Drag()), 'a behavior of its own kind (Drag)'],
        [
            'shape',
            (ps: ParticleSystem) => (ps.emitterShape = new LineEmitter()),
            'an emitter shape of its own kind (line)',
        ],
        ['startSize', (ps: ParticleSystem) => (ps.startSize = new Twice(1)), 'startSize: a generator of its own kind'],
    ])('is noticed when %s is set to it in the middle of a play', (_name, change, reason) => {
        const ps = play(onGpu());
        frames(20);
        change(ps);
        frames(2);
        expect(ps.activeSimulationTarget).toBe('cpu');
        expect(ps.simulationFallbackReasons).toEqual([reason]);
        expect(batchOf(ps)).not.toBeInstanceOf(GpuSpriteBatch);
        // The particles it had are gone, and it goes on emitting.
        expect(ps.particleNum).toBeLessThan(5);
        frames(20);
        expect(ps.particles.length).toBeGreaterThan(10);
        expect(buffers()).toEqual([]);
    });

    it('goes back to the GPU once its trails are unset', () => {
        const ps = play(onGpu({trails: {}}));
        frames(20);
        expect([ps.activeSimulationTarget, ps.simulationFallbackReasons]).toEqual([
            'cpu',
            ['trails behind the particles'],
        ]);
        expect(ps._ribbons!.particleNum).toBe(ps.particleNum);
        ps.trails = undefined;
        frames(2);
        expect([ps.activeSimulationTarget, ps.simulationFallbackReasons]).toEqual(['gpu', []]);
        frames(10);
        expect(particlesOf(ps)).toHaveLength(ps.particleNum);
    });

    it('is noticed when a changed render setting has the kernels written anew', () => {
        const ps = play(onGpu());
        frames(5);
        ps.onlyUsedByOther = true;
        ps.gradientMap = {ramp: new Texture(null, scene), bind: {offset: 'custom1.x'}};
        frames(1);
        expect(ps.activeSimulationTarget).toBe('cpu');
        expect(ps.simulationFallbackReasons).toEqual([
            'a sub emitter simulated in local space, whose particles follow their parents',
        ]);
        expect(ps.particleNum).toBe(0);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(batchOf(ps)).not.toBeInstanceOf(GpuSpriteBatch);
        expect(buffers()).toEqual([]);
    });

    it('is a sub emitter’s parent, but not the sub emitter in world space', () => {
        const make = () => {
            const child = play(
                onGpu({worldSpace: true, emissionOverTime: new ConstantValue(0), emissionBursts: [burst(3)]})
            );
            const parent = play(onGpu({startLife: new ConstantValue(0.1)}));
            parent.addBehavior(new EmitSubParticleSystem(parent, false, child.emitter, SubParticleEmitMode.Death));
            return {child, parent};
        };
        const {child, parent} = make();
        frames(1);
        expect(parent.activeSimulationTarget).toBe('cpu');
        expect(child.activeSimulationTarget).toBe('gpu');
        frames(20);
        expect(child.particleNum).toBeGreaterThan(10);
        expect(child.particleNum % 3).toBe(0);
        expect(particlesOf(child)).toHaveLength(child.particleNum);
        expect(warn).toHaveBeenCalledTimes(1);
    });
});

describe('an effect a SharedEffect plays', () => {
    const warnings = () => warn.mock.calls.filter(([text]) => String(text).includes('SharedEffect'));

    it.each(['gpu', 'auto'] as const)('runs on the CPU for as long, and then on the GPU again (%s)', (target) => {
        const ps = play(
            system({
                simulationTarget: target,
                looping: false,
                emissionOverTime: new ConstantValue(0),
                emissionBursts: [burst(1500)],
            })
        );
        frames(5);
        expect(ps.activeSimulationTarget).toBe('gpu');
        expect(ps.particleNum).toBe(1500);

        const shared = new SharedEffect(ps.emitter);
        expect(ps.activeSimulationTarget).toBe('cpu');
        expect(ps.simulationFallbackReasons).toEqual([
            'a SharedEffect, whose plays each keep track of their own particles',
        ]);
        expect(ps.particleNum).toBe(0);
        const here = shared.play({position: new Vector3(0, 0, 0) as never});
        const there = shared.play({position: new Vector3(9, 0, 0) as never});
        frames(5);
        expect(ps.activeSimulationTarget).toBe('cpu');
        expect(batchOf(ps)).not.toBeInstanceOf(GpuSpriteBatch);
        expect(ps.particleNum).toBe(3000);
        expect(ps.particles[0].play).toBe(here);
        frames(40);
        expect([here.isFinished, there.isFinished, shared.activeCount]).toEqual([true, true, 0]);

        shared.dispose();
        expect(ps.activeSimulationTarget).toBe('gpu');
        expect(ps.simulationFallbackReasons).toEqual([]);
        frames(5);
        expect(ps.particleNum).toBe(1500);
        expect(particlesOf(ps)).toHaveLength(1500);
        expect(batchOf(ps)).toBeInstanceOf(GpuSpriteBatch);
        // The one that was told to run there says why it does not, once; the choice of 'auto' is nobody's worry.
        expect(warnings()).toHaveLength(target === 'gpu' ? 1 : 0);
    });

    it('keeps its particles when it is told to run on the GPU meanwhile', () => {
        const ps = play(system());
        const shared = new SharedEffect(ps.emitter);
        const one = shared.play();
        frames(10);
        const {particleNum} = ps;
        expect(particleNum).toBeGreaterThan(5);
        renderer.simulationTarget = 'gpu';
        frames(1);
        expect(ps.activeSimulationTarget).toBe('cpu');
        expect(ps.particleNum).toBe(particleNum + 1);
        one.stop();
        frames(40);
        expect(one.isFinished).toBe(true);
        shared.dispose();
        frames(2);
        expect(ps.activeSimulationTarget).toBe('gpu');
    });

    /** A system of its own that others emit into: three particles for each, of a second. */
    const sparks = (parameters: Partial<ParticleSystemParameters> = {}) =>
        play(
            onGpu({
                worldSpace: true,
                startLife: seconds(1),
                emissionOverTime: new ConstantValue(0),
                emissionBursts: [burst(3)],
                ...parameters,
            })
        );
    /** Those of the plays, beside what it had emitted for itself until then. */
    const ofPlays = ({particles, particleNum}: ParticleSystem) =>
        particles.slice(0, particleNum).filter(({play}) => play !== undefined).length;
    const emitInto = (parent: ParticleSystem, child: ParticleSystem) =>
        parent.addBehavior(new EmitSubParticleSystem(parent, false, child.emitter, SubParticleEmitMode.Birth));
    /** Bursts two particles of a fifth of a second. */
    const hit = (into?: ParticleSystem) => {
        const parent = play(
            system({
                looping: false,
                startLife: seconds(0.2),
                emissionOverTime: new ConstantValue(0),
                emissionBursts: [burst(2)],
            })
        );
        if (into !== undefined) emitInto(parent, into);
        return parent;
    };

    it.each(['cpu', 'gpu'] as const)('waits for what it emits into a system outside of it, told "%s"', (target) => {
        // Three of each parent for each play at most: the first one's.
        const child = sparks({simulationTarget: target, maxParticles: 3});
        frames(2);
        expect(child.activeSimulationTarget).toBe(target);
        const shared = new SharedEffect(hit(child).emitter);
        expect(child.activeSimulationTarget).toBe('cpu');
        const plays = [shared.play(), shared.play()];
        frames(30);
        expect(ofPlays(child)).toBe(6);
        expect(plays.map((one) => one.isFinished)).toEqual([false, false]);
        frames(40);
        expect(child.particleNum).toBe(0);
        expect(plays.map((one) => one.isFinished)).toEqual([true, true]);
        if (target === 'gpu') {
            expect(child.simulationFallbackReasons).toEqual([
                'the sub emissions of a SharedEffect, whose plays each keep track of their own particles',
            ]);
            expect(warnings()).toHaveLength(1);
        }
        shared.dispose();
        frames(2);
        expect(child.activeSimulationTarget).toBe(target);
    });

    it('keeps a system several effects emit into on the CPU until the last of them is given back', () => {
        const child = sparks();
        const [one, other] = [new SharedEffect(hit(child).emitter), new SharedEffect(hit(child).emitter)];
        one.dispose();
        frames(2);
        expect(child.activeSimulationTarget).toBe('cpu');
        other.dispose();
        // Once what the given back effects emit into it there is gone.
        frames(90);
        expect(child.activeSimulationTarget).toBe('gpu');
    });

    it('takes in a sub emitter added or aimed elsewhere later, and those that one emits into', () => {
        const [first, second, third] = [sparks(), sparks(), sparks()];
        const where = () => [first, second, third].map((ps) => ps.activeSimulationTarget);
        emitInto(second, third);
        const parent = hit();
        const shared = new SharedEffect(parent.emitter);
        const one = shared.play();
        frames(1);
        // One that emits into another is on the CPU for that already.
        expect(where()).toEqual(['gpu', 'cpu', 'gpu']);
        emitInto(parent, first);
        frames(1);
        expect(where()).toEqual(['cpu', 'cpu', 'gpu']);
        (parent.behaviors[0] as EmitSubParticleSystem).subParticleSystem = second.emitter as never;
        shared.play();
        frames(1);
        expect(where()).toEqual(['cpu', 'cpu', 'cpu']);
        frames(30);
        expect([ofPlays(second), ofPlays(third)]).toEqual([6, 18]);
        expect([one.isFinished, shared.activeCount]).toEqual([true, 1]);
        frames(60);
        expect(shared.activeCount).toBe(0);
        shared.dispose();
        // It goes on by itself, into the third.
        second.endEmit();
        frames(90);
        expect(where()).toEqual(['gpu', 'cpu', 'gpu']);
    });

    it.each(['cpu', 'gpu'] as const)(
        'leaves what it emits into a ring buffer outside of it there, on the "%s"',
        (target) => {
            const decals = sparks({simulationTarget: target, maxParticles: 50, ringBufferMode: 'pauseUntilReplaced'});
            decals.endEmit();
            const shared = new SharedEffect(hit(decals).emitter);
            const plays = [shared.play(), shared.play()];
            frames(60);
            expect(plays.map((one) => one.isFinished)).toEqual([true, true]);
            expect([decals.activeSimulationTarget, decals.particleNum]).toEqual([target, 12]);
            const third = shared.play();
            frames(5);
            third.stop();
            third.clear();
            expect(third.isFinished).toBe(true);
            shared.dispose();
            expect(decals.particleNum).toBe(18);
        }
    );

    it('leaves what it emits into a ring buffer of another SharedEffect there', () => {
        const root = new TransformNode('other', scene);
        const decals = sparks({maxParticles: 50, ringBufferMode: 'pauseUntilReplaced'});
        decals.emitter.parent = root;
        const other = new SharedEffect(root);
        const shared = new SharedEffect(hit(decals).emitter);
        const one = shared.play();
        frames(60);
        expect([one.isFinished, ofPlays(decals), decals.particleNum]).toEqual([true, 0, 6]);
        other.dispose();
        shared.dispose();
    });

    it.each([
        [
            'ringBufferMode',
            {maxParticles: 50},
            (ps: ParticleSystem): unknown => (ps.ringBufferMode = 'pauseUntilReplaced'),
        ],
        [
            'maxParticles',
            {ringBufferMode: 'pauseUntilReplaced'},
            (ps: ParticleSystem): unknown => (ps.maxParticles = 50),
        ],
    ] as const)(
        'leaves what it emitted into a system that is made a ring buffer then, by its %s',
        (_name, look, make) => {
            const decals = sparks(look);
            decals.endEmit();
            const shared = new SharedEffect(hit(decals).emitter);
            const one = shared.play();
            frames(20);
            expect([one.isFinished, decals.particleNum]).toEqual([false, 6]);
            make(decals);
            frames(2);
            expect(one.isFinished).toBe(true);
            const next = shared.play();
            frames(100);
            expect([next.isFinished, decals.particleNum]).toEqual([true, 12]);
            shared.dispose();
            expect(decals.particleNum).toBe(12);
        }
    );

    it.each([
        ['play.clear()', (one: EffectPlay) => one.clear()],
        ['disposing its root', (one: EffectPlay) => one.root.dispose()],
        ['disposing the SharedEffect', (_one: EffectPlay, shared: SharedEffect) => shared.dispose()],
    ])('leaves it there too when %s comes right after that', (_name, end) => {
        const decals = sparks({maxParticles: 50, startLife: seconds(5)});
        decals.endEmit();
        const shared = new SharedEffect(hit(decals).emitter);
        const one = shared.play();
        frames(20);
        decals.ringBufferMode = 'pauseUntilReplaced';
        end(one, shared);
        expect([one.isFinished, decals.particleNum]).toEqual([true, 6]);
        shared.dispose();
        expect(decals.particleNum).toBe(6);
    });

    it('leaves what such a ring buffer goes on emitting to it', () => {
        const smoke = play(
            system({startLife: seconds(0.3), emissionOverTime: new ConstantValue(20), worldSpace: true})
        );
        const decals = sparks({maxParticles: 50, startLife: seconds(5)});
        decals.endEmit();
        emitInto(decals, smoke);
        const shared = new SharedEffect(hit(decals).emitter);
        const one = shared.play();
        frames(20);
        expect(ofPlays(smoke)).toBeGreaterThan(0);
        decals.ringBufferMode = 'pauseUntilReplaced';
        frames(60);
        expect(one.isFinished).toBe(true);
        one.clear();
        frames(60);
        // Six decals, twenty a second each, for a third of one.
        expect([decals.particleNum, ofPlays(smoke)]).toEqual([6, 0]);
        expect(smoke.particleNum).toBeGreaterThan(30);
        shared.dispose();
    });

    it('has no particle to visit once it is finished, wherever its systems are then', () => {
        const smoke = sparks();
        const parent = hit(smoke);
        const shared = new SharedEffect(parent.emitter);
        const one = shared.play();
        frames(20);
        shared.dispose();
        parent.endEmit();
        frames(100);
        smoke.emitParticles(4);
        frames(1);
        expect([smoke.activeSimulationTarget, smoke.particleNum]).toEqual(['gpu', 4]);
        const visit = jest.fn();
        one.forEachParticle(visit);
        expect(visit).not.toHaveBeenCalled();
    });

    it('may be any count of a host, which emits into a system itself', () => {
        const ps = play(system({worldSpace: true, emissionOverTime: new ConstantValue(0), emissionBursts: [burst(3)]}));
        const counted = {alive: 0};
        const state = {
            burstIndex: 0,
            burstWaveIndex: 0,
            burstParticleIndex: 0,
            burstParticleCount: 0,
            isBursting: false,
            time: 0,
            waitEmiting: 0,
            travelDistance: 0,
            play: counted,
        };
        ps.emit(STEP, state, new Matrix4());
        expect([ps.particleNum, counted.alive]).toEqual([3, 3]);
    });

    it('is over once stopped and cleared, or its root disposed, with what it emitted into a system outside of it', () => {
        const smoke = sparks({startLife: seconds(5)});
        smoke.endEmit();
        const shared = new SharedEffect(hit(smoke).emitter);
        const [cleared, dropped, kept, last] = [shared.play(), shared.play(), shared.play(), shared.play()];
        const seen = (one: EffectPlay) => {
            const systems: ParticleSystem[] = [];
            one.forEachParticle((_particle, of) => systems.push(of));
            return systems.filter((of) => of === smoke).length;
        };
        frames(30);
        expect([seen(cleared), smoke.particleNum]).toEqual([6, 24]);
        cleared.stop();
        cleared.clear((of) => of !== smoke);
        expect([cleared.isFinished, seen(cleared)]).toEqual([false, 6]);
        cleared.clear();
        expect([cleared.isFinished, smoke.particleNum]).toEqual([true, 18]);
        dropped.root.dispose();
        expect([dropped.isFinished, smoke.particleNum, shared.activeCount]).toEqual([true, 12, 2]);
        expect([seen(kept), seen(last)]).toEqual([6, 6]);
        shared.dispose();
        expect([kept.isFinished, last.isFinished, smoke.particleNum]).toEqual([true, true, 0]);
    });

    it.each([1, 2, 3])('takes in a system it is aimed at between the steps of a frame, of %s steps', (steps) => {
        // The death of the first of two particles has the sparks of both go elsewhere from the next step
        // on: in the same frame or the one after, by when it is.
        for (let life = 6; life < 9; life++) {
            const [first, second] = [sparks(), sparks()];
            first.endEmit();
            second.endEmit();
            const parent = play(
                system({
                    looping: false,
                    startLife: seconds((life + 0.5) * STEP),
                    emissionOverTime: new ConstantValue(0),
                    emissionBursts: [burst(1), burst(1, 1.5 * STEP)],
                })
            );
            const emitting = new EmitSubParticleSystem(parent, false, first.emitter, SubParticleEmitMode.Death);
            parent.addBehavior(emitting);
            parent.addEventListener('particleDied', () => (emitting.subParticleSystem = second.emitter as never));
            const shared = new SharedEffect(parent.emitter);
            const one = shared.play();
            let most = 0;
            for (let i = 0; i < 200 && !one.isFinished; i++) {
                renderer.update(steps * STEP);
                engine.endFrame();
                most = Math.max(most, second.particleNum);
            }
            expect({life, over: one.isFinished, most, left: second.particleNum}).toEqual({
                life,
                over: true,
                most: 6,
                left: 0,
            });
            expect(second.activeSimulationTarget).toBe('cpu');
            shared.dispose();
            frames(2);
            expect(second.activeSimulationTarget).toBe('gpu');
        }
    });

    it('emits into a sink that is not a ParticleSystem', () => {
        const emit = jest.fn();
        const sink = {emit, duration: 1, looping: false, isDisposed: false, hasPendingEmission: () => false};
        const parent = hit();
        parent.addBehavior(
            new EmitSubParticleSystem(parent, false, {system: sink} as never, SubParticleEmitMode.Birth)
        );
        const shared = new SharedEffect(parent.emitter);
        const one = shared.play();
        frames(30);
        expect(emit).toHaveBeenCalled();
        expect(one.isFinished).toBe(true);
        shared.dispose();
    });
});

describe('what covers what among systems at one distance', () => {
    const still = {startSpeed: seconds(0)};
    const smoke = {...still, blendMode: Constants.ALPHA_COMBINE};
    const flash = {...still, blendMode: Constants.ALPHA_ADD};
    let added: jest.SpyInstance;

    beforeEach(() => {
        scene.activeCamera = new FreeCamera('eye', new BVector3(0, 0, -10), scene);
        added = jest.spyOn(VFXBatch.prototype, 'addToRun');
    });

    afterEach(() => added.mockRestore());

    /** The names of the systems in the order the next frame draws them, those far from the origin left out. */
    const drawn = (names: Record<string, ParticleSystem>): string => {
        frames(5);
        added.mockClear();
        frames(1);
        return added.mock.calls.map(([system]) => Object.keys(names).find((name) => names[name] === system)).join(' ');
    };

    it.each([
        ['materials of their own', {blendMode: Constants.ALPHA_MULTIPLY}],
        ['the first and the last one material', {}],
    ])('stays as it was while a SharedEffect holds them, and after: %s', (_name, look) => {
        renderer.simulationTarget = 'gpu';
        const layers = {
            back: play(system(smoke)),
            // One it cannot run.
            middle: play(listened(system(flash))),
            front: play(system({...smoke, ...look})),
        };
        const root = new TransformNode('effect', scene);
        for (const {emitter} of Object.values(layers)) emitter.parent = root;
        const where = () => Object.values(layers).map((layer) => layer.activeSimulationTarget);
        expect(drawn(layers)).toBe('back middle front');
        expect(where()).toEqual(['gpu', 'cpu', 'gpu']);
        const shared = new SharedEffect(root);
        shared.play();
        expect(drawn(layers)).toBe('back middle front');
        expect(where()).toEqual(['cpu', 'cpu', 'cpu']);
        // The batches they came from are gone by the end of it.
        frames(200);
        expect(drawn(layers)).toBe('back middle front');
        shared.dispose();
        expect(drawn(layers)).toBe('back middle front');
        expect(where()).toEqual(['gpu', 'cpu', 'gpu']);
    });

    it.each([0, 1, 6])('is that of the layers for a SharedEffect made after %s frames', (before) => {
        renderer.simulationTarget = 'gpu';
        const effect = (...layers: ParticleSystem[]) => {
            const root = new TransformNode('effect', scene);
            for (const layer of layers) play(layer).emitter.parent = root;
            return root;
        };
        const layers = {
            smoke: system(smoke),
            flash: system(flash),
            rim: system(smoke),
            otherSmoke: system(smoke),
            otherGlow: system({...still, blendMode: Constants.ALPHA_MULTIPLY}),
        };
        const roots = [effect(layers.smoke, layers.flash, layers.rim), effect(layers.otherSmoke, layers.otherGlow)];
        frames(before);
        const all = 'smoke flash rim otherSmoke otherGlow';
        const shared = roots.map((root) => new SharedEffect(root));
        const plays = shared.map((one) => one.play());
        expect(drawn(layers)).toBe(all);
        // What sets nothing new changes nothing.
        for (const layer of Object.values(layers)) {
            const {
                renderOrder,
                layers: {mask},
            } = layer;
            layer.renderOrder = renderOrder;
            layer.layers.mask = mask;
        }
        expect(drawn(layers)).toBe(all);
        for (const one of plays) {
            one.stop();
            one.clear();
        }
        shared.forEach((one) => one.play());
        expect(drawn(layers)).toBe(all);
        shared.forEach((one) => one.dispose());
        expect(drawn(layers)).toBe(all);
    });

    it('stays as it was when one of a batch goes to the GPU and comes back', () => {
        const layers: Record<string, ParticleSystem> = {one: play(system(smoke)), two: play(system(smoke))};
        const before = drawn(layers);
        const [lower, upper] = before.split(' ').map((name) => layers[name]);
        expect(batchOf(lower)).toBe(batchOf(upper));
        lower.simulationTarget = 'gpu';
        expect(drawn(layers)).toBe(before);
        expect(batchOf(lower)).toBeInstanceOf(GpuSpriteBatch);
        lower.simulationTarget = 'cpu';
        expect(drawn(layers)).toBe(before);
        expect(batchOf(lower)).toBe(batchOf(upper));
    });

    it.each([['one'], ['two'], ['three'], ['one', 'two'], ['one', 'three'], ['two', 'three']])(
        'stays as it was when their settings are set again with %s %s on the GPU',
        (...moved) => {
            const make = (look: typeof smoke) => ({
                one: play(system(look)),
                two: play(system(look)),
                three: play(system(look)),
            });
            const setAgain = (layers: Record<string, ParticleSystem>) => {
                for (const layer of Object.values(layers)) {
                    layer.renderOrder = 0;
                }
            };
            // Those that stay on the CPU have a batch of their own.
            const [layers, reference] = [make(smoke), make(flash)];
            const before = drawn(layers).trim();
            for (const name of moved as Array<keyof typeof layers>) {
                layers[name].simulationTarget = 'gpu';
            }
            frames(2);
            setAgain(layers);
            setAgain(reference);
            expect(drawn(layers).trim()).toBe(drawn(reference).trim());
            expect(drawn(layers).trim()).toBe(before);
        }
    );

    it('does not change for the others when one joins their batch or leaves it', () => {
        const layers = {
            other: play(onGpu(smoke)),
            under: play(system(flash)),
            over: play(system(smoke)),
        };
        expect(drawn(layers)).toBe('other under over');
        layers.other.simulationTarget = 'cpu';
        expect(drawn(layers)).toBe('other under over');
        expect(batchOf(layers.other)).toBe(batchOf(layers.over));
        layers.other.simulationTarget = 'gpu';
        expect(drawn(layers)).toBe('other under over');
        layers.other.dispose();
        expect(drawn(layers)).toBe('under over');
    });

    it('is that of the batches again once the render settings of one have changed', () => {
        const layers = {one: play(onGpu(smoke)), two: play(onGpu(flash))};
        layers.one.simulationTarget = 'cpu';
        expect(drawn(layers)).toBe('one two');
        layers.one.uTileCount = 2;
        expect(drawn(layers)).toBe('two one');
    });
});

describe('custom WGSL', () => {
    /** Slows particles down on either target. */
    class Brake extends Drag {
        static readonly wgsl = {
            inputs: {drag: {type: 'f32', value: (behavior: Brake) => behavior.read()}},
            update: 'particle.velocity *= 1.0 - input.drag * delta;',
        } as const;
        override type = 'Brake';
        drag: unknown = 1;
        read = undefined as never as () => number;
    }
    Brake.prototype.read = function (this: Brake) {
        return this.drag as number;
    };
    /** A class of its own each time, so that what failed before is not remembered. */
    const brake = (update: string, type = 'Brake', functions = ''): Behavior =>
        new (class extends Drag {
            static readonly wgsl = {update, functions};
            override type = type;
        })();

    /** Has sources with `text` fail as a browser does, at the first line with it. */
    function breaks(text: string, message: string): void {
        engine.gpu.failing = ({source}) => source.includes(text);
        engine.gpu.messages = ({computeSourceCode}) => {
            const line = computeSourceCode.split('\n').findIndex((one) => one.includes(text)) + 1;
            return `Line ${line}, Offset 1, Length 3, error: ${message}`;
        };
    }

    it('runs on the GPU, and its loop on the CPU no more', () => {
        const own = new Brake();
        delete (own as Partial<Brake>).read;
        const update = jest.spyOn(Brake.prototype, 'update');
        const frameUpdate = jest.spyOn(Brake.prototype, 'frameUpdate');
        const ps = play(onGpu({behaviors: [own]}));
        frames(10);
        expect([ps.activeSimulationTarget, ps.simulationFallbackReasons]).toEqual(['gpu', []]);
        expect(update).not.toHaveBeenCalled();
        expect(frameUpdate).toHaveBeenCalled();
        update.mockRestore();
        frameUpdate.mockRestore();
    });

    it('that does not compile has the system on the CPU from its beginning, and is not tried again', () => {
        breaks('drg', "unresolved value 'drg'");
        const parameters = {
            emissionBursts: [burst(9)],
            emissionOverTime: new ConstantValue(0),
            behaviors: [brake('particle.velocity *= drg;')],
        };
        const ps = play(onGpu(parameters));
        frames(5);
        const reason = "Brake: its WGSL does not compile: unresolved value 'drg'";
        expect(ps.simulationFallbackReasons).toEqual([reason]);
        expect(ps.activeSimulationTarget).toBe('cpu');
        expect(ps.particleNum).toBe(9);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain(reason);
        // The next one with the class need not try.
        engine.gpu.failing = () => {
            throw new Error('compiled again');
        };
        const next = system({simulationTarget: 'gpu', ...parameters});
        play(next);
        expect([next.activeSimulationTarget, next.simulationFallbackReasons]).toEqual(['cpu', [reason]]);
    });

    it('that does not compile keeps no system on the CPU that has it no more', () => {
        breaks('drg', 'unresolved');
        const broken = brake('particle.velocity *= drg;');
        const first = play(onGpu({behaviors: [broken]}));
        frames(3);
        // Turned down for what the first has found.
        const second = play(onGpu({behaviors: [broken]}));
        frames(3);
        const targets = () => [first.activeSimulationTarget, second.activeSimulationTarget];
        expect(targets()).toEqual(['cpu', 'cpu']);
        for (const ps of [first, second]) {
            ps.behaviors = [broken, new ApplyForce(new Vector3(0, 1, 0), new ConstantValue(1))];
        }
        frames(3);
        expect(targets()).toEqual(['cpu', 'cpu']);
        expect(first.simulationFallbackReasons).toEqual(['Brake: its WGSL does not compile: unresolved']);
        for (const ps of [first, second]) {
            ps.behaviors = [new ApplyForce(new Vector3(0, 1, 0), new ConstantValue(1))];
        }
        frames(3);
        expect(targets()).toEqual(['gpu', 'gpu']);
        expect(first.simulationFallbackReasons).toEqual([]);
    });

    describe('whose frameUpdate emits after a change', () => {
        /** Does `act` on its system, and emits a particle, in one of its steps. */
        function acting(act: (ps: ParticleSystem) => void): Brake {
            class Acting extends Brake {
                static override readonly wgsl = Brake.wgsl;
                private steps = 0;
                override frameUpdate(...[, ps]: unknown[]): void {
                    if (++this.steps === 6) {
                        act(ps as ParticleSystem);
                        (ps as ParticleSystem).emitParticles(1);
                    }
                }
            }
            const own = new Acting();
            delete (own as Partial<Brake>).read;
            return own;
        }

        it.each<[string, (ps: ParticleSystem) => void]>([
            ['a listener', (ps) => listened(ps)],
            ['a behavior without WGSL', (ps) => ps.behaviors.push(new Drag())],
            ['an input that goes wrong', (ps) => ((ps.behaviors[0] as Brake).drag = undefined)],
            ['another target', (ps) => (ps.simulationTarget = 'cpu')],
        ])('goes on on the CPU after %s', (_, act) => {
            const ps = play(onGpu({behaviors: [acting(act)]}));
            frames(5);
            expect([ps.activeSimulationTarget, ps.particleNum]).toEqual(['gpu', 5]);
            frames(1);
            // The particles on the GPU do not come along; the one emitted since is the CPU's.
            expect([ps.activeSimulationTarget, ps.particleNum]).toEqual(['cpu', 1]);
            frames(40);
            expect(ps.particleNum).toBeGreaterThan(20);
            expect(ps.particles.slice(0, ps.particleNum).every((particle) => particle.age < particle.life)).toBe(true);
        });

        it('leaves nothing of a system that it disposes of', () => {
            const ps = play(onGpu({behaviors: [acting((one) => one.dispose())]}));
            frames(8);
            expect(ps.particleNum).toBe(0);
        });

        it('records the step for the kernels written since', () => {
            const ps = play(
                onGpu({
                    behaviors: [
                        acting(({behaviors}) => {
                            (behaviors[0] as Brake).drag = 3;
                            const other = new Brake();
                            delete (other as Partial<Brake>).read;
                            other.drag = 5;
                            behaviors.push(other);
                        }),
                    ],
                })
            );
            frames(5);
            engine.gpu.holdsCompiles = true;
            frames(1);
            const simulation = ps._simulation.simulation!;
            const {stepBlock} = simulation['program'].builder;
            const {f32, length} = simulation['stepWords'];
            expect([simulation['queuedSteps'], length]).toEqual([1, stepBlock.size]);
            expect(Array.from(f32.subarray(0, length))).toEqual(expect.arrayContaining([3, 5]));
        });
    });

    it('is blamed by where the error is, in the words of its author', () => {
        const good = () => brake('particle.velocity *= 0.9;', 'Good');
        const blamed = (text: string, message: string, ...behaviors: Behavior[]) => {
            breaks(text, message);
            const ps = play(onGpu({behaviors}));
            frames(3);
            return ps.simulationFallbackReasons;
        };
        // In the first line of the second of two, then within a helper of the first.
        expect(
            blamed(
                'fn c1_bad',
                "no matching 'c1_bad'",
                good(),
                brake('particle.velocity *= bad();', 'Bad', 'fn bad() {}')
            )
        ).toEqual(["Bad: its WGSL does not compile: no matching 'bad'"]);
        expect(
            blamed(
                'c0_half',
                "'particle_age' of c0_half",
                brake('particle.velocity *= half() * particle.age;', 'Half', 'fn half() -> i32 { return 1; }'),
                good()
            )
        ).toEqual(["Half: its WGSL does not compile: 'particle.age' of half"]);
        // Classes with one text are all it can be.
        const text = 'particle.velocity *= nothing;';
        expect(blamed('nothing', 'unresolved', brake(text, 'One'), brake(text, 'Two'))).toEqual([
            'One: its WGSL does not compile: unresolved',
            'Two: its WGSL does not compile: unresolved',
        ]);
        // An error of the kernel itself is nobody's, nor is one that cannot be read.
        const general = 'the compute shaders could not be compiled, with the WGSL of Good, Other in them';
        const others = () => [good(), brake('particle.velocity.x = 2.0;', 'Other')];
        expect(blamed('let next', 'broken', ...others())).toEqual([general]);
        engine.gpu.messages = () => 'it did not work';
        const ps = play(onGpu({behaviors: others(), worldSpace: true}));
        frames(3);
        expect(ps.simulationFallbackReasons).toEqual([general]);
    });

    it('is blamed where it is a generator’s, by the one it is in', () => {
        class Half extends Twice {
            static readonly wgsl = {value: 'return nothing;'};
        }
        class Around extends Twice {
            static readonly wgsl = {
                inputs: {half: {type: 'value', value: (around: Around) => around.half}},
                value: 'return input.half(t);',
            };
            readonly half = new Half(1);
        }
        breaks('return nothing', "unresolved value 'nothing'");
        const ps = play(onGpu({behaviors: [new SizeOverLife(new Around(1) as never)]}));
        frames(3);
        expect([ps.activeSimulationTarget, ps.simulationFallbackReasons]).toEqual([
            'cpu',
            ["Half: its WGSL does not compile: unresolved value 'nothing'"],
        ]);
    });

    it('is not blamed for a kernel that has none of it', () => {
        engine.gpu.failing = ({kind}) => kind === 'measure';
        const measured = play(onGpu({behaviors: [brake('particle.velocity *= 0.9;', 'Good')]}));
        frames(3);
        expect(measured.simulationFallbackReasons).toEqual(['the compute shaders could not be compiled']);
    });

    it('with an input that goes wrong while the system plays takes it to the CPU, and back once it is right', () => {
        const own = new Brake();
        delete (own as Partial<Brake>).read;
        const ps = play(onGpu({behaviors: [own]}));
        frames(5);
        expect(ps.activeSimulationTarget).toBe('gpu');
        own.drag = 'much';
        frames(1);
        expect(ps.simulationFallbackReasons).toEqual(['Brake: its input drag is not of its type, f32']);
        own.drag = 2;
        frames(60);
        expect(ps.simulationFallbackReasons).toEqual([]);
        Object.defineProperty(own, 'drag', {
            get() {
                throw new Error('gone');
            },
        });
        frames(1);
        expect(ps.simulationFallbackReasons).toEqual(['Brake: its input drag throws: gone']);
    });

    it('with an input that makes a generator each time has its program written once, not each frame', () => {
        const value = jest.fn(() => new ConstantValue(1));
        const own = new (class extends Drag {
            static readonly wgsl = {
                inputs: {drag: {type: 'value', value}},
                update: 'particle.velocity *= 1.0 - input.drag(0.5) * delta;',
            };
        })();
        const ps = play(onGpu({behaviors: [own]}));
        frames(1);
        const program = ps._simulation['rejected'];
        frames(10);
        expect(ps._simulation['rejected']).toBe(program);
        expect(program).toBeDefined();
        expect(ps.simulationFallbackReasons).toEqual(['Drag: its input drag gives another generator each time']);
    });
});

describe('a GPU that fails', () => {
    const REASON = 'the compute shaders could not be compiled';

    it.each(['emit', 'update', 'measure', 'copy'])(
        'sends the system to the CPU from its beginning when nothing of it was drawn yet: the %s kernel',
        (kind) => {
            engine.gpu.failing = (kernel) => kernel.kind === kind;
            const parameters = {emissionBursts: [burst(9)], emissionOverTime: new ConstantValue(0)};
            const ps = play(onGpu(parameters));
            frames(5);
            expect(ps.activeSimulationTarget).toBe('cpu');
            expect(ps.simulationFallbackReasons).toEqual([REASON]);
            // The burst at the start of the play is here.
            expect(ps.particles.slice(0, ps.particleNum)).toHaveLength(9);
            expect(ps.particles[0].age).toBeLessThan(5 * STEP);
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0][0]).toContain(REASON);
            expect(batchOf(ps)).not.toBeInstanceOf(GpuSpriteBatch);
            expect(buffers()).toEqual([]);
            ps.restart();
            frames(5);
            expect(ps.simulationFallbackReasons).toEqual([REASON]);
            expect(warn).toHaveBeenCalledTimes(1);
        }
    );

    it('has "auto" play on the CPU for good, and tries again once the system is another', () => {
        engine.gpu.failing = ({kind}) => kind === 'update';
        const ps = play(system({simulationTarget: 'auto', emissionOverTime: new ConstantValue(4000), duration: 100}));
        frames(30);
        expect(ps.activeSimulationTarget).toBe('cpu');
        expect(ps.time).toBeGreaterThan(25 * STEP);
        ps.restart();
        frames(10);
        expect(ps.activeSimulationTarget).toBe('cpu');
        expect(ps.time).toBeGreaterThan(9 * STEP);
        expect(ps.simulationFallbackReasons).toEqual([REASON]);
        expect(warn).not.toHaveBeenCalled();

        engine.gpu.failing = () => false;
        ps.behaviors = [new RotationOverLife(new ConstantValue(1))];
        frames(1);
        // What it chose holds until it starts over.
        expect(ps.activeSimulationTarget).toBe('cpu');
        ps.restart();
        frames(5);
        expect([ps.activeSimulationTarget, ps.simulationFallbackReasons]).toEqual(['gpu', []]);
    });

    it('lets a system it had drawn go on from where it was, with new particles', () => {
        const ps = play(onGpu({looping: false, duration: 10}));
        frames(20);
        engine.gpu.failing = (kernel) => kernel.kind === 'update' && kernel.source.includes('curve');
        ps.addBehavior(new SizeOverLife(new PiecewiseBezier([[new Bezier(1, 1, 0, 0), 0]])));
        frames(3);
        expect(ps.activeSimulationTarget).toBe('cpu');
        expect(ps.simulationFallbackReasons).toEqual([REASON]);
        expect(ps.time).toBeGreaterThan(20 * STEP);
        expect(ps.particleNum).toBeLessThan(4);
        frames(10);
        expect(ps.particleNum).toBeGreaterThan(8);
    });

    it('has a system that had played on the CPU go on, not start over', () => {
        const oneShot = play(
            system({looping: false, emissionOverTime: new ConstantValue(0), emissionBursts: [burst(30)]})
        );
        const finished = jest.fn();
        oneShot.addEventListener('finished', finished);
        const long = play(system({looping: false, duration: 60}));
        frames(120);
        expect(finished).toHaveBeenCalledTimes(1);
        const {time} = long;
        engine.gpu.failing = ({kind}) => kind === 'update';
        renderer.simulationTarget = 'gpu';
        frames(5);
        expect([oneShot.particleNum, finished.mock.calls.length]).toEqual([0, 1]);
        expect(long.time).toBeCloseTo(time + 5 * STEP, 6);
        expect([oneShot, long].map((ps) => ps.simulationFallbackReasons)).toEqual([[REASON], [REASON]]);

        // Nor is every edit a reason to try the GPU again, which would cost the particles alive.
        frames(20);
        const {particleNum} = long;
        long.addBehavior(new ApplyForce(new Vector3(0, 1, 0), new ConstantValue(1)));
        frames(3);
        expect(long.particleNum).toBe(particleNum + 3);
        expect(long.simulationFallbackReasons).toEqual([REASON]);
        engine.gpu.failing = () => false;
        long.restart();
        frames(1);
        expect(long.activeSimulationTarget).toBe('gpu');
    });

    it('is one whose compute classes do not load, too', () => {
        const device = jest.spyOn(devices, 'computeDevice').mockReturnValue('loading');
        const ps = play(onGpu());
        frames(5);
        expect(ps.activeSimulationTarget).toBe('gpu');
        device.mockReturnValue('failed');
        const failed = jest.spyOn(devices, 'computeFailed').mockReturnValue(true);
        frames(1);
        // One that comes later is told so as well, unless it was its renderer that asked.
        const later = play(onGpu());
        renderer.simulationTarget = 'gpu';
        const unset = play(system());
        frames(1);
        device.mockRestore();
        failed.mockRestore();
        const reason = "Babylon.js's compute shaders could not be loaded";
        for (const each of [ps, later, unset]) {
            expect(each.activeSimulationTarget).toBe('cpu');
            expect(each.simulationFallbackReasons).toEqual([reason]);
        }
        expect(warn).toHaveBeenCalledTimes(2);
        // From its beginning.
        expect(ps.time).toBeCloseTo(2 * STEP, 9);
    });

    it('still has what emitParticles() was asked for before it was known to', () => {
        engine.gpu.failing = ({kind}) => kind === 'update';
        engine.gpu.holdsCompiles = true;
        const once = {looping: false, emissionOverTime: new ConstantValue(0), stopAction: 'destroy' as const};
        const ps = play(onGpu({...once, worldSpace: true}));
        const looping = play(onGpu());
        const reference = play(system());
        const played = play(system({looping: false, emissionOverTime: new ConstantValue(0), duration: 10}));
        ps.emitParticles(20, {position: new Vector3(1, 2, 3), startLifetime: 0.4});
        frames(3);
        ps.emitParticles(5);
        looping.emitParticles(4);
        reference.emitParticles(4);
        // One that has played on the CPU before is not started over, and gets them all the same.
        played.emitParticles(2, {startLifetime: 5});
        frames(2);
        played.simulationTarget = 'gpu';
        frames(1);
        played.emitParticles(6);
        expect(played.particleNum).toBe(6);
        engine.gpu.finishCompiles();
        frames(2);
        expect([ps, looping, played].map((each) => each.simulationFallbackReasons)).toEqual([
            [REASON],
            [REASON],
            [REASON],
        ]);
        expect([ps.particleNum, played.particleNum]).toEqual([25, 6]);
        expect([ps.isDisposed, played.isDisposed]).toEqual([false, false]);
        expect(ps.particles[0].life).toBeCloseTo(0.4, 6);
        expect(ps.particles[20].life).toBeCloseTo(0.5, 6);
        // It started over, with the four there from its beginning.
        expect(looping.particleNum).toBe(2 + 4);
        frames(60);
        expect(ps.isDisposed).toBe(true);
        expect(reference.isDisposed).toBe(false);
    });

    it('does not undo what was done to the system before it was known to', () => {
        engine.gpu.failing = ({kind}) => kind === 'update';
        engine.gpu.holdsCompiles = true;
        const waves = {emissionOverTime: new ConstantValue(0), duration: 2, startLife: new ConstantValue(9)};
        const bursts = () => [burst(3), burst(5, 0.25), burst(7, 0.5)];
        const edits: Array<[string, Partial<ParticleSystemParameters>, (ps: ParticleSystem) => void]> = [
            ['ended', {duration: 9, stopAction: 'destroy'}, (ps) => ps.endEmit()],
            ['ended early', {...waves, looping: false, emissionBursts: bursts()}, (ps) => ps.endEmit()],
            ['cleared', {...waves, looping: false, emissionBursts: bursts()}, (ps) => ps.clear()],
            ['moved on', {...waves, looping: false, emissionBursts: bursts()}, (ps) => (ps.time = 0.4)],
            ['moved back', {...waves, looping: false, emissionBursts: bursts()}, (ps) => (ps.time = 0)],
            [
                'started over',
                {...waves, looping: false, emissionBursts: bursts()},
                (ps) => {
                    ps.clear();
                    ps.restart();
                },
            ],
        ];
        const pairs = edits.map(([, parameters]) => [play(onGpu(parameters)), play(system(parameters))]);
        frames(10);
        pairs.forEach((pair, i) => pair.forEach(edits[i][2]));
        frames(3);
        engine.gpu.finishCompiles();
        frames(2);
        for (const [ps] of pairs) {
            expect([ps.activeSimulationTarget, ps.simulationFallbackReasons]).toEqual(['cpu', [REASON]]);
        }
        frames(60);
        const outcome = ({isDisposed, isEmitEnded, particleNum}: ParticleSystem) => ({
            isDisposed,
            isEmitEnded,
            particleNum,
        });
        const outcomes = pairs.map(([ps, reference], i) => [edits[i][0], outcome(ps), outcome(reference)]);
        expect(outcomes[0]).toEqual(['ended', outcomes[0][2], outcomes[0][2]]);
        expect(outcomes[0][1]).toMatchObject({isDisposed: true});
        // Ended where it was, with none of the particles that were on the GPU.
        expect(outcomes[1][1]).toEqual({isDisposed: false, isEmitEnded: true, particleNum: 0});
        // Only the bursts after the call: 5 and 7, then 7 alone. Moved back, all three come again.
        expect(outcomes[2]).toEqual(['cleared', outcomes[2][2], outcomes[2][2]]);
        expect(outcomes[2][1]).toMatchObject({particleNum: 12});
        expect(outcomes[3][1]).toMatchObject({particleNum: 7});
        expect(outcomes[4][1]).toMatchObject({particleNum: 15});
        expect(outcomes[5]).toEqual(['started over', outcomes[4][1], outcomes[4][1]]);
        // The play after is one from the beginning.
        const [cleared] = pairs[2];
        cleared.restart();
        frames(40);
        expect(cleared.particleNum).toBe(15);
    });

    it('has a system that was ended before it came to the GPU emit nothing', () => {
        engine.gpu.failing = ({kind}) => kind === 'update';
        engine.gpu.holdsCompiles = true;
        const ps = system({duration: 9, startLife: seconds(9)});
        ps.endEmit();
        ps.simulationTarget = 'gpu';
        play(ps);
        ps.emitParticles(5);
        frames(10);
        expect([ps.activeSimulationTarget, ps.particleNum]).toEqual(['gpu', 5]);
        engine.gpu.finishCompiles();
        frames(10);
        expect([ps.activeSimulationTarget, ps.particleNum, ps.isEmitEnded]).toEqual(['cpu', 5, true]);
    });

    it.each(['histogram', 'scan', 'scatter', 'gather'])(
        'has a sorted system on the CPU when it fails in the %s',
        (failing) => {
            engine.gpu.failing = ({kind}) => kind === failing;
            const sorted = play(onGpu({sortMode: 'oldestInFront'}));
            const other = play(onGpu());
            frames(10);
            expect(sorted.simulationFallbackReasons).toEqual(['the compute shaders could not be compiled']);
            expect([sorted, other].map((ps) => ps.activeSimulationTarget)).toEqual(['cpu', 'gpu']);
            // It began a frame later, when that was known.
            expect(sorted.particleNum).toBe(other.particleNum - 1);
            expect(batchOf(sorted)).not.toBeInstanceOf(GpuSpriteBatch);
        }
    );

    it('has a system that had begun, with nothing to see yet, emit what was due meanwhile', () => {
        engine.gpu.failing = ({kind}) => kind === 'update';
        engine.gpu.holdsCompiles = true;
        const later = {
            looping: false,
            duration: 3,
            startLife: seconds(9),
            emissionOverTime: new ConstantValue(0),
            stopAction: 'destroy' as const,
        };
        const jumped = system({...later, simulationTarget: 'gpu', emissionBursts: [burst(7, 2.1)]});
        jumped.time = 2;
        play(jumped);
        const held = play(onGpu({...later, emissionBursts: [burst(7, 0.3)]}));
        listened(held);
        frames(6);
        expect(held.activeSimulationTarget).toBe('cpu');
        unheard(held);
        frames(20);
        expect([jumped, held].map((ps) => [ps.activeSimulationTarget, ps.particleNum])).toEqual([
            ['gpu', 7],
            ['gpu', 7],
        ]);
        engine.gpu.finishCompiles();
        frames(20);
        for (const ps of [jumped, held]) {
            expect([ps.activeSimulationTarget, ps.particleNum, ps.isDisposed]).toEqual(['cpu', 7, false]);
        }
        // From where they were when they came to the GPU, not from their beginning.
        expect(jumped.time).toBeCloseTo(2 + 20 * STEP, 6);
        expect(held.time).toBeCloseTo(26 * STEP, 6);
    });

    it('has a one-shot that ran out meanwhile start over', () => {
        engine.gpu.failing = ({kind}) => kind === 'update';
        engine.gpu.holdsCompiles = true;
        const ended = jest.fn();
        const ps = play(onGpu({looping: false, duration: 0.1, emissionBursts: [burst(9)], startLife: seconds(5)}));
        ps.addEventListener('emitEnd', ended);
        frames(20);
        expect([ended.mock.calls.length, ps.isEmitEnded]).toEqual([1, true]);
        engine.gpu.finishCompiles();
        frames(1);
        expect(ps.activeSimulationTarget).toBe('cpu');
        // Nothing of it had been seen: it plays, and ends, for the first time.
        expect([ps.isEmitEnded, ps.particleNum]).toEqual([false, 9 + 1]);
    });

    it('is taken up by a paused system too, which stays paused', () => {
        engine.gpu.failing = ({kind}) => kind === 'update';
        engine.gpu.holdsCompiles = true;
        const ps = play(onGpu());
        const held = play(onGpu({emissionOverTime: new ConstantValue(0)}));
        frames(10);
        ps.pause();
        held.emitParticles(4);
        held.pause();
        frames(5);
        expect([ps.activeSimulationTarget, held.activeSimulationTarget]).toEqual(['gpu', 'gpu']);
        engine.gpu.finishCompiles();
        frames(1);
        for (const each of [ps, held]) {
            expect([each.activeSimulationTarget, each.paused]).toEqual(['cpu', true]);
            expect(each.simulationFallbackReasons).toEqual([REASON]);
        }
        expect([ps.particleNum, ps.time, held.particleNum]).toEqual([0, 0, 4]);
        ps.play();
        frames(3);
        expect(ps.particleNum).toBe(3);
    });

    it('has none of it left over for the play after', () => {
        engine.gpu.holdsCompiles = true;
        const quiet = {emissionOverTime: new ConstantValue(0)};
        const [cleared, restarted, drawn] = [play(onGpu(quiet)), play(onGpu(quiet)), play(onGpu(quiet))];
        for (const ps of [cleared, restarted, drawn]) {
            ps.emitParticles(5);
        }
        frames(2);
        cleared.clear();
        restarted.restart();
        engine.gpu.failing = ({source}) => source.includes('curve');
        engine.gpu.finishCompiles();
        frames(1);
        expect(particlesOf(drawn)).toHaveLength(5);
        const curved = new SizeOverLife(new PiecewiseBezier([[new Bezier(1, 1, 0, 0), 0]]));
        for (const ps of [cleared, restarted, drawn]) {
            ps.behaviors = [curved.clone()];
        }
        frames(1);
        engine.gpu.finishCompiles();
        frames(2);
        for (const ps of [cleared, restarted, drawn]) {
            expect([ps.activeSimulationTarget, ps.particleNum]).toEqual(['cpu', 0]);
        }
    });
});

describe('kernels that take frames to compile', () => {
    it('hold the particles back until they are ready, as far along as if drawn from the start', () => {
        engine.gpu.holdsCompiles = true;
        const ps = play(onGpu());
        const reference = play(system());
        frames(10);
        expect(ps.activeSimulationTarget).toBe('gpu');
        expect(ps.particleNum).toBe(reference.particleNum);
        expect(batchOf(ps)!.mesh.isVisible).toBe(false);
        expect(engine.gpu.ran('update')).toHaveLength(0);
        engine.gpu.finishCompiles();
        frames(1);
        expect(batchOf(ps)!.mesh.isVisible).toBe(true);
        expect(particlesOf(ps)).toHaveLength(reference.particleNum);
        expect(Math.max(...particlesOf(ps).map(({age}) => age))).toBe(11);
    });

    it('stop the clock once more steps wait than may, instead of dropping any', () => {
        engine.gpu.holdsCompiles = true;
        const ps = play(onGpu({looping: false, duration: 100}));
        frames(200);
        const {time} = ps;
        expect(time).toBeLessThan(1.2);
        frames(50);
        expect(ps.time).toBe(time);
        engine.gpu.finishCompiles();
        frames(10);
        expect(ps.time).toBeCloseTo(time + 10 * STEP, 6);
        expect(particlesOf(ps)).toHaveLength(ps.particleNum);
    });

    it.each([
        [1 / 60, 1],
        [1 / 60, 3],
        [1 / 25, 1],
        [1 / 20, 1],
        [1 / 10, 1],
    ])('stop it in the middle of a frame too, so that no burst is lost: %f s at speed %d', (delta, playbackSpeed) => {
        engine.gpu.holdsCompiles = true;
        const parameters = (step: number) => ({
            looping: false,
            duration: 5,
            playbackSpeed,
            startLife: seconds(9),
            emissionOverTime: new ConstantValue(0),
            emissionBursts: [burst(20, (step - 0.5) * STEP)],
        });
        const systems = Array.from({length: 12}, (_, i) => play(onGpu(parameters(60 + i))));
        const run = (count: number) => {
            for (let i = 0; i < count; i++) {
                renderer.update(delta);
                engine.endFrame();
            }
        };
        run(Math.ceil(2 / delta));
        for (const ps of systems) {
            expect(ps.time).toBeCloseTo(64 * STEP, 6);
        }
        engine.gpu.finishCompiles();
        run(Math.ceil(1 / delta));
        expect(systems.map((ps) => particlesOf(ps).length)).toEqual(systems.map(() => 20));
    });

    it('do not make a motion of where the emitter goes while time stands still', () => {
        engine.gpu.holdsCompiles = true;
        const behaviors = () => [new InheritVelocity(new ConstantValue(1), 'initial')];
        const ps = play(onGpu({behaviors: behaviors(), worldSpace: true, emissionOverDistance: new ConstantValue(10)}));
        const reference = play(
            system({behaviors: behaviors(), worldSpace: true, emissionOverDistance: new ConstantValue(10)})
        );
        const run = (count: number, delta = STEP) => {
            for (let i = 0; i < count; i++) {
                for (const each of [ps, reference]) {
                    each.emitter.position.x += 6 * delta;
                    each.emitter.computeWorldMatrix(true);
                }
                renderer.update(delta);
                engine.endFrame();
            }
        };
        for (const delta of [STEP, 2 * STEP]) {
            ps.restart();
            reference.restart();
            engine.gpu.holdsCompiles = true;
            ps.behaviors = [...behaviors(), ...(delta === STEP ? [] : [new RotationOverLife(new ConstantValue(1))])];
            run(180, delta);
            expect(ps.time).toBeLessThan(1.1);
            const before = ps.particleNum;
            engine.gpu.finishCompiles();
            const spawned = jest.spyOn(ps['_simulation'].simulation!, 'spawn');
            run(1, delta);
            expect(ps['emitterVelocity'].x).toBeCloseTo(6, 3);
            // None along the way it made meanwhile: by the rate and the distance of this frame alone.
            const born = spawned.mock.calls.reduce((sum, [count]) => sum + count, 0);
            expect(born).toBeLessThanOrEqual(5);
            expect(ps.particleNum).toBeLessThanOrEqual(before + 5);
            for (const [, , matrix] of spawned.mock.calls) {
                expect(ps.emitter.position.x - matrix.elements[12]).toBeLessThan(6 * delta + 1e-6);
            }
            spawned.mockRestore();
            run(3, delta);
            expect(ps['emitterVelocity'].x).toBeCloseTo(6, 3);
        }
    });

    it('hold prewarming back too', () => {
        engine.gpu.holdsCompiles = true;
        const ps = play(onGpu({prewarm: true}));
        const reference = play(system({prewarm: true}));
        frames(10);
        expect(ps.particleNum).toBe(0);
        engine.gpu.finishCompiles();
        frames(1);
        expect(ps.particleNum).toBe(reference.particleNum);
        expect(particlesOf(ps)).toHaveLength(ps.particleNum);
    });

    it('take nothing from code for a system that is to prewarm, which would run it through all of that', () => {
        engine.gpu.holdsCompiles = true;
        const ps = play(onGpu({prewarm: true, emissionOverTime: new ConstantValue(0)}));
        for (let i = 0; i < 5; i++) {
            ps.emitParticles(20);
            frames(1);
        }
        expect(ps.particleNum).toBe(0);
        engine.gpu.finishCompiles();
        frames(1);
        ps.emitParticles(20);
        frames(1);
        expect([ps.particleNum, particlesOf(ps).length]).toEqual([20, 20]);
    });

    it('have the system start over when what it had spawned was for others', () => {
        engine.gpu.holdsCompiles = true;
        const ps = play(onGpu({emissionOverTime: new ConstantValue(0), emissionBursts: [burst(12)]}));
        frames(3);
        expect(ps.particleNum).toBe(12);
        ps.addBehavior(new ApplyForce(new Vector3(0, 1, 0), new ConstantValue(1)));
        frames(1);
        engine.gpu.finishCompiles();
        frames(3);
        expect(ps.activeSimulationTarget).toBe('gpu');
        expect(ps.particleNum).toBe(12);
        expect(particlesOf(ps)).toHaveLength(12);
    });
});

describe('simulationTarget "auto"', () => {
    const auto = (parameters: Partial<ParticleSystemParameters> = {}) =>
        system({simulationTarget: 'auto', ...parameters});
    const flood = (perSecond: number) => ({
        emissionOverTime: new ConstantValue(perSecond),
        startLife: new ConstantValue(1),
        duration: 5,
    });

    it.each<[string, Partial<ParticleSystemParameters>, number]>([
        ['a rate, over a lifetime', flood(800), 800],
        ['the highest of a rolled life', {...flood(1000), startLife: new IntervalValue(0.9, 0.9)}, 900],
        [
            'the peak of a curve',
            {...flood(0), emissionOverTime: new PiecewiseBezier([[new Bezier(0, 700, 700, 0), 0]])},
            525,
        ],
        ['a life cut off by the end of the emission', {...flood(400), looping: false, duration: 0.5}, 200],
        ['a burst', {...flood(0), emissionBursts: [burst(600)]}, 600],
        ['a burst again each cycle of a life', {...flood(0), duration: 0.25, emissionBursts: [burst(200)]}, 800],
        [
            'the waves of a burst within a life',
            {...flood(0), emissionBursts: [{...burst(100), cycle: 50, interval: 0.25}]},
            500,
        ],
        ['no more than maxParticles', {...flood(50000), maxParticles: 300}, 300],
        [
            'all it can hold, when they never die',
            {...flood(500), startLife: new ConstantValue(Infinity), maxParticles: 800},
            800,
        ],
        [
            'what a cycle emits, when they never die and nothing limits them',
            {...flood(100), startLife: new ConstantValue(Infinity), emissionBursts: [burst(50)]},
            550,
        ],
        [
            'what it ever emits, when they never die and it ends',
            {...flood(100), startLife: new ConstantValue(Infinity), looping: false, maxParticles: 900},
            500,
        ],
        [
            'all a ring buffer holds',
            {...flood(100), startLife: new ConstantValue(0.1), ringBufferMode: 'pauseUntilReplaced', maxParticles: 700},
            700,
        ],
        [
            'what a ring buffer is ever given, when it ends',
            {...flood(100), ringBufferMode: 'loopUntilReplaced', looping: false, maxParticles: 700},
            500,
        ],
        [
            'nothing, for a ring buffer nothing is emitted into',
            {...flood(0), ringBufferMode: 'pauseUntilReplaced', maxParticles: 7000},
            0,
        ],
        ['nothing of its own, for a sub emitter', {...flood(50000), onlyUsedByOther: true, worldSpace: true}, 0],
    ])('goes by how many particles are alive at once: %s', (_name, parameters, expected) => {
        const ps = play(auto(parameters));
        expect(ps.activeSimulationTarget).toBe('cpu');
        expect(ps.simulationFallbackReasons).toEqual([
            `about ${expected} particles at a time, too few for the GPU to be faster`,
        ]);
        expect(ps._expectedParticles()).toBeCloseTo(expected, 0);
        expect(warn).not.toHaveBeenCalled();
    });

    it('takes more particles of a system that is to be sorted, which costs more there whatever it holds', () => {
        for (const [rate, sortMode, target] of [
            [3000, 'none', 'gpu'],
            [3000, 'distance', 'cpu'],
            [6000, 'distance', 'gpu'],
            [6000, 'youngestInFront', 'gpu'],
        ] as const) {
            const ps = play(auto({...flood(rate), sortMode}));
            expect([rate, sortMode, ps.activeSimulationTarget]).toEqual([rate, sortMode, target]);
        }
    });

    it('counts by the middle of what a life is rolled between, the same each time', () => {
        const curveOf = (a: number, b: number) => new PiecewiseBezier([[new Bezier(a, a, b, b), 0]]);
        const lives = [new IntervalValue(0.5, 1.5), new RandomBetweenCurves(curveOf(0, 0.5), curveOf(1, 1.5))];
        for (const startLife of lives) {
            const counts = Array.from({length: 20}, () => auto({...flood(1200), startLife})._expectedParticles());
            expect(counts).toEqual(counts.map(() => expect.closeTo(1200, 3)));
        }
        // One of its own kind is asked, which rolls it.
        const own = {type: 'value', startGen: jest.fn(), genValue: () => 2, toJSON: () => ({}), clone: () => own};
        expect(auto({...flood(100), startLife: own as never})._expectedParticles()).toBeCloseTo(200, 6);
        expect(own.startGen).toHaveBeenCalledTimes(1);
    });

    it('leaves the first play of a seeded system what it is without', () => {
        const counts = (simulationTarget: 'gpu' | 'auto' | undefined, again = false) => {
            const ps = system({seed: 7, simulationTarget, emissionBursts: [burst(1)]});
            ps.emissionOverTime = new IntervalValue(20, 200);
            ps.emissionBursts[0].count = new IntervalValue(1, 50);
            play(ps);
            if (again) {
                frames(3);
                ps.restart();
            }
            frames(20);
            return ps.particleNum;
        };
        expect(counts('auto')).toBe(counts(undefined));
        expect(counts('gpu')).toBe(counts('gpu'));
        // From a restart on all of these are rolled before a particle of the CPU's rolls anything.
        expect([counts('auto', true), counts('gpu', true)]).toEqual([0, 0].map(() => counts(undefined, true)));
    });

    it('goes by the settings there are at the first frame, not only as the system is added', () => {
        const ps = play(auto(flood(10)));
        ps.emissionOverTime = new ConstantValue(5000);
        expect(ps.activeSimulationTarget).toBe('cpu');
        frames(1);
        expect(ps.activeSimulationTarget).toBe('gpu');
        ps.emissionOverTime = new ConstantValue(10);
        frames(3);
        expect(ps.activeSimulationTarget).toBe('gpu');
        ps.restart();
        ps.emissionOverTime = new ConstantValue(5000);
        frames(1);
        expect(ps.activeSimulationTarget).toBe('gpu');
        ps.restart();
        ps.emissionOverTime = new ConstantValue(10);
        frames(1);
        expect(ps.activeSimulationTarget).toBe('cpu');

        // Not at the cost of particles that are there already.
        const early = play(auto(flood(10)));
        early.emitParticles(30);
        early.emissionOverTime = new ConstantValue(5000);
        frames(1);
        expect(early.activeSimulationTarget).toBe('cpu');
        expect(early.particleNum).toBeGreaterThan(30);
    });

    it('takes the GPU from a thousand on', () => {
        expect(play(auto(flood(999))).activeSimulationTarget).toBe('cpu');
        const ps = play(auto(flood(1000)));
        expect(ps.activeSimulationTarget).toBe('gpu');
        expect(ps.simulationFallbackReasons).toEqual([]);
        renderer.simulationTarget = 'auto';
        expect(play(system(flood(1000))).activeSimulationTarget).toBe('gpu');
        expect(play(system(flood(10))).activeSimulationTarget).toBe('cpu');
    });

    it('is a number whatever the life and the rate are, and no reason for gigabytes at the start', () => {
        for (const seconds of [Infinity, 1e300, NaN]) {
            for (const rate of [0, 5000, Infinity]) {
                const ps = auto({...flood(rate), startLife: new ConstantValue(seconds)});
                expect(Number.isFinite(ps._expectedParticles())).toBe(true);
            }
        }
        const ps = play(auto({...flood(5000), startLife: new ConstantValue(3600)}));
        frames(3);
        expect(ps.activeSimulationTarget).toBe('gpu');
        expect(Math.max(...engine.gpu.liveBuffers.map(({capacity}) => capacity))).toBeLessThan(2 ** 24);
    });

    it('counts what the emission multiplier makes of it', () => {
        const ps = auto(flood(400));
        ps.emissionMultiplier = 3;
        expect(play(ps).activeSimulationTarget).toBe('gpu');
    });

    it('chooses again when the system starts over, not while it plays', () => {
        const ps = play(auto(flood(300)));
        frames(5);
        ps.emissionOverTime = new ConstantValue(5000);
        frames(5);
        expect(ps.activeSimulationTarget).toBe('cpu');
        ps.restart();
        expect(ps.activeSimulationTarget).toBe('gpu');
        frames(5);
        expect(batchOf(ps)).toBeInstanceOf(GpuSpriteBatch);
        ps.emissionOverTime = new ConstantValue(10);
        frames(5);
        expect(ps.activeSimulationTarget).toBe('gpu');
        ps.restart();
        expect(ps.activeSimulationTarget).toBe('cpu');
        frames(5);
        expect(batchOf(ps)).not.toBeInstanceOf(GpuSpriteBatch);
        expect(buffers()).toEqual([]);
    });

    it('keeps the particles of a system on the GPU that is told to be there', () => {
        const ps = play(auto(flood(2000)));
        frames(10);
        const {particleNum} = ps;
        const {simulation} = ps._simulation;
        ps.simulationTarget = 'gpu';
        frames(1);
        expect(ps._simulation.simulation).toBe(simulation);
        expect(ps.particleNum).toBeGreaterThan(particleNum);
    });
});

describe('a move nobody asked for', () => {
    const WAITS = ['the particles alive, which would not come along: it moves once they are gone'];
    /** Particles that are all there are, a second to three of them. */
    const once = (parameters: Partial<ParticleSystemParameters> = {}) => ({
        looping: false,
        startLife: new IntervalValue(1, 3),
        emissionOverTime: new ConstantValue(0),
        emissionBursts: [burst(30)],
        ...parameters,
    });

    it.each(['restart', 'stop'] as const)('waits for the step to end when a listener that goes calls %s()', (call) => {
        for (const simulationTarget of ['gpu', 'auto'] as const) {
            const count = simulationTarget === 'auto' ? 2000 : 20;
            const parameters = {startLife: new ConstantValue(0.2), emissionBursts: [burst(count)]};
            const ps = play(system({simulationTarget, ...once(parameters)}));
            const listener = jest.fn(() => {
                ps.removeEventListener('particleDied', listener);
                ps[call]();
            });
            ps.addEventListener('particleDied', listener);
            if (simulationTarget === 'auto') {
                ps.restart();
            }
            frames(1);
            expect(ps.activeSimulationTarget).toBe('cpu');
            while (listener.mock.calls.length === 0) {
                frames(1);
            }
            expect(ps._integrating).toBe(false);
            ps.play();
            frames(2);
            expect(ps.activeSimulationTarget).toBe('gpu');
            // From its beginning again, by the restart or by play() after the stop.
            expect(ps.particleNum).toBe(count);
            ps.emitParticles(7);
            frames(1);
            expect(ps.particleNum).toBe(count + 7);
            expect(particlesOf(ps)).toHaveLength(count + 7);
        }
    });

    it.each(['restart', 'stop'] as const)('waits for the behaviors to end when one that goes calls %s()', (call) => {
        for (const simulationTarget of ['gpu', 'auto'] as const) {
            for (const method of ['update', 'frameUpdate'] as const) {
                const count = simulationTarget === 'auto' ? 2000 : 20;
                const ps = play(system({simulationTarget, ...once({emissionBursts: [burst(count)]})}));
                let calls = 0;
                const leaving = new Drag();
                leaving[method] = () => {
                    if (ps.time > 0.1 && calls++ === 0) {
                        ps.behaviors = [];
                        ps[call]();
                    }
                };
                ps.behaviors = [leaving];
                ps.restart();
                frames(12);
                expect([calls > 0, ps._runsBehaviors]).toEqual([true, false]);
                ps.play();
                frames(2);
                expect([ps.activeSimulationTarget, ps.particleNum]).toEqual(['gpu', count]);
                expect(particlesOf(ps)).toHaveLength(count);
            }
        }
    });

    it('leaves emitParticles() working after a listener that throws', () => {
        const ps = play(system(once({startLife: new ConstantValue(0.1)})));
        ps.addEventListener('particleDied', () => {
            throw new Error('of the host');
        });
        expect(() => frames(10)).toThrow('of the host');
        const {particleNum} = ps;
        ps.emitParticles(3);
        expect(ps.particleNum).toBe(particleNum + 3);
    });

    it('waits for the particles a system had before it came to a renderer on the GPU', () => {
        renderer.simulationTarget = 'gpu';
        const add = (parameters: Partial<ParticleSystemParameters> = {}) => {
            const ps = system({...once({emissionBursts: []}), startLife: new ConstantValue(0.5), ...parameters});
            ps.emitParticles(50);
            return play(ps);
        };
        const ps = add();
        expect([ps.particleNum, ps.activeSimulationTarget]).toEqual([50, 'cpu']);
        expect(ps.simulationFallbackReasons).toEqual(WAITS);
        frames(20);
        expect([ps.particleNum, ps.activeSimulationTarget]).toEqual([50, 'cpu']);
        frames(20);
        expect([ps.particleNum, ps.activeSimulationTarget]).toEqual([0, 'gpu']);
        expect(ps.simulationFallbackReasons).toEqual([]);

        // Not one that does not draw, either; and it moves with a new start.
        const unseen = add({rendererEnabled: false});
        frames(1);
        expect([unseen.particleNum, unseen.simulationFallbackReasons]).toEqual([50, WAITS]);
        unseen.restart();
        expect([unseen.particleNum, unseen.activeSimulationTarget]).toEqual([0, 'gpu']);

        // One told where to be was there from the first.
        const told = add({simulationTarget: 'gpu'});
        frames(5);
        expect([told.particleNum, told.activeSimulationTarget]).toEqual([50, 'gpu']);
        expect(warn).not.toHaveBeenCalled();
    });

    it('is made at once when the target is changed while it waits', () => {
        renderer.simulationTarget = 'gpu';
        const ps = system(once({emissionBursts: []}));
        ps.emitParticles(50);
        play(ps);
        frames(2);
        expect(ps.particleNum).toBe(50);
        ps.simulationTarget = 'auto';
        frames(1);
        // Too few to be there.
        expect([ps.particleNum, ps.activeSimulationTarget]).toEqual([50, 'cpu']);
        ps.simulationTarget = 'gpu';
        frames(1);
        expect([ps.particleNum, ps.activeSimulationTarget]).toEqual([0, 'gpu']);
    });

    it.each<[string, (ps: ParticleSystem) => () => void]>([
        [
            'a listener',
            (ps) => {
                listened(ps);
                return () => unheard(ps);
            },
        ],
        [
            'trails',
            (ps) => {
                ps.trails = {};
                return () => (ps.trails = undefined);
            },
        ],
    ])('waits for the end of an effect that would lose its last particles: %s', (_name, hinder) => {
        const parameters = once({stopAction: 'destroy', seed: 3});
        const [ps, reference] = [play(onGpu(parameters)), play(system(parameters))];
        const undo = hinder(ps);
        frames(30);
        expect(ps.activeSimulationTarget).toBe('cpu');
        undo();
        for (let i = 0; i < 200; i++) {
            frames(1);
            expect([ps.particleNum, ps.isDisposed]).toEqual([reference.particleNum, reference.isDisposed]);
            if (!ps.isDisposed) {
                expect(ps.simulationFallbackReasons).toEqual(WAITS);
            }
        }
        expect(ps.isDisposed).toBe(true);
    });

    it('is no obstacle to tell of, and leaves the one warning to what is', () => {
        const ps = play(listened(system(once())));
        renderer.simulationTarget = 'gpu';
        frames(5);
        unheard(ps);
        ps.simulationTarget = 'gpu';
        frames(5);
        expect(ps.simulationFallbackReasons).toEqual(WAITS);
        expect(warn).not.toHaveBeenCalled();
        listened(ps);
        frames(2);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain(LISTENED);
    });

    it('is given up when the reason for the CPU is back, and goes by the settings there are by then', () => {
        const ps = play(listened(onGpu(once())));
        frames(5);
        unheard(ps);
        frames(1);
        expect(ps.simulationFallbackReasons).toEqual(WAITS);
        listened(ps);
        frames(1);
        expect(ps.simulationFallbackReasons).toEqual([LISTENED]);
        unheard(ps);
        frames(1);
        ps.behaviors = [new RotationOverLife(new ConstantValue(1))];
        frames(1);
        expect(ps.simulationFallbackReasons).toEqual(WAITS);
        frames(200);
        expect([ps.particleNum, ps.activeSimulationTarget]).toEqual([0, 'gpu']);
        expect(ps._simulation.simulation!.isCurrent()).toBe(true);
    });

    it('goes by the render settings of the time it is made', () => {
        const ramp = () => ({ramp: new Texture(null, scene), bind: {offset: 'custom1.x' as const}});
        const ps = play(onGpu(once()));
        for (const [before, after] of [
            [undefined, ramp()],
            [ramp(), undefined],
        ]) {
            listened(ps);
            ps.gradientMap = before;
            ps.restart();
            frames(5);
            unheard(ps);
            frames(1);
            expect(ps.simulationFallbackReasons).toEqual(WAITS);
            ps.gradientMap = after;
            frames(200);
            expect([ps.particleNum, ps.activeSimulationTarget]).toEqual([0, 'gpu']);
            ps.emitParticles(4);
            frames(1);
            expect(particlesOf(ps)).toHaveLength(4);
            const reads = batchOf(ps)!.mesh.getVerticesDataKinds().includes('customData1');
            expect(reads).toBe(after !== undefined);
            expect(ps._simulation.simulation!.layout.some(([kind]) => kind === 'customData')).toBe(after !== undefined);
        }
    });

    it('waits for the last particles of a system that is turned down to nothing', () => {
        const ps = play(listened(onGpu({startLife: new ConstantValue(2)})));
        frames(60);
        ps.emissionMultiplier = 0;
        unheard(ps);
        frames(5);
        expect([ps.particleNum, ps.simulationFallbackReasons]).toEqual([60, WAITS]);
        ps.emissionMultiplier = 1;
        frames(1);
        expect(ps.activeSimulationTarget).toBe('gpu');
    });

    it('is none when the system is told to stay on the CPU as the reason goes', () => {
        const edits: Array<(ps: ParticleSystem) => void> = [
            (ps) => (ps.simulationTarget = 'cpu'),
            (ps) => (ps.simulationTarget = 'auto'),
        ];
        for (const edit of edits) {
            const ps = play(listened(onGpu()));
            frames(40);
            const {particleNum} = ps;
            expect(particleNum).toBeGreaterThan(25);
            edit(ps);
            unheard(ps);
            frames(1);
            expect([ps.particleNum, ps.activeSimulationTarget]).toEqual([particleNum, 'cpu']);
        }
    });
});

describe('changing simulationTarget while the system plays', () => {
    it('drops the particles and goes on from the same time, both ways', () => {
        const ps = play(system({looping: false, duration: 10}));
        // Of another blending, so in a batch of its own.
        const reference = play(system({blendMode: Constants.ALPHA_COMBINE, looping: false, duration: 10}));
        const kinds: string[] = [];
        for (const target of ['gpu', 'cpu', 'gpu'] as const) {
            frames(20);
            expect(ps.particleNum).toBeGreaterThan(15);
            const before = batchOf(ps)!;
            ps.simulationTarget = target;
            // Nothing happens to the particles until the system is stepped.
            expect(ps.particleNum).toBeGreaterThan(15);
            frames(1);
            expect(ps.activeSimulationTarget).toBe(target);
            expect(ps.particleNum).toBeLessThan(3);
            expect(ps.time).toBe(reference.time);
            expect(batchOf(ps) === before).toBe(false);
            expect(before.systems.has(ps)).toBe(false);
            kinds.push(batchOf(ps)!.constructor.name);
            frames(10);
            expect(ps.particles).toHaveLength(target === 'gpu' ? 0 : ps.particleNum);
            expect(target === 'gpu' ? particlesOf(ps) : ps.particles).toHaveLength(ps.particleNum);
            expect(batchOf(ps)!.mesh.forcedInstanceCount).toBe(ps.particleNum);
            expect(buffers().length > 0).toBe(target === 'gpu');
        }
        expect(kinds).toEqual(['GpuSpriteBatch', 'SpriteBatch', 'GpuSpriteBatch']);
    });

    it.each([
        ['gpu', 'cpu'],
        ['cpu', 'gpu'],
    ] as const)('leaves the bounds of what is gone behind, from the %s to the %s', async (from, to) => {
        const ps = play(system({simulationTarget: from, startSpeed: new ConstantValue(600)}));
        for (let i = 0; i < 32; i++) {
            frames(1);
            await engine.gpu.settleReads();
        }
        const [min, max] = [new Vector3(), new Vector3()];
        expect(ps.getWorldBounds(min, max)).toBe(true);
        expect(max.x - min.x).toBeGreaterThan(100);
        ps.startSpeed = new ConstantValue(0.001);
        ps.simulationTarget = to;
        frames(1);
        expect(ps.activeSimulationTarget).toBe(to);
        expect(ps.particleNum).toBeGreaterThan(0);
        // Not the box of the particles before; one that is not measured yet is drawn wherever it is.
        expect(ps.getWorldBounds(min, max) ? max.x - min.x : 0).toBeLessThan(100);
    });

    it('reaches a paused system once it plays on', () => {
        const ps = play(system());
        frames(20);
        ps.pause();
        ps.simulationTarget = 'gpu';
        const {particleNum} = ps;
        frames(5);
        expect(ps.particleNum).toBe(particleNum);
        expect(ps.activeSimulationTarget).toBe('cpu');
        ps.play();
        frames(5);
        expect(ps.activeSimulationTarget).toBe('gpu');
        expect(ps.particleNum).toBeLessThan(particleNum);
    });

    it.each<[string, (ps: ParticleSystem) => void]>([
        ['blending', (ps) => (ps.blending = Constants.ALPHA_COMBINE)],
        ['order', (ps) => (ps.renderOrder = 3)],
        ['sort mode', (ps) => (ps.sortMode = 'distance')],
        ['render mode', (ps) => (ps.renderMode = RenderMode.StretchedBillBoard)],
        ['colour scale, which its batch takes in place', (ps) => (ps.materialColorScale = 2)],
        ['renderer, off and on again', (ps) => [false, true].forEach((enabled) => (ps.rendererEnabled = enabled))],
    ])('leaves a paused system its particles until it plays on, whatever becomes of its %s', (_what, edit) => {
        for (const beside of [0, 1]) {
            for (const asks of ['system', 'renderer'] as const) {
                const ps = play(system());
                const others = Array.from({length: beside}, () => play(system()));
                frames(20);
                [ps, ...others].forEach((each) => each.pause());
                const {particleNum} = ps;
                (asks === 'system' ? ps : renderer).simulationTarget = 'gpu';
                edit(ps);
                frames(1);
                renderer.refreshBatches();
                expect([ps.particleNum, ps.activeSimulationTarget, ps.paused]).toEqual([particleNum, 'cpu', true]);
                const batch = batchOf(ps)!;
                expect([batch.drawnInstances(), ps.neededToUpdateRender]).toEqual([
                    particleNum * batch.systems.size,
                    false,
                ]);
                ps.play();
                frames(2);
                expect(ps.activeSimulationTarget).toBe('gpu');
                expect(batchOf(ps)).toBeInstanceOf(GpuSpriteBatch);
                [ps, ...others].forEach((each) => each.dispose());
                renderer.simulationTarget = 'cpu';
            }
        }
    });

    it('leaves systems their particles that were paused before their first update', () => {
        const pair = [play(system()), play(system())];
        pair.forEach((ps) => {
            ps.emitParticles(5);
            ps.pause();
        });
        renderer.simulationTarget = 'gpu';
        frames(2);
        expect(pair.map((ps) => [ps.particleNum, ps.activeSimulationTarget])).toEqual([
            [5, 'cpu'],
            [5, 'cpu'],
        ]);
    });

    it('reaches a system that emits when told to', () => {
        const ps = play(system({emissionOverTime: new ConstantValue(0)}));
        ps.emitParticles(5);
        expect(ps.particles).toHaveLength(5);
        ps.simulationTarget = 'gpu';
        ps.emitParticles(8);
        expect(ps.activeSimulationTarget).toBe('gpu');
        expect(ps.particleNum).toBe(8);
        frames(1);
        expect(particlesOf(ps)).toHaveLength(8);
    });
});

describe('the batches of systems on the GPU', () => {
    it('hold one system each, whatever the others’ settings are; the CPU’s share', () => {
        const gpu = [play(onGpu()), play(onGpu()), play(onGpu())];
        const cpu = [play(system()), play(system())];
        frames(5);
        const batches = gpu.map((ps) => batchOf(ps)!);
        expect(new Set(batches).size).toBe(3);
        for (const [i, batch] of batches.entries()) {
            expect(batch).toBeInstanceOf(GpuSpriteBatch);
            expect(batch.systems.size).toBe(1);
            expect(batch.mesh.forcedInstanceCount).toBe(gpu[i].particleNum);
        }
        expect(batchOf(cpu[0]) === batchOf(cpu[1])).toBe(true);
        expect(batchOf(cpu[0])).not.toBeInstanceOf(GpuSpriteBatch);
        expect(renderer.batches).toHaveLength(4);
        expect(renderer.getBatchRenderStats().map(({instanceCount}) => instanceCount)).toEqual(
            renderer.batches.map((batch) => [...batch.systems].reduce((sum, ps) => sum + ps.particleNum, 0))
        );
    });

    it('are taken over by the next system with the same settings, and by none on the CPU', () => {
        const first = play(onGpu());
        const second = play(onGpu());
        frames(5);
        const batch = batchOf(first)!;
        first.dispose();
        frames(1);
        expect(batch.mesh.isVisible).toBe(false);
        const onCpu = play(system());
        expect(batchOf(onCpu) === batch).toBe(false);
        const other = play(onGpu({blendMode: Constants.ALPHA_COMBINE}));
        expect(batchOf(other) === batch).toBe(false);
        const third = play(onGpu());
        expect(batchOf(third) === batch).toBe(true);
        expect(batchOf(second) === batch).toBe(false);
        frames(5);
        expect(batch.mesh.isVisible).toBe(true);
        expect(batch.mesh.forcedInstanceCount).toBe(third.particleNum);
        // And a batch of the CPU's is not for the GPU.
        const shared = batchOf(onCpu)!;
        onCpu.dispose();
        expect(batchOf(play(onGpu())) === shared).toBe(false);
    });

    it('are freed when no system has taken them for a while', () => {
        const ps = play(onGpu());
        frames(5);
        const {mesh} = batchOf(ps)!;
        ps.dispose();
        frames(100);
        expect(renderer.batches).toHaveLength(1);
        frames(30);
        expect(renderer.batches).toHaveLength(0);
        expect(mesh.isDisposed()).toBe(true);
    });

    it('take a changed render setting in place, and keep to themselves when it makes two alike', () => {
        const red = play(onGpu({materialColor: {r: 1, g: 0, b: 0, a: 1}, startLife: new ConstantValue(5)}));
        const blue = play(onGpu({materialColor: {r: 0, g: 0, b: 1, a: 1}, startLife: new ConstantValue(5)}));
        frames(5);
        const batches = [batchOf(red), batchOf(blue)];
        red.materialColor = {r: 0, g: 0, b: 1, a: 1};
        frames(5);
        expect(batchOf(red) === batches[0] && batchOf(blue) === batches[1]).toBe(true);
        expect(batches[0]!.settings.materialColor).toEqual([0, 0, 1, 1]);
        expect(red.particleNum).toBe(10);

        // Another shader: another batch, with the particles it had.
        red.blending = Constants.ALPHA_COMBINE;
        frames(1);
        expect(batchOf(red) === batches[0]).toBe(false);
        expect(red.particleNum).toBe(11);
        expect(particlesOf(red)).toHaveLength(11);
        expect(batchOf(red)!.mesh.forcedInstanceCount).toBe(11);
    });

    it.each([
        ['gpu', 'cpu'],
        ['cpu', 'gpu'],
    ] as const)('leave a system on the %s its batch when it becomes like one on the %s', (target, other) => {
        const red = play(system({simulationTarget: target, materialColor: {r: 1, g: 0, b: 0, a: 1}}));
        const blue = play(system({simulationTarget: other, materialColor: {r: 0, g: 0, b: 1, a: 1}}));
        frames(1);
        const batches = [batchOf(red), batchOf(blue)];
        red.materialColor = {r: 0, g: 0, b: 1, a: 1};
        frames(1);
        expect(red.activeSimulationTarget).toBe(target);
        expect(batchOf(red) === batches[0] && batchOf(blue) === batches[1]).toBe(true);
        expect(renderer.batches).toHaveLength(2);
        expect(batches[0]!.settings.materialColor).toEqual([0, 0, 1, 1]);
    });

    it('are given instances with what a changed setting reads, while the particles stay', () => {
        const ps = play(onGpu());
        frames(5);
        const kinds = () => batchOf(ps)!.mesh.getVerticesDataKinds();
        expect(kinds()).not.toContain('customData1');
        ps.gradientMap = {ramp: new Texture(null, scene), bind: {offset: 'custom1.x'}};
        frames(1);
        expect(ps.activeSimulationTarget).toBe('gpu');
        expect(kinds()).toContain('customData1');
        expect(ps.particleNum).toBe(6);
        expect(particlesOf(ps)).toHaveLength(6);
    });

    it('draw a system by each render mode it can be on the GPU in', () => {
        for (const renderMode of [
            RenderMode.BillBoard,
            RenderMode.StretchedBillBoard,
            RenderMode.HorizontalBillBoard,
            RenderMode.VerticalBillBoard,
            RenderMode.Mesh,
            RenderMode.Beam,
        ]) {
            const ps = play(onGpu({renderMode}));
            frames(5);
            expect(ps.activeSimulationTarget).toBe('gpu');
            expect(batchOf(ps)).toBeInstanceOf(GpuSpriteBatch);
            const kinds = batchOf(ps)!.mesh.getVerticesDataKinds();
            expect(kinds.includes('velocity')).toBe(
                renderMode === RenderMode.StretchedBillBoard || renderMode === RenderMode.Beam
            );
            ps.dispose();
        }
    });

    it('hide with their system’s emitter, and draw what it held when it is back', () => {
        const ps = play(onGpu());
        frames(10);
        const {particleNum} = ps;
        ps.emitter.setEnabled(false);
        frames(5);
        const batch = batchOf(ps)!;
        expect(batch.mesh.isVisible).toBe(false);
        expect(ps.particleNum).toBe(particleNum);
        ps.emitter.setEnabled(true);
        frames(1);
        expect(batch.mesh.isVisible).toBe(true);
        expect(ps.particleNum).toBe(particleNum + 1);
        expect(particlesOf(ps)).toHaveLength(particleNum + 1);
    });

    it('are none for a system that draws nothing, which plays all the same', () => {
        const ps = play(onGpu({rendererEnabled: false}));
        const reference = play(system({rendererEnabled: false}));
        frames(100);
        expect(renderer.batches).toHaveLength(0);
        expect(ps.activeSimulationTarget).toBe('gpu');
        expect(ps.particleNum).toBe(reference.particleNum);
        ps.rendererEnabled = true;
        frames(1);
        expect(batchOf(ps)).toBeInstanceOf(GpuSpriteBatch);
        expect(particlesOf(ps)).toHaveLength(ps.particleNum);
    });
});

const shrinking = () => new SizeOverLife(new PiecewiseBezier([[new Bezier(1, 1, 0, 0), 0]]));

describe('a play that was not warmed up', () => {
    const waves = [{time: 0, count: new ConstantValue(50), cycle: 1, interval: 1, probability: 1}];

    beforeEach(() => {
        engine.gpu.holdsPipelines = true;
    });

    it('waits for its pipelines if it goes on emitting, and is then as far along as if they had been there', async () => {
        const ps = play(onGpu({startLife: seconds(5)}));
        frames(30);
        expect(ps.particleNum).toBeGreaterThan(0);
        expect([engine.gpu.executed.length, batchOf(ps)!.mesh.isVisible]).toEqual([0, false]);
        await engine.gpu.finishPipelines();
        frames(1);
        expect(particlesOf(ps)).toHaveLength(ps.particleNum);
        expect(Math.max(...particlesOf(ps).map(({age}) => age))).toBeGreaterThan(25);
        expect(engine.gpu.stalls).toBe(0);
    });

    it.each([
        ['a burst', {looping: false, emissionOverTime: new ConstantValue(0), emissionBursts: waves}],
        ['a system fed from code', {emissionOverTime: new ConstantValue(0)}],
    ])('has the page wait for %s, which could be over by then', (_name, parameters) => {
        const ps = play(onGpu(parameters));
        ps.emitParticles(5);
        frames(1);
        expect(batchOf(ps)!.mesh.isVisible).toBe(true);
        expect(particlesOf(ps).length).toBeGreaterThan(0);
        expect(particlesOf(ps)).toHaveLength(ps.particleNum);
        expect(engine.gpu.stalls).toBeGreaterThan(0);
        expect(engine.gpu.pipelines).toHaveLength(0);
    });

    it('costs a burst whose pipelines cannot be made a frame, and has its next play on the CPU', async () => {
        const warnings = jest.spyOn(console, 'warn').mockImplementation(() => {});
        engine.gpu.refusal = {error: new Error('out of registers'), filter: 'internal'};
        const ps = play(onGpu({looping: false, emissionOverTime: new ConstantValue(0), emissionBursts: waves}));
        frames(1);
        expect([ps.activeSimulationTarget, engine.gpu.dropped]).toEqual(['gpu', 1]);
        await engine.gpu.finishPipelines();
        frames(1);
        expect(ps.activeSimulationTarget).toBe('cpu');
        ps.restart();
        frames(1);
        expect([ps.activeSimulationTarget, ps.particleNum]).toEqual(['cpu', 50]);
        expect(batchOf(ps)!.mesh.isVisible).toBe(true);
        expect(engine.gpu.dropped).toBe(1);
        warnings.mockRestore();
    });

    it('does not stand still for an edit once it is drawn', async () => {
        const ps = play(onGpu());
        frames(1);
        await engine.gpu.finishPipelines();
        frames(5);
        const {length} = updatesOf(ps);
        ps.addBehavior(shrinking());
        frames(3);
        expect(updatesOf(ps)).toHaveLength(length + 3);
        expect(particlesOf(ps)).toHaveLength(ps.particleNum);
    });
});

describe('BatchedRenderer.warmUp for systems on the GPU', () => {
    /** Whether `promise` has settled, after a few of the warm-up's polls. */
    async function settles(promise: Promise<unknown>): Promise<boolean> {
        let done = false;
        promise.then(
            () => (done = true),
            () => (done = true)
        );
        await new Promise((resolve) => setTimeout(resolve, 80));
        return done;
    }

    beforeEach(() => {
        // The null engine never finishes a raw texture; a browser has it at once.
        SpriteBatch['whiteTexture'](scene).getInternalTexture()!.isReady = true;
    });

    it('waits for the kernels as it does for the shaders, before the system is added', async () => {
        engine.gpu.holdsCompiles = true;
        const ps = onGpu();
        const warm = renderer.warmUp([ps]);
        expect(await settles(warm)).toBe(false);
        expect(ps.activeSimulationTarget).toBe('gpu');
        engine.gpu.finishCompiles();
        expect((await warm).compiled).toBeGreaterThan(0);

        const [batch] = renderer.batches;
        expect(batch).toBeInstanceOf(GpuSpriteBatch);
        expect(batch.mesh.isVisible).toBe(false);
        play(ps);
        expect(batchOf(ps) === batch).toBe(true);
        frames(1);
        // Nothing is left to compile: drawn on its first frame.
        expect(batch.mesh.isVisible).toBe(true);
        expect(particlesOf(ps)).toHaveLength(ps.particleNum);
    });

    it('waits for the pipelines that sort, which every system and pass shares', async () => {
        engine.gpu.holdsPipelines = true;
        const systems = [onGpu({sortMode: 'distance'}), onGpu({sortMode: 'oldestInFront'})];
        const warm = renderer.warmUp(systems);
        expect(await settles(warm)).toBe(false);
        const kinds = engine.gpu.pipelines.map(({kind}) => kind).sort();
        expect(kinds).toEqual([
            'copy',
            'emit',
            'gather',
            'histogram',
            'measure',
            'scan',
            'scatter',
            'update',
            'update',
        ]);
        await engine.gpu.finishPipelines();
        await warm;
        systems.forEach(play);
        frames(20);
        expect(engine.gpu.ran('gather')).toHaveLength(40);
        expect(systems.map((ps) => particlesOf(ps).length)).toEqual(systems.map((ps) => ps.particleNum));
        expect(engine.gpu.stalls).toBe(0);
    });

    it("waits for the kernels' pipelines, all asked for at once, and leaves none to the first frame", async () => {
        engine.gpu.holdsPipelines = true;
        const systems = [onGpu(), onGpu({behaviors: [shrinking()]})];
        const warm = renderer.warmUp(systems);
        expect(await settles(warm)).toBe(false);
        // All but the kernel that runs the behaviors are the same for both.
        const kinds = engine.gpu.pipelines.map(({kind}) => kind);
        expect(kinds.sort()).toEqual(['copy', 'emit', 'measure', 'update', 'update']);
        await engine.gpu.finishPipelines();
        await warm;
        systems.forEach(play);
        frames(20);
        expect(systems.map((ps) => particlesOf(ps).length)).toEqual(systems.map((ps) => ps.particleNum));
        expect(engine.gpu.stalls).toBe(0);
    });

    it('takes up a limit that is taken away before anything is made', async () => {
        const device = jest.spyOn(devices, 'computeDevice').mockReturnValue('loading');
        const parameters = {emissionOverTime: new ConstantValue(0), startLife: seconds(9), maxParticles: 50};
        const ps = onGpu({...parameters, ringBufferMode: 'pauseUntilReplaced'});
        const warm = renderer.warmUp([ps]);
        ps.maxParticles = undefined;
        device.mockRestore();
        await warm;
        play(ps);
        for (let i = 0; i < 5; i++) {
            ps.emitParticles(10);
            frames(1);
        }
        expect([ps.particleNum, particlesOf(ps).length]).toEqual([50, 50]);
    });

    it('compiles what a system it holds draws with next, when its render settings have changed', async () => {
        const compiled: string[] = [];
        scene.activeCamera = new FreeCamera('eye', new BVector3(0, 0, -10), scene);
        const draw = () => {
            frames(1);
            scene.render();
        };
        const ps = play(onGpu());
        await renderer.warmUp();
        draw();
        const [before] = renderer.batches;
        ps.uTileCount = 4;
        await renderer.warmUp([ps]);
        renderer.onProgramCompiledObservable.add(({name}) => compiled.push(name));
        draw();
        expect(batchOf(ps) === before).toBe(false);
        expect(batchOf(ps)!.mesh.isVisible).toBe(true);
        expect(compiled).toEqual([]);

        // What its batch takes in place asks for no other.
        const count = renderer.batches.length;
        ps.materialColor = {r: 1, g: 0, b: 0, a: 1};
        await renderer.warmUp([ps]);
        expect(renderer.batches).toHaveLength(count);
    });

    /** Has an instance read custom data. */
    const readsCustomData = (ps: ParticleSystem) => {
        const ramp = RawTexture.CreateRGBATexture(new Uint8Array(4), 1, 1, scene);
        ramp.getInternalTexture()!.isReady = true;
        ps.gradientMap = {ramp, bind: {offset: 'custom1.x'}};
    };
    /** Has the cells of a sheet blend. */
    const blends = (ps: ParticleSystem) => {
        ps.blendTiles = true;
    };
    it.each([
        ['one it holds', 'custom data', true, readsCustomData],
        ['one it does not hold', 'custom data', false, readsCustomData],
        ['one it holds', 'the step to its next cell', true, blends],
        ['one it does not hold', 'the step to its next cell', false, blends],
    ])('compiles the kernels of %s for an instance that has %s now', async (_name, _what, held, edit) => {
        scene.activeCamera = new FreeCamera('eye', new BVector3(0, 0, -10), scene);
        const ps = onGpu({behaviors: [new CustomData()], uTileCount: 4, vTileCount: 4});
        if (held) play(ps);
        await renderer.warmUp([ps]);
        frames(held ? 5 : 0);
        edit(ps);
        engine.gpu.holdsCompiles = true;
        let warm = false;
        const warming = renderer.warmUp([ps]).then(() => (warm = true));
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(warm).toBe(false);
        engine.gpu.finishCompiles();
        await warming;
        if (!held) play(ps);
        frames(1);
        expect(batchOf(ps)!.mesh.isVisible).toBe(true);
        expect(particlesOf(ps)).toHaveLength(ps.particleNum);
    });

    it('goes by the target of the renderer it warms up for', async () => {
        renderer.simulationTarget = 'gpu';
        const ps = system();
        await renderer.warmUp([ps]);
        expect(ps.activeSimulationTarget).toBe('gpu');
        const [batch] = renderer.batches;
        expect(batch).toBeInstanceOf(GpuSpriteBatch);
        play(ps);
        frames(1);
        expect(renderer.batches).toEqual([batch]);
        expect(batch.mesh.isVisible).toBe(true);
    });

    it('leaves the particles alone that a system has had before', async () => {
        renderer.simulationTarget = 'gpu';
        const ps = system({looping: false, emissionOverTime: new ConstantValue(0), stopAction: 'destroy'});
        ps.emitParticles(50);
        await renderer.warmUp([ps]);
        expect([ps.particleNum, ps.activeSimulationTarget]).toEqual([50, 'cpu']);
        play(ps);
        frames(5);
        expect([ps.particleNum, ps.activeSimulationTarget, ps.isDisposed]).toEqual([50, 'cpu', false]);
    });

    it('goes by it too for a system taken out of another renderer', async () => {
        const other = new BatchedRenderer('gpu', scene);
        other.simulationTarget = 'gpu';
        const ps = play(system());
        renderer.deleteSystem(ps);
        await other.warmUp([ps]);
        expect(ps.activeSimulationTarget).toBe('gpu');
        expect(other.batches.map((batch) => batch instanceof GpuSpriteBatch)).toEqual([true]);
        other.addSystem(ps);
        frames(1);
        expect(other.batches).toHaveLength(1);

        // One warmed up for a renderer it never came to goes by the one it is in, and was last in.
        const kept = play(system());
        renderer.deleteSystem(kept);
        await other.warmUp([kept]);
        play(kept);
        expect(kept.activeSimulationTarget).toBe('cpu');
        renderer.deleteSystem(kept);
        kept.emitParticles(5);
        expect([kept.activeSimulationTarget, kept.particleNum]).toEqual(['cpu', 5]);
    });

    it('does not wait for a system disposed meanwhile, nor makes anything for it', async () => {
        engine.gpu.holdsCompiles = true;
        const ps = onGpu();
        const warm = renderer.warmUp([ps]);
        expect(await settles(warm)).toBe(false);
        ps.dispose();
        expect(await settles(warm)).toBe(true);
        expect(buffers()).toEqual([]);
        renderer.simulationTarget = 'gpu';
        ps.simulationTarget = undefined;
        await renderer.warmUp([ps]);
        expect([ps.activeSimulationTarget, buffers()]).toEqual(['cpu', []]);
    });

    it('waits for the systems it holds, each in the batch that is its own', async () => {
        engine.gpu.holdsCompiles = true;
        const systems = [play(onGpu()), play(onGpu()), play(system())];
        for (const asked of [undefined, systems]) {
            const warm = renderer.warmUp(asked);
            expect(await settles(warm)).toBe(asked !== undefined);
            engine.gpu.finishCompiles();
            await warm;
            expect(renderer.batches).toHaveLength(3);
        }
    });

    it('does not wait for a kernel that fails', async () => {
        engine.gpu.holdsCompiles = true;
        engine.gpu.failing = () => true;
        const ps = onGpu();
        const warm = renderer.warmUp([ps]);
        expect(await settles(warm)).toBe(false);
        engine.gpu.finishCompiles();
        await warm;
        play(ps);
        frames(2);
        expect(ps.activeSimulationTarget).toBe('cpu');
        expect(batchOf(ps)).not.toBeInstanceOf(GpuSpriteBatch);
        expect(ps.particles.length).toBeGreaterThan(0);
    });

    it.each([
        ['a kernel', false],
        ['a pipeline', true],
    ])('has a system on the CPU by its end when %s fails, with its shaders compiled', async (_name, compiles) => {
        const warnings = jest.spyOn(console, 'warn').mockImplementation(() => {});
        scene.activeCamera = new FreeCamera('eye', new BVector3(0, 0, -10), scene);
        engine.gpu.holdsCompiles = engine.gpu.holdsPipelines = true;
        engine.gpu.failing = () => !compiles;
        const ps = onGpu();
        const warm = renderer.warmUp([ps]);
        engine.gpu.finishCompiles();
        await settles(warm);
        await engine.gpu.finishPipelines(new Error('out of memory'));
        await warm;
        expect(ps.activeSimulationTarget).toBe('cpu');
        expect(ps.simulationFallbackReasons).toEqual(['the compute shaders could not be compiled']);

        const compiled: string[] = [];
        renderer.onProgramCompiledObservable.add(({name}) => compiled.push(name));
        play(ps);
        frames(5);
        scene.render();
        expect(ps.particles.length).toBeGreaterThan(0);
        expect(batchOf(ps)!.mesh.isVisible).toBe(true);
        expect(compiled).toEqual([]);
        warnings.mockRestore();
    });

    it('goes on with the device that comes back when it is lost meanwhile', async () => {
        const warnings = jest.spyOn(console, 'warn').mockImplementation(() => {});
        engine.gpu.holdsPipelines = true;
        const ps = onGpu();
        const warm = renderer.warmUp([ps]);
        await settles(warm);
        await engine.gpu.crash();
        expect(await settles(warm)).toBe(false);
        restoreContext(engine);
        engine.gpu.finishCompiles();
        expect(await settles(warm)).toBe(false);
        await engine.gpu.finishPipelines();
        await warm;
        expect([ps.activeSimulationTarget, ps.simulationFallbackReasons]).toEqual(['gpu', []]);
        play(ps);
        frames(20);
        expect(particlesOf(ps)).toHaveLength(ps.particleNum);
        expect(engine.gpu.stalls).toBe(0);
        expect(warnings).not.toHaveBeenCalled();
        warnings.mockRestore();
    });

    it('has the copies of a burst on the CPU from their first frame when a pipeline failed', async () => {
        const warnings = jest.spyOn(console, 'warn').mockImplementation(() => {});
        engine.gpu.holdsPipelines = true;
        const burst = onGpu({
            looping: false,
            emissionOverTime: new ConstantValue(0),
            emissionBursts: [{time: 0, count: new ConstantValue(8), cycle: 1, interval: 1, probability: 1}],
        });
        const warm = renderer.warmUp([burst]);
        await settles(warm);
        await engine.gpu.finishPipelines(new Error('out of memory'));
        await warm;
        const copy = play(burst.clone());
        frames(1);
        expect(copy.activeSimulationTarget).toBe('cpu');
        expect(copy.particles.slice(0, copy.particleNum)).toHaveLength(8);
        expect(engine.gpu.executed).toHaveLength(0);
        warnings.mockRestore();
    });
});

describe('a device that comes back after it was lost', () => {
    it('has renderers made before it was asked for draw nothing from what is gone', async () => {
        // The renderer of the test is older than the device.
        const ps = play(onGpu());
        frames(10);
        expect(batchOf(ps)!.mesh.isVisible).toBe(true);
        restoreContext(engine);
        expect(batchOf(ps)!.mesh.isVisible).toBe(false);
        expect(ps.particleNum).toBe(0);
        await engine.gpu.settleReads();
        frames(5);
        expect(ps.particleNum).toBe(5);
        expect(particlesOf(ps)).toHaveLength(5);
    });
});

describe('disposing what is on the GPU', () => {
    it('frees everything of the system and leaves the others alone', async () => {
        const kept = play(onGpu());
        frames(2);
        const others = buffers().length;
        const ps = play(onGpu({behaviors: [new ColorOverLife(new Gradient())]}));
        frames(10);
        expect(buffers().length).toBeGreaterThan(others);
        ps.dispose();
        expect(buffers()).toHaveLength(others);
        expect(ps.activeSimulationTarget).toBe('cpu');
        expect(ps.particleNum).toBe(0);
        // The bounds it was measuring come back to no one.
        await engine.gpu.settleReads();
        ps.restart();
        ps.update(STEP);
        ps.emitParticles(5);
        renderer.simulationTarget = 'gpu';
        frames(3);
        expect(ps.particleNum).toBe(0);
        expect(buffers()).toHaveLength(others);
        expect(kept.particleNum).toBeGreaterThan(10);
    });

    it('is safe before the first frame, and twice', () => {
        const ps = play(onGpu());
        ps.dispose();
        ps.dispose();
        expect(renderer.batches.every((batch) => batch.systems.size === 0)).toBe(true);
        frames(3);
        expect(buffers()).toEqual([]);
    });

    it('lets a system outlive its renderer and play on in another', () => {
        const ps = play(onGpu());
        frames(10);
        const {particleNum} = ps;
        renderer.dispose();
        expect(ps.isDisposed).toBe(false);
        renderer = new BatchedRenderer('next', scene);
        play(ps);
        frames(1);
        expect(ps.particleNum).toBe(particleNum + 1);
        expect(particlesOf(ps)).toHaveLength(ps.particleNum);
        expect(batchOf(ps)!.mesh.forcedInstanceCount).toBe(ps.particleNum);
    });
});

describe('MeshSurfaceEmitter as the kernels read it', () => {
    /** The rows of `emitter`'s table: the share of the area, a corner, and the two edges from it. */
    function rows(emitter: MeshSurfaceEmitter): number[][] {
        const table = emitter._triangleTable()!;
        const floats = Array.from(new Float32Array(table.buffer, table.byteOffset, table.length));
        const words = MeshSurfaceEmitter._TRIANGLE_WORDS;
        return Array.from({length: floats.length / words}, (_, i) => floats.slice(i * words, (i + 1) * words));
    }

    function meshOf(positions: number[], indices: number[]): Mesh {
        const mesh = new Mesh('surface', scene);
        const data = new VertexData();
        data.positions = positions;
        data.indices = indices;
        data.applyToMesh(mesh);
        return mesh;
    }

    it('is a row for each triangle, with the share of the area up to it', () => {
        // Areas of 2 and 6.
        const mesh = meshOf([0, 0, 1, 2, 0, 1, 0, 2, 1, 0, -6, 1], [0, 1, 2, 0, 3, 1]);
        expect(rows(new MeshSurfaceEmitter(mesh))).toEqual([
            [0.25, 0, 0, 1, 2, 0, 0, 0, 2, 0],
            [1, 0, 0, 1, 0, -6, 0, 2, 0, 0],
        ]);
    });

    it('gives a surface without an area no share at all', () => {
        const mesh = meshOf([1, 1, 1, 1, 1, 1, 1, 1, 1], [0, 1, 2]);
        expect(rows(new MeshSurfaceEmitter(mesh))).toEqual([[0, 1, 1, 1, 0, 0, 0, 0, 0, 0]]);
    });

    it('is made once, and again for another mesh', () => {
        const emitter = new MeshSurfaceEmitter(MeshBuilder.CreateBox('box', {size: 2}, scene));
        const table = emitter._triangleTable();
        expect(emitter._triangleTable()).toBe(table);
        const box = rows(emitter);
        expect(box).toHaveLength(12);
        expect(box.map(([share]) => share)).toEqual(box.map((_, i) => Math.fround((i + 1) / 12)));
        expect(emitter._reach()).toBeCloseTo(Math.sqrt(3), 6);
        expect(emitter._reach()).toBe(emitter._reach());

        emitter.mesh = MeshBuilder.CreatePlane('plane', {size: 6}, scene);
        expect(emitter._triangleTable()).not.toBe(table);
        expect(rows(emitter)).toHaveLength(2);
        expect(emitter._reach()).toBeCloseTo(3 * Math.SQRT2, 6);

        emitter.mesh = undefined;
        expect(emitter._triangleTable()).toBeNull();
        expect(emitter._reach()).toBe(0);
    });

    it('has none without a mesh, or with one that has no geometry', () => {
        for (const emitter of [new MeshSurfaceEmitter(), new MeshSurfaceEmitter(new Mesh('empty', scene))]) {
            expect(emitter._triangleTable()).toBeNull();
            expect(emitter._reach()).toBe(0);
        }
    });

    it('starts particles on the GPU, whose bounds take in the whole mesh once there are any', async () => {
        const ps = play(onGpu({shape: new MeshSurfaceEmitter(MeshBuilder.CreateBox('big', {size: 20}, scene))}));
        frames(1);
        expect(ps.activeSimulationTarget).toBe('gpu');
        expect(particlesOf(ps)).toHaveLength(ps.particleNum);
        const [min, max] = [new Vector3(), new Vector3()];
        // Drawn wherever it is until the GPU has told where the first are.
        expect(ps.getWorldBounds(min, max)).toBe(false);
        await engine.gpu.settleReads();
        frames(1);
        expect(ps.getWorldBounds(min, max)).toBe(true);
        expect(Math.max(min.x, min.y, min.z)).toBeLessThanOrEqual(-10);
        expect(Math.min(max.x, max.y, max.z)).toBeGreaterThanOrEqual(10);
    });
});
