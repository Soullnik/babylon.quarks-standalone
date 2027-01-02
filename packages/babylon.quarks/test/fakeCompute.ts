import {DataBuffer} from '@babylonjs/core/Buffers/dataBuffer';
import type {StorageBuffer} from '@babylonjs/core/Buffers/storageBuffer';
import type {ComputeEffect} from '@babylonjs/core/Compute/computeEffect';
import type {ComputeShader} from '@babylonjs/core/Compute/computeShader';
import type {IComputeContext} from '@babylonjs/core/Compute/IComputeContext';
import type {ComputeBindingList} from '@babylonjs/core/Engines/Extensions/engine.computeShader';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {computeDevice, ComputeDevice, WORKGROUP_SIZE} from '../src/gpu/ComputeDevice';
import {gpuHash, gpuRoll, LIFE_ROLL} from '../src/gpu/gpuRandom';
import {GpuSimulation} from '../src/gpu/GpuSimulation';
import {HEADER, RECORD} from '../src/gpu/ProgramBuilder';
import {
    BLOCK,
    DEAD_KEY,
    DIGITS,
    GATHER_SOURCE,
    HISTOGRAM_SOURCE,
    KEYS_EACH,
    SCAN_SOURCE,
    SCATTER_SOURCE,
} from '../src/gpu/sortKernels';
import {COPY, COPY_SOURCE, MEASURE_SOURCE, MEASURED, NOT_MEASURED} from '../src/gpu/utilityKernels';
import type {ParticleSystem} from '../src/ParticleSystem';

/**
 * A WebGPU engine for tests that run without a GPU: a NullEngine that says it is WebGPU and has
 * Babylon's compute methods, with typed arrays for buffers. Importing this file is enough to have
 * the library load it; the mocks below hand out Babylon's own `ComputeShader` and `StorageBuffer`,
 * which then run on the engine they are given, and keep the real WebGPU engine out.
 *
 * ```ts
 * const engine = new FakeComputeEngine();
 * const scene = new Scene(engine);
 * await loadCompute(engine); // else the first frames find the device still loading
 * const system = new ParticleSystem({scene, simulationTarget: 'gpu', ...});
 * renderer.addSystem(system);
 * renderer.update(1 / 60); // records the dispatches
 * engine.endFrame(); // submits them: only now do the buffers change
 * particlesOf(system); // who is in which slot, how old, until when
 * await engine.gpu.settleReads(); // the bounds come back
 * expect(engine.gpu.problems).toEqual([]);
 * ```
 *
 * What it keeps of WebGPU:
 * - A write (`StorageBuffer.update`) lands at once, before every dispatch not submitted yet;
 *   dispatches, clears and copies are recorded and run in order on `flushFramebuffer` or `endFrame`.
 * - A buffer disposed is destroyed at the end of the frame, and must not be bound after it is
 *   disposed; the bindings of a dispatch must be those the shader declares and reads.
 * - Effects are cached by their source, failed ones too, and only the first shader made of a source
 *   is told of its errors. See {@link FakeGpu.holdsCompiles} and {@link FakeGpu.failing}.
 * - A dispatch that finds no pipeline makes one, and the page waits: {@link FakeGpu.stalls} counts them.
 *   An effect has one from the start unless {@link FakeGpu.holdsPipelines}. One the driver cannot make,
 *   {@link FakeGpu.refusal}, has every submission with it dropped, as {@link FakeGpu.dropped} counts.
 * - What breaks a rule is noted in {@link FakeGpu.problems}, for the test to find empty.
 *
 * The kernels of the simulation are played by TypeScript that reads the same records: a newborn gets
 * its seed, its birth and its life as the shader gives them, and the update ages it, moves it and
 * ends it. The behaviors' own code is not run, and the instances of a `sortMode` stay in the order of
 * their slots, unless a test has {@link FakeGpu.interpret} run the kernels' source instead.
 */
export class FakeComputeEngine extends NullEngine {
    readonly gpu: FakeGpu;
    /** As `WebGPUEngine.currentLimits`; WebGPU's defaults unless given. */
    readonly currentLimits: FakeLimits;
    /** As `WebGPUEngine._device`: another one once a lost device is back. */
    _device = new FakeDevice(this);

    constructor(limits: Partial<FakeLimits> = {}) {
        super();
        this._isWebGPU = true;
        this.getCaps().supportComputeShaders = true;
        this.currentLimits = {
            maxStorageBufferBindingSize: 2 ** 27,
            maxBufferSize: 2 ** 28,
            maxComputeWorkgroupsPerDimension: 65535,
            ...limits,
        };
        this.gpu = new FakeGpu(this);
    }

    createStorageBuffer(bytes: number, flags: number, label = ''): DataBuffer {
        return this.gpu.createBuffer(bytes, flags, label);
    }

    updateStorageBuffer(buffer: DataBuffer, data: ArrayBufferView, byteOffset = 0, byteLength = data.byteLength): void {
        this.gpu.write(buffer as FakeBuffer, data, byteOffset, byteLength);
    }

    clearStorageBuffer(buffer: DataBuffer, byteOffset = 0, byteLength = buffer.capacity - byteOffset): void {
        this.gpu.clear(buffer as FakeBuffer, byteOffset, byteLength);
    }

    readFromStorageBuffer(buffer: DataBuffer, byteOffset = 0, bytes = buffer.capacity): Promise<ArrayBufferView> {
        return this.gpu.read(buffer as FakeBuffer, byteOffset, bytes);
    }

    createComputeContext(): IComputeContext {
        return {clear() {}} as IComputeContext;
    }

    createComputeEffect(
        path: string | {computeSource?: string},
        options: {defines: string; onError: FakeEffect['onError']; onCompiled: FakeEffect['onCompiled']}
    ): ComputeEffect {
        const source = typeof path === 'string' ? path : path.computeSource!;
        return this.gpu.effect(source, options) as unknown as ComputeEffect;
    }

    computeDispatch(
        effect: ComputeEffect,
        _context: IComputeContext,
        bindings: ComputeBindingList,
        x: number,
        y = 1,
        z = 1,
        mapping: Record<string, {group: number; binding: number}> = {}
    ): void {
        this.gpu.dispatch(effect as unknown as FakeEffect, bindings, x * y * z, mapping);
    }

    override flushFramebuffer(): void {
        this.gpu.submit();
    }

    override endFrame(): void {
        this.gpu.submit();
        this.gpu.endFrame();
        super.endFrame();
    }

    override _releaseBuffer(buffer: DataBuffer): boolean {
        if (!(buffer instanceof FakeBuffer)) {
            return super._releaseBuffer(buffer);
        }
        buffer.references--;
        buffer.released = buffer.references === 0;
        return buffer.released;
    }

    /** Babylon compiles its compute effects again on the new device, once the old one is lost. */
    _rebuildComputeEffects(): void {
        this.gpu.recompile();
    }

    /** As the WebGPU engine: the storage buffers of a lost device are made again, empty. */
    protected override _rebuildBuffers(): void {
        super._rebuildBuffers();
        this.gpu.lose();
        this._device = new FakeDevice(this);
        for (const buffer of this._storageBuffers) {
            buffer._rebuild();
        }
    }

    override dispose(): void {
        super.dispose();
        this.gpu.closeReads();
    }
}

/** The little of a `GPUDevice` the library uses. */
class FakeDevice {
    /** Settles in {@link FakeGpu.crash}. */
    readonly lost: Promise<object>;
    /** Has `lost` settle. */
    lose!: () => void;

    constructor(private readonly engine: FakeComputeEngine) {
        this.lost = new Promise((resolve) => {
            this.lose = () => resolve({reason: 'unknown'});
        });
    }

    createComputePipelineAsync(pipeline: {layout: string; compute: FakeStage}): Promise<object> {
        return this.engine.gpu.makePipeline(pipeline);
    }

    pushErrorScope(filter: string): void {
        this.engine.gpu.errorScopes.push({filter, error: null});
    }

    popErrorScope(): Promise<Error | null> {
        return Promise.resolve(this.engine.gpu.errorScopes.pop()!.error);
    }
}

/** The limits of a `GPUDevice` the library reads. */
export interface FakeLimits {
    maxStorageBufferBindingSize: number;
    maxBufferSize: number;
    maxComputeWorkgroupsPerDimension: number;
}

/** `Constants.BUFFER_CREATIONFLAG_READ`: it can be copied out of. */
const READ = 1;
/** `Constants.BUFFER_CREATIONFLAG_WRITE`: it can be written from the CPU. */
const WRITE = 2;
/** `Constants.BUFFER_CREATIONFLAG_VERTEX`: it can be drawn from. */
const VERTEX = 8;

/** A buffer on the {@link FakeGpu}: its contents as of the last submission, and the writes since. */
export class FakeBuffer extends DataBuffer {
    readonly u32: Uint32Array;
    readonly i32: Int32Array;
    readonly f32: Float32Array;
    /** Disposed: no dispatch may be recorded with it, but one recorded before may run. */
    released = false;
    /** Gone from the GPU: a frame has ended since it was disposed, or its device was lost. */
    destroyed = false;

    constructor(
        bytes: number,
        /** The `Constants.BUFFER_CREATIONFLAG_*` it was made with. */
        private readonly flags: number,
        readonly label: string
    ) {
        super();
        this.references = 1;
        this.capacity = bytes;
        this.u32 = new Uint32Array(Math.ceil(bytes / 4));
        this.i32 = new Int32Array(this.u32.buffer);
        this.f32 = new Float32Array(this.u32.buffer);
    }

    get readable(): boolean {
        return (this.flags & READ) !== 0;
    }

    get writable(): boolean {
        return (this.flags & WRITE) !== 0;
    }

    /** Whether it can be drawn from. */
    get vertex(): boolean {
        return (this.flags & VERTEX) !== 0;
    }
}

/** Which of the simulation's kernels a source is; `'other'` for one of a test's own. */
export type FakeKernelKind =
    'emit' | 'update' | 'measure' | 'copy' | 'histogram' | 'scan' | 'scatter' | 'gather' | 'other';

/** The kernels whose source is the same for every system. */
const FIXED: ReadonlyMap<string, FakeKernelKind> = new Map([
    [COPY_SOURCE, 'copy'],
    [MEASURE_SOURCE, 'measure'],
    [HISTOGRAM_SOURCE, 'histogram'],
    [SCAN_SOURCE, 'scan'],
    [SCATTER_SOURCE, 'scatter'],
    [GATHER_SOURCE, 'gather'],
]);

/** What a kernel's source says of its bindings and of how the rows it reads are laid out. */
export class FakeKernel {
    readonly kind: FakeKernelKind;
    /** Binding numbers by name, as declared. */
    readonly bindings: Readonly<Record<string, number>>;
    /** Names declared and never read, which the pipeline's automatic layout leaves out. */
    readonly unread: readonly string[];
    /** Names of the buffers it writes. */
    readonly written: readonly string[];
    /** Word of each field of a particle, for the kernels that have one. */
    readonly fields: Readonly<Record<string, number>>;
    /** Words a particle, a spawn record, a step's parameters and an instance take. */
    readonly particleWords: number;
    readonly recordWords: number;
    readonly stepWords: number;
    readonly instanceWords: number;
    /** Whether an update kernel holds a particle at the end of its life rather than ending it. */
    readonly ring: boolean;
    /** The word of a step's parameters that says whether those that die in it stay for one more; -1 without. */
    readonly heldWord: number;

    constructor(readonly source: string) {
        const bindings: Record<string, number> = {};
        const unread: string[] = [];
        const written: string[] = [];
        for (const [, binding, access, name] of source.matchAll(
            /@group\(0\) @binding\((\d+)\) var<storage, (read|read_write)> (\w+)/g
        )) {
            bindings[name] = Number(binding);
            if (access === 'read_write') {
                written.push(name);
            }
            if (source.match(new RegExp(`\\b${name}\\b`, 'g'))!.length < 2) {
                unread.push(name);
            }
        }
        this.bindings = bindings;
        this.unread = unread;
        this.written = written;
        const struct = /struct Particle \{\n([^}]*)\}/.exec(source);
        this.kind = FIXED.get(source) ?? (struct === null ? 'other' : 'instances' in bindings ? 'update' : 'emit');
        const fields: Record<string, number> = {};
        let words = 0;
        for (const [, name, type] of (struct?.[1] ?? '').matchAll(/(\w+): (\w+),/g)) {
            const size = {f32: 1, u32: 1, vec3f: 3, vec4f: 4}[type]!;
            words = size > 1 ? Math.ceil(words / 4) * 4 : words;
            fields[name] = words;
            words += size;
        }
        this.fields = fields;
        this.particleWords = Math.ceil(words / 4) * 4;
        this.recordWords = this.number(/record \* (\d+)u/);
        this.stepWords = this.number(/\+ k \* (\d+)u/);
        this.instanceWords = this.number(/slot \* (\d+)u/);
        this.ring = this.kind === 'update' && !source.includes('p.life = 0.0;');
        const held = /p\.age >= life \+ \(bitcast<f32>\(frame\[stepAt \+ (\d+)u\]\)\)/.exec(source);
        this.heldWord = held === null ? -1 : Number(held[1]);
    }

    private number(pattern: RegExp): number {
        return Number(pattern.exec(this.source)?.[1] ?? 0);
    }
}

/** What a pipeline is made of; stands in for a `GPUProgrammableStage`. */
export interface FakeStage {
    readonly module: FakeKernel;
}

/** A compiled shader; stands in for Babylon's `ComputeEffect`. */
export class FakeEffect {
    state: 'compiling' | 'ready' | 'failed' = 'compiling';
    /** As Babylon's `WebGPUComputePipelineContext`: a dispatch makes the pipeline that is not there. */
    context: {readonly stage: FakeStage; computePipeline?: object};

    constructor(
        readonly kernel: FakeKernel,
        readonly onError: ((effect: ComputeEffect, errors: string) => void) | null,
        readonly onCompiled: ((effect: ComputeEffect) => void) | null
    ) {
        this.context = {stage: {module: kernel}};
    }

    isReady(): boolean {
        return this.state === 'ready';
    }

    getPipelineContext(): object {
        return this.context;
    }

    /** What the driver was given: Babylon puts a line of its own first. */
    get computeSourceCode(): string {
        return `//#define SHADER_NAME compute:[object Object]\n${this.kernel.source}`;
    }
}

/** A dispatch as it ran. */
export interface FakeDispatch {
    readonly kernel: FakeKernel;
    readonly workgroups: number;
    readonly buffers: Readonly<Record<string, FakeBuffer>>;
    /** For the emit and update kernels, the words that went up for the frame. */
    readonly upload: Uint32Array;
}

/** A particle as the simulation's kernels keep it. */
export interface FakeParticle {
    readonly slot: number;
    /** Its serial number in the play; -1 when nothing the fake spawned has its seed. */
    readonly serial: number;
    readonly seed: number;
    /** The step it was born on. */
    readonly birth: number;
    /** Steps lived, and steps it lives in all. */
    readonly age: number;
    readonly life: number;
}

/** What {@link FakeGpu.newborn} is given: what the shape and the generators would decide on the GPU. */
export interface FakeNewborn {
    readonly slot: number;
    readonly serial: number;
    /** Its place, what it moves by a second, and its size: the origin, at rest and 1 unless set. */
    readonly position: [number, number, number];
    readonly velocity: [number, number, number];
    readonly size: [number, number, number];
}

interface PendingRead {
    readonly bytes: Uint8Array;
    submitted: boolean;
    readonly resolve: (view: ArrayBufferView) => void;
    readonly reject: (reason: Error) => void;
}

/** The device behind a {@link FakeComputeEngine}. */
export class FakeGpu {
    /** What a real device would have refused, or a shader made nonsense of. A test expects none. */
    readonly problems: string[] = [];
    /** Every dispatch that has run, in order. */
    readonly executed: FakeDispatch[] = [];
    /** Every buffer made. */
    readonly buffers: FakeBuffer[] = [];
    /** Submissions so far. */
    submissions = 0;
    /** Effects wait for {@link finishCompiles} instead of being ready at once. */
    holdsCompiles = false;
    /** Whether a kernel does not compile; it fails at the end of the frame, or in {@link finishCompiles}. */
    failing: (kernel: FakeKernel) => boolean = () => false;
    /** What Babylon tells of one that does not. */
    messages: (effect: FakeEffect) => string = ({kernel}) => `error in the ${kernel.kind} kernel`;
    /** Effects compile without a pipeline, and one asked for waits for {@link finishPipelines}. */
    holdsPipelines = false;
    /** Every pipeline that was asked for ahead of a dispatch, by the kernel it is of. */
    readonly pipelines: FakeKernel[] = [];
    /** Dispatches that found no pipeline and had to make it, with the page waiting. */
    stalls = 0;
    /** What the driver has against every pipeline it is to make within a dispatch, and its `GPUErrorFilter`. */
    refusal: {readonly error: Error; readonly filter: string} | undefined;
    /** Submissions the GPU dropped, with everything in them, as a pipeline among them was not valid. */
    dropped = 0;
    /** The error scopes that are open, the innermost last. */
    readonly errorScopes: Array<{readonly filter: string; error: Error | null}> = [];
    /** Places a particle the emit kernel writes. */
    newborn: (particle: FakeNewborn) => void = () => {};
    /** Runs a kernel of a test's own, one {@link FakeKernelKind} calls `'other'`. */
    runOther: (dispatch: FakeDispatch) => void = () => {};
    /** Runs every kernel in place of the TypeScript here, when set: `runSource` of gpuTestUtils does. */
    interpret?: (dispatch: FakeDispatch) => void;

    private readonly effects = new Map<string, FakeEffect>();
    private making: Array<(error?: Error) => void> = [];
    private recorded: Array<() => void> = [];
    /** Whether something recorded since the last submission has ended the render pass Babylon keeps open. */
    private outsidePass = false;
    /** The pipelines that are not valid, and whether one was used since the last submission. */
    private readonly invalid = new WeakSet<object>();
    private spoilt = false;
    private reads: PendingRead[] = [];
    /** Serial numbers by the seed the emit kernel made of them. */
    private readonly serials = new Map<number, number>();
    /** Slots of living particles the emit kernel wrote over: only the update kernel can tell a ring buffer. */
    private readonly replaced = new Map<FakeBuffer, number[]>();

    constructor(private readonly engine: FakeComputeEngine) {}

    /** Buffers neither disposed nor lost. */
    get liveBuffers(): FakeBuffer[] {
        return this.buffers.filter((buffer) => !buffer.released && !buffer.destroyed);
    }

    /** The dispatches of one kind of kernel. */
    ran(kind: FakeKernelKind): FakeDispatch[] {
        return this.executed.filter((dispatch) => dispatch.kernel.kind === kind);
    }

    /** Commands recorded and not submitted. */
    get pendingCommands(): number {
        return this.recorded.length;
    }

    /** Reads submitted and not settled. */
    get pendingReads(): number {
        return this.reads.filter((read) => read.submitted).length;
    }

    /** Has the reads submitted so far arrive, or fail with `error`, and waits for who asked for them. */
    async settleReads(error?: Error): Promise<void> {
        const arrived = this.reads.filter((read) => read.submitted);
        this.reads = this.reads.filter((read) => !read.submitted);
        for (const read of arrived) {
            if (error === undefined) {
                read.resolve(read.bytes);
            } else {
                read.reject(error);
            }
        }
        await settled();
    }

    /** Has every effect compile again. @internal */
    recompile(): void {
        for (const effect of this.effects.values()) {
            effect.state = 'compiling';
            effect.context = {stage: effect.context.stage};
        }
    }

    /** Ends every compilation under way, with an error for a {@link failing} kernel. */
    finishCompiles(): void {
        for (const effect of this.effects.values()) {
            if (effect.state === 'compiling') {
                this.finish(effect);
            }
        }
    }

    private finish(effect: FakeEffect): void {
        effect.state = this.failing(effect.kernel) ? 'failed' : 'ready';
        if (effect.state === 'failed') {
            effect.onError?.(effect as unknown as ComputeEffect, this.messages(effect));
            return;
        }
        if (!this.holdsPipelines) {
            effect.context.computePipeline = {};
        }
        effect.onCompiled?.(effect as unknown as ComputeEffect);
    }

    /** Has the pipelines asked for so far made, or fail with `error`, and waits for who asked for them. */
    async finishPipelines(error?: Error): Promise<void> {
        for (const done of this.making.splice(0)) {
            done(error);
        }
        await settled();
    }

    /** The process behind the device ends: it is known to be lost, then what it was making fails. */
    async crash(): Promise<void> {
        this.engine._device.lose();
        await this.finishPipelines(new Error('A valid external Instance reference no longer exists.'));
    }

    // What the engine calls.

    /** @internal */
    effect(source: string, {onError, onCompiled}: Pick<FakeEffect, 'onError' | 'onCompiled'>): FakeEffect {
        let effect = this.effects.get(source);
        if (effect === undefined) {
            effect = new FakeEffect(new FakeKernel(source), onError, onCompiled);
            this.effects.set(source, effect);
            if (!this.holdsCompiles && !this.failing(effect.kernel)) {
                this.finish(effect);
            }
        } else if (effect.isReady()) {
            onCompiled?.(effect as unknown as ComputeEffect);
        }
        return effect;
    }

    /** @internal */
    makePipeline({layout, compute}: {layout: string; compute: FakeStage}): Promise<object> {
        if (layout !== 'auto') {
            this.problems.push(`${compute.module.kind}: a pipeline of another layout than Babylon's`);
        }
        this.pipelines.push(compute.module);
        return new Promise((resolve, reject) => {
            this.making.push((error) => (error === undefined ? resolve({}) : reject(error)));
        });
    }

    /** @internal */
    createBuffer(bytes: number, flags: number, label: string): FakeBuffer {
        const {maxBufferSize} = this.engine.currentLimits;
        if (!(bytes > 0 && bytes <= maxBufferSize && bytes % 4 === 0)) {
            this.problems.push(`${label}: a buffer of ${bytes} bytes`);
        }
        const buffer = new FakeBuffer(Math.max(4, bytes), flags, label);
        this.buffers.push(buffer);
        return buffer;
    }

    /** @internal */
    write(buffer: FakeBuffer, data: ArrayBufferView, at: number, bytes: number): void {
        if (buffer.destroyed || at % 4 !== 0 || bytes % 4 !== 0 || at + bytes > buffer.capacity) {
            this.problems.push(`${buffer.label}: a write of ${bytes} bytes at ${at} of ${buffer.capacity}`);
            return;
        }
        if (!buffer.writable) {
            this.problems.push(`${buffer.label}: written, and not made for it`);
        }
        new Uint8Array(buffer.u32.buffer).set(new Uint8Array(data.buffer, data.byteOffset, bytes), at);
    }

    /** @internal */
    clear(buffer: FakeBuffer, at: number, bytes: number): void {
        if (!buffer.writable) {
            this.problems.push(`${buffer.label}: cleared, and not made for it`);
        }
        this.outsidePass = true;
        this.record([buffer], () => buffer.u32.fill(0, at / 4, (at + bytes) / 4));
    }

    /** @internal */
    read(buffer: FakeBuffer, at: number, bytes: number): Promise<ArrayBufferView> {
        if (!buffer.readable) {
            this.problems.push(`${buffer.label}: read, and not made for it`);
        }
        if (!this.outsidePass) {
            // Babylon copies without ending the pass, and the whole frame is refused.
            this.problems.push(`${buffer.label}: read within a render pass`);
        }
        return new Promise((resolve, reject) => {
            const read: PendingRead = {bytes: new Uint8Array(bytes), submitted: false, resolve, reject};
            this.reads.push(read);
            this.record([buffer], () => {
                read.bytes.set(new Uint8Array(buffer.u32.buffer, at, bytes));
                read.submitted = true;
            });
        });
    }

    /** @internal */
    dispatch(
        effect: FakeEffect,
        bindings: ComputeBindingList,
        workgroups: number,
        mapping: Record<string, {group: number; binding: number}>
    ): void {
        const {kernel} = effect;
        const {kind} = kernel;
        const {maxComputeWorkgroupsPerDimension: most, maxStorageBufferBindingSize: widest} = this.engine.currentLimits;
        if (!effect.isReady()) {
            this.problems.push(`${kind}: dispatched while ${effect.state}`);
        }
        if (effect.context.computePipeline === undefined) {
            effect.context.computePipeline = {};
            this.stalls++;
            const {refusal} = this;
            if (refusal !== undefined) {
                this.invalid.add(effect.context.computePipeline);
                const scope = this.errorScopes.filter(({filter}) => filter === refusal.filter).pop();
                if (scope !== undefined) {
                    scope.error ??= refusal.error;
                }
            }
        }
        this.spoilt ||= this.invalid.has(effect.context.computePipeline);
        if (!(workgroups > 0 && workgroups <= most)) {
            this.problems.push(`${kind}: ${workgroups} workgroups`);
        }
        for (const name of kernel.unread) {
            this.problems.push(`${kind}: '${name}' is declared and not read`);
        }
        const buffers: Record<string, FakeBuffer> = {};
        for (const name of new Set([...Object.keys(kernel.bindings), ...Object.keys(bindings)])) {
            const buffer = bindings[name]?.object as unknown as FakeBuffer | undefined;
            if (buffer === undefined || mapping[name]?.binding !== kernel.bindings[name]) {
                this.problems.push(`${kind}: '${name}' is not bound as the shader declares it`);
                return;
            }
            if (buffer.capacity > widest) {
                this.problems.push(`${kind}: '${name}' binds ${buffer.capacity} bytes`);
            }
            if (kernel.written.includes(name) && Object.values(buffers).includes(buffer)) {
                this.problems.push(`${kind}: '${name}' is written and bound twice`);
            }
            buffers[name] = buffer;
        }
        this.outsidePass = true;
        this.record(Object.values(buffers), () => {
            const upload = kind === 'emit' || kind === 'update' ? buffers.frame.u32.slice() : new Uint32Array(0);
            const dispatch = {kernel, workgroups, buffers, upload};
            this.executed.push(dispatch);
            this.run(dispatch);
        });
    }

    private record(uses: FakeBuffer[], command: () => void): void {
        for (const buffer of uses) {
            if (buffer.released || buffer.destroyed) {
                this.problems.push(`${buffer.label}: used after it was disposed`);
            }
        }
        this.recorded.push(() => {
            for (const buffer of uses) {
                if (buffer.destroyed) {
                    this.problems.push(`${buffer.label}: destroyed before a command that uses it ran`);
                }
            }
            command();
        });
    }

    /** @internal */
    submit(): void {
        this.submissions++;
        this.outsidePass = false;
        const commands = this.recorded;
        this.recorded = [];
        if (this.spoilt) {
            this.spoilt = false;
            this.dropped++;
            return;
        }
        for (const command of commands) {
            command();
        }
    }

    /** @internal */
    endFrame(): void {
        for (const buffer of this.buffers) {
            buffer.destroyed ||= buffer.released;
        }
        if (!this.holdsCompiles) {
            this.finishCompiles();
        }
    }

    /** The device is lost, with everything on it. @internal */
    lose(): void {
        this.recorded = [];
        for (const buffer of this.buffers) {
            buffer.destroyed = true;
        }
        for (const {reject} of this.reads.splice(0)) {
            reject(new Error('the device was lost'));
        }
    }

    /** Babylon settles what is still being read with nothing once the engine is disposed. @internal */
    closeReads(): void {
        for (const {resolve} of this.reads.splice(0)) {
            resolve(new Uint8Array());
        }
    }

    // The kernels.

    private run(dispatch: FakeDispatch): void {
        if (this.interpret !== undefined) {
            this.interpret(dispatch);
            return;
        }
        switch (dispatch.kernel.kind) {
            case 'emit':
                this.runEmit(dispatch);
                break;
            case 'update':
                this.runUpdate(dispatch);
                break;
            case 'measure':
                this.runMeasure(dispatch);
                break;
            case 'copy':
                this.runCopy(dispatch);
                break;
            case 'histogram':
            case 'scan':
            case 'scatter':
                this.checkSort(dispatch);
                break;
            case 'gather':
                this.runGather(dispatch);
                break;
            default:
                this.runOther(dispatch);
        }
    }

    /** Invocations of a dispatch that find something to do of `items`: too few is a mistake of the caller. */
    private invocations({kernel, workgroups}: FakeDispatch, items: number): number {
        const most = workgroups * WORKGROUP_SIZE;
        if (most < items) {
            this.problems.push(`${kernel.kind}: ${workgroups} workgroups for ${items} items`);
        }
        return Math.min(most, items);
    }

    /** Writes the newborns, as `emitSource` does up to what the behaviors and the shape add. */
    private runEmit(dispatch: FakeDispatch): void {
        const {kernel, buffers} = dispatch;
        const {particles, frame} = buffers;
        const {fields, particleWords, recordWords} = kernel;
        const head = frame.u32;
        const records = head[HEADER.records];
        const recordsAt = head[HEADER.recordsAt];
        if (recordsAt + records * recordWords > head[HEADER.stepsAt]) {
            this.problems.push(`emit: ${records} records run into the steps`);
        }
        const written = new Set<number>();
        const replaced: number[] = [];
        this.replaced.set(particles, replaced);
        let record = 0;
        for (let id = 0; id < this.invocations(dispatch, head[HEADER.spawns]); id++) {
            while (record + 1 < records && head[recordsAt + (record + 1) * recordWords + RECORD.first] <= id) {
                record++;
            }
            const recordAt = recordsAt + record * recordWords;
            const nth = id - head[recordAt + RECORD.first];
            const slot = head[recordAt + RECORD.slot] + nth;
            const serial = (head[recordAt + RECORD.serial] + nth) >>> 0;
            const at = slot * particleWords;
            if (at + particleWords > particles.u32.length) {
                this.problems.push(`emit: slot ${slot} is past the end of the particles`);
                continue;
            }
            if (written.has(slot)) {
                this.problems.push(`emit: two newborns in slot ${slot}`);
            }
            written.add(slot);
            if (particles.f32[at + fields.life] > 0) {
                replaced.push(slot);
            }
            const seed = gpuHash(head[recordAt + RECORD.seed], serial);
            this.serials.set(seed, serial);
            // The first parameters of a record are the ends of the life; see `startLife`.
            const low = frame.f32[recordAt + RECORD.size];
            const high = frame.f32[recordAt + RECORD.size + 1];
            const roll = Math.fround(Math.fround(high - low) * gpuRoll(seed, LIFE_ROLL));
            const row: FakeNewborn = {slot, serial, position: [0, 0, 0], velocity: [0, 0, 0], size: [1, 1, 1]};
            this.newborn(row);
            particles.u32.fill(0, at, at + particleWords);
            particles.f32.set(row.position, at + fields.position);
            particles.f32.set(row.position, at + fields.previousPosition);
            particles.f32.set(row.velocity, at + fields.velocity);
            particles.f32.set(row.size, at + fields.startSize);
            particles.f32[at + fields.life] = Math.max(low + roll, 0.001);
            particles.u32[at + fields.seed] = seed;
            particles.u32[at + fields.birth] = head[recordAt + RECORD.step];
        }
    }

    /** Ages, moves and ends the particles and draws them, as `updateSource` does but for the behaviors. */
    private runUpdate(dispatch: FakeDispatch): void {
        const {kernel, buffers} = dispatch;
        const {particles, frame, instances, pairs} = buffers;
        const {fields, particleWords, instanceWords, stepWords, ring, heldWord} = kernel;
        const {f32, u32} = particles;
        const head = frame.u32;
        const steps = head[HEADER.steps];
        const slots = head[HEADER.slots];
        const firstStep = head[HEADER.firstStep];
        const ahead = frame.f32[HEADER.fraction];
        if (head[HEADER.stepsAt] + steps * stepWords > head.length) {
            this.problems.push(`update: ${steps} steps run past the end of the upload`);
        }
        if (slots * particleWords > u32.length || slots * instanceWords > instances.u32.length) {
            this.problems.push(`update: ${slots} slots run past the end of the buffers`);
        }
        if (pairs !== undefined && slots * 2 > pairs.u32.length) {
            this.problems.push(`update: ${slots} slots run past the end of the pairs`);
        }
        if (!ring) {
            for (const slot of this.replaced.get(particles) ?? []) {
                this.problems.push(`emit: slot ${slot} was given away while its particle lives`);
            }
        }
        this.replaced.delete(particles);
        for (let slot = 0; slot < this.invocations(dispatch, slots); slot++) {
            const at = slot * particleWords;
            const life = f32[at + fields.life];
            pairs?.u32.set([DEAD_KEY, slot], slot * 2);
            if (!(life > 0)) {
                continue;
            }
            for (let k = Math.max(0, u32[at + fields.birth] - firstStep); k < steps; k++) {
                const held = f32[at + fields.age] >= life;
                for (let axis = 0; axis < 3; axis++) {
                    f32[at + fields.previousPosition + axis] = f32[at + fields.position + axis];
                    if (!held) {
                        f32[at + fields.position + axis] += f32[at + fields.velocity + axis] / 60;
                    }
                }
                f32[at + fields.age] = ring ? Math.min(f32[at + fields.age] + 1, life) : f32[at + fields.age] + 1;
                const stays = heldWord < 0 ? 0 : frame.f32[head[HEADER.stepsAt] + k * stepWords + heldWord];
                if (!ring && f32[at + fields.age] >= life + stays) {
                    f32[at + fields.life] = 0;
                    break;
                }
            }
            const drawnAt = slot * instanceWords;
            instances.u32.fill(0, drawnAt, drawnAt + instanceWords);
            if (f32[at + fields.life] > 0) {
                pairs?.u32.set([0, slot], slot * 2);
                for (let axis = 0; axis < 3; axis++) {
                    const place = f32[at + fields.position + axis];
                    const moved = place - f32[at + fields.previousPosition + axis];
                    instances.f32[drawnAt + axis] = place + moved * ahead;
                    instances.f32[drawnAt + 3 + axis] = f32[at + fields.startSize + axis];
                }
            }
        }
    }

    /** `MEASURE_SOURCE`, line by line. */
    private runMeasure(dispatch: FakeDispatch): void {
        const {particles, instances, measured} = dispatch.buffers;
        const {i32} = measured;
        const slots = i32[MEASURED.slots];
        const best = (word: number, value: number) => {
            i32[word] = Math.max(i32[word], ordered(value));
        };
        for (let slot = 0; slot < this.invocations(dispatch, slots); slot++) {
            const at = slot * i32[MEASURED.particleWords];
            if (!(particles.f32[at + 7] > 0)) {
                continue;
            }
            const row = particles.f32.subarray(at, at + 12);
            const sizeAt = slot * i32[MEASURED.instanceWords] + 3;
            let speedSq = 0;
            let movedSq = 0;
            for (let axis = 0; axis < 3; axis++) {
                best(MEASURED.low + axis, -row[axis]);
                best(MEASURED.high + axis, row[axis]);
                best(MEASURED.size, Math.abs(instances.f32[sizeAt + axis]));
                speedSq += row[4 + axis] ** 2;
                movedSq += ((row[axis] - row[8 + axis]) * 60) ** 2;
            }
            best(MEASURED.speedSq, Math.max(speedSq, movedSq));
        }
    }

    /** `COPY_SOURCE`, line by line. */
    private runCopy(dispatch: FakeDispatch): void {
        const {older, newer, copy} = dispatch.buffers;
        const [first, count, wraps, olderWords, words] = copy.u32;
        const pairs = copy.u32.subarray(COPY.pairs);
        for (let id = 0; id < this.invocations(dispatch, count); id++) {
            const from = ((first + id) % wraps) * olderWords;
            if (from + olderWords > older.u32.length || (id + 1) * words > newer.u32.length) {
                this.problems.push(`copy: row ${id} is past the end of a buffer`);
                return;
            }
            for (let i = 0; i < words; i++) {
                const [source, value] = pairs.subarray(i * 2);
                newer.u32[id * words + i] = source < olderWords ? older.u32[from + source] : value;
            }
        }
    }

    /** Whether a pass of the sort has room and workgroups for what it does; the pairs stay as they are. */
    private checkSort(dispatch: FakeDispatch): void {
        const {kind} = dispatch.kernel;
        const {older, newer, counts, sums, frame, digit} = dispatch.buffers;
        const count = frame.u32[HEADER.slots];
        const blocks = Math.ceil(count / BLOCK);
        const section = Math.ceil(blocks / WORKGROUP_SIZE);
        this.invocations(dispatch, kind === 'scan' ? blocks : Math.ceil(count / KEYS_EACH));
        const needed: Array<[FakeBuffer | undefined, number]> = [
            [older, count * 2],
            [newer, count * 2],
            [counts, blocks * DIGITS],
            [sums, (digit.u32[0] / 4 + 1) * section],
        ];
        for (const [buffer, words] of needed) {
            if (buffer !== undefined && buffer.u32.length < words) {
                this.problems.push(`${kind}: ${words} words of '${buffer.label}', which has ${buffer.u32.length}`);
            }
        }
    }

    /** `GATHER_SOURCE`, line by line. */
    private runGather(dispatch: FakeDispatch): void {
        const {pairs, instances, sorted, frame, stride} = dispatch.buffers;
        const [words] = stride.u32;
        for (let id = 0; id < this.invocations(dispatch, frame.u32[HEADER.slots]); id++) {
            const row = pairs.u32[id * 2 + 1] * words;
            if (row + words > instances.u32.length || (id + 1) * words > sorted.u32.length) {
                this.problems.push(`gather: row ${id} is past the end of a buffer`);
                return;
            }
            sorted.u32.set(instances.u32.subarray(row, row + words), id * words);
        }
    }

    /** The particles in the first `slots` slots of `buffer`, whose kernel is `kernel`. */
    particlesIn(buffer: FakeBuffer, {fields, particleWords}: FakeKernel, slots: number): FakeParticle[] {
        const found: FakeParticle[] = [];
        for (let slot = 0; slot < slots; slot++) {
            const at = slot * particleWords;
            const life = buffer.f32[at + fields.life];
            if (life > 0) {
                const seed = buffer.u32[at + fields.seed];
                const birth = buffer.u32[at + fields.birth];
                const age = buffer.f32[at + fields.age];
                found.push({slot, serial: this.serials.get(seed) ?? -1, seed, birth, age, life});
            }
        }
        return found;
    }
}

const word = new Int32Array(1);
const float = new Float32Array(word.buffer);

/** `ordered` of the measuring kernel: the integer that has a float's place in their order. */
export function ordered(value: number): number {
    float[0] = value;
    return Number.isNaN(value) ? NOT_MEASURED : word[0] ^ ((word[0] >> 31) & 0x7fffffff);
}

/** Lets every promise that is due run its handlers. */
export async function settled(): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
}

/** Waits for Babylon's compute classes to load, as an application does by drawing a few frames. */
export async function loadCompute(engine: FakeComputeEngine): Promise<ComputeDevice> {
    computeDevice(engine);
    await settled();
    const device = computeDevice(engine);
    if (!(device instanceof ComputeDevice)) {
        throw new Error(`the compute device is ${device}`);
    }
    return device;
}

function simulationOf(of: ParticleSystem | GpuSimulation): GpuSimulation | undefined {
    return of instanceof GpuSimulation ? of : of._simulation.simulation;
}

function gpuOf(simulation: GpuSimulation): FakeGpu {
    return (simulation['system'].emitter.getScene().getEngine() as FakeComputeEngine).gpu;
}

/** The instances of a simulation in the order of its slots, as its update kernel writes them. */
function slotsOf(simulation: GpuSimulation | undefined): DataBuffer | undefined {
    return simulation?.['resources']?.instances.data;
}

/** The buffer a system is drawn from: that of the sorted instances, for one with a `sortMode`. */
export function drawnFrom(of: ParticleSystem | GpuSimulation): FakeBuffer {
    return simulationOf(of)!.instances as FakeBuffer;
}

/** The dispatches of the update kernel that wrote the instances a system has now, the last one last. */
export function updatesOf(of: ParticleSystem | GpuSimulation): FakeDispatch[] {
    const simulation = simulationOf(of);
    const instances = slotsOf(simulation);
    if (instances === undefined) {
        return [];
    }
    return gpuOf(simulation!)
        .ran('update')
        .filter(({buffers}) => buffers.instances === instances);
}

/**
 * The living particles of a system simulated on the GPU, in slot order, as the last submission left
 * them: those of the slots it draws, so none of a system that was cleared.
 */
export function particlesOf(of: ParticleSystem | GpuSimulation): FakeParticle[] {
    const simulation = simulationOf(of);
    const instances = slotsOf(simulation);
    if (instances === undefined) {
        return [];
    }
    const gpu = gpuOf(simulation!);
    for (let i = gpu.executed.length - 1; i >= 0; i--) {
        const {buffers, kernel, upload} = gpu.executed[i];
        if (kernel.kind === 'update' && buffers.instances === instances) {
            const slots = Math.min(upload[HEADER.slots], simulation!['drawnSlots']);
            return gpu.particlesIn(buffers.particles, kernel, slots);
        }
    }
    return [];
}

/** What the mocked modules of Babylon hand out; tests of the loading change it, and put it back. */
export const computeModules: {
    /** As a script build of Babylon without compute shaders. */
    absent: boolean;
    /** The modules do not load, as when the network fails. */
    broken: boolean;
    /** Times they were asked for. */
    loads: number;
} = {absent: false, broken: false, loads: 0};

jest.mock('@babylonjs/core/Compute/computeShader', () => ({
    __esModule: true,
    get ComputeShader(): typeof ComputeShader | undefined {
        computeModules.loads++;
        if (computeModules.broken) {
            throw new Error('the module could not be loaded');
        }
        return computeModules.absent
            ? undefined
            : jest.requireActual<{ComputeShader: typeof ComputeShader}>('@babylonjs/core/Compute/computeShader')
                  .ComputeShader;
    },
}));

jest.mock('@babylonjs/core/Buffers/storageBuffer', () => ({
    __esModule: true,
    get StorageBuffer(): typeof StorageBuffer | undefined {
        return computeModules.absent
            ? undefined
            : jest.requireActual<{StorageBuffer: typeof StorageBuffer}>('@babylonjs/core/Buffers/storageBuffer')
                  .StorageBuffer;
    },
}));

// Only adds methods to Babylon's WebGPU engine, which it would load for that.
jest.mock('@babylonjs/core/Engines/WebGPU/Extensions/engine.computeShader', () => ({__esModule: true}));
