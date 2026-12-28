import {Matrix4, Quaternion, Vector3} from 'quarks.core';

/** A matrix taken apart, to go from one to another by position, rotation and scale. */
interface Pose {
    readonly position: Vector3;
    readonly rotation: Quaternion;
    readonly scale: Vector3;
}

function pose(): Pose {
    return {position: new Vector3(), rotation: new Quaternion(), scale: new Vector3()};
}

const between = pose();

/**
 * Where an emitter is at each step of a frame. A frame that runs several hands each of them the
 * emitter where it was that far along the frame, between the matrix of the last simulated step and
 * the current one (position, rotation and scale apart, as Niagara's interpolated spawning does):
 * spawns land along the emitter's path and world-space trail samples follow it, instead of all
 * sitting at the frame's end. A single step, the first frame after {@link forget}, and a still
 * emitter use the current matrix as it is.
 * @internal
 */
export class EmitterMotion {
    /** The matrix the last simulated step used. */
    private readonly last = new Matrix4();
    private known = false;
    private readonly stepped = new Matrix4();
    /** Where a frame that spreads its motion over its steps begins and ends; made for the first. */
    private ends: {from: Pose; to: Pose} | undefined;
    private spread = false;
    private steps = 1;
    private current = this.last;
    private at = this.last;

    /** The next frame starts from wherever the emitter is then: a move until it is a placement, not motion. */
    forget(): void {
        this.known = false;
    }

    /** The next frame starts from `matrix`. */
    startAt(matrix: Matrix4): void {
        this.last.copy(matrix);
        this.known = true;
    }

    /** A frame of `steps` steps that ends with the emitter at `current`. */
    beginFrame(current: Matrix4, steps: number): void {
        this.current = this.at = current;
        this.steps = steps;
        this.spread = steps > 1 && this.known && !this.last.equals(current);
        if (this.spread) {
            const {from, to} = (this.ends ??= {from: pose(), to: pose()});
            this.last.decompose(from.position, from.rotation, from.scale);
            current.decompose(to.position, to.rotation, to.scale);
        }
    }

    /** The emitter's matrix at the frame's step `step`, counted from 0. */
    atStep(step: number): Matrix4 {
        // The last step takes the current matrix itself, shear and all: decompose/compose only
        // approximates a sheared matrix, and the step a still emitter's frame ends on must match a
        // single-step frame exactly.
        if (this.spread && step + 1 < this.steps) {
            const t = (step + 1) / this.steps;
            const {from, to} = this.ends!;
            between.position.copy(from.position).lerp(to.position, t);
            between.rotation.copy(from.rotation).slerp(to.rotation, t);
            between.scale.copy(from.scale).lerp(to.scale, t);
            this.at = this.stepped.compose(between.position, between.rotation, between.scale);
        } else {
            this.at = this.current;
        }
        return this.at;
    }

    /** Keeps where the last step the frame ran had the emitter. */
    endFrame(): void {
        this.startAt(this.at);
    }
}
