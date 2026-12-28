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

    /**
     * Takes in both ends of the first `count` widths, each `sizes` long along `sides` with its middle
     * in `points`, drawn within `reach`.
     */
    addWidths(points: Float32Array, sides: Float32Array, sizes: Float32Array, count: number, reach: number): this {
        const {min, max} = this;
        for (let i = 0, o = 0; i < count; i++, o += 3) {
            const half = Math.abs(sizes[i]) * 0.5;
            const x = Math.abs(sides[o]) * half;
            const y = Math.abs(sides[o + 1]) * half;
            const z = Math.abs(sides[o + 2]) * half;
            min.minimizeInPlaceFromFloats(points[o] - x, points[o + 1] - y, points[o + 2] - z);
            max.maximizeInPlaceFromFloats(points[o] + x, points[o + 1] + y, points[o + 2] + z);
        }
        this.reach = Math.max(this.reach, reach);
        return this;
    }
}
