import {
    ConstantValue,
    FunctionValueGenerator,
    GeneratorMemory,
    ValueGenerator,
    ValueGeneratorFromJSON,
} from '../functions';
import {EmissionState, IParticleSystem} from '../IParticleSystem';
import {Particle} from '../Particle';
import {shellRadius} from '../util/MathUtil';
import {random} from '../util/random';
import {EmitterMode, EmitterShape, getValueFromEmitterMode, ShapeJSON} from './EmitterUtil';
import {ShapeTransform} from './ShapeTransform';
/**
 * Interface representing the parameters for a hemisphere emitter.
 */
export interface HemisphereEmitterParameters {
    /**
     * Radius of the hemisphere, which opens toward +z; a negative value is read as 0. Defaults
     * to 10.
     */
    radius?: number;
    /**
     * Arc of the hemisphere that particles start in, in radians around +z from +x (Unity's Arc, which
     * its inspector shows in degrees); 2π, the default, for the whole hemisphere.
     */
    arc?: number;
    /**
     * Radius Thickness, as in Unity: how far in from the surface particles may start, as a fraction
     * of the radius, clamped to [0, 1]. 0 is the surface only; 1, the default, fills the whole
     * hemisphere, evenly over its volume.
     */
    thickness?: number;
    /**
     * The mode of the emitter.
     * {@link EmitterMode}
     */
    mode?: EmitterMode;
    /**
     * The length of the segment at which the emitter point converges at the start and end, when mode is EmitterMode.Loop or EmitterMode.PingPong.
     * {@link EmitterMode}
     */
    spread?: number;
    /**
     * The speed of the emitter start point when mode is EmitterMode.Loop or EmitterMode.PingPong.
     * {@link EmitterMode}
     */
    speed?: ValueGenerator | FunctionValueGenerator;
    /**
     * Offset, rotation and scale of the shape within the particle system.
     * {@link ShapeTransform}
     */
    transform?: ShapeTransform;
}

/**
 * Emits from the half of a sphere on the +z side (Unity's Hemisphere shape): particles start inside
 * it, or on its surface, and head straight out.
 */
export class HemisphereEmitter implements EmitterShape {
    /** Always `'hemisphere'`. */
    type = 'hemisphere';
    /** Radius of the hemisphere. */
    radius: number;
    /** Arc around z, in radians, that particles start in; 2π for the whole hemisphere. */
    arc: number;
    /**
     * How far in from the surface particles may start, as a fraction of the radius: 0 on the
     * surface, 1 anywhere down to the centre, evenly over the volume; clamped to [0, 1].
     */
    thickness: number;
    /** How the start point moves along the arc, see {@link EmitterMode}. */
    mode: EmitterMode;
    /**
     * Snaps the start point along the arc to multiples of this fraction (Unity's Spread); 0 for
     * none.
     */
    spread: number;
    /**
     * Speed of the arc sweep in arcs per second, for the `Loop` and `PingPong` modes; sampled over
     * the system's cycle.
     */
    speed: ValueGenerator | FunctionValueGenerator;
    /** State the {@link HemisphereEmitter.speed} generator keeps. */
    memory: GeneratorMemory;
    transform?: ShapeTransform;

    constructor(parameters: HemisphereEmitterParameters = {}) {
        this.radius = parameters.radius ?? 10;
        this.arc = parameters.arc ?? 2.0 * Math.PI;
        this.thickness = parameters.thickness ?? 1;
        this.mode = parameters.mode ?? EmitterMode.Random;
        this.spread = parameters.spread ?? 0;
        this.speed = parameters.speed ?? new ConstantValue(1);
        this.memory = [];
        this.transform = parameters.transform;
    }
    private currentValue = 0;
    /** Whether {@link memory} holds the roll of a random speed, made as the sweep starts. */
    private _speedRolled = false;

    /**
     * How far the arc sweep has come, in arcs, for a renderer that places particles itself.
     * @internal
     */
    get _sweep(): number {
        return this.currentValue;
    }

    reset(): void {
        this.currentValue = 0;
        this.memory.length = 0;
        // Emptied, the memory no longer holds the roll a random speed reads.
        this._speedRolled = false;
    }

    /** Advances the arc sweep by `delta` seconds in the `Loop` and `PingPong` modes. */
    update(system: IParticleSystem, delta: number): void {
        if (EmitterMode.Random != this.mode) {
            if (!this._speedRolled) {
                this._speedRolled = true;
                this.speed.startGen(this.memory);
            }
            this.currentValue += this.speed.genValue(this.memory, system.emissionState.time / system.duration) * delta;
        }
    }

    /**
     * Starts `p` at a point of the hemisphere, heading straight out at its start speed.
     */
    initialize(p: Particle, emissionState: EmissionState) {
        const u = getValueFromEmitterMode(this.mode, this.currentValue, this.spread, emissionState);
        const v = random();
        const rand = shellRadius(this.thickness, 3);
        const theta = u * this.arc;
        const phi = Math.acos(v);
        const sinTheta = Math.sin(theta);
        const cosTheta = Math.cos(theta);
        const sinPhi = Math.sin(phi);
        const cosPhi = Math.cos(phi);
        p.position.x = sinPhi * cosTheta;
        p.position.y = sinPhi * sinTheta;
        p.position.z = cosPhi;

        p.velocity.copy(p.position).multiplyScalar(p.startSpeed);
        p.position.multiplyScalar(Math.max(0, this.radius) * rand);

        this.transform?.apply(p);
    }

    /** The shape's JSON. */
    toJSON(): ShapeJSON {
        return {
            type: 'hemisphere',
            radius: this.radius,
            arc: this.arc,
            thickness: this.thickness,
            mode: this.mode,
            spread: this.spread,
            speed: this.speed.toJSON(),
            ...ShapeTransform.toShapeJSON(this.transform),
        };
    }

    /**
     * Reads {@link HemisphereEmitter.toJSON} output; a field the JSON leaves out takes its default.
     */
    static fromJSON(json: ShapeJSON): HemisphereEmitter {
        return new HemisphereEmitter({
            radius: json.radius,
            arc: json.arc,
            thickness: json.thickness,
            mode: json.mode,
            speed: json.speed ? ValueGeneratorFromJSON(json.speed) : undefined,
            transform: ShapeTransform.fromJSON(json.transform),
            spread: json.spread,
        });
    }

    /** A copy with the same settings. */
    clone(): EmitterShape {
        return new HemisphereEmitter({
            radius: this.radius,
            arc: this.arc,
            thickness: this.thickness,
            mode: this.mode,
            speed: this.speed.clone(),
            transform: this.transform?.clone(),
            spread: this.spread,
        });
    }
}
