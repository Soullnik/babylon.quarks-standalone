import {MathUtils} from '../math';
import {readNumber} from '../util/JSONUtil';
import {random} from '../util/random';
import type {IntervalValueJSON} from './FunctionJSON';
import {GeneratorMemory} from './GeneratorMemory';
import {claimSlots, isBorn, isRolled, MIDWAY} from './rolls';
import {ValueGenerator} from './ValueGenerator';

/**
 * A random number between `a` and `b`, rolled once per particle and kept for its life (Unity's
 * Random Between Two Constants).
 */
export class IntervalValue implements ValueGenerator {
    /**
     * @param a - One end of the range.
     * @param b - The other end.
     */
    constructor(
        public a: number,
        public b: number
    ) {
        this.type = 'value';
    }

    /**
     * The slot of {@link GeneratorMemory} the roll lives in; -1 before the first roll.
     * @internal
     */
    indexCount = -1;

    // Roll a random sample once at spawn and remember the slot, so the
    // particle keeps the same lerp factor for its whole life. See
    // GeneratorMemory.ts for the slot-allocation pattern.
    /** Rolls the particle's number into a new slot of `memory`. */
    startGen(memory: GeneratorMemory) {
        claimSlots(memory, this);
        memory.push(random());
    }

    /**
     * Rolls the particle's number again, in the slot {@link IntervalValue.startGen} claimed; a
     * particle that was not rolled for this instance keeps the middle of the range.
     */
    reroll(memory: GeneratorMemory): void {
        const slot = this.indexCount;
        if (isRolled(memory, slot)) {
            memory[slot] = random();
        }
    }

    /**
     * The particle's number; rolls it first if {@link IntervalValue.startGen} has not. A particle
     * that was born without a roll for this instance (one alive when its behavior was added, or the
     * setting replaced) takes the middle of the range.
     */
    genValue(memory: GeneratorMemory): number {
        if (this.indexCount === -1) {
            if (isBorn(memory)) {
                return MathUtils.lerp(this.a, this.b, MIDWAY);
            }
            this.startGen(memory);
        }
        const roll = memory[this.indexCount];
        return MathUtils.lerp(this.a, this.b, roll > -Infinity ? roll : 0.5);
    }

    /** Always `'value'`. */
    type: 'value';

    /** The JSON form, `{type: 'IntervalValue', a, b}`. */
    toJSON(): IntervalValueJSON {
        return {
            type: 'IntervalValue',
            a: this.a,
            b: this.b,
        };
    }

    /** Reads {@link IntervalValue.toJSON} output. */
    static fromJSON(json: IntervalValueJSON): IntervalValue {
        return new IntervalValue(readNumber(json, 'a'), readNumber(json, 'b'));
    }

    /** A copy with the same range. */
    clone(): ValueGenerator {
        return new IntervalValue(this.a, this.b);
    }
}
