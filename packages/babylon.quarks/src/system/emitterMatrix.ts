import {Matrix, Quaternion} from '@babylonjs/core/Maths/math.vector';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import type {Node} from '@babylonjs/core/node';
import {Matrix4, Vector3} from 'quarks.core';
import {StandNode} from './StandNode';
import type {ScalingMode} from './types';

const axisLengths = [0, 0, 0];
const crossA = new Vector3();
const crossB = new Vector3();
const leafSigns = new Vector3();
const chainSigns = new Vector3();

/** What an emitter stands at: its own node, or where a play of a `SharedEffect` has it. */
type PlacedNode = TransformNode | StandNode;

/** Below this an axis of the world matrix counts as scaled to 0. */
const ZERO_AXIS = 1e-12;

/** Above this cosine between two of its axes a world matrix counts as skewed. */
const SKEW_COSINE = 1e-5;

const worldTurn = new Quaternion();
const localTurn = new Quaternion();
const turnMatrix = new Matrix();
const frameMatrix = new Matrix();
/** A rotation matrix's elements for {@link turnOfMatrix}, its last row and column those of identity. */
const frame = Matrix.Identity().asArray().slice();

/**
 * Whether the axes of the 4×4 `m` (Babylon's layout, a basis vector per row of four) are not
 * square to each other: a non-uniform scale with a turn below it, which no position, rotation
 * and scale can give. An axis scaled to 0 is square to anything.
 */
function isSkewed(m: ArrayLike<number>): boolean {
    for (let a = 0; a < 3; a++) {
        for (let b = a + 1; b < 3; b++) {
            const oa = a * 4;
            const ob = b * 4;
            const dot = m[oa] * m[ob] + m[oa + 1] * m[ob + 1] + m[oa + 2] * m[ob + 2];
            const la = m[oa] * m[oa] + m[oa + 1] * m[oa + 1] + m[oa + 2] * m[oa + 2];
            const lb = m[ob] * m[ob] + m[ob + 1] * m[ob + 1] + m[ob + 2] * m[ob + 2];
            if (Math.abs(dot) > SKEW_COSINE * Math.sqrt(la * lb)) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Whether `node` is placed by its position, rotation and scale alone, so that its own rotation is
 * its turn from its parent: a transform node without a pivot or a billboard mode.
 */
function turnsByOwnRotation(node: Node | StandNode): node is PlacedNode {
    return (
        node instanceof StandNode ||
        (node instanceof TransformNode &&
            node.billboardMode === TransformNode.BILLBOARDMODE_NONE &&
            !node.isUsingPivotMatrix())
    );
}

/** The rotation of `node` relative to its parent, into `out`. */
function ownTurn(node: PlacedNode, out: Quaternion): Quaternion {
    if (node.rotationQuaternion) {
        return out.copyFrom(node.rotationQuaternion);
    }
    const r = node.rotation;
    return Quaternion.RotationYawPitchRollToRef(r.y, r.x, r.z, out);
}

/** Whether an axis of the 4×4 `m` (Babylon's layout, a basis vector per row of four) is scaled to 0. */
function hasZeroAxis(m: ArrayLike<number>): boolean {
    for (let o = 0; o < 12; o += 4) {
        if (m[o] * m[o] + m[o + 1] * m[o + 1] + m[o + 2] * m[o + 2] <= ZERO_AXIS * ZERO_AXIS) {
            return true;
        }
    }
    return false;
}

/**
 * The signs of the scale `node` and its parents apply along each of `node`'s axes, into `out`:
 * each node's own signs (its `scaling` times `scalingDeterminant`), multiplied axis by axis, as
 * the signs of Unity's `transform.lossyScale` are, whatever the nodes' turns (measured in Unity 6).
 * A scale of 0 counts as positive. `null` gives no mirror.
 */
function scaleSigns(node: Node | StandNode | null, out: Vector3): Vector3 {
    out.set(1, 1, 1);
    for (let n = node; n; n = n.parent) {
        if (n instanceof StandNode || n instanceof TransformNode) {
            const d = n.scalingDeterminant < 0 ? -1 : 1;
            const s = n.scaling;
            if (s.x * d < 0) out.x = -out.x;
            if (s.y * d < 0) out.y = -out.y;
            if (s.z * d < 0) out.z = -out.z;
        }
    }
    return out;
}

/**
 * `q` as seen through a mirror along the axes `signs` marks negative, diag(s)·q·diag(s), in place:
 * a turn again, about the mirrored axis.
 */
function mirrorTurn(q: Quaternion, signs: Vector3): Quaternion {
    return q.set(signs.y * signs.z * q.x, signs.x * signs.z * q.y, signs.x * signs.y * q.z, q.w);
}

/**
 * The turn of the 4×4 world matrix `m` (Babylon's layout, a basis vector per row of four), as
 * Unity's `transform.rotation` has it, into `out`: each axis divided by its length and by the sign
 * `signs` gives it, which leaves a rotation where Babylon's `decompose` would move a mirror onto
 * an axis of its own choosing.
 */
function turnOfMatrix(m: ArrayLike<number>, signs: Vector3, out: Quaternion): Quaternion {
    for (let axis = 0; axis < 3; axis++) {
        const o = axis * 4;
        const length = Math.sqrt(m[o] * m[o] + m[o + 1] * m[o + 1] + m[o + 2] * m[o + 2]) || 1;
        const k = (axis === 0 ? signs.x : axis === 1 ? signs.y : signs.z) / length;
        frame[o] = m[o] * k;
        frame[o + 1] = m[o + 1] * k;
        frame[o + 2] = m[o + 2] * k;
    }
    return Quaternion.FromRotationMatrixToRef(Matrix.FromArrayToRef(frame, 0, frameMatrix), out);
}

/**
 * The turn of `node` in the world, as Unity's `transform.rotation`, into `out`: its own rotation
 * after each of its parents' in turn, so a non-uniform scale between them does not bend it, and a
 * scale of 0 between them does not lose it. A mirror on a parent does not mirror the turn: Unity
 * takes each node's own rotation as seen through the mirror of the scale above it, diag(s)·q·diag(s)
 * with s the signs of that scale, which keeps it a rotation (measured in Unity 6). A parent whose
 * world matrix is neither skewed nor scaled to 0 on an axis, or that is not placed by its rotation
 * alone, gives the turn of its world matrix for itself and everything above it.
 */
function worldTurnOf(node: PlacedNode, out: Quaternion): Quaternion {
    mirrorTurn(ownTurn(node, out), scaleSigns(node.parent, chainSigns));
    let parent: Node | StandNode | null = node.parent;
    while (parent) {
        const world = parent.getWorldMatrix();
        if ((!isSkewed(world.m) && !hasZeroAxis(world.m)) || !turnsByOwnRotation(parent)) {
            turnOfMatrix(world.m, scaleSigns(parent, chainSigns), localTurn);
            return localTurn.multiplyToRef(out, out);
        }
        mirrorTurn(ownTurn(parent, localTurn), scaleSigns(parent.parent, chainSigns)).multiplyToRef(out, out);
        parent = parent.parent;
    }
    return out;
}

/**
 * Makes the basis columns of the 4×4 `e`, of lengths `lengths` and already pointing the way the
 * node's turn does, the unit axes of that turn. A column of length 0 is rebuilt as the cross
 * product of the other two, in the order that keeps the basis right-handed. When they are
 * degenerate too, it is the same axis of `turn` (a rotation matrix in Babylon's layout, the node's
 * turn as Unity has it).
 */
function unitAxes(e: number[], lengths: number[], turn: ArrayLike<number>): void {
    for (let axis = 0; axis < 3; axis++) {
        const o = axis * 4;
        const length = lengths[axis];
        if (length > ZERO_AXIS) {
            e[o] /= length;
            e[o + 1] /= length;
            e[o + 2] /= length;
        }
    }
    for (let axis = 0; axis < 3; axis++) {
        const o = axis * 4;
        if (lengths[axis] > ZERO_AXIS) {
            continue;
        }
        const a = (axis + 1) % 3;
        const b = (axis + 2) % 3;
        if (lengths[a] > ZERO_AXIS && lengths[b] > ZERO_AXIS) {
            crossA.set(e[a * 4], e[a * 4 + 1], e[a * 4 + 2]);
            crossB.set(e[b * 4], e[b * 4 + 1], e[b * 4 + 2]);
            crossA.cross(crossB).normalize();
            e[o] = crossA.x;
            e[o + 1] = crossA.y;
            e[o + 2] = crossA.z;
        } else {
            e[o] = turn[o];
            e[o + 1] = turn[o + 1];
            e[o + 2] = turn[o + 2];
        }
    }
}

/**
 * The matrix a system emits from at a node, under a {@link ScalingMode}: at its own emitter, or
 * where one play of a `SharedEffect` stands.
 * @internal
 */
export class EmitterMatrix {
    /** As {@link refresh} left it, in quarks.core form; one object for good, so particles can hold on to it. */
    readonly matrix = new Matrix4();
    /** See `ParticleEmitter.shapeScale`. */
    readonly shapeScale = new Vector3(1, 1, 1);
    /** See `ParticleEmitter.mirrored`. */
    mirrored = false;
    private flag = -1;
    private mode: ScalingMode | undefined;

    constructor(private readonly node: PlacedNode) {}

    /** {@link matrix} for the node where it is now, see `ParticleEmitter.matrixWorld`. */
    refresh(mode: ScalingMode): Matrix4 {
        const node = this.node;
        const m = node.getWorldMatrix();
        const flag = m.updateFlag;
        if (flag === this.flag && mode === this.mode) {
            return this.matrix;
        }
        this.flag = flag;
        this.mode = mode;
        const e = this.matrix.elements;
        const s = m.m;
        for (let i = 0; i < 16; i++) {
            e[i] = s[i];
        }
        this.shapeScale.set(1, 1, 1);
        const own = node.scaling;
        const determinant = node.scalingDeterminant;
        // Without a parent the world scale is the node's own, so 'local' is 'hierarchy'.
        if (mode === 'hierarchy' || (mode === 'local' && !node.parent)) {
            this.mirrored = this.matrix.determinant() < 0;
            return this.matrix;
        }
        this.mirrored = mode === 'local' && own.x * own.y * own.z * determinant < 0;
        // The signs of the world scale along each axis, Unity's lossy scale's: the world matrix
        // is the turn times them, axis by axis, when it is not skewed.
        const signs = scaleSigns(node, leafSigns);
        const lengths = axisLengths;
        const r = turnMatrix.m;
        let turned = false;
        if (isSkewed(s)) {
            // The turn as Unity has it, and the world scale along each of its axes, diag(Rᵀ·M):
            // Unity's lossy scale. With the axes square to each other, R·diag(scale) is the world
            // matrix again, which the branch below reads the same way.
            worldTurnOf(node, worldTurn).toRotationMatrix(turnMatrix);
            turned = true;
            for (let axis = 0; axis < 3; axis++) {
                const o = axis * 4;
                const scale = Math.abs(r[o] * s[o] + r[o + 1] * s[o + 1] + r[o + 2] * s[o + 2]);
                e[o] = r[o] * scale;
                e[o + 1] = r[o + 1] * scale;
                e[o + 2] = r[o + 2] * scale;
            }
        } else {
            // Each axis turned back along the node's turn: a mirror in the hierarchy points it
            // the other way.
            for (let axis = 0; axis < 3; axis++) {
                if ((axis === 0 ? signs.x : axis === 1 ? signs.y : signs.z) < 0) {
                    const o = axis * 4;
                    e[o] = -e[o];
                    e[o + 1] = -e[o + 1];
                    e[o + 2] = -e[o + 2];
                }
            }
        }
        let zeroAxes = 0;
        for (let axis = 0; axis < 3; axis++) {
            const o = axis * 4;
            lengths[axis] = Math.sqrt(e[o] * e[o] + e[o + 1] * e[o + 1] + e[o + 2] * e[o + 2]);
            if (lengths[axis] <= ZERO_AXIS) {
                zeroAxes++;
            }
        }
        // A parent scaled to 0 on two axes or all three leaves no turn in the world matrix to
        // rebuild them from; Unity still turns the system by `transform.rotation`, which the
        // parents' rotations give.
        if (zeroAxes >= 2 && !turned) {
            worldTurnOf(node, worldTurn).toRotationMatrix(turnMatrix);
        }
        unitAxes(e, lengths, r);
        // As Unity places them (measured in Unity 6): 'local' by the turn and the node's own
        // scale, signs included, a parent's mirror left out as its scale is; 'shape' by the turn
        // alone, the shape scaled by the lossy scale, signs included.
        for (let axis = 0; axis < 3; axis++) {
            const sign = axis === 0 ? signs.x : axis === 1 ? signs.y : signs.z;
            const target = mode === 'local' ? (axis === 0 ? own.x : axis === 1 ? own.y : own.z) * determinant : 1;
            if (mode === 'shape') {
                this.shapeScale.setComponent(axis, sign * lengths[axis]);
            }
            const o = axis * 4;
            e[o] *= target;
            e[o + 1] *= target;
            e[o + 2] *= target;
        }
        return this.matrix;
    }

    /** See `ParticleEmitter.alignedScale`, for the matrix as {@link refresh} left it. */
    alignedScale(out: Vector3): Vector3 {
        const e = this.matrix.elements;
        if (this.mode === 'hierarchy' && isSkewed(e)) {
            worldTurnOf(this.node, worldTurn).toRotationMatrix(turnMatrix);
            const r = turnMatrix.m;
            for (let axis = 0; axis < 3; axis++) {
                const o = axis * 4;
                out.setComponent(axis, Math.abs(r[o] * e[o] + r[o + 1] * e[o + 1] + r[o + 2] * e[o + 2]));
            }
            return out;
        }
        for (let axis = 0; axis < 3; axis++) {
            const o = axis * 4;
            out.setComponent(axis, Math.sqrt(e[o] * e[o] + e[o + 1] * e[o + 1] + e[o + 2] * e[o + 2]));
        }
        return out;
    }
}
