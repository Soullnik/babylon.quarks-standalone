import {
    ApplyCollision,
    ApplyForce,
    Behavior,
    ChangeEmitDirection,
    ColorBySpeed,
    ColorOverLife,
    ConstantValue,
    CustomData,
    EmitSubParticleSystem,
    EmitterFrame,
    EulerGenerator,
    ForceOverLife,
    FrameOverLife,
    GravityForce,
    InheritVelocity,
    IntervalValue,
    LimitSpeedOverLife,
    Noise,
    OrbitOverLife,
    RandomizeDirection,
    Rotation3DOverLife,
    RotationBySpeed,
    RotationOverLife,
    SizeBySpeed,
    SizeOverLife,
    SpeedOverLife,
    TurbulenceField,
    Vector3,
    VelocityOverLife,
    getPhysicsResolver,
    stockBehaviorType,
} from 'quarks.core';
import {blendsTiles} from '../../batchKey';
import type {ParticleSystem} from '../../ParticleSystem';
import {SIMULATION_STEP} from '../../system/SimulationClock';
import {BehaviorWGSL, customHook, withCustomCode} from '../customCode';
import {NOISE_PARTS, NoiseLineage} from '../gpuRandom';
import type {KernelBuilder, ProgramBuilder} from '../ProgramBuilder';
import {
    ScalarGenerator,
    colorCode,
    eulerSigns,
    isExactly,
    largestOverLife,
    scalarCode,
    sizeCode,
    turnCode,
    writeVector,
} from './generators';

/**
 * What a behavior's code is written with. In a step's code `p` is the particle, `life` its life in
 * steps, `t` the fraction of it the step ends at, `now` the step's number and `DT` its length in
 * seconds; in a birth's, `p` is the newborn.
 * @internal
 */
export interface CodecContext {
    readonly system: ParticleSystem;
    readonly program: ProgramBuilder;
    /** The emitter's frame, refreshed before each step's parameters are written. */
    readonly frame: EmitterFrame;
    /** The particles turn by a quaternion, as meshes do, rather than by an angle. */
    readonly turnsByQuaternion: boolean;
    /** The motion of behaviors that move a particle directly is kept, to stretch a billboard along. */
    readonly tracksMotion: boolean;
    /** The behaviors a step runs after this one. */
    readonly followers: readonly Behavior[];
}

const vector = new Vector3();

/** Writes the matrix whose columns are the images of the unit vectors under `map`, times `factor`. */
function writeLinear(out: Float32Array, at: number, factor: number, map: (vector: Vector3) => Vector3): void {
    for (let i = 0; i < 3; i++) {
        vector.set(i === 0 ? 1 : 0, i === 1 ? 1 : 0, i === 2 ? 1 : 0);
        writeVector(out, at + i * 3, map(vector), factor);
    }
}

/** Whether a generator is a constant 0, whose code can be left out. */
function isZero(generator: ScalarGenerator): boolean {
    return isExactly(generator, ConstantValue) && generator.value === 0;
}

/** Reads `flags` now, and has the program rebuilt when they change. */
function structure(program: ProgramBuilder, flags: () => number): number {
    const written = flags();
    program.guard(() => flags() === written);
    return written;
}

/**
 * As {@link structure}, for parts of the code that do nothing when they are not needed: one that is
 * written stays, so that a number brought to 0 and back has nothing compiled.
 */
function parts(program: ProgramBuilder, needed: () => number, written = needed()): number {
    program.guard(() => (needed() & ~written) === 0);
    return written;
}

/**
 * What the first word of a field holds in a particle that has lived without it, where no number of
 * its own could stand for that: a value no particle comes to, in a float that is not infinite.
 */
const UNSET = 1e30;

/** The condition that the field `state`, its first word given by `first`, is {@link UNSET}. */
const isUnset = (state: string, first = '.x') => `${state}${first} > ${UNSET / 10}`;

/** A behavior that reads a curve at the particle's speed. */
type BySpeed = Behavior & {speedRange: IntervalValue};

/** Where the particle's speed lies in the range of a by-speed behavior, 0 to 1. */
function speedFraction({program}: CodecContext, kernel: KernelBuilder, behavior: BySpeed): string {
    const limits = kernel.frame('vec2f', (out, at) => {
        out[at] = behavior.speedRange.a;
        out[at + 1] = behavior.speedRange.b;
    });
    // A newborn's speed is not scaled yet.
    const scale = program.scalesSpeed && kernel === program.update ? ' * p.speedModifier' : '';
    return `rangeFraction(length(p.velocity)${scale}, ${limits})`;
}

/** The behaviors that can change how fast a particle goes, by type. */
const CHANGES_SPEED = new Set([
    'ApplyCollision',
    'ApplyForce',
    'ForceOverLife',
    'GravityForce',
    'LimitSpeedOverLife',
    'SpeedOverLife',
    'TurbulenceField',
]);

/**
 * {@link speedFraction} for a look, which is worked out when the particle is drawn: kept from
 * where the behavior stands in the step, when one after it changes the speed. A particle that has
 * gone through no step with the behavior yet has the fraction of the speed it has now.
 */
function drawnSpeedFraction(context: CodecContext, behavior: BySpeed): string {
    const {program, followers} = context;
    // One that is not stock can change anything.
    if (!followers.some((one) => CHANGES_SPEED.has(one.type) || stockBehaviorType(one) === undefined)) {
        return speedFraction(context, program.update, behavior);
    }
    const kept = program.uniqueState('speedFraction', 'f32', behavior, [-1]);
    const present = speedFraction(context, program.update, behavior);
    program.births.push(`${kept} = ${speedFraction(context, program.emit, behavior)};`);
    program.simulate(`${kept} = ${present};`);
    return `select(${kept}, ${present}, ${kept} < 0.0)`;
}

/**
 * The step a force is scaled by, times the matrix that turns it into the simulation's axes where
 * it is authored in others: the code that turns `force`, a vector expression, into a change of
 * velocity.
 */
function forceCode(
    {system, program, frame}: CodecContext,
    behavior: {space: 'local' | 'world'; scaleWithEmitter: boolean}
): (force: string) => string {
    const {space, scaleWithEmitter} = behavior;
    const worldSpace = system.worldSpace;
    program.guard(() => behavior.space === space && behavior.scaleWithEmitter === scaleWithEmitter);
    const step = () =>
        worldSpace && space === 'world' && scaleWithEmitter ? SIMULATION_STEP * system.motionScale : SIMULATION_STEP;
    if (!EmitterFrame.forceReadsFrame(space, worldSpace, scaleWithEmitter)) {
        const factor = program.step('f32', (out, at) => {
            out[at] = step();
        });
        return (force) => `${force} * ${factor}`;
    }
    program.readsFrame = true;
    const matrix = program.step('mat3x3f', (out, at) =>
        writeLinear(out, at, step(), (axis) => frame.forceToSimulation(axis, space, worldSpace, scaleWithEmitter))
    );
    return (force) => `${matrix} * (${force})`;
}

/** The code around a behavior's direct move, which adds it to what a stretched billboard is drawn along. */
function moving({tracksMotion}: CodecContext, code: string): string {
    return tracksMotion
        ? `let start = p.position;\n${code}\np.animated += (p.position - start) * ${1 / SIMULATION_STEP}.0;`
        : code;
}

function applyForce(behavior: ApplyForce, context: CodecContext): void {
    const {program} = context;
    const toVelocity = forceCode(context, behavior);
    const direction = program.update.frame('vec3f', (out, at) => writeVector(out, at, behavior.direction));
    const magnitude = scalarCode(program, program.update, () => behavior.magnitude);
    program.simulate(`p.velocity += ${toVelocity(`${direction} * ${magnitude('t')}`)};`);
}

function forceOverLife(behavior: ForceOverLife, context: CodecContext): void {
    const {program} = context;
    const randomized = behavior.randomized;
    program.guard(() => behavior.randomized === randomized);
    const toVelocity = forceCode(context, behavior);
    const axes = (['x', 'y', 'z'] as const).map((axis) =>
        scalarCode(program, program.update, () => behavior[axis], randomized ? 'step' : 'particle')('t')
    );
    let seed = '';
    if (randomized) {
        seed = `let stepSeed = ${program.stepSeed()};\n`;
    }
    program.simulate(`${seed}p.velocity += ${toVelocity(`vec3f(${axes.join(', ')})`)};`);
}

function gravityForce(behavior: GravityForce, {program}: CodecContext): void {
    const center = program.update.frame('vec3f', (out, at) => writeVector(out, at, behavior.center));
    const pull = program.update.frame('f32', (out, at) => {
        out[at] = behavior.magnitude * SIMULATION_STEP;
    });
    program.simulate(`let away = ${center} - p.position;
let squared = dot(away, away);
if (squared > 0.0) {
    p.velocity += away * (${pull} / (squared * sqrt(squared)));
}`);
}

function velocityOverLife(behavior: VelocityOverLife, context: CodecContext): void {
    const {system, program, frame} = context;
    const worldSpace = system.worldSpace;
    const space = behavior.space;
    program.guard(() => behavior.space === space);
    const LINEAR = 1;
    const RADIAL = 2;
    /** About x, and by the next bits about y and z. */
    const ORBITAL_X = 4;
    const ORBITAL = 7 * ORBITAL_X;
    const orbitals = ['orbitalX', 'orbitalY', 'orbitalZ'] as const;
    const used = parts(program, () => {
        let needed =
            (isZero(behavior.linearX) && isZero(behavior.linearY) && isZero(behavior.linearZ) ? 0 : LINEAR) |
            (isZero(behavior.radial) ? 0 : RADIAL);
        for (let i = 0; i < orbitals.length; i++) {
            needed |= isZero(behavior[orbitals[i]]) ? 0 : ORBITAL_X << i;
        }
        return needed;
    });
    const code: string[] = [];
    if (used & LINEAR) {
        const [x, y, z] = (['linearX', 'linearY', 'linearZ'] as const).map((axis) =>
            scalarCode(program, program.update, () => behavior[axis])('t')
        );
        const velocity = `vec3f(${x}, ${y}, ${z})`;
        if (worldSpace === (space === 'local')) {
            program.readsFrame = true;
            // In local simulation the scale comes off before the turn, as the behavior has it.
            const matrix = program.step('mat3x3f', (out, at) =>
                writeLinear(out, at, SIMULATION_STEP, (axis) =>
                    worldSpace
                        ? axis.multiply(frame.scale).applyQuaternion(frame.quaternion)
                        : axis.multiply(frame.scaleInverse).applyQuaternion(frame.quaternionInverse)
                )
            );
            code.push(`p.position += ${matrix} * ${velocity};`);
        } else {
            code.push(`p.position += ${velocity} * DT;`);
        }
    }
    if (used & (RADIAL | ORBITAL)) {
        program.readsFrame ||= worldSpace;
        const center = program.step('vec3f', (out, at) => {
            vector.copy(behavior.orbitalOffset);
            if (worldSpace) {
                vector.multiply(frame.scale).applyQuaternion(frame.quaternion).add(frame.position);
            }
            writeVector(out, at, vector);
        });
        code.push(`let center = ${center};`);
    }
    if (used & RADIAL) {
        const radial = scalarCode(program, program.update, () => behavior.radial);
        code.push(`let out = p.position - center;
let reach = length(out);
if (reach > 0.0) {
    p.position += out * (${radial('t')} * DT / reach);
}`);
    }
    if (used & ORBITAL) {
        const axes = program.step('mat3x3f', (out, at) =>
            writeLinear(out, at, 1, (axis) => (worldSpace ? axis.applyQuaternion(frame.quaternion) : axis))
        );
        code.push(`let axes = ${axes};
var orbit = p.position - center;`);
        orbitals.forEach((axis, i) => {
            if (used & (ORBITAL_X << i)) {
                const speed = scalarCode(program, program.update, () => behavior[axis]);
                code.push(`orbit = rotate(orbit, axisAngle(axes[${i}], ${speed('t')} * DT));`);
            }
        });
        code.push('p.position = orbit + center;');
    }
    if (code.length > 0) {
        program.simulate(moving(context, code.join('\n')));
    }
}

function orbitOverLife(behavior: OrbitOverLife, context: CodecContext): void {
    const {system, program, frame} = context;
    const worldSpace = system.worldSpace;
    const space = behavior.space;
    program.guard(() => behavior.space === space);
    program.readsFrame ||= worldSpace === (space === 'local');
    const axis = program.step('vec3f', (out, at) => {
        frame.toSimulation(vector.copy(behavior.axis), space, worldSpace);
        const length = vector.length();
        writeVector(out, at, vector, length > 0 ? 1 / length : 0);
    });
    const center = program.step('vec3f', (out, at) =>
        writeVector(out, at, frame.pointToSimulation(vector.set(0, 0, 0), space, worldSpace))
    );
    const speed = scalarCode(program, program.update, () => behavior.orbitSpeed);
    // An axis of no length leaves the particle where it is: the turn about it is no turn.
    program.simulate(
        moving(
            context,
            `let axis = ${axis};
let center = ${center};
let arm = p.position - center;
let along = axis * dot(axis, arm);
p.position = rotate(arm - along, axisAngle(axis, ${speed('t')} * DT)) + along + center;`
        )
    );
}

function speedOverLife(behavior: SpeedOverLife, {program}: CodecContext): void {
    const speed = scalarCode(program, program.update, () => behavior.speed);
    program.simulate(`p.speedModifier = ${speed('t')};`);
}

function limitSpeedOverLife(behavior: LimitSpeedOverLife, {system, program, frame}: CodecContext): void {
    const worldSpace = system.worldSpace;
    const damping = program.update.frame('f32', (out, at) => {
        out[at] = 1 - Math.pow(1 - Math.min(Math.max(behavior.dampen, 0), 1), SIMULATION_STEP * 30);
    });
    const generator = behavior.speed;
    if (generator.type !== 'vec3function') {
        const limit = scalarCode(program, program.update, () => behavior.speed as ScalarGenerator);
        program.simulate(`let speed = length(p.velocity);
let limit = ${limit('t')};
if (speed > limit && speed > 0.0) {
    p.velocity *= 1.0 - (speed - limit) / speed * ${damping};
}`);
        return;
    }
    const space = behavior.space;
    program.guard(() => behavior.space === space);
    const limits = sizeCode(program, program.update, () => behavior.speed);
    let velocity = 'p.velocity';
    let back = 'excess';
    if (worldSpace === (space === 'local')) {
        program.readsFrame = true;
        velocity = `${program.step('mat3x3f', (out, at) =>
            writeLinear(out, at, 1, (axis) => frame.fromSimulation(axis, space, worldSpace))
        )} * p.velocity`;
        back = `${program.step('mat3x3f', (out, at) =>
            writeLinear(out, at, 1, (axis) => frame.toSimulation(axis, space, worldSpace))
        )} * excess`;
    }
    program.simulate(`let velocity = ${velocity};
let limits = max(${limits('t')}, vec3f(0.0));
let excess = velocity - clamp(velocity, -limits, limits);
p.velocity -= ${back} * ${damping};`);
}

function inheritVelocity(behavior: InheritVelocity, {system, program, frame}: CodecContext): void {
    const worldSpace = system.worldSpace;
    const mode = behavior.mode;
    program.guard(() => behavior.mode === mode);
    const write = (out: Float32Array, at: number) => {
        vector.copy(system.emitterVelocity);
        if (!worldSpace) {
            frame.refresh(system);
            vector.multiply(frame.scaleInverse).applyQuaternion(frame.quaternionInverse);
        }
        writeVector(out, at, vector);
    };
    if (mode === 'initial') {
        const velocity = program.record('emitterVelocity', 'vec3f', write);
        const multiplier = scalarCode(program, program.emit, () => behavior.multiplier);
        program.births.push(`p.velocity += ${velocity} * ${multiplier('0.0')};`);
        return;
    }
    const multiplier = scalarCode(program, program.update, () => behavior.multiplier);
    program.simulate(`p.position += ${program.step('vec3f', write)} * (${multiplier('t')} * DT);`);
}

function changeEmitDirection(behavior: ChangeEmitDirection, {program}: CodecContext): void {
    const angle = scalarCode(program, program.emit, () => behavior.angle);
    const turn = program.emit.roll();
    program.births.push(`let speed = length(p.velocity);
if (speed > 0.0) {
    let way = p.velocity / speed;
    var side = vec3f(0.0, select(-1.0, 1.0, way.z > 0.0), 0.0);
    if (way.x != 0.0 || way.y != 0.0) {
        side = normalize(vec3f(-way.y, way.x, 0.0));
    }
    let tilted = rotate(way, axisAngle(side, ${angle('0.0')}));
    p.velocity = normalize(rotate(tilted, axisAngle(way, ${turn} * 6.28318530718))) * speed;
}`);
}

function randomizeDirection(behavior: RandomizeDirection, {program}: CodecContext): void {
    const amount = program.emit.frame('f32', (out, at) => {
        out[at] = Math.min(Math.max(behavior.amount, 0), 1);
    });
    const height = program.emit.roll();
    const around = program.emit.roll();
    program.births.push(`let speed = length(p.velocity);
if (speed > 0.0 && ${amount} > 0.0) {
    let z = ${height} * 2.0 - 1.0;
    let angle = ${around} * 6.28318530718;
    let random = vec3f(sqrt(1.0 - z * z) * vec2f(cos(angle), sin(angle)), z);
    var way = p.velocity * ((1.0 - ${amount}) / speed) + random * ${amount};
    if (dot(way, way) < 1e-12) {
        way = random;
    }
    p.velocity = normalize(way) * speed;
}`);
}

function applyCollision(behavior: ApplyCollision, {system, program, frame}: CodecContext): void {
    const count = structure(program, () => behavior.planes.length);
    if (count === 0) {
        // The resolver is the host's own code; without one, nothing is hit.
        const resolves = () => Number((behavior.resolver ?? getPhysicsResolver()) !== undefined);
        if (structure(program, resolves)) {
            program.reject('ApplyCollision with a physics resolver');
        }
        return;
    }
    const worldSpace = system.worldSpace;
    program.readsFrame ||= worldSpace;
    // How much of the speed into the plane is taken off, what is left of the rest, the share of
    // the lifetime a hit costs, and the radius in sizes.
    const response = program.update.frame('vec4f', (out, at) => {
        out[at] = 1 + behavior.bounce;
        out[at + 1] = 1 - Math.min(Math.max(behavior.dampen, 0), 1);
        out[at + 2] = Math.min(Math.max(behavior.lifetimeLoss, 0), 1);
        out[at + 3] = behavior.radiusScale * 0.5;
    });
    const modifier = program.scalesSpeed ? ' * p.speedModifier' : '';
    const code: Array<string | (() => string)> = [
        'var size = p.startSize;',
        () => program.size,
        `let radius = ${response}.w * size.x;`,
        // A particle that a plane ends meets no other, and is left where its way met the first of them.
        'var goesOn = true;',
        'var way = vec3f(0.0);',
    ];
    const meets: string[] = [];
    for (let i = 0; i < count; i++) {
        const point = program.step('vec3f', (out, at) => {
            vector.copy(behavior.planes[i].position as Vector3);
            if (worldSpace) {
                vector.multiply(frame.scale).applyQuaternion(frame.quaternion).add(frame.position);
            }
            writeVector(out, at, vector);
        });
        const normal = program.step('vec3f', (out, at) => {
            vector.copy(behavior.planes[i].normal as Vector3);
            if (worldSpace) {
                vector.multiply(frame.scaleInverse).applyQuaternion(frame.quaternion);
            }
            const length = vector.length();
            writeVector(out, at, vector, length > 0 ? 1 / length : 0);
        });
        code.push(`{
    let normal = ${normal};
    let into = dot(p.velocity, normal);
    let above = dot(p.position - ${point}, normal) - radius;
    if (goesOn && into < 0.0 && above + into * DT${modifier} < 0.0) {
        way = p.velocity * (DT${modifier});
        p.velocity = (p.velocity - normal * (${response}.x * into)) * ${response}.y;
        p.age += ${response}.z * life;
        p.position -= normal * min(above, 0.0);
        goesOn = ${response}.z <= 0.0 || p.age + 1.0 < life;
    }
}`);
        meets.push(`{
        let into = dot(way, ${normal});
        if (into < 0.0) {
            share = min(share, max(dot(p.position - ${point}, ${normal}) - radius, 0.0) / -into);
        }
    }`);
    }
    code.push(`if (!goesOn) {
    p.age = max(p.age, life);
    var share = 1.0;
    ${meets.join('\n    ')}
    p.position += way * share;
}`);
    // A hit that costs lifetime makes the particle older for the behaviors after it.
    code.push('t = min(p.age + 1.0, life) / life;');
    program.simulate(() => code.map((part) => (typeof part === 'string' ? part : part())).join('\n'));
    program.markEndsParticles();
}

/** The permutation tables of the generators `Noise` picks from, four entries to a word. */
let noiseTables: Uint32Array | undefined;

/** What a particle keeps for a `Noise`: what that has added to its place, its turn or its angle. */
const noiseOffset = (program: ProgramBuilder, lineage: NoiseLineage) =>
    program.uniqueState('noiseOffset', 'vec3f', lineage, [UNSET]);
const noiseTurn = (program: ProgramBuilder, lineage: NoiseLineage) =>
    program.uniqueState('noiseTurn', 'vec4f', lineage, [UNSET]);
const noiseAngle = (program: ProgramBuilder, lineage: NoiseLineage) =>
    program.uniqueState('noiseAngle', 'f32', lineage, [UNSET]);

/**
 * Has the living go on keeping what each `Noise` that was taken out has added to them: put back, it
 * takes that out again, as on the CPU, and goes on from there. One born without it keeps none.
 * @internal
 */
export function keepDeparted(program: ProgramBuilder, turnsByQuaternion: boolean): void {
    for (const lineage of program.rolls.departed) {
        if (lineage.parts & NOISE_PARTS.moves) {
            program.births.push(`${noiseOffset(program, lineage)} = vec3f(${UNSET});`);
        }
        if (lineage.parts & NOISE_PARTS.turns) {
            program.births.push(
                turnsByQuaternion
                    ? `${noiseTurn(program, lineage)} = vec4f(${UNSET});`
                    : `${noiseAngle(program, lineage)} = ${UNSET};`
            );
        }
    }
}

function noise(behavior: Noise, {program, turnsByQuaternion}: CodecContext): void {
    const isOff = (amount: ScalarGenerator) => isExactly(amount, ConstantValue) && !(amount.value > 0);
    const {moves: MOVES, turns: TURNS} = NOISE_PARTS;
    const needed = () => (isOff(behavior.positionAmount) ? 0 : MOVES) | (isOff(behavior.rotationAmount) ? 0 : TURNS);
    // What it has done to the living stays theirs to be taken back, though it does nothing now.
    const lineage = program.rolls.lineageOf(behavior);
    lineage.parts |= needed();
    const used = parts(program, needed, lineage.parts);
    program.owners.add(lineage);
    if (used === 0) {
        return;
    }
    const remaps = structure(program, () => Number(behavior.remap !== undefined));
    noiseTables ??= packTables(Array.from({length: Noise._GENERATORS}, (_, i) => Noise._permutation(i)));
    const table = program.staticTable(noiseTables);
    const {update} = program;
    const frequency = scalarCode(program, update, () => behavior.frequency);
    const power = scalarCode(program, update, () => behavior.power);
    const scroll = program.step('f32', (out, at) => {
        out[at] = behavior._scroll;
    });
    const remap = remaps ? scalarCode(program, update, () => behavior.remap as ScalarGenerator) : undefined;
    // Each axis reads a generator of its own, picked per particle.
    const sample = (axis: string) => {
        const pick = `${table}u + u32(${update.keptRoll(lineage, axis)} * ${Noise._GENERATORS}.0) * 64u`;
        const value = `noise2(${pick}, 0.0, time)`;
        return remap ? remap(`(${value} + 1.0) * 0.5`) : value;
    };
    const offset = () => `vec3f(${x}, ${y}, ${z})`;
    const [x, y, z] = used & MOVES || turnsByQuaternion ? ['x', 'y', 'z'].map(sample) : ['', '', ''];
    const code = [
        `let time = min(p.age + 1.0, life) * DT * ${frequency('t')} + ${scroll};`,
        `let power = ${power('t')};`,
    ];
    if (used & MOVES) {
        const amount = scalarCode(program, update, () => behavior.positionAmount);
        // One that comes to a particle in the middle of its life moves it from where it is.
        const last = noiseOffset(program, lineage);
        code.push(`let reach = ${amount('t')};
if (reach > 0.0) {
    let moved = ${offset()} * (power * reach);
    if (${isUnset(last)}) {
        ${last} = moved;
    }
    p.position += moved - ${last};
    ${last} = moved;
}`);
    }
    if (used & TURNS) {
        const amount = scalarCode(program, update, () => behavior.rotationAmount);
        const angle = sample('w');
        if (turnsByQuaternion) {
            // Kept as the change from no turn, so that a newborn's zeros are none.
            const last = noiseTurn(program, lineage);
            code.push(`let swing = ${amount('t')};
if (swing > 0.0) {
    let about = ${offset()};
    let size = length(about);
    var turned = vec4f(0.0, 0.0, 0.0, 1.0);
    if (size > 0.0) {
        let half = ${angle} * power * swing * 1.57079632679;
        turned = vec4f(about * (sin(half) / size), cos(half));
    }
    if (${isUnset(last)}) {
        ${last} = turned - vec4f(0.0, 0.0, 0.0, 1.0);
    }
    let undo = ${last} * vec4f(-1.0, -1.0, -1.0, 1.0) + vec4f(0.0, 0.0, 0.0, 1.0);
    p.turn = normalize(qmul(qmul(p.turn, undo), turned));
    ${last} = turned - vec4f(0.0, 0.0, 0.0, 1.0);
}`);
        } else {
            const last = noiseAngle(program, lineage);
            code.push(`let swing = ${amount('t')};
if (swing > 0.0) {
    let turned = ${angle} * power * swing * 3.14159265359;
    if (${isUnset(last, '')}) {
        ${last} = turned;
    }
    p.rotation += turned - ${last};
    ${last} = turned;
}`);
        }
    }
    program.simulate(code.join('\n'));
}

/** Permutation tables of 256 bytes as words, four entries to each. */
function packTables(tables: readonly Uint8Array[]): Uint32Array {
    const words = new Uint32Array(tables.length * 64);
    tables.forEach((table, i) => {
        for (let k = 0; k < 256; k++) {
            words[i * 64 + (k >> 2)] |= table[k] << ((k & 3) * 8);
        }
    });
    return words;
}

/** The packed permutations of the turbulence fields: a program written anew has the same table. */
const turbulenceTables = new WeakMap<Uint8Array, Uint32Array>();

/** Past these an octave adds less than a float can hold, and a loop without an end would hang the GPU. */
const MOST_OCTAVES = 32;

function turbulenceField(behavior: TurbulenceField, {program}: CodecContext): void {
    const generator = behavior.generator;
    program.guard(() => behavior.generator === generator);
    const permutation = generator._permutation;
    let words = turbulenceTables.get(permutation);
    if (words === undefined) {
        words = packTables([permutation]);
        turbulenceTables.set(permutation, words);
    }
    const table = program.staticTable(words);
    const scale = program.update.frame('vec3f', (out, at) => {
        const {x, y, z} = behavior.scale;
        out[at] = x === 0 ? 0 : 1 / x;
        out[at + 1] = y === 0 ? 0 : 1 / y;
        out[at + 2] = z === 0 ? 0 : 1 / z;
    });
    const push = program.update.frame('vec3f', (out, at) =>
        writeVector(out, at, behavior.velocityMultiplier, SIMULATION_STEP)
    );
    const octaves = program.update.frame('f32', (out, at) => {
        out[at] = Math.min(behavior.octaves, MOST_OCTAVES);
    });
    const time = program.step('vec3f', (out, at) => writeVector(out, at, behavior.timeOffset));
    program.simulate(`let place = p.position * ${scale};
let time = ${time};
var push = vec3f(0.0);
var level = 1.0;
for (var i = 0.0; i < ${octaves}; i += 1.0) {
    let q = place * level;
    push += vec3f(
        noise4(${table}u, vec4f(q, time.x * level)),
        noise4(${table}u, vec4f(q, time.y * level)),
        noise4(${table}u, vec4f(q, time.z * level))) / level;
    level *= 2.0;
}
p.velocity += push * ${push};`);
}

function rotationOverLife(behavior: RotationOverLife, {program, turnsByQuaternion}: CodecContext): void {
    const speed = scalarCode(program, program.update, () => behavior.angularVelocity as ScalarGenerator);
    if (!turnsByQuaternion) {
        const spin = program.state('spin', 'f32');
        program.simulate(`${spin} = ${speed('t')} * DT;\np.rotation += ${spin};`);
        return;
    }
    const axis = program.hasState('axis') ? 'p.axis' : 'vec3f(0.0, 0.0, 1.0)';
    turnBy(program, `axisAngle(${axis}, ${speed('t')} * DT)`);
}

/** Turns a quaternion particle by `turn`, kept less its identity so that a newborn's zeros are none. */
function turnBy(program: ProgramBuilder, turn: string): void {
    const last = program.state('spinTurn', 'vec4f');
    // Rounding adds up over the steps, and the turn has to keep its length.
    program.simulate(`let turned = ${turn};
p.turn = normalize(qmul(p.turn, turned));
${last} = turned - vec4f(0.0, 0.0, 0.0, 1.0);`);
}

function rotationBySpeed(behavior: RotationBySpeed, context: CodecContext): void {
    const {program, turnsByQuaternion} = context;
    if (turnsByQuaternion) {
        return;
    }
    const speed = scalarCode(program, program.update, () => behavior.angularVelocity as ScalarGenerator);
    const spin = program.state('spin', 'f32');
    const fraction = speedFraction(context, program.update, behavior);
    program.simulate(`${spin} = ${speed(fraction)} * DT;\np.rotation += ${spin};`);
}

/**
 * How the angles of each rotation order come out of a turn: what `Euler.setFromRotationMatrix` does.
 * `off` holds the two terms whose length is the cosine of the middle angle.
 */
const ANGLES_OF_TURN: Record<string, {sign: string; from: string; off: string; free: string; locked: string}> = {
    XYZ: {
        sign: '',
        from: 'm13',
        off: 'm12, m11',
        free: 'angleOf(-m23, m33), middle, angleOf(-m12, m11)',
        locked: 'angleOf(m32, m22), middle, 0.0',
    },
    YXZ: {
        sign: '-',
        from: 'm23',
        off: 'm21, m22',
        free: 'middle, angleOf(m13, m33), angleOf(m21, m22)',
        locked: 'middle, angleOf(-m31, m11), 0.0',
    },
    ZXY: {
        sign: '',
        from: 'm32',
        off: 'm12, m22',
        free: 'middle, angleOf(-m31, m33), angleOf(-m12, m22)',
        locked: 'middle, 0.0, angleOf(m21, m11)',
    },
    ZYX: {
        sign: '-',
        from: 'm31',
        off: 'm21, m11',
        free: 'angleOf(m32, m33), middle, angleOf(m21, m11)',
        locked: '0.0, middle, angleOf(-m12, m22)',
    },
    YZX: {
        sign: '',
        from: 'm21',
        off: 'm31, m11',
        free: 'angleOf(-m23, m22), angleOf(-m31, m11), middle',
        locked: '0.0, angleOf(m13, m33), middle',
    },
    XZY: {
        sign: '-',
        from: 'm12',
        off: 'm13, m11',
        free: 'angleOf(m32, m22), angleOf(m13, m11), middle',
        locked: 'angleOf(-m23, m33), 0.0, middle',
    },
};

/**
 * The cosine of the middle angle up to which the other two are one, as in `Euler`: where its sine is
 * 0.9999999, which a 32-bit float cannot tell from the sines next to it, as it can the cosine.
 */
const OFF_POLE = 4.4721e-4;

/** The code that sets `angles` to those `p.turn` is made of in rotation order `order`. */
function anglesOfTurn(angles: string, order: string): string {
    const {sign, from, off, free, locked} = ANGLES_OF_TURN[order];
    return `let q = p.turn;
let m11 = 1.0 - 2.0 * (q.y * q.y + q.z * q.z);
let m12 = 2.0 * (q.x * q.y - q.w * q.z);
let m13 = 2.0 * (q.x * q.z + q.w * q.y);
let m21 = 2.0 * (q.x * q.y + q.w * q.z);
let m22 = 1.0 - 2.0 * (q.x * q.x + q.z * q.z);
let m23 = 2.0 * (q.y * q.z - q.w * q.x);
let m31 = 2.0 * (q.x * q.z - q.w * q.y);
let m32 = 2.0 * (q.y * q.z + q.w * q.x);
let m33 = 1.0 - 2.0 * (q.x * q.x + q.y * q.y);
let off = length(vec2f(${off}));
let middle = ${sign}angleOf(${from}, off);
if (off > ${OFF_POLE}) {
    ${angles} = vec3f(${free});
} else {
    ${angles} = vec3f(${locked});
}`;
}

function rotation3DOverLife(behavior: Rotation3DOverLife, {program, turnsByQuaternion}: CodecContext): void {
    if (!turnsByQuaternion) {
        return;
    }
    const sums = behavior._integratesAngles();
    program.guard(() => behavior._integratesAngles() === sums);
    if (!sums) {
        const turn = turnCode(program, program.update, () => behavior.angularVelocity);
        turnBy(program, turn('DT', 't'));
        return;
    }
    const generator = behavior.angularVelocity as EulerGenerator;
    const order = generator.euler.order;
    program.guard(() => behavior.angularVelocity === generator && generator.euler.order === order);
    const angles = program.uniqueState('angles', 'vec3f', behavior, [UNSET]);
    program.births.push(anglesOfTurn(angles, order));
    const speeds = (['angleX', 'angleY', 'angleZ'] as const).map((axis) =>
        scalarCode(program, program.update, () => generator[axis])('t')
    );
    const last = program.state('spinTurn', 'vec4f');
    program.simulate(`if (${isUnset(angles)}) {
${anglesOfTurn(angles, order)}
}
${angles} += vec3f(${speeds.join(', ')}) * DT;
let next = eulerTurn(${angles}, ${eulerSigns(order)});
var turned = qmul(vec4f(-p.turn.xyz, p.turn.w), next);
if (turned.w < 0.0) {
    turned = -turned;
}
p.turn = next;
${last} = turned - vec4f(0.0, 0.0, 0.0, 1.0);`);
}

/** A look's colour from a gradient's, a vector expression; none of a channel below 0, as `tintByStartColor` has it. */
const tint = (color: string) => `color = max(${color} * p.startColor, vec4f(0.0));`;

/** A look's size from a curve's, a vector expression; none where it is below 0, as `scaleStartSize` has it. */
const scale = (size: string) => `size = p.startSize * max(${size}, vec3f(0.0));`;

function colorOverLife(behavior: ColorOverLife, {program}: CodecContext): void {
    program.color = tint(colorCode(program, program.update, () => behavior.color)('t'));
}

function colorBySpeed(behavior: ColorBySpeed, context: CodecContext): void {
    const fraction = drawnSpeedFraction(context, behavior);
    const color = colorCode(context.program, context.program.update, () => behavior.color);
    context.program.color = tint(color(fraction));
}

function sizeOverLife(behavior: SizeOverLife, {program}: CodecContext): void {
    program.size = scale(sizeCode(program, program.update, () => behavior.size)('t'));
    program.growth = () => largestOverLife(behavior.size);
}

function sizeBySpeed(behavior: SizeBySpeed, context: CodecContext): void {
    const fraction = drawnSpeedFraction(context, behavior);
    const size = sizeCode(context.program, context.program.update, () => behavior.size);
    context.program.size = `let fraction = ${fraction};\n${scale(size('fraction'))}`;
    context.program.growth = () => largestOverLife(behavior.size);
}

function frameOverLife(behavior: FrameOverLife, {program, system}: CodecContext): void {
    const {update} = program;
    const PLAYS = 1;
    const COUNTED = 2;
    const LOOPS = 4;
    const RANDOM = 8;
    const STARTS = 16;
    const CYCLES = 32;
    const ROWS = 64;
    const RANDOM_ROW = 128;
    const used = structure(
        program,
        () =>
            (behavior.fps > 0 ? PLAYS : 0) |
            (behavior.frameCount > 0 ? COUNTED : 0) |
            (behavior.fps > 0 && behavior.loop ? LOOPS : 0) |
            (behavior.random ? RANDOM : 0) |
            (behavior.startFrame !== undefined ? STARTS : 0) |
            (behavior.cycles !== 1 && behavior.cycles > 0 ? CYCLES : 0) |
            (behavior.rowLength > 0 ? ROWS : 0) |
            (behavior.randomRow ? RANDOM_ROW : 0)
    );
    // The step from a frame's cell to the one it fades into, where that may be another than the next.
    const steps =
        parts(program, () => (blendsTiles(system.rendererSettings) && behavior._stepsTiles(system) ? 1 : 0)) > 0;
    const number = (read: () => number) =>
        update.frame('f32', (out, at) => {
            out[at] = read();
        });
    const frame = scalarCode(program, update, () => behavior.frame);
    const offset = used & STARTS ? scalarCode(program, update, () => behavior.startFrame!)('0.0') : '0.0';
    const frames = number(() => behavior.frameCount);
    const loopsAtRate = used & PLAYS && used & COUNTED && used & LOOPS && !(used & RANDOM);
    const code: string[] = [];
    if (used & PLAYS) {
        // Frames a step, so that a rate the step divides lands on whole frames.
        const rate = number(() => behavior.fps * SIMULATION_STEP);
        code.push(
            `tile = ${frame('t')};`,
            steps ? 'let start = floor(tile + 0.001);' : '',
            // As `FrameOverLife._startsOver`.
            steps && loopsAtRate ? `let startsOver = life * ${rate} + ${offset} > ${frames} + 0.001;` : '',
            `var played = min(p.age, life) * ${rate} + ${offset};`
        );
        if (used & RANDOM && used & COUNTED) {
            code.push(
                `tile += floor(rand(hashPair(p.seed, bitcast<u32>(i32(floor(played)))), ${update.rollNumber(behavior, 'frame')}) * ${frames});`
            );
        } else {
            if (used & COUNTED) {
                code.push(
                    used & LOOPS ? `played = wrapFrame(played, ${frames});` : `played = min(played, ${frames} - 1.0);`
                );
            }
            code.push('tile += played;');
        }
    } else {
        const cycles = used & CYCLES ? number(() => behavior.cycles) : '';
        if (used & CYCLES) {
            code.push(`let at = select(fract(t * ${cycles}), ${number(() => behavior._cycleEnd())}, t >= 1.0);`);
        }
        code.push(`tile = ${frame(used & CYCLES ? 'at' : 't')};`);
        if (used & STARTS) {
            code.push(`tile += ${offset};`);
        }
        // Where the animation begins and ends, as `FrameOverLife.frameOverLife`. A number for an
        // infinite one: a shader may take it that there are none.
        const last = number(() => Math.min(behavior._ends(system).last, 1e38));
        const stays = update.frame('vec4f', (out, at) => {
            const {lastFrom, lastTo, firstFrom, firstTo} = behavior._ends(system);
            out[at] = Math.min(lastFrom, 1e38);
            out[at + 1] = lastTo;
            out[at + 2] = Math.min(firstFrom, 1e38);
            out[at + 3] = firstTo;
        });
        code.push(
            `if (t >= ${stays}.x && t <= ${stays}.y) { tile = min(tile, ${last}); }`,
            `if (t >= ${stays}.z && t <= ${stays}.w) { tile = max(tile, 0.0); }`
        );
        if (used & STARTS && used & COUNTED) {
            code.push(`tile = wrapFrame(tile, ${frames});`);
        }
    }
    const step = (row: string) => {
        const loop = update.frame('vec2f', (out, at) => {
            const {frames, held} = behavior._tileLoop(system);
            out[at] = frames;
            out[at + 1] = held ? 1 : 0;
        });
        // Played once, only the row comes round, or nothing does.
        const once = used & ROWS ? `vec2f(${row}, 0.0)` : 'vec2f(1e38, 1.0)';
        const played = loopsAtRate ? `select(${once}, ${loop}, startsOver)` : loop;
        return `let stepped = stepTile(tile, ${used & PLAYS ? 'start' : '0.0'}, ${played}, ${row});
tile = stepped.x;
tileStep = stepped.y;`;
    };
    if (used & ROWS) {
        const length = number(() => behavior.rowLength);
        const rows = number(() => behavior.rowCount);
        const row =
            used & RANDOM_ROW
                ? `min(floor(${update.keptRoll(behavior, 'row')} * ${rows}), ${rows} - 1.0)`
                : number(() => behavior.row);
        const kept = `clamp(tile, 0.0, ${length} - 0.001)`;
        code.push(
            steps
                ? `tile = ${kept};\n${step(length)}\ntile += ${row} * ${length};`
                : `tile = ${row} * ${length} + ${kept};`
        );
    } else if (steps) {
        code.push(step('0.0'));
    }
    program.tile = code.filter(Boolean).join('\n');
}

function customData(behavior: CustomData, {program}: CodecContext): void {
    for (const stream of ['custom1', 'custom2'] as const) {
        const settings = behavior[stream];
        program.guard(() => behavior[stream] === settings);
        if (settings === undefined) {
            continue;
        }
        const components = (['x', 'y', 'z', 'w'] as const).map((component) => {
            const generator = settings[component];
            program.guard(() => settings[component] === generator);
            return generator === undefined
                ? '0.0'
                : scalarCode(program, program.update, () => settings[component] as ScalarGenerator)('t');
        });
        if (components.some((component) => component !== '0.0')) {
            program[stream] = `${stream} = vec4f(${components.join(', ')});`;
        }
    }
}

/** Does nothing to a particle that is not a trail's. */
function trailOnly(): void {}

function emitSubParticleSystem(behavior: EmitSubParticleSystem, {program}: CodecContext): void {
    if (structure(program, () => Number(behavior.subParticleSystem !== undefined))) {
        program.reject('EmitSubParticleSystem: its sub emitters follow the particles on the CPU');
    }
}

function applySequences(_behavior: Behavior, {program}: CodecContext): void {
    program.reject('ApplySequences');
}

/** What writes each stock behavior into the program, by its type. */
const CODECS: {readonly [type: string]: (behavior: never, context: CodecContext) => void} = {
    ApplyCollision: applyCollision,
    ApplyForce: applyForce,
    ApplySequences: applySequences,
    ChangeEmitDirection: changeEmitDirection,
    ColorBySpeed: colorBySpeed,
    ColorOverLength: trailOnly,
    ColorOverLife: colorOverLife,
    CustomData: customData,
    EmitSubParticleSystem: emitSubParticleSystem,
    ForceOverLife: forceOverLife,
    FrameOverLife: frameOverLife,
    GravityForce: gravityForce,
    InheritVelocity: inheritVelocity,
    LimitSpeedOverLife: limitSpeedOverLife,
    Noise: noise,
    OrbitOverLife: orbitOverLife,
    RandomizeDirection: randomizeDirection,
    Rotation3DOverLife: rotation3DOverLife,
    RotationBySpeed: rotationBySpeed,
    RotationOverLife: rotationOverLife,
    SizeBySpeed: sizeBySpeed,
    SizeOverLife: sizeOverLife,
    SpeedOverLife: speedOverLife,
    TurbulenceField: turbulenceField,
    VelocityOverLife: velocityOverLife,
    WidthOverLength: trailOnly,
};

/** The stock generators, for an input of custom code to be written by. */
const GENERATORS = {value: scalarCode, color: colorCode};

/** What custom code may set of a particle, in the space the JavaScript has it in. */
const MOTION = {
    position: {type: 'vec3f', value: 'p.position'},
    velocity: {type: 'vec3f', value: 'p.velocity'},
    // Kept by a program that has code which names them.
    size: {type: 'vec3f', value: 'p.size'},
    color: {type: 'vec4f', value: 'p.color'},
} as const;

/** What it may read, in seconds; the kernels count steps. */
const GIVEN = {
    age: {type: 'f32', value: '(p.age * DT)'},
    life: {type: 'f32', value: '(p.life * DT)'},
    startSize: {type: 'vec3f', value: 'p.startSize'},
    startColor: {type: 'vec4f', value: 'p.startColor'},
} as const;

/** Ends the particle where the code has `particle.alive` false, as an age of its `life` does. */
const ALIVE = {
    type: 'bool',
    value: 'true',
    store: (next: string) => `if (!${next}) {\n    p.age = max(p.age, life);\n}`,
} as const;

/** A roll number no step has for the count of steps its seed goes by: no particle lives so many. */
const BIRTH_SEED = 0x80000000;

/** A behavior of the author's own, by the WGSL its class has. */
function customBehavior(behavior: Behavior, {program}: CodecContext): void {
    const {type} = behavior;
    withCustomCode(program, behavior, type, 'a behavior', (wgsl: BehaviorWGSL) => {
        if (structure(program, () => Number(behavior.particleDied !== undefined))) {
            program.reject(`${type}: its particleDied is handed the particle`);
            return;
        }
        const {emit, update} = program;
        const site = {program, owner: behavior, name: type, generators: GENERATORS};
        const {memory} = wgsl;
        const birth = customHook({...site, kernel: emit, parameter: (kind, write) => emit.frame(kind, write)}, wgsl, {
            name: 'Initialize',
            code: wgsl.initialize,
            writable: MOTION,
            readable: GIVEN,
            memory,
            steps: false,
            seed: () => `hashPair(p.seed, ${BIRTH_SEED + program.claimRoll()}u)`,
        });
        if (birth !== undefined) {
            program.births.push(birth.code);
            const moves = birth.used.has('particle.position');
            program.movesNewborns ||= moves;
            program.opensBounds ||= moves || birth.used.has('particle.velocity') || birth.used.has('particle.size');
        }
        const step = customHook(
            {...site, kernel: update, parameter: (kind, write) => program.step(kind, write)},
            wgsl,
            {
                name: 'Update',
                code: wgsl.update,
                writable: {...MOTION, alive: ALIVE},
                readable: GIVEN,
                memory,
                steps: true,
                seed: () => program.stepSeed(),
            }
        );
        if (step !== undefined) {
            program.simulate(step.code);
            if (step.used.has('particle.alive')) {
                program.markEndsParticles();
            }
        }
    });
}

/** Writes `behavior` into the program, or notes why it cannot be. @internal */
export function behaviorCode(behavior: Behavior, context: CodecContext): void {
    const type = stockBehaviorType(behavior);
    if (type === undefined || CODECS[type] === undefined) {
        customBehavior(behavior, context);
        return;
    }
    CODECS[type](behavior as never, context);
}
