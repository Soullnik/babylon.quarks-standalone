import {ColorGeneratorFromJSON, FunctionColorGenerator} from '../functions';
import type {ColorGeneratorJSON} from '../functions/FunctionJSON';
import {Particle} from '../Particle';
import {readPart} from '../util/JSONUtil';
import {tintByStartColor} from './aboveZero';
import {Behavior, BehaviorJSON} from './Behavior';
import {stepEndLife} from './stepAge';

/** The JSON of a colour over life: a {@link ColorOverLife}. */
export interface ColorOverLifeJSON extends BehaviorJSON {
    /** The colour over the particle's life. */
    color: ColorGeneratorJSON;
}

/**
 * Color particles by their life.
 */
export class ColorOverLife implements Behavior {
    type = 'ColorOverLife';

    /** @param color - The colour over the particle's life, multiplying its start colour. */
    constructor(public color: FunctionColorGenerator) {}

    initialize(particle: Particle): void {
        this.color.startGen(particle.memory);
    }

    update(particle: Particle, delta: number): void {
        this.color.genColor(particle.memory, particle.color, stepEndLife(particle, delta));
        tintByStartColor(particle);
    }

    updateAll(particles: Array<Particle>, count: number, delta: number): void {
        // Hoisting the generator makes genColor a monomorphic call site here,
        // unlike the shared per-particle dispatch in the system.
        const generator = this.color;
        for (let i = 0; i < count; i++) {
            const particle = particles[i];
            if (particle.age >= particle.life) {
                continue;
            }
            generator.genColor(particle.memory, particle.color, stepEndLife(particle, delta));
            tintByStartColor(particle);
        }
    }

    frameUpdate(delta: number): void {
        // Refresh once per frame, before either update path reads the generator,
        // so both see the same values and an edited gradient is picked up.
        this.color.refreshTable?.();
    }

    toJSON(): ColorOverLifeJSON {
        return {
            type: this.type,
            color: this.color.toJSON(),
        };
    }

    /** Reads {@link ColorOverLife.toJSON} output; a field the JSON leaves out takes its default. */
    static fromJSON(json: ColorOverLifeJSON): Behavior {
        return new ColorOverLife(readPart(json, 'color', ColorGeneratorFromJSON) as FunctionColorGenerator);
    }

    clone(): Behavior {
        return new ColorOverLife(this.color.clone());
    }
    reset(): void {}
}
