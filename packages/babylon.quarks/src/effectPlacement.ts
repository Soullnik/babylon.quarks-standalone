import type {Quaternion, Vector3} from '@babylonjs/core/Maths/math.vector';
import type {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import type {Node} from '@babylonjs/core/node';

/**
 * Where an effect is played, by {@link EffectPool.acquire} or {@link SharedEffect.play}. Each part
 * left out is the effect root's own, so nothing carries over from an earlier play.
 */
export interface EffectPlacement {
    /** Local position under {@link parent}. */
    position?: Vector3;
    /** Local rotation as Euler angles in radians; ignored when {@link rotationQuaternion} is set. */
    rotation?: Vector3;
    /** Local rotation as a quaternion, for a direction: a hit normal, a muzzle's facing. */
    rotationQuaternion?: Quaternion;
    /** Local scale. */
    scaling?: Vector3;
    /** The node the effect is parented to; none (world space) by default. */
    parent?: Node | null;
}

/** A node's own local transform, for the parts a placement leaves out. */
export interface RestTransform {
    readonly position: Vector3;
    readonly rotation: Vector3;
    readonly rotationQuaternion: Quaternion | null;
    readonly scaling: Vector3;
}

/** A copy of `node`'s local transform as it is now. */
export function restTransformOf(node: TransformNode): RestTransform {
    return {
        position: node.position.clone(),
        rotation: node.rotation.clone(),
        rotationQuaternion: node.rotationQuaternion?.clone() ?? null,
        scaling: node.scaling.clone(),
    };
}

/** Puts `node` at `rest`, then where `place` says. */
export function placeEffect(node: TransformNode, place: EffectPlacement, rest: RestTransform): void {
    node.parent = place.parent ?? null;
    // By components: Babylon's copyFrom reads private fields, which a vector from elsewhere lacks.
    const position = place.position ?? rest.position;
    const scaling = place.scaling ?? rest.scaling;
    node.position.copyFromFloats(position.x, position.y, position.z);
    node.scaling.copyFromFloats(scaling.x, scaling.y, scaling.z);
    if (place.rotationQuaternion !== undefined) {
        node.rotationQuaternion = place.rotationQuaternion.clone();
    } else if (place.rotation !== undefined) {
        node.rotationQuaternion = null;
        node.rotation.copyFromFloats(place.rotation.x, place.rotation.y, place.rotation.z);
    } else {
        node.rotationQuaternion = rest.rotationQuaternion?.clone() ?? null;
        node.rotation.copyFrom(rest.rotation);
    }
}
