import {Camera} from '@babylonjs/core/Cameras/camera';
import {Vector3} from '@babylonjs/core/Maths/math.vector';
import type {Scene} from '@babylonjs/core/scene';
import type {Matrix4} from 'quarks.core';

/** The mean length of the axes of `matrix`: what a distance given in its units is multiplied by. */
export function meanScale({elements: e}: Matrix4): number {
    const x = Math.sqrt(e[0] * e[0] + e[1] * e[1] + e[2] * e[2]);
    const y = Math.sqrt(e[4] * e[4] + e[5] * e[5] + e[6] * e[6]);
    const z = Math.sqrt(e[8] * e[8] + e[9] * e[9] + e[10] * e[10]);
    return (x + y + z) / 3;
}

/** A point, of quarks or of Babylon. */
export type Point = Readonly<{x: number; y: number; z: number}>;

/** The distance between two points, as Babylon's `Vector3.Distance` rounds it. */
export function distance(a: Point, b: Point): number {
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    const dz = a.z - b.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** The camera the scene draws first: what transparent systems and instances are sorted from. */
export function firstCamera(scene: Scene): Camera | null {
    return scene.activeCameras?.[0] ?? scene.activeCamera;
}

/** The line from a point to the camera, along which `ParticleSystem.cameraOffset` moves what is drawn. */
export class LineOfSight {
    private readonly eye = new Vector3();
    /** The way back to an orthographic camera, the same from everywhere. */
    private readonly back = new Vector3();
    private parallel = false;
    private readonly scales = new Map<Matrix4, number>();

    /** Takes in where the camera is; false without one. */
    look(scene: Scene): boolean {
        const camera = firstCamera(scene);
        if (!camera) {
            return false;
        }
        this.eye.copyFrom(camera.globalPosition);
        this.parallel = camera.mode === Camera.ORTHOGRAPHIC_CAMERA;
        if (this.parallel) {
            const {m} = camera.getViewMatrix();
            this.back.set(m[2], m[6], m[10]).scaleInPlace(scene.useRightHandedSystem ? 1 : -1);
        }
        this.scales.clear();
        return true;
    }

    /**
     * Writes the camera into `out` at `at` as a homogeneous point: where it is, with a 1 behind, or
     * the way back to an orthographic one, with a 0.
     */
    write(out: Float32Array, at: number): void {
        const {x, y, z} = this.parallel ? this.back : this.eye;
        out[at] = x;
        out[at + 1] = y;
        out[at + 2] = z;
        out[at + 3] = this.parallel ? 0 : 1;
    }

    /** {@link meanScale}, read once for all that share a frame. */
    scaleOf(frame: Matrix4): number {
        let scale = this.scales.get(frame);
        if (scale === undefined) {
            scale = meanScale(frame);
            this.scales.set(frame, scale);
        }
        return scale;
    }

    /** Moves the points in `points`, from the `first`th up to the `end`th, nearer to the camera by `distance`. They lie `stride` apart. */
    pull(points: Float32Array, first: number, end: number, distance: number, stride = 3): void {
        const {eye, back, parallel} = this;
        for (let o = first * stride; o < end * stride; o += stride) {
            let x = back.x;
            let y = back.y;
            let z = back.z;
            let k = distance;
            if (!parallel) {
                x = eye.x - points[o];
                y = eye.y - points[o + 1];
                z = eye.z - points[o + 2];
                const length = Math.sqrt(x * x + y * y + z * z);
                k = length > 0 ? distance / length : 0;
            }
            points[o] += x * k;
            points[o + 1] += y * k;
            points[o + 2] += z * k;
        }
    }
}
