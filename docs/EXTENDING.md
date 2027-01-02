# Extending babylon.quarks

Effects are built from emitter shapes, behaviors and value generators. You can add your own
shapes and behaviors without forking the library. A plugin registers them by name, so effect
files can store them and `QuarksLoader` can read them back. This is the same role a custom module
plays in Unreal's Niagara, or a custom Shuriken module script plays in Unity.

This page is the contract for that code. `packages/babylon.quarks/test/extending.test.ts` runs
every example on it.

## A behavior

A behavior changes particles while they live. Implement `Behavior`:

```ts
import type {Behavior, BehaviorJSON, IParticleSystem, Particle} from 'babylon.quarks';

/** Slows particles down in proportion to their speed: Unity's Limit Velocity "Drag". */
export class Drag implements Behavior {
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

The hooks:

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
newborn.

These classes are not exported. Type the parameters as `Particle` and let TypeScript infer the
rest, or read and write fields through the `Vector3Like` and `Color4Like` shapes. Values your
behavior takes from users, such as an axis or a colour, should be typed `Vector3Like` or
`Color4Like` and copied, the same way the built-in behaviors do it.

`position` and `velocity` are in the system's simulation space. That is the emitter's local space
for a local-space system, and the world for a `worldSpace` system. To work in another space, take
the emitter's frame from `system.emitter.matrixWorld`. Read the matrix in `frameUpdate`, because
the emitter can move, and take `system` from its second argument rather than only from
`initialize`: a behavior added to a system that is already playing may never see a particle born.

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

### GPU simulation

Custom behaviors, emitter shapes and value generators run on the CPU. A system told to simulate on
the GPU (`simulationTarget`) stays on the CPU while it has one, and `simulationFallbackReasons`
names it; the other systems of the scene still run on the GPU. A generator counts where it gives a
start value or is part of a behavior. One that drives the emission (a rate, a burst's count, the
start delay) or a shape's arc speed does not, as those are worked out on the CPU either way. There is
nothing to do for this in your code. A subclass of a built-in counts as custom too. To change what a built-in shape or
generator does, subclass it: a method set on an instance is noticed on behaviors only.

On the GPU `system.particles` is empty. Code that reads the particles from outside the system should
ask for `simulationTarget: 'cpu'`, or check `system.activeSimulationTarget`.

## An emitter shape

A shape places each new particle and gives it a start direction. Implement `EmitterShape`:

```ts
import type {EmitterShape, IParticleSystem, Particle, ShapeJSON} from 'babylon.quarks';
import {random} from 'babylon.quarks';

/** Emits along a line from `-length / 2` to `length / 2` on x, heading up: Niagara's Line shape. */
export class LineEmitter implements EmitterShape {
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
    FunctionValueGenerator,
    Particle,
    ValueGenerator,
    ValueGeneratorJSON,
    ValueInput,
} from 'babylon.quarks';
import {valueGeneratorFrom} from 'babylon.quarks';

/** Speeds particles up along y over their life: `new Updraft(2)`, `new Updraft([1, 3])` or a curve. */
export class Updraft implements Behavior {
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
