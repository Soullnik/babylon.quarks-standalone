import {Vector4} from '../math';
import {readObject} from '../util/JSONUtil';
import {random} from '../util/random';
import {FunctionColorGenerator} from './ColorGenerator';
import type {GradientJSON, RandomColorBetweenGradientJSON} from './FunctionJSON';
import {GeneratorMemory} from './GeneratorMemory';
import {Gradient} from './Gradient';
import {claimSlots, isBorn, MIDWAY} from './rolls';

const tempColor: Vector4 = new Vector4();

/**
 * A colour over the particle's life between two gradients, at a mix rolled once per particle (Unity's
 * Random Between Two Gradients). Call `startGen` with each particle's memory when it spawns.
 */
export class RandomColorBetweenGradient implements FunctionColorGenerator {
    /** The first gradient. */
    public gradient1: Gradient;
    /** The second gradient. */
    public gradient2: Gradient;
    /** Always `'function'`: the colour changes over the life. */
    public type: 'function';
    /**
     * The {@link GeneratorMemory} slot of the mix; -1 until the first
     * {@link RandomColorBetweenGradient.startGen}.
     * @internal
     */
    indexCount = -1;
    constructor(gradient1: Gradient, gradient2: Gradient) {
        this.type = 'function';
        this.gradient1 = gradient1;
        this.gradient2 = gradient2;
    }

    /** Rolls the particle's mix between the gradients into a new slot of `memory`. */
    startGen(memory: GeneratorMemory): void {
        claimSlots(memory, this);
        memory.push(random());
    }

    /**
     * Writes into `color` the mix, at the particle's roll, of the two gradients at `t`; rolls it
     * first if {@link RandomColorBetweenGradient.startGen} has not. A particle that was born without
     * a roll for this instance (one alive when its behavior was added, or the setting replaced)
     * takes the two in equal parts.
     * @returns `color`.
     */
    genColor(memory: GeneratorMemory, color: Vector4, t: number): Vector4 {
        if (this.indexCount === -1 && !isBorn(memory)) {
            this.startGen(memory);
        }
        this.gradient1.genColor(memory, color, t);
        this.gradient2.genColor(memory, tempColor, t);
        if (this.indexCount === -1) {
            return color.lerp(tempColor, MIDWAY);
        }
        const roll = memory[this.indexCount];
        return color.lerp(tempColor, roll > -Infinity ? roll : 0.5);
    }

    /** The JSON form, `{type: 'RandomColorBetweenGradient', gradient1, gradient2}`. */
    toJSON(): RandomColorBetweenGradientJSON {
        return {
            type: 'RandomColorBetweenGradient',
            gradient1: this.gradient1.toJSON(),
            gradient2: this.gradient2.toJSON(),
        };
    }

    /** Reads {@link RandomColorBetweenGradient.toJSON} output; a missing gradient warns and reads as white. */
    static fromJSON(json: RandomColorBetweenGradientJSON): RandomColorBetweenGradient {
        const read = (key: 'gradient1' | 'gradient2'): Gradient => {
            const gradient = readObject<GradientJSON>(json, key, 'gradient', 'white');
            return gradient ? Gradient.fromJSON(gradient) : new Gradient();
        };
        return new RandomColorBetweenGradient(read('gradient1'), read('gradient2'));
    }

    /** A copy with copies of both gradients. */
    clone(): RandomColorBetweenGradient {
        return new RandomColorBetweenGradient(this.gradient1.clone() as Gradient, this.gradient2.clone() as Gradient);
    }
}
