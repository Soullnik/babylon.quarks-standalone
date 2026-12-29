import {
    ApplyForce,
    Behavior,
    BehaviorJSON,
    ClaimLog,
    claimsAsStock,
    ColorOverLife,
    ColorRange,
    ConstantValue,
    EulerGenerator,
    Gradient,
    IntervalValue,
    IParticleSystem,
    logClaims,
    Particle,
    ParticleStore,
    PiecewiseBezier,
    planBehaviorFusion,
    Quaternion,
    RandomBetweenCurves,
    RandomColorBetweenGradient,
    RandomQuatGenerator,
    Rotation3DOverLife,
    runsUpdateAll,
    SizeOverLife,
    SpriteParticle,
    stockBehaviorType,
    Vector3Function,
    Vector4,
} from '../../src';

/** A custom behavior that happens to use a built-in's type string. */
class Impostor implements Behavior {
    type = 'ColorOverLife';
    updates = 0;
    initialize(particle: Particle, system: IParticleSystem): void {}
    update(particle: Particle, delta: number): void {
        this.updates++;
        particle.color.set(0, 1, 0, 1);
    }
    frameUpdate(delta: number): void {}
    toJSON(): BehaviorJSON {
        return {type: this.type};
    }
    clone(): Behavior {
        return new Impostor();
    }
    reset(): void {}
}

/** A subclass of a built-in with its own update. */
class Tinted extends ColorOverLife {
    update(particle: Particle, delta: number): void {
        super.update(particle, delta);
        particle.color.x = 0;
    }
}

/** A subclass of a built-in that keeps its update: it only adds a field. Still custom. */
class Named extends ColorOverLife {
    label = 'named';
}

const gradient = () =>
    new Gradient(
        [
            [{r: 1, g: 0, b: 0}, 0],
            [{r: 1, g: 0, b: 0}, 1],
        ],
        [
            [1, 0],
            [1, 1],
        ]
    );

function pool(count: number): SpriteParticle[] {
    const store = new ParticleStore(count);
    const particles: SpriteParticle[] = [];
    for (let i = 0; i < count; i++) {
        const particle = new SpriteParticle(store, i);
        particle.life = 2;
        particle.age = 1;
        particle.startColor.set(1, 1, 1, 1);
        particle.color.set(1, 1, 1, 1);
        particles.push(particle);
    }
    return particles;
}

/** Runs `behaviors` one step as a renderer does with the plan. */
function step(behaviors: Behavior[], particles: SpriteParticle[]): void {
    for (const s of planBehaviorFusion(behaviors)) {
        if (s.run) {
            s.run(behaviors, particles, particles.length, 0.1);
        } else {
            for (const p of particles) s.behaviors[0].update(p, 0.1);
        }
    }
}

describe('stockBehaviorType', () => {
    it('names a built-in that runs its own update', () => {
        expect(stockBehaviorType(new ColorOverLife(gradient()))).toBe('ColorOverLife');
        expect(stockBehaviorType(new ApplyForce({x: 0, y: 1, z: 0}, new ConstantValue(1)))).toBe('ApplyForce');
    });

    it('treats every subclass as custom: compiled code inlines helpers a subclass may override', () => {
        expect(stockBehaviorType(new Named(gradient()))).toBeUndefined();
    });

    it('treats a borrowed type string, an overriding subclass and a replaced update as custom', () => {
        expect(stockBehaviorType(new Impostor())).toBeUndefined();
        expect(stockBehaviorType(new Tinted(gradient()))).toBeUndefined();
        const patched = new ColorOverLife(gradient());
        patched.update = () => {};
        expect(stockBehaviorType(patched)).toBeUndefined();
        const helper = new ColorOverLife(gradient()) as ColorOverLife & {reset: () => void};
        helper.reset = () => {};
        expect(stockBehaviorType(helper)).toBeUndefined();
        const unknown = new Impostor();
        unknown.type = 'toString';
        expect(stockBehaviorType(unknown)).toBeUndefined();
    });
});

describe('fusion by implementation', () => {
    it('runs a custom behavior with a built-in type string as its own code', () => {
        const impostor = new Impostor();
        const particles = pool(4);
        const steps = planBehaviorFusion([impostor]);
        expect(steps).toHaveLength(1);
        expect(steps[0].run).toBeUndefined();
        step([impostor], particles);
        expect(impostor.updates).toBe(4);
        expect([particles[0].color.x, particles[0].color.y]).toEqual([0, 1]);
    });

    it("runs a subclass's own update instead of the built-in's compiled code", () => {
        const particles = pool(3);
        const behaviors = [new Tinted(gradient())];
        expect(planBehaviorFusion(behaviors)[0].run).toBeUndefined();
        step(behaviors, particles);
        expect(particles.map((p) => p.color.x)).toEqual([0, 0, 0]);
    });

    it('runs a subclass that keeps the update through its own pass, with the same result', () => {
        const particles = pool(3);
        const behaviors = [new Named(gradient())];
        expect(planBehaviorFusion(behaviors)[0].run).toBeUndefined();
        step(behaviors, particles);
        expect(particles.map((p) => [p.color.x, p.color.y])).toEqual([
            [1, 0],
            [1, 0],
            [1, 0],
        ]);
    });

    it('keeps the order around a custom behavior between built-ins', () => {
        const a = new ColorOverLife(gradient());
        const b = new Impostor();
        const c = new ApplyForce({x: 0, y: 1, z: 0}, new ConstantValue(1));
        const steps = planBehaviorFusion([a, b, c]);
        expect(steps.map((s) => [s.behaviors.length, s.run !== undefined])).toEqual([
            [1, true],
            [1, false],
            [1, true],
        ]);
    });

    it('does not share a compiled pass between a built-in and an impostor of its type', () => {
        // The pass cache is keyed by the run's shape: an impostor never gets the built-in's code.
        expect(planBehaviorFusion([new ColorOverLife(gradient())])[0].run).toBeDefined();
        expect(planBehaviorFusion([new Impostor()])[0].run).toBeUndefined();
    });
});

describe('runsUpdateAll', () => {
    /** Overrides both: its own updateAll is the one to run. */
    class Both extends ColorOverLife {
        update(particle: Particle, delta: number): void {}
        updateAll(particles: Array<Particle>, count: number, delta: number): void {}
    }

    it('calls updateAll only when it is defined no higher than update', () => {
        expect(runsUpdateAll(new ColorOverLife(gradient()))).toBe(true);
        expect(runsUpdateAll(new Named(gradient()))).toBe(true);
        expect(runsUpdateAll(new Both(gradient()))).toBe(true);
        // Overrides update only: the inherited updateAll would skip the override.
        expect(runsUpdateAll(new Tinted(gradient()))).toBe(false);
        expect(runsUpdateAll(new Impostor())).toBe(false);
        const patched = new ColorOverLife(gradient());
        patched.update = () => {};
        expect(runsUpdateAll(patched)).toBe(false);
    });

    it('calls update when it is bound on the instance, and updateAll of an Object.create copy', () => {
        class Bound extends ColorOverLife {
            constructor() {
                super(gradient());
                this.update = this.update.bind(this);
            }
        }
        // Calling update is always correct; updateAll is only a faster equivalent.
        expect(runsUpdateAll(new Bound())).toBe(false);
        const created = Object.create(ColorOverLife.prototype) as ColorOverLife;
        expect(runsUpdateAll(created)).toBe(true);
    });

    it('is decided when the plan is built', () => {
        const steps = planBehaviorFusion([new Impostor(), new Tinted(gradient())]);
        expect(steps.map((step) => step.updateAll)).toEqual([false, false]);
    });
});

describe('the slots a behavior claims of the generator memory', () => {
    it('are those of a built-in unless its initialize is another', () => {
        class Moody extends ColorOverLife {
            initialize(): void {}
        }
        const patched = new ColorOverLife(gradient());
        patched.initialize = () => {};
        const stock = [new ColorOverLife(gradient()), new Named(gradient()), new Tinted(gradient())];
        expect(stock.map(claimsAsStock)).toEqual([true, true, true]);
        expect([new Moody(gradient()), patched, new Impostor()].map(claimsAsStock)).toEqual([false, false, false]);
    });

    it('are logged with who claimed them, for the memory asked about', () => {
        const range = () => new IntervalValue(1, 3);
        const color = new ColorRange(new Vector4(), new Vector4(1, 1, 1, 1));
        const mix = new RandomColorBetweenGradient(gradient(), gradient());
        const curves = new RandomBetweenCurves(new PiecewiseBezier(), new PiecewiseBezier());
        const [x, y, z, a, quaternion] = [range(), range(), range(), range(), new RandomQuatGenerator()];
        const turn = new Rotation3DOverLife(new EulerGenerator(a, curves, new ConstantValue(0)), {
            integration: 'angles',
        });
        const behaviors: Behavior[] = [
            new SizeOverLife(new Vector3Function(x, y, z)),
            turn,
            new ColorOverLife(color as unknown as ColorOverLife['color']),
            new ColorOverLife(mix),
            new Rotation3DOverLife(quaternion),
        ];
        const particle = new SpriteParticle(new ParticleStore(1), 0);
        particle.rotation = new Quaternion();
        const log: ClaimLog = {memory: particle.memory, count: 0, holders: [], slots: [], sizes: []};
        expect(logClaims(log)).toBeUndefined();
        for (const behavior of behaviors) {
            behavior.initialize(particle, {} as IParticleSystem);
        }
        range().startGen([]);
        expect(logClaims(undefined)).toBe(log);
        range().startGen(particle.memory);
        expect(log.count).toBe(9);
        const holders = [x, y, z, a, curves, turn._angles, color, mix, quaternion];
        expect(log.holders.map((holder) => holders.indexOf(holder as IntervalValue))).toEqual([
            0, 1, 2, 3, 4, 5, 6, 7, 8,
        ]);
        expect(log.slots).toEqual([0, 1, 2, 3, 4, 5, 8, 9, 10]);
        expect(log.slots).toEqual(holders.map(({indexCount}) => indexCount));
        expect(log.sizes).toEqual([1, 1, 1, 1, 1, 3, 1, 1, 4]);
        expect(particle.memory).toHaveLength(15);
    });
});
