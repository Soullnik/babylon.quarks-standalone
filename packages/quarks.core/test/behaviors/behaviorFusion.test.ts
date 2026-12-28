import {
    ApplyForce,
    AxisAngleGenerator,
    Behavior,
    Bezier,
    ColorBySpeed,
    ColorOverLife,
    ConstantValue,
    createSeededRandom,
    CustomData,
    ForceOverLife,
    FrameOverLife,
    Gradient,
    GravityForce,
    IntervalValue,
    IParticleSystem,
    LimitSpeedOverLife,
    Matrix4,
    Noise,
    OrbitOverLife,
    Particle,
    ParticleStore,
    PiecewiseBezier,
    planBehaviorFusion,
    Quaternion,
    Rotation3DOverLife,
    RotationBySpeed,
    RotationOverLife,
    SizeBySpeed,
    SizeOverLife,
    SpeedOverLife,
    SpriteParticle,
    Vector3,
    Vector3Function,
    VelocityOverLife,
    WidthOverLength,
    withRandomSource,
} from '../../src';

const system = {
    worldSpace: false,
    emitter: {matrixWorld: new Matrix4()},
} as unknown as IParticleSystem;

function makePool(count: number): SpriteParticle[] {
    const store = new ParticleStore(count);
    const particles: SpriteParticle[] = [];
    for (let i = 0; i < count; i++) {
        const particle = new SpriteParticle(store, i);
        particle.life = 2;
        particle.age = (i / count) * 2;
        particle.position.set(i * 0.5 - 2, i * -0.25 + 1, i * 0.125);
        particle.velocity.set(1 + i * 0.5, -2 + i * 0.25, 0.5 * i);
        particle.startSize.set(1 + i * 0.1, 1, 1);
        particle.startColor.set(1, 0.5, 0.25, 1);
        particle.color.set(1, 1, 1, 1);
        particle.rotation = i * 0.1;
        particles.push(particle);
    }
    return particles;
}

function snapshot(particles: Particle[]): number[] {
    const values: number[] = [];
    for (const p of particles) {
        values.push(
            p.position.x,
            p.position.y,
            p.position.z,
            p.velocity.x,
            p.velocity.y,
            p.velocity.z,
            p.size.x,
            p.size.y,
            p.size.z,
            p.color.x,
            p.color.y,
            p.color.z,
            p.color.w,
            p.uvTile,
            p.speedModifier,
            typeof p.rotation === 'number' ? p.rotation : 0
        );
    }
    return values;
}

const DELTA = 1 / 60;
const COUNT = 8;

/** The behaviors this suite expects to be merged into one loop. */
const makeFusable = (): Behavior[] => [
    new ColorOverLife(new Gradient()),
    new SizeOverLife(new PiecewiseBezier([[new Bezier(1, 0.8, 0.4, 0), 0]])),
    new ApplyForce(new Vector3(0, -1, 0), new ConstantValue(9.8)),
    new RotationOverLife(new ConstantValue(1.5)),
    new FrameOverLife(new PiecewiseBezier([[new Bezier(0, 1, 2, 3), 0]])),
    new SpeedOverLife(new PiecewiseBezier([[new Bezier(1, 0.7, 0.4, 0.2), 0]])),
];

/** Applies a plan the way ParticleSystem.simulateStep does. */
function runPlan(behaviors: Behavior[], particles: Particle[], delta: number): void {
    for (const step of planBehaviorFusion(behaviors)) {
        for (const behavior of step.behaviors) behavior.frameUpdate(delta);
        if (step.run !== undefined) {
            step.run(behaviors, particles, particles.length, delta);
            continue;
        }
        const behavior = step.behaviors[0];
        if (behavior.updateAll !== undefined) {
            behavior.updateAll(particles, particles.length, delta);
        } else {
            for (const particle of particles) {
                if (particle.age < particle.life) behavior.update(particle, delta);
            }
        }
    }
}

/** Applies every behavior as its own pass, which is what fusion replaces. */
function runSeparately(behaviors: Behavior[], particles: Particle[], delta: number): void {
    for (const behavior of behaviors) {
        behavior.frameUpdate(delta);
        if (behavior.updateAll !== undefined) {
            behavior.updateAll(particles, particles.length, delta);
        } else {
            for (const particle of particles) {
                if (particle.age < particle.life) behavior.update(particle, delta);
            }
        }
    }
}

describe('behavior fusion', () => {
    it('merges a consecutive run into a single compiled pass', () => {
        const steps = planBehaviorFusion(makeFusable());
        expect(steps).toHaveLength(1);
        expect(steps[0].run).toBeDefined();
        expect(steps[0].behaviors).toHaveLength(6);
    });

    it('produces the same result as running each behavior separately', () => {
        const fusedBehaviors = makeFusable();
        const separateBehaviors = makeFusable();
        const fused = makePool(COUNT);
        const separate = makePool(COUNT);
        for (const p of fused) for (const b of fusedBehaviors) b.initialize(p, system);
        for (const p of separate) for (const b of separateBehaviors) b.initialize(p, system);

        for (let frame = 0; frame < 3; frame++) {
            runPlan(fusedBehaviors, fused, DELTA);
            runSeparately(separateBehaviors, separate, DELTA);
            for (let i = 0; i < COUNT; i++) {
                fused[i].age += DELTA;
                separate[i].age += DELTA;
            }
        }

        const expected = snapshot(separate);
        const actual = snapshot(fused);
        for (let i = 0; i < expected.length; i++) {
            expect(actual[i]).toBeCloseTo(expected[i], 6);
        }
    });

    it('keeps an unknown behavior on its own pass, in its original place', () => {
        const before = new ColorOverLife(new Gradient());
        // Not fusable, and inert for sprite particles.
        const middle = new WidthOverLength(new PiecewiseBezier([[new Bezier(1, 1, 1, 1), 0]]));
        const afterA = new ApplyForce(new Vector3(0, -1, 0), new ConstantValue(9.8));
        const afterB = new SpeedOverLife(new PiecewiseBezier([[new Bezier(1, 1, 1, 1), 0]]));

        const steps = planBehaviorFusion([before, middle, afterA, afterB]);
        expect(steps).toHaveLength(3);
        // A lone recognised behavior is still compiled: it gains the column access.
        expect(steps[0].behaviors).toEqual([before]);
        expect(steps[0].run).toBeDefined();
        expect(steps[1].behaviors).toEqual([middle]);
        expect(steps[1].run).toBeUndefined();
        expect(steps[2].behaviors).toEqual([afterA, afterB]);
        expect(steps[2].run).toBeDefined();
    });

    it('matches the separate path when an unknown behavior splits the run', () => {
        const build = (): Behavior[] => [
            new ColorOverLife(new Gradient()),
            new SizeOverLife(new PiecewiseBezier([[new Bezier(1, 0.8, 0.4, 0), 0]])),
            new Noise(new ConstantValue(0), new ConstantValue(0)), // not fusable, and inert here
            new ApplyForce(new Vector3(0, -1, 0), new ConstantValue(9.8)),
            new SpeedOverLife(new PiecewiseBezier([[new Bezier(1, 0.7, 0.4, 0.2), 0]])),
        ];
        const fusedBehaviors = build();
        const separateBehaviors = build();
        const fused = makePool(COUNT);
        const separate = makePool(COUNT);
        for (const p of fused) for (const b of fusedBehaviors) b.initialize(p, system);
        for (const p of separate) for (const b of separateBehaviors) b.initialize(p, system);

        runPlan(fusedBehaviors, fused, DELTA);
        runSeparately(separateBehaviors, separate, DELTA);

        const expected = snapshot(separate);
        const actual = snapshot(fused);
        for (let i = 0; i < expected.length; i++) {
            expect(actual[i]).toBeCloseTo(expected[i], 6);
        }
    });

    it('handles a vector-valued SizeOverLife inside a fused run', () => {
        const build = (): Behavior[] => [
            new ColorOverLife(new Gradient()),
            new SizeOverLife(new Vector3Function(new ConstantValue(0.5), new ConstantValue(2), new ConstantValue(3))),
        ];
        const fusedBehaviors = build();
        const separateBehaviors = build();
        const fused = makePool(COUNT);
        const separate = makePool(COUNT);
        for (const p of fused) for (const b of fusedBehaviors) b.initialize(p, system);
        for (const p of separate) for (const b of separateBehaviors) b.initialize(p, system);

        runPlan(fusedBehaviors, fused, DELTA);
        runSeparately(separateBehaviors, separate, DELTA);

        expect(snapshot(fused)).toEqual(snapshot(separate));
        expect(fused[0].size.y).toBeCloseTo(separate[0].size.y, 6);
    });

    it('skips dead particles', () => {
        const behaviors = makeFusable();
        const particles = makePool(4);
        for (const p of particles) for (const b of behaviors) b.initialize(p, system);
        particles[1].age = particles[1].life;
        const frozen = particles[1].velocity.y;
        runPlan(behaviors, particles, DELTA);
        expect(particles[1].velocity.y).toBe(frozen);
        expect(particles[0].velocity.y).not.toBe(frozen);
    });

    it('picks up a generator swapped after the plan was built', () => {
        const size = new SizeOverLife(new PiecewiseBezier([[new Bezier(0, 0, 0, 0), 0]]));
        const behaviors: Behavior[] = [new ColorOverLife(new Gradient()), size];
        const particles = makePool(2);
        for (const p of particles) for (const b of behaviors) b.initialize(p, system);

        runPlan(behaviors, particles, DELTA);
        expect(particles[0].size.x).toBeCloseTo(0, 6);

        size.size = new PiecewiseBezier([[new Bezier(1, 1, 1, 1), 0]]);
        for (const p of particles) size.initialize(p);
        runPlan(behaviors, particles, DELTA);
        expect(particles[0].size.x).toBeCloseTo(particles[0].startSize.x, 6);
    });

    it('gives particles alive when a random range is swapped in its middle, as the separate path does', () => {
        const results = [runPlan, runSeparately].map((run) => {
            const turn = new RotationOverLife(new ConstantValue(1));
            const behaviors: Behavior[] = [new ColorOverLife(new Gradient()), turn];
            const particles = makePool(2);
            for (const p of particles) for (const b of behaviors) b.initialize(p, system);
            const range = new IntervalValue(2, 4);
            range.startGen([]);
            turn.angularVelocity = range;
            run(behaviors, particles, DELTA);
            return snapshot(particles);
        });
        expect(results[0]).toEqual(results[1]);
        expect(results[0][15]).toBeCloseTo(3 * DELTA);
    });

    it('keeps FrameOverLife with non-bezier generators fused and updating uvTile', () => {
        const build = (): Behavior[] => [new ColorOverLife(new Gradient()), new FrameOverLife(new ConstantValue(2))];
        const fusedBehaviors = build();
        const separateBehaviors = build();
        const fused = makePool(COUNT);
        const separate = makePool(COUNT);
        for (const p of fused) for (const b of fusedBehaviors) b.initialize(p, system);
        for (const p of separate) for (const b of separateBehaviors) b.initialize(p, system);

        expect(planBehaviorFusion(fusedBehaviors)).toHaveLength(1);

        runPlan(fusedBehaviors, fused, DELTA);
        runSeparately(separateBehaviors, separate, DELTA);

        expect(snapshot(fused)).toEqual(snapshot(separate));
        expect(fused.some((particle) => particle.uvTile !== 0)).toBe(true);
    });
    it('turns mesh particles about their own rotation axis, as the separate path does', () => {
        const build = (): Behavior[] => [
            new RotationOverLife(new ConstantValue(2.5)),
            new SizeOverLife(new PiecewiseBezier([[new Bezier(1, 1, 1, 1), 0]])),
        ];
        const fusedBehaviors = build();
        const separateBehaviors = build();
        const fused = makePool(COUNT);
        const separate = makePool(COUNT);
        for (const pool of [fused, separate]) {
            pool.forEach((p, i) => {
                p.rotation = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), i * 0.3);
                // Every other particle keeps the default Z.
                p.rotationAxis = i % 2 === 0 ? new Vector3(i, 1, -0.5 * i).normalize() : null;
            });
        }
        for (const p of fused) for (const b of fusedBehaviors) b.initialize(p, system);
        for (const p of separate) for (const b of separateBehaviors) b.initialize(p, system);
        expect(planBehaviorFusion(fusedBehaviors)).toHaveLength(1);

        for (let frame = 0; frame < 3; frame++) {
            runPlan(fusedBehaviors, fused, DELTA);
            runSeparately(separateBehaviors, separate, DELTA);
        }
        for (let i = 0; i < COUNT; i++) {
            const a = fused[i].rotation as Quaternion;
            const b = separate[i].rotation as Quaternion;
            expect([a.x, a.y, a.z, a.w].map((n) => +n.toFixed(5))).toEqual(
                [b.x, b.y, b.z, b.w].map((n) => +n.toFixed(5))
            );
            const da = fused[i].angularVelocity as Quaternion;
            const db = separate[i].angularVelocity as Quaternion;
            expect([da.x, da.y, da.z, da.w].map((n) => +n.toFixed(5))).toEqual(
                [db.x, db.y, db.z, db.w].map((n) => +n.toFixed(5))
            );
            // The axis itself is left where it was.
            const axis = fused[i].rotationAxis;
            if (axis)
                expect(
                    axis
                        .clone()
                        .applyQuaternion(a)
                        .distanceTo(
                            axis
                                .clone()
                                .applyQuaternion(new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), i * 0.3))
                        )
                ).toBeLessThan(1e-5);
        }
    });

    it('matches the separate path for the quaternion behaviors', () => {
        // A rotated, scaled, off-origin emitter, so the world/local conversions
        // and the orbit pivot are all doing something.
        const matrixWorld = new Matrix4().compose(
            new Vector3(3, -1, 2),
            new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 0.7),
            new Vector3(2, 2, 2)
        );
        const worldSystem = {worldSpace: true, emitter: {matrixWorld}} as unknown as IParticleSystem;

        const build = (): Behavior[] => [
            new OrbitOverLife(new PiecewiseBezier([[new Bezier(1.5, 1.2, 0.9, 0.6), 0]]), new Vector3(0, 1, 0)),
            new VelocityOverLife(
                new ConstantValue(0.5),
                new ConstantValue(-1),
                new ConstantValue(0.25),
                new ConstantValue(0.8),
                new ConstantValue(0),
                new ConstantValue(0.3),
                'local'
            ),
            new Rotation3DOverLife(new AxisAngleGenerator(new Vector3(0, 0, 1), new ConstantValue(2))),
        ];
        const fusedBehaviors = build();
        const separateBehaviors = build();
        const fused = makePool(COUNT);
        const separate = makePool(COUNT);
        const startPositions = fused.map((p) => p.position.clone());
        // Rotation3DOverLife only touches particles that rotate by quaternion.
        for (const p of [...fused, ...separate]) {
            p.rotation = new Quaternion();
        }
        for (const p of fused) for (const b of fusedBehaviors) b.initialize(p, worldSystem);
        for (const p of separate) for (const b of separateBehaviors) b.initialize(p, worldSystem);

        expect(planBehaviorFusion(fusedBehaviors)).toHaveLength(1);

        for (let frame = 0; frame < 3; frame++) {
            runPlan(fusedBehaviors, fused, DELTA);
            runSeparately(separateBehaviors, separate, DELTA);
            for (let i = 0; i < COUNT; i++) {
                fused[i].age += DELTA;
                separate[i].age += DELTA;
            }
        }

        const expected = snapshot(separate);
        const actual = snapshot(fused);
        for (let i = 0; i < expected.length; i++) {
            expect(actual[i]).toBeCloseTo(expected[i], 6);
        }
        for (let i = 0; i < COUNT; i++) {
            const a = fused[i].rotation as Quaternion;
            const b = separate[i].rotation as Quaternion;
            expect(a.x).toBeCloseTo(b.x, 6);
            expect(a.y).toBeCloseTo(b.y, 6);
            expect(a.z).toBeCloseTo(b.z, 6);
            expect(a.w).toBeCloseTo(b.w, 6);
            // ...and actually turned, rather than matching at the identity.
            expect(a.w).toBeLessThan(1);
            // ...and the particles actually moved, so the match is not two
            // no-ops agreeing with each other.
            expect(fused[i].position.distanceTo(startPositions[i])).toBeGreaterThan(1e-3);
        }
    });

    it.each([
        ['local', false],
        ['world', true],
    ])('matches the separate path for VelocityOverLife radial and orbital offset in %s space', (_, worldSpace) => {
        const matrixWorld = new Matrix4().compose(
            new Vector3(3, -1, 2),
            new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 0.7),
            new Vector3(2, 2, 2)
        );
        const ps = {worldSpace, emitter: {matrixWorld}} as unknown as IParticleSystem;
        const build = (): Behavior[] => [
            new VelocityOverLife(
                new ConstantValue(0.5),
                new ConstantValue(0),
                new ConstantValue(0),
                new ConstantValue(0.4),
                new ConstantValue(0.8),
                new ConstantValue(0),
                'local',
                new PiecewiseBezier([[new Bezier(1, 0.5, -0.5, -1), 0]]),
                new Vector3(1, 0.5, -2)
            ),
        ];
        const fusedBehaviors = build();
        const separateBehaviors = build();
        const fused = makePool(COUNT);
        const separate = makePool(COUNT);
        const start = fused.map((p) => p.position.clone());
        for (const p of fused) for (const b of fusedBehaviors) b.initialize(p, ps);
        for (const p of separate) for (const b of separateBehaviors) b.initialize(p, ps);
        expect(planBehaviorFusion(fusedBehaviors)).toHaveLength(1);

        for (let frame = 0; frame < 3; frame++) {
            runPlan(fusedBehaviors, fused, DELTA);
            runSeparately(separateBehaviors, separate, DELTA);
            for (let i = 0; i < COUNT; i++) {
                fused[i].age += DELTA;
                separate[i].age += DELTA;
            }
        }

        const expected = snapshot(separate);
        const actual = snapshot(fused);
        for (let i = 0; i < expected.length; i++) {
            expect(actual[i]).toBeCloseTo(expected[i], 6);
        }
        expect(fused[0].position.distanceTo(start[0])).toBeGreaterThan(1e-3);
    });

    it('matches the separate path for the force and by-speed behaviors', () => {
        const build = (): Behavior[] => [
            new ForceOverLife(new ConstantValue(1), new ConstantValue(-2), new ConstantValue(0.5)),
            new LimitSpeedOverLife(new PiecewiseBezier([[new Bezier(2, 2, 2, 2), 0]]), 0.5),
            new GravityForce(new Vector3(0, 5, 0), 4),
            new ColorBySpeed(new Gradient(), new IntervalValue(0, 5)),
            new SizeBySpeed(new PiecewiseBezier([[new Bezier(1, 0.8, 0.4, 0), 0]]), new IntervalValue(0, 5)),
            new RotationBySpeed(new ConstantValue(2), new IntervalValue(0, 5)),
            new ApplyForce(new Vector3(1, 0, 0), new IntervalValue(1, 3)),
        ];
        const fusedBehaviors = build();
        const separateBehaviors = build();
        const fused = makePool(COUNT);
        const separate = makePool(COUNT);
        for (const p of [...fused, ...separate]) p.startSpeed = 1 + p.position.x * 0.3;
        // Both pools roll the same per-particle force.
        withRandomSource(createSeededRandom(3), () => {
            for (const p of fused) for (const b of fusedBehaviors) b.initialize(p, system);
        });
        withRandomSource(createSeededRandom(3), () => {
            for (const p of separate) for (const b of separateBehaviors) b.initialize(p, system);
        });

        expect(planBehaviorFusion(fusedBehaviors)).toHaveLength(1);

        for (let frame = 0; frame < 3; frame++) {
            runPlan(fusedBehaviors, fused, DELTA);
            runSeparately(separateBehaviors, separate, DELTA);
            for (let i = 0; i < COUNT; i++) {
                fused[i].age += DELTA;
                separate[i].age += DELTA;
            }
        }

        const expected = snapshot(separate);
        const actual = snapshot(fused);
        for (let i = 0; i < expected.length; i++) {
            expect(actual[i]).toBeCloseTo(expected[i], 6);
        }
    });

    it.each([
        ['world-space', true],
        ['local-space', false],
    ])(
        'matches the separate path for forces in both spaces, scaled or not, %s system, emitter turned and scaled',
        (_name, worldSpace) => {
            const matrixWorld = new Matrix4().compose(
                new Vector3(3, -1, 2),
                new Quaternion().setFromAxisAngle(new Vector3(1, 1, 0).normalize(), 0.9),
                new Vector3(2, 0.5, 1.5)
            );
            const turned = {worldSpace, emitter: {matrixWorld}, motionScale: 1.5} as unknown as IParticleSystem;
            const build = (): Behavior[] => [
                new ForceOverLife(new ConstantValue(1), new ConstantValue(-2), new ConstantValue(0.5), 'local'),
                new ForceOverLife(
                    new PiecewiseBezier([[new Bezier(0, 1, 2, 3), 0]]),
                    new ConstantValue(0),
                    new ConstantValue(1)
                ),
                new ApplyForce(new Vector3(1, 0, 0), new IntervalValue(1, 3), 'local'),
                new ApplyForce(new Vector3(0, -1, 0), new ConstantValue(2)),
                // Forces that keep their world strength, as gravity.
                new ForceOverLife(
                    new ConstantValue(0.5),
                    new ConstantValue(-1),
                    new ConstantValue(0),
                    'local',
                    false,
                    false
                ),
                new ForceOverLife(
                    new ConstantValue(0),
                    new ConstantValue(-3),
                    new ConstantValue(0.2),
                    'world',
                    false,
                    false
                ),
                new ApplyForce(new Vector3(0, -1, 0), new ConstantValue(1.5), 'world', false),
                new LimitSpeedOverLife(
                    new Vector3Function(new ConstantValue(0.5), new IntervalValue(0.2, 1), new ConstantValue(0.3)),
                    0.5
                ),
                new LimitSpeedOverLife(
                    new Vector3Function(new ConstantValue(1), new ConstantValue(0.4), new ConstantValue(0.6)),
                    0.5,
                    'world'
                ),
            ];
            const fusedBehaviors = build();
            const separateBehaviors = build();
            const fused = makePool(COUNT);
            const separate = makePool(COUNT);
            withRandomSource(createSeededRandom(5), () => {
                for (const p of fused) for (const b of fusedBehaviors) b.initialize(p, turned);
            });
            withRandomSource(createSeededRandom(5), () => {
                for (const p of separate) for (const b of separateBehaviors) b.initialize(p, turned);
            });
            expect(planBehaviorFusion(fusedBehaviors)).toHaveLength(1);
            const before = snapshot(separate);

            for (let frame = 0; frame < 3; frame++) {
                runPlan(fusedBehaviors, fused, DELTA);
                runSeparately(separateBehaviors, separate, DELTA);
            }

            const expected = snapshot(separate);
            const actual = snapshot(fused);
            expect(expected).not.toEqual(before);
            for (let i = 0; i < expected.length; i++) {
                expect(actual[i]).toBeCloseTo(expected[i], 6);
            }
        }
    );

    it('matches the separate path for custom data', () => {
        const build = (): Behavior[] => [
            new SizeOverLife(new PiecewiseBezier([[new Bezier(1, 0.8, 0.4, 0), 0]])),
            new CustomData({
                custom1: {x: new PiecewiseBezier([[new Bezier(0, 0.3, 0.7, 1), 0]]), z: new IntervalValue(2, 5)},
                custom2: {y: new ConstantValue(0.5)},
            }),
            new CustomData({custom2: {w: new IntervalValue(-1, 1)}}),
        ];
        const fusedBehaviors = build();
        const separateBehaviors = build();
        const fused = makePool(COUNT);
        const separate = makePool(COUNT);
        withRandomSource(createSeededRandom(5), () => {
            for (const p of fused) for (const b of fusedBehaviors) b.initialize(p, system);
        });
        withRandomSource(createSeededRandom(5), () => {
            for (const p of separate) for (const b of separateBehaviors) b.initialize(p, system);
        });

        const plan = planBehaviorFusion(fusedBehaviors);
        expect(plan).toHaveLength(1);
        expect(plan[0].run).toBeDefined();

        for (let frame = 0; frame < 3; frame++) {
            runPlan(fusedBehaviors, fused, DELTA);
            runSeparately(separateBehaviors, separate, DELTA);
            for (let i = 0; i < COUNT; i++) {
                fused[i].age += DELTA;
                separate[i].age += DELTA;
            }
        }

        const streams = (particles: Particle[]) =>
            particles.flatMap((p) => [...p.customData1!.toArray(), ...p.customData2!.toArray()]);
        const expected = streams(separate);
        const actual = streams(fused);
        expect(expected.some((v) => v !== 0)).toBe(true);
        for (let i = 0; i < expected.length; i++) {
            expect(actual[i]).toBeCloseTo(expected[i], 6);
        }
    });
});

describe('fused separate-axes speed limit', () => {
    it('clamps each axis as the behavior does on its own', () => {
        const build = (): Behavior[] => [
            new ForceOverLife(new ConstantValue(0), new ConstantValue(0), new ConstantValue(0)),
            new LimitSpeedOverLife(
                new Vector3Function(new ConstantValue(0.5), new ConstantValue(0.25), new ConstantValue(1)),
                1
            ),
        ];
        const fusedBehaviors = build();
        const separateBehaviors = build();
        const fused = makePool(COUNT);
        const separate = makePool(COUNT);
        for (const p of fused) {
            p.age = 0;
            for (const b of fusedBehaviors) b.initialize(p, system);
        }
        for (const p of separate) {
            p.age = 0;
            for (const b of separateBehaviors) b.initialize(p, system);
        }
        expect(planBehaviorFusion(fusedBehaviors)).toHaveLength(1);
        for (let frame = 0; frame < 60; frame++) {
            runPlan(fusedBehaviors, fused, DELTA);
            runSeparately(separateBehaviors, separate, DELTA);
        }
        for (let i = 0; i < COUNT; i++) {
            const v = fused[i].velocity;
            expect(Math.abs(v.x)).toBeLessThanOrEqual(0.5 + 1e-3);
            expect(Math.abs(v.y)).toBeLessThanOrEqual(0.25 + 1e-3);
            expect(Math.abs(v.z)).toBeLessThanOrEqual(1 + 1e-3);
            expect(v.x).toBeCloseTo(separate[i].velocity.x, 6);
            expect(v.y).toBeCloseTo(separate[i].velocity.y, 6);
            expect(v.z).toBeCloseTo(separate[i].velocity.z, 6);
        }
        // The largest starting component keeps its sign while it is cut down.
        expect(fused[COUNT - 1].velocity.x).toBeGreaterThan(0.49);
    });
});
