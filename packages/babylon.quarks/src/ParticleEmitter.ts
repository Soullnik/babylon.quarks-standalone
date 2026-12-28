import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {Scene} from '@babylonjs/core/scene';
import {IParticleSystem, Matrix4, Vector3} from 'quarks.core';
import {quarksNodeId} from './nodeId';
import type {ParticleSystem} from './ParticleSystem';
import {EmitterMatrix} from './system/emitterMatrix';
import type {BabylonMetaData, ScalingMode} from './system/types';

/** A {@link ParticleEmitter} as its `toJSON` writes it: the node, its transform and its system. */
export interface ParticleEmitterJSON {
    /** The node's id in the effect. */
    uuid: string;
    /** Always `'ParticleEmitter'`. */
    type: 'ParticleEmitter';
    /** The node's name. */
    name: string;
    /** `[x, y, z]`. */
    position: number[];
    /** Euler angles `[x, y, z]` in radians. */
    rotation: number[];
    /** `[x, y, z, w]`, when the node has a rotation quaternion. */
    quaternion?: number[];
    /** `[x, y, z]`. */
    scale: number[];
    /** The node's own enabled flag. */
    visible: boolean;
    /** The system's JSON, as its `toJSON` writes it. */
    ps: unknown;
}

/**
 * Above 0 while a particle system disposes its own emitter (`ParticleSystem.dispose()`, which
 * a `destroy` stop action calls when the system finishes). Babylon then disposes the child nodes too, and
 * child emitters keep their systems playing, so an effect's longer-lived children are not cut off
 * when a short parent finishes. Disposing a node directly (`root.dispose()`) disposes its systems.
 */
let systemDisposeDepth = 0;

/** Disposes `emitter` for its own system without disposing the systems of child emitters. */
export function disposeEmitterForSystem(emitter: TransformNode): void {
    systemDisposeDepth++;
    try {
        emitter.dispose();
    } finally {
        systemDisposeDepth--;
    }
}

/**
 * The Babylon node a particle system lives at: its position, rotation and scale place the system,
 * parenting it moves the effect with another node, and disabling it freezes and hides the system.
 * Every {@link ParticleSystem} makes its own, as `system.emitter`.
 */
export class ParticleEmitter extends TransformNode {
    /** The particle system this node carries. */
    system: IParticleSystem;
    private readonly _own = new EmitterMatrix(this);
    /**
     * Where a play of a `SharedEffect` has this emitter, in place of the node: the one the system
     * emits for, and the latest one outside of that, whose frame the behaviors convert by.
     * @internal
     */
    _standIn: EmitterMatrix | null = null;
    private readonly _alignedScale = new Vector3(1, 1, 1);

    /**
     * The matrix the system simulates and draws in, in quarks.core form: the node's world matrix,
     * with the scale of each axis set by the system's {@link ScalingMode}, as Unity's. `'hierarchy'`
     * keeps the whole world scale; `'local'` is the node's turn as Unity has it
     * (`transform.rotation`) times the node's own `scaling` (times `scalingDeterminant`), its signs
     * included, leaving the parents' scale and their mirror out; `'shape'` is the turn alone, and
     * {@link shapeScale} applies the world scale, mirror included, to the emission shape alone. The
     * position is kept. Unity's turn is a rotation even under a mirrored parent, so a mirror in the
     * hierarchy above the node does not turn the axes the other way. An axis that a parent scales
     * to 0 has no direction left: it is rebuilt square to the other two, or, when two or all three
     * are scaled to 0, along `transform.rotation`, which a scale of 0 does not lose. A node whose
     * system has no scaling mode reads as `'hierarchy'`. Recomputed only when Babylon's matrix
     * changed (tracked by its `updateFlag`) or the mode did, so repeated reads inside a frame are
     * free.
     *
     * A world matrix can be skewed: a parent scaled unevenly with a turned node below it. Its axes
     * then are not square to each other, and setting their lengths would keep the skew, down to
     * axes that all but coincide. As Unity, `'local'` and `'shape'` then turn the system by the
     * node's rotation after each of its parents' (`transform.rotation`), and take the world scale
     * along those axes (`transform.lossyScale`).
     */
    get matrixWorld(): Matrix4 {
        const mode = (this.system as {scalingMode?: ScalingMode} | undefined)?.scalingMode;
        return this._placed.refresh(mode ?? 'hierarchy');
    }

    private get _placed(): EmitterMatrix {
        return this._standIn ?? this._own;
    }

    /**
     * Whether the scale the system's {@link ScalingMode} applies mirrors it (an odd number of its
     * axes negative), as Unity mirrors the meshes it draws: the world scale in `'hierarchy'` (a
     * world matrix whose determinant is below 0, however the node and its parents share the
     * negative axes), the node's own `scaling` (times `scalingDeterminant`) in `'local'`, and never
     * in `'shape'`, which draws particles unscaled (measured in Unity 6). Read it after
     * {@link matrixWorld}, which refreshes it.
     */
    get mirrored(): boolean {
        return this._placed.mirrored;
    }

    /**
     * What the system's emission shape is scaled by before {@link matrixWorld} places it: the
     * node's world scale in `'shape'` mode, Unity's `lossyScale`, negative along a mirrored axis,
     * which leaves the particles and their motion unscaled, and 1 otherwise. Read it after
     * `matrixWorld`, which refreshes it.
     */
    get shapeScale(): Vector3 {
        return this._placed.shapeScale;
    }

    /**
     * The scale {@link matrixWorld} applies along each axis of the node's turn, all positive: the
     * lengths of its axes, or, for a world matrix skewed in `'hierarchy'` mode, the world scale
     * along the axes of the node's rotation after each of its parents' (Unity's
     * `transform.lossyScale`). Unity stretches a World or View aligned mesh particle by it, along
     * the world's or the camera's axes. Recomputed on each read.
     */
    get alignedScale(): Vector3 {
        void this.matrixWorld;
        return this._placed.alignedScale(this._alignedScale);
    }

    /** Whether the node and its parents are enabled; setting it is `setEnabled`. */
    get visible(): boolean {
        return this.isEnabled();
    }

    set visible(value: boolean) {
        this.setEnabled(value);
    }

    /** The id effect files know this emitter by; see {@link quarksNodeId}. */
    get uuid(): string {
        return quarksNodeId(this);
    }

    constructor(system: IParticleSystem, scene?: Scene) {
        super('particleEmitter', scene || undefined);
        this.system = system;
    }

    /**
     * Disposes the node and the particle system it carries, so `root.dispose()` on an effect tree
     * also removes its systems from their renderer. Safe to call more than once. When a system
     * disposes its own emitter (`ParticleSystem.dispose()`, a `destroy` stop action), the systems of child
     * emitters keep playing until they finish or are disposed themselves.
     */
    dispose(doNotRecurse?: boolean, disposeMaterialAndTextures = false): void {
        if (this.isDisposed()) {
            return;
        }
        super.dispose(doNotRecurse, disposeMaterialAndTextures);
        if (systemDisposeDepth > 0) {
            (this.system as ParticleSystem)._renderer?._rewatchEmitter(this.system);
            return;
        }
        // IParticleSystem (quarks.core) has no dispose(); ParticleSystem does.
        (this.system as IParticleSystem & {dispose?: () => void}).dispose?.();
    }

    clone(name?: string): ParticleEmitter {
        const clonedSystem = this.system.clone();
        const clonedEmitter = clonedSystem.emitter as ParticleEmitter;
        clonedEmitter.name = name ?? this.name;
        clonedEmitter.position.copyFrom(this.position);
        clonedEmitter.rotation.copyFrom(this.rotation);
        clonedEmitter.scaling.copyFrom(this.scaling);
        if (this.rotationQuaternion) {
            clonedEmitter.rotationQuaternion = this.rotationQuaternion.clone();
        }
        // Its own flag only: a clone of an emitter under a disabled parent is not itself disabled.
        clonedEmitter.setEnabled(this.isEnabled(false));
        return clonedEmitter;
    }

    /**
     * The node and its system in effect-file form: one entry of an effect file's `object` tree,
     * without its children. Geometry, materials and textures go into `meta` when it is given.
     * `visible` is the node's own enabled flag, not the one it inherits from its parents. To write
     * a whole effect, with its children and resources, use `serializeEffect`.
     */
    toJSON(meta?: BabylonMetaData): ParticleEmitterJSON {
        return {
            uuid: quarksNodeId(this),
            type: 'ParticleEmitter',
            name: this.name,
            position: [this.position.x, this.position.y, this.position.z],
            rotation: [this.rotation.x, this.rotation.y, this.rotation.z],
            quaternion: this.rotationQuaternion
                ? [
                      this.rotationQuaternion.x,
                      this.rotationQuaternion.y,
                      this.rotationQuaternion.z,
                      this.rotationQuaternion.w,
                  ]
                : undefined,
            scale: [this.scaling.x, this.scaling.y, this.scaling.z],
            visible: this.isEnabled(false),
            ps: this.system.toJSON(meta),
        };
    }
}
