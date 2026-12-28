import {Behavior, FusionStep, Noise, Particle, ParticleStore, planBehaviorFusion, stockBehaviorType} from 'quarks.core';
import {stopTurning} from './integrate';

/** Built-in behaviors that write a particle's size / colour, and those that touch neither. */
const SIZE_BEHAVIORS = new Set(['SizeOverLife', 'SizeBySpeed']);
const COLOR_BEHAVIORS = new Set(['ColorOverLife', 'ColorBySpeed']);
/** Those that turn a particle and leave the step's turn on it for the renderer: a mesh, or a flat one. */
const MESH_TURNING_BEHAVIORS = new Set(['RotationOverLife', 'Rotation3DOverLife']);
const TURNING_BEHAVIORS = new Set(['RotationOverLife', 'RotationBySpeed']);
const INERT_FOR_SIZE_AND_COLOR = new Set([
    'ApplyForce',
    'Noise',
    'TurbulenceField',
    'GravityForce',
    'RotationOverLife',
    'Rotation3DOverLife',
    'RotationBySpeed',
    'SpeedOverLife',
    'FrameOverLife',
    'ForceOverLife',
    'VelocityOverLife',
    'InheritVelocity',
    'OrbitOverLife',
    'WidthOverLength',
    'ColorOverLength',
    'ChangeEmitDirection',
    'RandomizeDirection',
    'EmitSubParticleSystem',
    'LimitSpeedOverLife',
    'ApplyCollision',
    'CustomData',
]);

/**
 * How a {@link ParticleSystem}'s behaviors run each step: consecutive behaviors that can be compiled
 * into one loop are merged, and the plan records whether any of them can change a particle's size
 * or colour after birth.
 */
export class BehaviorPlan {
    /** Behaviors the cached plan was built from, compared by identity. */
    private plan?: Array<Behavior>;
    private fusionSteps: Array<FusionStep> = [];
    /**
     * Whether any behavior in the plan can change a particle's size or colour
     * after birth. Only then does a step have to snapshot them for the renderer.
     */
    changesSize = true;
    changesColor = true;
    /**
     * Whether any behavior in the plan can move a particle's position directly and so add to its
     * `animatedVelocity`: a VelocityOverLife or an OrbitOverLife, or a custom behavior, which may.
     */
    animatesVelocity = true;

    /**
     * Execution plan for this system's behaviors, rebuilt when the list changes.
     *
     * Consecutive behaviors that can be compiled into one loop are merged, so
     * the particles are walked once instead of once per behavior. The plan is
     * keyed on the behavior instances, not their types: swapping one out has to
     * change the generated code's indices.
     *
     * With the system's `particles`, the first `count` of them alive, and their `store`, a change
     * of the list is seen to on them: a Noise that takes another's place goes on with what that
     * one kept (see `Noise._handOver`), and once no behavior turns the particles, meshes if
     * `isMesh`, any more, the last turn the ones before gave is dropped, as the renderer would go on
     * carrying every particle along it. A custom behavior may be turning them, so with one it stays.
     */
    steps(
        behaviors: Array<Behavior>,
        isMesh = false,
        store?: ParticleStore,
        particles?: ReadonlyArray<Particle>,
        count = 0
    ): Array<FusionStep> {
        const cached = this.plan;
        if (cached !== undefined && cached.length === behaviors.length) {
            let same = true;
            for (let i = 0; i < behaviors.length; i++) {
                if (cached[i] !== behaviors[i]) {
                    same = false;
                    break;
                }
            }
            if (same) {
                return this.fusionSteps;
            }
        }
        if (cached !== undefined && particles !== undefined) {
            Noise._handOver(cached, behaviors, particles, count);
        }
        this.plan = behaviors.slice();
        this.fusionSteps = planBehaviorFusion(behaviors);
        let changesSize = false;
        let changesColor = false;
        let animatesVelocity = false;
        let turns = false;
        for (let i = 0; i < behaviors.length; i++) {
            // Only a built-in running its own update is known to write what its type says; a
            // custom behavior, whatever its type string, may write anything.
            const type = stockBehaviorType(behaviors[i]);
            if (type === undefined || type === 'VelocityOverLife' || type === 'OrbitOverLife') {
                animatesVelocity = true;
            }
            if (type === undefined || (isMesh ? MESH_TURNING_BEHAVIORS : TURNING_BEHAVIORS).has(type)) {
                turns = true;
            }
            if (type === undefined) {
                changesSize = true;
                changesColor = true;
            } else if (SIZE_BEHAVIORS.has(type)) {
                changesSize = true;
            } else if (COLOR_BEHAVIORS.has(type)) {
                changesColor = true;
            } else if (!INERT_FOR_SIZE_AND_COLOR.has(type)) {
                // Unknown to this list, so it may write anything.
                changesSize = true;
                changesColor = true;
            }
        }
        this.changesSize = changesSize;
        this.changesColor = changesColor;
        this.animatesVelocity = animatesVelocity;
        if (!turns && cached !== undefined && store !== undefined) {
            for (let i = 0; i < store.capacity; i++) {
                stopTurning(store, i);
            }
        }
        return this.fusionSteps;
    }
}
