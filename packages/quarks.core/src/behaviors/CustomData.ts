import {ConstantValue} from '../functions/ConstantValue';
import type {ValueGeneratorJSON} from '../functions/FunctionJSON';
import {valueGeneratorFrom, type ValueInput} from '../functions/inputs';
import {FunctionValueGenerator, ValueGenerator, ValueGeneratorFromJSON} from '../functions/ValueGenerator';
import {Vector4} from '../math';
import {Particle} from '../Particle';
import {ParticleStore} from '../ParticleStore';
import {readPart} from '../util/JSONUtil';
import {Behavior, BehaviorJSON} from './Behavior';
import {stepEndLife} from './stepAge';

/** One component of a custom data stream: a constant, a random between two, a curve over life or a random between two curves. */
export type CustomDataGenerator = ValueGenerator | FunctionValueGenerator;

/**
 * One custom data stream as a {@link CustomData} behavior fills it: a generator for each component
 * it sets. A component left out reads 0.
 */
export interface CustomDataStream {
    /** The stream's x. */
    x?: CustomDataGenerator;
    /** The stream's y. */
    y?: CustomDataGenerator;
    /** The stream's z. */
    z?: CustomDataGenerator;
    /** The stream's w. */
    w?: CustomDataGenerator;
}

/**
 * The settings of a {@link CustomData}: the streams it fills. A stream left out is not written. A
 * component is a number, `[min, max]` or a generator.
 */
export interface CustomDataSettings {
    /** What fills `particle.customData1`, Unity's `Custom1`. */
    custom1?: {[C in keyof CustomDataStream]?: ValueInput};
    /** What fills `particle.customData2`, Unity's `Custom2`. */
    custom2?: {[C in keyof CustomDataStream]?: ValueInput};
}

/** A {@link CustomDataStream} in JSON: each component's generator, or a number for a constant. */
export type CustomDataStreamJSON = {[C in keyof CustomDataStream]?: ValueGeneratorJSON | number};

/** The JSON of a {@link CustomData}. */
export interface CustomDataJSON extends BehaviorJSON {
    /** See {@link CustomDataSettings.custom1}. */
    custom1?: CustomDataStreamJSON;
    /** See {@link CustomDataSettings.custom2}. */
    custom2?: CustomDataStreamJSON;
}

const COMPONENTS = ['x', 'y', 'z', 'w'] as const;

/** A particle whose state lives in a {@link ParticleStore} row, as the stock particles' does. */
interface StoredParticle {
    readonly store?: ParticleStore;
    readonly storeIndex?: number;
}

/** `stream` with a generator in every component it sets; itself when it has those already. */
function streamFrom(stream: CustomDataSettings['custom1'], name: string): CustomDataStream | undefined {
    let read = stream as CustomDataStream | undefined;
    for (const c of COMPONENTS) {
        const input = stream?.[c];
        if (input === undefined || input === null) continue;
        const generator = valueGeneratorFrom(input, `${name}.${c}`);
        if (generator !== input) {
            // A copy, so the caller's object keeps what they wrote.
            if (read === stream) read = {...read};
            read![c] = generator;
        }
    }
    return read;
}

function streamToJSON(stream: CustomDataStream | undefined): CustomDataStreamJSON | undefined {
    if (!stream) return undefined;
    const json: CustomDataStreamJSON = {};
    let any = false;
    for (const c of COMPONENTS) {
        const generator = stream[c];
        if (generator) {
            json[c] = generator.toJSON() as ValueGeneratorJSON;
            any = true;
        }
    }
    return any ? json : undefined;
}

function streamFromJSON(json: CustomDataStreamJSON | undefined): CustomDataStream | undefined {
    if (!json || typeof json !== 'object') return undefined;
    const stream: CustomDataStream = {};
    for (const c of COMPONENTS) {
        const value = json[c];
        if (typeof value === 'number') {
            stream[c] = new ConstantValue(value);
        } else if (value !== undefined && value !== null) {
            stream[c] = readPart(json, c, () => ValueGeneratorFromJSON(value));
        }
    }
    return stream;
}

function cloneStream(stream: CustomDataStream | undefined): CustomDataStream | undefined {
    if (!stream) return undefined;
    const copy: CustomDataStream = {};
    for (const c of COMPONENTS) {
        const generator = stream[c];
        if (generator) copy[c] = generator.clone() as CustomDataGenerator;
    }
    return copy;
}

/**
 * Fills a particle's custom data streams (`particle.customData1` and `customData2`) over its life:
 * Unity's Custom Data module in its Vector mode. Each component is a constant, a random between two
 * constants drawn once per particle, a curve over the particle's life, or a random between two
 * curves, read at the age the step ends at like the other over-life curves.
 *
 * The values do nothing by themselves: a material reads them where it binds a layer's parameter to
 * a component (babylon.quarks' surface layer `bind`), as Unity's custom vertex streams feed a
 * shader and Unreal's Dynamic Parameter feeds a material. A component left out reads 0, and so
 * does a stream the behavior does not fill.
 */
export class CustomData implements Behavior {
    type = 'CustomData';

    /** See {@link CustomDataSettings.custom1}. Assign a new object to change it. */
    custom1?: CustomDataStream;
    /** See {@link CustomDataSettings.custom2}. Assign a new object to change it. */
    custom2?: CustomDataStream;

    constructor(settings: CustomDataSettings = {}) {
        this.custom1 = streamFrom(settings.custom1, 'custom1');
        this.custom2 = streamFrom(settings.custom2, 'custom2');
    }

    // Each stream's generators in component order, read off the streams once per frame (and at a
    // spawn) into arrays kept for the purpose, so the per-particle update allocates nothing.
    private readonly generators1: Array<CustomDataGenerator | undefined> = [undefined, undefined, undefined, undefined];
    private readonly generators2: Array<CustomDataGenerator | undefined> = [undefined, undefined, undefined, undefined];
    private fills1 = false;
    private fills2 = false;

    private refresh(): void {
        this.fills1 = CustomData.readStream(this.custom1, this.generators1);
        this.fills2 = CustomData.readStream(this.custom2, this.generators2);
    }

    private static readStream(
        stream: CustomDataStream | undefined,
        out: Array<CustomDataGenerator | undefined>
    ): boolean {
        out[0] = stream?.x;
        out[1] = stream?.y;
        out[2] = stream?.z;
        out[3] = stream?.w;
        return out[0] !== undefined || out[1] !== undefined || out[2] !== undefined || out[3] !== undefined;
    }

    initialize(particle: Particle): void {
        this.refresh();
        if (this.fills1) this.startStream(particle, this.generators1, particle.customData1);
        if (this.fills2) this.startStream(particle, this.generators2, particle.customData2);
    }

    update(particle: Particle, delta: number): void {
        const t = stepEndLife(particle, delta);
        if (this.fills1) CustomData.write(particle, this.generators1, particle.customData1, t);
        if (this.fills2) CustomData.write(particle, this.generators2, particle.customData2, t);
    }

    updateAll(particles: Array<Particle>, count: number, delta: number): void {
        if (this.fills1) CustomData.writeStream(particles, count, delta, this.generators1, 0);
        if (this.fills2) CustomData.writeStream(particles, count, delta, this.generators2, 4);
    }

    /**
     * Writes one stream (`offset` 0: custom1, 4: custom2) of every live particle straight to the
     * store's column. A system normally runs the fused pass instead (BehaviorFusion), which reads
     * a curve's table inline; this loop is what runs where that pass cannot be built.
     */
    private static writeStream(
        particles: Array<Particle>,
        count: number,
        delta: number,
        generators: Array<CustomDataGenerator | undefined>,
        offset: number
    ): void {
        const stride = ParticleStore.CUSTOM_DATA_STRIDE;
        const x = generators[0] as FunctionValueGenerator | undefined;
        const y = generators[1] as FunctionValueGenerator | undefined;
        const z = generators[2] as FunctionValueGenerator | undefined;
        const w = generators[3] as FunctionValueGenerator | undefined;
        for (let i = 0; i < count; i++) {
            const particle = particles[i];
            if (particle.age >= particle.life) {
                continue;
            }
            const memory = particle.memory;
            const t = stepEndLife(particle, delta);
            const vx = x !== undefined ? x.genValue(memory, t) : 0;
            const vy = y !== undefined ? y.genValue(memory, t) : 0;
            const vz = z !== undefined ? z.genValue(memory, t) : 0;
            const vw = w !== undefined ? w.genValue(memory, t) : 0;
            const store = (particle as StoredParticle).store;
            if (store !== undefined) {
                if (store.customData.length === 0) store.keepCustomData();
                const data = store.customData;
                const row = (particle as StoredParticle).storeIndex! * stride + offset;
                data[row] = vx;
                data[row + 1] = vy;
                data[row + 2] = vz;
                data[row + 3] = vw;
            } else {
                const stream = offset === 0 ? particle.customData1 : particle.customData2;
                if (stream !== undefined) {
                    stream.x = vx;
                    stream.y = vy;
                    stream.z = vz;
                    stream.w = vw;
                }
            }
        }
    }

    /** Rolls the stream's random draws, and writes its values at birth, so the first step starts from them. */
    private startStream(
        particle: Particle,
        generators: Array<CustomDataGenerator | undefined>,
        out: Vector4 | undefined
    ): void {
        for (const generator of generators) {
            generator?.startGen(particle.memory);
        }
        CustomData.write(particle, generators, out, 0);
    }

    private static write(
        particle: Particle,
        generators: Array<CustomDataGenerator | undefined>,
        out: Vector4 | undefined,
        t: number
    ): void {
        if (out === undefined) {
            return;
        }
        const memory = particle.memory;
        const x = generators[0];
        const y = generators[1];
        const z = generators[2];
        const w = generators[3];
        out.x = x !== undefined ? (x as FunctionValueGenerator).genValue(memory, t) : 0;
        out.y = y !== undefined ? (y as FunctionValueGenerator).genValue(memory, t) : 0;
        out.z = z !== undefined ? (z as FunctionValueGenerator).genValue(memory, t) : 0;
        out.w = w !== undefined ? (w as FunctionValueGenerator).genValue(memory, t) : 0;
    }

    frameUpdate(delta: number): void {
        this.refresh();
        for (let i = 0; i < 4; i++) {
            (this.generators1[i] as FunctionValueGenerator | undefined)?.refreshTable?.();
            (this.generators2[i] as FunctionValueGenerator | undefined)?.refreshTable?.();
        }
    }

    toJSON(): CustomDataJSON {
        const json: CustomDataJSON = {type: this.type};
        const custom1 = streamToJSON(this.custom1);
        const custom2 = streamToJSON(this.custom2);
        if (custom1) json.custom1 = custom1;
        if (custom2) json.custom2 = custom2;
        return json;
    }

    /**
     * Reads {@link CustomData.toJSON} output; a component may also be a bare number, a constant. A
     * stream or component the JSON leaves out is not filled.
     */
    static fromJSON(json: CustomDataJSON): Behavior {
        return new CustomData({
            custom1: readPart(json, 'custom1', streamFromJSON),
            custom2: readPart(json, 'custom2', streamFromJSON),
        });
    }

    clone(): Behavior {
        return new CustomData({custom1: cloneStream(this.custom1), custom2: cloneStream(this.custom2)});
    }

    reset(): void {}
}
