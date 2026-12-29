import {EmissionState, IEmitter, IParticleSystem, ParticlePlay} from '../IParticleSystem';
import {Matrix4, Quaternion, Vector3} from '../math';
import {Particle, SpriteParticle} from '../Particle';
import {ONE_VEC3, Z_VEC3} from '../util/MathUtil';
import {random} from '../util/random';
import {Behavior, BehaviorJSON} from './Behavior';

/** How long past its age a particle that dies with its parent lives: under any step. */
const DYING_LIFE = 1e-6;

/** Below this, a speed counts as zero and a direction's X and Y as lying along Z. */
const BASIS_EPSILON = 1e-6;

/** When a sub emitter emits for a parent particle (Unity's sub emitter trigger). */
export enum SubParticleEmitMode {
    /**
     * Once, when the parent particle dies: of age, or ended early by a collision's `lifetimeLoss`,
     * another behavior or code.
     */
    Death,
    /**
     * From the parent particle's birth until it dies, as Unity's Birth trigger: the sub system's own
     * rate and bursts run for the parent while it lives, over the sub system's duration, again and
     * again while the parent lives if the sub system loops, and end with the parent.
     */
    Birth,
    /** All the parent particle's life: the sub system's own rate and bursts run for each parent particle. */
    Frame,
}

interface SubEmissionState extends EmissionState {
    matrix: Matrix4;
    particle: undefined | Particle;
    /** The parent's {@link Particle.serial} when the emission started. */
    serial: number | undefined;
    /**
     * The emission lasts as long as its parent (a Birth emission): it ends when the parent dies, and
     * a looping target loops until then. Otherwise it runs the target's duration once.
     */
    endsWithParent: boolean;
    /**
     * A still copy of a dying parent, for a Death emission: the parent's own object is reused for
     * the next particle, but the emission stays where it died and inherits what it was.
     */
    ghost?: SpriteParticle;
    /** Whether it is counted in the `alive` of its play. */
    counted: boolean;
}

/** A parent particle property sub emitted particles can take over (Unity's sub emitter Inherit). */
export type SubEmitterInheritance = 'color' | 'size' | 'rotation' | 'lifetime';

/** Bits of `EmissionState.inherit`, one per {@link SubEmitterInheritance}. */
export const SubEmitterInheritMask = {
    /** Multiply the sub particles' colour by the parent's current colour. */
    color: 1,
    /** Multiply the sub particles' size by the parent's current size. */
    size: 2,
    /** Add the parent's rotation to the sub particles'. */
    rotation: 4,
    /** Scale the sub particles' lifetime by the parent's remaining life fraction. */
    lifetime: 8,
} as const;

/** The mask for a list of inherited properties. */
export function subEmitterInheritMask(inherit: ReadonlyArray<SubEmitterInheritance>): number {
    let mask = 0;
    for (const property of inherit) {
        mask |= SubEmitterInheritMask[property] ?? 0;
    }
    return mask;
}

/** The JSON of a sub emitter: a {@link EmitSubParticleSystem}. */
export interface EmitSubParticleSystemJSON extends BehaviorJSON {
    /** The uuid of the emitter to emit into. */
    subParticleSystem?: string;
    /** Orient along the parent's velocity. */
    useVelocityAsBasis?: boolean;
    /** When to emit. */
    mode?: SubParticleEmitMode;
    /** Chance a parent emits. */
    emitProbability?: number;
    /** What the sub particles inherit. */
    inherit?: SubEmitterInheritance[];
    /** Whether the particles a parent carries in its frame die with it; written only when true. */
    dieWithParent?: boolean;
}

/**
 * Emit a sub particle system from particles.
 */
export class EmitSubParticleSystem implements Behavior {
    type = 'EmitSubParticleSystem';

    //private matrix_ = new Matrix4();
    private q_ = new Quaternion();
    private v_ = new Vector3();
    private v2_ = new Vector3();
    private v3_ = new Vector3();

    private subEmissions = new Array<SubEmissionState>();
    /** The emissions of plays that stand still, out of the way of the others, see {@link _hold}. */
    private held = new Array<SubEmissionState>();
    /** Finished emission states, kept for reuse: a burst of deaths would otherwise allocate one plus a matrix each. */
    private spareEmissions = new Array<SubEmissionState>();
    /** While set, only the emissions of this play go on. @internal */
    _onlyPlay?: ParticlePlay;
    /** The frames of the emissions {@link endCarried} ends the particles of. */
    private readonly endingFrames = new Set<Matrix4>();
    /** The particles whose death this step's {@link update} saw coming and has emitted for. */
    private readonly foreseen = new Set<Particle>();

    /**
     * @param particleSystem - The system this behavior belongs to (the parent).
     * @param useVelocityAsBasis - Orient the sub emitter along the parent particle's velocity
     *   instead of by its rotation.
     * @param subParticleSystem - The emitter of the system to emit into, or the uuid of one a loader
     *   has yet to link.
     * @param mode - When to emit, see {@link SubParticleEmitMode}; every step by default.
     * @param emitProbability - Chance in [0, 1] that a parent particle emits at all; 1 by default.
     * @param inherit - See the property.
     * @param dieWithParent - See the property.
     */
    constructor(
        public particleSystem: IParticleSystem,
        public useVelocityAsBasis: boolean,
        public subParticleSystem: IEmitter | string | undefined,
        public mode: SubParticleEmitMode = SubParticleEmitMode.Frame,
        public emitProbability: number = 1,
        /**
         * Which of the parent particle's properties the sub particles start
         * from: its current colour and size multiply theirs, its rotation adds
         * to theirs, and its remaining lifetime fraction scales theirs. A Death
         * sub emitter ignores lifetime, since the parent has none left; Unity
         * would give its particles no life at all.
         */
        public inherit: SubEmitterInheritance[] = [],
        /**
         * Whether the particles a Birth or Frame emission carries in its parent's frame die
         * with the parent, as the parts of a moving object go with it, like a trail's
         * `dieWithParticle`: while the emission runs, a local-space target's particles follow
         * their parent, and they die as at the end of their life (over-life curves at their
         * end, their own Death sub emitters firing), the emission ending with them. They die
         * in the step the parent's life runs out when the target steps after it, else in the
         * next one, as they do when the parent is killed or aged otherwise, or replaced in a
         * ring buffer. Particles an emission left behind when it ran its course are no longer
         * carried and live on, as do those of a parent system cleared, whose parents vanish
         * rather than die, a world-space target's, which are on their own, and a ring buffer
         * target's, which outlive their life. A Death emission has no parent left to die with.
         * Each dying parent that carries any costs one pass over the target's particles.
         * Unity's sub emitters have nothing like it; in Niagara a child that reads its parent
         * gone kills itself.
         */
        public dieWithParent = false
    ) {
        const target = this.target;
        if (target) {
            target.onlyUsedByOther = true;
        }
    }

    initialize(particle: Particle): void {}

    update(particle: Particle, delta: number): void {
        // A ring buffer's particles are held or looped at the end of their life, not killed.
        const dying = particle.age + delta >= particle.life && !this.particleSystem.ringBufferActive;
        if (this.mode === SubParticleEmitMode.Frame) {
            this.emit(particle);
        } else if (this.mode === SubParticleEmitMode.Birth && particle.age === 0) {
            this.emit(particle);
        } else if (this.mode === SubParticleEmitMode.Death && dying) {
            this.foreseen.add(particle);
            this.emit(particle);
        }
        if (dying && this.dieWithParent && this.mode !== SubParticleEmitMode.Death) {
            this.endEmissionsOf(particle);
        }
    }

    /** Emits for a particle ended in a way {@link update} did not see coming, or was not called to see. */
    particleDied(particle: Particle): void {
        if (this.mode === SubParticleEmitMode.Death && !this.foreseen.delete(particle)) {
            this.emit(particle);
        }
    }

    /**
     * Ends the emissions `parent` runs and what they carry, in the step it dies rather than the
     * next one, where `frameUpdate` would find it gone: with its Death emissions.
     */
    private endEmissionsOf(parent: Particle): void {
        for (let i = 0; i < this.subEmissions.length; i++) {
            const state = this.subEmissions[i];
            if (state.particle !== parent || state.serial !== parent.serial) {
                continue;
            }
            this.endingFrames.add(state.matrix);
            this.finishEmission(i);
            i--;
        }
        if (this.endingFrames.size > 0) {
            this.endCarried();
        }
    }

    /**
     * Whether emissions that parent particles started into the target are still running, so the
     * target has more particles to come. The parent is not finished while it has any.
     */
    hasPendingEmission(): boolean {
        const target = this.target;
        if (target === undefined) {
            return false;
        }
        for (let i = 0; i < this.subEmissions.length; i++) {
            if (target.hasPendingEmission(this.subEmissions[i])) {
                return true;
            }
        }
        return false;
    }

    /** The system this behavior emits into, when it is set, linked and not disposed. */
    get targetSystem(): IParticleSystem | undefined {
        return this.target;
    }

    /**
     * The system to emit into, or undefined when `subParticleSystem` does not
     * hold a resolved emitter — unset, or a uuid string a loader could not
     * link — or when that system was disposed. Every use goes through here,
     * so a bad value is skipped rather than thrown on.
     */
    private get target(): IParticleSystem | undefined {
        const sub = this.subParticleSystem;
        // A file can hold anything here; only an object is an emitter.
        if (sub === null || typeof sub !== 'object') {
            return undefined;
        }
        const system: IParticleSystem | undefined = sub.system;
        return system?.isDisposed ? undefined : system;
    }

    private emit(particle: Particle) {
        if (!this.target) return;
        if (random() > this.emitProbability) {
            return;
        }
        const spare = this.spareEmissions.pop();
        const state: SubEmissionState =
            spare !== undefined
                ? spare
                : {
                      burstParticleCount: 0,
                      burstParticleIndex: 0,
                      isBursting: false,
                      burstIndex: 0,
                      burstWaveIndex: 0,
                      time: 0,
                      waitEmiting: 0,
                      matrix: new Matrix4(),
                      travelDistance: 0,
                      particle: undefined,
                      serial: undefined,
                      endsWithParent: false,
                      previousWorldPos: undefined,
                      play: undefined,
                      counted: false,
                  };
        state.burstParticleCount = 0;
        state.burstParticleIndex = 0;
        state.isBursting = false;
        state.burstIndex = 0;
        state.burstWaveIndex = 0;
        state.time = 0;
        state.waitEmiting = 0;
        state.travelDistance = 0;
        state.play = particle.play;
        this.countInPlay(state, true);
        if (this.mode === SubParticleEmitMode.Death) {
            state.particle = EmitSubParticleSystem.copyInto((state.ghost ??= new SpriteParticle()), particle);
            state.serial = undefined;
        } else {
            state.particle = particle;
            state.serial = particle.serial;
        }
        state.endsWithParent = this.mode === SubParticleEmitMode.Birth;
        state.inherit = subEmitterInheritMask(this.inherit);
        if (this.mode === SubParticleEmitMode.Death) {
            // A dying parent has no life left to hand on.
            state.inherit &= ~SubEmitterInheritMask.lifetime;
        }
        this.setMatrixFromParticle(state.matrix, particle);
        // Distance is owed from where the parent was as the emission started, not from where
        // the first step finds it, which would drop the way it went in between.
        const e = state.matrix.elements;
        (state.previousWorldPos ??= new Vector3()).set(e[12], e[13], e[14]);
        this.subEmissions.push(state);
    }

    frameUpdate(delta: number): void {
        if (this.foreseen.size > 0) {
            // Something gave these more life after all, or the host does not tell of deaths.
            this.foreseen.clear();
        }
        const target = this.target;
        if (!target) {
            this.clearEmissions();
            return;
        }
        for (let i = 0; i < this.subEmissions.length; i++) {
            const subEmissionState = this.subEmissions[i];
            if (this._onlyPlay !== undefined && subEmissionState.play !== this._onlyPlay) {
                continue;
            }
            // A looping target runs its cycle again for a parent still alive; `emit` starts it over.
            if (subEmissionState.time >= target.duration && !(subEmissionState.endsWithParent && target.looping)) {
                this.finishEmission(i);
                i--;
                continue;
            }
            const parent = subEmissionState.particle;
            if (parent !== undefined && parent === subEmissionState.ghost) {
                // A Death emission stays where its parent died.
            } else if (
                parent !== undefined &&
                parent.serial === subEmissionState.serial &&
                // A ring buffer's particles are held or looped at the end of their life, not killed.
                (parent.age < parent.life || this.particleSystem.ringBufferActive)
            ) {
                this.setMatrixFromParticle(subEmissionState.matrix, parent);
            } else if (subEmissionState.endsWithParent || this.dieWithParent) {
                // A Birth emission ends with its parent, rate and bursts still due alike (measured
                // in Unity 6): a parent of 0.5 s with a sub system of 2 s at 10 per second emits 4.
                if (this.dieWithParent) {
                    this.endingFrames.add(subEmissionState.matrix);
                }
                this.finishEmission(i);
                i--;
                continue;
            } else {
                // The parent died, and its object may already hold a newborn.
                subEmissionState.particle = undefined;
            }
            target.emit(delta, subEmissionState, subEmissionState.matrix);
            if (subEmissionState.play !== undefined) {
                this.countInPlay(subEmissionState, target.hasPendingEmission(subEmissionState));
            }
        }
        if (this.endingFrames.size > 0) {
            this.endCarried();
        }
    }

    private countInPlay(state: SubEmissionState, pending: boolean): void {
        if (state.play !== undefined && state.counted !== pending) {
            state.counted = pending;
            state.play.alive += pending ? 1 : -1;
        }
    }

    /** Drops the running emission at `index`, keeping its state for reuse. */
    private finishEmission(index: number): void {
        const finished = this.subEmissions[index];
        finished.particle = undefined;
        this.countInPlay(finished, false);
        finished.play = undefined;
        // Local-space particles of the child share this matrix so that they follow the parent; the
        // ones that outlive the emission keep it where the parent last was, and the next emission
        // gets a matrix of its own.
        finished.matrix = new Matrix4();
        this.spareEmissions.push(finished);
        this.subEmissions[index] = this.subEmissions[this.subEmissions.length - 1];
        this.subEmissions.length = this.subEmissions.length - 1;
    }

    /**
     * Makes the target's particles that live in {@link endingFrames} die in their next step:
     * those of the emissions ending, which share their matrix until it finishes and gets
     * another. Their life is cut just past their age, not their age set to it, so their
     * behaviors run that step and their own Death sub emitters fire.
     */
    private endCarried(): void {
        const frames = this.endingFrames;
        const target = this.target;
        if (target !== undefined && !target.ringBufferActive) {
            const particles = target.particles;
            // A target simulated on the GPU has none here, and none that live in their parent's frame.
            const count = Math.min(target.particleNum, particles.length);
            for (let i = 0; i < count; i++) {
                const particle = particles[i] as Particle;
                if (particle.parentMatrix !== undefined && frames.has(particle.parentMatrix)) {
                    particle.life = Math.min(particle.life, particle.age + DYING_LIFE);
                }
            }
        }
        frames.clear();
    }

    toJSON(): EmitSubParticleSystemJSON {
        return {
            type: this.type,
            // An unresolved uuid is written back as it was read.
            subParticleSystem:
                typeof this.subParticleSystem === 'string'
                    ? this.subParticleSystem
                    : this.subParticleSystem
                      ? this.subParticleSystem.uuid
                      : '',
            useVelocityAsBasis: this.useVelocityAsBasis,
            mode: this.mode,
            emitProbability: this.emitProbability,
            ...(this.inherit.length > 0 ? {inherit: this.inherit.slice()} : {}),
            ...(this.dieWithParent ? {dieWithParent: true} : {}),
        };
    }

    /**
     * Reads {@link EmitSubParticleSystem.toJSON} output; a field the JSON leaves out takes its
     * default.
     */
    static fromJSON(json: EmitSubParticleSystemJSON, particleSystem: IParticleSystem): Behavior {
        return new EmitSubParticleSystem(
            particleSystem,
            Boolean(json.useVelocityAsBasis),
            json.subParticleSystem,
            json.mode,
            json.emitProbability,
            EmitSubParticleSystem.validInherit(json.inherit),
            json.dieWithParent === true
        );
    }

    clone(): Behavior {
        return new EmitSubParticleSystem(
            this.particleSystem,
            this.useVelocityAsBasis,
            this.subParticleSystem,
            this.mode,
            this.emitProbability,
            this.inherit.slice(),
            this.dieWithParent
        );
    }
    /** Drops the emissions still running ({@link clearEmissions}), as the parent system restarts. */
    reset(): void {
        this.clearEmissions();
    }

    /**
     * Drops the emissions still running, as when the parent system restarts or stops: a Death
     * emission would otherwise keep emitting where a particle of the last play died.
     */
    clearEmissions(): void {
        this._resume();
        this._endEmissions();
    }

    /**
     * Drops the emissions running for `play`, see {@link Particle.play}, or without one all but those
     * that {@link _hold} keeps.
     * @internal
     */
    _endEmissions(play?: ParticlePlay): void {
        if (play !== undefined) {
            this._resume(play);
        }
        for (let i = this.subEmissions.length - 1; i >= 0; i--) {
            if (play === undefined || this.subEmissions[i].play === play) {
                this.finishEmission(i);
            }
        }
    }

    /** Sets the emissions running for `play` aside as they are, until {@link _resume}. @internal */
    _hold(play: ParticlePlay): void {
        this.held = this.held.concat(this.subEmissions.filter((state) => state.play === play));
        this.subEmissions = this.subEmissions.filter((state) => state.play !== play);
    }

    /** Puts back what {@link _hold} set aside for `play`, or for all, to go on. @internal */
    _resume(play?: ParticlePlay): void {
        const isBack = (state: SubEmissionState): boolean => play === undefined || state.play === play;
        this.subEmissions = this.subEmissions.concat(this.held.filter(isBack));
        this.held = this.held.filter((state) => !isBack(state));
    }

    /**
     * Has the emissions running, those of `play` or all, owe no particles to the way their parents,
     * carried by a node that was placed anew, have come since the last step.
     * @internal
     */
    _forgetWay(play?: ParticlePlay): void {
        for (const state of this.subEmissions) {
            if (play === undefined || state.play === play) {
                state.previousWorldPos = undefined;
            }
        }
    }

    /** Has the emissions running for `play` go on without it, as those of a system in no play. @internal */
    _leavePlay(play: ParticlePlay): void {
        for (const state of this.subEmissions) {
            if (state.play === play) {
                this.countInPlay(state, false);
                state.play = undefined;
            }
        }
    }

    /** Copies what a sub emission reads from its parent: where it is, how it moves and what it inherits. */
    private static copyInto(ghost: SpriteParticle, particle: Particle): SpriteParticle {
        ghost.position.copy(particle.position);
        ghost.velocity.copy(particle.velocity);
        ghost.color.copy(particle.color);
        ghost.size.copy(particle.size);
        ghost.rotation = particle.rotation ?? 0;
        ghost.age = particle.age;
        ghost.life = particle.life;
        return ghost;
    }

    private static validInherit(value: unknown): SubEmitterInheritance[] {
        if (!Array.isArray(value)) {
            return [];
        }
        return value.filter((v): v is SubEmitterInheritance => v in SubEmitterInheritMask);
    }

    private setMatrixFromParticle(m: Matrix4, particle: Particle) {
        let rotation;
        if (particle.rotation === undefined || this.useVelocityAsBasis) {
            // An orthonormal basis whose Z is the direction of travel: the sub emitter turns with the
            // parent but keeps its own size, whatever the parent's speed.
            const position = particle.position;
            const dir = this.v3_.copy(particle.velocity);
            const speed = dir.length();
            const x = this.v_;
            const y = this.v2_;
            if (speed < BASIS_EPSILON) {
                x.set(1, 0, 0);
                y.set(0, 1, 0);
                dir.set(0, 0, 1);
            } else {
                dir.divideScalar(speed);
                if (Math.abs(dir.x) < BASIS_EPSILON && Math.abs(dir.y) < BASIS_EPSILON) {
                    // Along Z, where Z × dir vanishes: no turn forwards, a half turn about X backwards.
                    const sign = dir.z > 0 ? 1 : -1;
                    x.set(1, 0, 0);
                    y.set(0, sign, 0);
                    dir.set(0, 0, sign);
                } else {
                    x.copy(Z_VEC3).cross(dir).normalize();
                    y.copy(dir).cross(x);
                }
            }
            m.set(x.x, y.x, dir.x, position.x, x.y, y.y, dir.y, position.y, x.z, y.z, dir.z, position.z, 0, 0, 0, 1);
        } else {
            if (particle.rotation instanceof Quaternion) {
                rotation = particle.rotation;
            } else {
                this.q_.setFromAxisAngle(Z_VEC3, particle.rotation);
                rotation = this.q_;
            }
            m.compose(particle.position, rotation, ONE_VEC3);
        }
        if (!this.particleSystem.worldSpace) {
            // A parent sub emitted itself, or of a shared effect's play, lives in a frame of its own.
            m.multiplyMatrices(particle.parentMatrix ?? this.particleSystem.emitter.matrixWorld, m);
        }
    }
}
