/**
 * Plays each effect of `gpuParityCases.ts` twice at once, on the CPU and in compute shaders, and
 * compares the instances the two would draw: what the library promises is that an effect looks the
 * same on either. Needs WebGPU.
 *
 * `?only=text` runs the cases whose name has the text in it, `&software` leaves out those that need
 * a finer sine than a software adapter has. Reports into `window.__parity` for
 * `scripts/gpu-parity.mjs`, one entry a case.
 */
import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import '@babylonjs/core/Engines/WebGPU/Extensions/index';
import {WebGPUEngine} from '@babylonjs/core/Engines/webgpuEngine';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {Scene} from '@babylonjs/core/scene';
import {BatchedRenderer, ParticleSystem} from 'babylon.quarks';
import {PARITY_CASES, type ParityCase} from './gpuParityCases';

type CaseReport = {name: string; ok: boolean; particles: number; worst: string; bounds: number; error?: string};
type ParityReport = {done: boolean; total: number; skipped: number; cases: CaseReport[]};

const report: ParityReport = {done: false, total: 0, skipped: 0, cases: []};
(window as unknown as {__parity: ParityReport}).__parity = report;

/** The instance attributes, with their words; whatever else an instance has follows them. */
type Layout = ReadonlyArray<readonly [kind: string, size: number, ...unknown[]]>;
type Instances = {layout: Layout; stride: number; count: number; words: Float32Array};

/** What the page reads of the library's insides. */
type SystemInside = {
    _simulation: {
        simulation?: {
            poll(): string;
            live: number;
            layout: Layout;
            resources?: {instances: {read(): Promise<ArrayBufferView>}};
        };
        reasons: readonly string[];
    };
};
type BatchInside = {pack?: {array: Float32Array}; instanceLayout: Layout; drawnInstances(): number};

const canvas = document.getElementById('c') as HTMLCanvasElement;
const engine = new WebGPUEngine(canvas);
await engine.initAsync();
const scene = new Scene(engine);
scene.activeCamera = new FreeCamera('camera', new BVector3(0, 0, -20), scene);
const errors: string[] = [];
engine.onEffectErrorObservable.add(({errors: text}) => errors.push(text));

const strideOf = (layout: Layout) => layout.reduce((sum, [, size]) => sum + size, 0);

function frame(renderers: BatchedRenderer[], delta: number): void {
    engine.beginFrame();
    for (const renderer of renderers) {
        renderer.update(delta);
    }
    scene.render();
    engine.endFrame();
}

const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

const batchOf = (system: ParticleSystem, renderer: BatchedRenderer) =>
    renderer.batches[renderer.systemToBatchIndex.get(system)!];

function cpuInstances(system: ParticleSystem, renderer: BatchedRenderer): Instances {
    const batch = batchOf(system, renderer) as unknown as BatchInside;
    const layout = batch.instanceLayout;
    const stride = strideOf(layout);
    const count = batch.drawnInstances();
    return {layout, stride, count, words: (batch.pack?.array ?? new Float32Array(0)).slice(0, count * stride)};
}

async function gpuInstances(system: ParticleSystem, renderer: BatchedRenderer): Promise<Instances> {
    const {layout, resources} = (system as unknown as SystemInside)._simulation.simulation!;
    const stride = strideOf(layout);
    const drawn = batchOf(system, renderer).drawnInstances();
    const reading = resources!.instances.read();
    // The copy goes out with the frame's commands.
    engine.beginFrame();
    engine.endFrame();
    const view = await reading;
    const all = new Float32Array(view.buffer, view.byteOffset, drawn * stride);
    // Slots with no particle in them are left as zeros.
    const kept: number[] = [];
    for (let i = 0; i < drawn; i++) {
        const instance = all.subarray(i * stride, (i + 1) * stride);
        if (instance.some((word) => word !== 0)) {
            kept.push(...instance);
        }
    }
    return {layout, stride, count: kept.length / stride, words: new Float32Array(kept)};
}

/** The size of the numbers an attribute holds, which its differences are a share of. */
function scaleOf(instances: Instances, at: number, size: number): number {
    let largest = 0;
    for (let i = 0; i < instances.count; i++) {
        for (let k = 0; k < size; k++) {
            largest = Math.max(largest, Math.abs(instances.words[i * instances.stride + at + k]));
        }
    }
    return Math.max(largest, 0.1);
}

/** How far apart two particles are in one attribute, and which two. */
type Difference = {kind: string; size: number; cpu?: number; gpu?: number};

/** The difference of two instances in each attribute, as a share of its size. */
function differences(a: Instances, i: number, b: Instances, j: number, scales: number[]): Difference[] {
    let at = 0;
    return a.layout.map(([kind, size], n) => {
        let plus = 0;
        let minus = 0;
        for (let k = 0; k < size; k++) {
            const x = a.words[i * a.stride + at + k];
            const y = b.words[j * b.stride + at + k];
            // A billboard's angle, which is the same one a whole turn on.
            const apart = Math.abs(x - y);
            const turns = kind === 'rotation' && size === 1 ? Math.round(apart / (2 * Math.PI)) : 0;
            plus = Math.max(plus, Math.abs(apart - turns * 2 * Math.PI));
            minus = Math.max(minus, Math.abs(x + y));
        }
        at += size;
        // A quaternion and its negative are the same turn.
        const difference = kind === 'rotation' && size === 4 ? Math.min(plus, minus) : plus;
        return {kind, size: Number.isFinite(difference) ? difference / scales[n] : Infinity};
    });
}

/** The attributes the CPU carries on in a straight line between two steps, where the GPU reads their curves. */
const READ_OFF_CURVES = new Set(['size', 'color', 'customData']);

/** Pairs every particle of one with its nearest of the other, and returns the largest difference. */
function compareEach(cpu: Instances, gpu: Instances, betweenSteps: boolean): Difference {
    let at = 0;
    const scales = cpu.layout.map(([kind, size]) => {
        const scale = scaleOf(cpu, at, size);
        at += size;
        return betweenSteps && READ_OFF_CURVES.has(kind) ? scale * 75 : scale;
    });
    const free = new Set(Array.from({length: gpu.count}, (_, j) => j));
    let worst: Difference = {kind: 'nothing', size: 0};
    for (let i = 0; i < cpu.count; i++) {
        let nearest = -1;
        let nearestBy: Difference = {kind: '', size: Infinity};
        for (const j of free) {
            const by = differences(cpu, i, gpu, j, scales).reduce((a, b) => (b.size > a.size ? b : a));
            if (nearest < 0 || by.size < nearestBy.size) {
                nearest = j;
                nearestBy = by;
            }
        }
        free.delete(nearest);
        if (nearestBy.size > worst.size) {
            worst = {...nearestBy, cpu: i, gpu: nearest};
        }
    }
    return worst;
}

/** The largest gap between the distributions of any word of the instances (Kolmogorov and Smirnov's). */
function compareSpread(cpu: Instances, gpu: Instances): Difference {
    let worst: Difference = {kind: 'nothing', size: 0};
    let at = 0;
    for (const [kind, size] of cpu.layout) {
        for (let k = 0; k < size; k++) {
            const column = ({count, stride, words}: Instances) => {
                const values = new Float64Array(count);
                for (let i = 0; i < count; i++) {
                    const quaternion = kind === 'rotation' && size === 4;
                    const sign = quaternion && words[i * stride + at + 3] < 0 ? -1 : 1;
                    values[i] = words[i * stride + at + k] * sign;
                }
                return values.sort();
            };
            const a = column(cpu);
            const b = column(gpu);
            // Numbers that differ by rounding alone count as the same one.
            const same = 1e-4 * Math.max(0.1, Math.abs(a[0]), Math.abs(a[a.length - 1]));
            let gap = 0;
            let i = 0;
            let j = 0;
            while (i < a.length && j < b.length) {
                const x = Math.min(a[i], b[j]) + same;
                while (i < a.length && a[i] <= x) i++;
                while (j < b.length && b[j] <= x) j++;
                gap = Math.max(gap, Math.abs(i / a.length - j / b.length));
            }
            if (gap > worst.size) {
                worst = {kind: `${kind}[${k}]`, size: gap};
            }
        }
        at += size;
    }
    return worst;
}

const low = new BVector3();
const high = new BVector3();

/**
 * How far outside the bounds a renderer culls by the farthest particle is, as a share of their size, and
 * how many times larger than the CPU's they are. They may be a few frames old, and are padded for it.
 */
function compareBounds(
    cpu: ParticleSystem,
    gpu: ParticleSystem,
    instances: Instances
): {outside: number; ratio: number} {
    if (!gpu.getWorldBounds(low, high)) {
        // None yet: drawn whatever the camera sees.
        return {outside: 0, ratio: 1};
    }
    const size = BVector3.Distance(low, high);
    let outside = 0;
    for (let i = 0; i < instances.count; i++) {
        const [x, y, z] = instances.words.subarray(i * instances.stride);
        outside = Math.max(outside, low.x - x, x - high.x, low.y - y, y - high.y, low.z - z, z - high.z);
    }
    const ratio = cpu.getWorldBounds(low, high) ? size / BVector3.Distance(low, high) : 1;
    return {outside: outside / size, ratio};
}

const text = (instances: Instances, i: number) =>
    Array.from(instances.words.subarray(i * instances.stride, (i + 1) * instances.stride), (x) => x.toFixed(4)).join(
        ' '
    );

/** Whole steps, after which both show the same moment, then frames that mostly end between two. */
const PACES = [
    {name: 'whole steps', deltas: [1 / 60, 1 / 60, 1 / 30]},
    {name: 'odd frames', deltas: [1 / 60, 1 / 47, 1 / 90, 1 / 30, 1 / 144]},
];

async function run(test: ParityCase): Promise<CaseReport> {
    const result: CaseReport = {name: test.name, ok: false, particles: 0, worst: '', bounds: 0};
    const renderers = [new BatchedRenderer('cpu', scene), new BatchedRenderer('gpu', scene)];
    const systems = (['cpu', 'gpu'] as const).map(
        (simulationTarget) => new ParticleSystem({...test.parameters(scene), scene, simulationTarget})
    );
    const undo: Array<(() => void) | undefined> = [];
    const fail = (error: string): CaseReport => ({...result, error});
    try {
        // Kernels first, so that both start on the same frame.
        if (!test.cold) {
            await renderers[1].warmUp([systems[1]]);
        }
        systems.forEach((system, i) => renderers[i].addSystem(system));
        const inside = (systems[1] as unknown as SystemInside)._simulation;
        if (inside.simulation === undefined) {
            return fail(`on the CPU: ${inside.reasons.join('; ')}`);
        }
        const ready = async () => {
            for (let i = 0; i < 1000 && inside.simulation?.poll() === 'loading'; i++) {
                await nextTask();
            }
            return inside.simulation?.poll() === 'ready';
        };
        if (!test.cold && !(await ready())) {
            return fail(`the kernels are ${inside.simulation.poll()}: ${errors.splice(0).join('\n')}`);
        }
        systems.forEach((system, i) => undo.push(test.start?.(system, renderers[i])));
        const at = test.at ?? [1, 2, 13, 45, 90];
        let worst: Difference = {kind: 'nothing', size: 0};
        for (const {name: pace, deltas} of PACES) {
            // From the start again, on kernels that have run before.
            systems.forEach((system) => system.restart());
            let time = 0;
            for (let n = 1; n <= at[at.length - 1]; n++) {
                systems.forEach((system) => {
                    test.drive?.(system, time);
                    system.emitter.computeWorldMatrix(true);
                });
                if (at.includes(n) && !(await ready())) {
                    return fail(`the kernels failed: ${errors.splice(0).join('\n')}`);
                }
                const delta = deltas[n % deltas.length];
                time += delta;
                frame(renderers, delta);
                if (!at.includes(n)) {
                    if (n % 8 === 0) {
                        await nextTask();
                        // An edit's kernels, which a slow adapter may take longer over than the play lasts.
                        if (!test.cold && !(await ready())) {
                            return fail(`the kernels failed: ${errors.splice(0).join('\n')}`);
                        }
                    }
                    continue;
                }
                const cpu = cpuInstances(systems[0], renderers[0]);
                const gpu = await gpuInstances(systems[1], renderers[1]);
                if (systems[1].activeSimulationTarget !== 'gpu') {
                    return fail(`left the GPU in ${pace} at frame ${n}: ${inside.reasons.join('; ')}`);
                }
                const spread = test.compare === 'spread';
                const numbers = `cpu ${cpu.count} of ${systems[0].particleNum}, gpu ${gpu.count} of ${systems[1].particleNum}`;
                const slack = spread ? cpu.count * 0.05 : 0;
                if (Math.abs(cpu.count - gpu.count) > slack) {
                    return fail(`${pace}, frame ${n}: ${numbers}`);
                }
                if (cpu.count === 0) {
                    continue;
                }
                result.particles = Math.max(result.particles, cpu.count);
                const found = spread ? compareSpread(cpu, gpu) : compareEach(cpu, gpu, pace === 'odd frames');
                const allowed = test.tolerance ?? (spread ? 0.05 : 0.002);
                if (!(found.size <= allowed)) {
                    return fail(
                        `${pace}, frame ${n}: ${found.kind} differs by ${found.size.toFixed(4)} (${numbers})\n` +
                            `cpu ${text(cpu, found.cpu ?? 0)}\n     gpu ${text(gpu, found.gpu ?? 0)}`
                    );
                }
                if (found.size > worst.size) {
                    worst = found;
                }
                const {outside, ratio} = compareBounds(systems[0], systems[1], gpu);
                result.bounds = Math.max(result.bounds, ratio);
                if (outside > 0) {
                    return fail(
                        `${pace}, frame ${n}: a particle is ${outside.toFixed(3)} of their size out of the bounds`
                    );
                }
            }
        }
        result.worst = `${worst.kind} ${worst.size.toExponential(1)}`;
        result.ok = result.particles > 0;
        return result.ok ? result : fail('no particles to compare');
    } catch (e) {
        return fail(e instanceof Error ? (e.stack ?? e.message) : String(e));
    } finally {
        undo.forEach((end) => end?.());
        systems.forEach((system) => system.dispose());
        renderers.forEach((renderer) => renderer.dispose());
    }
}

const query = new URLSearchParams(location.search);
const only = query.get('only') ?? '';
const named = PARITY_CASES.filter(({name}) => name.includes(only));
const chosen = named.filter(({precise}) => !(precise && query.has('software')));
report.total = chosen.length;
report.skipped = named.length - chosen.length;
for (const test of chosen) {
    report.cases.push(await run(test));
    await nextTask();
}
report.done = true;
