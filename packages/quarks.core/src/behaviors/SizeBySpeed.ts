import {
    FunctionValueGenerator,
    GeneratorFromJSON,
    IntervalValue,
    Vector3Function,
    Vector3Generator,
} from '../functions';
import type {IntervalValueJSON, ValueGeneratorJSON, Vector3GeneratorJSON} from '../functions/FunctionJSON';
import {speedRangeFrom} from '../functions/inputs';
import {Particle} from '../Particle';
import {readPart} from '../util/JSONUtil';
import {scaleStartSize} from './aboveZero';
import {Behavior, BehaviorJSON} from './Behavior';
import {readSpeedRange} from './readSpeedRange';
import {speedFraction} from './speedFraction';

/** The JSON of a size by speed: a {@link SizeBySpeed}. */
export interface SizeBySpeedJSON extends BehaviorJSON {
    /** The size over the speed range, uniform or per axis. */
    size: ValueGeneratorJSON | Vector3GeneratorJSON;
    /** The speeds it spans; 0 to 1 when absent. */
    speedRange?: IntervalValueJSON;
}

/**
 * Sizes particles by their current speed, like Unity's Size by Speed: the speed (velocity length
 * times the speed modifier) is placed in `speedRange`, clamped to 0..1, and the curve read there
 * scales the start size.
 */
export class SizeBySpeed implements Behavior {
    type = 'SizeBySpeed';
    /** The speeds that map to 0 and 1 on the curve (`a` and `b`). */
    speedRange: IntervalValue;

    initialize(particle: Particle): void {
        this.size.startGen(particle.memory);
    }

    /**
     * @param size - The size multiplier over the speed range: one curve, or a {@link
     *   Vector3Function} for each axis.
     * @param speedRange - The span of speeds that maps to 0..1 on the curve, `[min, max]` or an
     *   `IntervalValue`. Nothing is random here.
     */
    constructor(
        public size: FunctionValueGenerator | Vector3Generator,
        speedRange: readonly [min: number, max: number] | IntervalValue
    ) {
        this.speedRange = speedRangeFrom(speedRange);
    }

    update(particle: Particle): void {
        const t = speedFraction(particle, this.speedRange);
        if (this.size instanceof Vector3Function) {
            const scale = this.size.genValue(particle.memory, particle.size, t);
            scaleStartSize(particle, scale.x, scale.y, scale.z);
        } else {
            const scale = (this.size as FunctionValueGenerator).genValue(particle.memory, t);
            scaleStartSize(particle, scale, scale, scale);
        }
    }

    toJSON(): SizeBySpeedJSON {
        return {
            type: this.type,
            size: this.size.toJSON(),
            speedRange: this.speedRange.toJSON(),
        };
    }

    /** Reads {@link SizeBySpeed.toJSON} output; a field the JSON leaves out takes its default. */
    static fromJSON(json: SizeBySpeedJSON): Behavior {
        return new SizeBySpeed(
            readPart(json, 'size', GeneratorFromJSON) as FunctionValueGenerator,
            readSpeedRange(json)
        );
    }

    frameUpdate(delta: number): void {}

    clone(): Behavior {
        return new SizeBySpeed(this.size.clone(), this.speedRange.clone() as IntervalValue);
    }

    reset(): void {}
}
