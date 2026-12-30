import {Vector3} from '../math';
import {readPart} from '../util/JSONUtil';
import type {Vector3FunctionJSON} from './FunctionJSON';
import {GeneratorMemory} from './GeneratorMemory';
import {valueGeneratorFrom, type ValueInput} from './inputs';
import {FunctionValueGenerator, ValueGenerator, ValueGeneratorFromJSON} from './ValueGenerator';
import {Vector3Generator} from './Vector3Generator';

/** A vector whose x, y and z each come from a number generator. */
export class Vector3Function implements Vector3Generator {
    /** Always `'vec3function'`. */
    type: 'vec3function';
    /** The x generator. */
    x: FunctionValueGenerator | ValueGenerator;
    /** The y generator. */
    y: FunctionValueGenerator | ValueGenerator;
    /** The z generator. */
    z: FunctionValueGenerator | ValueGenerator;

    /**
     * @param x - The x generator; a number or `[min, max]` makes one.
     * @param y - The y generator, as x.
     * @param z - The z generator, as x.
     */
    constructor(x: ValueInput, y: ValueInput, z: ValueInput) {
        this.x = valueGeneratorFrom(x, 'x');
        this.y = valueGeneratorFrom(y, 'y');
        this.z = valueGeneratorFrom(z, 'z');
        this.type = 'vec3function';
    }

    /** Rolls the three generators into `memory`. */
    startGen(memory: GeneratorMemory): void {
        this.x.startGen(memory);
        this.y.startGen(memory);
        this.z.startGen(memory);
    }

    /**
     * Writes the three generators' values at `t` into `vec`.
     * @returns `vec`.
     */
    genValue(memory: GeneratorMemory, vec: Vector3, t?: number): Vector3 {
        return vec.set(this.x.genValue(memory, t!), this.y.genValue(memory, t!), this.z.genValue(memory, t!));
    }

    /** The JSON form, `{type: 'Vector3Function', x, y, z}`. */
    toJSON(): Vector3FunctionJSON {
        return {
            type: 'Vector3Function',
            x: this.x.toJSON(),
            y: this.y.toJSON(),
            z: this.z.toJSON(),
        };
    }

    /** Reads {@link Vector3Function.toJSON} output. */
    static fromJSON(json: Vector3FunctionJSON): Vector3Generator {
        return new Vector3Function(
            readPart(json, 'x', ValueGeneratorFromJSON) as FunctionValueGenerator,
            readPart(json, 'y', ValueGeneratorFromJSON) as FunctionValueGenerator,
            readPart(json, 'z', ValueGeneratorFromJSON) as FunctionValueGenerator
        );
    }

    /** A copy with its own generators. */
    clone(): Vector3Generator {
        return new Vector3Function(this.x.clone(), this.y.clone(), this.z.clone());
    }
}
