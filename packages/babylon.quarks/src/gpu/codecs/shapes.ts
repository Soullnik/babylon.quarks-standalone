import {
    BoxEmitFrom,
    BoxEmitter,
    CircleEmitter,
    ConeEmitFrom,
    ConeEmitter,
    DonutEmitter,
    EdgeEmitter,
    EmitterMode,
    EmitterShape,
    GridEmitter,
    GridSampling,
    HemisphereEmitter,
    PointEmitter,
    RectangleEmitter,
    ShapeTransform,
    SphereEmitter,
    Vector3,
    getValueFromEmitterMode,
} from 'quarks.core';
import {MeshSurfaceEmitter} from '../../MeshSurfaceEmitter';
import {EmitterShapeWGSL, birthSeed, customHook, withCustomCode} from '../customCode';
import type {ProgramBuilder} from '../ProgramBuilder';
import {GENERATORS, isExactly, writeVector} from './generators';

/** What the writer of a spawn's parameters reads about it. @internal */
export interface ShapeSpawn {
    /** Particles spawned, of which this run may be a part. */
    count: number;
    /** What a burst spreads its particles over, or 0 for particles that are not a burst's. */
    burstCount: number;
}

/** A shape whose start point sweeps an arc. */
type ArcShape =
    CircleEmitter | ConeEmitter | DonutEmitter | EdgeEmitter | HemisphereEmitter | RectangleEmitter | SphereEmitter;

interface ShapeContext {
    readonly program: ProgramBuilder;
    readonly spawn: ShapeSpawn;
}

const NOT_BURSTING = {isBursting: false, burstParticleCount: 0, burstParticleIndex: 0} as Parameters<
    typeof getValueFromEmitterMode
>[3];

/** A random roll of the newborn. */
const roll = ({program}: ShapeContext) => program.emit.roll();

/** A number of the shape's, read each frame. */
function number({program}: ShapeContext, read: () => number): string {
    return program.emit.frame('f32', (out, at) => {
        out[at] = read();
    });
}

/** Where along the arc a newborn starts, 0 to 1; see `getValueFromEmitterMode`. */
function arcPoint(shape: ArcShape, context: ShapeContext): string {
    const {program, spawn} = context;
    const mode = shape.mode;
    program.guard(() => shape.mode === mode);
    if (mode === EmitterMode.Loop || mode === EmitterMode.PingPong) {
        // One point for all the particles of a step: the sweep moves between steps.
        return program.record('sweep', 'f32', (out, at) => {
            out[at] = getValueFromEmitterMode(mode, shape._sweep, shape.spread, NOT_BURSTING);
        });
    }
    let point = roll(context);
    if (mode === EmitterMode.Burst) {
        const count = program.record('burstCount', 'f32', (out, at) => {
            out[at] = spawn.burstCount;
        });
        point = program.emit.let(`select(${point}, f32(index) / max(${count}, 1.0), ${count} > 0.0)`);
    }
    const spread = number(context, () => shape.spread);
    // The nudge keeps a point that lies on a multiple there, which the division can miss.
    return program.emit.let(
        `select(${point}, floor(${point} / max(${spread}, 1e-9) + 1e-5) * ${spread}, ${spread} > 0.0)`
    );
}

/** The share of a shape's radius left empty, to the power its area or volume grows by; see `shellRadius`. */
function innerShare(context: ShapeContext, shape: {thickness: number}, dimension: 2 | 3): string {
    return number(context, () => {
        const thickness = shape.thickness;
        const inner = Number.isNaN(thickness) ? 0 : 1 - Math.min(Math.max(thickness, 0), 1);
        return Math.pow(inner, dimension);
    });
}

function radius2(context: ShapeContext, shape: {thickness: number}): string {
    return `sqrt(mix(${innerShare(context, shape, 2)}, 1.0, ${roll(context)}))`;
}

/** The turn around Z a newborn starts at: its cosine and sine. */
function around(context: ShapeContext, shape: ArcShape & {arc: number}): string {
    const arc = number(context, () => shape.arc);
    return `let theta = ${arcPoint(shape, context)} * ${arc};\nlet round = vec2f(cos(theta), sin(theta));`;
}

function ball(shape: SphereEmitter | HemisphereEmitter, context: ShapeContext, height: (roll: string) => string) {
    const code = around(context, shape);
    const radius = number(context, () => Math.max(0, shape.radius));
    const up = height(roll(context));
    const inner = innerShare(context, shape, 3);
    return `${code}
let z = ${up};
way = vec3f(round * sqrt(max(0.0, 1.0 - z * z)), z);
p.position = way * (${radius} * pow(max(mix(${inner}, 1.0, ${roll(context)}), 1e-30), 0.333333333333));`;
}

function circle(shape: CircleEmitter, context: ShapeContext): string {
    const code = around(context, shape);
    const radius = number(context, () => Math.max(0, shape.radius));
    return `${code}
way = vec3f(round, 0.0);
p.position = way * (${radius} * ${radius2(context, shape)});`;
}

/** Cosine of the widest tilt a cone's volume is laid out at; ConeEmitter's MIN_VOLUME_COS. */
const MIN_VOLUME_COS = 0.017452406437283376;

/** The cone's half angle, as it is used: ConeEmitter holds it within a quarter turn. */
const opening = ({angle}: ConeEmitter) => Math.min(Math.max(angle, 0), Math.PI / 2);

const volumeLength = ({length}: ConeEmitter) => (Number.isFinite(length) ? Math.max(0, length) : 0);

function cone(shape: ConeEmitter, context: ShapeContext): string {
    const {program} = context;
    const emitFrom = shape.emitFrom;
    program.guard(() => shape.emitFrom === emitFrom);
    const code = [around(context, shape)];
    const radius = number(context, () => Math.max(0, shape.radius));
    // The slope of the outermost direction: a square of it still fits a 32-bit float at 90 degrees.
    const slope = number(context, () => Math.tan(opening(shape)));
    code.push(`let reach = ${radius2(context, shape)};
let lean = reach * ${slope};
let straight = 1.0 / sqrt(1.0 + lean * lean);
way = vec3f(round * (lean * straight), straight);
p.position = vec3f(round * (reach * ${radius}), 0.0);`);
    if (emitFrom === ConeEmitFrom.Volume) {
        const length = number(context, () => volumeLength(shape));
        code.push(`p.position += way * (${roll(context)} * ${length} / max(straight, ${MIN_VOLUME_COS}));`);
    }
    return code.join('\n');
}

function donut(shape: DonutEmitter, context: ShapeContext): string {
    const code = around(context, shape);
    const radius = number(context, () => Math.max(0, shape.radius));
    const tube = number(context, () => Math.max(0, shape.donutRadius));
    return `${code}
let phi = ${roll(context)} * 6.28318530718;
way = vec3f(round * cos(phi), sin(phi));
p.position = vec3f(round * ${radius}, 0.0) + way * (${tube} * ${radius2(context, shape)});`;
}

function edge(shape: EdgeEmitter, context: ShapeContext): string {
    const radius = number(context, () => shape.radius);
    return `way = vec3f(0.0, 1.0, 0.0);
p.position = vec3f((${arcPoint(shape, context)} * 2.0 - 1.0) * ${radius}, 0.0, 0.0);`;
}

function rectangle(shape: RectangleEmitter, context: ShapeContext): string {
    const width = number(context, () => Math.max(0, shape.width));
    const height = number(context, () => Math.max(0, shape.height));
    return `let w = ${width};
let h = ${height};
let along = ${arcPoint(shape, context)} * 2.0 * (w + h);
var rim = vec2f(-w * 0.5, h * 0.5 - (along - 2.0 * w - h));
way = vec3f(-1.0, 0.0, 0.0);
if (along < w) {
    rim = vec2f(along - w * 0.5, -h * 0.5);
    way = vec3f(0.0, -1.0, 0.0);
} else if (along < w + h) {
    rim = vec2f(w * 0.5, along - w - h * 0.5);
    way = vec3f(1.0, 0.0, 0.0);
} else if (along < 2.0 * w + h) {
    rim = vec2f(w * 0.5 - (along - w - h), h * 0.5);
    way = vec3f(0.0, 1.0, 0.0);
}
if (rim.x != 0.0 || rim.y != 0.0) {
    way = vec3f(normalize(rim), 0.0);
}
p.position = vec3f(rim * ${radius2(context, shape)}, 0.0);`;
}

function point(_shape: PointEmitter, context: ShapeContext): string {
    return `let theta = ${roll(context)} * 6.28318530718;
let z = 2.0 * ${roll(context)} - 1.0;
way = vec3f(vec2f(cos(theta), sin(theta)) * sqrt(max(0.0, 1.0 - z * z)), z);`;
}

function box(shape: BoxEmitter, context: ShapeContext): string {
    const {program} = context;
    const emitFrom = shape.emitFrom;
    program.guard(() => shape.emitFrom === emitFrom);
    const half = program.emit.frame('vec3f', (out, at) => {
        out[at] = shape.width / 2;
        out[at + 1] = shape.height / 2;
        out[at + 2] = shape.depth / 2;
    });
    const code = [`var place = vec3f(${roll(context)}, ${roll(context)}, ${roll(context)}) * 2.0 - 1.0;`];
    if (emitFrom !== BoxEmitFrom.Volume) {
        const thickness = program.emit.frame('vec3f', (out, at) => {
            for (let i = 0; i < 3; i++) {
                out[at + i] = Math.min(shape.boxThickness[i], 1);
            }
        });
        const axis = emitFrom === BoxEmitFrom.Shell ? 'axis' : '(axis + 1u) % 3u';
        // On the face of one axis, or of two for an edge; half the time sunk into its thickness.
        const surface = (which: string) => `{
    let a = ${which};
    let sink = select(0.0, 2.0 * ${thickness}[a] * ${roll(context)}, ${thickness}[a] > 0.0 && ${roll(context)} >= 0.5);
    place[a] = select(1.0, -1.0, ${roll(context)} < 0.5) * (1.0 - sink);
}`;
        code.push(`let axis = min(u32(${roll(context)} * 3.0), 2u);`, surface(axis));
        if (emitFrom === BoxEmitFrom.Edge) {
            code.push(surface('(axis + 2u) % 3u'));
        }
    }
    code.push(`way = vec3f(0.0, 0.0, 1.0);\np.position = place * ${half};`);
    return code.join('\n');
}

const wholeCells = (cells: number) => (Number.isFinite(cells) ? Math.max(1, Math.floor(cells)) : 1);

function grid(shape: GridEmitter, context: ShapeContext): string {
    const {program, spawn} = context;
    const sampling = shape.sampling;
    program.guard(() => shape.sampling === sampling);
    const layout = program.emit.frame('vec4f', (out, at) => {
        out[at] = wholeCells(shape.column);
        out[at + 1] = wholeCells(shape.row);
        out[at + 2] = shape.width;
        out[at + 3] = shape.height;
    });
    let cell = `floor(vec2f(${roll(context)}, ${roll(context)}) * ${layout}.xy)`;
    let count = '';
    if (sampling === GridSampling.Sequential) {
        // The first cell of the whole spawn; a run of it further on counts from its own index.
        const first = program.record('firstCell', 'u32', (_, at, integers) => {
            const cells = wholeCells(shape.column) * wholeCells(shape.row);
            integers[at] = shape._takeCells(spawn.count, cells);
        });
        count = `let columns = u32(${layout}.x);
let cell = (${first} + index) % (columns * u32(${layout}.y));\n`;
        cell = 'vec2f(f32(cell % columns), f32(cell / columns))';
    }
    return `${count}way = vec3f(0.0, 0.0, 1.0);
p.position = vec3f(((${cell} + 0.5) / ${layout}.xy - 0.5) * ${layout}.zw, 0.0);`;
}

function meshSurface(shape: MeshSurfaceEmitter, context: ShapeContext): string {
    const {program} = context;
    const triangles = shape._triangleTable();
    program.guard(() => shape._triangleTable() === triangles);
    if (triangles === null) {
        return 'way = vec3f(0.0, 0.0, 1.0);';
    }
    const table = program.staticTable(triangles);
    const count = triangles.length / MeshSurfaceEmitter._TRIANGLE_WORDS;
    // Each triangle: the share of the area up to its end, a corner and the two edges from it.
    const read = (offset: number) =>
        `bitcast<vec3f>(vec3u(tables[at + ${offset}u], tables[at + ${offset + 1}u], tables[at + ${offset + 2}u]))`;
    const lastTriangle = program.emit.frame('u32', (_, at, integers) => {
        integers[at] = count - 1;
    });
    return `let share = ${roll(context)};
var low = 0u;
var last = ${lastTriangle};
while (low < last) {
    let middle = (low + last) / 2u;
    if (share < bitcast<f32>(tables[${table}u + middle * 10u])) {
        last = middle;
    } else {
        low = middle + 1u;
    }
}
let at = ${table}u + low * 10u;
var weights = vec2f(${roll(context)}, ${roll(context)});
if (weights.x + weights.y > 1.0) {
    weights = 1.0 - weights;
}
let first = ${read(4)};
let second = ${read(7)};
p.position = ${read(1)} + first * weights.x + second * weights.y;
way = cross(second, first);
way /= max(length(way), 1e-30);`;
}

const vector = new Vector3();

/**
 * A shape of the author's own, by the WGSL its class has. It sends the newborn at its start speed,
 * which `way` then has; but where that hides the way from the axis a mesh is turned about, at a speed
 * of 1, as `ParticleSpawner` has it.
 */
function customShape(shape: EmitterShape, {program}: ShapeContext): string {
    const {type} = shape;
    const atFullSpeed = !program.hasState('axis');
    return (
        withCustomCode(program, shape, type, 'an emitter shape', (wgsl: EmitterShapeWGSL) => {
            const site = {program, kernel: program.emit, owner: shape, name: type, generators: GENERATORS};
            const hook = customHook(site, wgsl, {
                name: 'Initialize',
                code: wgsl.initialize,
                writable: {
                    position: {type: 'vec3f', value: 'p.position'},
                    velocity: {type: 'vec3f', value: 'way'},
                },
                readable: {startSpeed: {type: 'f32', value: atFullSpeed ? 'speed' : '1.0'}},
                steps: false,
                seed: () => birthSeed(program),
            });
            // How far that reaches is known once it has been measured.
            program.opensBounds = true;
            return `${hook?.code ?? ''}${atFullSpeed ? '\nspeed = 1.0;' : ''}`;
        }) ?? ''
    );
}

/** The shape's own transform, the last thing it does to a newborn. */
function transform(read: () => ShapeTransform | undefined, {program}: ShapeContext, isCustom: boolean): string {
    const present = read() !== undefined;
    program.guard(() => (read() !== undefined) === present);
    if (!present) {
        return '';
    }
    const matrix = program.emit.frame('mat4x3f', (out, at) => {
        const {position, rotation, scale} = read()!;
        for (let i = 0; i < 3; i++) {
            vector.set(i === 0 ? scale.x : 0, i === 1 ? scale.y : 0, i === 2 ? scale.z : 0);
            writeVector(out, at + i * 3, vector.applyQuaternion(rotation));
        }
        writeVector(out, at + 9, position);
    });
    const code = `p.position = ${matrix} * vec4f(p.position, 1.0);
way = ${matrix} * vec4f(way, 0.0);
way /= max(length(way), 1e-30);`;
    // A custom one's way has the speed in it.
    return isCustom ? `let sent = length(way);\n${code}\nway *= sent;` : code;
}

/** What a stock shape is written with. */
interface ShapeCodec<T> {
    code(shape: T, context: ShapeContext): string;
    /** No farther from the shape's origin does it start a particle, before its transform. */
    reach(shape: T): number;
}

const byRadius = (shape: {radius: number}) => Math.abs(shape.radius);

/** Each stock shape with its codec, by its class: a type string can be shared by another. */
const SHAPES: ReadonlyArray<[new (...args: never[]) => EmitterShape, ShapeCodec<never>]> = [
    [BoxEmitter, {code: box, reach: (shape: BoxEmitter) => Math.hypot(shape.width, shape.height, shape.depth) / 2}],
    [CircleEmitter, {code: circle, reach: byRadius}],
    [
        ConeEmitter,
        {
            code: cone,
            reach: (shape: ConeEmitter) =>
                byRadius(shape) +
                (shape.emitFrom === ConeEmitFrom.Volume
                    ? volumeLength(shape) / Math.max(Math.cos(opening(shape)), MIN_VOLUME_COS)
                    : 0),
        },
    ],
    [DonutEmitter, {code: donut, reach: (shape: DonutEmitter) => byRadius(shape) + Math.abs(shape.donutRadius)}],
    [EdgeEmitter, {code: edge, reach: byRadius}],
    [GridEmitter, {code: grid, reach: (shape: GridEmitter) => Math.hypot(shape.width, shape.height) / 2}],
    [
        HemisphereEmitter,
        {code: (shape: HemisphereEmitter, context) => ball(shape, context, (value) => value), reach: byRadius},
    ],
    [MeshSurfaceEmitter, {code: meshSurface, reach: (shape: MeshSurfaceEmitter) => shape._reach()}],
    [PointEmitter, {code: point, reach: () => 0}],
    [
        RectangleEmitter,
        {code: rectangle, reach: (shape: RectangleEmitter) => Math.hypot(shape.width, shape.height) / 2},
    ],
    [
        SphereEmitter,
        {
            code: (shape: SphereEmitter, context) => ball(shape, context, (value) => `2.0 * ${value} - 1.0`),
            reach: byRadius,
        },
    ],
];

type TransformedShape = EmitterShape & {transform?: ShapeTransform};

const codecOf = (shape: EmitterShape) => SHAPES.find(([type]) => isExactly(shape, type))?.[1];

/** Whether `shape` has a class of the author's own. @internal */
export const isCustomShape = (shape: EmitterShape): boolean => codecOf(shape) === undefined;

/**
 * How far from the emitter `shape`, one {@link shapeCode} writes, starts a particle at the most; as
 * if from one point for a custom one, which has the bounds open instead.
 * @internal
 */
export function shapeReach(shape: TransformedShape): number {
    const reach = codecOf(shape)?.reach(shape as never) ?? 0;
    const {transform} = shape;
    if (transform === undefined) {
        return reach;
    }
    const {position, scale} = transform;
    return position.length() + reach * Math.max(Math.abs(scale.x), Math.abs(scale.y), Math.abs(scale.z));
}

/**
 * The code that puts the newborn where the shape starts it, `p.position`, and gives the unit
 * vector it is sent along, `way`; or a reason why it cannot. That of a custom shape reads the start
 * `speed`, and leaves there what `way` is still to be scaled by.
 * @internal
 */
export function shapeCode(program: ProgramBuilder, spawn: ShapeSpawn, read: () => TransformedShape): string {
    const shape = read();
    program.guard(() => read() === shape);
    const codec = codecOf(shape);
    const context = {program, spawn};
    return [
        codec === undefined ? customShape(shape, context) : codec.code(shape as never, context),
        transform(() => shape.transform, context, codec === undefined),
    ]
        .filter(Boolean)
        .join('\n');
}
