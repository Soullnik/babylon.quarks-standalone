import {StorageBuffer} from '@babylonjs/core/Buffers/storageBuffer';
import {ComputeShader} from '@babylonjs/core/Compute/computeShader';
import '@babylonjs/core/Engines/WebGPU/Extensions/engine.computeShader';
import {WebGPUEngine} from '@babylonjs/core/Engines/webgpuEngine';
import {ComputeDevice, ComputeKernel} from '../src/gpu/ComputeDevice';

/**
 * The library makes the compute pipelines ahead of the first dispatch and leaves them where Babylon
 * looks for one, which is no part of Babylon's documented API. These tests run Babylon's own code
 * down to the device, so a version that keeps them elsewhere is noticed here.
 */
const SOURCE = `@group(0) @binding(0) var<storage, read_write> words: array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
    words[id.x] = id.x;
}
`;

/** A `GPUDevice` that only takes notes. */
class NotedDevice {
    readonly modules: string[] = [];
    readonly descriptors: GPUComputePipelineDescriptor[] = [];
    /** The pipelines Babylon made within a dispatch, with the page waiting. */
    made = 0;
    /** What the driver has against those, if anything: told to the innermost scope for its kind. */
    refusal: {readonly filter: string; readonly error: Error} | undefined;
    readonly scopes: Array<{readonly filter: string; error: Error | null}> = [];
    readonly used: unknown[] = [];
    readonly queue = {};
    readonly ahead = {name: 'made ahead', getBindGroupLayout: () => ({})};

    createShaderModule({code}: {code: string}): unknown {
        this.modules.push(code);
        return {getCompilationInfo: () => Promise.resolve({messages: []})};
    }

    createComputePipelineAsync(descriptor: GPUComputePipelineDescriptor): Promise<unknown> {
        this.descriptors.push(descriptor);
        return Promise.resolve(this.ahead);
    }

    createComputePipeline(descriptor: GPUComputePipelineDescriptor): unknown {
        this.descriptors.push(descriptor);
        this.made++;
        const {refusal} = this;
        for (const scope of this.scopes) {
            scope.error = scope.filter === refusal?.filter ? refusal.error : null;
        }
        return {name: 'made at the dispatch', getBindGroupLayout: () => ({})};
    }

    createBindGroup(): unknown {
        return {};
    }

    pushErrorScope(filter: string): void {
        this.scopes.push({filter, error: null});
    }

    popErrorScope(): Promise<Error | null> {
        return Promise.resolve(this.scopes.pop()!.error);
    }

    readonly encoder = {
        beginComputePass: () => ({
            setPipeline: (pipeline: unknown) => this.used.push(pipeline),
            setBindGroup() {},
            dispatchWorkgroups() {},
            end() {},
        }),
    };
}

/** Babylon's WebGPU engine without its constructor, which wants a browser: what a kernel needs of it. */
function engineOn(device: NotedDevice): WebGPUEngine {
    const engine = Object.create(WebGPUEngine.prototype) as WebGPUEngine;
    const own = {
        _device: device,
        _renderEncoder: device.encoder,
        _currentRenderPass: null,
        _compiledComputeEffects: {},
        _caps: {supportComputeShaders: true},
        _features: {},
        enableGPUTimingMeasurements: false,
        currentLimits: {
            maxStorageBufferBindingSize: 2 ** 27,
            maxBufferSize: 2 ** 28,
            maxComputeWorkgroupsPerDimension: 9,
        },
        onEndFrameObservable: {add() {}},
        onContextRestoredObservable: {add() {}},
    };
    for (const [name, value] of Object.entries(own)) {
        Object.defineProperty(engine, name, {value, writable: true, configurable: true});
    }
    return engine;
}

function kernelOn(device: NotedDevice): ComputeKernel {
    const compute = new ComputeDevice(engineOn(device), {ComputeShader, StorageBuffer});
    const kernel = compute.createKernel('numbers', SOURCE, {words: 0});
    kernel.bind('words', {data: {underlyingResource: {}}} as never);
    return kernel;
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

it("puts a pipeline made ahead where Babylon's dispatch takes it from", async () => {
    const device = new NotedDevice();
    const kernel = kernelOn(device);
    expect(kernel.poll(true)).toBe('compiling');
    await settled();
    // Compiled; the pipeline is asked for now.
    expect(kernel.poll(true)).toBe('compiling');
    await settled();
    expect(kernel.poll(true)).toBe('ready');
    kernel.run(1);
    expect(device.used).toEqual([device.ahead]);
    expect(device.made).toBe(0);
});

it("makes the pipeline of what Babylon's dispatch would make it of", async () => {
    const [ahead, late] = [new NotedDevice(), new NotedDevice()];
    const [first, second] = [kernelOn(ahead), kernelOn(late)];
    for (let i = 0; i < 2; i++) {
        first.poll(true);
        second.poll();
        await settled();
    }
    first.run(1);
    second.run(1);
    expect([ahead.made, late.made]).toEqual([0, 1]);
    expect(ahead.modules).toEqual(late.modules);
    expect(ahead.modules[0]).toContain('words[id.x] = id.x;');
    const shape = ({layout, compute}: GPUComputePipelineDescriptor) => [
        layout,
        Object.keys(compute),
        compute.entryPoint,
    ];
    expect(ahead.descriptors.map(shape)).toEqual(late.descriptors.map(shape));
    expect(ahead.descriptors).toHaveLength(1);
});

it.each(['internal', 'validation'])("hears of an %s error of the driver within Babylon's dispatch", async (filter) => {
    const warnings = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const device = new NotedDevice();
    device.refusal = {filter, error: new Error('too many registers')};
    const kernel = kernelOn(device);
    kernel.poll();
    await settled();
    expect(kernel.poll()).toBe('ready');
    kernel.run(1);
    expect([device.made, device.scopes.length]).toEqual([1, 0]);
    await settled();
    expect(kernel.poll()).toBe('failed');
    expect(warnings).toHaveBeenCalledTimes(1);
    warnings.mockRestore();
});
