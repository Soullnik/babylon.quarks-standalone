import {ConstantValue, ValueGenerator, ValueGeneratorFromJSON} from '../functions';
import type {ValueGeneratorJSON, Vector3ArrayJSON} from '../functions/FunctionJSON';
import {valueGeneratorFrom, type ValueInput} from '../functions/inputs';
import {IParticleSystem} from '../IParticleSystem';
import type {Vector3Like} from '../Like';
import {Vector3} from '../math';
import {vector3From} from '../math/fromLike';
import {Particle} from '../Particle';
import {readPart, readVector3} from '../util/JSONUtil';
import {Behavior, BehaviorJSON} from './Behavior';
import {BehaviorSpace, EmitterFrame, readBehaviorSpace} from './EmitterFrame';
import {livesInParents, parentFrame} from './ParentFrame';

/** The JSON of a force in a fixed direction: a {@link ApplyForce}. */
export interface ApplyForceJSON extends BehaviorJSON {
    /** The direction, normalised when read. */
    direction?: Vector3ArrayJSON;
    /** The strength. */
    magnitude?: ValueGeneratorJSON;
    /** The strength, as files before `magnitude` named it. */
    force?: ValueGeneratorJSON;
    /** The space the direction is in; `'world'` when absent. */
    space?: BehaviorSpace;
    /** Whether the force scales with the emitter; true when absent. Written only when false. */
    scaleWithEmitter?: boolean;
}

/**
 * Apply a constant force along one direction to every particle, like gravity or wind.
 *
 * `magnitude` is rolled per particle when it is emitted: a {@link ConstantValue} pushes every
 * particle equally, an {@link IntervalValue} gives each particle its own strength for its whole
 * life, as Unity's Force over Lifetime does with Random Between Two Constants.
 *
 * The direction is authored in {@link space}: world axes by default, so gravity stays down
 * however the emitter is turned, or a sub emitter's parent particle, or the emitter's own axes with
 * `'local'`. The force scales with the emitter as {@link ForceOverLife}'s does, unless
 * {@link scaleWithEmitter} is false: gravity keeps its strength in world units however the emitter
 * is scaled. Applies in every render mode.
 */
export class ApplyForce implements Behavior {
    type = 'ApplyForce';
    /** The force's strength, in units per second squared, rolled per particle. */
    magnitude: ValueGenerator;
    /** The system this behavior is run by; undefined until its first step or particle there. */
    ps?: IParticleSystem;
    /** The emitter's transform this frame, refreshed by {@link frameUpdate}. */
    readonly _frame = new EmitterFrame();
    /** {@link direction} in the simulation space, refreshed by {@link frameUpdate}. */
    readonly _direction = new Vector3();
    /**
     * Whether what is authored is converted by the frame of each particle's parent, in a sub emitter
     * simulated in local space, and not by {@link _frame}; refreshed with it.
     * @internal
     */
    _inParents = false;

    private _directionValue: Vector3;

    /**
     * The direction of the force; its length scales it.
     * Set it from any `Vector3Like`, such as a Babylon `Vector3`; the value is copied.
     */
    get direction(): Vector3 {
        return this._directionValue;
    }

    set direction(value: Vector3Like) {
        this._directionValue = vector3From(value);
    }

    constructor(
        /** The direction of the force; its length scales it. */
        direction: Vector3Like,
        /** See {@link ApplyForce.magnitude}; a number, `[min, max]` or a generator. */
        magnitude: ValueInput<ValueGenerator>,
        /** The space the direction is authored in; `'world'` by default. */
        public space: BehaviorSpace = 'world',
        /**
         * Whether the force scales with the emitter, as {@link ForceOverLife.scaleWithEmitter}; true
         * by default. False for gravity, which pulls as hard on a scaled copy of an effect.
         */
        public scaleWithEmitter = true
    ) {
        this.magnitude = valueGeneratorFrom(magnitude, 'magnitude');
        this._directionValue = vector3From(direction);
        this._direction.copy(this.direction);
    }

    initialize(particle: Particle, particleSystem: IParticleSystem): void {
        this.ps = particleSystem;
        this.magnitude.startGen(particle.memory);
    }

    /**
     * What the magnitude is multiplied by before it reaches the velocity: the
     * step, and the system's `motionScale` for a world force in a world-space
     * system that scales with the emitter. An unknown system
     * (before {@link ps} is set) counts as world space.
     */
    _step(delta: number): number {
        const system = this.ps;
        const worldSpace = system === undefined || system.worldSpace;
        return worldSpace && this.space === 'world' && this.scaleWithEmitter
            ? delta * (system?.motionScale ?? 1)
            : delta;
    }

    /**
     * Takes {@link _direction} into the frame of the particle's parent.
     * @internal
     */
    _turnFor(particle: Particle): void {
        parentFrame.enter(particle, this.ps!);
        this._direction.copy(this.direction).applyMatrix3(parentFrame.force(this.space, this.scaleWithEmitter));
    }

    update(particle: Particle, delta: number): void {
        if (this._inParents) {
            this._turnFor(particle);
        }
        const scale = this.magnitude.genValue(particle.memory) * this._step(delta);
        const direction = this._direction;
        const velocity = particle.velocity;
        velocity.x += direction.x * scale;
        velocity.y += direction.y * scale;
        velocity.z += direction.z * scale;
    }

    updateAll(particles: Array<Particle>, count: number, delta: number): void {
        const generator = this.magnitude;
        const direction = this._direction;
        const step = this._step(delta);
        const inParents = this._inParents;
        // A constant force is the same for every particle, so it collapses to
        // three numbers computed once per frame.
        const constant = generator instanceof ConstantValue;
        const fixed = constant ? generator.value * step : 0;
        for (let i = 0; i < count; i++) {
            const particle = particles[i];
            if (particle.age >= particle.life) {
                continue;
            }
            if (inParents) {
                this._turnFor(particle);
            }
            const scale = constant ? fixed : generator.genValue(particle.memory) * step;
            const velocity = particle.velocity;
            velocity.x += direction.x * scale;
            velocity.y += direction.y * scale;
            velocity.z += direction.z * scale;
        }
    }

    frameUpdate(delta: number, particleSystem?: IParticleSystem): void {
        if (particleSystem !== undefined) {
            this.ps = particleSystem;
        }
        this.followEmitter();
    }

    followEmitter(): boolean {
        this._direction.copy(this.direction);
        const system = this.ps;
        this._inParents = false;
        if (system === undefined) {
            return false;
        }
        const {space, scaleWithEmitter} = this;
        // The frame is only read when the force needs converting.
        if (livesInParents(system)) {
            this._inParents = EmitterFrame.forceReadsFrame(space, false, scaleWithEmitter);
            parentFrame.forget();
            return false;
        }
        if (EmitterFrame.forceReadsFrame(space, system.worldSpace, scaleWithEmitter)) {
            this._frame.refresh(system);
            this._frame.forceToSimulation(this._direction, space, system.worldSpace, scaleWithEmitter);
        }
        return EmitterFrame.forceGoesByFrame(space, system.worldSpace, scaleWithEmitter);
    }

    followsScaleOnly(): boolean {
        const worldSpace = this.ps?.worldSpace ?? false;
        return !EmitterFrame.forceReadsFrame(this.space, worldSpace, this.scaleWithEmitter);
    }

    toJSON(): ApplyForceJSON {
        return {
            type: this.type,
            direction: [this.direction.x, this.direction.y, this.direction.z],
            magnitude: this.magnitude.toJSON(),
            ...(this.space !== 'world' ? {space: this.space} : {}),
            ...(this.scaleWithEmitter ? {} : {scaleWithEmitter: false}),
        };
    }

    /** Reads {@link ApplyForce.toJSON} output; a field the JSON leaves out takes its default. */
    static fromJSON(json: ApplyForceJSON): Behavior {
        // Files from before `magnitude` call it `force`.
        const magnitude = !json.magnitude && json.force ? 'force' : 'magnitude';
        return new ApplyForce(
            readVector3(json.direction, new Vector3(0, 0, 0)),
            readPart(json, magnitude, ValueGeneratorFromJSON) as ValueGenerator,
            readBehaviorSpace(json.space, 'world'),
            json.scaleWithEmitter !== false
        );
    }

    clone(): Behavior {
        return new ApplyForce(this.direction.clone(), this.magnitude.clone(), this.space, this.scaleWithEmitter);
    }

    reset(): void {}
}
