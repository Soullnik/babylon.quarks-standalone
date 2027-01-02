import {ConstantValue, FunctionValueGenerator, ValueGenerator, ValueGeneratorFromJSON} from '../functions';
import type {ValueGeneratorJSON} from '../functions/FunctionJSON';
import {valueGeneratorFrom, type ValueInput} from '../functions/inputs';
import {IParticleSystem} from '../IParticleSystem';
import {Quaternion, Vector3} from '../math';
import {Particle} from '../Particle';
import {readPart} from '../util/JSONUtil';
import {Behavior, BehaviorJSON} from './Behavior';
import {livesInParents, parentFrame} from './ParentFrame';
import {stepEndLife} from './stepAge';

/**
 * How {@link InheritVelocity} applies the emitter's velocity: `'initial'` once at spawn,
 * `'current'` every step.
 */
export type InheritVelocityMode = 'initial' | 'current';

/** The JSON of an inherited emitter velocity: a {@link InheritVelocity}. */
export interface InheritVelocityJSON extends BehaviorJSON {
    /** The share of the emitter velocity; 1 when absent. */
    multiplier?: ValueGeneratorJSON;
    /** When the velocity is taken; `'initial'` when absent. */
    mode?: 'initial' | 'current';
}

/**
 * Make particles inherit the emitter's movement velocity (Unity's "Inherit Velocity").
 * 'initial' adds the emitter velocity to the particle velocity once at spawn;
 * 'current' displaces particles by the current emitter velocity every frame.
 * Either way they go the way the emitter does in the world, also in a sub emitter simulated in
 * local space, whose particles are turned with their parents.
 */
export class InheritVelocity implements Behavior {
    type = 'InheritVelocity';
    /** How much of the emitter's velocity the particles take, over their life. */
    multiplier: FunctionValueGenerator | ValueGenerator;
    /** The system this behavior is run by; undefined until its first step or particle there. */
    ps?: IParticleSystem;

    /**
     * @param multiplier - How much of the emitter's velocity the particles take, over their life:
     *   a number, `[min, max]` or a generator; 1 by default.
     * @param mode - When it applies, see {@link InheritVelocityMode}; `'initial'` by default.
     */
    constructor(
        multiplier: ValueInput = 1,
        public mode: InheritVelocityMode = 'initial'
    ) {
        this.multiplier = valueGeneratorFrom(multiplier, 'multiplier');
    }

    /**
     * Scratch value.
     * @internal
     */
    _temp = new Vector3();
    /**
     * Scratch value.
     * @internal
     */
    _tempPos = new Vector3();
    /**
     * Scratch value.
     * @internal
     */
    _tempQInv = new Quaternion();
    /**
     * Scratch value.
     * @internal
     */
    _tempScaleInv = new Vector3(1, 1, 1);
    /**
     * Whether the velocity is converted by the frame of each particle's parent, in a sub emitter
     * simulated in local space, and not by the emitter's.
     * @internal
     */
    _inParents = false;

    initialize(particle: Particle, particleSystem: IParticleSystem): void {
        this.ps = particleSystem;
        this.multiplier.startGen(particle.memory);
        if (this.mode === 'initial' && particleSystem.emitterVelocity) {
            this._temp.copy(particleSystem.emitterVelocity);
            if (livesInParents(particleSystem)) {
                // The parent may have moved since a frame was last read.
                parentFrame.forget();
                parentFrame.enter(particle, particleSystem);
                this._temp.applyMatrix3(parentFrame.inverse);
            } else if (!particleSystem.worldSpace) {
                // initialize runs during emit(), before this frame's frameUpdate cache
                // exists, so decompose the emitter matrix on demand.
                this.decomposeInverse(particleSystem);
                this._temp.multiply(this._tempScaleInv).applyQuaternion(this._tempQInv);
            }
            particle.velocity.addScaledVector(this._temp, this.multiplier.genValue(particle.memory, 0));
        }
    }

    frameUpdate(delta: number, particleSystem?: IParticleSystem): void {
        if (particleSystem !== undefined) {
            this.ps = particleSystem;
        }
        this.followEmitter();
    }

    followEmitter(): boolean {
        this._inParents = this.mode === 'current' && livesInParents(this.ps);
        if (this._inParents) {
            parentFrame.forget();
        } else if (this.ps && !this.ps.worldSpace) {
            this.decomposeInverse(this.ps);
        }
        return this.mode === 'current';
    }

    /**
     * Puts the emitter's velocity in the frame of the particle's parent into {@link _temp}.
     * @internal
     */
    _turnFor(particle: Particle): void {
        parentFrame.enter(particle, this.ps!);
        this._temp.copy(this.ps!.emitterVelocity!).applyMatrix3(parentFrame.inverse);
    }

    update(particle: Particle, delta: number): void {
        // ps is undefined before the behavior's first step or particle in a system.
        if (this.mode !== 'current' || this.ps === undefined || !this.ps.emitterVelocity) {
            return;
        }
        if (this._inParents) {
            this._turnFor(particle);
        } else {
            this._temp.copy(this.ps.emitterVelocity);
            if (!this.ps.worldSpace) {
                this._temp.multiply(this._tempScaleInv).applyQuaternion(this._tempQInv);
            }
        }
        particle.position.addScaledVector(
            this._temp,
            this.multiplier.genValue(particle.memory, stepEndLife(particle, delta)) * delta
        );
    }

    private decomposeInverse(particleSystem: IParticleSystem): void {
        particleSystem.emitter.matrixWorld.decompose(this._tempPos, this._tempQInv, this._tempScaleInv);
        this._tempQInv.invert();
        this._tempScaleInv.set(1 / this._tempScaleInv.x, 1 / this._tempScaleInv.y, 1 / this._tempScaleInv.z);
    }

    toJSON(): InheritVelocityJSON {
        return {
            type: this.type,
            multiplier: this.multiplier.toJSON(),
            mode: this.mode,
        };
    }

    /**
     * Reads {@link InheritVelocity.toJSON} output; a field the JSON leaves out takes its default.
     */
    static fromJSON(json: InheritVelocityJSON): Behavior {
        return new InheritVelocity(
            json.multiplier
                ? (readPart(json, 'multiplier', ValueGeneratorFromJSON) as FunctionValueGenerator)
                : new ConstantValue(1),
            json.mode === 'current' ? 'current' : 'initial'
        );
    }

    clone(): Behavior {
        return new InheritVelocity(this.multiplier.clone(), this.mode);
    }
    reset(): void {}
}
