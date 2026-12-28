import {ParticleStore} from '../src';

describe('a store made without rows', () => {
    it('takes no memory until its first particle', () => {
        const store = new ParticleStore(0);
        expect(store.capacity).toBe(0);
        expect(store.position).toHaveLength(0);
        expect(store.scalars).toHaveLength(0);
        expect(store.ensureCapacity(1)).toBe(true);
        expect(store.capacity).toBeGreaterThanOrEqual(1);
        expect(store.position).toHaveLength(store.capacity * 3);
        expect(store.ensureCapacity(store.capacity)).toBe(false);
    });

    it('fits the rows asked for at once', () => {
        const store = new ParticleStore(0);
        store.ensureCapacity(100);
        expect(store.capacity).toBeGreaterThanOrEqual(100);
        expect(store.color).toHaveLength(store.capacity * 4);
    });

    it('gives the columns asked for before its first particle their rows with it', () => {
        const store = new ParticleStore(0);
        expect(store.keepPreviousVelocity()).toBe(true);
        expect(store.keepAnimatedVelocity()).toBe(true);
        expect(store.keepCustomData()).toBe(true);
        expect(store.ensureQuaternionColumns()).toBe(true);
        expect(store.keepPreviousVelocity()).toBe(false);
        expect(store.keepAnimatedVelocity()).toBe(false);
        expect(store.keepCustomData()).toBe(false);
        expect(store.ensureQuaternionColumns()).toBe(false);
        store.ensureCapacity(1);
        const rows = store.capacity;
        expect(store.previousVelocity).toHaveLength(rows * 3);
        expect(store.animatedVelocity).toHaveLength(rows * 3);
        expect(store.previousAnimatedVelocity).toHaveLength(rows * 3);
        expect(store.customData).toHaveLength(rows * ParticleStore.CUSTOM_DATA_STRIDE);
        expect(store.previousCustomData).toHaveLength(rows * ParticleStore.CUSTOM_DATA_STRIDE);
        expect(Array.from(store.rotationQuaternion.subarray(0, 4))).toEqual([0, 0, 0, 1]);
        expect(Array.from(store.angularVelocityQuaternion.subarray(rows * 4 - 4))).toEqual([0, 0, 0, 1]);
    });

    it('leaves the columns nobody asked for empty', () => {
        const store = new ParticleStore(0);
        store.ensureCapacity(1);
        expect(store.previousVelocity).toHaveLength(0);
        expect(store.animatedVelocity).toHaveLength(0);
        expect(store.customData).toHaveLength(0);
        expect(store.rotationQuaternion).toHaveLength(0);
    });

    it('keeps a size and colour snapshot apart or aliased, as it was set before the first particle', () => {
        const store = new ParticleStore(0);
        store.useSizeSnapshot(false);
        store.useColorSnapshot(true);
        store.ensureCapacity(1);
        expect(store.previousSize).toBe(store.size);
        expect(store.previousColor).not.toBe(store.color);
        expect(store.previousColor).toHaveLength(store.capacity * 4);
    });
});
