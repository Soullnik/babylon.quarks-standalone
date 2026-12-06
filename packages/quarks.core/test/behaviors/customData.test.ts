import {
    BehaviorFromJSON,
    Bezier,
    ConstantValue,
    CustomData,
    CustomDataJSON,
    IntervalValue,
    IParticleSystem,
    ParticleStore,
    PiecewiseBezier,
    SpriteParticle,
    TrailParticle,
} from '../../src';

const system = {} as IParticleSystem;

/** A curve from `a` at birth to `b` at death. */
const ramp = (a: number, b: number) =>
    new PiecewiseBezier([[new Bezier(a, a + (b - a) / 3, a + (2 * (b - a)) / 3, b), 0]]);

describe('custom data columns', () => {
    it('are not kept until a particle reads them, and start at zero', () => {
        const store = new ParticleStore(4);
        const particle = new SpriteParticle(store, 2);
        expect(store.customData.length).toBe(0);
        expect(store.previousCustomData.length).toBe(0);
        expect([...particle.customData1.toArray([])]).toEqual([0, 0, 0, 0]);
        expect(store.customData.length).toBe(4 * ParticleStore.CUSTOM_DATA_STRIDE);
        expect(store.previousCustomData.length).toBe(4 * ParticleStore.CUSTOM_DATA_STRIDE);
        expect(store.keepCustomData()).toBe(false);
        particle.customData1.set(1, 2, 3, 4);
        particle.customData2.set(5, 6, 7, 8);
        expect([...store.customData.subarray(16, 24)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    });

    it('follow the particle when the store grows or swaps rows', () => {
        for (const make of [
            (s: ParticleStore, i: number) => new SpriteParticle(s, i),
            (s: ParticleStore, i: number) => new TrailParticle(s, i),
        ]) {
            const store = new ParticleStore(1);
            const a = make(store, 0);
            a.customData2.set(1, 2, 3, 4);
            store.previousCustomData[4] = 9;
            expect(store.ensureCapacity(3)).toBe(true);
            a.rebind();
            expect(store.customData.length).toBe(4 * ParticleStore.CUSTOM_DATA_STRIDE);
            expect(store.previousCustomData[4]).toBe(9);
            expect(a.customData2.w).toBe(4);
            const b = make(store, 2);
            b.customData1.set(7, 7, 7, 7);
            store.swapRows(0, 2);
            a.setStoreIndex(2);
            b.setStoreIndex(0);
            expect(a.customData2.x).toBe(1);
            expect(b.customData1.y).toBe(7);
            expect(store.previousCustomData[2 * 8 + 4]).toBe(9);
        }
    });
});

describe('CustomData behavior', () => {
    function spawn(behavior: CustomData) {
        const particle = new SpriteParticle();
        particle.life = 2;
        behavior.initialize(particle);
        return particle;
    }

    it('writes its values at birth and at the end of each step, zero where a component is left out', () => {
        const behavior = new CustomData({custom1: {x: ramp(0, 2), z: new ConstantValue(5)}});
        const particle = spawn(behavior);
        expect(particle.customData1.toArray([])).toEqual([0, 0, 5, 0]);
        // The stream it does not fill stays as it is.
        particle.customData2.set(3, 3, 3, 3);
        behavior.frameUpdate(0.5);
        behavior.update(particle, 0.5);
        expect(particle.customData1.x).toBeCloseTo(0.5, 5);
        expect(particle.customData2.x).toBe(3);
        particle.age = 0.5;
        behavior.updateAll([particle], 1, 0.5);
        expect(particle.customData1.x).toBeCloseTo(1, 5);
    });

    it('draws a random component once per particle', () => {
        const behavior = new CustomData({custom2: {y: new IntervalValue(10, 20)}});
        const particle = spawn(behavior);
        const drawn = particle.customData2.y;
        expect(drawn).toBeGreaterThanOrEqual(10);
        expect(drawn).toBeLessThanOrEqual(20);
        behavior.update(particle, 0.1);
        expect(particle.customData2.y).toBe(drawn);
    });

    it('reads a stream assigned later', () => {
        const behavior = new CustomData();
        const particle = spawn(behavior);
        expect(particle.store.customData.length).toBe(0);
        behavior.custom1 = {w: new ConstantValue(2)};
        behavior.frameUpdate(0.1);
        behavior.update(particle, 0.1);
        expect(particle.customData1.w).toBe(2);
    });

    it('round-trips through JSON and clones', () => {
        const behavior = new CustomData({
            custom1: {x: ramp(0, 1), y: new ConstantValue(0.04)},
            custom2: {w: new IntervalValue(1, 2)},
        });
        const json = behavior.toJSON();
        expect(Object.keys(json.custom1!)).toEqual(['x', 'y']);
        expect(Object.keys(json.custom2!)).toEqual(['w']);
        const read = BehaviorFromJSON(json, system) as CustomData;
        expect(read.toJSON()).toEqual(json);
        const copy = behavior.clone() as CustomData;
        expect(copy.toJSON()).toEqual(json);
        expect(copy.custom1!.x).not.toBe(behavior.custom1!.x);

        // A component may be a bare number; empty streams are not written.
        const short = CustomData.fromJSON({type: 'CustomData', custom1: {y: 0.25}} as CustomDataJSON) as CustomData;
        expect((short.custom1!.y as ConstantValue).value).toBe(0.25);
        expect(new CustomData({custom1: {}}).toJSON()).toEqual({type: 'CustomData'});
        expect(CustomData.fromJSON({type: 'CustomData'}).toJSON()).toEqual({type: 'CustomData'});
    });
});
