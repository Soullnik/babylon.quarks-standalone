/**
 * Plays each effect of `gpuParityCases.ts` twice at once, on the CPU and in compute shaders, and
 * compares the instances the two would draw: what the library promises is that an effect looks the
 * same on either. Of a system with a `sortMode` it compares the order they are drawn in too. Needs
 * WebGPU.
 *
 * `?only=text` runs the cases whose name has the text in it, `&software` leaves out those that need
 * a finer sine than a software adapter has, and draws only the frames compared, as such an adapter
 * takes longer to draw thousands of particles than to simulate them. Reports into `window.__parity` for
 * `scripts/gpu-parity.mjs`, one entry a case.
 */
import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import '@babylonjs/core/Engines/WebGPU/Extensions/index';
import {WebGPUEngine} from '@babylonjs/core/Engines/webgpuEngine';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {Scene} from '@babylonjs/core/scene';
import {BatchedRenderer, ParticleSystem} from 'babylon.quarks';
import {PARITY_CASES, type ParityCase} from './gpuParityCases';

type CaseReport = {
    name: string;
    ok: boolean;
    particles: number;
    worst: string;
    bounds: number;
    error?: string;
    /** What is wrong is only a number a little further off than allowed, as a coarse sine leaves one. */
    close?: boolean;
};
type ParityReport = {done: boolean; total: number; skipped: number; cases: CaseReport[]};

const report: ParityReport = {done: false, total: 0, skipped: 0, cases: []};
(window as unknown as {__parity: ParityReport}).__parity = report;

/** The instance attributes, with their words; whatever else an instance has follows them. */
type Layout = ReadonlyArray<readonly [kind: string, size: number, ...unknown[]]>;
type Instances = {layout: Layout; stride: number; count: number; words: Float32Array};
type Readable = {read(): Promise<ArrayBufferView>};

/** What the page reads of the library's insides. */
type SystemInside = {
    _simulation: {
        simulation?: {
            poll(): string;
            live: number;
            measuring: boolean;
            layout: Layout;
            resources?: {instances: Readable; sort?: {sorted?: Readable}};
        };
        reasons: readonly string[];
    };
};
type BatchInside = {instances: Float32Array; instanceLayout: Layout; drawnInstances(): number};

const query = new URLSearchParams(location.search);
const software = query.has('software');

/** The compute pipelines made within a dispatch, for which the page stands still: a warm-up leaves none. */
let stalls = 0;
const {createComputePipeline} = GPUDevice.prototype;
GPUDevice.prototype.createComputePipeline = function (descriptor) {
    stalls++;
    return createComputePipeline.call(this, descriptor);
};

const canvas = document.getElementById('c') as HTMLCanvasElement;
const engine = new WebGPUEngine(canvas);
await engine.initAsync();
const scene = new Scene(engine);
scene.activeCamera = new FreeCamera('camera', new BVector3(0, 0, -20), scene);
const errors: string[] = [];
engine.onEffectErrorObservable.add(({errors: text}) => errors.push(text));

const strideOf = (layout: Layout) => layout.reduce((sum, [, size]) => sum + size, 0);

function frame(renderers: BatchedRenderer[], delta: number, drawn: boolean): void {
    engine.beginFrame();
    for (const renderer of renderers) {
        renderer.update(delta);
    }
    if (drawn) {
        scene.render();
    }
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
    return {layout, stride, count, words: batch.instances.slice(0, count * stride)};
}

/** The instances in the order they are drawn in, and whether slots without a particle lie between them. */
async function gpuInstances(system: ParticleSystem, renderer: BatchedRenderer): Promise<Instances & {parted: boolean}> {
    const {layout, resources} = (system as unknown as SystemInside)._simulation.simulation!;
    const stride = strideOf(layout);
    const drawn = batchOf(system, renderer).drawnInstances();
    const reading = (resources!.sort?.sorted ?? resources!.instances).read();
    // The copy goes out with the frame's commands.
    engine.beginFrame();
    engine.endFrame();
    const view = await reading;
    const all = new Float32Array(view.buffer, view.byteOffset, drawn * stride);
    // Slots with no particle in them are left as zeros.
    const kept: number[] = [];
    let end = 0;
    for (let i = 0; i < drawn; i++) {
        const instance = all.subarray(i * stride, (i + 1) * stride);
        if (instance.some((word) => word !== 0)) {
            kept.push(...instance);
            end = i + 1;
        }
    }
    const count = kept.length / stride;
    return {layout, stride, count, words: new Float32Array(kept), parted: end > count};
}

/**
 * What a system's `sortMode` has its instances drawn by, from the lowest to the highest. An instance does
 * not carry its age: that is read off its angle, which the cases sorted by age turn at a steady speed.
 */
function orderOf(system: ParticleSystem, {layout, stride, count, words}: Instances): Column {
    if (system.sortMode === 'distance') {
        const {x, y, z} = scene.activeCamera!.globalPosition;
        return Float64Array.from({length: count}, (_, i) => {
            const at = i * stride;
            return -Math.hypot(words[at] - x, words[at + 1] - y, words[at + 2] - z);
        });
    }
    const before = layout.findIndex(([kind]) => kind === 'rotation');
    const at = strideOf(layout.slice(0, before));
    const sign = system.sortMode === 'oldestInFront' ? 1 : -1;
    return Float64Array.from({length: count}, (_, i) => sign * words[i * stride + at]);
}

/**
 * Counts the places the instances are parted by what they are sorted by, or tells the first that
 * comes too late. Those closer together than rounding puts them have no order of their own.
 */
function checkOrder(order: Column): {places: number} | {late: number} {
    let last = -Infinity;
    let places = 0;
    for (let i = 0; i < order.length; i++) {
        const rounding = 1e-5 * Math.max(1, Math.abs(order[i]));
        if (!(order[i] >= last - rounding)) {
            return {late: i};
        }
        if (order[i] > last + rounding) {
            places++;
        }
        last = Math.max(last, order[i]);
    }
    return {places};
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

/** One word of every instance. */
type Column = Float64Array;

/** The words of the instances, a column each, as the CPU or the GPU has them. */
function columnsOf({layout, count, stride, words}: Instances): Column[] {
    const columns: Column[] = [];
    for (const [kind, size] of layout) {
        const at = columns.length;
        for (let k = 0; k < size; k++) {
            columns.push(
                Float64Array.from({length: count}, (_, i) => {
                    // A quaternion and its negative are the same turn.
                    const flipped = kind === 'rotation' && size === 4 && words[i * stride + at + 3] < 0;
                    return flipped ? -words[i * stride + at + k] : words[i * stride + at + k];
                })
            );
        }
    }
    return columns;
}

/**
 * The largest gap between the distributions of two samples (Kolmogorov and Smirnov's). Numbers no
 * more than `same` apart count as one: by default, those that differ by rounding alone.
 */
function gapBetween(first: Column, second: Column, same?: number): number {
    const a = first.slice().sort();
    const b = second.slice().sort();
    same ??= 1e-4 * Math.max(0.1, Math.abs(a[0]), Math.abs(a[a.length - 1]));
    let gap = 0;
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
        const x = Math.min(a[i], b[j]) + same;
        while (i < a.length && a[i] <= x) i++;
        while (j < b.length && b[j] <= x) j++;
        gap = Math.max(gap, Math.abs(i / a.length - j / b.length));
    }
    return gap;
}

/**
 * How far apart, in deviations, what two words add up to still counts as the same: of two that go
 * together, as the red and the alpha of a colour on a line do, little more than rounding is left.
 * Between two steps the CPU carries colours on in a straight line, which leaves more.
 */
const SAME_TOGETHER = 0.02;
const SAME_BETWEEN_STEPS = 0.2;

/** Particles enough for a gap between two samples of them to be told from chance at the allowed size. */
const MANY = 6000;

/** How many particles have their nearest one looked for: each is compared with all of them. */
const NEIGHBOURS = 1000;

/** How far each of some particles is from the one most like it, by `columns`. */
function distancesApart(columns: Column[]): Column {
    const total = columns[0].length;
    const count = Math.min(total, NEIGHBOURS);
    const rows = columns.map((column) =>
        Float64Array.from({length: count}, (_, i) => column[Math.floor((i * total) / count)])
    );
    return Float64Array.from({length: count}, (_, i) => {
        let nearest = Infinity;
        for (let j = 0; j < count; j++) {
            let distance = 0;
            for (let k = 0; k < rows.length && distance < nearest; k++) {
                distance += (rows[k][i] - rows[k][j]) ** 2;
            }
            if (j !== i && distance < nearest) {
                nearest = distance;
            }
        }
        return Math.sqrt(nearest);
    });
}

/** How far each instance is from the middle of them all: the first three words are its place. */
function distanceFrom(middles: number[], columns: Column[]): Column {
    return columns[0].map((_, i) => Math.hypot(...[0, 1, 2].map((axis) => columns[axis][i] - middles[axis])));
}

/** How two columns go together, from -1 to 1; 0 for one that does not vary. */
function correlation(x: Column, y: Column): number {
    const mean = (column: Column) => column.reduce((sum, value) => sum + value, 0) / column.length;
    const [meanX, meanY] = [mean(x), mean(y)];
    let [xx, yy, xy] = [0, 0, 0];
    for (let i = 0; i < x.length; i++) {
        const [dx, dy] = [x[i] - meanX, y[i] - meanY];
        xx += dx * dx;
        yy += dy * dy;
        xy += dx * dy;
    }
    return Math.min(xx, yy) > 1e-6 * x.length ? xy / Math.sqrt(xx * yy) : 0;
}

/**
 * The largest gap between the distributions of the instances: of every word by itself, of every two
 * of an attribute together, and of how close the particles come to one another; and how differently
 * the words of two attributes, or how far a particle has got, go together. A roll used twice leaves
 * each number as it should be and puts the particles on lines.
 */
function compareSpread(cpu: Instances, gpu: Instances, betweenSteps: boolean): Difference {
    const same = betweenSteps ? SAME_BETWEEN_STEPS : SAME_TOGETHER;
    const [a, b] = [columnsOf(cpu), columnsOf(gpu)];
    const names = cpu.layout.flatMap(([kind, size]) => Array.from({length: size}, (_, k) => `${kind}[${k}]`));
    const broken = names.findIndex((_, n) => ![a[n], b[n]].every((column) => column.every(Number.isFinite)));
    if (broken >= 0) {
        // Nothing can be told of where such a number lies.
        return {kind: names[broken], size: Infinity};
    }
    let worst: Difference = {kind: 'nothing', size: 0};
    const compare = (kind: string, gap: number, particles = Math.min(a[0].length, b[0].length)) => {
        // Chance makes the more of a gap, the fewer there are.
        const size = gap * Math.sqrt(Math.min(1, particles / MANY));
        if (size > worst.size) {
            worst = {kind, size};
        }
    };
    names.forEach((name, n) => compare(name, gapBetween(a[n], b[n])));

    // In units of how far they spread, whatever they are, and without the ones all particles share.
    const middles = a.map((column) => column.reduce((sum, x) => sum + x, 0) / column.length);
    const spreads = a.map((column, n) =>
        Math.sqrt(column.reduce((sum, x) => sum + (x - middles[n]) ** 2, 0) / column.length)
    );
    const varies = spreads.map((spread, n) => spread > 1e-3 * Math.max(0.1, Math.abs(middles[n])));
    const [x, y] = [a, b].map((columns) =>
        columns.map((column, n) => column.map((value) => (varies[n] ? (value - middles[n]) / spreads[n] : 0)))
    );
    const together = (name: string, columns: number[]) => {
        if (columns.length > 1) {
            const gap = gapBetween(distancesApart(columns.map((n) => x[n])), distancesApart(columns.map((n) => y[n])));
            // Two that are each other's nearest tell as much as one.
            compare(`${name} next to one another`, gap, Math.min(a[0].length, b[0].length, NEIGHBOURS) / 2);
        }
    };
    let at = 0;
    for (const [kind, size] of cpu.layout) {
        const columns = names.map((_, n) => n).filter((n) => n >= at && n < at + size && varies[n]);
        at += size;
        columns.forEach((n, i) => {
            for (const m of columns.slice(i + 1)) {
                const pair = (of: Column[], join: (p: number, q: number) => number) =>
                    of[n].map((p, row) => join(p, of[m][row]));
                const joins = [(p: number, q: number) => p + q, (p: number, q: number) => p - q];
                for (const join of [...joins, (p: number, q: number) => p * q]) {
                    compare(`${names[n]} with ${names[m]}`, gapBetween(pair(x, join), pair(y, join), same));
                }
            }
        });
        together(kind, columns);
    }
    together(
        'all attributes',
        names.map((_, n) => n).filter((n) => varies[n])
    );
    const [p, q] = [
        [a, x],
        [b, y],
    ].map(([raw, even]) => [...even, distanceFrom(middles, raw)]);
    const labels = [...names, 'the way from the middle'];
    labels.forEach((label, n) => {
        for (let m = 0; m < n; m++) {
            // Chance makes more of it than of a gap, and a roll used twice much more than chance.
            compare(`${labels[m]} by ${label}`, Math.abs(correlation(p[m], p[n]) - correlation(q[m], q[n])) / 3);
        }
    });
    return worst;
}

const low = new BVector3();
const high = new BVector3();

/**
 * How far outside the bounds a renderer culls by the farthest particle is, as a share of their size, and
 * how many times larger than the CPU's they are. They may be a few frames old, and are padded for it.
 * Undefined while there are none: the system is drawn then, whatever the camera sees.
 */
function compareBounds(
    cpu: ParticleSystem,
    gpu: ParticleSystem,
    instances: Instances
): {outside: number; ratio: number} | undefined {
    if (!gpu.getWorldBounds(low, high)) {
        return undefined;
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

/**
 * The largest bounds a case may have, as a multiple of the CPU's, in the pace that waits for them to
 * be measured. How late they are in the other, and so how large, depends on the adapter.
 */
const LOOSEST = 10;
/**
 * How many times the difference allowed still counts as {@link CaseReport.close}: a coarser sine puts
 * a particle further off, and leaves a thousand of them spread as they were.
 */
const CLOSE = {each: 5, spread: 1.5};

/**
 * Whole steps, after which both show the same moment, then frames that mostly end between two. The
 * bounds are padded for the time the GPU takes to tell where the particles are: with `prompt` a frame
 * waits for that, which makes their size the same on every adapter; without, it comes when it comes.
 */
const PACES = [
    {name: 'whole steps', deltas: [1 / 60, 1 / 60, 1 / 30], prompt: true},
    {name: 'odd frames', deltas: [1 / 60, 1 / 47, 1 / 90, 1 / 30, 1 / 144], prompt: false},
];

async function run(test: ParityCase): Promise<CaseReport> {
    const result: CaseReport = {name: test.name, ok: false, particles: 0, worst: '', bounds: 0};
    const renderers = [new BatchedRenderer('cpu', scene), new BatchedRenderer('gpu', scene)];
    const systems = (['cpu', 'gpu'] as const).map(
        (simulationTarget) => new ParticleSystem({...test.parameters(scene), scene, simulationTarget})
    );
    const undo: Array<(() => void) | undefined> = [];
    const stallsBefore = stalls;
    const fail = (error: string, close = false): CaseReport => ({...result, error, close});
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
        const {attribute} = test;
        const layouts = [cpuInstances(systems[0], renderers[0]).layout, inside.simulation.layout];
        if (attribute !== undefined) {
            const [kind, size] = attribute;
            if (!layouts.every((layout) => layout.some((has) => has[0] === kind && has[1] === size))) {
                return fail(`the instances have no ${kind} of ${size} words`);
            }
        }
        systems.forEach((system, i) => undo.push(test.start?.(system, renderers[i])));
        const at = test.at ?? [1, 2, 13, 45, 90];
        let worst: Difference = {kind: 'nothing', size: 0};
        let places = 0;
        let bounded = false;
        let near: CaseReport | undefined;
        for (const {name: pace, deltas, prompt} of PACES) {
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
                frame(renderers, delta, !software || at.includes(n));
                while (prompt && inside.simulation?.measuring) {
                    await nextTask();
                }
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
                if (systems[1].sortMode !== 'none') {
                    if (gpu.parted) {
                        return fail(`${pace}, frame ${n}: slots without a particle come before one with one`);
                    }
                    for (const [i, instances] of [cpu, gpu].entries()) {
                        const order = orderOf(systems[i], instances);
                        const found = checkOrder(order);
                        if ('late' in found) {
                            const {late} = found;
                            return fail(
                                `${pace}, frame ${n}: on the ${i === 0 ? 'CPU' : 'GPU'} number ${late} is drawn too late, ` +
                                    `by ${order[late]} after ${Math.max(...order.slice(0, late))} (${numbers})`
                            );
                        }
                        places = Math.max(places, found.places);
                    }
                }
                const betweenSteps = pace === 'odd frames';
                const found = (spread ? compareSpread : compareEach)(cpu, gpu, betweenSteps);
                const allowed = test.tolerance ?? (spread ? 0.05 : 0.002);
                if (!(found.size <= allowed)) {
                    const failure = fail(
                        `${pace}, frame ${n}: ${found.kind} differs by ${found.size.toFixed(4)} (${numbers})\n` +
                            `cpu ${text(cpu, found.cpu ?? 0)}\n     gpu ${text(gpu, found.gpu ?? 0)}`,
                        found.size <= allowed * CLOSE[spread ? 'spread' : 'each']
                    );
                    if (!failure.close) {
                        return failure;
                    }
                    // A motion that is wrong starts out close as well: the frames to come tell.
                    near ??= failure;
                }
                if (found.size > worst.size) {
                    worst = found;
                }
                const bounds = compareBounds(systems[0], systems[1], gpu);
                if (bounds === undefined) {
                    continue;
                }
                bounded = true;
                const {outside, ratio} = bounds;
                if (outside > 0) {
                    return fail(
                        `${pace}, frame ${n}: a particle is ${outside.toFixed(3)} of their size out of the bounds`
                    );
                }
                if (prompt) {
                    result.bounds = Math.max(result.bounds, ratio);
                    if (ratio > LOOSEST) {
                        return fail(`${pace}, frame ${n}: the bounds are ${ratio.toFixed(1)} times the CPU's`);
                    }
                }
            }
        }
        result.worst = `${worst.kind} ${worst.size.toExponential(1)}`;
        if (result.particles === 0) {
            return fail('no particles to compare');
        }
        if (!bounded) {
            return fail('its bounds were never measured');
        }
        if (systems[1].sortMode !== 'none' && places < 10) {
            return fail(`the particles were sorted by ${places} different numbers at most, which tells no order`);
        }
        if (near !== undefined) {
            return near;
        }
        // What is done to a system while it plays may ask for kernels it was not warmed up with.
        const warm = !test.cold && test.start === undefined && test.drive === undefined;
        if (warm && stalls > stallsBefore) {
            return fail(`${stalls - stallsBefore} pipelines were made while it played, after a warm-up`);
        }
        result.ok = true;
        return result;
    } catch (e) {
        return fail(e instanceof Error ? (e.stack ?? e.message) : String(e));
    } finally {
        undo.forEach((end) => end?.());
        systems.forEach((system) => system.dispose());
        renderers.forEach((renderer) => renderer.dispose());
    }
}

const only = query.get('only') ?? '';
const named = PARITY_CASES.filter(({name}) => name.includes(only));
const chosen = named.filter(({precise}) => !(precise && software));
report.total = chosen.length;
report.skipped = named.length - chosen.length;
for (const test of chosen) {
    // For the runner to name the case a page that does not answer any more is stuck in.
    console.debug(`case: ${test.name}`);
    report.cases.push(await run(test));
    await nextTask();
}
report.done = true;
