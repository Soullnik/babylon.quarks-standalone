import {Matrix, Quaternion, Vector3} from '@babylonjs/core/Maths/math.vector';
import type {TransformNode} from '@babylonjs/core/Meshes/transformNode';

const turn = new Quaternion();
const size = new Vector3();

/**
 * A node of an effect as one play of it has it: where it is under its parent, and in the world. A
 * `TransformNode` for it would be some ninety objects (its observables, five matrices, vectors),
 * and an effect of twenty nodes played in fifty places has a thousand of them for the garbage
 * collector to walk.
 * @internal
 */
export class StandNode {
    readonly scaling = new Vector3(1, 1, 1);
    readonly rotation = new Vector3();
    rotationQuaternion: Quaternion | null = null;
    scalingDeterminant = 1;
    private readonly local = Matrix.Identity();
    private readonly world = Matrix.Identity();
    /** Of the parent's world matrix that {@link world} was last made from. */
    private flag = -1;

    constructor(readonly parent: TransformNode | StandNode) {}

    /** Stands under its parent as `own` does under its own now. */
    standAs(own: TransformNode): void {
        const {position, rotation, rotationQuaternion, scaling, scalingDeterminant} = own;
        this.scaling.copyFrom(scaling);
        this.rotation.copyFrom(rotation);
        this.scalingDeterminant = scalingDeterminant;
        if (rotationQuaternion) {
            (this.rotationQuaternion ??= new Quaternion()).copyFrom(rotationQuaternion);
            turn.copyFrom(rotationQuaternion);
        } else {
            this.rotationQuaternion = null;
            Quaternion.RotationYawPitchRollToRef(rotation.y, rotation.x, rotation.z, turn);
        }
        scaling.scaleToRef(scalingDeterminant, size);
        Matrix.ComposeToRef(size, turn, position, this.local);
        this.flag = -1;
    }

    /** As `TransformNode.getWorldMatrix`: its `updateFlag` changes when it does. */
    getWorldMatrix(): Matrix {
        const above = this.parent.getWorldMatrix();
        if (above.updateFlag !== this.flag) {
            this.flag = above.updateFlag;
            this.local.multiplyToRef(above, this.world);
        }
        return this.world;
    }
}
