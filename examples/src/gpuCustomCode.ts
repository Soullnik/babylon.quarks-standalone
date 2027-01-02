/**
 * Behaviors, emitter shapes and value generators of an author's own, each with its work written in
 * WGSL next to the JavaScript, as docs/EXTENDING.md describes. `gpuParityCases.ts` compares the two
 * and `shaderValidate.ts` compiles the WGSL.
 */
import {
    type Behavior,
    type BehaviorWGSL,
    type ColorGenerator,
    ConstantColor,
    ConstantValue,
    type EmitterShape,
    type EmitterShapeWGSL,
    type FunctionColorGenerator,
    type FunctionValueGenerator,
    type GeneratorMemory,
    type GeneratorWGSL,
    type Particle,
    random,
    type ShapeTransform,
    type ValueGenerator,
    type Vector3Like,
} from 'babylon.quarks';

export type AnyValue = FunctionValueGenerator | ValueGenerator;
export type AnyColor = FunctionColorGenerator | ColorGenerator;
/** The vector colours are in, whose class the library keeps to itself. */
type Rgba = Particle['color'];

/** What the behaviors here have no use for; none of them is saved. */
abstract class Custom implements Behavior {
    abstract type: string;
    initialize(_particle: Particle): void {}
    abstract update(particle: Particle, delta: number): void;
    frameUpdate(_delta: number): void {}
    toJSON() {
        return {type: this.type};
    }
    abstract clone(): Behavior;
    reset(): void {}
}

/** Slows particles down in proportion to their speed. */
export class Drag extends Custom {
    static readonly wgsl: BehaviorWGSL<Drag> = {
        inputs: {drag: {type: 'f32', value: (behavior) => behavior.drag}},
        update: 'particle.velocity *= max(0.0, 1.0 - input.drag * delta);',
    };
    type = 'Drag';
    constructor(public drag = 1) {
        super();
    }
    update(particle: Particle, delta: number): void {
        particle.velocity.multiplyScalar(Math.max(0, 1 - this.drag * delta));
    }
    clone(): Behavior {
        return new Drag(this.drag);
    }
}

/** Speeds particles up along y over their life, by a generator, and where it is tinted green. */
export class Updraft extends Custom {
    static readonly wgsl: BehaviorWGSL<Updraft> = {
        inputs: {
            strength: {type: 'value', value: (behavior) => behavior.strength},
            tint: {type: 'color', value: (behavior) => behavior.tint},
        },
        update: `let t = particle.age / particle.life;
            particle.velocity.y += input.strength(t) * input.tint(t).g * delta;`,
    };
    type = 'Updraft';
    private rgba?: Rgba;
    constructor(
        public strength: AnyValue,
        public tint: AnyColor = new ConstantColor({r: 1, g: 1, b: 1, a: 1})
    ) {
        super();
    }
    initialize({memory}: Particle): void {
        this.strength.startGen(memory);
        this.tint.startGen(memory);
    }
    update(particle: Particle, delta: number): void {
        const t = particle.age / particle.life;
        this.rgba ??= particle.color.clone();
        const green = this.tint.genColor(particle.memory, this.rgba, t).y;
        particle.velocity.y += this.strength.genValue(particle.memory, t) * green * delta;
    }
    clone(): Behavior {
        return new Updraft(this.strength.clone(), this.tint.clone());
    }
}

/** Sends each particle round a circle from the side it was born on, and leaves the late ones to fly on. */
export class Whirl extends Custom {
    static readonly wgsl: BehaviorWGSL<Whirl> = {
        inputs: {
            time: {type: 'f32', value: (behavior) => behavior.time},
            lift: {type: 'vec3f', value: (behavior) => behavior.lift},
        },
        memory: {heading: 'f32', born: 'vec3f'},
        functions: 'fn onCircle(angle: f32) -> vec3f { return vec3f(cos(angle), sin(angle), 0.0); }',
        // The `;` and the { of a comment are no one's.
        initialize: `memory.heading = atan2(particle.position.y, particle.position.x);
            memory.born = particle.position; // where the shape put it; before { the lift }
            particle.position += input.lift;`,
        update: `if (particle.age > 0.5) { return; }
            memory.heading += 3.0 * delta;
            particle.velocity = onCircle(memory.heading + input.time) * 2.0 + memory.born;`,
    };
    type = 'Whirl';
    private time = 0;
    /** Where a particle's memory has the heading, with the place it was born at after it. */
    private slot = 0;
    constructor(public lift: Vector3Like = {x: 0, y: 0.5, z: 1}) {
        super();
    }
    initialize({position, memory}: Particle): void {
        this.slot = memory.length;
        memory.push(Math.atan2(position.y, position.x), position.x, position.y, position.z);
        position.x += this.lift.x;
        position.y += this.lift.y;
        position.z += this.lift.z;
    }
    frameUpdate(delta: number): void {
        this.time += delta;
    }
    update({age, velocity, memory}: Particle, delta: number): void {
        if (age > 0.5) {
            return;
        }
        const [heading, x, y, z] = memory.slice(this.slot) as number[];
        memory[this.slot] = heading + 3 * delta;
        const angle = heading + 3 * delta + this.time;
        velocity.set(Math.cos(angle) * 2 + x, Math.sin(angle) * 2 + y, z);
    }
    clone(): Behavior {
        return new Whirl(this.lift);
    }
    reset(): void {
        this.time = 0;
    }
}

/** Makes particles larger by a factor a second and fades them to a colour. */
export class Swell extends Custom {
    static readonly wgsl: BehaviorWGSL<Swell> = {
        inputs: {
            growth: {type: 'vec3f', value: (behavior) => behavior.growth},
            to: {type: 'vec4f', value: (behavior) => behavior.to},
        },
        update: `particle.size *= 1.0 + input.growth * delta;
            particle.color = mix(particle.color, input.to, delta);`,
    };
    type = 'Swell';
    constructor(
        public growth: Vector3Like = {x: 2, y: 0.5, z: -1},
        public to = {r: 0.2, g: 0.4, b: 1, a: 0.5}
    ) {
        super();
    }
    update({size, color}: Particle, delta: number): void {
        size.x *= 1 + this.growth.x * delta;
        size.y *= 1 + this.growth.y * delta;
        size.z *= 1 + this.growth.z * delta;
        color.r += (this.to.r - color.r) * delta;
        color.g += (this.to.g - color.g) * delta;
        color.b += (this.to.b - color.b) * delta;
        color.a += (this.to.a - color.a) * delta;
    }
    clone(): Behavior {
        return new Swell(this.growth, this.to);
    }
}

/** Ends the particles that fall below a height. */
export class Floor extends Custom {
    static readonly wgsl: BehaviorWGSL<Floor> = {
        inputs: {height: {type: 'f32', value: (behavior) => behavior.height}},
        update: 'if (particle.position.y < input.height) { particle.alive = false; }',
    };
    type = 'Floor';
    constructor(public height = 0) {
        super();
    }
    update(particle: Particle): void {
        if (particle.position.y < this.height) {
            particle.age = particle.life;
        }
    }
    clone(): Behavior {
        return new Floor(this.height);
    }
}

/** Starts particles with a size and a push of their own, and knocks them about at random. */
export class Jitter extends Custom {
    static readonly wgsl: BehaviorWGSL<Jitter> = {
        inputs: {amount: {type: 'f32', value: (behavior) => behavior.amount}},
        functions: 'fn anyWay() -> vec3f { return vec3f(random(), random(), random()) - 0.5; }',
        initialize: 'particle.size *= 1.0 + random(); particle.velocity += anyWay() * input.amount;',
        update: 'particle.velocity += anyWay() * input.amount * delta;',
    };
    type = 'Jitter';
    constructor(public amount = 4) {
        super();
    }
    private push(velocity: Particle['velocity'], by: number): void {
        velocity.x += (random() - 0.5) * by;
        velocity.y += (random() - 0.5) * by;
        velocity.z += (random() - 0.5) * by;
    }
    initialize({size, velocity}: Particle): void {
        size.multiplyScalar(1 + random());
        this.push(velocity, this.amount);
    }
    update({velocity}: Particle, delta: number): void {
        this.push(velocity, this.amount * delta);
    }
    clone(): Behavior {
        return new Jitter(this.amount);
    }
}

/** Starts every particle at one place, and sends it one way. */
export class Nozzle implements EmitterShape {
    static readonly wgsl: EmitterShapeWGSL<Nozzle> = {
        inputs: {
            place: {type: 'vec3f', value: (shape) => shape.place},
            way: {type: 'vec3f', value: (shape) => shape.way},
            push: {type: 'value', value: (shape) => shape.push},
        },
        functions: 'fn sent(way: vec3f, speed: f32) -> vec3f { return way * speed; }',
        initialize: `particle.position = input.place;
            if (particle.startSpeed == 0.0) { return; }
            let speed = particle.startSpeed;
            particle.velocity = sent(input.way, speed * input.push(0.5));`,
    };
    type = 'nozzle';
    place: Vector3Like = {x: 0.5, y: 1, z: -2};
    way: Vector3Like = {x: 0.6, y: 0, z: 0.8};
    constructor(
        public transform?: ShapeTransform,
        public push: AnyValue = new ConstantValue(1)
    ) {}
    initialize(particle: Particle): void {
        const {place, way} = this;
        const memory: GeneratorMemory = [];
        this.push.startGen(memory);
        particle.position.set(place.x, place.y, place.z);
        particle.velocity
            .set(way.x, way.y, way.z)
            .multiplyScalar(particle.startSpeed * this.push.genValue(memory, 0.5));
        this.transform?.apply(particle);
    }
    update(): void {}
    toJSON() {
        return {type: this.type};
    }
    clone(): EmitterShape {
        return new Nozzle(this.transform, this.push);
    }
}

/** Starts particles at random on a strip, heading up. */
export class Strip implements EmitterShape {
    static readonly wgsl: EmitterShapeWGSL<Strip> = {
        inputs: {size: {type: 'vec2f', value: (shape) => shape.size}},
        initialize: `particle.position = vec3f((vec2f(random(), random()) - 0.5) * input.size, 0.0);
            particle.velocity = vec3f(0.0, particle.startSpeed, 0.0);`,
    };
    type = 'strip';
    size = {x: 4, y: 1};
    constructor(public transform?: ShapeTransform) {}
    initialize(particle: Particle): void {
        particle.position.set((random() - 0.5) * this.size.x, (random() - 0.5) * this.size.y, 0);
        particle.velocity.set(0, particle.startSpeed, 0);
        this.transform?.apply(particle);
    }
    update(): void {}
    toJSON() {
        return {type: this.type};
    }
    clone(): EmitterShape {
        return new Strip(this.transform);
    }
}

/** Goes from a number to what another generator gives and back. */
export class Pulse implements FunctionValueGenerator {
    static readonly wgsl: GeneratorWGSL<Pulse> = {
        inputs: {
            low: {type: 'f32', value: (pulse) => pulse.low},
            high: {type: 'value', value: (pulse) => pulse.high},
        },
        functions: 'fn squared(x: f32) -> f32 { return x * x; }',
        value: 'return mix(input.low, input.high(t), squared(sin(t * 3.0)));',
    };
    type = 'function' as const;
    constructor(
        public low: number,
        public high: AnyValue
    ) {}
    startGen(memory: GeneratorMemory): void {
        this.high.startGen(memory);
    }
    genValue(memory: GeneratorMemory, t = 0): number {
        return this.low + (this.high.genValue(memory, t) - this.low) * Math.sin(t * 3) ** 2;
    }
    toJSON(): never {
        throw new Error('not saved');
    }
    clone(): FunctionValueGenerator {
        return new Pulse(this.low, this.high.clone());
    }
}

/** A share of what another generator gives, which shrinks with the time. */
export class Ebb implements FunctionValueGenerator {
    static readonly wgsl: GeneratorWGSL<Ebb> = {
        inputs: {of: {type: 'value', value: (ebb) => ebb.of}},
        value: 'return input.of(t) * (1.0 - 0.5 * t);',
    };
    type = 'function' as const;
    constructor(public of: AnyValue) {}
    startGen(memory: GeneratorMemory): void {
        this.of.startGen(memory);
    }
    genValue(memory: GeneratorMemory, t = 0): number {
        return this.of.genValue(memory, t) * (1 - 0.5 * t);
    }
    toJSON(): never {
        throw new Error('not saved');
    }
    clone(): FunctionValueGenerator {
        return new Ebb(this.of.clone());
    }
}

/** Another generator's colour, darker by a share. */
export class Dim implements FunctionColorGenerator {
    static readonly wgsl: GeneratorWGSL<Dim> = {
        inputs: {
            color: {type: 'color', value: (dim) => dim.color},
            by: {type: 'value', value: (dim) => dim.by},
        },
        value: 'let color = input.color(t); return vec4f(color.rgb * (1.0 - input.by(t)), color.a);',
    };
    type = 'function' as const;
    constructor(
        public color: AnyColor,
        public by: AnyValue
    ) {}
    startGen(memory: GeneratorMemory): void {
        this.color.startGen(memory);
        this.by.startGen(memory);
    }
    genColor(memory: GeneratorMemory, out: Rgba, t = 0): Rgba {
        this.color.genColor(memory, out, t);
        const left = 1 - this.by.genValue(memory, t);
        return out.set(out.x * left, out.y * left, out.z * left, out.w);
    }
    toJSON(): never {
        throw new Error('not saved');
    }
    clone(): FunctionColorGenerator {
        return new Dim(this.color.clone(), this.by.clone());
    }
}
