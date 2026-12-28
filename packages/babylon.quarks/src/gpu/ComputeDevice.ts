import type {DataBuffer} from '@babylonjs/core/Buffers/dataBuffer';
import type {StorageBuffer} from '@babylonjs/core/Buffers/storageBuffer';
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

/** One compute shader with the buffers it is bound to. @internal */
export class ComputeKernel {
    private readonly shader: ComputeShader;
    private state: KernelState = 'compiling';

    constructor(
        modules: ComputeModules,
        engine: AbstractEngine,
        name: string,
        private readonly source: string,
        bindings: Readonly<Record<string, number>>,
        private readonly failures: Map<string, string>
    ) {
        const bindingsMapping: Record<string, {group: number; binding: number}> = {};
        for (const [buffer, binding] of Object.entries(bindings)) {
            bindingsMapping[buffer] = {group: 0, binding};
        }
        this.shader = new modules.ComputeShader(name, engine, {computeSource: source}, {bindingsMapping});
        // Babylon keeps a failed effect and tells only the first shader made of its source.
        this.shader.onError = (_effect, errors) => {
            failures.set(source, errors);
        };
    }

    /** Whether it has compiled; asking starts it. */
    poll(): KernelState {
        if (this.state === 'compiling') {
            if (this.shader.isReady()) {
                this.state = 'ready';
            } else if (this.failures.has(this.source)) {
                this.state = 'failed';
            }
        }
        return this.state;
    }

    bind(name: string, buffer: ComputeBuffer): void {
        this.shader.setStorageBuffer(name, buffer.data);
    }

    /** Runs the kernel over `count` items, one invocation each. */
    run(count: number): void {
        if (count > 0) {
            this.shader.dispatch(Math.ceil(count / WORKGROUP_SIZE), 1, 1);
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
    private readonly failures = new Map<string, string>();

    constructor(
        private readonly engine: AbstractEngine,
        private readonly modules: ComputeModules
    ) {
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
        return new ComputeKernel(this.modules, this.engine, name, source, bindings, this.failures);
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
