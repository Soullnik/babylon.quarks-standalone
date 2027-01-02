import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {
    ComputeBuffer,
    computeDevice,
    ComputeDevice,
    ComputeKernel,
    KernelState,
    supportsCompute,
    WORKGROUP_SIZE,
} from '../src/gpu/ComputeDevice';
import {computeModules, FakeComputeEngine, FakeDispatch, FakeEffect, loadCompute, settled} from './fakeCompute';
import {restoreContext} from './internals';

/** Doubles every word; its bindings are numbered out of order, which only the mapping can tell. */
const DOUBLE = `@group(0) @binding(1) var<storage, read> source: array<u32>;
@group(0) @binding(0) var<storage, read_write> doubled: array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
    if (id.x < arrayLength(&source)) {
        doubled[id.x] = source[id.x] * 2u;
    }
}
`;
const DOUBLE_BINDINGS = {source: 1, doubled: 0};

function double({buffers}: FakeDispatch): void {
    buffers.source.u32.forEach((word, i) => (buffers.doubled.u32[i] = word * 2));
}

let engine: FakeComputeEngine;

beforeEach(() => {
    engine = new FakeComputeEngine();
    engine.gpu.runOther = double;
});

afterEach(() => {
    engine.dispose();
    computeModules.absent = false;
    computeModules.broken = false;
});

describe('an engine that can compute', () => {
    it('is one on WebGPU with compute shaders', () => {
        expect(supportsCompute(engine)).toBe(true);
        engine.getCaps().supportComputeShaders = false;
        expect(supportsCompute(engine)).toBe(false);
        const plain = new NullEngine();
        expect(supportsCompute(plain)).toBe(false);
        // The capability alone is not enough: the kernels are WGSL.
        plain.getCaps().supportComputeShaders = true;
        expect(supportsCompute(plain)).toBe(false);
        plain.dispose();
    });
});

describe('the compute device', () => {
    /** The module as an application has it that has asked for no device yet. */
    async function fresh(run: (module: typeof import('../src/gpu/ComputeDevice')) => Promise<void>): Promise<void> {
        await jest.isolateModulesAsync(async () => run(await import('../src/gpu/ComputeDevice')));
    }

    it('loads the first time it is asked for, once for each engine', async () => {
        await fresh(async (module) => {
            const loads = computeModules.loads;
            expect(module.computeDevice(engine)).toBe('loading');
            expect(module.computeDevice(engine)).toBe('loading');
            await settled();
            const device = module.computeDevice(engine);
            expect(device).toBeInstanceOf(module.ComputeDevice);
            expect(module.computeDevice(engine)).toBe(device);

            const other = new FakeComputeEngine();
            expect(module.computeDevice(other)).toBe('loading');
            await settled();
            expect(module.computeDevice(other)).toBeInstanceOf(module.ComputeDevice);
            expect(module.computeDevice(other)).not.toBe(device);
            // Babylon's classes are the same for both.
            expect(computeModules.loads - loads).toBe(1);
            other.dispose();
        });
    });

    it.each(['absent', 'broken'] as const)(
        'fails for an engine whose compute classes are %s, and is tried again for the next',
        async (fault) => {
            await fresh(async (module) => {
                computeModules[fault] = true;
                expect(module.computeDevice(engine)).toBe('loading');
                await settled();
                expect(module.computeDevice(engine)).toBe('failed');
                computeModules[fault] = false;
                await settled();
                expect(module.computeDevice(engine)).toBe('failed');

                const other = new FakeComputeEngine();
                expect(module.computeDevice(other)).toBe('loading');
                await settled();
                expect(module.computeDevice(other)).toBeInstanceOf(module.ComputeDevice);
                other.dispose();
            });
        }
    );

    it('knows how much one buffer and one dispatch can take', async () => {
        const device = await loadCompute(engine);
        expect(device.maxWords).toBe(2 ** 25);
        expect(device.maxItems).toBe(65535 * WORKGROUP_SIZE);

        const small = new FakeComputeEngine({maxBufferSize: 4096, maxComputeWorkgroupsPerDimension: 3});
        const {maxWords, maxItems} = await loadCompute(small);
        expect([maxWords, maxItems]).toEqual([1024, 3 * WORKGROUP_SIZE]);
        small.dispose();
    });

    it('counts the submissions, those of a flush too, and the times it was lost', async () => {
        const device = await loadCompute(engine);
        const {submission, generation} = device;
        engine.endFrame();
        expect(device.submission).toBe(submission + 1);
        const {submissions} = engine.gpu;
        device.flush();
        expect(device.submission).toBe(submission + 2);
        expect(engine.gpu.submissions).toBe(submissions + 1);
        expect(device.generation).toBe(generation);
        restoreContext(engine);
        expect(device.generation).toBe(generation + 1);
        expect(computeDevice(engine)).toBe(device);
    });
});

describe('a compute buffer', () => {
    let device: ComputeDevice;

    beforeEach(async () => {
        device = await loadCompute(engine);
    });

    afterEach(() => expect(engine.gpu.problems).toEqual([]));

    it('starts out zeroed, readable and writable, and can be drawn from when asked', () => {
        const plain = device.createBuffer(5, 'plain');
        const drawn = device.createBuffer(5, 'drawn', true);
        expect(plain).toBeInstanceOf(ComputeBuffer);
        const [a, b] = engine.gpu.buffers;
        expect(plain.data).toBe(a);
        expect([a.label, a.capacity, a.vertex, [...a.u32]]).toEqual(['plain', 20, false, [0, 0, 0, 0, 0]]);
        expect(drawn.data).toBe(b);
        expect([b.label, b.vertex]).toEqual(['drawn', true]);
        expect([a, b].map(({readable, writable}) => [readable, writable])).toEqual([
            [true, true],
            [true, true],
        ]);
        expect(plain.words).toBe(5);
    });

    it('writes at a word, only the words it is given', () => {
        const buffer = device.createBuffer(6, 'words');
        const words = new Uint32Array([1, 2, 3, 4]);
        buffer.write(words.subarray(1, 3), 2);
        expect([...engine.gpu.buffers[0].u32]).toEqual([0, 0, 2, 3, 0, 0]);
        buffer.write(new Float32Array([1.5]));
        expect(engine.gpu.buffers[0].f32[0]).toBe(1.5);
        buffer.write(new Int32Array([-1]), 5);
        expect(engine.gpu.buffers[0].i32[5]).toBe(-1);
    });

    it('is cleared and read in order with the dispatches, but written before them', async () => {
        const kernel = device.createKernel('double', DOUBLE, DOUBLE_BINDINGS);
        const source = device.createBuffer(3, 'source');
        const doubled = device.createBuffer(3, 'doubled');
        kernel.bind('source', source);
        kernel.bind('doubled', doubled);
        expect(kernel.poll()).toBe('ready');

        source.write(new Uint32Array([1, 2, 3]));
        kernel.run(3);
        const before = doubled.read();
        doubled.clear();
        const after = doubled.read();
        // Seen by the dispatch above it: this is what `flush` is for.
        source.write(new Uint32Array([10]));
        engine.endFrame();
        await engine.gpu.settleReads();
        const words = (view: ArrayBufferView) => [...new Uint32Array(view.buffer, view.byteOffset, 3)];
        expect(words(await before)).toEqual([20, 4, 6]);
        expect(words(await after)).toEqual([0, 0, 0]);

        kernel.run(3);
        device.flush();
        source.write(new Uint32Array([5, 5, 5]));
        engine.endFrame();
        expect([...engine.gpu.buffers[1].u32]).toEqual([20, 4, 6]);
    });

    it('fails to be read once the device is gone', async () => {
        const buffer = device.createBuffer(3, 'lost');
        buffer.clear();
        const reading = buffer.read();
        engine.endFrame();
        restoreContext(engine);
        await expect(reading).rejects.toThrow('lost');
    });

    it('is given back when disposed', () => {
        const buffer = device.createBuffer(3, 'gone');
        expect(engine.gpu.liveBuffers).toHaveLength(1);
        buffer.dispose();
        expect(engine.gpu.liveBuffers).toHaveLength(0);
        engine.endFrame();
        expect(engine.gpu.buffers[0].destroyed).toBe(true);
    });
});

describe('a compute kernel', () => {
    let device: ComputeDevice;

    beforeEach(async () => {
        device = await loadCompute(engine);
    });

    afterEach(() => expect(engine.gpu.problems).toEqual([]));

    function polls(kernel: ComputeKernel, times = 1): KernelState[] {
        return Array.from({length: times}, () => kernel.poll());
    }

    it('compiles once it is asked, and stays ready', () => {
        engine.gpu.holdsCompiles = true;
        const kernel = device.createKernel('double', DOUBLE, DOUBLE_BINDINGS);
        engine.gpu.finishCompiles();
        expect(polls(kernel, 2)).toEqual(['compiling', 'compiling']);
        engine.gpu.finishCompiles();
        expect(polls(kernel, 2)).toEqual(['ready', 'ready']);
    });

    it('tells that it failed, as does every later one of the same source', () => {
        const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
        engine.gpu.failing = () => true;
        const kernel = device.createKernel('double', DOUBLE, DOUBLE_BINDINGS);
        const twin = device.createKernel('double', DOUBLE, DOUBLE_BINDINGS);
        expect([...polls(kernel), ...polls(twin)]).toEqual(['compiling', 'compiling']);
        engine.gpu.finishCompiles();
        expect([...polls(kernel, 2), ...polls(twin, 2)]).toEqual(['failed', 'failed', 'failed', 'failed']);
        // Babylon says nothing to this one: it finds the effect that has failed.
        expect(polls(device.createKernel('double', DOUBLE, DOUBLE_BINDINGS))).toEqual(['failed']);
        // A source of its own is not taken for it.
        engine.gpu.failing = () => false;
        expect(polls(device.createKernel('other', DOUBLE + '\n', DOUBLE_BINDINGS))).toEqual(['ready']);
        errors.mockRestore();
    });

    it('keeps the first error of a source that failed, with the source up to its line', () => {
        engine.gpu.holdsCompiles = true;
        engine.gpu.failing = () => true;
        engine.gpu.messages = () =>
            [
                'Line 2, Offset 80, Length 6, warning: a warning with an error: in it',
                "Line 4, Offset 90, Length 3, error: unresolved value 'idx'",
                'Line 9, Offset 95, Length 1, error: another',
            ].join('\n');
        const kernel = device.createKernel('double', DOUBLE, DOUBLE_BINDINGS);
        kernel.poll();
        expect(kernel.error).toBeUndefined();
        engine.gpu.finishCompiles();
        const {message, upTo} = kernel.error!;
        expect(message).toBe("unresolved value 'idx'");
        // After the line Babylon puts first, and the error's own among them.
        expect(upTo.split('\n').slice(1)).toEqual(DOUBLE.split('\n').slice(0, 3));
        // The later ones of the source are told nothing by Babylon.
        expect(device.createKernel('double', DOUBLE, DOUBLE_BINDINGS).error).toBe(kernel.error);
    });

    it.each(['', 'the driver gave up', 'Line 4, Offset 90, Length 3, warning: unused'])(
        'has no error to tell where the messages hold none: %s',
        (messages) => {
            engine.gpu.holdsCompiles = true;
            engine.gpu.failing = () => true;
            engine.gpu.messages = () => messages;
            const kernel = device.createKernel('double', DOUBLE, DOUBLE_BINDINGS);
            kernel.poll();
            engine.gpu.finishCompiles();
            expect(kernel.poll()).toBe('failed');
            expect(kernel.error).toBeUndefined();
        }
    );

    describe('polled ahead of its first run', () => {
        const ahead = (kernel: ComputeKernel) => kernel.poll(true);

        beforeEach(() => {
            engine.gpu.holdsPipelines = true;
        });

        /** A kernel with its buffers, so that it can run. */
        function runnable(): ComputeKernel {
            const kernel = device.createKernel('double', DOUBLE, DOUBLE_BINDINGS);
            kernel.bind('source', device.createBuffer(1, 'source'));
            kernel.bind('doubled', device.createBuffer(1, 'doubled'));
            return kernel;
        }

        it('is ready once its pipeline is made too, and its first run makes none', async () => {
            engine.gpu.holdsCompiles = true;
            const kernel = runnable();
            expect(ahead(kernel)).toBe('compiling');
            expect(engine.gpu.pipelines).toHaveLength(0);
            engine.gpu.finishCompiles();
            expect([ahead(kernel), ahead(kernel)]).toEqual(['compiling', 'compiling']);
            expect(engine.gpu.pipelines).toHaveLength(1);
            await engine.gpu.finishPipelines();
            expect([ahead(kernel), kernel.poll()]).toEqual(['ready', 'ready']);
            kernel.run(1);
            expect(engine.gpu.stalls).toBe(0);
        });

        it('asks for one pipeline for all the kernels of a source', async () => {
            const kernels = [runnable(), runnable()];
            expect(kernels.map(ahead)).toEqual(['compiling', 'compiling']);
            await engine.gpu.finishPipelines();
            expect(kernels.map(ahead)).toEqual(['ready', 'ready']);
            expect(ahead(runnable())).toBe('ready');
            expect(engine.gpu.pipelines).toHaveLength(1);
        });

        it('can run before that, with the pipeline made then', async () => {
            const kernel = runnable();
            expect([ahead(kernel), kernel.poll()]).toEqual(['compiling', 'ready']);
            kernel.run(1);
            expect(engine.gpu.stalls).toBe(1);
            // Whether it can be made is not known yet.
            expect([ahead(kernel), kernel.poll()]).toEqual(['compiling', 'ready']);
            await engine.gpu.finishPipelines();
            expect(ahead(kernel)).toBe('ready');
        });

        it('that comes first has the driver watched, once for all the kernels of a source', async () => {
            const scopes = jest.spyOn(engine._device, 'pushErrorScope');
            const [first, second] = [runnable(), runnable()];
            for (const kernel of [first, second, first]) {
                kernel.poll();
                kernel.run(1);
            }
            expect([ahead(first), second.poll()]).toEqual(['compiling', 'ready']);
            await engine.gpu.finishPipelines();
            expect([ahead(first), ahead(runnable())]).toEqual(['ready', 'ready']);
            first.run(1);
            expect(scopes.mock.calls.flat().sort()).toEqual(['internal', 'validation']);
            expect(engine.gpu.errorScopes).toHaveLength(0);
            expect([engine.gpu.stalls, engine.gpu.pipelines.length]).toEqual([1, 0]);
        });

        it.each(['internal', 'validation'])('that comes first tells of an %s error of the driver', async (filter) => {
            const warnings = jest.spyOn(console, 'warn').mockImplementation(() => {});
            engine.gpu.refusal = {error: new Error('too many registers'), filter};
            const [first, second] = [runnable(), runnable()];
            first.poll();
            first.run(1);
            engine.endFrame();
            expect([first.poll(), second.poll(), engine.gpu.dropped]).toEqual(['ready', 'ready', 1]);
            await engine.gpu.finishPipelines();
            const kernels = [first, second, runnable()];
            expect(kernels.map((kernel) => kernel.poll())).toEqual(['failed', 'failed', 'failed']);
            expect(ahead(runnable())).toBe('failed');
            expect(warnings.mock.calls).toEqual([
                [expect.stringContaining('pipeline'), new Error('too many registers')],
            ]);
            warnings.mockRestore();
        });

        it('fails with a pipeline that cannot be made, and says why once', async () => {
            const warnings = jest.spyOn(console, 'warn').mockImplementation(() => {});
            const kernels = [runnable(), runnable()];
            kernels.forEach(ahead);
            await engine.gpu.finishPipelines(new Error('too many registers'));
            expect(kernels.map(ahead)).toEqual(['failed', 'failed']);
            expect(kernels.map((kernel) => kernel.poll())).toEqual(['failed', 'failed']);
            expect(warnings.mock.calls).toEqual([
                [expect.stringContaining('pipeline'), new Error('too many registers')],
            ]);
            warnings.mockRestore();
        });

        it('has every kernel of the source fail by then, whether it asks ahead or not', async () => {
            const warnings = jest.spyOn(console, 'warn').mockImplementation(() => {});
            const [first, burst] = [runnable(), runnable()];
            expect([ahead(first), burst.poll()]).toEqual(['compiling', 'ready']);
            // Babylon puts a pipeline in place at this, and does not know that it is not valid.
            burst.run(1);
            await engine.gpu.finishPipelines(new Error('too many registers'));
            expect([ahead(first), burst.poll(), runnable().poll(), ahead(runnable())]).toEqual(
                Array.from({length: 4}, () => 'failed')
            );
            // A source of its own is not taken for it.
            expect(device.createKernel('other', DOUBLE + '\n', DOUBLE_BINDINGS).poll()).toBe('ready');
            warnings.mockRestore();
        });

        it('has another made for a device that came back', async () => {
            ahead(runnable());
            await engine.gpu.finishPipelines();
            restoreContext(engine);
            engine.gpu.finishCompiles();
            const kernel = runnable();
            expect(ahead(kernel)).toBe('compiling');
            await engine.gpu.finishPipelines();
            expect(ahead(kernel)).toBe('ready');
            expect(engine.gpu.pipelines).toHaveLength(2);
        });

        it('has the device that comes back asked for one that was lost in the making', async () => {
            const warnings = jest.spyOn(console, 'warn').mockImplementation(() => {});
            const lost = runnable();
            ahead(lost);
            await engine.gpu.crash();
            // Not one the driver cannot make.
            expect([ahead(lost), lost.poll()]).toEqual(['compiling', 'ready']);
            restoreContext(engine);
            engine.gpu.finishCompiles();
            const kernel = runnable();
            expect(ahead(kernel)).toBe('compiling');
            await engine.gpu.finishPipelines();
            expect(ahead(kernel)).toBe('ready');
            expect(engine.gpu.pipelines).toHaveLength(2);
            expect(warnings).not.toHaveBeenCalled();
            // One that the new device cannot make is.
            const other = device.createKernel('other', DOUBLE + '\n', DOUBLE_BINDINGS);
            ahead(other);
            await engine.gpu.finishPipelines(new Error('too many registers'));
            expect(ahead(other)).toBe('failed');
            warnings.mockRestore();
        });

        it('is as ready as compiled where the pipeline cannot be reached', () => {
            const kernel = runnable();
            kernel.poll();
            // Compiled for someone else, who alone was told; and a Babylon that keeps its pipelines elsewhere.
            device['programs']['outcomes'].clear();
            expect(ahead(kernel)).toBe('ready');
            const other = device.createKernel('other', DOUBLE + '\n', DOUBLE_BINDINGS);
            jest.spyOn(FakeEffect.prototype, 'getPipelineContext').mockReturnValueOnce({});
            expect(ahead(other)).toBe('ready');
            expect(engine.gpu.pipelines).toHaveLength(0);
        });
    });

    it('runs whole workgroups, enough for every item, and none for no items', () => {
        const kernel = device.createKernel('double', DOUBLE, DOUBLE_BINDINGS);
        kernel.bind('source', device.createBuffer(4, 'source'));
        kernel.bind('doubled', device.createBuffer(4, 'doubled'));
        kernel.poll();
        for (const count of [1, WORKGROUP_SIZE, WORKGROUP_SIZE + 1, 0, 1000]) {
            kernel.run(count);
        }
        engine.endFrame();
        expect(engine.gpu.executed.map(({workgroups}) => workgroups)).toEqual([1, 1, 2, 16]);
    });

    it('can be bound to other buffers from one dispatch to the next', () => {
        const kernel = device.createKernel('double', DOUBLE, DOUBLE_BINDINGS);
        const source = device.createBuffer(1, 'source');
        source.write(new Uint32Array([21]));
        kernel.bind('source', source);
        kernel.poll();
        for (const label of ['a', 'b']) {
            kernel.bind('doubled', device.createBuffer(1, label));
            kernel.run(1);
        }
        engine.endFrame();
        expect(engine.gpu.buffers.map(({label, u32}) => [label, u32[0]])).toEqual([
            ['source', 21],
            ['a', 42],
            ['b', 42],
        ]);
    });
});
