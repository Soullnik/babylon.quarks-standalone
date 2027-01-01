import {FunctionValueGenerator, ValueGenerator, ValueGeneratorFromJSON, Vector3Function} from '../functions';
import type {ValueGeneratorJSON, Vector3FunctionJSON} from '../functions/FunctionJSON';
import {valueGeneratorFrom, type ValueInput} from '../functions/inputs';
import {IParticleSystem} from '../IParticleSystem';
import {Vector3} from '../math';
import {Particle} from '../Particle';
import {readPart} from '../util/JSONUtil';
import {Behavior, BehaviorJSON} from './Behavior';
import {BehaviorSpace, EmitterFrame, readBehaviorSpace} from './EmitterFrame';
import {livesInParents, parentFrame} from './ParentFrame';
import {stepEndLife} from './stepAge';

/**
 * The step rate `dampen` is defined at, as Unity defines it: `dampen` of the excess goes in each
 * 1/30 s (measured in Unity 6: the excess left after a step of `delta` seconds is
 * `(1 - dampen) ^ (30 * delta)`).
 */
const REFERENCE_RATE = 30;

/** The JSON of a speed limit over life: a {@link LimitSpeedOverLife}. */
export interface LimitSpeedOverLifeJSON extends BehaviorJSON {
    /** The limit: one curve for the speed, or a `Vector3Function` for each axis. */
    speed: ValueGeneratorJSON | Vector3FunctionJSON;
    /** How much excess speed goes per step; 1 when absent. */
    dampen?: number;
    /** The space of per-axis limits; `'local'` when absent. Written only when not the default. */
    space?: BehaviorSpace;
}

/**
 * Limits the speed of particles over their life, like Unity's Limit Velocity over Lifetime: a
 * particle faster than `speed` loses part of the excess each step. As in Unity, the emitter's
 * scale does not change the limit of a world-space system; a local-space system's limit is in
 * the emitter's frame, which the scale scales.
 *
 * With a {@link Vector3Function} as `speed` it is Unity's Separate Axes: each component of the
 * velocity, measured along the axes of {@link space}, is limited by its own curve and keeps its
 * sign. Applies in every render mode.
 */
export class LimitSpeedOverLife implements Behavior {
    type = 'LimitSpeedOverLife';
    /**
     * The speed limit over the particle's life: one curve for the speed, or a
     * {@link Vector3Function} with a limit for each axis (Unity's Separate Axes).
     */
    speed: FunctionValueGenerator | ValueGenerator | Vector3Function;
    /**
     * The system this behavior is run by; undefined until its first step or particle there. Its
     * space decides whether per-axis limits are converted.
     */
    ps?: IParticleSystem;
    /** The emitter's transform this frame, refreshed by {@link frameUpdate} for per-axis limits. */
    readonly _frame = new EmitterFrame();
    /**
     * Whether what is authored is converted by the frame of each particle's parent, in a sub emitter
     * simulated in local space, and not by {@link _frame}; refreshed with it.
     * @internal
     */
    _inParents = false;
    /**
     * Scratch values.
     * @internal
     */
    _limit = new Vector3();
    /** @internal */
    _velocity = new Vector3();

    initialize(particle: Particle, particleSystem?: IParticleSystem): void {
        if (particleSystem !== undefined) {
            this.ps = particleSystem;
        }
        this.speed.startGen(particle.memory);
    }

    constructor(
        /** See {@link LimitSpeedOverLife.speed}; a number, `[min, max]` or a generator. */
        speed: ValueInput<FunctionValueGenerator | ValueGenerator | Vector3Function>,
        /**
         * How much of the excess speed goes, from 0 (none) to 1, clamped, as Unity's Dampen:
         * `dampen` of it in each 1/30 s, compounded over other step lengths so the result does not
         * depend on the frame rate. At 1 the speed is held at the limit.
         */
        public dampen: number,
        /**
         * The axes per-axis limits are measured along, as Unity's Space setting: the emitter's own
         * (`'local'`, the default), which turn and scale with it, or the world's. A single speed
         * limit has no axes and ignores it.
         */
        public space: BehaviorSpace = 'local'
    ) {
        this.speed = valueGeneratorFrom(speed, 'speed');
    }

    /**
     * Whether the frame is read: per-axis limits authored in another space than the simulation's.
     * @internal
     */
    _convertsSpace(): boolean {
        const worldSpace = this.ps === undefined || this.ps.worldSpace;
        return this.speed instanceof Vector3Function && worldSpace !== (this.space === 'world');
    }

    /**
     * Limits each axis of `velocity` (in the simulation space) by the per-axis limits at `t`.
     * The excess is worked out in {@link space} and taken off in the simulation space, so an axis
     * the emitter's scale flattens keeps its velocity rather than losing it.
     * @internal
     */
    _limitAxes(particle: Particle, t: number, step: number, convert: boolean) {
        const limit = (this.speed as Vector3Function).genValue(particle.memory, this._limit, t);
        const velocity = this._velocity.copy(particle.velocity);
        const worldSpace = this.ps === undefined || this.ps.worldSpace;
        const inParents = convert && this._inParents;
        if (inParents) {
            parentFrame.enter(particle, this.ps!);
            velocity.applyMatrix3(parentFrame.linear);
        } else if (convert) {
            this._frame.fromSimulation(velocity, this.space, worldSpace);
        }
        const ex = excess(velocity.x, limit.x);
        const ey = excess(velocity.y, limit.y);
        const ez = excess(velocity.z, limit.z);
        if (ex === 0 && ey === 0 && ez === 0) {
            return;
        }
        velocity.set(-ex * step, -ey * step, -ez * step);
        if (inParents) {
            velocity.applyMatrix3(parentFrame.inverse);
        } else if (convert) {
            this._frame.toSimulation(velocity, this.space, worldSpace);
        }
        particle.velocity.add(velocity);
    }

    /** The share of the excess speed one step of `delta` seconds removes; see {@link dampen}. */
    dampenStep(delta: number): number {
        const dampen = this.dampen > 1 ? 1 : this.dampen > 0 ? this.dampen : 0;
        if (delta <= 0) {
            return 0;
        }
        return 1 - Math.pow(1 - dampen, delta * REFERENCE_RATE);
    }

    update(particle: Particle, delta: number): void {
        if (this.speed instanceof Vector3Function) {
            const t = stepEndLife(particle, delta);
            this._limitAxes(particle, t, this.dampenStep(delta), this._convertsSpace());
            return;
        }
        const speed = particle.velocity.length();
        const limit = this.speed.genValue(particle.memory, stepEndLife(particle, delta));
        if (speed > limit) {
            const percent = (speed - limit) / speed;
            particle.velocity.multiplyScalar(1 - percent * this.dampenStep(delta));
        }
    }

    updateAll(particles: Array<Particle>, count: number, delta: number): void {
        const generator = this.speed;
        const dampenStep = this.dampenStep(delta);
        if (generator instanceof Vector3Function) {
            const convert = this._convertsSpace();
            for (let i = 0; i < count; i++) {
                const particle = particles[i];
                if (particle.age < particle.life) {
                    this._limitAxes(particle, stepEndLife(particle, delta), dampenStep, convert);
                }
            }
            return;
        }
        for (let i = 0; i < count; i++) {
            const particle = particles[i];
            if (particle.age >= particle.life) {
                continue;
            }
            const velocity = particle.velocity;
            const speed = velocity.length();
            const limit = generator.genValue(particle.memory, stepEndLife(particle, delta));
            if (speed > limit) {
                velocity.multiplyScalar(1 - ((speed - limit) / speed) * dampenStep);
            }
        }
    }
    toJSON(): LimitSpeedOverLifeJSON {
        return {
            type: this.type,
            speed: this.speed.toJSON(),
            dampen: this.dampen,
            ...(this.space !== 'local' ? {space: this.space} : {}),
        };
    }

    /**
     * Reads {@link LimitSpeedOverLife.toJSON} output; a field the JSON leaves out takes its
     * default, and a speed that is neither a number generator nor a `Vector3Function` warns and
     * reads as 0.
     */
    static fromJSON(json: LimitSpeedOverLifeJSON): Behavior {
        return new LimitSpeedOverLife(
            // A per-axis limit, or one for the speed; anything else warns and reads as 0.
            readPart(json, 'speed', (speed) =>
                speed?.type === 'Vector3Function'
                    ? (Vector3Function.fromJSON(speed as Vector3FunctionJSON) as Vector3Function)
                    : ValueGeneratorFromJSON(speed as ValueGeneratorJSON)
            ),
            typeof json.dampen === 'number' ? json.dampen : 1,
            readBehaviorSpace(json.space, 'local')
        );
    }

    frameUpdate(delta: number, particleSystem?: IParticleSystem): void {
        if (particleSystem !== undefined) {
            this.ps = particleSystem;
        }
        const speed = this.speed;
        if (speed instanceof Vector3Function) {
            speed.x.refreshTable?.();
            speed.y.refreshTable?.();
            speed.z.refreshTable?.();
            this.followEmitter();
        } else {
            speed.refreshTable?.();
        }
    }

    followEmitter(): boolean {
        const converts = this.ps !== undefined && this._convertsSpace();
        this._inParents = converts && livesInParents(this.ps);
        if (this._inParents) {
            parentFrame.forget();
            return false;
        }
        if (converts) {
            this._frame.refresh(this.ps!);
        }
        return converts;
    }

    clone(): Behavior {
        return new LimitSpeedOverLife(
            this.speed.clone() as FunctionValueGenerator | ValueGenerator | Vector3Function,
            this.dampen,
            this.space
        );
    }
    reset(): void {}
}

/** How far `value` is past `limit` (a limit below 0 counts as 0), with its sign; 0 within it. */
function excess(value: number, limit: number): number {
    const bound = limit > 0 ? limit : 0;
    return value > bound ? value - bound : value < -bound ? value + bound : 0;
}
