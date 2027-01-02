import type {DataBuffer} from '@babylonjs/core/Buffers/dataBuffer';
import type {StorageBuffer} from '@babylonjs/core/Buffers/storageBuffer';
import type {ComputeEffect} from '@babylonjs/core/Compute/computeEffect';
import type {ComputeShader} from '@babylonjs/core/Compute/computeShader';
import type {AbstractEngine} from '@babylonjs/core/Engines/abstractEngine';
import type {WebGPUEngine} from '@babylonjs/core/Engines/webgpuEngine';

/** Invocations a workgroup of every kernel runs. @internal */
export const WORKGROUP_SIZE = 64;

/** Babylon's compute classes, loaded once a system asks for the GPU; see {@link computeDevice}. */
interface ComputeModules {
    readonly ComputeShader: typeof ComputeShader;
    readonly StorageBuffer: typeof StorageBuffer;
}

/** Whether a kernel can be dispatched. @internal */
export type KernelState = 'compiling' | 'ready' | 'failed';

/** Why a source did not compile. @internal */
export interface CompileError {
    /** What the compiler says. */
    readonly message: string;
    /** The source as it was compiled, up to the line that is about and with it. */
    readonly upTo: string;
}

/** The first error among the messages of `ComputeEffect.getCompilationError`, and its line. */
const ERROR = /^Line (\d+),(?: \w+ \d+,)* error: (.*)$/m;

/** What Babylon makes the pipeline of a compute effect of, and where it looks for one at a dispatch. */
interface PipelineContext {
    readonly stage: GPUProgrammableStage;
    computePipeline?: GPUComputePipeline;
}

/** Reads and writes from the CPU, and copies between buffers; `Constants.BUFFER_CREATIONFLAG_READWRITE`. */
const READ_WRITE = 3;
/** Bound as a vertex buffer too; `Constants.BUFFER_CREATIONFLAG_VERTEX`. */
const VERTEX = 8;

/** A buffer the kernels read and write. @internal */
export class ComputeBuffer {
    private readonly storage: StorageBuffer;

    /** @param words - Its size, in words of 4 bytes; it starts out zeroed. */
    constructor(
        modules: ComputeModules,
        engine: AbstractEngine,
        readonly words: number,
        vertex: boolean,
        label: string
    ) {
        this.storage = new modules.StorageBuffer(
            engine as WebGPUEngine,
            words * 4,
            vertex ? READ_WRITE | VERTEX : READ_WRITE,
            label
        );
    }

    /** The buffer as Babylon binds it. */
    get data(): DataBuffer {
        return this.storage.getBuffer();
    }

    /** Writes `words` from word `at` on: seen by every dispatch of the submission being recorded. */
    write(words: Float32Array | Uint32Array | Int32Array, at = 0): void {
        this.storage.update(words, at * 4, words.byteLength);
    }

    /** Zeroes the buffer, in order with the dispatches. */
    clear(): void {
        this.storage.clear();
    }

    /** Copies the buffer out as it is after the dispatches recorded so far; settles frames later. */
    async read(): Promise<ArrayBufferView> {
        return this.storage.read(0, this.words * 4);
    }

    dispose(): void {
        this.storage.dispose();
    }
}

/** The compute shaders of an engine by their source, which Babylon compiles once however many are made of it. */
class ComputePrograms {
    /** What became of each source: Babylon keeps the effect, a failed one too, and tells only the first shader. */
    private readonly outcomes = new Map<string, ComputeEffect | 'failed'>();
    /** What the compiler says of those that failed, if that can be told. */
    private readonly errors = new Map<string, CompileError>();
    /** How far the pipelines are, by where they go. */
    private readonly pipelines = new WeakMap<PipelineContext, KernelState>();

    constructor(private readonly engine: AbstractEngine) {}

    settle(source: string, outcome: ComputeEffect | 'failed'): void {
        this.outcomes.set(source, outcome);
    }

    /** Notes that `source` did not compile, and the first of the `messages` of its `effect`. */
    fail(source: string, effect: ComputeEffect, messages: string): void {
        this.settle(source, 'failed');
        const [, line, message] = ERROR.exec(messages) ?? [];
        if (message !== undefined) {
            const upTo = effect.computeSourceCode.split('\n', Number(line)).join('\n');
            this.errors.set(source, {message, upTo});
        }
    }

    errorOf(source: string): CompileError | undefined {
        return this.errors.get(source);
    }

    failed(source: string): boolean {
        return this.outcomes.get(source) === 'failed';
    }

    /**
     * How far the pipeline of a source that has compiled is, undefined for one that nobody has asked
     * for. One out of reach counts as ready: another copy of the library had Babylon compile the
     * same source, or this Babylon keeps its pipelines elsewhere, and makes them itself.
     */
    pipeline(source: string): KernelState | undefined {
        const context = this.contextOf(source);
        return context === undefined ? 'ready' : (this.pipelines.get(context) ?? (context.computePipeline && 'ready'));
    }

    /**
     * Has the driver make the pipeline of a source that has compiled. Babylon does so within the
     * first dispatch, and the page stands still until it is done, for a few tenths of a second with
     * a large kernel. Here it is made off that thread and put where the dispatch looks for it.
     */
    makePipeline(source: string): void {
        const context = this.contextOf(source)!;
        const pipeline = this.device.createComputePipelineAsync({layout: 'auto', compute: context.stage});
        this.follow(
            context,
            pipeline.then((made) => {
                context.computePipeline ??= made;
            })
        );
    }

    /**
     * Dispatches `shader`, made of `source`, and learns whether the driver could make its pipeline if
     * Babylon has it do so for that. Babylon goes on with one that is not valid, and the GPU then
     * drops all that is submitted with it: every frame, the scene's own meshes too.
     */
    dispatchFirst(source: string, shader: ComputeShader, groups: number): void {
        if (this.pipeline(source) !== undefined) {
            shader.dispatch(groups, 1, 1);
            return;
        }
        const {device} = this;
        device.pushErrorScope('internal');
        device.pushErrorScope('validation');
        shader.dispatch(groups, 1, 1);
        const errors = Promise.all([device.popErrorScope(), device.popErrorScope()]);
        this.follow(
            this.contextOf(source)!,
            errors.then(([invalid, internal]) => {
                if (invalid ?? internal) {
                    throw invalid ?? internal;
                }
            })
        );
    }

    private get device(): GPUDevice {
        return (this.engine as WebGPUEngine)._device;
    }

    private contextOf(source: string): PipelineContext | undefined {
        const effect = this.outcomes.get(source) as ComputeEffect | undefined;
        const context = effect?.getPipelineContext() as Partial<PipelineContext> | null | undefined;
        return context?.stage ? (context as PipelineContext) : undefined;
    }

    /** Takes the pipeline that goes to `context` for one that can run once `made` resolves. */
    private follow(context: PipelineContext, made: Promise<void>): void {
        const {pipelines, device} = this;
        pipelines.set(context, 'compiling');
        made.then(
            () => pipelines.set(context, 'ready'),
            async (error: unknown) => {
                if (await Promise.race([device.lost, undefined])) {
                    // What a device was making goes with it. The one that comes back is asked anew.
                    return;
                }
                pipelines.set(context, 'failed');
                console.warn('[babylon.quarks] A compute pipeline could not be made:', error);
            }
        );
    }
}

/** One compute shader with the buffers it is bound to. @internal */
export class ComputeKernel {
    private readonly shader: ComputeShader;
    private state: KernelState = 'compiling';
    private hasPipeline = false;

    constructor(
        modules: ComputeModules,
        engine: AbstractEngine,
        name: string,
        private readonly source: string,
        bindings: Readonly<Record<string, number>>,
        private readonly programs: ComputePrograms
    ) {
        const bindingsMapping: Record<string, {group: number; binding: number}> = {};
        for (const [buffer, binding] of Object.entries(bindings)) {
            bindingsMapping[buffer] = {group: 0, binding};
        }
        this.shader = new modules.ComputeShader(name, engine, {computeSource: source}, {bindingsMapping});
        this.shader.onCompiled = (effect) => programs.settle(source, effect);
        this.shader.onError = (effect, messages) => programs.fail(source, effect, messages);
    }

    /** Why its source did not compile, if it did not and the compiler gave a reason that could be read. */
    get error(): CompileError | undefined {
        return this.programs.errorOf(this.source);
    }

    /**
     * Whether it has compiled; asking starts it. With `ahead` its pipeline has to be made too, which
     * else happens at its first run and holds the page up. A pipeline known to fail fails it either way.
     */
    poll(ahead = false): KernelState {
        const {source, programs} = this;
        if (this.state === 'compiling') {
            if (this.shader.isReady()) {
                this.state = 'ready';
            } else if (programs.failed(source)) {
                this.state = 'failed';
            }
        }
        if (!this.hasPipeline && this.state === 'ready') {
            const pipeline = programs.pipeline(source);
            if (pipeline === undefined && ahead) {
                programs.makePipeline(source);
            }
            if (pipeline === undefined || pipeline === 'compiling') {
                return ahead ? 'compiling' : 'ready';
            }
            this.state = pipeline;
            this.hasPipeline = true;
        }
        return this.state;
    }

    bind(name: string, buffer: ComputeBuffer): void {
        this.shader.setStorageBuffer(name, buffer.data);
    }

    /** Runs the kernel over `count` items, one invocation each. */
    run(count: number): void {
        if (count > 0) {
            const groups = Math.ceil(count / WORKGROUP_SIZE);
            if (this.hasPipeline) {
                this.shader.dispatch(groups, 1, 1);
            } else {
                this.programs.dispatchFirst(this.source, this.shader, groups);
            }
        }
    }
}

/** What the simulations of one engine share. @internal */
export class ComputeDevice {
    /** Changes with every submission, so a simulation knows whether its last one has gone out. */
    submission = 0;
    /** Changes when a lost device comes back, with every buffer empty and every kernel stale. */
    generation = 0;
    /** The words a buffer can hold. */
    readonly maxWords: number;
    /** The items one {@link ComputeKernel.run} can cover. */
    readonly maxItems: number;
    private readonly programs: ComputePrograms;

    constructor(
        private readonly engine: AbstractEngine,
        private readonly modules: ComputeModules
    ) {
        this.programs = new ComputePrograms(engine);
        const {currentLimits: limits} = engine as WebGPUEngine;
        this.maxWords = Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize) / 4;
        this.maxItems = limits.maxComputeWorkgroupsPerDimension * WORKGROUP_SIZE;
        engine.onEndFrameObservable.add(() => {
            this.submission++;
        });
        // First of all: the renderers, most of them made before the device was asked for, draw anew at that.
        engine.onContextRestoredObservable.add(
            () => {
                this.generation++;
            },
            undefined,
            true
        );
    }

    createBuffer(words: number, label: string, vertex = false): ComputeBuffer {
        return new ComputeBuffer(this.modules, this.engine, words, vertex, label);
    }

    createKernel(name: string, source: string, bindings: Readonly<Record<string, number>>): ComputeKernel {
        return new ComputeKernel(this.modules, this.engine, name, source, bindings, this.programs);
    }

    /** Submits what is recorded, so that the next writes come after it. */
    flush(): void {
        this.engine.flushFramebuffer();
        this.submission++;
    }
}

/** An engine's device, or what stands in its place while it loads and when it cannot. */
type DeviceState = ComputeDevice | 'loading' | 'failed';

const devices = new WeakMap<AbstractEngine, DeviceState>();
let modules: Promise<ComputeModules> | undefined;

/**
 * Loads Babylon's compute classes. Not imported at the top: the engine extension brings the whole
 * WebGPU engine with it, which an application on WebGL would then ship for nothing.
 */
function loadModules(): Promise<ComputeModules> {
    return (modules ??= Promise.all([
        import('@babylonjs/core/Compute/computeShader'),
        import('@babylonjs/core/Buffers/storageBuffer'),
        import('@babylonjs/core/Engines/WebGPU/Extensions/engine.computeShader'),
    ]).then(([{ComputeShader}, {StorageBuffer}]) => {
        // A script build of Babylon can come without them.
        if (ComputeShader === undefined || StorageBuffer === undefined) {
            throw new Error('Babylon.js has no compute shaders');
        }
        return {ComputeShader, StorageBuffer};
    }));
}

/** Whether `engine` can run compute shaders: Babylon's WebGPU engine, today. @internal */
export function supportsCompute(engine: AbstractEngine): boolean {
    return engine.isWebGPU === true && engine.getCaps().supportComputeShaders === true;
}

/** Whether the compute classes could not be loaded for `engine`. @internal */
export function computeFailed(engine: AbstractEngine): boolean {
    return devices.get(engine) === 'failed';
}

/** The device of an engine that {@link supportsCompute}; loads it the first time it is asked for. @internal */
export function computeDevice(engine: AbstractEngine): DeviceState {
    const known = devices.get(engine);
    if (known !== undefined) {
        return known;
    }
    devices.set(engine, 'loading');
    loadModules().then(
        (loaded) => devices.set(engine, new ComputeDevice(engine, loaded)),
        () => {
            modules = undefined;
            devices.set(engine, 'failed');
        }
    );
    return 'loading';
}
