import type {DataBuffer} from '@babylonjs/core/Buffers/dataBuffer';
import {EmissionState, Matrix4, random, SubEmitterInheritMask, Vector3, Vector3Function} from 'quarks.core';
import {InstanceAttribute, sameLayout} from '../instancePack';
import type {ParticleSystem} from '../ParticleSystem';
import {PrefixViews} from '../prefixViews';
import {instanceLayoutOf} from '../SpriteBatch';
import {maxAxisScale} from '../system/BoundsTracker';
import type {SpawnOverrides} from '../system/ParticleSpawner';
import {BIRTH_DUE} from '../system/PlayEmission';
import {SIMULATION_STEP} from '../system/SimulationClock';
import {ScalarGenerator, writeEnds} from './codecs/generators';
import {shapeReach} from './codecs/shapes';
import {ComputeBuffer, ComputeDevice, computeDevice, ComputeKernel} from './ComputeDevice';
import {Failure, whyNotCompiled} from './customCode';
import {gpuHash, gpuRoll, LIFE_ROLL, RollBook} from './gpuRandom';
import {ALL_PASSES, GpuSort, SHORT_PASSES} from './GpuSort';
import {LifeLedger} from './LifeLedger';
import {HEADER, ProgramBuilder, RECORD} from './ProgramBuilder';
import {BINDINGS, buildSimulationProgram, SimulationProgram, SpawnSource} from './simulationProgram';
import {SlotAllocator} from './SlotAllocator';
import {
    COPY,
    COPY_BINDINGS,
    COPY_SOURCE,
    fromOrdered,
    MEASURE_BINDINGS,
    MEASURE_SOURCE,
    MEASURED,
    NOT_MEASURED,
} from './utilityKernels';
import {WordWriter} from './wordWriter';

/**
 * Most steps one dispatch runs. They wait here while the kernels compile, so an effect comes up as
 * far along as if it had been drawn from the start, and a second of them is as long as it waits.
 */
const MAX_QUEUED_STEPS = 64;
/** Steps from one measurement of the bounds to the next. */
const MEASURE_EVERY = 8;
/** How much faster than when they were last measured the bounds take the particles to be. */
const SPEED_MARGIN = 1.5;
/** Smallest particle buffer, in particles. */
const MIN_CAPACITY = 256;
/**
 * Largest one a system starts out with, however many particles it is likely to have: buffers grow
 * by copies on the GPU, and what a long life promises may never come.
 */
const MOST_AT_START = 1 << 17;
/** Lives up to so many steps are sorted by 16 bits of the age: short of all those hold by a margin. */
const MOST_SHORT_AGE = 65000;

const NOTHING = new Uint32Array(0);

/** Whether a simulation runs. @internal */
export type SimulationState = 'loading' | 'ready' | 'failed';

/** The buffers and kernels on the GPU, as they are for one device and program. */
interface Resources {
    readonly device: ComputeDevice;
    /** The device's `generation` they were made in. */
    readonly generation: number;
    /**
     * Whether the play waits for the kernels' pipelines too, which else hold the page up at the
     * first dispatch. One that does not go on emitting could be over by then, and not have been seen.
     */
    readonly waitsForPipelines: boolean;
    readonly emit: ComputeKernel;
    readonly update: ComputeKernel;
    readonly measure: ComputeKernel;
    readonly copy: ComputeKernel;
    readonly measured: ComputeBuffer;
    particles: ComputeBuffer;
    /** Whose particles are in the buffer: an earlier program's until the next dispatch. */
    writtenBy: ProgramBuilder;
    instances: ComputeBuffer;
    frame: ComputeBuffer;
    tables: ComputeBuffer | undefined;
    /** What puts the instances in the order of the program's `sortMode`, if it has one. */
    readonly sort: GpuSort | undefined;
}

/** A spawn waiting for the next dispatch; its parameters are in `recordWords`, in the same order. */
interface QueuedSpawn {
    count: number;
    /** Its first particle that is still to be born: a ring buffer has given up the ones before. */
    first: number;
    /** What its rolls come from, with the serial number of its first particle. */
    seed: number;
    serial: number;
    step: number;
    /** The word of `emitWords` that the values it shares with other spawns start at. */
    emitAt: number;
    /** The last step any of its particles can be alive on. */
    until: number;
}

/** The steps a particle lives whose life is rolled between `low` and `high`, as the emit kernel works it out. */
function rolledLife(low: number, high: number, seed: number, serial: number): number {
    if (low === high) {
        return Math.max(low, 0.001);
    }
    const roll = gpuRoll(gpuHash(seed, serial >>> 0), LIFE_ROLL);
    return Math.max(Math.fround(low + Math.fround(Math.fround(high - low) * roll)), 0.001);
}

/** The larger end of what `generator` rolls at `t`, without its sign. */
function largest(generator: ScalarGenerator, t: number): number {
    writeEnds(generator, t, ends, 0);
    return Math.max(Math.abs(ends[0]), Math.abs(ends[1]));
}

const ends = new Float64Array(2);

/** Extends the box of a measurement by the ball of `radius` around a point. */
function cover(box: Float64Array, x: number, y: number, z: number, radius: number): void {
    const {low, high} = MEASURED;
    box[low] = Math.max(box[low], radius - x);
    box[low + 1] = Math.max(box[low + 1], radius - y);
    box[low + 2] = Math.max(box[low + 2], radius - z);
    box[high] = Math.max(box[high], x + radius);
    box[high + 1] = Math.max(box[high + 1], y + radius);
    box[high + 2] = Math.max(box[high + 2], z + radius);
}

/**
 * A particle system simulated on the GPU. The system goes on running its clock, its emission and
 * its events on the CPU; what a spawn starts from and what each step reads is recorded here, and
 * once a frame it all goes up in one buffer for two dispatches: one that writes the newborn
 * particles and one that runs the steps and writes the instances the batch draws. The CPU knows
 * when every particle dies (see {@link LifeLedger}), so nothing waits for the GPU to answer; only
 * the bounds are measured there and read back, a few frames late.
 * @internal
 */
export class GpuSimulation {
    private program: SimulationProgram;
    /** The book of the program, handed on to the next while particles go on from one to the other. */
    private rolls = new RollBook();
    /** The book is older than the program, which one written for a new system would number otherwise. */
    private rewritten = false;
    /** The system started over since: the program is to be written as a new system's is. */
    private startsAnew = false;
    private resources: Resources | undefined;
    private failed = false;
    private disposed = false;

    /** The step that runs next, counted since the simulation was made: a restart does not start it anew. */
    private nextStep = 0;
    /** Steps the GPU has run, or been told to. */
    private committedSteps = 0;
    /** The last step that held particles at the end of their life, see `ParticleSystem._births`. */
    private heldOn = -1;
    private serial = 0;
    private seed = 0;
    private readonly ledger = new LifeLedger();
    private slots = new SlotAllocator(0);
    /** The slot a full ring buffer replaces next; see `ParticleSystem.ringBufferMode`. */
    private ringCursor = 0;
    private ringLive = 0;

    /** The particles have to go before the next dispatch: the system was cleared or restarted. */
    private wipes = false;
    /** Counts the times the bounds were forgotten, so a measurement from before can be told. */
    private epoch = 0;
    private readonly spawns: QueuedSpawn[] = [];
    private spawnCount = 0;
    private recordWords = new WordWriter(1024);
    /** The values of `ProgramBuilder.emitBlock`, anew for each queued spawn that found them changed. */
    private readonly emitWords = new WordWriter(256);
    private stepWords = new WordWriter(256);
    private readonly upload = new WordWriter(1024);
    private readonly uploadViews = new PrefixViews<Uint32Array>();
    /** The words that hold for a frame, as last dispatched: with nothing else new, there is no need to. */
    private lastFrame: Uint32Array = NOTHING;
    private readonly tableRevisions: number[] = [];
    private tablesReady = false;

    /** What {@link commit} last returned, while the instances are still as it had them written. */
    private lastDrawn = 0;
    /**
     * Steps the oldest a particle can have become lives in all, since the system was last empty;
     * infinite once an age can have been a fraction.
     */
    private longestLife = 0;

    private measuring = false;
    private measuredStep = 0;
    /** The submission the last dispatches were recorded into. */
    private submission = -1;
    private warnedFull = false;

    /** Whether anything of this play has reached the GPU. */
    started = false;
    /**
     * Called with the instances when their buffer is about to go: a mesh that still draws from it
     * would have WebGPU refuse the whole frame.
     */
    onInstancesGone: ((instances: DataBuffer) => void) | undefined;

    private readonly spawnSource: SpawnSource;

    /** @param expected - Particles the system is likely to have, which the buffers start out for. */
    constructor(
        private readonly system: ParticleSystem,
        private readonly expected: number
    ) {
        this.spawnSource = {
            count: 0,
            burstCount: 0,
            timeRatio: 0,
            matrix: system.emitter.matrixWorld,
            from: undefined,
            pathStart: 0,
            pathStep: 0,
            overrides: undefined,
            parent: undefined,
            inherit: 0,
        };
        this.program = this.build();
        this.reseed();
    }

    private build(): SimulationProgram {
        const {system} = this;
        return buildSimulationProgram(
            system,
            this.spawnSource,
            instanceLayoutOf(system.getRendererSettings()),
            this.rolls
        );
    }

    /** Why the system cannot run on the GPU as it is set up; empty when it can. */
    get unsupported(): readonly string[] {
        return this.program.builder.unsupported;
    }

    /** Particles alive. */
    get live(): number {
        return this.program.ring ? this.ringLive : this.ledger.live;
    }

    /** What the instances hold, in order. */
    get layout(): readonly InstanceAttribute[] {
        return this.program.layout;
    }

    /** The instances as {@link commit} last had them drawn: in the order of the `sortMode`, if there is one. */
    get instances(): DataBuffer | undefined {
        const {resources} = this;
        return (resources?.sort?.sorted ?? resources?.instances)?.data;
    }

    /**
     * Whether the kernels can be dispatched; asking loads and compiles them. With `ahead` their
     * pipelines have to be made too, whatever the system; see {@link ComputeKernel.poll}.
     */
    poll(ahead = false): SimulationState {
        if (this.failed || this.disposed) {
            return 'failed';
        }
        const device = computeDevice(this.system.emitter.getScene().getEngine());
        if (device === 'loading') {
            return 'loading';
        }
        if (device === 'failed') {
            this.failed = true;
            return 'failed';
        }
        this.checkDevice();
        const {emit, update, copy, measure, sort, waitsForPipelines} = (this.resources ??= this.allocate(device));
        ahead ||= waitsForPipelines;
        const states = [emit.poll(ahead), update.poll(ahead), copy.poll(ahead), measure.poll(ahead)];
        if (sort !== undefined) {
            states.push(...sort.poll(ahead));
        }
        if (states.includes('failed')) {
            this.failed = true;
            return 'failed';
        }
        return states.includes('compiling') ? 'loading' : 'ready';
    }

    /** Why the kernels cannot run, once {@link poll} has said that they do not; see {@link whyNotCompiled}. */
    get failure(): Failure {
        const {customs} = this.program.builder;
        const {emit, update} = this.resources ?? {};
        for (const [kernel, source] of [
            [emit, this.program.emitSource],
            [update, this.program.updateSource],
        ] as const) {
            if (kernel?.poll() === 'failed') {
                return whyNotCompiled(customs, source, kernel.error);
            }
        }
        return whyNotCompiled(customs, '', undefined);
    }

    /** Lets go of what was on a device that has been lost since, the particles too. */
    private checkDevice(): void {
        const {resources} = this;
        if (resources !== undefined && resources.generation !== resources.device.generation) {
            this.release();
            this.clear();
        }
    }

    /** Whether the kernels, or the reasons there are none, still fit the system's settings. */
    isCurrent(): boolean {
        return this.program.builder.current();
    }

    /**
     * Takes up a change of the system's settings the kernels were not written for. False when the
     * GPU cannot run the system as it is now; see {@link unsupported}.
     */
    refresh(): boolean {
        if (this.isCurrent() && !this.startsAnew) {
            return true;
        }
        return this.rebuild();
    }

    /** Takes up render settings that may have changed what an instance holds; as {@link refresh}. */
    refreshLayout(): boolean {
        if (sameLayout(instanceLayoutOf(this.system.getRendererSettings()), this.program.layout)) {
            return this.refresh();
        }
        return this.rebuild();
    }

    /**
     * Writes the kernels anew. The particles stay, with what the new kernels keep of each, and so
     * does what was recorded and not dispatched; only a ring buffer that starts or ends has other
     * slots and drops the ones on the GPU. The instances stay as they were last drawn until the
     * new kernels have compiled, unless they hold something else now.
     *
     * With no particle to go on, it is all written as for a new system: a seed then plays the same
     * whatever was edited before.
     */
    private rebuild(): boolean {
        this.checkDevice();
        this.rewritten = this.live > 0;
        this.startsAnew = false;
        if (!this.rewritten) {
            this.rolls = new RollBook();
        }
        const old = this.program;
        const program = this.build();
        if (program.builder.unsupported.length === 0 && program.ring === old.ring) {
            this.settleBirths();
        }
        this.program = program;
        for (const {source} of old.builder.tables) {
            source.clearTable();
        }
        this.tablesReady = false;
        if (program.builder.unsupported.length > 0) {
            return false;
        }
        this.carryQueue(old);
        if (program.ring !== old.ring) {
            if (old.ring) {
                this.strikeReplaced();
            } else {
                this.strikeDead();
            }
            this.dropParticles();
            for (let i = 0; i < this.spawnCount; i++) {
                this.enter(this.spawns[i], i * program.builder.recordBlock.size);
            }
            this.system.liveCount = this.live;
        }
        const {resources} = this;
        if (resources !== undefined) {
            this.resources = undefined;
            const {device, particles, writtenBy} = resources;
            let instances: ComputeBuffer | undefined = resources.instances;
            let {sort} = resources;
            if (!sameLayout(program.layout, old.layout)) {
                this.disposeInstances(instances);
                sort?.dispose();
                instances = sort = undefined;
            } else if (program.sort === undefined) {
                // The batch draws the same particles from the instances that are not sorted.
                sort?.dispose();
                sort = undefined;
            }
            resources.frame.dispose();
            resources.tables?.dispose();
            resources.measured.dispose();
            this.resources = this.allocate(device, {particles, writtenBy, instances, sort});
        }
        return true;
    }

    /**
     * Has the kernels in place write the newborns recorded for them before others take over: they
     * may be written for another shape by then. The steps wait for the new ones. Nothing happens
     * while they are not ready; the newborns then start as the new ones have it.
     */
    private settleBirths(): void {
        const {resources, upload} = this;
        if (this.spawnCount === 0 || resources === undefined || this.poll() !== 'ready') {
            return;
        }
        this.makeSlots(resources);
        this.takeOver(resources);
        upload.clear();
        // The emit kernel reads none of what holds for a frame, and what that is read off may be gone.
        upload.append(HEADER.size + this.program.builder.frameBlock.size);
        this.separate(resources);
        const tablesChanged = this.staleTables();
        const recordsAt = this.appendEmitWords();
        const spawned = this.writeRecords(resources, recordsAt);
        this.writeHeader(0, spawned, recordsAt, upload.length, 0);
        this.forgetSpawns();
        if (spawned > 0) {
            this.send(resources, tablesChanged);
            this.lastFrame = NOTHING;
            resources.emit.run(spawned);
            this.submission = resources.device.submission;
        }
    }

    /** Has the spawns and steps recorded for the kernels of `program` read by the new ones. */
    private carryQueue(program: SimulationProgram): void {
        const {system, spawns, spawnSource, recordWords, emitWords} = this;
        const old = program.builder;
        const {recordBlock, stepBlock, emitBlock, readsFrame} = this.program.builder;
        if (this.spawnCount > 0) {
            const {emitSource, emitReadsTables, builder} = this.program;
            if (program.emitSource !== emitSource || (emitReadsTables && !builder.sameStaticTables(old))) {
                emitWords.clear();
                const at = emitBlock.appendTo(emitWords);
                for (let i = 0; i < this.spawnCount; i++) {
                    spawns[i].emitAt = at;
                }
            }
            this.recordWords = new WordWriter(1024);
            for (let i = 0; i < this.spawnCount; i++) {
                // What the old kernels did not ask for is as good now.
                spawnSource.count = spawns[i].count;
                spawnSource.burstCount = 0;
                spawnSource.matrix = system.emitter.matrixWorld;
                spawnSource.from = spawnSource.overrides = spawnSource.parent = undefined;
                recordBlock.carryTo(this.recordWords, old.recordBlock, recordWords, i * old.recordBlock.size);
            }
        }
        if (this.queuedSteps > 0) {
            if (readsFrame) {
                this.program.frame.refresh(system);
            }
            const {stepWords} = this;
            this.stepWords = new WordWriter(256);
            for (let i = 0; i < this.queuedSteps; i++) {
                stepBlock.carryTo(this.stepWords, old.stepBlock, stepWords, i * old.stepBlock.size);
            }
        }
    }

    /**
     * Makes the kernels, and buffers for the particles in `kept` or, without, {@link expected} of
     * them. The instances kept, if any, are drawn from until the kernels first run, in the order
     * they were sorted in if what did that is kept too.
     */
    private allocate(
        device: ComputeDevice,
        kept?: Pick<Resources, 'particles' | 'writtenBy' | 'sort'> & {instances: ComputeBuffer | undefined}
    ): Resources {
        const {program} = this;
        const {particleWords, instanceWords} = program;
        const most = this.mostSlots(device);
        if (kept !== undefined && !program.ring && this.slots.size > most) {
            // Each takes more now, and the device has room for fewer; fitRing() sees to a ring buffer.
            // Only free slots can go: which particles of a run still live is known on the GPU alone.
            this.expireSlots();
            if (!this.slots.shrink(most)) {
                if (this.live > 0) {
                    console.warn(
                        `[babylon.quarks] "${this.system.emitter.name}" was edited so that each particle takes more ` +
                            `memory. This GPU's buffers now have ${most} places, and its ${this.live} particles are ` +
                            'spread over more: they are dropped. Request larger limits from the engine, or set ' +
                            'maxParticles.'
                    );
                }
                kept.particles.dispose();
                if (kept.instances !== undefined) {
                    this.disposeInstances(kept.instances);
                }
                kept.sort?.dispose();
                kept = undefined;
                this.clear();
            }
        }
        if (kept === undefined) {
            const wanted = Math.min(Math.max(MIN_CAPACITY, Math.ceil(this.expected)), MOST_AT_START);
            this.slots = new SlotAllocator(Math.max(1, Math.min(wanted, program.ring ? this.ringLimit(most) : most)));
        }
        const capacity = Math.min(this.slots.size, most);
        const emitBindings: Record<string, number> = {particles: BINDINGS.particles, frame: BINDINGS.frame};
        const updateBindings: Record<string, number> = {...emitBindings, instances: BINDINGS.instances};
        if (program.emitReadsTables) {
            emitBindings.tables = BINDINGS.tables;
        }
        if (program.updateReadsTables) {
            updateBindings.tables = BINDINGS.tables;
        }
        if (program.sort !== undefined) {
            updateBindings.pairs = BINDINGS.pairs;
        }
        const {tableWords} = program.builder;
        const resources: Resources = {
            device,
            generation: device.generation,
            waitsForPipelines: !this.started && this.system._refills(),
            emit: device.createKernel('quarks emit', program.emitSource, emitBindings),
            update: device.createKernel('quarks update', program.updateSource, updateBindings),
            measure: device.createKernel('quarks measure', MEASURE_SOURCE, MEASURE_BINDINGS),
            copy: device.createKernel('quarks copy', COPY_SOURCE, COPY_BINDINGS),
            measured: device.createBuffer(MEASURED.words, 'quarks measured'),
            particles: kept?.particles ?? device.createBuffer(capacity * particleWords, 'quarks particles'),
            writtenBy: kept?.writtenBy ?? program.builder,
            instances: kept?.instances ?? device.createBuffer(capacity * instanceWords, 'quarks instances', true),
            frame: device.createBuffer(this.upload.u32.length, 'quarks frame'),
            tables: tableWords > 0 ? device.createBuffer(tableWords, 'quarks tables') : undefined,
            sort:
                program.sort &&
                (kept?.sort ??
                    new GpuSort(device, instanceWords, capacity, (sorted) => this.onInstancesGone?.(sorted.data))),
        };
        this.tablesReady = false;
        this.bind(resources);
        return resources;
    }

    /** Binds every buffer to the kernels that read it. */
    private bind(resources: Resources): void {
        const {emit, update, measure, particles, instances, frame, tables, measured, sort} = resources;
        emit.bind('particles', particles);
        emit.bind('frame', frame);
        update.bind('particles', particles);
        update.bind('frame', frame);
        update.bind('instances', instances);
        if (this.program.emitReadsTables) {
            emit.bind('tables', tables!);
        }
        if (this.program.updateReadsTables) {
            update.bind('tables', tables!);
        }
        if (sort !== undefined) {
            update.bind('pairs', sort.pairs);
            sort.bind(instances, frame);
        }
        measure.bind('particles', particles);
        measure.bind('instances', instances);
        measure.bind('measured', measured);
        this.lastFrame = NOTHING;
    }

    /** The most particles the device's buffers and dispatches can hold. */
    private mostSlots(device: ComputeDevice): number {
        const {particleWords, instanceWords} = this.program;
        return Math.min(device.maxItems, Math.floor(device.maxWords / Math.max(particleWords, instanceWords)));
    }

    /** Starts over: the same seed gives the same particles again. */
    restart(): void {
        this.reseed();
        this.started = false;
        this.startsAnew = this.rewritten;
        this.clear();
    }

    /** Has the particles spawned from here on roll by the system's seed as it is now. */
    reseed(): void {
        const {seed} = this.system;
        this.seed = seed === undefined ? (random() * 2 ** 32) >>> 0 : gpuHash(seed >>> 0, 0x71a5);
        this.serial = 0;
    }

    /** Removes every particle. */
    clear(): void {
        this.forgetQueue();
        this.dropParticles();
        this.system.liveCount = 0;
    }

    /** Drops what is recorded and not dispatched. */
    private forgetQueue(): void {
        this.forgetSpawns();
        this.stepWords.clear();
        this.committedSteps = this.nextStep;
    }

    /** Drops the spawns recorded and not dispatched. */
    private forgetSpawns(): void {
        this.spawnCount = 0;
        this.recordWords.clear();
        this.emitWords.clear();
    }

    /** Drops the particles on the GPU, and the count of every one. */
    private dropParticles(): void {
        this.ledger.clear(this.nextStep);
        this.slots.clear();
        this.ringCursor = 0;
        this.ringLive = 0;
        this.ringSlots = 0;
        this.wipes = true;
        this.lastDrawn = 0;
        this.longestLife = 0;
        this.forgetBounds();
    }

    /** Leaves out what is being measured: the particles are not where they were. */
    private forgetBounds(): void {
        this.epoch++;
        this.measuredStep = this.boxStep = this.nextStep;
        this.box.fill(-Infinity);
        this.boxOpen = false;
        this.acceleration = 0;
        this.startSize = 0;
        this.system.bounds.forget();
    }

    /**
     * Records `count` newborns at `matrix`; see `ParticleSpawner.spawn`, whose rules it follows.
     * With `from`, they are spread along the way from there to where `matrix` is: the first
     * `pathStart` of the way along, each next one `pathStep` farther.
     */
    spawn(
        count: number,
        emissionState: EmissionState,
        matrix: Matrix4,
        overrides?: SpawnOverrides,
        from?: Vector3,
        pathStart = 0,
        pathStep = 0
    ): void {
        const {system, program, ledger} = this;
        const {maxParticles} = system;
        if (this.standsStill) {
            // What comes from outside meanwhile, from code or a parent system, would all be there at
            // once, and none of it older.
            return;
        }
        if (count > 0) {
            ledger.release();
        }
        if (maxParticles !== undefined) {
            const wanted = count;
            // As `ParticleSpawner.roomFor` has it. The dying keep their slots until the step has run, so
            // the newborn need others beyond `maxParticles`, as far as the device has them.
            const ending = system._endingMakeRoom(emissionState)
                ? Math.max(0, Math.min(ledger.ending, this.deviceLimit - maxParticles))
                : 0;
            count = Math.min(count, program.ring ? this.ringLimit() : maxParticles - ledger.live + ending);
            if (program.ring && from !== undefined) {
                // Those left out are the ones the rest would have replaced: the first of the way.
                pathStart += (wanted - count) * pathStep;
            }
        }
        // A fraction spawns one more, as the CPU's loop does.
        count = Math.ceil(count);
        if (!(count > 0)) {
            return;
        }
        system.finishedEventFired = false;
        if (this.live === 0) {
            // What the last ones to live here left says nothing of these.
            this.forgetBounds();
            // Nor are they to be seen again, while the kernels that would draw these compile.
            this.lastDrawn = 0;
            this.longestLife = 0;
        }
        const source = this.spawnSource;
        source.count = count;
        source.burstCount = emissionState.isBursting ? emissionState.burstParticleCount : 0;
        source.timeRatio = emissionState.time / system.duration;
        source.matrix = matrix;
        source.from = from;
        source.pathStart = pathStart;
        source.pathStep = pathStep;
        source.overrides = overrides;
        source.parent = emissionState.particle;
        source.inherit = emissionState.inherit ?? 0;
        const at = program.builder.recordBlock.appendTo(this.recordWords);

        const spawn = (this.spawns[this.spawnCount] ??= {
            count: 0,
            first: 0,
            seed: 0,
            serial: 0,
            step: 0,
            emitAt: 0,
            until: 0,
        });
        this.spawnCount++;
        spawn.emitAt = this.recordEmitBlock();
        spawn.count = count;
        spawn.first = 0;
        spawn.seed = this.seed;
        spawn.serial = this.serial;
        spawn.step = this.nextStep;
        this.serial = (this.serial + count) >>> 0;
        this.enter(spawn, at);
        system.liveCount = this.live;
        this.coverBirths(source);
    }

    /** The word of `emitWords` the block's values of now start at: where they are for the last spawn, if the same. */
    private recordEmitBlock(): number {
        const {emitWords} = this;
        const {emitBlock} = this.program.builder;
        const at = emitBlock.appendTo(emitWords);
        const before = at - emitBlock.size;
        if (before < 0) {
            return at;
        }
        const {u32} = emitWords;
        for (let i = 0; i < emitBlock.size; i++) {
            if (u32[before + i] !== u32[at + i]) {
                return at;
            }
        }
        emitWords.length = at;
        return before;
    }

    /** Counts the particles of a spawn, whose record starts at word `at`, among the living. */
    private enter(spawn: QueuedSpawn, at: number): void {
        if (this.program.ring) {
            spawn.until = Infinity;
            // In a ring over its limit they take others' places, and the next step makes it smaller.
            const born = spawn.count - spawn.first;
            this.ringLive = Math.max(this.ringLive, Math.min(this.ringLive + born, this.ringLimit()));
        } else {
            spawn.until = this.enterLives(spawn, at);
        }
        this.longestLife = Math.max(this.longestLife, spawn.until - spawn.step);
    }

    /**
     * Enters a spawn's lives in the ledger, and returns the last step any of them can last to; or,
     * with `strikes`, strikes out those from its `from`th particle on.
     */
    private enterLives(
        {count, first, seed, serial, step}: QueuedSpawn,
        at: number,
        from = first,
        strikes = false
    ): number {
        const {ledger} = this;
        const low = this.recordWords.f32[at];
        const high = this.recordWords.f32[at + 1];
        const each = strikes ? -1 : 1;
        if (low === high) {
            const steps = Math.max(low, 0.001);
            ledger.add((count - from) * each, step, steps);
            return step + Math.max(1, Math.ceil(steps)) - 1;
        }
        let longest = 0;
        for (let i = from; i < count; i++) {
            const steps = rolledLife(low, high, seed, serial + i);
            ledger.add(each, step, steps);
            if (steps > longest) {
                longest = steps;
            }
        }
        // One more than the ledger's: a driver may round a life the other way over a whole step.
        return step + Math.max(1, Math.ceil(longest));
    }

    /** The most particles the device holds; no limit is known before there are buffers. */
    private get deviceLimit(): number {
        return this.resources === undefined ? Infinity : this.mostSlots(this.resources.device);
    }

    /** The most particles the ring can have: `maxParticles`, and no more than the device holds. */
    private ringLimit(most = this.deviceLimit): number {
        // Taken away, it still counts here until the kernels are written for a system without one.
        const {maxParticles = Infinity} = this.system;
        return Math.min(Math.max(0, Math.ceil(maxParticles)), most);
    }

    /** Records a simulation step. */
    step(delta: number): void {
        const {system} = this;
        const {behaviors} = system;
        for (let i = 0; i < behaviors.length; i++) {
            behaviors[i].frameUpdate(delta, system);
        }
        // One that changed the system and then emitted has had other kernels written, or has sent it to the CPU.
        if (this.disposed) {
            return;
        }
        const {program} = this;
        if (program.builder.readsFrame) {
            program.frame.refresh(system);
        }
        program.builder.stepBlock.appendTo(this.stepWords);
        this.ledger.pass(this.nextStep, system._births === BIRTH_DUE);
        if (this.ledger.held > 0) {
            this.heldOn = this.nextStep;
        }
        if (program.ring) {
            this.ringLive = Math.min(this.ringLive, this.ringLimit());
        }
        this.nextStep++;
        system.liveCount = this.live;
        this.carryBounds();
    }

    /** Steps recorded and not dispatched. */
    private get queuedSteps(): number {
        return this.nextStep - this.committedSteps;
    }

    /**
     * Whether time stands still for the system until its kernels have compiled: as many steps wait
     * for them as may, or a prewarm does, which takes more.
     */
    get standsStill(): boolean {
        return (this.queuedSteps >= MAX_QUEUED_STEPS || this.system._awaitsPrewarm) && this.poll() !== 'ready';
    }

    /**
     * Whether another step can be recorded: a full queue is dispatched first, which has to wait
     * while the kernels are not ready. Nobody sees what that draws, so it is not sorted, and the
     * instances last sorted stay as they are until {@link commit} has them written again.
     */
    makeRoom(): boolean {
        if (this.queuedSteps < MAX_QUEUED_STEPS) {
            return true;
        }
        if (this.poll() !== 'ready') {
            return false;
        }
        if (this.program.sort === undefined) {
            this.commit();
        } else if (this.dispatch(this.resources!, 0, false) === 0) {
            this.lastDrawn = 0;
        }
        return true;
    }

    /**
     * Sends what was recorded to the GPU and has it write the instances as the system is to be
     * drawn now, `ahead` steps past its last one. Returns how many instances to draw, dead ones of
     * no size among them. While the kernels are not ready, those are the ones earlier kernels left,
     * if there were any: particles whose behaviors were edited stand still until theirs compile.
     */
    commit(ahead = 0): number {
        if (this.poll() !== 'ready') {
            return this.live > 0 ? this.lastDrawn : 0;
        }
        this.lastDrawn = this.dispatch(this.resources!, ahead);
        return this.lastDrawn;
    }

    /** Runs what was recorded, and sorts the instances if they are to be and `drawing` has them seen. */
    private dispatch(resources: Resources, ahead: number, drawing = true): number {
        const {device, sort} = resources;
        const {builder, sort: order, wholeAges} = this.program;
        this.makeSlots(resources);
        if (this.spawnCount === 0 && this.drawnSlots === 0) {
            this.forgetQueue();
            return 0;
        }
        this.takeOver(resources);
        if (!wholeAges) {
            this.longestLife = Infinity;
        }
        if (order !== undefined) {
            order.shortAges = order.byAge && this.longestLife < MOST_SHORT_AGE;
        }
        const {upload} = this;
        upload.clear();
        upload.append(HEADER.size);
        builder.frameBlock.appendTo(upload);
        const frameEnd = upload.length;
        const steps = this.queuedSteps;
        const tablesChanged = this.staleTables();
        this.writeHeader(steps, 0, frameEnd, frameEnd, ahead);
        if (steps === 0 && this.spawnCount === 0 && !tablesChanged && this.sameFrame(frameEnd)) {
            return this.drawnSlots;
        }
        this.separate(resources);
        const recordsAt = this.appendEmitWords();
        const spawned = this.writeRecords(resources, recordsAt);
        const drawn = this.drawnSlots;
        this.writeHeader(steps, spawned, recordsAt, upload.appendAll(this.stepWords), ahead);
        this.forgetQueue();
        if (drawn === 0) {
            // Everything spawned has died within the frame.
            return 0;
        }

        this.fitInstances(resources);
        this.send(resources, tablesChanged);
        resources.emit.run(spawned);
        resources.update.run(drawn);
        if (drawing) {
            this.keepFrame(frameEnd);
            sort?.run(drawn, order!.shortAges ? SHORT_PASSES : ALL_PASSES);
        } else {
            this.lastFrame = NOTHING;
        }
        this.submission = device.submission;
        this.started = true;
        if (this.nextStep - this.measuredStep >= MEASURE_EVERY || (!this.system.bounds.valid && !this.boxOpen)) {
            this.measure(resources, drawn);
        }
        return drawn;
    }

    /** Takes back the slots whose particles are gone. */
    private makeSlots(resources: Resources): void {
        if (this.program.ring) {
            this.fitRing(resources);
            return;
        }
        this.expireSlots();
        if (this.spawnCount === 0 && this.ledger.live === 0 && this.slots.end > 0) {
            // Dead by now, if not on the GPU: a system that has finished runs no more steps there.
            this.slots.clear();
            this.wipes = true;
        }
    }

    /**
     * Frees the slots of the particles that died by the last step the GPU has run. Those which that
     * step held are drawn until the GPU runs another, which removes them.
     */
    private expireSlots(): void {
        const last = this.committedSteps - 1;
        this.slots.expire(last === this.heldOn ? last - 1 : last);
    }

    /** Leaves in the buffers only particles of this play, as this program keeps them. */
    private takeOver(resources: Resources): void {
        if (this.wipes) {
            this.wipes = false;
            resources.particles.clear();
            resources.instances.clear();
            this.lastFrame = NOTHING;
        }
        if (resources.writtenBy !== this.program.builder) {
            this.translate(resources);
        }
    }

    /**
     * Submits what an earlier call has recorded: writes land before everything recorded since the
     * last submission, so its dispatches would read what this one writes.
     */
    private separate({device}: Resources): void {
        if (this.submission === device.submission) {
            device.flush();
        }
    }

    /** Appends to the upload what spawns share, and returns where their records come. */
    private appendEmitWords(): number {
        this.upload.appendAll(this.emitWords);
        return this.upload.length;
    }

    /** Writes the upload, and the tables if they changed, to their buffers. */
    private send(resources: Resources, tablesChanged: boolean): void {
        const {upload} = this;
        if (tablesChanged) {
            this.writeTables(resources.tables!);
        }
        if (resources.frame.words < upload.length) {
            resources.frame.dispose();
            resources.frame = resources.device.createBuffer(upload.u32.length, 'quarks frame');
            this.bind(resources);
        }
        resources.frame.write(this.uploadViews.of(upload.u32, upload.length));
    }

    private writeHeader(steps: number, spawned: number, recordsAt: number, stepsAt: number, ahead: number): void {
        const {u32, f32} = this.upload;
        u32[HEADER.steps] = steps;
        u32[HEADER.firstStep] = this.committedSteps;
        u32[HEADER.slots] = this.drawnSlots;
        u32[HEADER.spawns] = spawned;
        u32[HEADER.records] = spawned === 0 ? 0 : this.recordCount;
        u32[HEADER.recordsAt] = recordsAt;
        u32[HEADER.stepsAt] = stepsAt;
        f32[HEADER.fraction] = ahead;
    }

    /** One past the highest slot with a particle in it. */
    private get drawnSlots(): number {
        return this.program.ring ? this.ringSlots : this.slots.end;
    }

    /** Slots of the ring that have had a particle. */
    private ringSlots = 0;

    private recordCount = 0;
    /** Where in the upload `emitWords` went. */
    private emitWordsAt = 0;

    /**
     * Gives every queued spawn its slots and writes its records, one for each run of neighbouring
     * slots, at `recordsAt`, right after what spawns share. Returns how many particles they spawn.
     */
    private writeRecords(resources: Resources, recordsAt: number): number {
        this.recordCount = 0;
        this.emitWordsAt = recordsAt - this.emitWords.length;
        if (this.spawnCount === 0) {
            return 0;
        }
        return this.program.ring ? this.writeRingRecords() : this.writeSlotRecords(resources);
    }

    private writeSlotRecords(resources: Resources): number {
        const {slots} = this;
        const words = this.program.builder.recordBlock.size;
        const missing = this.waiting - slots.available;
        // The step the first of those to be drawn dies on.
        const drawnFrom = this.heldOn === this.nextStep - 1 ? this.heldOn : this.nextStep;
        if (missing > 0) {
            this.grow(resources, slots.size + missing);
        }
        let spawned = 0;
        for (let s = 0; s < this.spawnCount; s++) {
            const spawn = this.spawns[s];
            const {count, until} = spawn;
            if (until < drawnFrom) {
                // Dead before the frame is drawn.
                continue;
            }
            let index = spawn.first;
            while (index < count) {
                const slot = slots.take(count - index, until);
                const {taken} = slots;
                if (taken === 0) {
                    this.warnFull(slots.size);
                    this.enterLives(spawn, s * words, index, true);
                    this.system.liveCount = this.live;
                    break;
                }
                this.writeRecord(spawned, slot, spawn, index, s * words, words);
                spawned += taken;
                index += taken;
            }
        }
        return spawned;
    }

    /** The newborns of a ring buffer take its slots in turn, the oldest's once it is full. */
    private writeRingRecords(): number {
        const capacity = this.slots.size;
        const words = this.program.builder.recordBlock.size;
        // Leaves no more than the ring has slots, so that no two are written to one.
        this.strikeReplaced();
        let spawned = 0;
        for (let s = 0; s < this.spawnCount; s++) {
            const spawn = this.spawns[s];
            const {count} = spawn;
            let index = spawn.first;
            while (index < count) {
                const run = Math.min(count - index, capacity - this.ringCursor);
                this.writeRecord(spawned, this.ringCursor, spawn, index, s * words, words);
                spawned += run;
                index += run;
                this.ringSlots = Math.max(this.ringSlots, this.ringCursor + run);
                this.ringCursor = (this.ringCursor + run) % capacity;
            }
        }
        return spawned;
    }

    /**
     * Takes off the queue the newborns that the count of a ring buffer has given up already, replaced
     * by later ones before they were ever drawn.
     */
    private strikeReplaced(): void {
        let replaced = this.waiting - this.ringLive;
        for (let s = 0; s < this.spawnCount && replaced > 0; s++) {
            const spawn = this.spawns[s];
            const struck = Math.min(spawn.count - spawn.first, replaced);
            spawn.first += struck;
            replaced -= struck;
        }
    }

    /**
     * Takes the newborns whose life ended in the queue off it: a ring buffer that starts would hold
     * them for good. What is left of a spawn becomes one for each run of the living, with their
     * numbers in it, and so their rolls, unchanged.
     */
    private strikeDead(): void {
        const {recordWords, nextStep} = this;
        const {size} = this.program.builder.recordBlock;
        const queue = this.spawns.slice(0, this.spawnCount);
        const kept = new WordWriter(1024);
        this.spawns.length = 0;
        this.recordWords = kept;
        queue.forEach((spawn, s) => {
            const record = recordWords.u32.subarray(s * size, (s + 1) * size);
            const low = recordWords.f32[s * size];
            const high = recordWords.f32[s * size + 1];
            const lives = (i: number) =>
                spawn.step + Math.ceil(rolledLife(low, high, spawn.seed, spawn.serial + i)) > nextStep;
            let first = spawn.first;
            for (let i = first; i <= spawn.count; i++) {
                if (i < spawn.count && lives(i)) {
                    continue;
                }
                if (i > first) {
                    this.spawns.push({...spawn, first, count: i});
                    const at = kept.append(size);
                    kept.u32.set(record, at);
                }
                first = i + 1;
            }
        });
        this.spawnCount = this.spawns.length;
    }

    /** Newborns recorded and not dispatched. */
    private get waiting(): number {
        let count = 0;
        for (let s = 0; s < this.spawnCount; s++) {
            count += this.spawns[s].count - this.spawns[s].first;
        }
        return count;
    }

    /** Writes the record of a run of `spawn`, from its particle `index` on, whose parameters start at `from`. */
    private writeRecord(
        first: number,
        slot: number,
        {seed, serial, step, emitAt}: QueuedSpawn,
        index: number,
        from: number,
        words: number
    ): void {
        const {upload, recordWords} = this;
        const at = upload.append(RECORD.size + words);
        const {u32} = upload;
        u32[at + RECORD.first] = first;
        u32[at + RECORD.slot] = slot;
        u32[at + RECORD.seed] = seed;
        u32[at + RECORD.serial] = serial + index;
        u32[at + RECORD.step] = step;
        u32[at + RECORD.index] = index;
        u32[at + RECORD.emitAt] = this.emitWordsAt + emitAt;
        const source = recordWords.u32;
        for (let i = 0; i < words; i++) {
            u32[at + RECORD.size + i] = source[from + i];
        }
        this.recordCount++;
    }

    private warnFull(capacity: number): void {
        if (!this.warnedFull) {
            this.warnedFull = true;
            console.warn(
                `[babylon.quarks] "${this.system.emitter.name}" takes all ${capacity} places that this GPU's buffers ` +
                    `have for its particles; ${
                        this.program.ring
                            ? 'the oldest are replaced sooner than maxParticles says'
                            : 'more are not spawned'
                    }. Request larger limits from the engine, or ${this.program.ring ? 'lower' : 'set'} maxParticles.`
            );
        }
    }

    /**
     * Moves the particles into larger buffers, with room for `needed` of them if the device has it.
     * Twice as large each time, but for a system at its `maxParticles`, which needs little more than
     * that: the slots of those born in a step while the dying still have theirs.
     */
    private grow(resources: Resources, needed: number): void {
        const {maxParticles = Infinity} = this.system;
        const enough = Math.ceil(maxParticles * 1.25);
        const twice = this.slots.size * 2;
        const wanted = Math.max(needed, needed > enough ? twice : Math.min(twice, enough));
        const capacity = Math.min(wanted, this.mostSlots(resources.device));
        if (capacity > this.slots.size) {
            this.resize(resources, capacity, 0, this.slots.end);
            this.slots.grow(capacity);
        }
    }

    /**
     * Makes the ring as large as its particles need, up to the size `maxParticles` has now, and
     * drops the oldest particles in it that the count has given up; it is the count that says how
     * many there are, as on the CPU. A ring below its limit grows before its cursor comes round, so
     * nothing in it is replaced before its time.
     */
    private fitRing(resources: Resources): void {
        const most = this.mostSlots(resources.device);
        if (most < this.system.maxParticles! && this.ringLive >= most) {
            this.warnFull(most);
        }
        if (this.ringLive > most) {
            // Counted before the device was known, or as many as fitted before an edit: also with
            // maxParticles lowered since, which the count follows on the next step only.
            this.system.liveCount = this.ringLive = most;
        }
        const {waiting, ringSlots: held} = this;
        const {size} = this.slots;
        const limit = Math.max(1, Math.min(most, Math.max(this.ringLimit(), this.ringLive)));
        const needed = held + waiting;
        const capacity = Math.min(limit, needed > size ? Math.max(size * 2, needed) : size);
        if (capacity === size && this.ringLive >= Math.min(needed, capacity)) {
            return;
        }
        const kept = Math.min(held, capacity, Math.max(0, this.ringLive - waiting));
        // Oldest first, from the cursor once the ring has wrapped.
        const oldest = held < size ? 0 : this.ringCursor;
        this.resize(resources, capacity, held === 0 ? 0 : (oldest + held - kept) % held, kept);
        this.slots = new SlotAllocator(capacity);
        this.ringSlots = kept;
        this.ringCursor = kept % capacity;
    }

    /**
     * Moves `count` of the particles, from row `first` on, into a buffer for `capacity` of them. The
     * instances are drawn from as they are until the next step writes them; see {@link fitInstances}.
     */
    private resize(resources: Resources, capacity: number, first: number, count: number): void {
        this.copyParticles(resources, capacity, first, count);
        this.bind(resources);
    }

    /** Has an instance for every slot, for a dispatch that writes them all, and a place in their order. */
    private fitInstances(resources: Resources): void {
        const {size} = this.slots;
        const words = size * this.program.instanceWords;
        let replaced = false;
        if (resources.instances.words !== words) {
            this.disposeInstances(resources.instances);
            resources.instances = resources.device.createBuffer(words, 'quarks instances', true);
            replaced = true;
        }
        if (resources.sort?.fit(size)) {
            this.lastDrawn = 0;
            replaced = true;
        }
        if (replaced) {
            this.bind(resources);
        }
    }

    /** Has the particles an earlier program wrote hold what this one's do. */
    private translate(resources: Resources): void {
        const {builder} = this.program;
        if (!builder.sameState(resources.writtenBy)) {
            this.copyParticles(resources, this.slots.size, 0, this.drawnSlots);
            this.bind(resources);
        }
        resources.writtenBy = builder;
    }

    /** Moves `count` particles from row `first` on into a buffer for `capacity` of this program's. */
    private copyParticles(resources: Resources, capacity: number, first: number, count: number): void {
        const {device, particles, copy, writtenBy} = resources;
        const {builder, particleWords, ring} = this.program;
        const newer = device.createBuffer(capacity * particleWords, 'quarks particles');
        if (count > 0) {
            const pairs = builder.stateFrom(writtenBy);
            const words = new Uint32Array(COPY.pairs + pairs.length);
            words[COPY.first] = first;
            words[COPY.count] = count;
            words[COPY.wraps] = ring ? this.ringSlots : count;
            words[COPY.olderWords] = writtenBy.stateWords();
            words[COPY.newerWords] = particleWords;
            words.set(pairs, COPY.pairs);
            const parameters = device.createBuffer(words.length, 'quarks copy');
            parameters.write(words);
            copy.bind('older', particles);
            copy.bind('newer', newer);
            copy.bind('copy', parameters);
            copy.run(count);
            parameters.dispose();
        }
        particles.dispose();
        resources.particles = newer;
        resources.writtenBy = builder;
    }

    private disposeInstances(instances: ComputeBuffer): void {
        this.lastDrawn = 0;
        this.onInstancesGone?.(instances.data);
        instances.dispose();
    }

    /** Whether some table has to go up again before the next dispatch. */
    private staleTables(): boolean {
        const {tables, tableWords} = this.program.builder;
        let stale = !this.tablesReady && tableWords > 0;
        for (let i = 0; i < tables.length; i++) {
            const {source} = tables[i];
            source.refreshTable();
            stale ||= source._tableRevision !== this.tableRevisions[i];
        }
        return stale;
    }

    private writeTables(buffer: ComputeBuffer): void {
        const {tables, staticTables} = this.program.builder;
        if (!this.tablesReady) {
            for (const {words, at} of staticTables) {
                buffer.write(words, at);
            }
        }
        for (let i = 0; i < tables.length; i++) {
            const {source, at, words} = tables[i];
            if (!this.tablesReady || source._tableRevision !== this.tableRevisions[i]) {
                this.tableRevisions[i] = source._tableRevision;
                // A curve with nothing in it has no table and is 0 everywhere.
                buffer.write(source.sampledTable() ?? new Float32Array(words), at);
            }
        }
        this.tablesReady = true;
    }

    /** Whether the first `words` of the upload would have the instances written as they are. */
    private sameFrame(words: number): boolean {
        const {lastFrame} = this;
        const {u32} = this.upload;
        if (lastFrame.length !== words || lastFrame[HEADER.slots] !== u32[HEADER.slots]) {
            return false;
        }
        for (let i = HEADER.fraction; i < words; i++) {
            if (lastFrame[i] !== u32[i]) {
                return false;
            }
        }
        return true;
    }

    private keepFrame(words: number): void {
        if (this.lastFrame.length !== words) {
            this.lastFrame = new Uint32Array(words);
        }
        const {u32} = this.upload;
        for (let i = 0; i < words; i++) {
            this.lastFrame[i] = u32[i];
        }
    }

    /** Has the GPU measure the bounds, and hands them to the system once they are back. */
    private measure({measure, measured, device}: Resources, slots: number): void {
        if (this.measuring) {
            return;
        }
        this.measuring = true;
        const {system, epoch, nextStep: step} = this;
        this.measuredStep = step;
        const words = new Int32Array(MEASURED.words).fill(NOT_MEASURED);
        words[MEASURED.slots] = slots;
        words[MEASURED.particleWords] = this.program.particleWords;
        words[MEASURED.instanceWords] = this.program.instanceWords;
        measured.write(words);
        measure.run(slots);
        this.unseen.fill(-Infinity);
        this.unseenOpen = false;
        // A local-space system's instances have the emitter's scale in their size, unless a mesh.
        const {elements} = system.emitter.matrixWorld;
        const scale =
            system.worldSpace || this.program.layout.some(([kind]) => kind === 'stretch') ? 1 : maxAxisScale(elements);
        const {generation} = device;
        measured.read().then(
            (view) => {
                this.measuring = false;
                if (epoch !== this.epoch || generation !== device.generation) {
                    return;
                }
                const values = new Int32Array(view.buffer, view.byteOffset, MEASURED.words);
                if (values[MEASURED.speedSq] !== NOT_MEASURED) {
                    this.storeBounds(values, scale > 0 ? scale : 1, step);
                }
            },
            () => {
                this.measuring = false;
            }
        );
    }

    /**
     * What the bounds are kept from: the box as {@link MEASURED} has it, the largest size and the
     * square of the fastest speed, as last measured and with every particle spawned since.
     */
    private readonly box = new Float64Array(8);
    /** The same of the particles spawned since the measurement under way was dispatched, which it has not seen. */
    private readonly unseen = new Float64Array(8).fill(-Infinity);
    /**
     * Some particles may start anywhere: custom code put them there, and until they are measured
     * nothing is known of where they are. The system is then as one that was not measured yet, which
     * is never culled.
     */
    private boxOpen = false;
    /** The same of those in {@link unseen}. */
    private unseenOpen = false;

    /** The step the box is from. */
    private boxStep = 0;
    /** How much faster a step the particles got, in units a second, up to the last measurement. */
    private acceleration = 0;
    /** The largest size a particle was spawned at since the system was last empty. */
    private startSize = 0;
    /** The most the behaviors make of a start size over a life, as of the last measurement. */
    private growth = 1;

    /** Extends the bounds by where a spawn starts: it is drawn some frames before it is measured. */
    private coverBirths({matrix, from, overrides, timeRatio, parent, inherit}: SpawnSource): void {
        const {system} = this;
        const {worldSpace, scalingMode, startSize} = system;
        const {elements} = matrix;
        const scale = worldSpace ? maxAxisScale(elements) : 1;
        let reach = shapeReach(system.emitterShape);
        if (scalingMode === 'shape') {
            const {x, y, z} = system.emitter.shapeScale;
            reach *= Math.max(Math.abs(x), Math.abs(y), Math.abs(z));
        }
        if (overrides?.position !== undefined) {
            reach = overrides.position.length() + (overrides.addShapePosition ? reach : 0);
        }
        const given = overrides?.worldPosition;
        reach = given === undefined ? reach * scale : 0;
        const x = given?.x ?? (worldSpace ? elements[12] : 0);
        const y = given?.y ?? (worldSpace ? elements[13] : 0);
        const z = given?.z ?? (worldSpace ? elements[14] : 0);

        let size = overrides?.size ?? 0;
        if (overrides?.size === undefined) {
            if (startSize.type === 'vec3function') {
                const axes = startSize as Vector3Function;
                size = Math.max(largest(axes.x, timeRatio), largest(axes.y, timeRatio), largest(axes.z, timeRatio));
            } else {
                size = largest(startSize as ScalarGenerator, timeRatio);
            }
        }
        if (parent !== undefined && inherit & SubEmitterInheritMask.size) {
            size *= Math.max(Math.abs(parent.size.x), Math.abs(parent.size.y), Math.abs(parent.size.z));
        }
        const sent = overrides?.worldVelocity ?? overrides?.velocity;
        const speed =
            (sent === undefined ? largest(system.startSpeed, timeRatio) : sent.length()) *
            (overrides?.worldVelocity === undefined ? scale : 1);
        this.startSize = Math.max(this.startSize, size * scale);
        if (this.program.builder.opensBounds) {
            this.boxOpen = this.unseenOpen = true;
        }
        for (const box of [this.box, this.unseen]) {
            cover(box, x, y, z, reach);
            if (from !== undefined) {
                cover(box, from.x, from.y, from.z, reach);
            }
            box[MEASURED.size] = Math.max(box[MEASURED.size], size * scale * this.growth);
            box[MEASURED.speedSq] = Math.max(box[MEASURED.speedSq], speed * speed);
        }
        if (system.bounds.valid) {
            this.trackBounds(false);
            // No step has passed.
            system.bounds.age(-1, SIMULATION_STEP);
        }
    }

    private storeBounds(values: Int32Array, scale: number, step: number): void {
        const {box, unseen} = this;
        const measured = Array.from(values.subarray(0, box.length), fromOrdered);
        if (!measured.every(Number.isFinite)) {
            return;
        }
        measured[MEASURED.size] /= scale;
        const gained = Math.sqrt(measured[MEASURED.speedSq]) - Math.sqrt(Math.max(0, box[MEASURED.speedSq]));
        this.acceleration = Math.max(0, gained) / Math.max(1, step - this.boxStep);
        this.boxStep = step;
        for (let i = 0; i < box.length; i++) {
            box[i] = Math.max(measured[i], unseen[i]);
        }
        this.boxOpen = this.unseenOpen;
        // One that is small yet can be at its largest before the next measurement is back.
        this.growth = this.program.builder.growth();
        box[MEASURED.size] = Math.max(box[MEASURED.size], this.startSize * this.growth);
        this.trackBounds(true);
        this.system.bounds.age(this.nextStep - step, SIMULATION_STEP);
    }

    /** Pads the bounds for one step more of motion. */
    private carryBounds(): void {
        if (this.system.bounds.valid) {
            this.trackBounds(false);
        }
    }

    /** How fast the emitter moves its particles, or can send off new ones, on top of their own speed. */
    private emitterSpeed(): number {
        const {worldSpace, behaviors, emitterVelocity, emitter} = this.system;
        let inherited = worldSpace;
        for (let i = 0; i < behaviors.length && !inherited; i++) {
            inherited = behaviors[i].type === 'InheritVelocity';
        }
        if (!inherited) {
            return 0;
        }
        const speed = emitterVelocity.length();
        const scale = worldSpace ? 1 : maxAxisScale(emitter.matrixWorld.elements);
        return scale > 0 ? speed / scale : 0;
    }

    private trackBounds(measured: boolean): void {
        const {system, box} = this;
        const speed =
            SPEED_MARGIN * Math.sqrt(box[MEASURED.speedSq]) +
            this.acceleration * (this.nextStep - this.boxStep) +
            this.emitterSpeed();
        system.bounds.store(
            this.live,
            measured,
            -box[MEASURED.low],
            -box[MEASURED.low + 1],
            -box[MEASURED.low + 2],
            box[MEASURED.high],
            box[MEASURED.high + 1],
            box[MEASURED.high + 2],
            box[MEASURED.size],
            speed * speed,
            system.rendererSettings,
            system.rendererEmitterSettings,
            system.worldSpace,
            SIMULATION_STEP
        );
        if (this.boxOpen) {
            system.bounds.outdate();
        }
    }

    private release(): void {
        const {resources} = this;
        if (resources === undefined) {
            return;
        }
        this.resources = undefined;
        resources.particles.dispose();
        this.disposeInstances(resources.instances);
        resources.sort?.dispose();
        resources.frame.dispose();
        resources.tables?.dispose();
        resources.measured.dispose();
    }

    /** Frees everything on the GPU, for good: {@link poll} makes nothing anew. */
    dispose(): void {
        this.disposed = true;
        this.forgetBounds();
        this.release();
        for (const {source} of this.program.builder.tables) {
            // Sampled for the kernels each frame; a behavior on the CPU may never do so again.
            source.clearTable();
        }
    }
}
