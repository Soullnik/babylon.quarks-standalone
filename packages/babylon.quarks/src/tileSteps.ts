import {FrameOverLife, type IParticleSystem} from 'quarks.core';
import {tilesSheet} from './batchKey';
import {RenderMode} from './batchSettings';
import type {ParticleSystem} from './ParticleSystem';

// A flipbook that plays a row or a part of its sheet comes back to a first frame that is not the
// next cell of the sheet. A system that blends its cells then gives each instance the step from the
// frame's cell to the one it fades into, beside the frame, as Unity VFX Graph's `texIndexBlend`.

/** The flipbook whose frames the particles of `system` show: the last of its behaviors to set them. */
export function flipbookOf(system: IParticleSystem): FrameOverLife | undefined {
    const {behaviors = []} = system as Partial<ParticleSystem>;
    for (let i = behaviors.length - 1; i >= 0; i--) {
        const behavior = behaviors[i];
        if (behavior instanceof FrameOverLife) {
            return behavior;
        }
    }
    return undefined;
}

/** Whether the instances of `system` need that step, see {@link VFXBatchSettings.tileSteps}. */
export function stepsTiles(system: ParticleSystem): boolean {
    const {rendererSettings: settings} = system;
    // A trail cuts its cell on the CPU and does not blend.
    return (
        settings.blendTiles &&
        settings.renderMode !== RenderMode.Trail &&
        tilesSheet(settings) &&
        flipbookOf(system)?._stepsTiles(system) === true
    );
}
