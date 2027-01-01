import {FunctionValueGenerator, ValueGenerator, ValueGeneratorFromJSON} from '../functions';
import type {ValueGeneratorJSON, Vector3ArrayJSON} from '../functions/FunctionJSON';
import {valueGeneratorFrom, type ValueInput} from '../functions/inputs';
import {IParticleSystem} from '../IParticleSystem';
import type {Vector3Like} from '../Like';
import {Quaternion, Vector3} from '../math';
import {vector3From} from '../math/fromLike';
import {Particle} from '../Particle';
import {readPart} from '../util/JSONUtil';
import {addAnimatedVelocity} from './animatedVelocity';
import {Behavior, BehaviorJSON} from './Behavior';
import {BehaviorSpace, EmitterFrame, readBehaviorSpace} from './EmitterFrame';
import {livesInParents, parentFrame} from './ParentFrame';
import {stepEndLife} from './stepAge';

/** The JSON of an orbit over life: a {@link OrbitOverLife}. */
export interface OrbitOverLifeJSON extends BehaviorJSON {
    /** The angular speed. */
    orbitSpeed: ValueGeneratorJSON;
    /** The axis. */
    axis?: Vector3ArrayJSON;
    /** The space the axis is in; `'local'` when absent. */
    space?: BehaviorSpace;
}

/**
 * Turn particles around an axis over their life, like Unity's Orbital
 * velocity: each particle keeps its distance from the axis and sweeps around
 * it at `orbitSpeed` radians per second.
 *
 * The axis and the pivot are authored in {@link space}. `'local'`, the default,
 * is the emitter's: the axis is in the emitter's axes and the pivot is the
 * emitter's origin, so in a world-space system the orbit follows the emitter
 * and the effect looks the same whichever space the system simulates in.
 * `'world'` orbits the world origin about a world axis wherever the emitter
 * goes (Niagara's Vortex Force with a fixed origin). In a sub emitter simulated in local space
 * `'local'` is the frame of the parent particle, and `'world'` goes around the world's axis however
 * that frame is turned or stretched. The axis need not be a
 * unit vector; only its direction matters, and a zero axis orbits nothing.
 * Applies in every render mode. The velocity of the turn is added to the particle's
 * `animatedVelocity` when it keeps one, as Unity's orbital velocity is part of its animated
 * velocity, so a stretched billboard is drawn along it.
 *
 * For an orbit around three axes at once, with a radial speed or an offset
 * pivot, see `VelocityOverLife`.
 */
export class OrbitOverLife implements Behavior {
    type = 'OrbitOverLife';
    /** Angular speed around the axis over the particle's life, in radians per second. */
    orbitSpeed: FunctionValueGenerator | ValueGenerator;
    /**
     * Scratch value.
     * @internal
     */
    rotation: Quaternion;
    /**
     * Scratch value.
     * @internal
     */
    temp = new Vector3();
    /** The system this behavior is run by; undefined until its first step or particle there. */
    ps?: IParticleSystem;
    /** The emitter's transform this frame, refreshed by {@link frameUpdate}. */
    readonly _frame = new EmitterFrame();
    /**
     * Unit {@link axis} in the simulation space, or zero for a zero axis; refreshed by {@link frameUpdate}.
     * In the world instead in a sub emitter simulated in local space, as {@link _center} is.
     */
    readonly _axis = new Vector3(0, 1, 0);
    /** The pivot in the simulation space; refreshed by {@link frameUpdate}. */
    readonly _center = new Vector3();
    /**
     * Whether each particle orbits in the world from the frame of its parent, in a sub emitter simulated
     * in local space, and {@link _frame} is not read; refreshed with it.
     * @internal
     */
    _inParents = false;
    /**
     * The angle {@link _turnFor} turns by: a field, since a number handed to a call may be boxed.
     * @internal
     */
    _angle = 0;

    private _axisValue: Vector3;

    /**
     * The axis orbited, in {@link OrbitOverLife.space | space}; its length is ignored.
     * Set it from any `Vector3Like`, such as a Babylon `Vector3`; the value is copied.
     */
    get axis(): Vector3 {
        return this._axisValue;
    }

    set axis(value: Vector3Like) {
        this._axisValue = vector3From(value);
    }

    constructor(
        /** See {@link OrbitOverLife.orbitSpeed}; a number, `[min, max]` or a generator. */
        orbitSpeed: ValueInput,
        /** The axis orbited, in {@link OrbitOverLife.space | space}; its length is ignored. */
        axis: Vector3Like = new Vector3(0, 1, 0),
        /** The space the axis and the pivot are authored in; `'local'` (the emitter's) by default. */
        public space: BehaviorSpace = 'local'
    ) {
        this.orbitSpeed = valueGeneratorFrom(orbitSpeed, 'orbitSpeed');
        this._axisValue = vector3From(axis);
        this.rotation = new Quaternion();
        this.refreshAxis();
    }

    initialize(particle: Particle, particleSystem: IParticleSystem): void {
        this.ps = particleSystem;
        this.orbitSpeed.startGen(particle.memory);
    }

    /** Recomputes the unit axis and pivot in the simulation space from {@link axis} and the emitter's frame. */
    private refreshAxis(): void {
        const axis = this._axis.copy(this.axis);
        const center = this._center.set(0, 0, 0);
        if (this.ps !== undefined && !this._inParents) {
            const worldSpace = this.ps.worldSpace;
            this._frame.toSimulation(axis, this.space, worldSpace);
            this._frame.pointToSimulation(center, this.space, worldSpace);
        }
        const length = axis.length();
        if (length > 0) {
            axis.multiplyScalar(1 / length);
        } else {
            axis.set(0, 0, 0);
        }
    }

    /**
     * Sets {@link temp} to the move, in the frame of the particle's parent, that turns the particle by
     * {@link _angle} about the world's axis. The turn is made in the world: in a stretched frame it is no
     * turn at all, but an ellipse.
     * @internal
     */
    _turnFor(particle: Particle): void {
        parentFrame.enter(particle, this.ps!);
        const {x: ax, y: ay, z: az} = this._axis;
        const move = this.temp.copy(particle.position).applyMatrix3(parentFrame.linear).add(parentFrame.position);
        // Across the axis, along the turn, and from there in towards the axis.
        const ux = ay * move.z - az * move.y;
        const uy = az * move.x - ax * move.z;
        const uz = ax * move.y - ay * move.x;
        const along = Math.sin(this._angle);
        const half = Math.sin(this._angle / 2);
        const inwards = 2 * half * half;
        move.x = ux * along + (ay * uz - az * uy) * inwards;
        move.y = uy * along + (az * ux - ax * uz) * inwards;
        move.z = uz * along + (ax * uy - ay * ux) * inwards;
        move.applyMatrix3(parentFrame.inverse);
    }

    /** Whether the frame is read: only when the authored space differs from the simulation space. */
    private converts(): boolean {
        return this.ps !== undefined && this.ps.worldSpace !== (this.space === 'world');
    }

    update(particle: Particle, delta: number): void {
        const axis = this._axis;
        if (axis.x === 0 && axis.y === 0 && axis.z === 0) {
            return;
        }
        const position = particle.position;
        const startX = position.x;
        const startY = position.y;
        const startZ = position.z;
        if (this._inParents) {
            this._angle = this.orbitSpeed.genValue(particle.memory, stepEndLife(particle, delta)) * delta;
            this._turnFor(particle);
            position.add(this.temp);
            addAnimatedVelocity(particle, startX, startY, startZ, delta);
            return;
        }
        position.sub(this._center);
        this.temp.copy(position).projectOnVector(axis);
        this.rotation.setFromAxisAngle(
            axis,
            this.orbitSpeed.genValue(particle.memory, stepEndLife(particle, delta)) * delta
        );
        position.sub(this.temp);
        position.applyQuaternion(this.rotation);
        position.add(this.temp);
        position.add(this._center);
        addAnimatedVelocity(particle, startX, startY, startZ, delta);
    }

    updateAll(particles: Array<Particle>, count: number, delta: number): void {
        if (this._inParents) {
            for (let i = 0; i < count; i++) {
                const particle = particles[i];
                if (particle.age < particle.life) {
                    this.update(particle, delta);
                }
            }
            return;
        }
        const axis = this._axis;
        if (axis.x === 0 && axis.y === 0 && axis.z === 0) {
            return;
        }
        const generator = this.orbitSpeed;
        const center = this._center;
        const temp = this.temp;
        const rotation = this.rotation;
        for (let i = 0; i < count; i++) {
            const particle = particles[i];
            if (particle.age >= particle.life) {
                continue;
            }
            const position = particle.position;
            const startX = position.x;
            const startY = position.y;
            const startZ = position.z;
            position.sub(center);
            temp.copy(position).projectOnVector(axis);
            rotation.setFromAxisAngle(axis, generator.genValue(particle.memory, stepEndLife(particle, delta)) * delta);
            position.sub(temp);
            position.applyQuaternion(rotation);
            position.add(temp);
            position.add(center);
            addAnimatedVelocity(particle, startX, startY, startZ, delta);
        }
    }

    frameUpdate(delta: number, particleSystem?: IParticleSystem): void {
        if (particleSystem !== undefined) {
            this.ps = particleSystem;
        }
        this.followEmitter();
    }

    followEmitter(): boolean {
        const converts = this.converts();
        this._inParents = converts && livesInParents(this.ps);
        if (this._inParents) {
            parentFrame.forget();
        } else if (converts) {
            this._frame.refresh(this.ps as IParticleSystem);
        }
        this.refreshAxis();
        return converts && !this._inParents;
    }

    toJSON(): OrbitOverLifeJSON {
        return {
            type: this.type,
            orbitSpeed: this.orbitSpeed.toJSON(),
            axis: [this.axis.x, this.axis.y, this.axis.z],
            ...(this.space !== 'local' ? {space: this.space} : {}),
        };
    }

    /** Reads {@link OrbitOverLife.toJSON} output; a field the JSON leaves out takes its default. */
    static fromJSON(json: OrbitOverLifeJSON): Behavior {
        return new OrbitOverLife(
            readPart(json, 'orbitSpeed', ValueGeneratorFromJSON) as FunctionValueGenerator,
            json.axis ? new Vector3(json.axis[0], json.axis[1], json.axis[2]) : undefined,
            readBehaviorSpace(json.space, 'local')
        );
    }

    clone(): Behavior {
        return new OrbitOverLife(this.orbitSpeed.clone(), this.axis.clone(), this.space);
    }
    reset(): void {}
}
