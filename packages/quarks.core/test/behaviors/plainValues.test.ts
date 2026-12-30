import {
    ApplyForce,
    AxisAngleGenerator,
    ChangeEmitDirection,
    CircleEmitter,
    ColorBySpeed,
    ConeEmitter,
    ConstantValue,
    CustomData,
    DonutEmitter,
    EdgeEmitter,
    EulerGenerator,
    ForceOverLife,
    FrameOverLife,
    Gradient,
    HemisphereEmitter,
    InheritVelocity,
    IntervalValue,
    LimitSpeedOverLife,
    Noise,
    OrbitOverLife,
    PiecewiseBezier,
    RectangleEmitter,
    RotationBySpeed,
    RotationOverLife,
    SizeBySpeed,
    SizeOverLife,
    SphereEmitter,
    Vector3Function,
    VelocityOverLife,
    type ValueInput,
} from '../../src';

const up = {x: 0, y: 1, z: 0};

/** Everything whose constructor takes a number for a generator, made with the same `v` in each. */
const TAKERS: Record<string, (v: never) => {toJSON(): unknown}> = {
    ApplyForce: (v) => new ApplyForce(up, v),
    ForceOverLife: (v) => new ForceOverLife(v, v, v),
    VelocityOverLife: (v) => new VelocityOverLife(v, v, v, v, v, v, 'local', v),
    LimitSpeedOverLife: (v) => new LimitSpeedOverLife(v, 1),
    Noise: (v) => new Noise(v, v, v, v, v),
    OrbitOverLife: (v) => new OrbitOverLife(v),
    RotationOverLife: (v) => new RotationOverLife(v),
    RotationBySpeed: (v) => new RotationBySpeed(v, [0, 1]),
    InheritVelocity: (v) => new InheritVelocity(v),
    ChangeEmitDirection: (v) => new ChangeEmitDirection(v),
    'FrameOverLife startFrame': (v) => new FrameOverLife(new PiecewiseBezier(), {startFrame: v}),
    CustomData: (v) => new CustomData({custom1: {x: v, w: v}, custom2: {y: v, z: v}}),
    Vector3Function: (v) => new Vector3Function(v, v, v),
    EulerGenerator: (v) => new EulerGenerator(v, v, v),
    AxisAngleGenerator: (v) => new AxisAngleGenerator(up, v),
    CircleEmitter: (v) => new CircleEmitter({speed: v}),
    ConeEmitter: (v) => new ConeEmitter({speed: v}),
    DonutEmitter: (v) => new DonutEmitter({speed: v}),
    EdgeEmitter: (v) => new EdgeEmitter({speed: v}),
    HemisphereEmitter: (v) => new HemisphereEmitter({speed: v}),
    RectangleEmitter: (v) => new RectangleEmitter({speed: v}),
    SphereEmitter: (v) => new SphereEmitter({speed: v}),
};

describe.each(Object.entries(TAKERS))('%s', (_, make) => {
    it('takes a number for a constant and a pair for a random range', () => {
        expect(make(2 as never).toJSON()).toEqual(make(new ConstantValue(2) as never).toJSON());
        expect(make([1, 3] as never).toJSON()).toEqual(make(new IntervalValue(1, 3) as never).toJSON());
        expect(make(2 as never).toJSON()).not.toEqual(make([1, 3] as never).toJSON());
    });

    it('refuses anything else at once', () => {
        expect(() => make('2' as never)).toThrow(/^[\w.]+: expected a number, \[min, max\] or a generator, got "2"$/);
    });
});

describe('defaults', () => {
    const zero = new ConstantValue(0);

    it('are what they were', () => {
        const velocity = new VelocityOverLife();
        for (const axis of ['linearX', 'linearY', 'linearZ', 'orbitalX', 'orbitalY', 'orbitalZ', 'radial'] as const) {
            expect(velocity[axis]).toEqual(zero);
        }
        const noise = new Noise(1, 1);
        expect([noise.positionAmount, noise.rotationAmount, noise.scrollSpeed]).toEqual([
            new ConstantValue(1),
            zero,
            zero,
        ]);
        expect(new InheritVelocity().multiplier).toEqual(new ConstantValue(1));
        expect(new ConeEmitter().speed).toEqual(new ConstantValue(1));
        expect(new FrameOverLife(0).startFrame).toBeUndefined();
    });
});

describe('a generator given', () => {
    it('is kept, not copied', () => {
        const speed = new IntervalValue(1, 2);
        expect(new LimitSpeedOverLife(speed, 1).speed).toBe(speed);
        expect(new ConeEmitter({speed}).speed).toBe(speed);
        const axes = new Vector3Function(1, 2, 3);
        expect(new LimitSpeedOverLife(axes, 1).speed).toBe(axes);
    });
});

describe('CustomData', () => {
    it('keeps a stream of generators itself, to be edited in place', () => {
        const custom1 = {x: new ConstantValue(1)};
        expect(new CustomData({custom1}).custom1).toBe(custom1);
    });

    it('leaves the stream a caller wrote plain values into as it was', () => {
        const z = new ConstantValue(4);
        const custom1 = {x: 1, y: [2, 3] as const, z, w: undefined};
        const data = new CustomData({custom1});
        expect(custom1).toEqual({x: 1, y: [2, 3], z, w: undefined});
        expect(data.custom1).toEqual({x: new ConstantValue(1), y: new IntervalValue(2, 3), z});
        expect(data.custom1?.z).toBe(z);
        expect(data.custom2).toBeUndefined();
    });

    it('names the component that is wrong', () => {
        expect(() => new CustomData({custom2: {w: 'x' as never}})).toThrow('custom2.w: expected');
    });
});

describe('FrameOverLife', () => {
    it('takes a number for a frame that stays', () => {
        expect(new FrameOverLife(3).frame).toEqual(new ConstantValue(3));
    });

    it('refuses a pair, which reads as playing from one frame to the other', () => {
        const pair = [0, 16] as const;
        // @ts-expect-error -- the types refuse it too
        expect(() => new FrameOverLife(pair)).toThrow(
            'frame: expected a number, a curve that plays the frames or an IntervalValue for a random one, got [0, 16]'
        );
        const random = new IntervalValue(0, 16);
        expect(new FrameOverLife(random).frame).toBe(random);
    });

    it('takes null for no start frame, as before', () => {
        expect(new FrameOverLife(0, {startFrame: null as never}).startFrame).toBeUndefined();
    });
});

describe('speedRange', () => {
    const makers = [
        (range: never) => new ColorBySpeed(new Gradient(), range),
        (range: never) => new SizeBySpeed(new PiecewiseBezier(), range),
        (range: never) => new RotationBySpeed(1, range),
    ];

    it('takes a pair as the span and keeps an IntervalValue', () => {
        const span = new IntervalValue(0, 5);
        for (const make of makers) {
            expect(make([0, 5] as never).speedRange).toEqual(span);
            expect(make(span as never).speedRange).toBe(span);
        }
    });

    it('keeps an IntervalValue with odd ends, which a file may hold', () => {
        const odd = new IntervalValue('0' as never, undefined as never);
        for (const make of makers) {
            const behavior = make(odd as never);
            expect(behavior.speedRange).toBe(odd);
            expect((behavior.clone() as typeof behavior).speedRange).toEqual(odd);
        }
    });

    it('refuses a plain number, a colour with an a and a b, and nothing', () => {
        for (const make of makers) {
            for (const wrong of [
                5,
                {r: 1, g: 1, b: 1, a: 1},
                new ConstantValue(5),
                {a: 0, b: 5},
                undefined,
                [0, NaN],
            ]) {
                expect(() => make(wrong as never)).toThrow('speedRange: expected [min, max] or an IntervalValue, got');
            }
        }
    });
});

it('leaves settings that need a curve to curves', () => {
    // @ts-expect-error -- a number or a pair says nothing about how the size changes
    const size: SizeOverLife = new SizeOverLife(1 as ValueInput);
    expect(size).toBeInstanceOf(SizeOverLife);
});
