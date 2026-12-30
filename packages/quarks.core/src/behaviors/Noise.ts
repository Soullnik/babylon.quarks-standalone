import {
    ConstantValue,
    FunctionValueGenerator,
    PiecewiseBezier,
    ValueGenerator,
    ValueGeneratorFromJSON,
} from '../functions';
import type {ValueGeneratorJSON} from '../functions/FunctionJSON';
import {valueGeneratorFrom, type ValueInput} from '../functions/inputs';
import {Quaternion, QuaternionView, Vector3} from '../math';
import {Particle} from '../Particle';
import {ParticleStore} from '../ParticleStore';
import {readPart} from '../util/JSONUtil';
import {randomInt} from '../util/MathUtil';
import SimplexNoise from '../util/SimplexNoise';
import {Behavior, BehaviorJSON} from './Behavior';
import {stepEndAge, stepEndLife} from './stepAge';

const GENERATOR_COUNT = 100;
const generators: Array<SimplexNoise | undefined> = new Array(GENERATOR_COUNT);
const tempV = new Vector3();
/**
 * The noise read for a particle: four slots of two values, a point of the field going in and the
 * value there coming out in the first, for the X, Y and Z offsets and the angle.
 */
const sampled = new Float64Array(8);

/** How far a mesh particle's noise turn goes per unit of noise, handed to `rotateByNoise` as `sampled` is. */
const turnScale = new Float64Array(1);

/**
 * The quaternion {@link Noise.turnByNoise} turns, copied in and out by the caller: one array of
 * one kind, as a store to an array that is sometimes of another kind can box the number.
 */
const quaternion = new Float64Array(4);

/** x, y, z and w of the quaternion that turns nothing. */
const IDENTITY = [0, 0, 0, 1];

/** Simplex generators are built on first use, so constructing a Noise behavior stays cheap. */
function getGenerator(index: number): SimplexNoise {
    let generator = generators[index];
    if (generator === undefined) {
        // Seeded by slot, so the same effect looks the same on every run.
        generator = new SimplexNoise(index);
        generators[index] = generator;
    }
    return generator;
}

/**
 * Per-particle noise state. Kept as a single object on the particle so the hot
 * update path performs one dynamic property lookup instead of one per field,
 * and so the object shape stays monomorphic.
 */
interface NoiseState {
    /** The behavior that keeps it. */
    owner: Noise;
    /** The state of another of the system's Noise behaviors, when it has several. */
    next: NoiseState | undefined;
    /**
     * The offset applied last step, x, y and z. Kept in arrays, as numbers written to a vector's
     * fields, at a site that has also seen a vector view, are boxed.
     */
    lastPos: Float64Array;
    lastRot: number;
    /** The quaternion turn applied last step, x, y, z and w; null for a particle that turns by an angle. */
    lastRotQ: Float64Array | null;
    generatorX: SimplexNoise;
    generatorY: SimplexNoise;
    generatorZ: SimplexNoise;
    generatorW: SimplexNoise;
}

interface NoisyParticle extends Particle {
    _noiseState?: NoiseState;
}

/** The JSON of a noise displacement: a {@link Noise}. */
export interface NoiseJSON extends BehaviorJSON {
    /** The noise frequency. */
    frequency: ValueGeneratorJSON;
    /** The noise strength. */
    power: ValueGeneratorJSON;
    /** How much the noise moves particles. */
    positionAmount?: ValueGeneratorJSON;
    /** How much the noise turns particles. */
    rotationAmount?: ValueGeneratorJSON;
    /** How fast the noise scrolls; 0 when absent. */
    scrollSpeed?: ValueGeneratorJSON;
    /** A curve the noise is remapped through. */
    remap?: ValueGeneratorJSON;
}

/**
 * Jitter particles with smooth noise over their life (Unity's Noise module).
 *
 * Each particle reads its own one-dimensional simplex curves at its age times
 * `frequency`; `power` scales what they return, `positionAmount` and
 * `rotationAmount` say how much of it goes into the position and the
 * rotation. The offset applied last step is removed before this step's is
 * added, so the noise rides on top of the other behaviors instead of
 * accumulating. A billboard's angle turns by W noise × π × amount; a mesh
 * particle turns by the same angle around an axis the X, Y and Z noise choose.
 * The generators are picked per particle from the random source, so a seeded
 * system (see the `Behavior` contract) replays the same noise. Applies in
 * every render mode.
 *
 * Each particle jitters on its own here; for a field that pushes nearby
 * particles alike, so the system swirls, use `TurbulenceField`.
 */
export class Noise implements Behavior {
    type = 'Noise';
    /** How fast the noise changes along a particle's age (Unity's Frequency). */
    frequency: FunctionValueGenerator | ValueGenerator;
    /** How strong the noise is (Unity's Strength). */
    power: FunctionValueGenerator | ValueGenerator;
    /** How much of the noise moves the position. */
    positionAmount: FunctionValueGenerator | ValueGenerator;
    /** How much of the noise turns the rotation. */
    rotationAmount: FunctionValueGenerator | ValueGenerator;
    /**
     * How fast the noise field moves past the particles (Unity's Scroll
     * Speed), in noise time per second; 0 leaves it still. Sampled once per
     * frame, so a curve is read at t = 0.
     */
    scrollSpeed: FunctionValueGenerator | ValueGenerator;
    /**
     * Seconds the behavior has run, which scrolls the field.
     * @internal
     */
    duration = 0;

    /**
     * All but `remap` take a number, `[min, max]` or a generator.
     *
     * @param frequency - How fast the noise changes along a particle's age (Unity's Frequency).
     * @param power - How strong the noise is (Unity's Strength).
     * @param positionAmount - How much of it moves the position; 1 by default.
     * @param rotationAmount - How much of it turns the rotation; 0 by default.
     * @param scrollSpeed - See the property.
     * @param remap - See the property.
     */
    constructor(
        frequency: ValueInput,
        power: ValueInput,
        positionAmount: ValueInput = 1,
        rotationAmount: ValueInput = 0,
        scrollSpeed: ValueInput = 0,
        /**
         * Reshapes the raw noise (Unity's Remap): the curve is read at the
         * noise value mapped from [-1, 1] to [0, 1], and what it returns is
         * used in its place. Unset, the noise is used as is.
         */
        public remap?: FunctionValueGenerator
    ) {
        this.frequency = valueGeneratorFrom(frequency, 'frequency');
        this.power = valueGeneratorFrom(power, 'power');
        this.positionAmount = valueGeneratorFrom(positionAmount, 'positionAmount');
        this.rotationAmount = valueGeneratorFrom(rotationAmount, 'rotationAmount');
        this.scrollSpeed = valueGeneratorFrom(scrollSpeed, 'scrollSpeed');
        this.scrollSpeed.startGen(this.scrollMemory);
    }

    /** Noise time the field has scrolled by so far. */
    private scrollOffset = 0;

    /**
     * How far the noise has scrolled, for a renderer that samples it itself.
     * @internal
     */
    get _scroll(): number {
        return this.scrollOffset;
    }

    /** How many noise fields a particle's generators are picked from. @internal */
    static readonly _GENERATORS = GENERATOR_COUNT;

    /** The permutation of the noise field numbered `index`. @internal */
    static _permutation(index: number): Uint8Array {
        return getGenerator(index)._permutation;
    }

    /**
     * Which Noise behaviors of `after`, the list a system has now, go on where one of `before`,
     * the list it had, left off, as pairs of the older and the newer: a new one that stands where
     * one that is gone did, counted among the Noise behaviors alone. Each is in one pair at most: one
     * that was listed twice goes on in the first of the two that take its places.
     * @internal
     */
    static _heirs(before: ReadonlyArray<Behavior>, after: ReadonlyArray<Behavior>): Array<[Noise, Noise]> {
        const isNoise = (behavior: Behavior): behavior is Noise => behavior instanceof Noise;
        const older = before.filter(isNoise);
        const newer = after.filter(isNoise);
        const pairs: Array<[Noise, Noise]> = [];
        for (let i = 0; i < older.length && i < newer.length; i++) {
            const paired = pairs.some(([gone, heir]) => gone === older[i] || heir === newer[i]);
            if (!paired && !newer.includes(older[i]) && !older.includes(newer[i])) {
                pairs.push([older[i], newer[i]]);
            }
        }
        return pairs;
    }

    /**
     * Has the particles of a system whose behaviors were `before` and are `after` go on with the
     * offsets the Noise behaviors no longer there had added to them, see {@link Noise._heirs}: a
     * behavior replaced by its copy goes on without a jump. The first `count` are alive; what the
     * others keep goes at their next birth, see {@link Noise._forget}.
     * @internal
     */
    static _handOver(
        before: ReadonlyArray<Behavior>,
        after: ReadonlyArray<Behavior>,
        particles: ReadonlyArray<Particle>,
        count: number
    ): void {
        if (!before.some((behavior) => behavior instanceof Noise && !after.includes(behavior))) {
            return;
        }
        const heirs = Noise._heirs(before, after);
        for (let i = 0; i < count; i++) {
            const particle = particles[i];
            for (const [older, newer] of heirs) {
                const state = older.stateOf(particle);
                // One born since the change has the newer's already; the older's is of a life before.
                if (state !== undefined && newer.stateOf(particle) === undefined) {
                    state.owner = newer;
                }
            }
        }
    }

    /**
     * Has `particle`, which is being born again under `behaviors`, drop what it kept in its last life
     * for a Noise that is not one of them: one put back later must not take that out of this life.
     * The others make theirs anew in {@link initialize}.
     * @internal
     */
    static _forget(particle: Particle, behaviors: ReadonlyArray<Behavior>): void {
        const noisy = particle as NoisyParticle;
        let last: NoiseState | undefined;
        for (let state = noisy._noiseState; state !== undefined; state = state.next) {
            if (behaviors.includes(state.owner)) {
                last = state;
            } else if (last === undefined) {
                noisy._noiseState = state.next;
            } else {
                last.next = state.next;
            }
        }
    }

    /** What this behavior keeps on `particle`, or undefined for one it has not initialized. */
    private stateOf(particle: Particle): NoiseState | undefined {
        let state = (particle as NoisyParticle)._noiseState;
        while (state !== undefined && state.owner !== this) {
            state = state.next;
        }
        return state;
    }

    /** Puts a new state after those of the other behaviors. */
    private static attach(particle: NoisyParticle, state: NoiseState): void {
        let last = particle._noiseState;
        if (last === undefined) {
            particle._noiseState = state;
            return;
        }
        while (last.next !== undefined) {
            last = last.next;
        }
        last.next = state;
    }

    private readonly scrollMemory: number[] = [];
    /** The table of a {@link remap} curve, set by {@link frameUpdate}; null to call the remap. */
    private remapTable: Float32Array | null = null;
    /** The remap {@link remapTable} was taken from, so a remap replaced since is not read through it. */
    private remapOf: FunctionValueGenerator | undefined = undefined;

    /**
     * Turns `sampled[2 * slot]` and `sampled[2 * slot + 1]`, a point of the noise field, into the
     * noise value `generator` gives there, through the remap when there is one, in
     * `sampled[2 * slot]`. Numbers go in and out through the array, not as arguments and a return
     * value: a number passed to or returned from a call the engine does not inline is boxed, and
     * this runs up to four times per particle per frame.
     */
    private sample(generator: SimplexNoise, memory: number[], slot: number): void {
        const at = slot * 2;
        generator.noise2DInPlace(sampled, at);
        const table = this.remapTable;
        if (table !== null && this.remap === this.remapOf) {
            // PiecewiseBezier.genValue on its table, inline.
            const t = (sampled[at] + 1) * 0.5;
            const last = table.length - 1;
            if (t <= 0) {
                sampled[at] = table[0];
            } else if (t >= 1) {
                sampled[at] = table[last];
            } else {
                const x = t * last;
                const index = x | 0;
                const value = table[index];
                sampled[at] = value + (table[index + 1] - value) * (x - index);
            }
            return;
        }
        const remap = this.remap;
        if (remap !== undefined) {
            sampled[at] = remap.genValue(memory, (sampled[at] + 1) * 0.5);
        }
    }

    /**
     * Sets every slot of `sampled` to the point the noise is read at for the time the caller put
     * in `sampled[1]`: one line of the field, the same for every generator. The time goes in
     * through the array for the reason {@link Noise.sample} gives.
     */
    private static pointAt(): void {
        const time = sampled[1];
        sampled[0] = sampled[2] = sampled[4] = sampled[6] = 0;
        sampled[3] = sampled[5] = sampled[7] = time;
    }

    /** {@link Noise.sample} of the X, Y and Z generators, into `sampled[0]`, `[2]` and `[4]`. */
    private sampleOffset(state: NoiseState, memory: number[]): void {
        this.sample(state.generatorX, memory, 0);
        this.sample(state.generatorY, memory, 1);
        this.sample(state.generatorZ, memory, 2);
    }

    initialize(particle: Particle): void {
        // Every per-particle generator gets its slot in the particle's memory: a random one (an
        // interval, two curves) is rolled here, new or recycled, before update reads it.
        const memory = particle.memory;
        this.frequency.startGen(memory);
        this.power.startGen(memory);
        this.positionAmount.startGen(memory);
        this.rotationAmount.startGen(memory);
        this.remap?.startGen(memory);
        // Only a particle with a quaternion turns by a quaternion; one with an angle, or with no
        // rotation at all as a trail's, takes the angle path, which writes nothing it lacks.
        const turnsByAngle = !(particle.rotation instanceof Quaternion);
        const state = this.stateOf(particle);
        if (state === undefined) {
            Noise.attach(particle, {
                owner: this,
                next: undefined,
                lastPos: new Float64Array(3),
                lastRot: 0,
                lastRotQ: turnsByAngle ? null : Noise.identityTurn(),
                generatorX: getGenerator(randomInt(0, GENERATOR_COUNT)),
                generatorY: getGenerator(randomInt(0, GENERATOR_COUNT)),
                generatorZ: getGenerator(randomInt(0, GENERATOR_COUNT)),
                generatorW: getGenerator(randomInt(0, GENERATOR_COUNT)),
            });
            return;
        }
        // Recycled particle: reset the accumulated offsets and re-roll generators.
        state.lastPos.fill(0);
        state.lastRot = 0;
        if (turnsByAngle) {
            state.lastRotQ = null;
        } else if (state.lastRotQ === null) {
            state.lastRotQ = Noise.identityTurn();
        } else {
            state.lastRotQ.set(IDENTITY);
        }
        state.generatorX = getGenerator(randomInt(0, GENERATOR_COUNT));
        state.generatorY = getGenerator(randomInt(0, GENERATOR_COUNT));
        state.generatorZ = getGenerator(randomInt(0, GENERATOR_COUNT));
        state.generatorW = getGenerator(randomInt(0, GENERATOR_COUNT));
    }

    /**
     * Values of the generators that are constants, cached by {@link frameUpdate};
     * NaN where the generator has to be evaluated per particle.
     */
    private _frequency = NaN;
    private _power = NaN;
    private _positionAmount = NaN;
    private _rotationAmount = NaN;

    /** A turn that turns nothing, for {@link NoiseState.lastRotQ}. */
    private static identityTurn(): Float64Array {
        return Float64Array.from(IDENTITY);
    }

    private static constantOf(generator: FunctionValueGenerator | ValueGenerator): number {
        return generator instanceof ConstantValue ? generator.value : NaN;
    }

    /**
     * Replaces the noise turn applied last step with this step's, on the
     * quaternion the caller put in `quaternion`: an axis-angle turn whose axis comes from the
     * X, Y and Z generators and whose angle, as for a billboard's angle, is the
     * W generator's value times π times the amount, so `rotationAmount` sets
     * how far a mesh particle wobbles. The caller sets the point, with
     * {@link Noise.pointAt}, and the angle per unit of noise, π times the
     * amount, in `turnScale`. Written out on the values rather than through
     * Quaternion methods: a quaternion view's components are accessors, and a
     * number passed to one the engine does not inline is boxed.
     */
    private turnByNoise(state: NoiseState, memory: number[]): void {
        // Kept in an array, as numbers written to an object's fields can be boxed.
        const last = state.lastRotQ as Float64Array;
        // q × last⁻¹ undoes last step's turn; a unit quaternion's inverse is its conjugate.
        const lx = -last[0];
        const ly = -last[1];
        const lz = -last[2];
        const lw = last[3];
        const ax = quaternion[0];
        const ay = quaternion[1];
        const az = quaternion[2];
        const aw = quaternion[3];
        const bx = ax * lw + aw * lx + ay * lz - az * ly;
        const by = ay * lw + aw * ly + az * lx - ax * lz;
        const bz = az * lw + aw * lz + ax * ly - ay * lx;
        const bw = aw * lw - ax * lx - ay * ly - az * lz;

        this.sampleOffset(state, memory);
        const x = sampled[0];
        const y = sampled[2];
        const z = sampled[4];
        const length = Math.sqrt(x * x + y * y + z * z);
        let tx = 0;
        let ty = 0;
        let tz = 0;
        let tw = 1;
        if (length > 0) {
            this.sample(state.generatorW, memory, 3);
            // setFromAxisAngle with the axis normalised.
            const half = sampled[6] * turnScale[0] * 0.5;
            const scale = Math.sin(half) / length;
            tx = x * scale;
            ty = y * scale;
            tz = z * scale;
            tw = Math.cos(half);
        }
        quaternion[0] = bx * tw + bw * tx + by * tz - bz * ty;
        quaternion[1] = by * tw + bw * ty + bz * tx - bx * tz;
        quaternion[2] = bz * tw + bw * tz + bx * ty - by * tx;
        quaternion[3] = bw * tw - bx * tx - by * ty - bz * tz;
        last[0] = tx;
        last[1] = ty;
        last[2] = tz;
        last[3] = tw;
    }

    /** {@link Noise.turnByNoise} on a particle's quaternion. */
    private rotateByNoise(rotation: Quaternion, state: NoiseState, memory: number[]): void {
        quaternion[0] = rotation._x;
        quaternion[1] = rotation._y;
        quaternion[2] = rotation._z;
        quaternion[3] = rotation._w;
        this.turnByNoise(state, memory);
        rotation.set(quaternion[0], quaternion[1], quaternion[2], quaternion[3]);
    }

    update(particle: Particle, delta: number): void {
        const state = this.stateOf(particle);
        if (state === undefined) {
            return;
        }
        const memory = particle.memory;
        const t = stepEndLife(particle, delta);
        const cf = this._frequency;
        const frequency = cf === cf ? cf : this.frequency.genValue(memory, t);
        const cp = this._power;
        const power = cp === cp ? cp : this.power.genValue(memory, t);
        const cpa = this._positionAmount;
        const positionAmount = cpa === cpa ? cpa : this.positionAmount.genValue(memory, t);
        const cra = this._rotationAmount;
        const rotationAmount = cra === cra ? cra : this.rotationAmount.genValue(memory, t);
        const noiseTime = stepEndAge(particle, delta) * frequency + this.scrollOffset;

        if (positionAmount > 0) {
            const amount = power * positionAmount;
            const lastPos = state.lastPos;
            tempV.set(lastPos[0], lastPos[1], lastPos[2]);
            particle.position.sub(tempV);
            sampled[1] = noiseTime;
            Noise.pointAt();
            this.sampleOffset(state, memory);
            tempV.set(sampled[0] * amount, sampled[2] * amount, sampled[4] * amount);
            particle.position.add(tempV);
            lastPos[0] = tempV.x;
            lastPos[1] = tempV.y;
            lastPos[2] = tempV.z;
        }

        if (rotationAmount > 0) {
            const amount = power * rotationAmount;
            if (typeof particle.rotation === 'number') {
                sampled[1] = noiseTime;
                Noise.pointAt();
                this.sample(state.generatorW, memory, 3);
                const noise = sampled[6] * Math.PI * amount;
                particle.rotation = particle.rotation - state.lastRot + noise;
                state.lastRot = noise;
            } else if (state.lastRotQ !== null) {
                sampled[1] = noiseTime;
                Noise.pointAt();
                turnScale[0] = Math.PI * amount;
                this.rotateByNoise(particle.rotation as Quaternion, state, memory);
            }
        }
    }

    updateAll(particles: Array<Particle>, count: number, delta: number): void {
        const store = count > 0 ? (particles[0] as Particle & {store?: ParticleStore}).store : undefined;
        if (store === undefined) {
            for (let i = 0; i < count; i++) {
                const particle = particles[i];
                if (particle.age < particle.life) {
                    this.update(particle, delta);
                }
            }
            return;
        }
        // Each particle still carries its own noise state and simplex
        // generators, but position and angle go through the store's columns
        // rather than the particle's vector views.
        const positions = store.position;
        const rotations = store.rotation;
        const scalars = store.scalars;
        const stride = ParticleStore.SCALAR_STRIDE;
        const cf = this._frequency;
        const cp = this._power;
        const cpa = this._positionAmount;
        const cra = this._rotationAmount;
        for (let i = 0, o3 = 0, s = 0; i < count; i++, o3 += 3, s += stride) {
            const age = scalars[s];
            const life = scalars[s + 1];
            if (age >= life) {
                continue;
            }
            const particle = particles[i];
            const state = this.stateOf(particle);
            if (state === undefined) {
                continue;
            }
            const memory = particle.memory;
            // The age the step ends at, as stepEndAge reads it.
            const drawn = age + delta < life ? age + delta : life;
            const t = drawn / life;
            const frequency = cf === cf ? cf : this.frequency.genValue(memory, t);
            const power = cp === cp ? cp : this.power.genValue(memory, t);
            const positionAmount = cpa === cpa ? cpa : this.positionAmount.genValue(memory, t);
            const rotationAmount = cra === cra ? cra : this.rotationAmount.genValue(memory, t);
            const noiseTime = drawn * frequency + this.scrollOffset;

            if (positionAmount > 0) {
                const amount = power * positionAmount;
                const lastPos = state.lastPos;
                sampled[1] = noiseTime;
                Noise.pointAt();
                this.sampleOffset(state, memory);
                const nx = sampled[0] * amount;
                const ny = sampled[2] * amount;
                const nz = sampled[4] * amount;
                // Rounded between the two steps as the vector view path is.
                positions[o3] = Math.fround(positions[o3] - lastPos[0]) + nx;
                positions[o3 + 1] = Math.fround(positions[o3 + 1] - lastPos[1]) + ny;
                positions[o3 + 2] = Math.fround(positions[o3 + 2] - lastPos[2]) + nz;
                lastPos[0] = nx;
                lastPos[1] = ny;
                lastPos[2] = nz;
            }

            if (rotationAmount > 0) {
                const amount = power * rotationAmount;
                // A particle that turns by an angle has no quaternion to carry; asked through
                // `rotation`, whose angle-or-quaternion answer is boxed, on every particle.
                if (state.lastRotQ === null) {
                    sampled[1] = noiseTime;
                    Noise.pointAt();
                    this.sample(state.generatorW, memory, 3);
                    const noise = sampled[6] * Math.PI * amount;
                    rotations[i] = rotations[i] - state.lastRot + noise;
                    state.lastRot = noise;
                } else {
                    sampled[1] = noiseTime;
                    Noise.pointAt();
                    turnScale[0] = Math.PI * amount;
                    const rotation = particle.rotation;
                    if (rotation instanceof QuaternionView) {
                        // Through the view's row, read as values: its components are accessors.
                        const q = rotation.data;
                        const o = rotation.offset;
                        quaternion[0] = q[o];
                        quaternion[1] = q[o + 1];
                        quaternion[2] = q[o + 2];
                        quaternion[3] = q[o + 3];
                        this.turnByNoise(state, memory);
                        q[o] = quaternion[0];
                        q[o + 1] = quaternion[1];
                        q[o + 2] = quaternion[2];
                        q[o + 3] = quaternion[3];
                    } else if (rotation instanceof Quaternion) {
                        this.rotateByNoise(rotation, state, memory);
                    }
                }
            }
        }
    }

    toJSON(): NoiseJSON {
        return {
            type: this.type,
            frequency: this.frequency.toJSON(),
            power: this.power.toJSON(),
            positionAmount: this.positionAmount.toJSON(),
            rotationAmount: this.rotationAmount.toJSON(),
            scrollSpeed: this.scrollSpeed.toJSON(),
            ...(this.remap !== undefined ? {remap: this.remap.toJSON()} : {}),
        };
    }

    /** Sets its clock back, for steps that lead up to now. @internal */
    _rewind(seconds: number): void {
        this.duration -= seconds;
        this.scrollOffset -= this.scrollSpeed.genValue(this.scrollMemory, 0) * seconds;
    }

    frameUpdate(delta: number): void {
        this.duration += delta;
        this.scrollOffset += this.scrollSpeed.genValue(this.scrollMemory, 0) * delta;
        this._frequency = Noise.constantOf(this.frequency);
        this._power = Noise.constantOf(this.power);
        this._positionAmount = Noise.constantOf(this.positionAmount);
        this._rotationAmount = Noise.constantOf(this.rotationAmount);
        // A remap curve read from its table is a few loads, inline in the sampler; any other
        // remap is called, and its number comes back boxed, per sample.
        const remap = this.remap;
        remap?.refreshTable?.();
        this.remapTable = remap instanceof PiecewiseBezier ? remap.sampledTable() : null;
        this.remapOf = remap;
    }

    /** Reads {@link Noise.toJSON} output; a field the JSON leaves out takes its default. */
    static fromJSON(json: NoiseJSON): Behavior {
        return new Noise(
            readPart(json, 'frequency', ValueGeneratorFromJSON),
            readPart(json, 'power', ValueGeneratorFromJSON),
            // Files written before the amounts existed take the constructor's.
            json.positionAmount ? readPart(json, 'positionAmount', ValueGeneratorFromJSON) : undefined,
            json.rotationAmount ? readPart(json, 'rotationAmount', ValueGeneratorFromJSON) : undefined,
            json.scrollSpeed ? readPart(json, 'scrollSpeed', ValueGeneratorFromJSON) : new ConstantValue(0),
            json.remap ? (readPart(json, 'remap', ValueGeneratorFromJSON) as FunctionValueGenerator) : undefined
        );
    }

    clone(): Behavior {
        return new Noise(
            this.frequency.clone(),
            this.power.clone(),
            this.positionAmount.clone(),
            this.rotationAmount.clone(),
            this.scrollSpeed.clone(),
            this.remap?.clone() as FunctionValueGenerator | undefined
        );
    }

    reset(): void {
        this.scrollOffset = 0;
    }
}
