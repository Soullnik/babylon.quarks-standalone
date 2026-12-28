import {Vector3} from '@babylonjs/core/Maths/math.vector';

/** The box around points, and how far from where they are they may be drawn. */
export class PointBox {
    readonly min = new Vector3();
    readonly max = new Vector3();
    reach = 0;

    clear(): this {
        this.min.setAll(Infinity);
        this.max.setAll(-Infinity);
        this.reach = 0;
        return this;
    }

    /** Takes in the points in `points`, from the `first`th up to the `end`th, drawn within `reach`. */
    add(points: Float32Array, first: number, end: number, reach: number): this {
        let {x: minX, y: minY, z: minZ} = this.min;
        let {x: maxX, y: maxY, z: maxZ} = this.max;
        for (let o = first * 3; o < end * 3; o += 3) {
            const x = points[o];
            const y = points[o + 1];
            const z = points[o + 2];
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
            if (z < minZ) minZ = z;
            if (z > maxZ) maxZ = z;
        }
        this.min.set(minX, minY, minZ);
        this.max.set(maxX, maxY, maxZ);
        this.reach = Math.max(this.reach, reach);
        return this;
    }
}
