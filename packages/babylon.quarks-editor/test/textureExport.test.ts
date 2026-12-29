/** @jest-environment jsdom */
import {Texture} from '@babylonjs/core/Materials/Textures/texture';
import {ensurePortableTextureUrl} from '../src/core/textureExport';
import {useScene} from './helpers';

describe('portable texture urls', () => {
    const scene = useScene();

    // jsdom has none.
    (globalThis as {ImageData?: unknown}).ImageData = class {
        constructor(
            public data: Uint8ClampedArray,
            public width: number,
            public height: number
        ) {}
    };

    const textureWith = (url: string, pixels: unknown, width = 1, height = 1, invertY = false) => {
        const texture = new Texture(null, scene.get(), true, invertY);
        texture.url = url;
        jest.spyOn(texture, 'getSize').mockReturnValue({width, height});
        jest.spyOn(texture, 'readPixels').mockResolvedValue(pixels as never);
        return texture;
    };

    it('leaves fetchable and real data urls alone', async () => {
        for (const url of ['https://x/a.png', 'textures/a.png', 'data:image/png;base64,AAAA']) {
            const texture = textureWith(url, new Uint8Array(4));
            await ensurePortableTextureUrl(texture);
            expect(texture.url).toBe(url);
            expect(texture.readPixels).not.toHaveBeenCalled();
        }
    });

    it.each([
        ['a glTF placeholder', 'data:leave.glb#image0'],
        ['a blob:', 'blob:http://localhost/1b2c'],
    ])('bakes %s url into a png data uri once', async (_, url) => {
        const toDataURL = jest.fn(() => 'data:image/png;base64,BAKED');
        const putImageData = jest.fn();
        jest.spyOn(document, 'createElement').mockImplementation(
            () => ({getContext: () => ({putImageData}), toDataURL}) as unknown as HTMLCanvasElement
        );
        const texture = textureWith(url, new Uint8Array([1, 2, 3, 4]));
        await ensurePortableTextureUrl(texture);
        expect(texture.url).toBe('data:image/png;base64,BAKED');
        expect(putImageData).toHaveBeenCalledTimes(1);
        texture.url = url;
        await ensurePortableTextureUrl(texture);
        expect(texture.url).toBe('data:image/png;base64,BAKED');
        expect(toDataURL).toHaveBeenCalledTimes(1);
        (document.createElement as jest.Mock).mockRestore();
    });

    it.each([
        ['uploaded as it is', false, [1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]],
        ['uploaded flipped', true, [3, 3, 3, 3, 2, 2, 2, 2, 1, 1, 1, 1]],
    ])('bakes a texture %s the way up its image was', async (_, invertY, rows) => {
        const putImageData = jest.fn();
        jest.spyOn(document, 'createElement').mockImplementation(
            () =>
                ({
                    getContext: () => ({putImageData}),
                    toDataURL: () => 'data:image/png;base64,BAKED',
                }) as unknown as HTMLCanvasElement
        );
        const texture = textureWith('', new Uint8Array([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]), 1, 3, invertY);
        await ensurePortableTextureUrl(texture);
        expect(texture.url).toBe('data:image/png;base64,BAKED');
        expect(Array.from(putImageData.mock.calls[0][0].data)).toEqual(rows);
        (document.createElement as jest.Mock).mockRestore();
    });

    it('gives up on an empty texture, odd pixel data or no 2d context', async () => {
        const empty = textureWith('data:x.glb#image0', new Uint8Array(0), 0, 0);
        await ensurePortableTextureUrl(empty);
        expect(empty.url).toBe('data:x.glb#image0');
        const floats = textureWith('data:y.glb#image0', new Float32Array(4));
        await ensurePortableTextureUrl(floats);
        expect(floats.url).toBe('data:y.glb#image0');
        jest.spyOn(document, 'createElement').mockImplementation(
            () => ({getContext: () => null}) as unknown as HTMLCanvasElement
        );
        const noContext = textureWith('data:z.glb#image0', new Uint8Array(4));
        await ensurePortableTextureUrl(noContext);
        expect(noContext.url).toBe('data:z.glb#image0');
        (document.createElement as jest.Mock).mockRestore();
    });
});
