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

    /** How far the sweep has come, in arcs, for a renderer that places particles itself. @internal */
    get _sweep(): number {
        return this.currentValue;
    }

    /** Starts the sweep over. */
    reset(): void {
        this.currentValue = 0;
        this.memory.length = 0;
    }

    /** Advances the arc sweep by `delta` seconds in the `Loop` and `PingPong` modes. */
    update(system: IParticleSystem, delta: number): void {
        this.currentValue += this.sweep(system.emissionState, this.memory, system, delta);
    }

    /** Advances the sweep `emissionState` keeps for itself, see `EmitterShape.advance`. */
    advance(emissionState: EmissionState, system: IParticleSystem, delta: number): void {
        const {shapeProgress} = emissionState;
        if (shapeProgress !== undefined) {
            shapeProgress.value += this.sweep(emissionState, shapeProgress.memory, system, delta);
        }
    }

    /** Where along the arc, 0 to 1, the next particle of `emissionState` starts. */
    protected arcPoint(emissionState: EmissionState): number {
        const swept = emissionState.shapeProgress?.value ?? this.currentValue;
        return getValueFromEmitterMode(this.mode, swept, this.spread, emissionState);
    }

    private sweep({time}: EmissionState, memory: GeneratorMemory, system: IParticleSystem, delta: number): number {
        if (this.mode === EmitterMode.Random) {
            return 0;
        }
        if (memory.length === 0) {
            // A generator that has rolled before does not see that this memory is a new one.
            this.speed.startGen(memory);
        }
        return this.speed.genValue(memory, time / system.duration) * delta;
    }
}
