# Extending babylon.quarks

Effects are built from emitter shapes, behaviors and value generators. You can add your own
shapes and behaviors without forking the library. A plugin registers them by name, so effect
files can store them and `QuarksLoader` can read them back. This is the same role a custom module
plays in Unreal's Niagara, or a custom Shuriken module script plays in Unity. Write the work of one in
WGSL as well, and systems with it can be [simulated on the GPU](#gpu-simulation), as with Niagara's
Custom HLSL.

This page is the contract for that code. `packages/babylon.quarks/test/extending.test.ts` runs
the classes and the plugin on it, on the CPU and in the kernels of the GPU simulation.

## A behavior

A behavior changes particles while they live. Implement `Behavior`:

```ts
import type {Behavior, BehaviorJSON, BehaviorWGSL, IParticleSystem, Particle} from 'babylon.quarks';

/** Slows particles down in proportion to their speed: Unity's Limit Velocity "Drag". */
export class Drag implements Behavior {
    /** The same in WGSL, for systems simulated on the GPU. */
    static readonly wgsl: BehaviorWGSL<Drag> = {
        inputs: {drag: {type: 'f32', value: (behavior) => behavior.drag}},
        update: 'particle.velocity *= max(0.0, 1.0 - input.drag * delta);',
    };

    type = 'Drag';

    constructor(public drag = 1) {}

    initialize(particle: Particle, system: IParticleSystem): void {}

    update(particle: Particle, delta: number): void {
        particle.velocity.multiplyScalar(Math.max(0, 1 - this.drag * delta));
    }

    frameUpdate(delta: number): void {}

    toJSON(): BehaviorJSON & {drag: number} {
        return {type: 'Drag', drag: this.drag};
    }

    clone(): Behavior {
        return new Drag(this.drag);
    }

    reset(): void {}
}
```

The static `wgsl` is optional: without it the behavior works as well, and a system that has it is
simulated on the CPU. [GPU simulation](#gpu-simulation) says how to write one. The hooks:

- **`initialize(particle, system)`** runs once, when a particle is born. It runs after the start
  values and the shape have placed the particle.
- Then, every simulation step, the behaviors run in their order. For each behavior:
  - **`frameUpdate(delta, system)`** runs first, once. Use it to refresh values every particle
    reads. It runs after the behaviors before it have updated their particles. `system` is the one
    `initialize` gets.
  - **`update(particle, delta)`** then runs for each live particle. `delta` is in seconds of the
    system's own time.
  - **`updateAll(particles, count, delta)`** is optional. If you define it, the system calls it
    once instead of calling `update` for each particle. It covers `particles[0..count)`, it must
    skip dead particles in that range (`age >= life`), and it must give the same result as
    `update`. If a subclass overrides `update` but not `updateAll`, its `update` is called.
- **`particleDied(particle)`** is optional. After every behavior has run, the system calls it for
  each particle that dies in this step: of age, or ended early by a collision's `lifetimeLoss`, by
  a behavior or by code that set its `age` or `life`. The particle is where it died, in the space
  described [below](#what-a-behavior-sees); for a place in the world, take it through
  `particle.parentMatrix ?? system.emitter.matrixWorld` unless the system is in world space. Its
  object goes to the next particle born, so copy what you need of it. One that you give more life
  here, a lower `age` or a longer `life`, lives on until the next call. What you emit into the system
  from here, with `emitParticles`, is born once the step has ended. A particle in a ring buffer does
  not die, nor does one that `clear()` or a restart removes.
- Then the system ages the particles and moves them by their velocity. So a behavior that changes
  `velocity` moves the particle in the same step.
- **`reset()`** runs when the system restarts.
- **`clone()`** must return an independent copy, so that one effect can be pooled and instanced.

### What a behavior sees

`particle.position`, `velocity`, `size` and `color` (and the `start*` values) are the
simulation's own vectors. Edit them in place: `x`, `y`, `z`, `w` on vectors; `r`, `g`, `b`, `a`
or `x`, `y`, `z`, `w` on colours; and their methods, such as `multiplyScalar`, `add` and `set`.
Don't keep references to them past the call: a vector belongs to a place in the system that the
next step may give to another particle. Within the call, read the vector from the particle again
after anything that emits into the system, stops it or clears it, which may move the particles too.
The particle itself you may keep. It is still the one you saw while its `serial` is the same and its
`age` is less than its `life`: a dead one keeps its serial until the system uses the object for a
newborn. Forget those you keep when the system is cleared or restarted, or moves to the GPU: that
drops its particles as they are, and no `particleDied` tells of it.

These classes are not exported. Type the parameters as `Particle` and let TypeScript infer the
rest, or read and write fields through the `Vector3Like` and `Color4Like` shapes. Values your
behavior takes from users, such as an axis or a colour, should be typed `Vector3Like` or
`Color4Like` and copied, the same way the built-in behaviors do it.

`position` and `velocity` are in the system's simulation space. That is the emitter's local space
for a local-space system, and the world for a `worldSpace` system. To work in another space, take
the emitter's frame from `system.emitter.matrixWorld`. Read the matrix in `frameUpdate`, because
the emitter can move, and take `system` from its second argument rather than only from
`initialize`: a behavior added to a system that is already playing may never see a particle born.

The particles of a sub emitter simulated in local space (`!system.worldSpace && system.onlyUsedByOther`)
live each in the frame of its own parent particle, not in the emitter's. There, take the frame for each
particle in `update`, from `particle.parentMatrix ?? system.emitter.matrixWorld`. The matrix moves with
the parent while its emission runs, so read it anew every step. `EmitterFrame` knows the emitter's alone.

An effect played by a `SharedEffect` has its emitter in many places in one step. For a behavior that
reads the emitter's frame, define **`followEmitter()`** too: read the frame there, call it from
`frameUpdate`, and return `true`. The system then calls it for each play before it updates the
particles of that play. Without it, all of them go by the place of one play. Each play takes a pass
of its own over its particles, so return `false` while the settings read nothing of the emitter. If
all they read is `system.motionScale`, return `true` from **`followsScaleOnly()`** as well, and plays
of one size share a pass.

### Performance and the compiled pass

The renderer compiles runs of built-in behaviors into one loop over the particle columns. A custom
behavior is never compiled. It runs its own `update` or `updateAll`, in its place in the order,
and the built-ins before and after it are compiled separately. A behavior counts as a built-in by
its implementation, not by its `type` string. Only an instance of exactly a built-in class, with
no method set on the instance, is compiled:

- A behavior whose `type` copies a built-in's name (for example `'ColorOverLife'`) is still
  custom. It runs its own code.
- Any subclass of a built-in is custom and runs its own methods, including those it inherits.
  The compiled code inlines the built-in's helpers as well as its `update`, so it could skip an
  override.
- The choice is made when the system first runs a behavior. Set any method on the instance
  before that. To change one later, replace the behavior with a new instance.

The renderer treats a custom behavior as able to change any particle value, including size and
colour. So it copies those values for the renderer every step while the behavior is on the system.
That is correct but costs a little.

Write `updateAll` where the particles share work, such as a value computed once for all of them, or
where several kinds of custom behavior run in the same scene. All of those are updated from one place
in the library, which the JavaScript engine optimises well for a single kind only: with five small
ones, frames took about 15 to 20% less time with `updateAll`, in systems of a thousand and of ten
thousand particles. With a single kind and no shared work, `update` is as fast. In systems of tens of
thousands it gains on `updateAll`, as the system then reads the particles ahead for it: with a single
kind it was about 10% faster at 60,000.

### Flipbook frames

`particle.uvTile` is the cell of the sheet a particle shows, counted from 0 along the rows. With
`blendTiles` its fraction is how far it has faded into the next one. A behavior may set it, or change
what a `FrameOverLife` before it in the list has given: that frame then fades into the next cell of the
sheet, whichever row or part of the sheet the flipbook plays. So does one that a subclass returns from
its own `frameAt`.

`FrameOverLife` learns how large the sheet is from the system that `initialize` and `frameUpdate` are
given. A subclass that overrides them passes it on, and so does a behavior that runs a `FrameOverLife`
of its own. Without it, the last frame of the sheet is known only from a `frameCount` or a
`rowLength`, and a curve that runs up to the number of frames ends on the first one again.

## An emitter shape

A shape places each new particle and gives it a start direction. Implement `EmitterShape`:

```ts
import type {EmitterShape, EmitterShapeWGSL, IParticleSystem, Particle, ShapeJSON} from 'babylon.quarks';
import {random} from 'babylon.quarks';

/** Emits along a line from `-length / 2` to `length / 2` on x, heading up: Niagara's Line shape. */
export class LineEmitter implements EmitterShape {
    static readonly wgsl: EmitterShapeWGSL<LineEmitter> = {
        inputs: {length: {type: 'f32', value: (shape) => shape.length}},
        initialize: `
            particle.position = vec3f((random() - 0.5) * input.length, 0.0, 0.0);
            particle.velocity = vec3f(0.0, particle.startSpeed, 0.0);`,
    };

    type = 'line';

    constructor(public length = 1) {}

    initialize(particle: Particle): void {
        particle.position.set((random() - 0.5) * this.length, 0, 0);
        particle.velocity.set(0, particle.startSpeed, 0);
    }

    update(system: IParticleSystem, delta: number): void {}

    toJSON(): ShapeJSON {
        return {type: 'line', length: this.length};
    }

    clone(): EmitterShape {
        return new LineEmitter(this.length);
    }
}
```

- `initialize` must set both `position` and `velocity`. The velocity's length is the start speed:
  scale your direction by `particle.startSpeed`.
- Use quarks' `random()` instead of `Math.random()`. That way `withRandomSource` and seeded
  playback reproduce your shape.
- The optional `reset()` runs when the system restarts, for a shape that keeps state across
  particles (one that walks a path, for example).
- A shape that starts particles along an arc or a line in one of the `EmitterMode`s extends
  `ArcShape`, as the round shapes do: `arcPoint(emissionState)` says where the next one starts.
- A shape that keeps state across particles serves every play of a `SharedEffect` at once. To start
  each play at the shape's start, keep the place in `emissionState.shapeProgress.value` whenever
  `shapeProgress` is set, and in the shape's own field when it is not. If the place moves with time,
  define `advance(emissionState, system, delta)` too, which moves the former as `update` does the
  latter; a generator that moves it rolls into `shapeProgress.memory`.
- An optional `transform` (a `ShapeTransform`) moves, rotates and scales the shape, like the
  Shape module's Position, Rotation and Scale. Call `this.transform?.apply(particle)` at the end of
  `initialize` if you support it, and write it with `ShapeTransform.toShapeJSON`.

## Saving and loading: plugins

Register your types once, before you load or build effects that use them:

```ts
import {loadPlugin} from 'babylon.quarks';

loadPlugin({
    id: 'my-effects',
    initialize: () => {},
    behaviors: [
        {
            type: 'Drag',
            constructor: Drag,
            params: [['drag', ['number']]],
            loadJSON: (json) => new Drag((json as {drag?: number}).drag ?? 1),
        },
    ],
    emitterShapes: [
        {
            type: 'line',
            constructor: LineEmitter,
            params: [['length', ['number']]],
            loadJSON: (json) => new LineEmitter((json as {length?: number}).length ?? 1),
        },
    ],
});
```

- `type` must be unique. A name that is already registered, whether built-in or from an earlier
  plugin, is kept, and yours is ignored. Prefix your names (`'my.Drag'`) if they might clash.
- Loading a plugin whose `id` is already loaded does nothing. `unloadPlugin(id)` removes the types
  the plugin registered.
- `toJSON` writes every field. When an effect is saved, fields equal to their defaults are
  dropped. To find the defaults, `loadJSON` is called with `{type}` alone, then again with the
  smaller JSON to check that it reads back the same. So `loadJSON` must give every missing field
  its default, and must not have side effects.
- `params` lists the fields an editor can show, and the kinds of value each takes.
- Without the plugin, a file that names your type still loads. The behavior is skipped, or the
  shape becomes a point, with a warning.

A complete plugin that follows these rules is the examples' Custom Plugin demo,
[`examples/src/demos/customPlugin.ts`](../examples/src/demos/customPlugin.ts)
([live](https://soullnik.github.io/babylon.quarks-standalone/babylonDemo.html#CustomPluginDemo)): a
wave behavior that lifts and colours a grid of particles, unloaded when the demo is left.

## Value generators

Behaviors and shapes take numbers, curves and colours as generators: `ConstantValue`,
`IntervalValue`, `PiecewiseBezier`, `ConstantColor`, `Gradient` and the rest. Take a generator
instead of a plain number wherever an artist would want a curve or a random range. Read it with
`genValue(particle.memory, t)`, where `t` is the particle's age over its life. Call `startGen`
from `initialize` so random ranges pick their sample once per particle.

To take a plain number and `[min, max]` too, as the built-in ones do, type the parameter `ValueInput`
and pass it through `valueGeneratorFrom`, which returns the generator and throws an error that names
the setting for anything else. `ColorInput` and `colorGeneratorFrom` do the same for colours:

```ts
import type {
    Behavior,
    BehaviorJSON,
    BehaviorWGSL,
    FunctionValueGenerator,
    Particle,
    ValueGenerator,
    ValueGeneratorJSON,
    ValueInput,
} from 'babylon.quarks';
import {valueGeneratorFrom} from 'babylon.quarks';

/** Speeds particles up along y over their life: `new Updraft(2)`, `new Updraft([1, 3])` or a curve. */
export class Updraft implements Behavior {
    static readonly wgsl: BehaviorWGSL<Updraft> = {
        inputs: {strength: {type: 'value', value: (behavior) => behavior.strength}},
        update: 'particle.velocity.y += input.strength(particle.age / particle.life) * delta;',
    };

    type = 'Updraft';
    strength: ValueGenerator | FunctionValueGenerator;

    constructor(strength: ValueInput = 1) {
        this.strength = valueGeneratorFrom(strength, 'strength');
    }

    initialize(particle: Particle): void {
        this.strength.startGen(particle.memory);
    }

    update(particle: Particle, delta: number): void {
        particle.velocity.y += this.strength.genValue(particle.memory, particle.age / particle.life) * delta;
    }

    frameUpdate(delta: number): void {}

    toJSON(): BehaviorJSON & {strength: ValueGeneratorJSON} {
        return {type: 'Updraft', strength: this.strength.toJSON()};
    }

    clone(): Behavior {
        return new Updraft(this.strength.clone());
    }

    reset(): void {}
}
```

Files keep the generator, so `loadJSON` reads it with `ValueGeneratorFromJSON`. Take no pair for a
value that has to be a curve: `[1, 0]` reads as "from 1 to 0", and would be a random number.

A behavior can be added to a system whose particles are already alive, and `initialize` never ran
for those. The built-in generators give them the middle of the range. A behavior that keeps slots
of its own in `particle.memory` (it takes `memory.length` as its slot in `initialize`, then pushes)
has to expect `undefined` there. Read them through the slot of the last `initialize`, one for all
particles rather than one noted for each, and roll a generator you keep for all of them rather than
make one for each: when the list of behaviors changes, the system moves what the particles alive hold
to the slots the next one born claims. That costs a pass over the particles alive, once per change. Claim the same number for every
particle where you can. Where a behavior claims fewer for some than for others, the system leaves
the rest `undefined` on those, so that the behaviors after it find theirs in one place on all.
A generator of your own that keeps slots does so on the same terms.

The slots of a behavior that is out of the list while a particle is born go to others. The built-in
generators are told, and give the middle once it is back. A slot the behavior or a generator of your
own took from `memory.length` is out of date from then until its next `initialize`: put a copy in
(`clone()`), whose slot is still to be taken, rather than the behavior itself.

### A generator of your own

A class that implements `FunctionValueGenerator` gives a number for the time `t`, and
`FunctionColorGenerator` a colour. It goes wherever a behavior takes a curve or a gradient, and
can read other generators:

```ts
import type {FunctionValueGenerator, GeneratorMemory, GeneratorWGSL, ValueGenerator} from 'babylon.quarks';

/** Swings three times over the life between a number and another generator. */
export class Pulse implements FunctionValueGenerator {
    static readonly wgsl: GeneratorWGSL<Pulse> = {
        inputs: {
            low: {type: 'f32', value: (pulse) => pulse.low},
            high: {type: 'value', value: (pulse) => pulse.high},
        },
        value: `
            let wave = sin(t * 9.424778);
            return mix(input.low, input.high(t), wave * wave);`,
    };

    type = 'function' as const;

    constructor(
        public low: number,
        public high: ValueGenerator | FunctionValueGenerator
    ) {}

    startGen(memory: GeneratorMemory): void {
        this.high.startGen(memory);
    }

    genValue(memory: GeneratorMemory, t: number): number {
        const wave = Math.sin(t * 9.424778);
        return this.low + (this.high.genValue(memory, t) - this.low) * wave * wave;
    }

    toJSON(): never {
        throw new Error('Effect files have no name for a Pulse');
    }

    clone(): FunctionValueGenerator {
        return new Pulse(this.low, this.high.clone());
    }
}
```

Plugins register behaviors and shapes only, so an effect with such a generator can be built in
code but not saved.

## GPU simulation

A system told to simulate on the GPU (`simulationTarget`) runs there only if everything in it can.
For a class of your own that means a second version of its work, in WGSL, in a **static field
`wgsl`** of the class, as the examples above have it: `BehaviorWGSL` for a behavior,
`EmitterShapeWGSL` for a shape, `GeneratorWGSL` for a value or colour generator. There is nothing
to register and nothing to set on the system. The field holds one object for good: a getter that makes
it anew each time is refused. This is the role of the Custom HLSL block and
operator in Unity's VFX Graph and of Custom HLSL in Niagara.

The JavaScript stays required. It runs on WebGL, and wherever something else keeps the system on
the CPU. **The two versions have to do the same, and nothing checks that they do**;
[below](#checking-your-wgsl-against-the-cpu) is how to look.

Without `wgsl` the class works as before and keeps its systems on the CPU, which
`simulationFallbackReasons` names; the other systems of the scene still run on the GPU.

On the GPU `system.particles` is empty. Code that reads the particles from outside the system
should ask for `simulationTarget: 'cpu'`, or check `system.activeSimulationTarget`.

### What the code is

The code is the statements of a function, not the function. A behavior has `initialize` and
`update`, either of which may be left out, a shape has `initialize`, and a generator `value`,
which returns an `f32`, or a `vec4f` for a colour. Each does what the JavaScript of that name
does, for one particle. These are the names it can use:

| Name                                        | Where              | What                                                                                        |
| ------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------- |
| `particle.position`, `particle.velocity`    | behavior, shape    | `vec3f`, read and set, in the space [the JavaScript has them in](#what-a-behavior-sees)     |
| `particle.size`, `particle.color`           | behavior           | `vec3f` and `vec4f` (red, green, blue, alpha), read and set                                 |
| `particle.startSize`, `particle.startColor` | behavior           | the same types, read only                                                                   |
| `particle.age`, `particle.life`             | behavior           | `f32`, seconds, read only; the age before this step, as in JavaScript                       |
| `particle.alive`                            | behavior, `update` | `bool`; `particle.alive = false;` ends the particle, as `particle.age = particle.life` does |
| `particle.startSpeed`                       | shape              | `f32`, read only                                                                            |
| `input.<name>`, `input.<name>(t)`           | all                | what `inputs` declares                                                                      |
| `memory.<name>`                             | behavior           | what `memory` declares, read and set                                                        |
| `delta`                                     | behavior, `update` | `f32`, the length of the step in seconds                                                    |
| `t`                                         | generator          | `f32`, the time it is read at, from 0 to 1                                                  |
| `random()`                                  | behavior, shape    | `f32` from 0 up to but not 1, another one each time it is called                            |

Everything else of WGSL is there too, and nothing else of the library's shaders is. A later minor
may add names, but never one that stops your code: a local variable or a function of yours hides
the library's. Only `particle`, `input` and `memory` are taken for good, and `random` among the
`functions`.

- `return;` leaves a behavior's or a shape's code early, with what it has set so far. Comments are
  fine.
- **`functions`** holds what the code calls: `fn`, `const`, `struct` and `alias`, and nothing
  else. They see what they are passed, and can call `random()`; `particle`, `input` and `memory`
  are for the statements alone. None of the four can be declared there, so a `random(at)` brought from
  elsewhere needs another name; nor can a local variable be called `particle`, `input` or `memory`.
  Attributes (`@`), directives and `var<…>` are refused anywhere.
- The names of `inputs`, of `memory` and of what `functions` declare are made of the letters A to Z,
  digits and `_`, though WGSL would take others.
- **A particle that `particle.alive = false` has ended keeps its place** on the GPU until its full life
  is over. It is not drawn, but it counts in `particleNum` and towards `maxParticles`: a system full of
  such emits nothing meanwhile, where the CPU has the next ones born at once. Where a wall or a floor ends most
  of them early, give them a shorter life, or the system a higher `maxParticles` or none. A ring buffer
  holds such a particle until it is replaced, and under `'pauseUntilReplaced'` the library's behaviors of
  size and colour draw it as at the end of its life, where the CPU leaves it as it looked when it ended.
- Code that sets nothing it could set is refused, as it would be left out without a word.
- Write a loop as `while`, not as `for (;;)`, which older releases of Babylon.js do not pass on
  whole. Be sure that it ends: one that does not hangs the GPU.
- `pow` has no answer for a negative number: write `x * x` for JavaScript's `x ** 2`.

### Inputs

Each of the `inputs` has a `type` and a `value`, a function that is given the behavior, shape or
generator and returns what the code reads. `'f32'`, `'vec2f'`, `'vec3f'` and `'vec4f'` are
numbers, `{x, y}`, `{x, y, z}` and `{x, y, z, w}` or a colour. `'value'` and `'color'` are
generators, stock ones or your own, which the code calls with the time to read them at.

- **An edit takes effect at once** and compiles nothing, since `value` is called all the time: for
  a behavior's `update` after the `frameUpdate` of each step, for a birth when the particle is
  emitted, for a generator class of your own once a frame. Only another kind of generator, a curve in
  the place of a constant, has the shaders written anew.
- **What is within a `'value'` or `'color'` input is read once a frame** for a behavior's `update`, not
  once a step, and a slow frame has several steps. A number that `frameUpdate` moves belongs in an
  `'f32'` or a vector, not in a `ConstantValue`.
- **`value` has to work from the constructor on**, before any `frameUpdate`, and give the same
  generator each time. What depends on the system goes through a field with a first value:
  `private scale = 1;` and, in `frameUpdate(delta, system)`, `this.scale = system.motionScale;`.
- An input that is `NaN` arrives as 0, and an infinite one as the largest number there is.
- **A random range keeps its choice** for the particle's life, as `startGen` has it do in
  JavaScript. There is nothing to start in WGSL.

### What of the JavaScript still runs

On the GPU the library goes on calling a behavior's `frameUpdate` and `reset`, and a shape's
`update` and `reset`. It never calls what the WGSL stands for: a behavior's `initialize`, `update`
and `updateAll`, a shape's `initialize`, a generator's `startGen` and `genValue`. So no input can
read what `initialize` has stored. A behavior keeps that in `memory`; a shape has nothing of the kind,
[see below](#shapes-and-generators):

```ts
import type {Behavior, BehaviorJSON, BehaviorWGSL, Particle} from 'babylon.quarks';
import {random} from 'babylon.quarks';

/** Has each particle wander over the ground its own way, and ends those that fall below it. */
export class Wander implements Behavior {
    static readonly wgsl: BehaviorWGSL<Wander> = {
        inputs: {
            speed: {type: 'f32', value: (behavior) => behavior.speed},
            time: {type: 'f32', value: (behavior) => behavior.time},
        },
        memory: {heading: 'f32'},
        functions: 'fn onCircle(angle: f32) -> vec3f { return vec3f(cos(angle), 0.0, sin(angle)); }',
        initialize: 'memory.heading = random() * 6.2831853;',
        update: `
            memory.heading += (random() - 0.5) * 20.0 * delta;
            let way = onCircle(memory.heading + input.time) * input.speed;
            particle.velocity = vec3f(way.x, particle.velocity.y, way.z);
            if (particle.position.y < 0.0) { particle.alive = false; }`,
    };

    type = 'Wander';
    private time = 0;
    /** Where the heading is in a particle's memory. */
    private slot = 0;

    constructor(public speed = 1) {}

    initialize({memory}: Particle): void {
        this.slot = memory.length;
        memory.push(random() * 2 * Math.PI);
    }

    update(particle: Particle, delta: number): void {
        const {position, velocity, memory} = particle;
        // 0 in a particle that was alive before the behavior was added, as it is on the GPU.
        const heading = ((memory[this.slot] as number | undefined) ?? 0) + (random() - 0.5) * 20 * delta;
        memory[this.slot] = heading;
        velocity.x = Math.cos(heading + this.time) * this.speed;
        velocity.z = Math.sin(heading + this.time) * this.speed;
        if (position.y < 0) {
            particle.age = particle.life;
        }
    }

    frameUpdate(delta: number): void {
        this.time += delta;
    }

    toJSON(): BehaviorJSON & {speed: number} {
        return {type: 'Wander', speed: this.speed};
    }

    clone(): Behavior {
        return new Wander(this.speed);
    }

    reset(): void {
        this.time = 0;
    }
}
```

- **`memory`** is what the behavior keeps in each particle, an `'f32'`, `'vec3f'` or `'vec4f'` by
  name. It is 0 until the code sets it, which is also what a particle has that was alive before
  the behavior was added.
- **`random()`** gives other numbers than the JavaScript's, spread alike, and the same ones each
  time with the system's `seed`.

### Size and colour

`particle.size` and `particle.color` stay as the code leaves them until something else sets them,
as on the CPU: a `SizeOverLife` after your behavior in the list sets the size anew each step, one
before it gives it the size to go on from. The library's own behaviors only work them out when a
particle is drawn, so a behavior that names one has every particle of its systems keep it: about
24 to 32 bytes more for each of the two. The first such behavior of a system that is added while it
plays finds its living particles without: they go on from their start size or colour, and can be seen
with it for one frame.

### Shapes and generators

- **A shape's `transform` is applied for you**, after the code: do not write it in WGSL, though
  the JavaScript has to call it.
- **A shape's code cannot tell one newborn from the next**, but by `random()`. It has no `memory`, no
  index of the particle in its burst and no `emissionState`, so no `arcPoint` either, and its `inputs`
  are read once for all the particles born together. A shape that places them one after another, or
  spreads a burst evenly, leaves `wgsl` out: an input that counts would have the whole burst in one
  place.
- `particle.startSpeed` is 1 for mesh particles with `rotationAxis: 'emission'`, as it is in
  JavaScript: the speed comes after.
- Call no `random()` in a generator: it is refused. Take a generator such as
  `new IntervalValue(0, 1)` as an input instead, which makes one choice for each particle.
- A generator with a `reroll` keeps a system on the CPU where a `randomized` `ForceOverLife` has
  it.
- **A generator of your own as a start value** (`startSize`, `startLife` and the rest) keeps the
  system on the CPU, whatever WGSL it has. One that drives the emission (a rate, a burst's count,
  the start delay) or a shape's arc speed needs none, as those are worked out on the CPU either
  way.

### Subclasses and instances

The WGSL counts for the very class that has it. A subclass may have changed any of the JavaScript,
so it keeps its systems on the CPU until it says otherwise, with a `wgsl` of its own or, where the
code still holds, `static readonly wgsl = Base.wgsl;`. A subclass of a built-in is a class of your
own too.

Write the hooks as methods. An instance that was given one of its own, as
`update = (particle, delta) => {…}` in a class does, may do something else than its class, and
runs on the CPU. To change what a built-in shape or generator does, subclass it: a method set on
an instance of those is not noticed.

### Where the particles are, for culling

A system learns from the GPU where its particles are. While particles are born where it cannot
know beforehand, it is drawn whether the camera sees it or not: with a shape of your own, and with
a behavior whose `initialize` names the position, the velocity or the size. What `update` does is
noticed a few frames late, so a particle that it moves or grows by a lot in one step can be
missing for that long at the edge of the screen.

### When something is wrong

The system then runs on the CPU, and `simulationFallbackReasons` tells why, as does the console
for a system whose own `simulationTarget` is `'gpu'`:

- `Drag: its WGSL reads particle.mass, which is none of position, velocity, …`: a name that is not
  there.
- `Drag: its input drag is not of its type, f32`, or `throws`, or
  `gives another generator each time`.
- `Drag: its WGSL does not compile: unresolved value 'drg'`: what the compiler says, which
  Babylon.js also logs with the whole shader. Such a class is not tried again until the page is
  loaded anew.
- `SlowDrag: inherits the WGSL of Drag, which may not hold for it`.
- `Drag: its wgsl is another object each time`: a getter makes it.

Behaviors and shapes go by their `type` there, generators by the name of their class.

### Checking your WGSL against the CPU

Play the effect on both targets at once, one on the other, in two colours that add up. Take out
what is random first, as the two roll other numbers: constants in place of ranges, and a shape
that places a burst evenly. Where the two agree, red and green make yellow; what differs stands
apart in either.

```ts
import {Constants} from '@babylonjs/core/Engines/constants';
import type {Texture} from '@babylonjs/core/Materials/Textures/texture';
import type {Scene} from '@babylonjs/core/scene';
import {BatchedRenderer, CircleEmitter, EmitterMode, ParticleSystem} from 'babylon.quarks';

const compare = async (scene: Scene, texture: Texture) => {
    const renderer = new BatchedRenderer('compare', scene);
    const [cpu, gpu] = (['cpu', 'gpu'] as const).map(
        (simulationTarget) =>
            new ParticleSystem({
                scene,
                texture,
                simulationTarget,
                startLife: 2,
                startSpeed: 3,
                startSize: 0.2,
                startColor: simulationTarget === 'cpu' ? {r: 1, g: 0, b: 0, a: 1} : {r: 0, g: 1, b: 0, a: 1},
                emissionOverTime: 0,
                emissionBursts: [{count: 100}],
                shape: new CircleEmitter({radius: 1, thickness: 0, mode: EmitterMode.Burst}),
                blendMode: Constants.ALPHA_ADD,
                transparent: true,
                behaviors: [new Drag(2)],
            })
    );
    // The shaders first, for both to start in the same frame.
    await renderer.warmUp([cpu, gpu]);
    renderer.addSystem(cpu);
    renderer.addSystem(gpu);
    // A while of whole steps, and the picture stands still to be looked at.
    for (let i = 0; i < 45; i++) {
        renderer.update(1 / 60);
    }
    console.log(gpu.activeSimulationTarget, gpu.simulationFallbackReasons);
};
```

Look at a few moments, the first step among them, in local and in world space. For a shape or a
behavior that rolls, compare how the particles are spread instead. To see a number the code works
with, have it set the colour: `particle.color = vec4f(memory.heading / 6.28, 0.0, 0.0, 1.0);` is
the only way to print there is.

### What has no WGSL yet

`particle.rotation`, `uvTile` and the custom data, the velocity other behaviors animate, inputs
that are integers, matrices or arrays, memory other than the three types, `random()` in a
generator, a shape's `emissionState`, arc and index in the burst, and `particleDied`: a class that
needs one of these leaves `wgsl` out.
