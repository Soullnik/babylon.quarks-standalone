import {Quaternion, Vector3} from '@babylonjs/core/Maths/math.vector';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {Node} from '@babylonjs/core/node';
import {BatchedRenderer} from './BatchedRenderer';
import {disposeEffect} from './effectResources';
import {ParticleSystem} from './ParticleSystem';
import {QuarksUtil} from './QuarksUtil';

/** Options for a new {@link EffectPool}. */
export interface EffectPoolOptions {
    /** The renderer every copy the pool makes is added to. */
    renderer: BatchedRenderer;
    /**
     * Copies made up front, so the first plays do not pay for cloning: the constructor calls
     * {@link EffectPool.reserve} with it. Default 0.
     */
    prewarm?: number;
    /**
     * Most copies the pool will ever hold; {@link EffectPool.acquire} returns null past it and
     * {@link EffectPool.reserve} stops at it. Rounded down; default (or NaN) unlimited.
     */
    maxSize?: number;
}

/**
 * Where {@link EffectPool.acquire} puts a copy. Each part left out is the template's own, as the
 * copy was made, so nothing carries over from the copy's previous use.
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
    /** The node the copy is parented to; none (world space) by default. */
    parent?: Node | null;
}

/** A count of copies: rounded down, and 0 for a negative or NaN one. */
function toCount(count: number): number {
    return count > 0 ? Math.floor(count) : 0;
}

/** The local transform a copy is put back to on every acquire. */
interface RestTransform {
    position: Vector3;
    rotation: Vector3;
    rotationQuaternion: Quaternion | null;
    scaling: Vector3;
}

/**
 * A pool of copies of one effect, for effects played many times over: hits,
 * footsteps, muzzle flashes, pickups.
 *
 * {@link acquire} hands out an idle copy (or makes one), places it and plays
 * it; a copy whose every system has finished goes back to the pool by itself,
 * so a one-shot effect needs nothing more. A looping effect is ended with
 * {@link stop}, which lets its particles die out before the copy returns, or
 * dropped at once with {@link release}. A ring buffer effect (`ringBufferMode`)
 * never finishes, since its particles never die: release it.
 *
 * Idle copies are parked disabled, which costs the renderer nothing, and keep
 * their place in its batches, so acquiring one allocates nothing.
 *
 * The pool grows by itself as more copies play at once. To have the copies ready
 * before they are needed, make them up front with {@link EffectPoolOptions.prewarm}
 * or, at any time later, {@link reserve}; to give back the ones a busy moment left
 * idle, {@link trim} the pool. Both work while copies are playing.
 *
 * A copy disposed from outside (by its own `dispose()`, or with a parent it
 * was acquired under) leaves the pool on its own, and the pool makes a new
 * one when it needs it.
 *
 * The template itself is never played by the pool; it is only cloned. Disable
 * it, or keep it out of the renderer, if it is not meant to be seen.
 */
export class EffectPool {
    private readonly idle: TransformNode[] = [];
    private readonly playing = new Set<TransformNode>();
    private readonly systemsOf = new Map<TransformNode, ParticleSystem[]>();
    private readonly restOf = new Map<TransformNode, RestTransform>();
    private disposed = false;
    /** {@link EffectPoolOptions.maxSize}, rounded down; unset or NaN is unlimited. */
    private readonly maxSize: number;

    constructor(
        private readonly template: TransformNode,
        private readonly options: EffectPoolOptions
    ) {
        const maxSize = options.maxSize;
        this.maxSize = maxSize === undefined || Number.isNaN(maxSize) ? Infinity : toCount(maxSize);
        this.reserve(options.prewarm ?? 0);
    }

    /** Copies currently playing. */
    get activeCount(): number {
        return this.playing.size;
    }

    /** Copies parked and ready. */
    get idleCount(): number {
        return this.idle.length;
    }

    /**
     * Makes idle copies until the pool holds `count` (playing and idle together), but no more
     * than {@link EffectPoolOptions.maxSize}, so the plays to come do not pay for cloning: call
     * it behind a loading screen, before a fight or a level that plays the effect many times at
     * once. Never removes a copy; {@link trim} does. Like Niagara's `PrimePool` (a pool's Prime
     * Size), but counting the playing copies too; {@link EffectPoolOptions.prewarm} is this call
     * made by the constructor. The copies are made at once, in this call.
     *
     * Can be called at any time, while copies are playing too. Does nothing once the pool is
     * disposed.
     *
     * @param count - How many copies the pool should hold. Rounded down; a negative or NaN count
     *   makes nothing. `Infinity` fills the pool up to its `maxSize`.
     * @returns How many copies the pool holds now, playing and idle.
     * @throws RangeError when `count` is `Infinity` and the pool has no `maxSize`.
     */
    reserve(count: number): number {
        if (!this.disposed) {
            const target = Math.min(toCount(count), this.maxSize);
            if (target === Infinity) {
                throw new RangeError('EffectPool.reserve: an infinite count needs a maxSize');
            }
            while (this.size < target) {
                const copy = this.makeCopy();
                if (copy === null) {
                    break;
                }
                this.idle.push(copy);
            }
        }
        return this.size;
    }

    /**
     * Disposes idle copies until the pool holds no more than `count`, playing and idle together,
     * to give back what an earlier {@link reserve} or a busy moment made once the effect plays
     * less often. Playing copies are never touched: while more than `count` play, the pool keeps
     * them and still holds more, and they come back idle when they finish, so trim again later
     * to go down to `count`. The copies parked longest go first.
     *
     * A trimmed copy goes the way of {@link dispose}: its systems leave the renderer and are
     * disposed, and its hold on the textures and materials it shares with the template is let
     * go. The template is left alone, and the pool makes new copies from it when it needs them.
     * Can be called at any time, while copies are playing too, but not from inside the renderer's
     * update (a `finished` listener, say): like {@link dispose}, it takes systems out of the list
     * the renderer is going through. Does nothing once the pool is disposed.
     *
     * @param count - How many copies the pool may keep. Rounded down; a negative or NaN count
     *   keeps none (but the playing ones). `Infinity` keeps them all.
     * @returns How many copies the pool holds now, playing and idle.
     */
    trim(count: number): number {
        if (!this.disposed) {
            const excess = Math.min(this.idle.length, this.size - toCount(count));
            if (excess > 0) {
                // Taken from the front: acquire reuses from the back, the copies parked last.
                for (const copy of this.idle.splice(0, excess)) {
                    this.disposeCopy(copy);
                }
            }
        }
        return this.size;
    }

    /** Copies the pool holds, playing and idle. */
    private get size(): number {
        return this.idle.length + this.playing.size;
    }

    /**
     * Takes an idle copy (making one when none is idle and the pool is under
     * its size), places it and starts it from the beginning. The copy's
     * transform is put back to the template's first, so a rotation or scale
     * from its last use does not stay. Null when the pool is full or disposed.
     *
     * @param placement - Where to put the copy, or just its position.
     * @param parent - The node to parent it to, when `placement` is a position;
     *   ignored otherwise (use {@link EffectPlacement.parent}).
     */
    acquire(placement?: Vector3 | EffectPlacement, parent: Node | null = null): TransformNode | null {
        if (this.disposed) {
            return null;
        }
        const copy = this.idle.pop() ?? this.makeCopy();
        if (copy === null) {
            return null;
        }
        // Told apart by shape, not class: a vector from another copy of Babylon is still a position.
        const place: EffectPlacement =
            placement === undefined || typeof (placement as Vector3).x === 'number'
                ? {position: placement as Vector3 | undefined, parent}
                : (placement as EffectPlacement);
        this.placeCopy(copy, place);
        copy.setEnabled(true);
        this.playing.add(copy);
        QuarksUtil.restart(copy);
        QuarksUtil.play(copy);
        return copy;
    }

    /**
     * Ends the emission of a playing copy; it returns to the pool on its own
     * once its particles have died, looping systems included.
     */
    stop(copy: TransformNode): void {
        if (this.playing.has(copy)) {
            QuarksUtil.endEmit(copy);
        }
    }

    /** Puts a copy back at once, particles and all, parked and disabled. */
    release(copy: TransformNode): void {
        if (!this.playing.delete(copy)) {
            return;
        }
        if (copy.isDisposed()) {
            this.forget(copy);
            return;
        }
        QuarksUtil.stop(copy);
        copy.setEnabled(false);
        copy.parent = null;
        if (!this.disposed) {
            this.idle.push(copy);
        }
    }

    /** Disposes every copy, playing or idle. The template is left alone. */
    dispose(): void {
        this.disposed = true;
        for (const copy of [...this.playing, ...this.idle]) {
            this.playing.delete(copy);
            this.disposeCopy(copy);
        }
        this.idle.length = 0;
    }

    private makeCopy(): TransformNode | null {
        if (this.size >= this.maxSize) {
            return null;
        }
        const copy = QuarksUtil.instantiate(this.template);
        const systems: ParticleSystem[] = [];
        QuarksUtil.runOnAllParticleEmitters(copy, (emitter) => {
            const system = emitter.system as unknown as ParticleSystem;
            // The pool owns the copy's life; a system disposing or disabling itself
            // would pull one emitter out of an effect that is meant to play again.
            system.ignoreStopAction = true;
            system.addEventListener('finished', this.onSystemFinished);
            systems.push(system);
        });
        this.systemsOf.set(copy, systems);
        this.restOf.set(copy, {
            position: copy.position.clone(),
            rotation: copy.rotation.clone(),
            rotationQuaternion: copy.rotationQuaternion?.clone() ?? null,
            scaling: copy.scaling.clone(),
        });
        QuarksUtil.addToBatchRenderer(copy, this.options.renderer);
        copy.setEnabled(false);
        copy.parent = null;
        // A copy disposed from outside, or with a parent it was placed under, is let go of.
        copy.onDisposeObservable.addOnce(() => this.forget(copy));
        return copy;
    }

    /** Puts the copy back to the template's transform, then applies `place`. */
    private placeCopy(copy: TransformNode, place: EffectPlacement): void {
        const rest = this.restOf.get(copy)!;
        copy.parent = place.parent ?? null;
        // By components: Babylon's copyFrom reads private fields, which a vector from elsewhere lacks.
        const position = place.position ?? rest.position;
        const scaling = place.scaling ?? rest.scaling;
        copy.position.copyFromFloats(position.x, position.y, position.z);
        copy.scaling.copyFromFloats(scaling.x, scaling.y, scaling.z);
        if (place.rotationQuaternion !== undefined) {
            copy.rotationQuaternion = place.rotationQuaternion.clone();
        } else if (place.rotation !== undefined) {
            copy.rotationQuaternion = null;
            copy.rotation.copyFromFloats(place.rotation.x, place.rotation.y, place.rotation.z);
        } else {
            copy.rotationQuaternion = rest.rotationQuaternion?.clone() ?? null;
            copy.rotation.copyFrom(rest.rotation);
        }
    }

    /** Drops every trace of a copy, which was or is being disposed. */
    private forget(copy: TransformNode): void {
        for (const system of this.systemsOf.get(copy) ?? []) {
            system.removeEventListener('finished', this.onSystemFinished);
            this.options.renderer.deleteSystem(system);
            system.dispose();
        }
        this.systemsOf.delete(copy);
        this.restOf.delete(copy);
        this.playing.delete(copy);
        const index = this.idle.indexOf(copy);
        if (index !== -1) {
            this.idle.splice(index, 1);
        }
    }

    private disposeCopy(copy: TransformNode): void {
        this.forget(copy);
        // Lets go of the textures and materials the copy shares with the template.
        disposeEffect(copy);
    }

    /** The copy a system belongs to is done when all of its systems are. */
    private readonly onSystemFinished = (event: {particleSystem: unknown}): void => {
        const system = event.particleSystem as ParticleSystem;
        for (const copy of this.playing) {
            const systems = this.systemsOf.get(copy);
            if (systems !== undefined && systems.includes(system)) {
                if (QuarksUtil.isEffectFinished(copy)) {
                    this.release(copy);
                }
                return;
            }
        }
    };
}
