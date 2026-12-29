import type {ValueGeneratorJSON} from '../functions/FunctionJSON';
import {GeneratorMemory} from '../functions/GeneratorMemory';
import {valueGeneratorFrom, type ValueInput} from '../functions/inputs';
import {ValueGenerator, ValueGeneratorFromJSON} from '../functions/ValueGenerator';
import {Quaternion, Vector3} from '../math';
import {Particle} from '../Particle';
import {readPart} from '../util/JSONUtil';
import {random} from '../util/random';
import {Behavior, BehaviorJSON} from './Behavior';
/** The JSON of a turn of the start direction: a {@link ChangeEmitDirection}. */
export interface ChangeEmitDirectionJSON extends BehaviorJSON {
    /** The angle to turn by, in radians. */
    angle: ValueGeneratorJSON;
}

/**
 * Turns each new particle's velocity away from its emit direction by `angle` (radians), about
 * a random axis perpendicular to it, keeping its speed. `angle` may be a constant or a
 * random range; it is rolled once per particle.
 */
export class ChangeEmitDirection implements Behavior {
    type = 'ChangeEmitDirection';
    /** How far each new particle's direction turns, in radians; rolled once per particle. */
    angle: ValueGenerator;
    /**
     * Scratch value.
     * @internal
     */
    _temp: Vector3 = new Vector3();
    /**
     * Scratch value.
     * @internal
     */
    _q: Quaternion = new Quaternion();
    /** Scratch for the angle generator's per-spawn sample; cleared before every spawn. */
    memory: GeneratorMemory = [];

    /**
     * @param angle - How far each new particle's direction turns, in radians: a number,
     *   `[min, max]` or a generator; rolled once per particle.
     */
    constructor(angle: ValueInput<ValueGenerator>) {
        this.angle = valueGeneratorFrom(angle, 'angle');
    }

    initialize(particle: Particle): void {
        const len = particle.velocity.length();
        if (len == 0) return;
        particle.velocity.normalize();
        if (particle.velocity.x === 0 && particle.velocity.y === 0) {
            this._temp.set(0, particle.velocity.z, 0);
        } else {
            this._temp.set(-particle.velocity.y, particle.velocity.x, 0);
        }
        this.memory.length = 0;
        this.angle.startGen(this.memory);
        this._q.setFromAxisAngle(this._temp.normalize(), this.angle.genValue(this.memory));
        this._temp.copy(particle.velocity);
        particle.velocity.applyQuaternion(this._q);
        this._q.setFromAxisAngle(this._temp, random() * Math.PI * 2);
        particle.velocity.applyQuaternion(this._q);
        particle.velocity.setLength(len);
    }

    update(particle: Particle, delta: number): void {}

    frameUpdate(delta: number): void {}

    toJSON(): ChangeEmitDirectionJSON {
        return {
            type: this.type,
            angle: this.angle.toJSON(),
        };
    }

    /**
     * Reads {@link ChangeEmitDirection.toJSON} output; a field the JSON leaves out takes its
     * default.
     */
    static fromJSON(json: ChangeEmitDirectionJSON): Behavior {
        return new ChangeEmitDirection(readPart(json, 'angle', ValueGeneratorFromJSON) as ValueGenerator);
    }

    clone(): Behavior {
        return new ChangeEmitDirection(this.angle.clone());
    }
    reset(): void {
        this.memory.length = 0;
    }
}
