import type {ValueGeneratorJSON} from '../functions/FunctionJSON';
import {FunctionValueGenerator, ValueGeneratorFromJSON} from '../functions/ValueGenerator';
import {Particle, TrailParticle} from '../Particle';
import {readPart} from '../util/JSONUtil';
import {Behavior, BehaviorJSON} from './Behavior';

/** The JSON of a trail width over length: a {@link WidthOverLength}. */
export interface WidthOverLengthJSON extends BehaviorJSON {
    /** The width along the trail. */
    width: ValueGeneratorJSON;
    /** Whether the width is in world units; true when absent. */
    absolute?: boolean;
}

/**
 * Shapes a trail's width along its length — Unity's Width over Trail.
 *
 * The curve runs from the head (0) to the tail (1), the trail's oldest sample, and, by default, is a
 * multiplier on the width each sample was recorded with (the particle's
 * `size.x` at that moment): a curve from 1 to 0 tapers the trail from the
 * particle's size at the head down to nothing at the tail, whatever that size
 * is. The head itself gets the curve's value at 0.
 *
 * With `absolute` set the curve is the width itself, in world units, ignoring
 * the particle's size; the head keeps the particle's size. That is how this
 * behavior read every curve up to 0.21, and an effect JSON written by those
 * versions (it has no `absolute` field) still loads that way.
 */
export class WidthOverLength implements Behavior {
    type = 'WidthOverLength';

    initialize(particle: Particle): void {
        this.width.startGen(particle.memory);
    }

    /**
     * @param width - Width along the trail, head (0) to tail (1).
     * @param absolute - Read `width` as world units instead of a multiplier on the particle's size.
     */
    constructor(
        public width: FunctionValueGenerator,
        public absolute = false
    ) {}

    update(particle: Particle): void {
        if (!(particle instanceof TrailParticle)) {
            return;
        }
        const memory = particle.memory;
        // The head is recorded after the behaviors run; give it its factor now
        // so the strip has no step at the tip.
        particle.headWidthScale = this.absolute ? 1 : this.width.genValue(memory, 0);
        const count = particle.historyCount;
        if (count === 0) {
            return;
        }
        const capacity = particle.historyCapacity;
        const sizes = particle.historySizes;
        const baseSizes = particle.historyBaseSizes;
        // The curve spans the samples the trail holds now, the oldest at 1 (Unity's width curve runs
        // over the trail as it is), so a trail cut short by its lifetime or minimum vertex distance
        // still reaches the curve's end, and a young one shows the whole curve.
        const invLength = 1 / count;
        const absolute = this.absolute;
        // Walk the ring buffer oldest-first, wrapping by hand so the loop stays
        // free of divisions.
        let slot = particle.getHistoryIndex(0);
        for (let i = 0; i < count; i++) {
            const factor = this.width.genValue(memory, (count - i) * invLength);
            sizes[slot] = absolute ? factor : baseSizes[slot] * factor;
            slot++;
            if (slot === capacity) {
                slot = 0;
            }
        }
    }

    frameUpdate(delta: number): void {}

    toJSON(): WidthOverLengthJSON {
        return {
            type: this.type,
            width: this.width.toJSON(),
            absolute: this.absolute,
        };
    }

    /**
     * Reads {@link WidthOverLength.toJSON} output; a field the JSON leaves out takes its default.
     */
    static fromJSON(json: WidthOverLengthJSON): Behavior {
        // JSON from before `absolute` existed was authored against absolute widths.
        return new WidthOverLength(
            readPart(json, 'width', ValueGeneratorFromJSON) as FunctionValueGenerator,
            json.absolute ?? true
        );
    }

    clone(): Behavior {
        return new WidthOverLength(this.width.clone(), this.absolute);
    }
    reset(): void {}
}
