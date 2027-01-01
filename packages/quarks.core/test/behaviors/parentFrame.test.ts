import {
    ApplyForce,
    Behavior,
    ConstantValue,
    ForceOverLife,
    GeneratorMemory,
    InheritVelocity,
    IntervalValue,
    IParticleSystem,
    LimitSpeedOverLife,
    Matrix3,
    Matrix4,
    OrbitOverLife,
    ParticleStore,
    planBehaviorFusion,
    Quaternion,
    SpriteParticle,
    Vector3,
    Vector3Function,
    VelocityOverLife,
} from '../../src';

/**
 * What is authored in world space, in a sub emitter simulated in local space: each particle lives in
 * the frame of its own parent (`parentMatrix`), and the emitter's has nothing to do with it.
 */
const DELTA = 0.5;
const turned = (x: number, y: number, z: number, angle: number) =>
    new Quaternion().setFromAxisAngle(new Vector3(x, y, z).normalize(), angle);
const compose = (turn: Quaternion, scale = new Vector3(1, 1, 1), at = new Vector3(1, 2, 3)) =>
    new Matrix4().compose(at, turn, scale);

/** Frames of every kind: turned, scaled, mirrored, skewed by a stretch, and flattened with and without a skew. */
const frames = (): Matrix4[] => [
    compose(turned(0, 0, 1, 0)),
    compose(turned(0, 0, 1, Math.PI / 2)),
    compose(turned(1, 2, -1, 2), new Vector3(3, 3, 3)),
    compose(turned(1, 0, 1, 1), new Vector3(1, 2, 0.5)),
    compose(turned(0, 1, 1, 1), new Vector3(-2, 2, 2)),
    compose(turned(0, 0, 1, 0), new Vector3(1, 3, 0.5)).multiply(compose(turned(1, 2, 3, 0.8))),
    compose(turned(0, 0, 1, 0), new Vector3(1, 1, 0)),
    compose(turned(0, 0, 1, 0), new Vector3(2, 1, 0)).multiply(compose(turned(1, 1, 0, 0.8))),
];
const SKEWED = 5;

function makeSystem(own = true, worldSpace = false): IParticleSystem {
    return {
        worldSpace,
        onlyUsedByOther: own,
        emitterVelocity: new Vector3(3, -1, 2),
        emitter: {matrixWorld: compose(turned(1, 1, 1, 1.1), new Vector3(2, 2, 2), new Vector3(-7, 0, 4))},
    } as unknown as IParticleSystem;
}

/** Two particles to a frame, not next to each other, one of them dead in the end. */
function makePool(matrices: Matrix4[]): SpriteParticle[] {
    const count = matrices.length * 2;
    const store = new ParticleStore(count);
    store.keepAnimatedVelocity();
    return Array.from({length: count}, (_, i) => {
        const particle = new SpriteParticle(store, i);
        particle.life = 4;
        particle.age = i === count - 1 ? 4 : i / count;
        particle.position.set(i * 0.5 - 2, 1 - i * 0.25, i * 0.125);
        particle.velocity.set(1 + i * 0.5, i * 0.25 - 2, 0.5 * i);
        particle.parentMatrix = matrices[i % matrices.length];
        return particle;
    });
}

type Way = 'update' | 'updateAll' | 'compiled';

function step(behavior: Behavior, system: IParticleSystem, particles: SpriteParticle[], way: Way): void {
    behavior.frameUpdate(DELTA, system);
    if (way === 'compiled') {
        const [plan] = planBehaviorFusion([behavior]);
        expect(plan.run).toBeDefined();
        plan.run!([behavior], particles, particles.length, DELTA, particles[0].store);
    } else if (way === 'updateAll' && behavior.updateAll !== undefined) {
        behavior.updateAll(particles, particles.length, DELTA);
    } else {
        for (const particle of particles) {
            if (particle.age < particle.life) behavior.update(particle, DELTA);
        }
    }
}

const numbers = (particles: SpriteParticle[]) =>
    particles.flatMap(({position, velocity, animatedVelocity}) => [
        position.x,
        position.y,
        position.z,
        velocity.x,
        velocity.y,
        velocity.z,
        animatedVelocity!.x,
        animatedVelocity!.y,
        animatedVelocity!.z,
    ]);
/** How many of them each particle has. */
const EACH = 9;

const roll = () => new IntervalValue(1, 4);
const DOWN = new Vector3(0, -1, 0);
const behaviors: Array<[string, () => Behavior]> = [
    ['ApplyForce', () => new ApplyForce(DOWN, roll())],
    ['ApplyForce, unscaled', () => new ApplyForce(DOWN, roll(), 'world', false)],
    ['ApplyForce, local and unscaled', () => new ApplyForce(DOWN, roll(), 'local', false)],
    ['ForceOverLife', () => new ForceOverLife(1, roll(), -2)],
    ['ForceOverLife, unscaled', () => new ForceOverLife(1, roll(), -2, 'world', false, false)],
    ['ForceOverLife, local and unscaled', () => new ForceOverLife(1, roll(), -2, 'local', false, false)],
    ['VelocityOverLife', () => new VelocityOverLife(1, roll(), -2, 0.5, 0.2, 0, 'world', 1)],
    ['OrbitOverLife', () => new OrbitOverLife(roll(), new Vector3(1, 3, 0), 'world')],
    ['OrbitOverLife, constant', () => new OrbitOverLife(2, new Vector3(1, 3, 0), 'world')],
    ['InheritVelocity', () => new InheritVelocity(roll(), 'current')],
    [
        'LimitSpeedOverLife',
        () =>
            new LimitSpeedOverLife(
                new Vector3Function(new ConstantValue(0.5), new ConstantValue(1), new ConstantValue(0.1)),
                0.5,
                'world'
            ),
    ],
];

describe('each particle of a local-space sub emitter in its own frame', () => {
    it.each(behaviors)('%s comes to the same one by one, in bulk and compiled', (_name, make) => {
        const results = (['update', 'updateAll', 'compiled'] as const).map((way) => {
            const matrices = frames();
            const behavior = make();
            const system = makeSystem();
            const particles = makePool(matrices);
            particles.forEach((particle, i) => {
                behavior.initialize(particle, system);
                (particle.memory as GeneratorMemory).fill((i + 1) / 20);
            });
            step(behavior, system, particles, way);
            // The parents move on, in the matrices their particles share.
            matrices.forEach((matrix, i) => matrix.multiply(compose(turned(i, 1, 2, 0.5))));
            step(behavior, system, particles, way);
            return numbers(particles);
        });
        const still = numbers(makePool(frames()));
        expect(results[0].every(Number.isFinite)).toBe(true);
        expect(results[0].slice(0, -EACH)).not.toEqual(still.slice(0, -EACH));
        // The dead one is left alone.
        expect(results[0].slice(-EACH)).toEqual(still.slice(-EACH));
        for (const result of results.slice(1)) {
            result.forEach((value, i) => expect(value).toBeCloseTo(results[0][i], 4));
        }
    });

    it.each(behaviors)('%s asks for no pass of its own for each place of the emitter', (name, make) => {
        const behavior = make();
        behavior.frameUpdate(DELTA, makeSystem());
        // Only the emitter's own velocity is another for each play.
        expect(behavior.followEmitter!()).toBe(name === 'InheritVelocity');
    });

    /** What the force adds to a particle at rest in `matrix`, in the world. */
    const pull = (force: Behavior, matrix: Matrix4): Vector3 => {
        const [particle] = makePool([matrix]);
        particle.velocity.set(0, 0, 0);
        force.initialize(particle, makeSystem());
        step(force, makeSystem(), [particle], 'update');
        return particle.velocity.clone().applyMatrix3(new Matrix3().setFromMatrix4(matrix));
    };

    it('pulls an unscaled world force its own way, by its own strength, in any frame', () => {
        for (const matrix of frames()) {
            const way = pull(new ForceOverLife(0, -4, 0, 'world', false, false), matrix);
            expect(way.distanceTo(new Vector3(0, -4 * DELTA, 0))).toBeLessThan(1e-5);
        }
    });

    it('stretches a scaled world force as the frame stretches the world', () => {
        const skewed = pull(new ApplyForce(DOWN, 4), frames()[SKEWED]);
        // The stretch is along the axes of the world, three times as long up and down.
        expect(skewed.distanceTo(new Vector3(0, -4 * 3 * DELTA, 0))).toBeLessThan(1e-5);
        const turnedAndLarge = pull(new ApplyForce(DOWN, 4), frames()[2]);
        expect(turnedAndLarge.distanceTo(new Vector3(0, -4 * 3 * DELTA, 0))).toBeLessThan(1e-5);
    });

    it('turns an unscaled local force with the frame, by its own strength', () => {
        for (const [turn, scale] of [
            [turned(0, 0, 1, Math.PI / 2), 1],
            [turned(1, 2, 3, 2), 3],
        ] as const) {
            const way = pull(
                new ApplyForce(DOWN, 4, 'local', false),
                compose(turn, new Vector3(1, 1, 1).multiplyScalar(scale))
            );
            expect(way.distanceTo(new Vector3(0, -4 * DELTA, 0).applyQuaternion(turn))).toBeLessThan(1e-5);
        }
    });

    it('keeps the distance from the axis and the height along it of an orbit of the world, in any frame', () => {
        const axis = new Vector3(1, 3, 0).normalize();
        for (const matrix of frames().slice(0, SKEWED + 1)) {
            const [particle] = makePool([matrix]);
            const orbit = new OrbitOverLife(2, new Vector3(1, 3, 0), 'world');
            orbit.initialize(particle, makeSystem());
            const from = particle.position.clone().applyMatrix4(matrix);
            step(orbit, makeSystem(), [particle], 'compiled');
            const to = particle.position.clone().applyMatrix4(matrix);
            const turn = new Quaternion().setFromAxisAngle(axis, 2 * DELTA);
            expect(to.distanceTo(from.clone().applyQuaternion(turn))).toBeLessThan(1e-5);
            expect(to.distanceTo(from)).toBeGreaterThan(0.1);
        }
    });

    it('leaves a particle orbiting no axis where it is', () => {
        for (const way of ['update', 'updateAll', 'compiled'] as const) {
            const particles = makePool(frames());
            step(new OrbitOverLife(2, new Vector3(0, 0, 0), 'world'), makeSystem(), particles, way);
            expect(numbers(particles)).toEqual(numbers(makePool(frames())));
        }
    });

    it('takes a particle without a parent in the frame of the emitter', () => {
        const system = makeSystem();
        const [particle] = makePool([new Matrix4()]);
        particle.parentMatrix = undefined;
        particle.velocity.set(0, 0, 0);
        const force = new ApplyForce(DOWN, 4, 'world', false);
        force.initialize(particle, system);
        step(force, system, [particle], 'updateAll');
        const way = particle.velocity.clone().applyMatrix3(new Matrix3().setFromMatrix4(system.emitter.matrixWorld));
        expect(way.distanceTo(new Vector3(0, -4 * DELTA, 0))).toBeLessThan(1e-5);
    });

    it.each([
        ['the emitter of a system of its own', false, false],
        ['a sub emitter simulated in world space', true, true],
    ])('leaves %s to one frame for all', (_name, own, worldSpace) => {
        for (const [, make] of behaviors) {
            const behavior = make();
            const system = makeSystem(own, worldSpace);
            const [particle, other] = makePool([frames()[1]]);
            other.age = particle.age;
            other.position.copy(particle.position);
            other.velocity.copy(particle.velocity);
            other.parentMatrix = undefined;
            behavior.initialize(particle, system);
            behavior.initialize(other, system);
            for (let m = 0; m < particle.memory.length; m++) other.memory[m] = particle.memory[m];
            step(behavior, system, [particle, other], 'compiled');
            expect(numbers([particle])).toEqual(numbers([other]));
        }
    });
});
