import {copyRange, PrefixViews, UPLOAD_CHUNK} from '../src/prefixViews';

describe('PrefixViews', () => {
    it('gives a view at least as long as asked, in whole chunks, from the start of the buffer', () => {
        const buffer = new Float32Array(1000);
        const views = new PrefixViews(256);
        for (const length of [1, 255, 256, 257, 700]) {
            const view = views.of(buffer, length);
            expect(view.length).toBeGreaterThanOrEqual(length);
            expect(view.length % 256).toBe(0);
            expect(view.buffer).toBe(buffer.buffer);
            expect(view.byteOffset).toBe(0);
        }
    });

    it('gives the whole buffer when a whole chunk would run past it', () => {
        const buffer = new Float32Array(300);
        expect(new PrefixViews(256).of(buffer, 280)).toBe(buffer);
    });

    it('keeps each view, so a steady frame makes none', () => {
        const buffer = new Float32Array(1000);
        const views = new PrefixViews();
        const first = views.of(buffer, 10);
        expect(views.of(buffer, 20)).toBe(first);
        expect(views.of(buffer, UPLOAD_CHUNK + 1)).not.toBe(first);
        expect(views.of(buffer, 30)).toBe(first);
    });

    it('lets go of the views of a buffer that was replaced', () => {
        const views = new PrefixViews(4);
        const old = new Float32Array(16);
        const grown = new Float32Array(32);
        views.of(old, 3);
        const view = views.of(grown, 3);
        expect(view.buffer).toBe(grown.buffer);
        expect(views.of(old, 3).buffer).toBe(old.buffer);
    });

    it('keeps the views of both buffers a sorted batch swaps between', () => {
        const views = new PrefixViews(4);
        const front = new Float32Array(16);
        const back = new Float32Array(16);
        const ofFront = views.of(front, 3);
        const ofBack = views.of(back, 3);
        expect(views.of(front, 3)).toBe(ofFront);
        expect(views.of(back, 3)).toBe(ofBack);
        // A third buffer replaces the one used longest ago.
        views.of(new Float32Array(32), 3);
        expect(views.of(back, 3)).toBe(ofBack);
        expect(views.of(front, 3)).not.toBe(ofFront);
    });

    it('works on index buffers', () => {
        const indices = new Uint32Array(600);
        const view = new PrefixViews<Uint32Array>().of(indices, 6);
        expect(view).toBeInstanceOf(Uint32Array);
        expect(view.length).toBe(UPLOAD_CHUNK);
    });
});

describe('copyRange', () => {
    it('throws past the end of the target, as set does', () => {
        expect(() => copyRange(new Float32Array(4), 2, new Float32Array(8), 1, 5)).toThrow(RangeError);
    });

    const source = Float32Array.from({length: 12}, (_, i) => i + 0.5);

    it('copies what set with a subarray copies', () => {
        for (const [begin, end, offset] of [
            [0, 5, 0],
            [0, 12, 3],
            [4, 9, 2],
            [3, 3, 0],
        ]) {
            const expected = new Float32Array(20).fill(-1);
            expected.set(source.subarray(begin, end), offset);
            const actual = new Float32Array(20).fill(-1);
            copyRange(actual, offset, source, begin, end);
            expect(actual).toEqual(expected);
        }
    });

    it('copies a long range as well, and makes the views for it once', () => {
        const long = Float32Array.from({length: 10_000}, (_, i) => i + 0.5);
        const views = jest.spyOn(long, 'subarray');
        for (const [begin, end, offset] of [
            [0, 9_000, 0],
            [1_500, 9_999, 7],
            [1_024, 3_072, 0],
            [5, 2_053, 3],
        ]) {
            const actual = new Float32Array(10_020).fill(-1);
            copyRange(actual, offset, long, begin, end);
            expect(actual.slice(offset, offset + end - begin)).toEqual(long.slice(begin, end));
            expect(actual.subarray(offset + end - begin).every((value) => value === -1)).toBe(true);
            expect(actual.subarray(0, offset).every((value) => value === -1)).toBe(true);
        }
        // One per 1024 values that were copied whole, however many copies took them.
        expect(views).toHaveBeenCalledTimes(9);
    });
});
