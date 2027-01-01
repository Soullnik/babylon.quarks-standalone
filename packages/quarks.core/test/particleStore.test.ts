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

    describe('snapshot', () => {
        /** A store of 40 rows with every column there is, each value its place in the column. */
        function filled(): ParticleStore {
            const store = new ParticleStore(40);
            store.useSizeSnapshot(true);
            store.useColorSnapshot(true);
            store.keepPreviousVelocity();
            store.keepAnimatedVelocity();
            store.keepCustomData();
            for (const column of ['position', 'size', 'color', 'velocity', 'animatedVelocity', 'customData'] as const) {
                store[column].forEach((_, i) => (store[column][i] = i + 1));
            }
            return store;
        }

        it.each([2, 30])('copies every column of %d rows, and no more', (rows) => {
            const store = filled();
            store.snapshot(rows);
            for (const [column, previous, width] of [
                ['position', 'previousPosition', 3],
                ['size', 'previousSize', 3],
                ['color', 'previousColor', 4],
                ['velocity', 'previousVelocity', 3],
                ['animatedVelocity', 'previousAnimatedVelocity', 3],
                ['customData', 'previousCustomData', ParticleStore.CUSTOM_DATA_STRIDE],
            ] as const) {
                expect(store[previous].slice(0, rows * width)).toEqual(store[column].slice(0, rows * width));
                expect(store[previous].subarray(rows * width).every((value) => value === 0)).toBe(true);
                expect(store[column][width * 40 - 1]).toBe(width * 40);
            }
        });

        it('keeps both halves of every column when the store grows', () => {
            const store = filled();
            store.snapshot(40);
            store.position[0] = 77;
            store.velocity[0] = 78;
            store.ensureCapacity(41);
            expect([store.position[0], store.previousPosition[0], store.previousPosition[119]]).toEqual([77, 1, 120]);
            expect([store.velocity[0], store.previousVelocity[0]]).toEqual([78, 1]);
            store.snapshot(1);
            expect([store.previousPosition[0], store.previousVelocity[0]]).toEqual([77, 78]);
        });

        it('says when a snapshot replaced the column itself, which it does once', () => {
            const store = new ParticleStore(4);
            store.size[0] = 5;
            expect([store.useSizeSnapshot(true), store.useSizeSnapshot(true)]).toEqual([true, false]);
            expect([store.size[0], store.previousSize[0]]).toEqual([5, 5]);
            expect(store.useSizeSnapshot(false)).toBe(false);
            store.size[0] = 6;
            // Apart again, from what the size is now.
            expect(store.useSizeSnapshot(true)).toBe(false);
            expect(store.previousSize[0]).toBe(6);
        });
    });
});
