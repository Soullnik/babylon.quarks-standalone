import {
    AxisAngleGenerator,
    ColorGenerator,
    ColorRange,
    ConstantColor,
    EmitterFrame,
    EulerGenerator,
    FunctionColorGenerator,
    Gradient,
    Matrix4,
    Particle,
    Quaternion,
    RandomColor,
    RandomColorBetweenGradient,
    RandomQuatGenerator,
    StretchedBillBoardSettings,
    SubEmitterInheritMask,
    Vector3,
    Vector3Function,
    Vector3Generator,
    Vector4,
} from 'quarks.core';
import {alignsBillboards, takesPivotAndSizeLimits} from '../batchKey';
import {STRETCHED_LENGTH_FACTOR} from '../batchSettings';
import type {InstanceAttribute} from '../instancePack';
import {firstCamera, LineOfSight, meanScale} from '../lineOfSight';
import type {ParticleSystem} from '../ParticleSystem';
import {SpriteBatch, STRETCH_DIRECTION_ONLY} from '../SpriteBatch';
import {validRenderAlignment} from '../system/normalize';
import type {SpawnOverrides} from '../system/ParticleSpawner';
import {BIRTH_DUE} from '../system/PlayEmission';
import {SIMULATION_STEP} from '../system/SimulationClock';
import {RenderMode} from '../VFXBatch';
import {behaviorCode, keepDeparted} from './codecs/behaviors';
import {
    eulerSigns,
    hasEnds,
    isExactly,
    ScalarGenerator,
    writeColor,
    writeEnds,
    writeUnitAxis,
    writeVector,
} from './codecs/generators';
import {isCustomShape, shapeCode, ShapeSpawn} from './codecs/shapes';
import {WORKGROUP_SIZE} from './ComputeDevice';
import {namesField} from './customCode';
import type {RollBook} from './gpuRandom';
import {lifeInSteps, STEPS_PER_SECOND} from './LifeLedger';
import {HEADER, Look, LOOKS, ProgramBuilder, RECORD} from './ProgramBuilder';
import {DEAD_KEY} from './sortKernels';
import {wgslFunctions} from './wgslLibrary';

/**
 * What the parameters of a spawn record are written from: set before the record is, read by the
 * writers the program registered.
 * @internal
 */
export interface SpawnSource extends ShapeSpawn {
    /** Where in its cycle the emission is, which the start values are read at. */
    timeRatio: number;
    /** The frame the particles are born in. */
    matrix: Matrix4;
    /** Where a run spread along the emitter's path starts, in place of the frame's position. */
    from: Vector3 | undefined;
    /** How far along the path from there to the frame's position the first particle is, 0 to 1. */
    pathStart: number;
    /** How much farther each next one is. */
    pathStep: number;
    overrides: SpawnOverrides | undefined;
    /** The particle a sub emission follows, with what it hands down; see `SubEmitterInheritMask`. */
    parent: Particle | undefined;
    inherit: number;
}

/** Which of a spawn's places and velocities are overridden, as bits of a word. */
const PLACED = 1;
const ADDS_SHAPE = 2;
const SENT = 4;
const PLACED_IN_WORLD = 8;
const SENT_IN_WORLD = 16;

/** How the particles of a program with a `sortMode` are sorted. @internal */
export interface SortOrder {
    /** By their age; else by how far they are from the camera. */
    readonly byAge: boolean;
    /**
     * Whether the ages are whole steps that fit into 16 bits, so that sorting by those will do. Set
     * before the frame's parameters are written, which tell the update kernel.
     */
    shortAges: boolean;
}

/** The kernels of a system simulated on the GPU, with what writes their parameters. @internal */
export interface SimulationProgram {
    readonly builder: ProgramBuilder;
    /** The frame the step parameters are written in, to refresh first when `builder.readsFrame`. */
    readonly frame: EmitterFrame;
    /** WGSL of the kernel that writes newborns. */
    readonly emitSource: string;
    /** WGSL of the kernel that steps the particles and writes their instances. */
    readonly updateSource: string;
    /** Whether each kernel reads the tables, in which case it must be given them. */
    readonly emitReadsTables: boolean;
    readonly updateReadsTables: boolean;
    /** What each instance holds, in order. */
    readonly layout: readonly InstanceAttribute[];
    /** Floats an instance takes. */
    readonly instanceWords: number;
    /** Words a particle takes. */
    readonly particleWords: number;
    /** Words a spawn record takes. */
    readonly recordWords: number;
    /** Whether the particles are held in a ring buffer once their life is over. */
    readonly ring: boolean;
    /** Whether every step makes a particle older by one: its age is never a fraction. */
    readonly wholeAges: boolean;
    /** What the update kernel writes the keys by that its instances are sorted by, if they are. */
    readonly sort: SortOrder | undefined;
}

const vector = new Vector3();
const translation = new Vector3();
const scale = new Vector3();
const turn = new Quaternion();
const colorEnd = new Vector4();
/** Doubles, as a life rounded to a float can last a step more or less. */
const ends = new Float64Array(2);
const stretch = new Float64Array(9);
const sight = new LineOfSight();
const NO_MEMORY: number[] = [];

type ColorStart = ColorGenerator | FunctionColorGenerator;

/** Writes the two colours a start colour is rolled between at `t`; false for a generator of its own kind. */
function writeColorEnds(generator: ColorStart, t: number, out: Float32Array, at: number): boolean {
    if (isExactly(generator, ConstantColor)) {
        writeColor(out, at, generator.color);
        writeColor(out, at + 4, generator.color);
    } else if (isExactly(generator, ColorRange) || isExactly(generator, RandomColor)) {
        writeColor(out, at, generator.a);
        writeColor(out, at + 4, generator.b);
    } else if (isExactly(generator, Gradient)) {
        writeColor(out, at, generator.genColor(NO_MEMORY, colorEnd, t));
        writeColor(out, at + 4, colorEnd);
    } else if (isExactly(generator, RandomColorBetweenGradient)) {
        writeColor(out, at, generator.gradient1.genColor(NO_MEMORY, colorEnd, t));
        writeColor(out, at + 4, generator.gradient2.genColor(NO_MEMORY, colorEnd, t));
    } else {
        return false;
    }
    return true;
}

const colorScratch = new Float32Array(8);

/** Notes a start value whose generator has no two ends, and has the program rebuilt once it has. */
function needsEnds(builder: ProgramBuilder, name: string, known: () => boolean): void {
    const now = known();
    builder.guard(() => known() === now);
    if (!now) {
        builder.reject(`${name}: a generator of its own kind`);
    }
}

/**
 * A roll for each of the three generators `read` returns, the same for those that are one: it
 * keeps the last choice it made, which the CPU then reads for each of them.
 */
function sharedRolls(builder: ProgramBuilder, read: () => readonly [unknown, unknown, unknown]): string[] {
    const sharing = () => {
        const [x, y, z] = read();
        return Number(x === y) + 2 * Number(x === z) + 4 * Number(y === z);
    };
    const written = sharing();
    builder.guard(() => sharing() === written);
    const x = builder.emit.roll();
    const y = written & 1 ? x : builder.emit.roll();
    return [x, y, written & 2 ? x : written & 4 ? y : builder.emit.roll()];
}

/** The number generator of a start size or rotation that is one. */
const asScalar = (generator: {type: string}) => generator as ScalarGenerator;

/** The code that gives `size` between the two ends each axis is rolled between, times what the parent hands down. */
function startSize(system: ParticleSystem, builder: ProgramBuilder, spawn: SpawnSource, worldSpace: boolean): string {
    const {emit} = builder;
    const perAxis = system.startSize.type === 'vec3function';
    const read = () => system.startSize as ScalarGenerator | Vector3Generator;
    builder.guard(() => (read().type === 'vec3function') === perAxis);
    needsEnds(builder, 'startSize', () => {
        const generator = read();
        if (generator.type !== 'vec3function') {
            return hasEnds(generator);
        }
        return (
            isExactly(generator, Vector3Function) &&
            hasEnds(generator.x) &&
            hasEnds(generator.y) &&
            hasEnds(generator.z)
        );
    });
    const write = (end: 0 | 1) => (out: Float32Array, at: number) => {
        const generator = read();
        const size = spawn.overrides?.size;
        for (let axis = 0; axis < 3; axis++) {
            if (size !== undefined) {
                ends[end] = size;
            } else {
                const source =
                    generator.type === 'vec3function'
                        ? (generator as Vector3Function)[axis === 0 ? 'x' : axis === 1 ? 'y' : 'z']
                        : generator;
                writeEnds(source, spawn.timeRatio, ends, 0);
            }
            out[at + axis] = ends[end];
        }
        if (spawn.parent !== undefined && spawn.inherit & SubEmitterInheritMask.size) {
            const {x, y, z} = spawn.parent.size;
            out[at] *= x;
            out[at + 1] *= y;
            out[at + 2] *= z;
        }
        if (worldSpace) {
            const e = spawn.matrix.elements;
            out[at] *= Math.hypot(e[0], e[1], e[2]);
            out[at + 1] *= Math.hypot(e[4], e[5], e[6]);
            out[at + 2] *= Math.hypot(e[8], e[9], e[10]);
        }
    };
    const low = builder.record('smallest', 'vec3f', write(0));
    const high = builder.record('largest', 'vec3f', write(1));
    const axes = () => {
        const {x, y, z} = read() as Vector3Function;
        return [x, y, z] as const;
    };
    const rolls = `vec3f(${perAxis ? sharedRolls(builder, axes).join(', ') : emit.roll()})`;
    const size = `mix(${low}, ${high}, ${rolls})`;
    return `p.startSize = ${worldSpace ? `abs(${size})` : size};`;
}

/**
 * The two ends of a number the start values are rolled between, and the `roll`: an expression. `name`
 * is the setting's, with the generator's after a dot where it has several.
 */
function startValue(
    builder: ProgramBuilder,
    spawn: SpawnSource,
    name: string,
    read: () => ScalarGenerator,
    {roll = builder.emit.roll(), atStart = false} = {}
): string {
    needsEnds(builder, name.split('.')[0], () => hasEnds(read()));
    const range = builder.record(name, 'vec2f', (out, at) => {
        writeEnds(read(), atStart ? 0 : spawn.timeRatio, out, at);
    });
    return `mix(${range}.x, ${range}.y, ${roll})`;
}

/**
 * The code that gives a newborn's rotation, `p.rotation` or `p.turn`, as the shape has just placed
 * it at `p.position` and sends it along `way`.
 */
function startRotation(system: ParticleSystem, builder: ProgramBuilder, spawn: SpawnSource, isMesh: boolean): string {
    const {emit} = builder;
    const generator = system.startRotation;
    const isTurn = generator.type === 'rotation';
    if (!isTurn) {
        builder.guard(() => system.startRotation.type !== 'rotation');
        const angle = startValue(builder, spawn, 'startRotation', () => asScalar(system.startRotation));
        if (!isMesh) {
            return `p.rotation = ${angle};`;
        }
        if (!builder.hasState('axis')) {
            return `p.turn = axisAngle(vec3f(0.0, 0.0, 1.0), ${angle});`;
        }
        // Square to Z and to the way the particle is sent or, for one sent along Z, to where it
        // starts; `emissionAxis` in the spawner.
        return `var axis = vec3f(-way.y, way.x, 0.0) / max(length(way), 1e-30);
if (dot(axis, axis) < 0.01) {
    axis = vec3f(-p.position.y, p.position.x, 0.0);
}
if (dot(axis, axis) < 0.01) {
    axis = vec3f(0.0, 1.0, 0.0);
}
p.axis = normalize(axis);
p.turn = axisAngle(p.axis, ${angle});`;
    }
    builder.guard(() => system.startRotation === generator);
    let code: string;
    if (isExactly(generator, EulerGenerator)) {
        if (!isMesh) {
            return `p.rotation = ${startValue(builder, spawn, 'startRotation', () => generator.angleZ)};`;
        }
        const order = generator.euler.order;
        builder.guard(() => generator.euler.order === order);
        const signs = eulerSigns(order);
        if (signs === undefined) {
            builder.reject(`startRotation: the rotation order ${order}`);
            return '';
        }
        const rolls = sharedRolls(builder, () => [generator.angleX, generator.angleY, generator.angleZ]);
        const angles = (['angleX', 'angleY', 'angleZ'] as const).map((axis, i) =>
            startValue(builder, spawn, `startRotation.${axis}`, () => generator[axis], {roll: rolls[i]})
        );
        code = `eulerTurn(vec3f(${angles.join(', ')}), ${signs})`;
    } else if (isExactly(generator, AxisAngleGenerator)) {
        const axis = builder.record('startAxis', 'vec3f', (out, at) => writeUnitAxis(out, at, generator.axis));
        code = `axisAngle(${axis}, ${startValue(builder, spawn, 'startRotation', () => generator.angle)})`;
    } else if (isExactly(generator, RandomQuatGenerator)) {
        const rolls = [emit.roll(), emit.roll(), emit.roll()];
        code = `randomTurn(vec3f(${rolls.join(', ')}))`;
    } else {
        builder.reject('startRotation: a generator of its own kind');
        return '';
    }
    // A flat quad only shows the part of a turn that is about Z.
    return isMesh ? `p.turn = ${code};` : `let turn = ${code};\np.rotation = 2.0 * angleOf(turn.z, turn.w);`;
}

/**
 * The two ends a newborn's life is rolled between, in steps. The first of the record's parameters:
 * the simulation reads them back there to know when each particle dies.
 */
function startLife(system: ParticleSystem, builder: ProgramBuilder, spawn: SpawnSource): string {
    needsEnds(builder, 'startLife', () => hasEnds(system.startLife));
    return builder.record('life', 'vec2f', (out, at) => {
        const {overrides, parent, inherit} = spawn;
        if (overrides?.life !== undefined) {
            ends[0] = ends[1] = overrides.life;
        } else {
            writeEnds(system.startLife, spawn.timeRatio, ends, 0);
        }
        if (parent !== undefined && inherit & SubEmitterInheritMask.lifetime && parent.life > 0) {
            const left = Math.max(0, 1 - parent.age / parent.life);
            ends[0] *= left;
            ends[1] *= left;
        }
        const [low, high] = ends;
        if (low === high) {
            out[at] = out[at + 1] = lifeInSteps(low);
        } else if (!Number.isFinite(low) || !Number.isFinite(high)) {
            // Between a number and infinity every life is infinite.
            out[at] = out[at + 1] = lifeInSteps(low + high);
        } else {
            out[at] = low * STEPS_PER_SECOND;
            out[at + 1] = high * STEPS_PER_SECOND;
        }
    });
}

/** The body of the emit kernel, from the particle's seed to its first state. */
function emitBody(
    system: ParticleSystem,
    builder: ProgramBuilder,
    spawn: SpawnSource,
    life: string,
    isMesh: boolean,
    alongVelocity: boolean
): string {
    const {emit} = builder;
    const worldSpace = system.worldSpace;
    const alignment = system.rendererSettings.renderAlignment ?? 'simulation';
    const code: string[] = [];

    code.push(`p.life = max(${life}.x + (${life}.y - ${life}.x) * ${emit.lifeRoll()}, 0.001);`);

    needsEnds(builder, 'startColor', () => writeColorEnds(system.startColor, 0, colorScratch, 0));
    const color = (end: 0 | 4) =>
        builder.record(`startColor${end}`, 'vec4f', (out, at) => {
            if (spawn.overrides?.color !== undefined) {
                writeColor(out, at, spawn.overrides.color);
            } else {
                writeColorEnds(system.startColor, spawn.timeRatio, colorScratch, 0);
                for (let i = 0; i < 4; i++) {
                    out[at + i] = colorScratch[end + i];
                }
            }
            if (spawn.parent !== undefined && spawn.inherit & SubEmitterInheritMask.color) {
                const {x, y, z, w} = spawn.parent.color;
                out[at] *= x;
                out[at + 1] *= y;
                out[at + 2] *= z;
                out[at + 3] *= w;
            }
        });
    code.push(`p.startColor = mix(${color(0)}, ${color(4)}, ${emit.roll()});`);
    code.push(startSize(system, builder, spawn, worldSpace));
    code.push(
        `p.tile = ${startValue(builder, spawn, 'startTileIndex', () => system.startTileIndex, {atStart: true})};`
    );

    code.push('var way = vec3f(0.0);');
    const placing = [`{\n${shapeCode(builder, spawn, () => system.emitterShape)}\n}`];
    const scalesShape = system.scalingMode === 'shape';
    builder.guard(() => (system.scalingMode === 'shape') === scalesShape);
    if (scalesShape) {
        const shapeScale = emit.frame('vec3f', (out, at) => writeVector(out, at, system.emitter.shapeScale));
        placing.push(`p.position *= ${shapeScale};\nway = scaleDirection(way, ${shapeScale});`);
    }
    const speed = `var speed = ${startValue(builder, spawn, 'startSpeed', () => system.startSpeed)};`;
    placing[isCustomShape(system.emitterShape) ? 'unshift' : 'push'](speed);
    code.push(...placing);

    const given = builder.record('given', 'u32', (_, at, integers) => {
        const {overrides} = spawn;
        integers[at] =
            overrides === undefined
                ? 0
                : (overrides.position !== undefined ? PLACED : 0) |
                  (overrides.addShapePosition ? ADDS_SHAPE : 0) |
                  (overrides.velocity !== undefined ? SENT : 0) |
                  (overrides.worldPosition !== undefined ? PLACED_IN_WORLD : 0) |
                  (overrides.worldVelocity !== undefined ? SENT_IN_WORLD : 0);
    });
    const override = (name: 'position' | 'velocity' | 'worldPosition' | 'worldVelocity') =>
        builder.record(name, 'vec3f', (out, at) =>
            writeVector(out, at, spawn.overrides?.[name] ?? vector.set(0, 0, 0))
        );
    code.push(`if ((${given} & ${PLACED}u) != 0u) {
    p.position = select(vec3f(0.0), p.position, (${given} & ${ADDS_SHAPE}u) != 0u) + ${override('position')};
}
if ((${given} & ${SENT}u) != 0u) {
    way = ${override('velocity')};
    speed = 1.0;
}`);

    if (isMesh) {
        builder.state('turn', 'vec4f', {words: [0, 0, 0, 1]});
    } else {
        builder.state('rotation', 'f32');
    }
    code.push(`{\n${startRotation(system, builder, spawn, isMesh)}\n}`);
    code.push('p.velocity = way * speed;');

    const aligns = system.alignToDirection === true;
    builder.guard(() => (system.alignToDirection === true) === aligns);
    if (aligns && isMesh) {
        let along = 'normalize(p.velocity)';
        if (alignment === 'world') {
            along = `rotate(${along}, ${builder.record('worldTurn', 'vec4f', (out, at) => {
                spawn.matrix.decompose(translation, turn, scale);
                writeColor(out, at, turn);
            })})`;
        }
        code.push(`if (dot(p.velocity, p.velocity) > 0.0) {
    p.turn = qmul(turnFromZ(${along}), p.turn);
}`);
    } else if (aligns) {
        code.push(`if (p.velocity.x != 0.0 || p.velocity.y != 0.0) {
    p.rotation += angleOf(-p.velocity.x, p.velocity.y);
}`);
    }

    // The parent particle's turn, then the emitter's for a mesh that takes it along into the world.
    const inheritsTurn = () => spawn.parent !== undefined && (spawn.inherit & SubEmitterInheritMask.rotation) !== 0;
    if (isMesh) {
        const bornTurn = builder.record('bornTurn', 'vec4f', (out, at) => {
            const parentTurn = inheritsTurn() ? spawn.parent!.rotation : undefined;
            if (worldSpace && alignment === 'simulation') {
                spawn.matrix.decompose(translation, turn, scale);
            } else {
                turn.set(0, 0, 0, 1);
            }
            if (parentTurn instanceof Quaternion) {
                turn.multiply(parentTurn);
            }
            writeColor(out, at, turn);
        });
        code.push(`p.turn = qmul(${bornTurn}, p.turn);`);
    } else {
        const bornAngle = builder.record('bornAngle', 'f32', (out, at) => {
            const parentTurn = inheritsTurn() ? spawn.parent!.rotation : undefined;
            out[at] = typeof parentTurn === 'number' ? parentTurn : 0;
        });
        code.push(`p.rotation += ${bornAngle};`);
    }

    if (worldSpace) {
        const matrix = builder.record('matrix', 'mat4x3f', (out, at) => {
            const e = spawn.matrix.elements;
            for (let column = 0; column < 4; column++) {
                for (let row = 0; row < 3; row++) {
                    out[at + column * 3 + row] = e[column * 4 + row];
                }
            }
            if (spawn.from !== undefined) {
                writeVector(out, at + 9, spawn.from);
            }
        });
        const path = builder.record('path', 'vec3f', (out, at) => {
            const {from} = spawn;
            const e = spawn.matrix.elements;
            out[at] = from === undefined ? 0 : e[12] - from.x;
            out[at + 1] = from === undefined ? 0 : e[13] - from.y;
            out[at + 2] = from === undefined ? 0 : e[14] - from.z;
        });
        const along = builder.record('along', 'vec2f', (out, at) => {
            out[at] = spawn.pathStart;
            out[at + 1] = spawn.pathStep;
        });
        code.push(`p.position = ${matrix} * vec4f(p.position, 1.0) + ${path} * clamp(${along}.x + f32(index) * ${along}.y, 0.0, 1.0);
p.velocity = ${matrix} * vec4f(p.velocity, 0.0);
if ((${given} & ${PLACED_IN_WORLD}u) != 0u) {
    p.position = ${override('worldPosition')};
}
if ((${given} & ${SENT_IN_WORLD}u) != 0u) {
    p.velocity = ${override('worldVelocity')};
}`);
    }
    code.push('p.previousPosition = p.position;');
    if (builder.scalesSpeed) {
        code.push('p.speedModifier = 1.0;');
    }
    code.push(...builder.keptLooks.map((look) => `p.${look} = p.${LOOKS[look][1]};`));
    for (const birth of builder.births) {
        code.push(`{\n${birth}\n}`);
    }
    code.push(snapshotLooks(builder));
    if (builder.movesNewborns) {
        code.push('p.previousPosition = p.position;');
    }
    if (alongVelocity) {
        code.push('p.previousMotion = p.velocity;');
    }
    return code.filter(Boolean).join('\n');
}

/** What a step does after the behaviors: the motion, the age and the end of life. */
function integrateCode(system: ParticleSystem, builder: ProgramBuilder, ring: boolean): string {
    const move = `p.position += p.velocity * (DT${builder.scalesSpeed ? ' * p.speedModifier' : ''});`;
    if (!ring) {
        // One held for a birth due in the next step stays for that step alone, unless it was ended
        // before its time.
        const held = builder.step('f32', (out, at) => (out[at] = system._births === BIRTH_DUE ? 1 : 0), 'held');
        return `${move}
p.age += 1.0;
if (p.age >= life + ${held}) {
    p.life = 0.0;
    break;
}`;
    }
    // A particle past its end has no last step to be carried on along: the behaviors leave it be.
    const still = [
        builder.hasState('spin') && 'p.spin = 0.0;',
        builder.hasState('spinTurn') && 'p.spinTurn = vec4f(0.0);',
    ]
        .filter(Boolean)
        .join(' ');
    const pauses = system.ringBufferMode === 'pauseUntilReplaced';
    builder.guard(() => (system.ringBufferMode === 'pauseUntilReplaced') === pauses);
    if (pauses) {
        return `if (p.age < life) {
    ${move}
    p.age = min(p.age + 1.0, life);
} else {
    ${still}
}`;
    }
    // The jump back is no motion to carry a look on along.
    const looks = snapshotLooks(builder);
    const range = builder.update.frame('vec2f', (out, at) => {
        const {loopStart, loopEnd} = system._ringBufferStep()!;
        out[at] = loopStart;
        out[at + 1] = loopEnd;
    });
    // Sent back into its life past the end of the loop, or held at a loop of no length, where the
    // behaviors go on turning it unless that is the end of its life.
    return `let begin = ${range}.x * life;
let end = max(${range}.y, 1e-6) * life;
if (${range}.y > ${range}.x) {
    ${move}
    p.age += 1.0;
    if (p.age >= end) {
        p.age = max(begin + (p.age - end) % (end - begin), 1e-6 * life);${looks && `\n        ${looks}`}
    }
} else if (p.age < end) {
    ${move}
    p.age = min(p.age + 1.0, end);
} else if (p.age >= life) {
    ${still}
}`;
}

/** The age a ring buffer's particles are held at, an expression; its loops send them back before that. */
function holdAge(system: ParticleSystem, builder: ProgramBuilder): string {
    if (system.ringBufferMode === 'pauseUntilReplaced') {
        return 'life';
    }
    const end = builder.update.frame('f32', (out, at) => {
        const {loopStart, loopEnd} = system._ringBufferStep()!;
        out[at] = loopEnd > loopStart ? 1 : Math.max(loopEnd, 1e-6);
    });
    return `${end} * life`;
}

/** The code that notes the kept looks for {@link lookCode}, before a step changes them. */
const snapshotLooks = ({keptLooks}: ProgramBuilder) =>
    keptLooks.map((look) => `p.last_${look} = p.${look};`).join('\n');

/**
 * The code of a look: a kept one is carried on along its last step, as `SpriteBatch.continueSize` and
 * `continueColor` have it, where one on its way to nothing stops there.
 */
function lookCode(builder: ProgramBuilder, look: Look): string {
    if (!builder.keptLooks.includes(look)) {
        return builder[look];
    }
    const none = `${LOOKS[look][0]}(0.0)`;
    return `let next = p.${look} + (p.${look} - p.last_${look}) * ahead;
${look} = select(select(${none}, next, next * p.${look} > ${none}), next, ahead < 0.0);`;
}

/** The code that writes `p` into its instance, drawn `ahead` of its last step. */
function instanceCode(
    system: ParticleSystem,
    builder: ProgramBuilder,
    layout: readonly InstanceAttribute[],
    ring: boolean
): string {
    const {update} = builder;
    const settings = system.rendererSettings;
    const renderMode = settings.renderMode;
    const isMesh = renderMode === RenderMode.Mesh;
    const worldSpace = system.worldSpace;
    const alignment = validRenderAlignment(settings.renderAlignment);
    const alignsQuads = alignsBillboards(settings);
    const turnsWithEmitter =
        (isMesh && (alignment === 'local' || (alignment === 'simulation' && !worldSpace))) ||
        (alignsQuads && alignment === 'local');
    const matrixOf = () => system.emitter.matrixWorld;
    const code: string[] = [
        `let ahead = bitcast<f32>(frame[${HEADER.fraction}]);`,
        `var t = clamp(p.age + ahead, 0.0, ${ring ? holdAge(system, builder) : 'life'}) / life;`,
        'var position = p.position + (p.position - p.previousPosition) * ahead;',
        'var size = p.startSize;',
        `{\n${lookCode(builder, 'size')}\n}`,
        'var color = p.startColor;',
        `{\n${lookCode(builder, 'color')}\n}`,
    ];
    const hasCustom = layout.some(([kind]) => kind === 'customData');
    if (hasCustom) {
        code.push(`var custom1 = vec4f(0.0);\nvar custom2 = vec4f(0.0);\n${builder.custom1}\n${builder.custom2}`);
    }
    // The frame of a flipbook is the last step's: it does not run between steps.
    const stepsTiles = layout.some(([kind, size]) => kind === 'uvTile' && size === 2);
    code.push(
        `var tile = p.tile;${stepsTiles ? '\nvar tileStep = 1.0;' : ''}`,
        builder.tile && `{\nt = min(p.age, life) / life;\n${builder.tile}\n}`
    );

    if (!worldSpace) {
        const matrix = update.frame('mat4x3f', (out, at) => {
            const e = matrixOf().elements;
            for (let column = 0; column < 4; column++) {
                for (let row = 0; row < 3; row++) {
                    out[at + column * 3 + row] = e[column * 4 + row];
                }
            }
        });
        code.push(`position = ${matrix} * vec4f(position, 1.0);`);
        if (!isMesh) {
            code.push(`size *= vec3f(length(${matrix}[0]), length(${matrix}[1]), length(${matrix}[2]));`);
        }
        if (renderMode === RenderMode.StretchedBillBoard) {
            code.push(`let linear = mat3x3f(${matrix}[0], ${matrix}[1], ${matrix}[2]);`);
        }
    }

    const emitterTurn = () => {
        return update.frame('vec4f', (out, at) => {
            matrixOf().decompose(translation, turn, scale);
            writeColor(out, at, turn.normalize());
        });
    };
    if (isMesh) {
        code.push('var rotation = p.turn;');
        if (builder.hasState('spinTurn')) {
            code.push('rotation = qmul(rotation, normalize(vec4f(0.0, 0.0, 0.0, 1.0) + p.spinTurn * ahead));');
        }
        if (turnsWithEmitter) {
            // Under a mirrored emitter the particle's own turn is seen in the mirror.
            const mirror = update.frame('f32', (out, at) => {
                out[at] = !system.onlyUsedByOther && system.emitter.mirrored ? -1 : 1;
            });
            code.push(`rotation = qmul(${emitterTurn()}, rotation * vec4f(1.0, ${mirror}, ${mirror}, 1.0));
size.x *= ${mirror};`);
        }
        const columns = update.frame('mat3x3f', (out, at) => {
            const matrix = worldSpace ? null : matrixOf();
            if (turnsWithEmitter) {
                matrixOf().decompose(translation, turn, scale);
                turn.normalize();
            }
            SpriteBatch.meshStretch(
                matrix,
                turnsWithEmitter ? turn : null,
                turnsWithEmitter || worldSpace ? null : system.emitter.alignedScale,
                stretch
            );
            out.set(stretch, at);
        });
        code.push(`let stretch = ${columns};`);
    } else {
        code.push(`let angle = p.rotation${builder.hasState('spin') ? ' + p.spin * ahead' : ''};`);
        if (alignsQuads) {
            code.push('let spun = vec4f(0.0, 0.0, sin(angle * 0.5), cos(angle * 0.5));');
            code.push(`let rotation = ${turnsWithEmitter ? `qmul(${emitterTurn()}, spun)` : 'spun'};`);
        } else {
            code.push('let rotation = angle;');
        }
    }

    const isPulled = () => system.cameraOffset !== 0;
    const pulled = isPulled();
    builder.guard(() => isPulled() === pulled);
    let drawnAt = (point: string) => point;
    if (pulled) {
        const distance = update.frame('f32', (out, at) => {
            out[at] = sight.look(system.emitter.getScene()) ? system.cameraOffset * meanScale(matrixOf()) : 0;
        });
        // After the distance, which has the camera looked at.
        const camera = update.frame('vec4f', (out, at) => sight.write(out, at));
        drawnAt = (point) => `pull(${point}, ${camera}, ${distance})`;
        code.push(`position = ${drawnAt('position')};`);
    }

    if (renderMode === RenderMode.StretchedBillBoard) {
        // The streak's way and length per unit of speed, and its length per unit of size.
        const factors = update.frame('vec2f', (out, at) => {
            const {speedFactor, lengthFactor} = system.rendererEmitterSettings as StretchedBillBoardSettings;
            out[at] = speedFactor === 0 ? STRETCH_DIRECTION_ONLY : speedFactor;
            out[at + 1] = (lengthFactor ?? STRETCHED_LENGTH_FACTOR) * (speedFactor < 0 ? -1 : 1);
        });
        const motion = builder.hasState('animated') ? '(p.velocity + p.animated)' : 'p.velocity';
        const drawn = `(${motion} + (${motion} - p.previousMotion) * ahead)`;
        code.push(`let velocity = vec4f(${worldSpace ? '' : 'linear * '}${drawn} * ${factors}.x, ${factors}.y);`);
    } else if (renderMode === RenderMode.Beam) {
        const hasEnd = update.frame('f32', (out, at) => {
            out[at] = system.getBeamEnd(vector) ? 1 : 0;
        });
        const end = update.frame('vec3f', (out, at) => {
            vector.set(0, 0, 0);
            system.getBeamEnd(vector);
            writeVector(out, at, vector);
        });
        // Both ends are drawn as near, so the beam keeps its line on screen.
        code.push(`let velocity = vec4f((${drawnAt(end)} - position) * ${hasEnd}, 0.0);`);
    }

    const tint = update.frame('vec4f', (out, at) => {
        const {r, g, b, a} = system.tint ?? WHITE;
        out[at] = r;
        out[at + 1] = g;
        out[at + 2] = b;
        out[at + 3] = a;
    });
    code.push(`color *= ${tint};`);
    const flips = takesPivotAndSizeLimits(renderMode) && system.flip !== undefined;
    builder.guard(() => (takesPivotAndSizeLimits(renderMode) && system.flip !== undefined) === flips);
    if (flips) {
        const chance = update.frame('vec2f', (out, at) => {
            out[at] = system.flip!.x;
            out[at + 1] = system.flip!.y;
        });
        (['x', 'y'] as const).forEach((axis) =>
            code.push(
                `size.${axis} *= select(1.0, -1.0, ${update.keptRoll(system, `flip.${axis}`)} < ${chance}.${axis});`
            )
        );
    }

    let at = 0;
    const write = (value: string, components: number) => {
        for (let i = 0; i < components; i++) {
            code.push(`instances[at + ${at++}u] = ${components === 1 ? value : `${value}[${i}]`};`);
        }
    };
    for (const [kind, size] of layout) {
        if (kind === 'stretch') {
            for (let column = 0; column < 3; column++) {
                write(`stretch[${column}]`, 3);
            }
        } else if (kind === 'customData') {
            write('custom1', 4);
            write('custom2', 4);
        } else if (kind === 'uvTile' && stepsTiles) {
            write('tile', 1);
            write('tileStep', 1);
        } else {
            write(VALUES[kind], size);
        }
    }
    return code.filter(Boolean).join('\n');
}

const WHITE = {r: 1, g: 1, b: 1, a: 1};

/** The sort keys go up to this one; the next is {@link DEAD_KEY}. */
const LAST_KEY = `${DEAD_KEY - 1}u`;

/**
 * The code that writes the key a living particle is sorted by, once `position` is where it is
 * drawn: what comes later covers what came before, as in `SpriteBatch.sortInstances`.
 */
function sortCode(system: ParticleSystem, {update}: ProgramBuilder, sort: SortOrder): string {
    if (sort.byAge) {
        const short = update.frame('u32', (_, at, integers) => {
            integers[at] = Number(sort.shortAges);
        });
        const age = `select(bitcast<u32>(p.age), u32(p.age), ${short} != 0u)`;
        return `pairs[slot] = vec2u(${system.sortMode === 'youngestInFront' ? `${LAST_KEY} - ` : ''}${age}, slot);`;
    }
    // Without a camera nothing is sorted: every key is the same.
    const camera = update.frame('vec4f', (out, at) => {
        const eye = firstCamera(system.emitter.getScene())?.globalPosition;
        writeVector(out, at, eye ?? vector.set(0, 0, 0));
        out[at + 3] = eye === undefined ? 0 : 1;
    });
    return `{
    let away = position - ${camera}.xyz;
    pairs[slot] = vec2u(${LAST_KEY} - bitcast<u32>(dot(away, away) * ${camera}.w), slot);
}`;
}

/** The variable of the update kernel each instance attribute is written from. */
const VALUES: Record<string, string> = {
    offset: 'position',
    size: 'size',
    color: 'color',
    uvTile: 'tile',
    rotation: 'rotation',
    velocity: 'velocity',
};

/** An assignment to a field of `p`, or to a part of one. */
const ASSIGNS = /\bp\.(\w+)(?:\.\w+|\[[^\]]*\])*\s*[-+*/%|&^]?=(?!=)/g;

/**
 * Writes back what `code` changes of `p`, and no more: the seed, the birth and the start values
 * that stay as they are for a life are a good part of a particle, and memory is what a step of a
 * million of them waits for.
 */
function storeCode(code: string): string {
    const fields = new Set(Array.from(code.matchAll(ASSIGNS), ([, field]) => field));
    return Array.from(fields, (field) => `particles[slot].${field} = p.${field};`).join('\n    ');
}

const READS_TABLES = /\btables\[/;
const WRITES_PAIRS = /\bpairs\[/;

/** A kernel's bindings by name, as both the shader and Babylon's `bindingsMapping` have them. @internal */
export const BINDINGS = {particles: 0, frame: 1, instances: 2, tables: 3, pairs: 4} as const;

function kernelSource(builder: ProgramBuilder, body: string, drawing: boolean): string {
    const functions = wgslFunctions(body, builder.customs.values());
    // Declared only when read: the pipeline's layout has no place for a buffer that is not.
    const tables = READS_TABLES.test(functions) || READS_TABLES.test(body);
    return [
        builder.stateSource(),
        `@group(0) @binding(${BINDINGS.particles}) var<storage, read_write> particles: array<Particle>;`,
        `@group(0) @binding(${BINDINGS.frame}) var<storage, read> frame: array<u32>;`,
        drawing && `@group(0) @binding(${BINDINGS.instances}) var<storage, read_write> instances: array<f32>;`,
        tables && `@group(0) @binding(${BINDINGS.tables}) var<storage, read> tables: array<u32>;`,
        WRITES_PAIRS.test(body) &&
            `@group(0) @binding(${BINDINGS.pairs}) var<storage, read_write> pairs: array<vec2u>;`,
        `const DT = ${SIMULATION_STEP};`,
        functions,
        `@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(@builtin(global_invocation_id) id: vec3u) {
${body}
}
`,
    ]
        .filter(Boolean)
        .join('\n');
}

/**
 * Writes the kernels of `system` as it is set up now. What keeps it on the CPU is left in the
 * builder's `unsupported`; the sources are only good when there is nothing there. `spawn` is what
 * the record parameters are read from, `layout` what the batch draws each instance from, `rolls`
 * the book the system's programs share, which goes by the order they are written in.
 * @internal
 */
export function buildSimulationProgram(
    system: ParticleSystem,
    spawn: SpawnSource,
    layout: readonly InstanceAttribute[],
    rolls?: RollBook
): SimulationProgram {
    const builder = new ProgramBuilder(rolls);
    const frame = new EmitterFrame();
    const settings = system.rendererSettings;
    const renderMode = settings.renderMode;
    const isMesh = renderMode === RenderMode.Mesh;
    const isStretched = renderMode === RenderMode.StretchedBillBoard;
    const {worldSpace} = system;
    const {renderAlignment} = settings;
    const ring = system.ringBufferActive;
    const trails = system.trails !== undefined;
    builder.guard(
        () =>
            system.worldSpace === worldSpace &&
            system.rendererSettings.renderMode === renderMode &&
            system.rendererSettings.renderAlignment === renderAlignment &&
            system.ringBufferActive === ring &&
            (system.trails !== undefined) === trails
    );
    if (renderMode === RenderMode.Trail) {
        builder.reject('trails');
    } else if (trails) {
        builder.reject('trails behind the particles');
    }
    const followsParents = () => !system.worldSpace && system.onlyUsedByOther === true;
    const follows = followsParents();
    if (follows) {
        builder.reject('a sub emitter simulated in local space, whose particles follow their parents');
    }
    const sortMode = system.sortMode;
    const sort = sortMode === 'none' ? undefined : {byAge: sortMode !== 'distance', shortAges: false};
    const shared = system._isShared;
    if (shared) {
        builder.reject('a SharedEffect, whose plays each keep track of their own particles');
    }
    const takesPlays = system._takesPlays;
    if (takesPlays) {
        builder.reject('the sub emissions of a SharedEffect, whose plays each keep track of their own particles');
    }
    const reportsDeaths = system._reportsDeaths;
    if (reportsDeaths) {
        builder.reject('a particleDied listener');
    }
    builder.guard(
        () =>
            system.sortMode === sortMode &&
            system._isShared === shared &&
            system._takesPlays === takesPlays &&
            system._reportsDeaths === reportsDeaths &&
            followsParents() === follows
    );
    const life = startLife(system, builder, spawn);

    const behaviors = system.behaviors;
    const list = behaviors.slice();
    builder.guard(() => system.behaviors === behaviors && sameList(behaviors, list));
    builder.rolls.enter(list);
    const types = new Set(list.map((behavior) => behavior.type));
    builder.scalesSpeed = types.has('SpeedOverLife');
    if (builder.scalesSpeed) {
        builder.state('speedModifier', 'f32', {words: [1]});
    }
    builder.state('tile', 'f32');
    const tracksMotion = isStretched && (types.has('VelocityOverLife') || types.has('OrbitOverLife'));
    if (isStretched) {
        builder.state('previousMotion', 'vec3f', {like: 'velocity'});
    }
    if (tracksMotion) {
        builder.state('animated', 'vec3f');
    }
    const hasAxis = () => isMesh && system.startRotation.type !== 'rotation' && system.rotationAxis === 'emission';
    const axis = hasAxis();
    builder.guard(() => hasAxis() === axis);
    if (axis) {
        // Before the behaviors, which turn the particle about it.
        builder.state('axis', 'vec3f', {words: [0, 0, 1]});
    }
    for (const look of ['size', 'color'] as const) {
        if (list.some((behavior) => namesField(behavior, look))) {
            builder.keepLook(look);
        }
    }
    list.forEach((behavior, i) => {
        const followers = list.slice(i + 1);
        behaviorCode(behavior, {system, program: builder, frame, turnsByQuaternion: isMesh, tracksMotion, followers});
        builder.settleLooks();
    });
    if (builder.keptLooks.includes('size')) {
        // What custom code makes of it is known once it has been measured.
        const {growth} = builder;
        builder.growth = () => Math.max(growth(), 1);
    }
    keepDeparted(builder, isMesh);

    const {emit, update} = builder;
    const born = emitBody(system, builder, spawn, life, isMesh, isStretched);
    const recordWords = RECORD.size + builder.recordBlock.size;
    const emitSource = kernelSource(
        builder,
        `if (id.x >= frame[${HEADER.spawns}]) {
    return;
}
var record = 0u;
var lastRecord = frame[${HEADER.records}] - 1u;
while (record < lastRecord) {
    let middle = (record + lastRecord + 1u) / 2u;
    if (frame[frame[${HEADER.recordsAt}] + middle * ${recordWords}u] <= id.x) {
        record = middle;
    } else {
        lastRecord = middle - 1u;
    }
}
let recordAt = frame[${HEADER.recordsAt}] + record * ${recordWords}u;
let nth = id.x - frame[recordAt];
let index = frame[recordAt + ${RECORD.index}u] + nth;
let emitAt = frame[recordAt + ${RECORD.emitAt}u];
var p: Particle;
p.seed = hashPair(frame[recordAt + ${RECORD.seed}u], frame[recordAt + ${RECORD.serial}u] + nth);
p.birth = frame[recordAt + ${RECORD.step}u];
${emit.declarations()}
${born}
particles[frame[recordAt + ${RECORD.slot}u] + nth] = p;`,
        false
    );

    const instanceWords = layout.reduce((sum, [, size]) => sum + size, 0);
    const steps = builder.steps();
    const integrate = integrateCode(system, builder, ring);
    const draw = instanceCode(system, builder, layout, ring);
    const key = sort ? sortCode(system, builder, sort) : '';
    const pastEnd = `slot >= frame[${HEADER.slots}]`;
    const isDead = 'particles[slot].life <= 0.0';
    const deadKey = `pairs[slot] = vec2u(${DEAD_KEY}u, slot);`;
    const skip = sort
        ? `if (${pastEnd}) {
    return;
}
if (${isDead}) {
    ${deadKey}
    return;
}`
        : `if (${pastEnd} || ${isDead}) {
    return;
}`;
    const keepsMotion = isStretched
        ? `p.previousMotion = p.velocity${tracksMotion ? ' + p.animated;\np.animated = vec3f(0.0)' : ''};`
        : '';
    // A newborn has no last step to have moved in.
    const firstMotion = tracksMotion ? 'if (p.birth == now) {\n    p.previousMotion += p.animated;\n}' : '';
    const looks = snapshotLooks(builder);
    const firstLooks = looks && `if (p.birth == now) {\n    ${looks}\n}`;
    const step = `p.previousPosition = p.position;
    ${[keepsMotion, looks].filter(Boolean).join('\n')}
    if (p.age < life) {
        var t = min(p.age + 1.0, life) / life;
${steps}
    }
    ${[firstMotion, firstLooks].filter(Boolean).join('\n')}
    ${integrate}`;
    const updateSource = kernelSource(
        builder,
        `let slot = id.x;
${skip}
var p = particles[slot];
let life = p.life;
let at = slot * ${instanceWords}u;
${update.declarations()}
let firstStep = frame[${HEADER.firstStep}];
var k = select(0u, p.birth - firstStep, p.birth > firstStep);
while (k < frame[${HEADER.steps}]) {
    let now = firstStep + k;
    let stepAt = frame[${HEADER.stepsAt}] + k * ${builder.stepBlock.size}u;
    k += 1u;
    ${step}
}
if (frame[${HEADER.steps}] > 0u) {
    ${storeCode(step)}
}
if (p.life <= 0.0) {
    for (var i = 0u; i < ${instanceWords}u; i += 1u) {
        instances[at + i] = 0.0;
    }
    ${sort ? `${deadKey}\n    ` : ''}return;
}
${draw}${key && `\n${key}`}`,
        true
    );
    return {
        builder,
        frame,
        emitSource,
        updateSource,
        emitReadsTables: READS_TABLES.test(emitSource),
        updateReadsTables: READS_TABLES.test(updateSource),
        layout,
        instanceWords,
        particleWords: builder.stateWords(),
        recordWords,
        ring,
        wholeAges: !ring && !builder.endsParticles,
        sort,
    };
}

function sameList<T>(a: readonly T[], b: readonly T[]): boolean {
    if (a.length !== b.length) {
        return false;
    }
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) {
            return false;
        }
    }
    return true;
}
