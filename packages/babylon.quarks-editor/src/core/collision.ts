import {getPhysicsResolver, type PhysicsResolver, setPhysicsResolver, type Vector3Like} from 'babylon.quarks';

/**
 * A horizontal ground plane collider for hosts/demos that opt in via ensureGroundResolver /
 * setPhysicsResolver. The editor never registers this automatically.
 *
 * `resolve` returns true and fills the surface normal when the point is at or below the plane,
 * which is exactly what ApplyCollision.update reflects the velocity against.
 */
export class GroundPlaneResolver implements PhysicsResolver {
    /** The plane lies in the world, for systems that simulate in their emitter's space too. */
    readonly space = 'world';

    /** @param y - Height of the ground plane in the world. */
    constructor(public y = 0) {}

    /**
     * True when `position`, in the world, is at or below the plane, with the plane's normal written
     * to `normal`.
     */
    resolve(position: Vector3Like, normal: Vector3Like): boolean {
        if (position.y <= this.y) {
            normal.x = 0;
            normal.y = 1;
            normal.z = 0;
            return true;
        }
        return false;
    }
}

/**
 * Opt-in helper for hosts/demos that want a simple floor collider.
 * The editor does not call this — like Unity, collision needs an explicit host-provided resolver.
 * Idempotent: an already-registered resolver is left untouched and returned.
 */
export function ensureGroundResolver(): GroundPlaneResolver {
    const existing = getPhysicsResolver();
    if (existing instanceof GroundPlaneResolver) {
        return existing;
    }
    if (existing) {
        // A host registered its own resolver; don't clobber it, but we can't tweak its floor.
        return existing as GroundPlaneResolver;
    }
    const resolver = new GroundPlaneResolver(0);
    setPhysicsResolver(resolver);
    return resolver;
}
