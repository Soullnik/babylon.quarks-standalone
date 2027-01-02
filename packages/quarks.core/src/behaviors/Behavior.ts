import {IParticleSystem} from '../IParticleSystem';
import {Particle} from '../Particle';
import {Constructable, ParameterPair} from '../TypeUtil';
import {describePart, readWithin, warnFormat, withoutDefaults} from '../util/JSONUtil';
import {ApplyCollision} from './ApplyCollision';
import {ApplyForce} from './ApplyForce';
import {ApplySequences} from './ApplySequences';
import {ChangeEmitDirection} from './ChangeEmitDirection';
import {ColorBySpeed} from './ColorBySpeed';
import {ColorOverLength} from './ColorOverLength';
import {ColorOverLife} from './ColorOverLife';
import {CustomData} from './CustomData';
import {EmitSubParticleSystem} from './EmitSubParticleSystem';
import {ForceOverLife} from './ForceOverLife';
import {FrameOverLife} from './FrameOverLife';
import {GravityForce} from './GravityForce';
import {InheritVelocity} from './InheritVelocity';
import {LimitSpeedOverLife} from './LimitSpeedOverLife';
import {Noise} from './Noise';
import {OrbitOverLife} from './OrbitOverLife';
import {RandomizeDirection} from './RandomizeDirection';
import {Rotation3DOverLife} from './Rotation3DOverLife';
import {RotationBySpeed} from './RotationBySpeed';
import {RotationOverLife} from './RotationOverLife';
import {SizeBySpeed} from './SizeBySpeed';
import {SizeOverLife} from './SizeOverLife';
import {SpeedOverLife} from './SpeedOverLife';
import {TurbulenceField} from './TurbulenceField';
import {VelocityOverLife} from './VelocityOverLife';
import {WidthOverLength} from './WidthOverLength';

/**
 * The JSON of a behavior: `type` names it, the other fields are its settings. Each behavior's own
 * JSON interface adds its fields; a plugin's behavior may declare its own interface with a `type`.
 */
export interface BehaviorJSON {
    /** The behavior's type, a key of {@link BehaviorTypes}. */
    type: string;
}

/**
 * A behavior changes particles over time; a particle system runs a list of
 * them every simulation step. Each method is called by the host (the system
 * that owns the behavior), in this order:
 *
 * 1. {@link initialize} once per particle, when it is emitted. The particle is
 *    already in the system's pool, placed and given its start values by the
 *    emitter shape, and converted to the simulation space; `particleSystem` is
 *    the system it belongs to. A behavior that reads a per-particle random
 *    sample starts its generators on `particle.memory` here.
 * 2. {@link frameUpdate} once per step, with the step's length and the system, just before this
 *    behavior updates its particles (after the behaviors before it have updated theirs). Per-step
 *    work (decomposing the emitter's transform, advancing a time offset) belongs here. A behavior
 *    may join a system that already plays: its particles were born before and never pass through
 *    `initialize`, so what this behavior needs of the system it takes here.
 * 3. {@link update} once per live particle, or {@link updateAll} once for the
 *    whole pool when it is implemented. The particle's `age` is the age at the
 *    start of the step; the host adds `delta` and integrates the velocity
 *    after every behavior has run. Over-life curves are read at the age the
 *    step ends at, `stepEndAge` (or `stepEndLife` as a fraction of
 *    the life), the age the particle is drawn at, as Unity reads them.
 * 4. {@link particleDied}, for a behavior that has it, once for each particle that dies in the
 *    step, after every behavior has run.
 * 5. {@link reset} when the system restarts, before it emits again: state
 *    accumulated across steps goes back to how it was before the first one.
 *
 * Randomness is drawn through `random()` from `quarks.core`'s `util/random`,
 * never `Math.random`, so a host that runs its steps inside `setRandomSource`
 * (or `withRandomSource`) with a seeded generator replays the same effect, as
 * babylon.quarks does for a system with a `seed`. Any other state a behavior
 * keeps must be derived from its settings, so a `clone()` or a saved and
 * reloaded copy behaves the same.
 *
 * {@link toJSON} writes the behavior's settings as plain data, the `type` and
 * every field (a few leave out a zero or empty value); `BehaviorTypes[type].loadJSON` reads it back, and reads a missing
 * field as its default. An effect file holds {@link BehaviorToJSON}, which leaves
 * out the fields at their defaults. The `params` of that entry list the fields an
 * editor shows.
 */
export interface Behavior {
    /** The name the behavior is registered under in {@link BehaviorTypes}. */
    type: string;
    /** Called once per particle when it is emitted; see the interface's description for when. */
    initialize(particle: Particle, particleSystem: IParticleSystem): void;
    /** Called once per live particle per step, with the step's length in seconds. */
    update(particle: Particle, delta: number): void;
    /**
     * Optional bulk form of {@link update}, applied to `particles[0..count)`.
     *
     * The per-particle `update` is reached through one call site shared by every
     * behavior type, which leaves it megamorphic: V8 can neither inline it nor
     * specialise the generator calls inside. A behavior that implements this
     * instead gets one call per frame and a loop it owns, where those calls are
     * monomorphic. Implementations must skip dead particles (`age >= life`)
     * exactly as the per-particle path does, and must produce identical results.
     *
     * With a single kind of behavior that has no bulk form, the call site is not megamorphic, and
     * `update` is as fast. In a system of tens of thousands of particles it can be the faster one:
     * babylon.quarks reads the particles ahead for it, which a loop of the behavior's own goes without.
     *
     * Behaviors that do not implement it keep working unchanged. A subclass that overrides
     * `update` but not `updateAll` has its `update` called, not the inherited `updateAll`.
     */
    updateAll?(particles: Array<Particle>, count: number, delta: number): void;
    /**
     * Called once per step before this behavior updates the particles, with the step's length in
     * seconds and the system it runs in. {@link initialize} has not told a behavior its system yet
     * when it joined one already playing. Optional, as not every host passes it: a behavior that is
     * not told keeps the system it knows.
     */
    frameUpdate(delta: number, particleSystem?: IParticleSystem): void;
    /**
     * Optional, for a behavior whose {@link update} goes by where the emitter is: its matrix, its
     * velocity or the system's `motionScale`. Takes in where it is now, for the updates to come,
     * and returns whether they go by it at all with the settings as they are.
     *
     * A system that emits in many places at once (babylon.quarks' `SharedEffect`) puts its emitter
     * at each of them in turn, calls this and updates the particles emitted there. Any other system
     * calls {@link frameUpdate} alone, which has to take the emitter in as well. Without it all the
     * particles are updated as if the emitter was where `frameUpdate` found it.
     */
    followEmitter?(): boolean;
    /**
     * Optional, beside {@link followEmitter}: whether the updates go by nothing of the emitter but
     * the system's `motionScale`, with the settings as they are. Each place costs a pass over the
     * particles emitted there; to a behavior that returns true, places of one scale are one.
     */
    followsScaleOnly?(): boolean;
    /**
     * Optional. Called once for a particle that dies, in the step it does: after every behavior has
     * updated the particles and before they move, so it is where it died. Either its age reaches
     * its life by the end of the step, or something ended it early: a behavior, as a collision with
     * `lifetimeLoss` does, or code that set its `age` or `life`. In the latter case {@link update}
     * may not have been called for it in this step.
     *
     * One that is given more life here, a lower `age` or a longer `life`, lives on, and this is called
     * for it again when it dies.
     *
     * The particle's object goes to the next one born: copy what is needed of it. Particles that a
     * ring buffer holds or loops do not die, and one that is removed, by a `clear()` or a restart
     * say, has not died. A trail's particle dies before its trail has faded. What the system is told
     * to emit from here (babylon.quarks' `emitParticles`) is born once the step has ended.
     *
     * The position is in the space the system simulates in. For a place in the world take it, unless
     * the system is in world space, through `particle.parentMatrix ?? system.emitter.matrixWorld`:
     * where a system emits in many places at once, the emitter stands at one of them for all the
     * calls, and {@link followEmitter} is not called before. Not every host calls this.
     */
    particleDied?(particle: Particle): void;
    /** The behavior's settings as plain data, with its `type`; see the interface's description. */
    toJSON(): BehaviorJSON;
    /** A copy with the same settings that shares nothing mutable with this one. */
    clone(): Behavior;
    /**
     * Called when the system restarts (not when a looping system starts its next loop): forget
     * state accumulated across steps, so the replay starts as the first play did.
     */
    reset(): void;
}

/**
 * How a behavior type is registered in {@link BehaviorTypes}: its name, class, editor fields and
 * JSON reader.
 */
export interface BehaviorPlugin {
    /** The name the behavior's JSON uses as `type`. */
    type: string;
    /** The behavior's class. */
    constructor: Constructable<Behavior>;
    /** The fields an editor shows, with the kinds of value each takes. */
    params: ParameterPair[];
    /**
     * Reads the behavior from its JSON, for the system `particleSystem`. It is also called, twice per save, by
     * {@link BehaviorToJSON} to find the fields at their defaults, so it must only read: no
     * registration with the system, no resources that need freeing.
     */
    loadJSON(json: BehaviorJSON, particleSystem: IParticleSystem): Behavior; // Method syntax: a plugin may type its own JSON.
}

/** The behavior types effect files can name, by type; plugins add more. */
export const BehaviorTypes: {[key: string]: BehaviorPlugin} = {
    ApplyForce: {
        type: 'ApplyForce',
        constructor: ApplyForce,
        params: [
            ['direction', ['vec3']],
            ['magnitude', ['value']],
            ['space', ['string']],
            ['scaleWithEmitter', ['boolean']],
        ],
        loadJSON: ApplyForce.fromJSON,
    },
    Noise: {
        type: 'Noise',
        constructor: Noise,
        params: [
            ['frequency', ['value']],
            ['power', ['value']],
            ['positionAmount', ['value']],
            ['rotationAmount', ['value']],
            ['scrollSpeed', ['value']],
            ['remap', ['valueFunc']],
        ],
        loadJSON: Noise.fromJSON,
    },
    TurbulenceField: {
        type: 'TurbulenceField',
        constructor: TurbulenceField,
        params: [
            ['scale', ['vec3']],
            ['octaves', ['number']],
            ['velocityMultiplier', ['vec3']],
            ['timeScale', ['vec3']],
            ['seed', ['number']],
        ],
        loadJSON: TurbulenceField.fromJSON,
    },
    GravityForce: {
        type: 'GravityForce',
        constructor: GravityForce,
        params: [
            ['center', ['vec3']],
            ['magnitude', ['number']],
        ],
        loadJSON: GravityForce.fromJSON,
    },
    ColorOverLife: {
        type: 'ColorOverLife',
        constructor: ColorOverLife,
        params: [['color', ['colorFunc']]],
        loadJSON: ColorOverLife.fromJSON,
    },
    RotationOverLife: {
        type: 'RotationOverLife',
        constructor: RotationOverLife,
        params: [['angularVelocity', ['value', 'valueFunc']]],
        loadJSON: RotationOverLife.fromJSON,
    },
    Rotation3DOverLife: {
        type: 'Rotation3DOverLife',
        constructor: Rotation3DOverLife,
        params: [
            ['angularVelocity', ['rotationFunc']],
            ['integration', ['string']],
        ],
        loadJSON: Rotation3DOverLife.fromJSON,
    },
    SizeOverLife: {
        type: 'SizeOverLife',
        constructor: SizeOverLife,
        params: [['size', ['value', 'valueFunc', 'vec3Func']]],
        loadJSON: SizeOverLife.fromJSON,
    },
    ColorBySpeed: {
        type: 'ColorBySpeed',
        constructor: ColorBySpeed,
        params: [
            ['color', ['colorFunc']],
            ['speedRange', ['range']],
        ],
        loadJSON: ColorBySpeed.fromJSON,
    },
    RotationBySpeed: {
        type: 'RotationBySpeed',
        constructor: RotationBySpeed,
        params: [
            ['angularVelocity', ['value', 'valueFunc']],
            ['speedRange', ['range']],
        ],
        loadJSON: RotationBySpeed.fromJSON,
    },
    SizeBySpeed: {
        type: 'SizeBySpeed',
        constructor: SizeBySpeed,
        params: [
            ['size', ['value', 'valueFunc', 'vec3Func']],
            ['speedRange', ['range']],
        ],
        loadJSON: SizeBySpeed.fromJSON,
    },
    SpeedOverLife: {
        type: 'SpeedOverLife',
        constructor: SpeedOverLife,
        params: [['speed', ['value', 'valueFunc']]],
        loadJSON: SpeedOverLife.fromJSON,
    },
    FrameOverLife: {
        type: 'FrameOverLife',
        constructor: FrameOverLife,
        params: [
            ['frame', ['value', 'valueFunc']],
            ['fps', ['number']],
            ['cycles', ['number']],
            ['frameCount', ['number']],
            ['loop', ['boolean']],
            ['random', ['boolean']],
            ['startFrame', ['value']],
            ['rowLength', ['number']],
            ['rowCount', ['number']],
            ['row', ['number']],
            ['randomRow', ['boolean']],
        ],
        loadJSON: FrameOverLife.fromJSON,
    },
    ForceOverLife: {
        type: 'ForceOverLife',
        constructor: ForceOverLife,
        params: [
            ['x', ['value', 'valueFunc']],
            ['y', ['value', 'valueFunc']],
            ['z', ['value', 'valueFunc']],
            ['space', ['string']],
            ['randomized', ['boolean']],
            ['scaleWithEmitter', ['boolean']],
        ],
        loadJSON: ForceOverLife.fromJSON,
    },
    VelocityOverLife: {
        type: 'VelocityOverLife',
        constructor: VelocityOverLife,
        params: [
            ['linearX', ['value', 'valueFunc']],
            ['linearY', ['value', 'valueFunc']],
            ['linearZ', ['value', 'valueFunc']],
            ['orbitalX', ['value', 'valueFunc']],
            ['orbitalY', ['value', 'valueFunc']],
            ['orbitalZ', ['value', 'valueFunc']],
            ['space', ['string']],
            ['radial', ['value', 'valueFunc']],
            ['orbitalOffset', ['vec3']],
        ],
        loadJSON: VelocityOverLife.fromJSON,
    },
    InheritVelocity: {
        type: 'InheritVelocity',
        constructor: InheritVelocity,
        params: [
            ['multiplier', ['value', 'valueFunc']],
            ['mode', ['string']],
        ],
        loadJSON: InheritVelocity.fromJSON,
    },
    OrbitOverLife: {
        type: 'OrbitOverLife',
        constructor: OrbitOverLife,
        params: [
            ['orbitSpeed', ['value', 'valueFunc']],
            ['axis', ['vec3']],
            ['space', ['string']],
        ],
        loadJSON: OrbitOverLife.fromJSON,
    },
    CustomData: {
        type: 'CustomData',
        constructor: CustomData,
        params: [
            ['custom1', ['customDataStream']],
            ['custom2', ['customDataStream']],
        ],
        loadJSON: CustomData.fromJSON,
    },
    WidthOverLength: {
        type: 'WidthOverLength',
        constructor: WidthOverLength,
        params: [
            ['width', ['value', 'valueFunc']],
            ['absolute', ['boolean']],
        ],
        loadJSON: WidthOverLength.fromJSON,
    },
    ColorOverLength: {
        type: 'ColorOverLength',
        constructor: ColorOverLength,
        params: [['color', ['colorFunc']]],
        loadJSON: ColorOverLength.fromJSON,
    },
    ChangeEmitDirection: {
        type: 'ChangeEmitDirection',
        constructor: ChangeEmitDirection,
        params: [['angle', ['value']]],
        loadJSON: ChangeEmitDirection.fromJSON,
    },
    RandomizeDirection: {
        type: 'RandomizeDirection',
        constructor: RandomizeDirection,
        params: [['amount', ['number']]],
        loadJSON: RandomizeDirection.fromJSON,
    },
    ApplySequences: {
        type: 'ApplySequences',
        constructor: ApplySequences,
        // The sequencers are appended in code (appendSequencer); only the delay is a plain parameter.
        params: [['delay', ['number']]],
        loadJSON: ApplySequences.fromJSON,
    },
    EmitSubParticleSystem: {
        type: 'EmitSubParticleSystem',
        constructor: EmitSubParticleSystem,
        params: [
            ['particleSystem', ['self']],
            ['useVelocityAsBasis', ['boolean']],
            ['subParticleSystem', ['particleSystem']],
            ['mode', ['number']],
            ['emitProbability', ['number']],
            ['inherit', ['subEmitterInherit']],
            ['dieWithParent', ['boolean']],
        ],
        loadJSON: EmitSubParticleSystem.fromJSON,
    },
    LimitSpeedOverLife: {
        type: 'LimitSpeedOverLife',
        constructor: LimitSpeedOverLife,
        params: [
            ['speed', ['value', 'valueFunc', 'vec3Func']],
            ['dampen', ['number']],
            ['space', ['string']],
        ],
        loadJSON: LimitSpeedOverLife.fromJSON,
    },
    ApplyCollision: {
        type: 'ApplyCollision',
        constructor: ApplyCollision,
        // The resolver is host-provided (getPhysicsResolver), not serialized.
        params: [
            ['bounce', ['number']],
            ['planes', ['collisionPlanes']],
            ['dampen', ['number']],
            ['lifetimeLoss', ['number']],
            ['radiusScale', ['number']],
        ],
        loadJSON: ApplyCollision.fromJSON,
    },
};

/**
 * Reads a behavior. A type no plugin registered warns and gives `null`; the system loads without
 * that behavior.
 */
export function BehaviorFromJSON(json: BehaviorJSON, particleSystem: IParticleSystem): Behavior | null {
    const behavior = json ? BehaviorTypes[json.type] : undefined;
    if (behavior) {
        return readWithin(json, () => behavior.loadJSON(json, particleSystem));
    }
    warnFormat(`${describePart('behavior', json)}; it is skipped.`);
    return null;
}

/**
 * The JSON an effect file holds for `behavior`: its {@link Behavior.toJSON}, which writes every
 * field, without the fields equal to the defaults {@link BehaviorFromJSON} reads a missing field as.
 * A field is left out only when the smaller JSON reads back, without a warning, to the same
 * behavior; a plugin behavior that cannot be read from its type alone keeps every field.
 */
export function BehaviorToJSON(behavior: Behavior, particleSystem: IParticleSystem): BehaviorJSON {
    const full = behavior.toJSON();
    const plugin = BehaviorTypes[full?.type];
    if (!plugin) return full;
    return withoutDefaults(full, (json) => plugin.loadJSON(json, particleSystem).toJSON());
}
