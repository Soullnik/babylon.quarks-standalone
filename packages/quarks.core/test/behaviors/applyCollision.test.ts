import {
    ApplyCollision,
    getPhysicsResolver,
    IParticleSystem,
    Matrix4,
    PhysicsResolver,
    Quaternion,
    setPhysicsResolver,
    SpriteParticle,
    Vector3,
} from '../../src';

/** A floor at y = 0 facing up. */
const floor: PhysicsResolver = {
    resolve(position, normal) {
        if (position.y > 0) {
            return false;
        }
        normal.x = 0;
        normal.y = 1;
        normal.z = 0;
        return true;
    },
};

function falling(y: number): SpriteParticle {
    const particle = new SpriteParticle();
    particle.life = 2;
    particle.age = 1;
    particle.position.set(0, y, 0);
    particle.velocity.set(1, -4, 0);
    return particle;
}

describe('ApplyCollision', () => {
    afterEach(() => setPhysicsResolver(undefined));

    it('turns the speed into the surface back out, keeping `bounce` of it and the speed along it', () => {
        const particle = falling(-0.1);
        new ApplyCollision(floor, 0.5).update(particle, 1 / 60);
        expect(particle.velocity.x).toBeCloseTo(1, 6);
        expect(particle.velocity.y).toBeCloseTo(2, 6);
        expect(particle.velocity.z).toBeCloseTo(0, 6);
    });

    it('leaves a particle that hit nothing alone', () => {
        const particle = falling(3);
        new ApplyCollision(floor, 0.5).update(particle, 1 / 60);
        expect(particle.velocity.toArray()).toEqual([1, -4, 0]);
    });

    it('does nothing without a resolver, so a collision effect plays anywhere', () => {
        const particle = falling(-0.1);
        expect(getPhysicsResolver()).toBeUndefined();
        const behavior = ApplyCollision.fromJSON({type: 'ApplyCollision', bounce: 0.5});
        expect(() => behavior.update(particle, 1 / 60)).not.toThrow();
        expect(particle.velocity.toArray()).toEqual([1, -4, 0]);
    });

    it('asks the resolver registered after the effect was loaded', () => {
        const behavior = ApplyCollision.fromJSON({type: 'ApplyCollision', bounce: 1});
        setPhysicsResolver(floor);
        const particle = falling(-0.1);
        behavior.update(particle, 1 / 60);
        expect(particle.velocity.y).toBeCloseTo(4, 6);
        setPhysicsResolver(undefined);
        const second = falling(-0.1);
        behavior.update(second, 1 / 60);
        expect(second.velocity.y).toBe(-4);
    });

    it('prefers its own resolver over the registered one', () => {
        setPhysicsResolver({resolve: () => false});
        const particle = falling(-0.1);
        new ApplyCollision(floor, 1).update(particle, 1 / 60);
        expect(particle.velocity.y).toBeCloseTo(4, 6);
    });

    it('keeps the full speed when a file has no bounce', () => {
        expect((ApplyCollision.fromJSON({type: 'ApplyCollision'}) as ApplyCollision).bounce).toBe(1);
    });

    it('a hit loses `dampen` of the speed and `lifetimeLoss` of the lifetime', () => {
        const particle = falling(-0.1);
        new ApplyCollision(floor, 1, {dampen: 0.5, lifetimeLoss: 0.25}).update(particle, 1 / 60);
        expect(particle.velocity.x).toBeCloseTo(0.5, 6);
        expect(particle.velocity.y).toBeCloseTo(2, 6);
        expect(particle.age).toBeCloseTo(1.5, 6);
    });

    it('does not turn back a particle inside a collider that already moves out', () => {
        const particle = falling(-0.1);
        particle.velocity.set(1, 4, 0);
        new ApplyCollision(floor, 0.5).update(particle, 1 / 60);
        expect(particle.velocity.toArray()).toEqual([1, 4, 0]);
    });

    describe('puts a particle that a resolver finds and the hit ends', () => {
        /** One that the last step of 1/60 s took to `y`, along and down at 60 units a second. */
        function hit(y: number, options: object): SpriteParticle {
            const particle = falling(y);
            particle.velocity.set(30, -60, 0);
            new ApplyCollision(floor, 0.5, options).update(particle, 1 / 60);
            return particle;
        }

        it.each([-0.01, -0.4, -0.99])('back to where it went in, from %p below', (y) => {
            const {position} = hit(y, {lifetimeLoss: 1});
            // Outside of the collider, by less than 1/60 of the step.
            expect(position.y).toBeGreaterThan(0);
            expect(position.y).toBeLessThan(1 / 60);
            expect(position.x).toBeCloseTo((y - position.y) / 2, 5);
        });

        it('nowhere else, when it was inside before that step too', () => {
            expect(hit(-3, {lifetimeLoss: 1}).position.toArray()).toEqual([0, -3, 0]);
        });

        it('but leaves one with life left where it is', () => {
            expect(hit(-0.5, {lifetimeLoss: 0.4}).position.toArray()).toEqual([0, -0.5, 0]);
        });

        it('taking the way a behavior has slowed it to', () => {
            const particle = falling(-0.2);
            particle.velocity.set(0, -60, 0);
            particle.speedModifier = 0.1;
            // It came 0.1 down, so it was inside before.
            new ApplyCollision(floor, 0.5, {lifetimeLoss: 1}).update(particle, 1 / 60);
            expect(particle.position.y).toBeCloseTo(-0.2, 6);
            particle.age = 1;
            particle.speedModifier = 0.5;
            particle.velocity.set(0, -60, 0);
            new ApplyCollision(floor, 0.5, {lifetimeLoss: 1}).update(particle, 1 / 60);
            expect(particle.position.y).toBeGreaterThan(0);
            expect(particle.position.y).toBeLessThan(0.01);
        });
    });
});

/** A system that simulates in world space or not, its emitter placed by `matrix`. */
describe('ApplyCollision with a resolver of the world', () => {
    /** The floor at y = 0 in the world, which keeps what it is asked. */
    function worldFloor(): PhysicsResolver & {asked: number[][]} {
        const asked: number[][] = [];
        return {
            space: 'world',
            asked,
            resolve(position, normal) {
                asked.push([position.x, position.y, position.z]);
                return floor.resolve(position, normal);
            },
        };
    }

    /** Up by 3, turned a quarter about X so that its +Z is the world's down, and scaled. */
    const frame = (x: number, y: number, z: number) =>
        new Matrix4().compose(
            new Vector3(0, 3, 0),
            new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 2),
            new Vector3(x, y, z)
        );
    const turned = (m: Matrix4, v: Vector3): number[] => {
        const origin = new Vector3().applyMatrix4(m);
        return v.clone().applyMatrix4(m).sub(origin).toArray();
    };
    const close = (actual: number[], expected: number[]) =>
        actual.forEach((value, i) => expect(value).toBeCloseTo(expected[i], 5));

    it.each([
        ['of one size', frame(2, 2, 2)],
        ['stretched, which skews a normal', frame(1, 4, 0.5)],
    ])('asks in the world and bounces as in the world, in a local space %s', (_name, matrix) => {
        const resolver = worldFloor();
        const behavior = new ApplyCollision(resolver, 0.5);
        const particle = new SpriteParticle();
        particle.life = 2;
        behavior.initialize(particle, systemAt(false, matrix));
        // Just under the world's floor, on its way down and along.
        particle.position.copy(new Vector3(1, -0.1, 2).applyMatrix4(matrix.clone().invert()));
        particle.velocity
            .set(1.5, -4, 0.5)
            .add(new Vector3(0, 3, 0))
            .applyMatrix4(matrix.clone().invert());
        close(turned(matrix, particle.velocity), [1.5, -4, 0.5]);

        behavior.update(particle, 1 / 60);
        close(resolver.asked[0], [1, -0.1, 2]);
        close(turned(matrix, particle.velocity), [1.5, 2, 0.5]);
        // On its way out it is left alone.
        behavior.update(particle, 1 / 60);
        close(turned(matrix, particle.velocity), [1.5, 2, 0.5]);
        expect(resolver.asked).toHaveLength(2);

        // One that the hit ends is put back on the floor of the world.
        behavior.lifetimeLoss = 1;
        particle.position.copy(new Vector3(1, -0.1, 2).applyMatrix4(matrix.clone().invert()));
        particle.velocity.copy(new Vector3(0, 3 - 24, 0).applyMatrix4(matrix.clone().invert()));
        behavior.update(particle, 1 / 60);
        const [x, y, z] = particle.position.clone().applyMatrix4(matrix).toArray();
        close([x, z], [1, 2]);
        expect(y).toBeGreaterThan(0);
        expect(y).toBeLessThan(0.4 / 60);
    });

    it('goes by the frame of a particle that has its own', () => {
        const resolver = worldFloor();
        const behavior = new ApplyCollision(resolver, 1);
        const particle = falling(0);
        particle.parentMatrix = new Matrix4().makeTranslation(0, 7, 0);
        behavior.initialize(particle, systemAt(false));
        behavior.update(particle, 1 / 60);
        expect(resolver.asked).toEqual([[0, 7, 0]]);
        expect(particle.velocity.y).toBe(-4);
        particle.parentMatrix.makeTranslation(0, -1, 0);
        behavior.update(particle, 1 / 60);
        expect(particle.velocity.y).toBe(4);
    });

    it('asks for a world-space system, or none yet, where the particle is', () => {
        for (const system of [systemAt(true, frame(2, 2, 2)), undefined]) {
            const resolver = worldFloor();
            const behavior = new ApplyCollision(resolver, 1);
            const particle = falling(-1);
            if (system) behavior.initialize(particle, system);
            behavior.update(particle, 1 / 60);
            expect(resolver.asked).toEqual([[0, -1, 0]]);
            expect(particle.velocity.y).toBe(4);
        }
    });

    it('keeps the velocity finite in a space scaled to nothing', () => {
        const behavior = new ApplyCollision(worldFloor(), 1, {dampen: 0.5});
        const particle = falling(-1);
        behavior.initialize(particle, systemAt(false, new Matrix4().makeScale(1, 0, 1)));
        behavior.update(particle, 1 / 60);
        expect(particle.velocity.toArray().every(Number.isFinite)).toBe(true);
    });

    it.each([undefined, 'simulation'] as const)('is not one of space %s, asked where the system simulates', (space) => {
        const behavior = new ApplyCollision({...floor, space}, 1);
        const particle = falling(-0.1);
        behavior.initialize(particle, systemAt(false, new Matrix4().makeTranslation(0, 100, 0)));
        behavior.update(particle, 1 / 60);
        expect(particle.velocity.y).toBe(4);
    });
});

function systemAt(worldSpace: boolean, matrix = new Matrix4()): IParticleSystem {
    return {worldSpace, emitter: {matrixWorld: matrix}} as unknown as IParticleSystem;
}

/** Runs `steps` steps of a particle under gravity against `behavior`, integrating as a system does. */
function drop(behavior: ApplyCollision, system: IParticleSystem, particle: SpriteParticle, steps: number) {
    behavior.initialize(particle, system);
    for (let i = 0; i < steps; i++) {
        behavior.frameUpdate(1 / 30);
        particle.velocity.y -= 10 / 30;
        behavior.update(particle, 1 / 30);
        particle.position.addScaledVector(particle.velocity, 1 / 30);
    }
}

describe('ApplyCollision planes', () => {
    const ground = {position: new Vector3(0, 0, 0), normal: new Vector3(0, 2, 0)};

    it('keeps a falling particle on the plane, as a sphere of its size', () => {
        const behavior = new ApplyCollision(undefined, 0.5, {planes: [ground]});
        const particle = falling(1);
        particle.size.set(0.2, 0.2, 0.2);
        drop(behavior, systemAt(false), particle, 120);
        expect(particle.position.y).toBeGreaterThanOrEqual(0.1 - 1e-5);
        // It came to rest on the plane and kept sliding along it.
        expect(particle.position.y).toBeLessThan(0.2);
        expect(particle.velocity.x).toBeCloseTo(1, 6);
    });

    it('bounces back up with `bounce` of the speed into it', () => {
        const behavior = new ApplyCollision(undefined, 0.5, {planes: [ground], radiusScale: 0});
        const particle = falling(0.05);
        particle.velocity.set(0, -4, 0);
        behavior.initialize(particle, systemAt(false));
        behavior.frameUpdate(1 / 30);
        behavior.update(particle, 1 / 30);
        expect(particle.velocity.y).toBeCloseTo(2, 6);
    });

    describe('ends a particle where it touches the plane', () => {
        const DELTA = 0.1;
        /** A particle of radius 0.5 at height `y` that moves by (0.1, -0.4) a step, after one step of the behavior. */
        function hit(y: number, options: object, age = 1): SpriteParticle {
            const particle = falling(y);
            particle.age = age;
            const behavior = new ApplyCollision(undefined, 0.5, {
                planes: [{position: {x: 0, y: 0, z: 0}, normal: {x: 0, y: 1, z: 0}}],
                ...options,
            });
            behavior.update(particle, DELTA);
            return particle;
        }

        it.each([
            ['with all its life lost', {lifetimeLoss: 1}, 1],
            ['with the rest of it lost', {lifetimeLoss: 0.5}, 1],
            ['with less than a step of it left', {lifetimeLoss: 0.5}, 0.95],
        ])('%s', (_name, options, age) => {
            // Half way from 0.7 to 0.3.
            const {position, died} = hit(0.7, options, age);
            expect(position.x).toBeCloseTo(0.05, 6);
            expect(position.y).toBeCloseTo(0.5, 6);
            // So that it does not go on from there.
            expect(died).toBe(true);
        });

        it('or is put on, from behind it', () => {
            expect(hit(0.2, {lifetimeLoss: 1}).position.toArray()).toEqual([0, 0.5, 0]);
        });

        it('but one with life left goes on from where it is', () => {
            expect(hit(0.75, {lifetimeLoss: 0.4}).position.toArray()).toEqual([0, 0.75, 0]);
            // It dies of age in this step, not of the hit.
            expect(hit(0.75, {}, 1.95).position.toArray()).toEqual([0, 0.75, 0]);
        });

        describe('or the first of two that it meets in the step', () => {
            const floor = {position: {x: 0, y: 0, z: 0}, normal: {x: 0, y: 1, z: 0}};
            /** Meets the particle of radius 0.5 where its centre is at `x`. */
            const wall = (x: number) => ({position: {x: x + 0.5, y: 0, z: 0}, normal: {x: -1, y: 0, z: 0}});

            it.each([
                ['the floor', 0.08, [0.05, 0.5]],
                ['a wall', 0.025, [0.025, 0.6]],
                // Against it already, or some way into it, having grown say.
                ['a wall it is at', 0, [0, 0.7]],
                ['a wall it is behind', -0.1, [0, 0.7]],
            ])('%s, whichever is listed first', (_name, x, place) => {
                for (const planes of [
                    [floor, wall(x)],
                    [wall(x), floor],
                ]) {
                    const {age, position} = hit(0.7, {lifetimeLoss: 1, planes});
                    // The other one costs it nothing.
                    expect(age).toBe(3);
                    if (x < 0 && planes[1] === floor) {
                        // Found behind the wall, it is put back on it.
                        expect(position.x).toBeCloseTo(x, 6);
                    } else {
                        expect(position.x).toBeCloseTo(place[0], 6);
                    }
                    expect(position.y).toBeCloseTo(place[1], 6);
                }
            });
        });
    });

    it('takes the planes with the emitter in a world-space system', () => {
        // The emitter is raised by 2, turned upside down and scaled by 3: its local up is world down.
        const matrix = new Matrix4().compose(
            new Vector3(0, 2, 0),
            new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.PI),
            new Vector3(3, 3, 3)
        );
        // A local plane 1 below the emitter facing its local down: in the world, y = 5 facing up.
        const behavior = new ApplyCollision(undefined, 0, {
            planes: [{position: new Vector3(0, -1, 0), normal: new Vector3(0, -1, 0)}],
            radiusScale: 0,
        });
        const particle = falling(6);
        particle.velocity.set(0, -1, 0);
        drop(behavior, systemAt(true, matrix), particle, 90);
        expect(particle.position.y).toBeGreaterThanOrEqual(5 - 1e-5);
        expect(particle.position.y).toBeLessThan(5.1);
    });

    it('ignores the resolver when it has planes', () => {
        const behavior = new ApplyCollision(floor, 1, {
            planes: [{position: new Vector3(0, -10, 0), normal: new Vector3(0, 1, 0)}],
        });
        const particle = falling(-0.1);
        behavior.update(particle, 1 / 60);
        expect(particle.velocity.toArray()).toEqual([1, -4, 0]);
    });

    it.each([
        ['replaced by none', (behavior: ApplyCollision) => (behavior.planes = [])],
        ['taken out of the list', (behavior: ApplyCollision) => (behavior.planes.length = 0)],
    ])('leaves planes behind that are %s, and asks the resolver again', (_name, empty) => {
        const system = systemAt(true);
        for (const stepsBefore of [0, 5]) {
            const behavior = new ApplyCollision(floor, 0, {planes: [{...ground, position: new Vector3(0, 3, 0)}]});
            const particle = falling(6);
            particle.velocity.set(0, 0, 0);
            drop(behavior, system, particle, stepsBefore);
            empty(behavior);
            drop(behavior, system, particle, 90);
            // Through the plane, down to the resolver's floor.
            expect(particle.position.y).toBeLessThan(1);
            expect(particle.position.y).toBeGreaterThan(-1);
        }
    });

    it('writes only the settings that differ from the defaults and reads them back', () => {
        expect(new ApplyCollision(undefined, 1).toJSON()).toEqual({type: 'ApplyCollision', bounce: 1});
        const behavior = new ApplyCollision(undefined, 0.5, {
            planes: [ground],
            dampen: 0.2,
            lifetimeLoss: 0.1,
            radiusScale: 0.01,
        });
        const json = behavior.toJSON();
        expect(json).toEqual({
            type: 'ApplyCollision',
            bounce: 0.5,
            planes: [{position: [0, 0, 0], normal: [0, 2, 0]}],
            dampen: 0.2,
            lifetimeLoss: 0.1,
            radiusScale: 0.01,
        });
        expect((ApplyCollision.fromJSON(json) as ApplyCollision).toJSON()).toEqual(json);
        expect((behavior.clone() as ApplyCollision).toJSON()).toEqual(json);
    });
});
