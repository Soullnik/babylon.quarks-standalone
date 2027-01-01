import {FrameOverLife, type IParticleSystem} from 'quarks.core';
import type {ParticleSystem} from './ParticleSystem';

// A flipbook that plays a row or a part of its sheet comes back to a first frame that is not the
// next cell of the sheet. Where the cells blend, each instance therefore has the step from the
// frame's cell to the one it fades into beside the frame, as Unity VFX Graph's `texIndexBlend`.

/** The flipbook whose frames the particles of `system` show: the last of its behaviors to set them. */
function flipbookOf(system: IParticleSystem): FrameOverLife | undefined {
    const {behaviors = []} = system as Partial<ParticleSystem>;
    for (let i = behaviors.length - 1; i >= 0; i--) {
        const behavior = behaviors[i];
        if (behavior instanceof FrameOverLife) {
            return behavior;
        }
    }
    return undefined;
}

/**
 * Puts that step after each of the `count` frames of `system`, `stride` apart in `tiles` from `at` on,
 * where it may be another than the 1 to the next cell that is there.
 */
export function writeTileSteps(
    system: IParticleSystem,
    tiles: Float32Array,
    at: number,
    count: number,
    stride: number
): void {
    const flipbook = flipbookOf(system);
    if (flipbook?._stepsTiles(system)) {
        const {_changesFrames: mayDiffer} = system as ParticleSystem;
        flipbook._writeTileSteps(tiles, at, system.particles, count, system, mayDiffer, stride);
    }
}
