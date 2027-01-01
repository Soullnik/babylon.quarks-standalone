/**
 * Sweeps every render mode and behavior for attributes the renderer draws but
 * does not carry between simulation steps.
 *
 *   npx tsx scripts/smoothness-sweep.mts
 *
 * The simulation runs on a fixed 1/60 step while frames do not, so a frame can
 * land between two steps and run none at all. Anything the renderer uploads
 * straight from the last step then sits still on that frame and jumps double on
 * the next: sixty frames a second on the counter, visible stutter on the screen.
 * Every smoothness bug found in this library has had exactly that shape —
 * position, then orbits and plugins, then size and colour, then the stretched
 * billboard's velocity. Rather than wait for the next one to be noticed, this
 * looks for the shape itself.
 *
 * No expected values are needed. Each configuration is driven twice: once with
 * frames landing exactly on the step, where every animated attribute must change
 * every frame, and once with frames landing off it. An attribute that animates
 * in the first run but freezes on some frames of the second is not being carried
 * between steps.
 *
 * A particle that goes a step before the one that follows it is there leaves the
 * same kind of hole, a frame with nothing in it. So the sweep also drives
 * systems that hold a single particle at a time, in every mode that draws
 * sprites, and counts the frames that draw anything but one. Trails are left
 * out: theirs is the ribbon, which outlives the particle by its own setting.
 *
 * Discrete attributes are the honest exception — a flipbook's tile index is
 * meant to hold still between frames — so they are listed as accepted rather
 * than hidden, and the report says which is which.
 */
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Logger} from '@babylonjs/core/Misc/logger';
import {Scene} from '@babylonjs/core/scene';
import {
    ApplyForce,
    AxisAngleGenerator,
    Behavior,
    Bezier,
    ColorBySpeed,
    ColorOverLife,
    ConstantColor,
    ConstantValue,
    CustomData,
    FrameOverLife,
    Gradient,
    GravityForce,
    IntervalValue,
    LimitSpeedOverLife,
    Noise,
    OrbitOverLife,
    Particle,
    PiecewiseBezier,
    PointEmitter,
    Rotation3DOverLife,
    RotationBySpeed,
    RotationOverLife,
    SizeBySpeed,
    SizeOverLife,
    SpeedOverLife,
    SphereEmitter,
    TurbulenceField,
    Vector3,
    Vector4,
    VelocityOverLife,
} from 'quarks.core';
import {BatchedRenderer} from '../packages/babylon.quarks/src/BatchedRenderer';
import {ParticleSystem} from '../packages/babylon.quarks/src/ParticleSystem';
import {SpriteBatch} from '../packages/babylon.quarks/src/SpriteBatch';
import {RenderMode} from '../packages/babylon.quarks/src/VFXBatch';
import {instancesOf} from '../packages/babylon.quarks/test/instancesOf';

/** Attributes the sprite batch uploads, by the buffer they land in. */
type Attribute = 'position' | 'size' | 'colour' | 'rotation' | 'uvTile' | 'velocity' | 'customData' | 'ribbon';

/**
 * Attributes that step on purpose. A flipbook holds a tile until it changes;
 * carrying it between steps would blend frames that are meant to be discrete.
 */
const DISCRETE: ReadonlySet<Attribute> = new Set<Attribute>(['uvTile']);

Logger.LogLevels = Logger.NoneLogLevel;

const curve = () => new PiecewiseBezier([[new Bezier(1, 0.7, 0.35, 0), 0]]);
const fade = () =>
    new Gradient([
        [new Vector4(1, 1, 1, 1), 0],
        [new Vector4(1, 0.5, 0.2, 0), 1],
    ]);

/** A behavior the library does not know, standing in for anything a plugin does. */
class PluginDrift implements Behavior {
    type = 'PluginDrift';
    initialize(): void {}
    frameUpdate(): void {}
    update(particle: Particle, delta: number): void {
        particle.position.x += delta * 3;
    }
    toJSON(): unknown {
        return {type: this.type};
    }
    clone(): Behavior {
        return new PluginDrift();
    }
    reset(): void {}
}

interface Case {
    name: string;
    renderMode: RenderMode;
    behaviors: () => Behavior[];
    /** Quaternion rotation needs mesh mode; trails need their settings. */
    settings?: unknown;
    /** Further system parameters, such as a surface layer bound to custom data. */
    parameters?: object;
}

function cases(): Case[] {
    const sprite = (name: string, behaviors: () => Behavior[], renderMode = RenderMode.BillBoard): Case => ({
        name,
        renderMode,
        behaviors,
    });
    return [
        sprite('nothing (motion only)', () => []),
        sprite('SizeOverLife', () => [new SizeOverLife(curve())]),
        sprite('ColorOverLife', () => [new ColorOverLife(fade())]),
        sprite('RotationOverLife', () => [new RotationOverLife(new ConstantValue(4))]),
        sprite('FrameOverLife', () => [new FrameOverLife(new PiecewiseBezier([[new Bezier(0, 2, 4, 6), 0]]))]),
        sprite('SpeedOverLife', () => [new SpeedOverLife(curve())]),
        sprite('ApplyForce', () => [new ApplyForce(new Vector3(0, -1, 0), new ConstantValue(20))]),
        sprite('GravityForce', () => [new GravityForce(new Vector3(0, 8, 0), 30)]),
        sprite('LimitSpeedOverLife', () => [
            new LimitSpeedOverLife(new PiecewiseBezier([[new Bezier(8, 6, 4, 2), 0]]), 0.5),
        ]),
        sprite('OrbitOverLife', () => [new OrbitOverLife(new ConstantValue(3), new Vector3(0, 1, 0))]),
        sprite('VelocityOverLife', () => [
            new VelocityOverLife(
                new ConstantValue(2),
                new ConstantValue(1),
                new ConstantValue(0),
                new ConstantValue(1)
            ),
        ]),
        sprite('Noise', () => [new Noise(new ConstantValue(2), new ConstantValue(4))]),
        sprite('TurbulenceField', () => [
            new TurbulenceField(new Vector3(2, 2, 2), 2, new Vector3(4, 4, 4), new Vector3(1, 1, 1)),
        ]),
        sprite('ColorBySpeed', () => [new ColorBySpeed(fade(), new IntervalValue(0, 30))]),
        sprite('SizeBySpeed', () => [new SizeBySpeed(curve(), new IntervalValue(0, 30))]),
        sprite('RotationBySpeed', () => [new RotationBySpeed(new ConstantValue(4), new IntervalValue(0, 30))]),
        sprite('a plugin moving position', () => [new PluginDrift()]),
        {
            ...sprite('CustomData, bound', () => [new CustomData({custom1: {x: curve()}, custom2: {w: curve()}})]),
            parameters: {erosion: {bind: {level: 'custom1.x'}}, mapUV: {bind: {offset: 'custom2.zw'}}},
        },
        sprite(
            'stretched, decelerating',
            () => [new ApplyForce(new Vector3(0, 0, -1), new ConstantValue(20))],
            RenderMode.StretchedBillBoard
        ),
        {
            name: 'mesh, Rotation3DOverLife',
            renderMode: RenderMode.Mesh,
            behaviors: () => [
                new Rotation3DOverLife(new AxisAngleGenerator(new Vector3(0, 1, 0), new ConstantValue(3))),
            ],
        },
        {
            name: 'trail, moving',
            renderMode: RenderMode.Trail,
            settings: {startLength: new ConstantValue(12), followLocalOrigin: false},
            behaviors: () => [],
        },
        {
            name: 'billboard, trails',
            renderMode: RenderMode.BillBoard,
            behaviors: () => [],
            parameters: {shape: new PointEmitter(), trails: {lifetime: new ConstantValue(0.05)}},
        },
    ];
}

function build(scene: Scene, testCase: Case) {
    const system = new ParticleSystem({
        scene,
        duration: 100,
        looping: true,
        worldSpace: true,
        startLife: new ConstantValue(6),
        startSpeed: new ConstantValue(12),
        startSize: new ConstantValue(2),
        startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
        emissionOverTime: new ConstantValue(0),
        emissionBursts: [{time: 0, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1}],
        shape: testCase.renderMode === RenderMode.Trail ? new PointEmitter() : new SphereEmitter(),
        renderMode: testCase.renderMode,
        rendererEmitterSettings: (testCase.settings ?? {speedFactor: 1, lengthFactor: 0}) as never,
        behaviors: testCase.behaviors(),
        uTileCount: 4,
        vTileCount: 4,
        ...testCase.parameters,
    });
    const renderer = new BatchedRenderer('sweep', scene);
    renderer.addSystem(system);
    system.play();
    return {system, renderer};
}

/** Everything the batch uploaded for the first particle, as flat numbers. */
function sample(renderer: BatchedRenderer, renderMode: RenderMode, particle?: Particle): Map<Attribute, number[]> {
    const out = new Map<Attribute, number[]>();
    // The trails behind a system's particles are a batch of their own.
    const ribbons = renderer.batches.find(({settings}) => settings.renderMode === RenderMode.Trail);
    if (ribbons !== undefined) {
        // The newest sample drawn this frame, not the oldest: the rest of a
        // ribbon is recorded history and is meant to stay where it was put.
        // Between steps that newest sample is the live tip past the recorded
        // head; on a step boundary it is the recorded head itself. The mesh
        // vertex count is the number of sides written (two per sample).
        const positions = (ribbons as unknown as {positionBuffer?: Float32Array}).positionBuffer;
        const meshVerts =
            (ribbons as unknown as {mesh?: {subMeshes?: Array<{verticesCount: number}>}}).mesh?.subMeshes?.[0]
                ?.verticesCount ?? 0;
        const history = (particle as unknown as {historyCount?: number})?.historyCount ?? 0;
        const tipSample = meshVerts > 0 ? Math.max(0, meshVerts / 2 - 1) : Math.max(0, history - 1);
        const head = tipSample * 2 * 3;
        out.set('ribbon', positions ? Array.from(positions.subarray(head, head + 3)) : []);
        if (renderMode === RenderMode.Trail) return out;
    }
    const drawn = instancesOf(renderer.batches.find((batch) => batch instanceof SpriteBatch));
    const take = (values: Float32Array | undefined, count: number) => {
        if (values === undefined || values.length < count) {
            // Nothing to compare would pass for an attribute that never moves.
            throw new Error('the batch does not hold an attribute the sweep compares');
        }
        return Array.from(values.subarray(0, count));
    };
    out.set('position', take(drawn.offset, 3));
    out.set('size', take(drawn.size, 3));
    out.set('colour', take(drawn.color, 4));
    out.set('rotation', take(drawn.rotation, renderMode === RenderMode.Mesh ? 4 : 1));
    out.set('uvTile', take(drawn.uvTile, 1));
    if (renderMode === RenderMode.StretchedBillBoard) out.set('velocity', take(drawn.velocity, 4));
    if (drawn.customData) out.set('customData', take(drawn.customData, 8));
    return out;
}

const same = (a: number[], b: number[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Drives one case at the given frame length and reports, per attribute, how
 * many frames left it untouched and whether it moved at all.
 */
function drive(testCase: Case, frameSeconds: number, frames: number) {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const {system, renderer} = build(scene, testCase);
    for (let i = 0; i < 30; i++) renderer.update(1 / 60);

    const still = new Map<Attribute, number>();
    const moved = new Map<Attribute, boolean>();
    const tracked = system.particles[0];
    let previous = sample(renderer, testCase.renderMode, tracked);
    let compared = 0;
    for (let i = 0; i < frames; i++) {
        renderer.update(frameSeconds);
        if (system.particles[0] !== tracked) break;
        const current = sample(renderer, testCase.renderMode, tracked);
        compared++;
        for (const [attribute, values] of current) {
            const unchanged = same(values, previous.get(attribute) ?? []);
            still.set(attribute, (still.get(attribute) ?? 0) + (unchanged ? 1 : 0));
            if (!unchanged) moved.set(attribute, true);
        }
        previous = current;
    }
    renderer.dispose();
    scene.dispose();
    engine.dispose();
    return {still, moved, compared};
}

const FRAMES = 240;
let gaps = 0;
let accepted = 0;

console.log('Attributes that freeze when a frame runs no simulation step\n');
console.log('  case                          attribute   frozen frames');
console.log('  ' + '-'.repeat(58));

for (const testCase of cases()) {
    // On the step: every frame runs exactly one, so anything animated must move.
    const onGrid = drive(testCase, 1 / 60, FRAMES);
    // Off it: frames land between steps and some run none at all.
    const offGrid = drive(testCase, 1 / 100, FRAMES);
    const reported: string[] = [];
    for (const attribute of offGrid.still.keys()) {
        // Only attributes this case actually animates can be judged.
        if (!onGrid.moved.get(attribute)) continue;
        const frozen = offGrid.still.get(attribute) ?? 0;
        if (frozen === 0) continue;
        const share = ((frozen / offGrid.compared) * 100).toFixed(0);
        if (DISCRETE.has(attribute)) {
            accepted++;
            reported.push(`${attribute.padEnd(11)} ${share.padStart(3)}%  (discrete on purpose)`);
        } else {
            gaps++;
            reported.push(`${attribute.padEnd(11)} ${share.padStart(3)}%  <-- not carried between steps`);
        }
    }
    if (reported.length === 0) {
        console.log(`  ${testCase.name.padEnd(29)} clean`);
    } else {
        for (const [i, line] of reported.entries()) {
            console.log(`  ${(i === 0 ? testCase.name : '').padEnd(29)} ${line}`);
        }
    }
}

/** Frames that draw anything but one particle, once the first is there, while each follows the last. */
function driveFollowing(renderMode: RenderMode, life: number, burst: boolean, frameSeconds: number): number {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const system = new ParticleSystem({
        scene,
        duration: burst ? life : 1,
        looping: true,
        startLife: new ConstantValue(life),
        startSpeed: new ConstantValue(1),
        startSize: new ConstantValue(1),
        emissionOverTime: new ConstantValue(burst ? 0 : 1 / life),
        emissionBursts: burst ? [{time: 0, count: new ConstantValue(1), cycle: 1, interval: 0.01, probability: 1}] : [],
        shape: new PointEmitter(),
        renderMode,
    });
    const renderer = new BatchedRenderer('handover', scene);
    renderer.addSystem(system);
    let others = 0;
    let started = false;
    for (let i = 0; i < FRAMES * 2; i++) {
        renderer.update(frameSeconds);
        const drawn = (renderer.batches[0] as SpriteBatch).drawnInstances();
        started ||= drawn > 0;
        others += started && drawn !== 1 ? 1 : 0;
    }
    renderer.dispose();
    scene.dispose();
    engine.dispose();
    return started ? others : FRAMES * 2;
}

console.log('\nFrames without the one particle of a system whose particles follow one another\n');
let blanks = 0;
for (const [name, renderMode] of [
    ['billboard', RenderMode.BillBoard],
    ['stretched', RenderMode.StretchedBillBoard],
    ['mesh', RenderMode.Mesh],
    ['beam', RenderMode.Beam],
] as const) {
    let frames = 0;
    // Not 0.3: with a duration the steps add up to exactly, the first loop is a step longer than the rest.
    for (const life of [0.1, 0.5, 0.51, 1]) {
        for (const burst of [false, true]) {
            for (const frameSeconds of [1 / 60, 1 / 100, 1 / 144]) {
                frames += driveFollowing(renderMode, life, burst, frameSeconds);
            }
        }
    }
    blanks += frames;
    console.log(`  ${name.padEnd(29)} ${frames === 0 ? 'clean' : `${frames} frame(s)  <-- blinks`}`);
}

console.log('');
console.log(
    `${gaps} attribute(s) not carried between steps, ${accepted} discrete by design, ${blanks} blank frame(s).`
);
process.exit(gaps + blanks === 0 ? 0 : 1);
