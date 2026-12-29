import {FunctionValueGenerator, GeneratorFromJSON, Vector3Function, Vector3Generator} from '../functions';
import type {ValueGeneratorJSON, Vector3GeneratorJSON} from '../functions/FunctionJSON';
import {Particle} from '../Particle';
import {readPart} from '../util/JSONUtil';
import {scaleStartSize} from './aboveZero';
import {Behavior, BehaviorJSON} from './Behavior';
import {stepEndLife} from './stepAge';

/** The JSON of a size over life: a {@link SizeOverLife}. */
export interface SizeOverLifeJSON extends BehaviorJSON {
    /** The size over life, uniform or per axis. */
    size: ValueGeneratorJSON | Vector3GeneratorJSON;
}

/**
 *  Apply size to particles based on their life.
 */
export class SizeOverLife implements Behavior {
    type = 'SizeOverLife';

    private _size!: FunctionValueGenerator | Vector3Generator;
    // Cached so the per-particle update does not repeat the instanceof test.
    private _sizeIsVector3 = false;

    constructor(size: FunctionValueGenerator | Vector3Generator) {
        this.size = size;
    }

    /**
     * The size over the particle's life, multiplying its start size: one curve for all axes, or a
     * {@link Vector3Function} for each.
     */
    get size(): FunctionValueGenerator | Vector3Generator {
        return this._size;
    }

    /**
     * The size over the particle's life, multiplying its start size: one curve for all axes, or a
     * {@link Vector3Function} for each.
     */
    set size(size: FunctionValueGenerator | Vector3Generator) {
        this._size = size;
        this._sizeIsVector3 = size instanceof Vector3Function;
    }

    initialize(particle: Particle): void {
        this._size.startGen(particle.memory);
    }

    update(particle: Particle, delta: number): void {
        const t = stepEndLife(particle, delta);
        if (this._sizeIsVector3) {
            const scale = (this._size as Vector3Function).genValue(particle.memory, particle.size, t);
            scaleStartSize(particle, scale.x, scale.y, scale.z);
        } else {
            const scale = (this._size as FunctionValueGenerator).genValue(particle.memory, t);
            scaleStartSize(particle, scale, scale, scale);
        }
    }

    updateAll(particles: Array<Particle>, count: number, delta: number): void {
        // Split by generator kind once per frame rather than per particle, so
        // each loop keeps a single monomorphic genValue call site.
        if (this._sizeIsVector3) {
            const generator = this._size as Vector3Function;
            for (let i = 0; i < count; i++) {
                const particle = particles[i];
                if (particle.age >= particle.life) {
                    continue;
                }
                const scale = generator.genValue(particle.memory, particle.size, stepEndLife(particle, delta));
                scaleStartSize(particle, scale.x, scale.y, scale.z);
            }
            return;
        }
        const generator = this._size as FunctionValueGenerator;
        for (let i = 0; i < count; i++) {
            const particle = particles[i];
            if (particle.age >= particle.life) {
                continue;
            }
            const scale = generator.genValue(particle.memory, stepEndLife(particle, delta));
            scaleStartSize(particle, scale, scale, scale);
        }
    }
    toJSON(): SizeOverLifeJSON {
        return {
            type: this.type,
            size: this.size.toJSON(),
        };
    }

    /** Reads {@link SizeOverLife.toJSON} output; a field the JSON leaves out takes its default. */
    static fromJSON(json: SizeOverLifeJSON): Behavior {
        return new SizeOverLife(readPart(json, 'size', GeneratorFromJSON) as FunctionValueGenerator);
    }

    frameUpdate(delta: number): void {
        this._size.refreshTable?.();
    }

    clone(): Behavior {
        return new SizeOverLife(this.size.clone());
    }
    reset(): void {}
}
