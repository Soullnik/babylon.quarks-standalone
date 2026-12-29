import type {Vector3Like} from 'quarks.core';
import {Matrix4, RendererEmitterSettings, StretchedBillBoardSettings, Vector3} from 'quarks.core';
import type {VFXBatchSettings} from '../BatchedRenderer';
import {STRETCHED_LENGTH_FACTOR} from '../batchSettings';
import {RenderMode} from '../VFXBatch';

/** Steps between full measurements of a system's bounds; in between they are carried and padded. */
const BOUNDS_REFRESH_STEPS = 4;

/** Anything with a world matrix, such as the system's emitter node; read only when the bounds are local. */
export interface BoundsSpace {
    /** Its world matrix, column-major. */
    readonly matrixWorld: {readonly elements: ArrayLike<number>};
}

function setXYZ(out: Vector3Like, x: number, y: number, z: number): void {
    out.x = x;
    out.y = y;
    out.z = z;
}

/** Scratch for {@link BoundsTracker.setWorld}: the inverse of the matrix bounds are kept in. */
const inverse = new Matrix4();

/**
 * The axis-aligned box, into `min` and `max`, of the eight corners of the box from
 * `(minX, minY, minZ)` to `(maxX, maxY, maxZ)` taken through the column-major matrix `e`.
 */
function boxThrough(
    e: ArrayLike<number>,
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
    min: Vector3Like,
    max: Vector3Like
): void {
    let loX = Infinity;
    let loY = Infinity;
    let loZ = Infinity;
    let hiX = -Infinity;
    let hiY = -Infinity;
    let hiZ = -Infinity;
    for (let corner = 0; corner < 8; corner++) {
        const x = corner & 1 ? maxX : minX;
        const y = corner & 2 ? maxY : minY;
        const z = corner & 4 ? maxZ : minZ;
        const w = 1 / (e[3] * x + e[7] * y + e[11] * z + e[15]);
        const wx = (e[0] * x + e[4] * y + e[8] * z + e[12]) * w;
        const wy = (e[1] * x + e[5] * y + e[9] * z + e[13]) * w;
        const wz = (e[2] * x + e[6] * y + e[10] * z + e[14]) * w;
        if (wx < loX) loX = wx;
        if (wx > hiX) hiX = wx;
        if (wy < loY) loY = wy;
        if (wy > hiY) hiY = wy;
        if (wz < loZ) loZ = wz;
        if (wz > hiZ) hiZ = wz;
    }
    setXYZ(min, loX, loY, loZ);
    setXYZ(max, hiX, hiY, hiZ);
}

/** The largest axis of the scale in a column-major 4x4 matrix. */
export function maxAxisScale(e: ArrayLike<number>): number {
    return Math.sqrt(
        Math.max(
            e[0] * e[0] + e[1] * e[1] + e[2] * e[2],
            e[4] * e[4] + e[5] * e[5] + e[6] * e[6],
            e[8] * e[8] + e[9] * e[9] + e[10] * e[10]
        )
    );
}

/**
 * The bounds a {@link ParticleSystem} keeps of what it draws, for culling: an axis-aligned box of
 * its live particles in simulation space, and how far a particle's quad, mesh or stretch reaches
 * past its position. The simulation step measures the box in full every few steps and carries it,
 * padded for the motion since, in between.
 */
export class BoundsTracker {
    /** Axis-aligned bounds of the live particles, in simulation space. */
    readonly min = new Vector3();
    readonly max = new Vector3();
    /** How far a particle's quad, mesh or stretch can reach past its position, in simulation units. */
    padding = 0;
    /** {@link padding} of particles that live each in a frame of its own, in the frame's units. */
    framePadding = 0;
    /** Whether they hold all that is drawn now, as culling needs them to. */
    valid = false;
    /** Whether there are any, {@link valid} or {@link outdate out of date}: the draw order goes by those too. */
    known = false;
    /** Steps since the last full measurement; between them the bounds are carried and padded. */
    private stepsSince = 0;
    /** Largest particle size seen since the last full measurement. */
    maxSize = 0;
    /** Largest squared particle speed seen since the last full measurement. */
    maxSpeedSq = 0;
    /** True when the bounds are already in world space (a world-space system, or bounds the renderer measured). */
    inWorld = false;
    private geometryRadiusFor?: Float32Array;
    private geometryRadius = 1;

    /** Has the next step measure every particle: some came or went since the last one. */
    outdate(): void {
        this.valid = false;
    }

    /** Has none again, as with no particles left to measure. */
    forget(): void {
        this.valid = this.known = false;
    }

    /** Whether this step should measure every particle instead of carrying the last bounds. */
    get due(): boolean {
        return this.stepsSince >= BOUNDS_REFRESH_STEPS || !this.valid;
    }

    /**
     * Records the box the sprite step measured (or carried) over the live particles, and pads it
     * for how the system draws. Trails are measured by their renderer instead, since their ribbons
     * live outside the store; see {@link setWorld}.
     * @param step - The simulation step in seconds, which the renderer moves particles along their velocity by.
     * @param inFrames - The particles live each in a frame of its own, so no box holds them here:
     *   only {@link framePadding} is kept, and the renderer, which brings each to the world,
     *   measures the box.
     */
    store(
        count: number,
        measured: boolean,
        minX: number,
        minY: number,
        minZ: number,
        maxX: number,
        maxY: number,
        maxZ: number,
        maxSize: number,
        maxSpeedSq: number,
        settings: VFXBatchSettings,
        emitterSettings: RendererEmitterSettings,
        worldSpace: boolean,
        step: number,
        inFrames = false
    ): void {
        if (count === 0) {
            this.forget();
            return;
        }
        this.stepsSince = measured ? 0 : this.stepsSince + 1;
        this.maxSize = maxSize;
        this.maxSpeedSq = maxSpeedSq;
        const maxSpeed = Math.sqrt(maxSpeedSq);
        const renderMode = settings.renderMode;
        // How far past its position a particle can be drawn: half a quad's
        // diagonal plus its pivot, a mesh's radius, or a stretched quad's tail.
        // Plus the motion since the last measurement, and the step the renderer
        // moves particles on along their velocity.
        let padding = maxSpeed * step * (this.stepsSince + 1);
        if (renderMode === RenderMode.Mesh) {
            padding += maxSize * this.meshGeometryRadius(settings.instancingGeometry);
        } else if (renderMode === RenderMode.StretchedBillBoard) {
            const stretch = emitterSettings as StretchedBillBoardSettings;
            // As Unity draws it: the size times the length factor plus the speed times the speed
            // factor long. A negative factor (Unity's negative Length or Speed Scale) stretches the
            // quad ahead of the particle instead of behind it: as far, the other way.
            padding +=
                maxSize * (1 + Math.abs(stretch.lengthFactor ?? STRETCHED_LENGTH_FACTOR)) +
                maxSpeed * Math.abs(stretch.speedFactor ?? 0);
        } else {
            const pivot = settings.pivot;
            const pivotReach = pivot === undefined ? 0 : Math.abs(pivot.x) + Math.abs(pivot.y) + Math.abs(pivot.z);
            padding += maxSize * (0.75 + pivotReach);
        }
        if (inFrames) {
            this.framePadding = padding;
            return;
        }
        this.min.set(minX, minY, minZ);
        this.max.set(maxX, maxY, maxZ);
        this.padding = padding;
        this.inWorld = worldSpace;
        this.valid = this.known = true;
    }

    /**
     * Records bounds a renderer measured in world space, padded by `padding` world units. With
     * `space`, what was measured is drawn through it (a trail whose samples are kept in its
     * emitter's space): the box is kept in that space, so it goes where `space` goes until it is
     * measured again, as a local system's own bounds do. A `space` scaled flat on an axis cannot be
     * undone, and the box is then kept in world space.
     */
    setWorld(
        minX: number,
        minY: number,
        minZ: number,
        maxX: number,
        maxY: number,
        maxZ: number,
        padding: number,
        space?: BoundsSpace
    ) {
        this.valid = this.known = true;
        if (space !== undefined) {
            const elements = space.matrixWorld.elements;
            const scale = maxAxisScale(elements);
            inverse.fromArray(elements as number[]);
            if (scale > 0 && inverse.determinant() !== 0) {
                boxThrough(inverse.invert().elements, minX, minY, minZ, maxX, maxY, maxZ, this.min, this.max);
                this.padding = padding / scale;
                this.inWorld = false;
                return;
            }
        }
        this.min.set(minX, minY, minZ);
        this.max.set(maxX, maxY, maxZ);
        this.padding = padding;
        this.inWorld = true;
    }

    /** The padding in world units, for bounds kept in `space`. */
    worldPadding(space: BoundsSpace): number {
        return this.inWorld ? this.padding : this.padding * maxAxisScale(space.matrixWorld.elements);
    }

    /**
     * The padded bounds in world space into `min` and `max`, for bounds kept in `space`, whether they
     * are {@link valid} or not; false while there are none.
     */
    toWorld(min: Vector3Like, max: Vector3Like, space: BoundsSpace): boolean {
        if (!this.known) {
            return false;
        }
        const bmin = this.min;
        const bmax = this.max;
        if (this.inWorld) {
            const pad = this.padding;
            setXYZ(min, bmin.x - pad, bmin.y - pad, bmin.z - pad);
            setXYZ(max, bmax.x + pad, bmax.y + pad, bmax.z + pad);
            return true;
        }
        // Local bounds: the box of the eight transformed corners, padded by the
        // reach scaled by the emitter's largest axis.
        const e = space.matrixWorld.elements;
        const pad = this.padding * maxAxisScale(e);
        boxThrough(e, bmin.x, bmin.y, bmin.z, bmax.x, bmax.y, bmax.z, min, max);
        setXYZ(min, min.x - pad, min.y - pad, min.z - pad);
        setXYZ(max, max.x + pad, max.y + pad, max.z + pad);
        return true;
    }

    /**
     * Pads the bounds for `steps` more steps of `step` seconds since the particles were where
     * {@link store} was told: a measurement read back from the GPU comes frames late.
     */
    age(steps: number, step: number): void {
        this.stepsSince += steps;
        this.padding += Math.sqrt(this.maxSpeedSq) * step * steps;
    }

    /** Distance of the farthest vertex of the mesh particles' geometry from its origin. */
    private meshGeometryRadius(geometry: Float32Array): number {
        if (geometry !== this.geometryRadiusFor) {
            let radiusSq = 0;
            for (let o = 0; o + 2 < geometry.length; o += 3) {
                const d =
                    geometry[o] * geometry[o] + geometry[o + 1] * geometry[o + 1] + geometry[o + 2] * geometry[o + 2];
                if (d > radiusSq) radiusSq = d;
            }
            this.geometryRadius = Math.sqrt(radiusSq);
            this.geometryRadiusFor = geometry;
        }
        return this.geometryRadius;
    }
}
