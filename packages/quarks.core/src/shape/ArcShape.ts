import type {FunctionValueGenerator, GeneratorMemory, ValueGenerator} from '../functions';
import type {EmissionState, IParticleSystem} from '../IParticleSystem';
import {EmitterMode, getValueFromEmitterMode} from './EmitterUtil';

/**
 * What the shapes that start their particles along an arc share: the round ones, the edge and the
 * rectangle, and a custom one that extends it. The point of the arc is up to the
 * {@link EmitterMode}, and sweeps on with time in the `Loop` and `PingPong` modes.
 */
export abstract class ArcShape {
    /** How the start point moves along the arc, see {@link EmitterMode}. */
    abstract mode: EmitterMode;
    /** Snaps the start point to multiples of this fraction of the arc (Unity's Spread); 0 for none. */
    abstract spread: number;
    /** Speed of the sweep in arcs per second, sampled over the system's cycle. */
    abstract speed: ValueGenerator | FunctionValueGenerator;
    /** State the {@link speed} generator keeps. */
    abstract memory: GeneratorMemory;

    private currentValue = 0;

    /** Starts the sweep over. */
    reset(): void {
        this.currentValue = 0;
        this.memory.length = 0;
    }

    /** Advances the arc sweep by `delta` seconds in the `Loop` and `PingPong` modes. */
    update(system: IParticleSystem, delta: number): void {
        this.currentValue += this.sweep(system.emissionState, system, delta);
    }

    /** Advances the sweep `emissionState` keeps for itself, see `EmitterShape.advance`. */
    advance(emissionState: EmissionState, system: IParticleSystem, delta: number): void {
        emissionState.shapeProgress = (emissionState.shapeProgress ?? 0) + this.sweep(emissionState, system, delta);
    }

    /** Where along the arc, 0 to 1, the next particle of `emissionState` starts. */
    protected arcPoint(emissionState: EmissionState): number {
        const swept = emissionState.shapeProgress ?? this.currentValue;
        return getValueFromEmitterMode(this.mode, swept, this.spread, emissionState);
    }

    private sweep({time}: EmissionState, system: IParticleSystem, delta: number): number {
        return this.mode === EmitterMode.Random ? 0 : this.speed.genValue(this.memory, time / system.duration) * delta;
    }
}
