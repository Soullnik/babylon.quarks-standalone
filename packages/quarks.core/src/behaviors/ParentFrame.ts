import type {IParticleSystem} from '../IParticleSystem';
import {Matrix3, type Matrix4, Vector3} from '../math';
import type {Particle} from '../Particle';
import type {BehaviorSpace} from './EmitterFrame';

/** How far from square two axes may be, as the cosine squared between them, and count as square: single precision. */
const SQUARE = 1e-12;
/** More than enough sweeps of {@link squareUp}, each of which squares the error of the last. */
const SWEEPS = 8;
/** An axis shorter than the longest by more than this, squared, is flattened. */
const FLAT = 1e-10;

/**
 * Whether each particle of `system` lives in the frame of its own parent particle
 * (`Particle.parentMatrix`), and not all of them in the emitter's: a sub emitter simulated in local
 * space. What is authored in world space is then converted particle by particle, see
 * {@link ParentFrame}.
 */
export function livesInParents(system: IParticleSystem | undefined): boolean {
    return system !== undefined && !system.worldSpace && system.onlyUsedByOther === true;
}

/**
 * The frame one particle of a sub emitter lives in, with what takes the world's vectors into it.
 * As `EmitterFrame` for the emitter's, but for any matrix: a parent particle turned in an
 * emitter that is stretched gives its frame axes that are not square to each other, which no
 * turn and scale can stand for.
 *
 * With `L` the axes of the frame and `G = Lᵀ L`, all of it comes from `G^-½`: it takes the stretch
 * off ({@link unscale}), times `Lᵀ` it is the turn back into the frame without the stretch
 * ({@link turnBack}), and once more times that the inverse of `L` ({@link inverse}). An axis that is
 * flattened to nothing takes no part in any of them.
 */
class ParentFrame {
    /** From the frame into the world. */
    readonly linear = new Matrix3();
    /** Takes the stretch of the frame off a vector along its own axes. */
    readonly unscale = new Matrix3();
    /** From the world into the frame, by its turn alone: the frame then stretches the vector as it does all else. */
    readonly turnBack = new Matrix3();
    /** From the world into the frame, turn and stretch. */
    readonly inverse = new Matrix3();
    /** Where the frame is in the world. */
    readonly position = new Vector3();
    private readonly gram = new Matrix3();
    private readonly turns = new Matrix3();
    private taken?: Matrix4;

    /** Has the next {@link enter} read the matrix anew: parents move from step to step. */
    forget(): void {
        this.taken = undefined;
    }

    /** Takes in the frame `particle` of `system` lives in, unless it is the one taken in last. */
    enter(particle: Particle, system: IParticleSystem): void {
        const matrix = particle.parentMatrix ?? system.emitter.matrixWorld;
        if (matrix !== this.taken) {
            this.take(matrix);
            this.taken = matrix;
        }
    }

    /**
     * What takes a force authored in `space` into the frame, as `EmitterFrame.forceToSimulation`:
     * one that scales with the emitter is left to the frame to scale. Not for a local one that does
     * (`scaled`), which is in the frame already.
     */
    force(space: BehaviorSpace, scaled: boolean): Matrix3 {
        return space === 'local' ? this.unscale : scaled ? this.turnBack : this.inverse;
    }

    /** Takes a point of the world into the frame. */
    point(point: Vector3): Vector3 {
        return point.sub(this.position).applyMatrix3(this.inverse);
    }

    /**
     * Takes an axis something turns about in the world into the frame, as a unit one, or zero where there
     * is none left. A mirrored frame has it turn the other way.
     */
    axis(axis: Vector3): void {
        axis.applyMatrix3(this.inverse);
        const {x, y, z} = axis;
        const length = Math.sqrt(x * x + y * y + z * z);
        const l = this.linear.elements;
        const volume =
            l[0] * (l[4] * l[8] - l[5] * l[7]) +
            l[3] * (l[2] * l[7] - l[1] * l[8]) +
            l[6] * (l[1] * l[5] - l[2] * l[4]);
        // Written here: a number handed to a call, or back from one, may be boxed for every particle.
        const by = length > 0 ? (volume < 0 ? -1 : 1) / length : 0;
        axis.x = x * by;
        axis.y = y * by;
        axis.z = z * by;
    }

    private take(matrix: Matrix4): void {
        const m = matrix.elements;
        const {position} = this;
        position.x = m[12];
        position.y = m[13];
        position.z = m[14];
        const l = this.linear.elements;
        for (let i = 0; i < 3; i++) {
            l[i * 3] = m[i * 4];
            l[i * 3 + 1] = m[i * 4 + 1];
            l[i * 3 + 2] = m[i * 4 + 2];
        }
        const g = this.gram.elements;
        for (let i = 0; i < 3; i++) {
            for (let j = 0; j <= i; j++) {
                const dot = l[i * 3] * l[j * 3] + l[i * 3 + 1] * l[j * 3 + 1] + l[i * 3 + 2] * l[j * 3 + 2];
                g[i * 3 + j] = dot;
                g[j * 3 + i] = dot;
            }
        }
        if (isSquare(g)) {
            this.takeSquare();
        } else {
            this.takeSkewed();
        }
    }

    /** With axes square to each other, `G` has nothing but the squares of their lengths. */
    private takeSquare(): void {
        const l = this.linear.elements;
        const g = this.gram.elements;
        const w = this.unscale.identity().elements;
        const t = this.turnBack.elements;
        const inv = this.inverse.elements;
        const flat = FLAT * Math.max(g[0], g[4], g[8]);
        for (let i = 0; i < 3; i++) {
            const shrink = g[i * 4] > flat ? 1 / Math.sqrt(g[i * 4]) : 0;
            w[i * 4] = shrink;
            for (let j = 0; j < 3; j++) {
                const turned = l[i * 3 + j] * shrink;
                t[j * 3 + i] = turned;
                inv[j * 3 + i] = turned * shrink;
            }
        }
    }

    /** With any others, its own axes have to be found first. */
    private takeSkewed(): void {
        const {unscale, turnBack} = this;
        const g = this.gram.elements;
        const v = this.turns.identity().elements;
        for (let sweep = 0; sweep < SWEEPS && !isSquare(g); sweep++) {
            squareUp(g, v);
        }
        const flat = FLAT * Math.max(g[0], g[4], g[8]);
        const w = unscale.elements;
        for (let i = 0; i < 3; i++) {
            for (let j = 0; j < 3; j++) {
                let sum = 0;
                for (let k = 0; k < 3; k++) {
                    const squared = g[k * 4];
                    if (squared > flat) {
                        sum += (v[k * 3 + i] * v[k * 3 + j]) / Math.sqrt(squared);
                    }
                }
                w[i * 3 + j] = sum;
            }
        }
        turnBack.copy(this.linear).transpose().premultiply(unscale);
        this.inverse.multiplyMatrices(unscale, turnBack);
    }
}

/** Whether the axes `g` has the products of are square to each other. */
function isSquare(g: number[]): boolean {
    return (
        g[1] * g[1] <= SQUARE * g[0] * g[4] &&
        g[2] * g[2] <= SQUARE * g[0] * g[8] &&
        g[5] * g[5] <= SQUARE * g[4] * g[8]
    );
}

/** Turns the axes `v` towards those of the symmetric `g` itself, a pair at a time: a sweep of Jacobi's method. */
function squareUp(g: number[], v: number[]): void {
    for (let pair = 0; pair < 3; pair++) {
        const p = pair >> 1;
        const q = pair === 0 ? 1 : 2;
        const off = g[p * 3 + q];
        if (off === 0) {
            continue;
        }
        const ratio = (g[q * 4] - g[p * 4]) / (2 * off);
        const tan = (ratio < 0 ? -1 : 1) / (Math.abs(ratio) + Math.sqrt(ratio * ratio + 1));
        const cos = 1 / Math.sqrt(tan * tan + 1);
        const sin = tan * cos;
        for (let k = 0; k < 3; k++) {
            const a = g[p * 3 + k];
            const b = g[q * 3 + k];
            g[p * 3 + k] = cos * a - sin * b;
            g[q * 3 + k] = sin * a + cos * b;
        }
        for (let k = 0; k < 3; k++) {
            const a = g[k * 3 + p];
            const b = g[k * 3 + q];
            g[k * 3 + p] = cos * a - sin * b;
            g[k * 3 + q] = sin * a + cos * b;
            const c = v[p * 3 + k];
            const d = v[q * 3 + k];
            v[p * 3 + k] = cos * c - sin * d;
            v[q * 3 + k] = sin * c + cos * d;
        }
    }
}

/**
 * The frame of the particle at hand, which the behaviors of a step share: particles of one parent
 * mostly follow each other, and each behavior asks for the same one.
 */
export const parentFrame = new ParentFrame();
