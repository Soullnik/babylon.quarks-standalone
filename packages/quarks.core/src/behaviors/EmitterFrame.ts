import {IParticleSystem} from '../IParticleSystem';
import {Matrix4, Quaternion, Vector3} from '../math';

const axes = [new Vector3(), new Vector3(), new Vector3()];
const basis = new Matrix4();
const X_AXIS = new Vector3(1, 0, 0);
const Y_AXIS = new Vector3(0, 1, 0);
const live = [false, false, false];

/**
 * The rotation of a matrix with a zero axis, which `decompose` cannot divide out: the zero axes
 * are rebuilt square to the others (or as the identity's when all are zero), so the axes that
 * remain keep their direction.
 */
function rotationOfFlattened(matrix: Matrix4, target: Quaternion): Quaternion {
    matrix.extractBasis(axes[0], axes[1], axes[2]);
    let count = 0;
    for (let i = 0; i < 3; i++) {
        live[i] = axes[i].lengthSq() > 0;
        if (live[i]) {
            axes[i].normalize();
            count++;
        }
    }
    if (count === 0) {
        return target.set(0, 0, 0, 1);
    }
    if (count === 1) {
        // One axis left: give it any square partner, then complete the basis below.
        const i = live.indexOf(true);
        const j = (i + 1) % 3;
        const axis = axes[i];
        const helper = Math.abs(axis.x) < 0.9 ? X_AXIS : Y_AXIS;
        axes[j].crossVectors(axis, helper).normalize();
        live[j] = true;
    }
    // Two axes left: the third is their cross product, in the order that keeps the basis right-handed.
    const k = live.indexOf(false);
    axes[k].crossVectors(axes[(k + 1) % 3], axes[(k + 2) % 3]).normalize();
    return target.setFromRotationMatrix(basis.makeBasis(axes[0], axes[1], axes[2]));
}

/**
 * The space a behavior's vectors are authored in, as Unity's Space setting on
 * Velocity over Lifetime and Force over Lifetime:
 *
 * - `'local'`: the emitter's own axes and units, so the vector turns and
 *   scales with the emitter;
 * - `'world'`: the world's axes, however the emitter is placed.
 *
 * In a sub emitter simulated in local space each particle lives in the frame of its own parent
 * particle, and not in the emitter's: there `'local'` means that parent's axes, and `'world'` still
 * the world's, for each particle as its parent is turned at the time.
 *
 * The behavior converts the vector into the space the system simulates in
 * (`IParticleSystem.worldSpace`), so a setting means the same thing in a local
 * and in a world-space system.
 */
export type BehaviorSpace = 'local' | 'world';

/** Reads a space from JSON: `'local'` or `'world'` as written, `fallback` for anything else. */
export function readBehaviorSpace(value: unknown, fallback: BehaviorSpace): BehaviorSpace {
    return value === 'world' || value === 'local' ? value : fallback;
}

/** Reciprocal of a scale component; a zero scale maps to 0 instead of infinity. */
function inverseOf(scale: number): number {
    return scale === 0 ? 0 : 1 / scale;
}

/**
 * The emitter's world transform, decomposed once per frame, with the
 * conversions a behavior needs to move a vector or a point between the space
 * it was authored in and the space the particles simulate in.
 *
 * Call {@link refresh} from `frameUpdate`. Before the first refresh the frame
 * is the identity, so a conversion is a no-op. The transform read is the
 * emitter's matrix as the host set it for the frame; a host that runs several
 * simulation steps per frame interpolates the emitter's motion for emission,
 * but the behaviors see the frame's end position.
 *
 * It is one frame for all the particles. Those of a sub emitter simulated in local space each have
 * their own, `Particle.parentMatrix`, which the built-in behaviors convert by instead.
 */
export class EmitterFrame {
    /** The emitter's world position. */
    readonly position = new Vector3();
    /** The emitter's world rotation. */
    readonly quaternion = new Quaternion();
    /** The scale per axis of the emitter's `matrixWorld`, which its scaling mode sets. */
    readonly scale = new Vector3(1, 1, 1);
    /** Inverse of {@link quaternion}. */
    readonly quaternionInverse = new Quaternion();
    /** Reciprocal of {@link scale} per axis, 0 where the scale is 0. */
    readonly scaleInverse = new Vector3(1, 1, 1);

    /** Decomposes the emitter's current world matrix. */
    refresh(particleSystem: IParticleSystem): void {
        const matrix = particleSystem.emitter.matrixWorld;
        matrix.decompose(this.position, this.quaternion, this.scale);
        if (this.scale.x === 0 || this.scale.y === 0 || this.scale.z === 0) {
            // A flattened emitter: decompose divides by the zero and leaves no rotation.
            rotationOfFlattened(matrix, this.quaternion);
        }
        this.quaternionInverse.copy(this.quaternion).invert();
        this.scaleInverse.set(inverseOf(this.scale.x), inverseOf(this.scale.y), inverseOf(this.scale.z));
    }

    /**
     * Converts the direction `vector`, authored in `space`, into the simulation
     * space of a system that simulates in world space when `worldSpace` is
     * true. A vector already in the simulation space is left as it is.
     */
    toSimulation(vector: Vector3, space: BehaviorSpace, worldSpace: boolean): Vector3 {
        if (worldSpace && space === 'local') {
            vector.multiply(this.scale).applyQuaternion(this.quaternion);
        } else if (!worldSpace && space === 'world') {
            vector.applyQuaternion(this.quaternionInverse).multiply(this.scaleInverse);
        }
        return vector;
    }

    /**
     * Converts the force `vector`, authored in `space`, into the simulation space, as Unity
     * converts forces. A force that scales with the emitter (`scaled`, the default of the force
     * behaviors) is converted as {@link toSimulation} converts a direction, except a world force
     * in a local-space system: that one is only turned into the emitter's axes, and the local
     * frame then scales it with everything else, as Unity does. (In a world-space system the
     * force behaviors multiply a world force by the system's `motionScale` for the same reason.)
     * A force that does not scale with the emitter keeps its strength in world units however the
     * emitter is scaled, as Unity's gravity does: a local one is turned but not scaled, and in a
     * local-space system the frame's scale is divided out.
     */
    forceToSimulation(vector: Vector3, space: BehaviorSpace, worldSpace: boolean, scaled: boolean): Vector3 {
        if (worldSpace) {
            if (space === 'local') {
                if (scaled) {
                    vector.multiply(this.scale);
                }
                vector.applyQuaternion(this.quaternion);
            }
        } else {
            if (space === 'world') {
                vector.applyQuaternion(this.quaternionInverse);
            }
            if (!scaled) {
                vector.multiply(this.scaleInverse);
            }
        }
        return vector;
    }

    /**
     * Whether {@link forceToSimulation} reads the frame for these settings, so a behavior
     * refreshes it only then.
     */
    static forceReadsFrame(space: BehaviorSpace, worldSpace: boolean, scaled: boolean): boolean {
        return worldSpace ? space === 'local' : space === 'world' || !scaled;
    }

    /**
     * Whether a force with these settings goes by where the emitter is: through its frame, or
     * through the system's `motionScale`, which a scaled world force is multiplied by.
     * @internal
     */
    static forceGoesByFrame(space: BehaviorSpace, worldSpace: boolean, scaled: boolean): boolean {
        return (worldSpace && scaled) || EmitterFrame.forceReadsFrame(space, worldSpace, scaled);
    }

    /**
     * The inverse of {@link toSimulation}: converts the direction `vector`, in the simulation
     * space, into `space`. A vector already in `space` is left as it is.
     */
    fromSimulation(vector: Vector3, space: BehaviorSpace, worldSpace: boolean): Vector3 {
        if (worldSpace && space === 'local') {
            vector.applyQuaternion(this.quaternionInverse).multiply(this.scaleInverse);
        } else if (!worldSpace && space === 'world') {
            vector.multiply(this.scale).applyQuaternion(this.quaternion);
        }
        return vector;
    }

    /**
     * Converts the point `point`, authored in `space`, into the simulation
     * space, as {@link toSimulation} does for a direction but with the
     * emitter's position taken into account.
     */
    pointToSimulation(point: Vector3, space: BehaviorSpace, worldSpace: boolean): Vector3 {
        if (worldSpace && space === 'local') {
            point.multiply(this.scale).applyQuaternion(this.quaternion).add(this.position);
        } else if (!worldSpace && space === 'world') {
            point.sub(this.position).applyQuaternion(this.quaternionInverse).multiply(this.scaleInverse);
        }
        return point;
    }
}
