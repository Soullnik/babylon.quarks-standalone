import {CustomDataPair, customDataPairIndices, normalizeCustomDataPair} from './customData';

// How a texture of a particle's surface is laid over it, shared by the main map and every surface
// layer's textures (see `layers.ts`).

/**
 * Which texture coordinates a texture is sampled with, as Unity's UV channels
 * and Niagara's ribbon UV0 / UV1:
 *
 * - `0`: the particle's first UV, with the sprite sheet's cell applied: on a
 *   sheet the current frame's cell, on a trail the cell's stretch along it, on
 *   a mesh its first UV set. Read before the map's own layout and distortion,
 *   so a texture on it does not move with them.
 * - `1`: the particle's own UV, never moved by the sheet. The whole quad on a
 *   billboard, a stretched billboard or a beam (mirrored with the quad when it
 *   flips); on a trail U along it the way the map's runs (from the tail, or
 *   from the head with `uvFromHead`) and V across it; on a mesh its second UV
 *   set (`instancingUVs2`), or its first when it has none.
 *
 * A mesh can then repeat its picture along UV0 while a mask on UV1 runs once
 * across its whole length, as a lightmap UV does in a game engine.
 */
export type UVChannel = 0 | 1;

/**
 * How a texture is laid over the particle: its UV channel, then tiling and
 * offset as in Unity's material Tiling / Offset, then a scroll on the
 * renderer's clock as Unreal's Panner. Sampled at
 * `uv(channel) * tiling + offset + scroll * time`; the offset is used as
 * given, so a clamped texture can be moved off its edge, and only the
 * scroll's share is wrapped (over two repeats, so a mirrored texture stays
 * seamless). A texture that scrolls or tiles should repeat.
 */
export interface TextureUV {
    /** See {@link UVChannel}. Default 0. */
    channel: UVChannel;
    /** Repeats across the channel's 0…1, `[u, v]`. Default `[1, 1]`. */
    tiling: [number, number];
    /** Added after tiling, in texture UV units. Default `[0, 0]`. */
    offset: [number, number];
    /** UV units per second on the renderer's clock. Default `[0, 0]`. */
    scroll: [number, number];
    /**
     * Parts of the layout read from the particle's custom data instead of the constants above, see
     * {@link TextureUVBindings}. Left out (the default), none.
     */
    bind?: TextureUVBindings;
}

/**
 * What of a {@link TextureUV} a particle's custom data drives, as a Shader Graph wires `Custom1.xy`
 * into a texture's offset or an Unreal material adds a Dynamic Parameter to its UVs. Needs a
 * renderer that gives the material custom data, which a bound layout makes it do.
 */
export interface TextureUVBindings {
    /**
     * The custom data pair the offset is read from, in place of {@link TextureUV.offset}, as a
     * Shader Graph wires a stream into Tiling And Offset's offset; the scroll still runs on top.
     * Per particle, so each one can show its own part of the texture. While it is bound the
     * constant offset does nothing and does not keep two systems apart; it is kept, and saved, so
     * removing the binding brings it back.
     */
    offset?: CustomDataPair;
}

/** A complete {@link TextureUV} from a partial one, with `defaults` under the fields left out. */
export function normalizeTextureUV(
    uv: Partial<TextureUV> | null | undefined,
    defaults: Partial<TextureUV> = {}
): TextureUV {
    const source = uv && typeof uv === 'object' ? uv : {};
    const num = (value: unknown, fallback: number) =>
        typeof value === 'number' && Number.isFinite(value) ? value : fallback;
    const pair = (value: unknown, fallback: [number, number]): [number, number] =>
        Array.isArray(value) ? [num(value[0], fallback[0]), num(value[1], fallback[1])] : [fallback[0], fallback[1]];
    const channel = source.channel ?? defaults.channel;
    const out: TextureUV = {
        channel: channel === 1 ? 1 : 0,
        tiling: pair(source.tiling, defaults.tiling ?? [1, 1]),
        offset: pair(source.offset, defaults.offset ?? [0, 0]),
        scroll: pair(source.scroll, defaults.scroll ?? [0, 0]),
    };
    const offset = normalizeCustomDataPair(source.bind?.offset);
    if (offset !== undefined) {
        out.bind = {offset};
    }
    return out;
}

/** The custom data pair `uv`'s offset is bound to, if any. */
export function boundOffset(uv: TextureUV): CustomDataPair | undefined {
    return uv.bind?.offset;
}

/**
 * Where in the custom data `uv`'s bound offset lies, written to `out` as the shader reads it; 0
 * when it is not bound. Allocates nothing.
 * @internal
 */
export function boundOffsetIndices(uv: TextureUV, out: {set(x: number, y: number): unknown}): void {
    const pair = boundOffset(uv);
    if (pair === undefined) {
        out.set(0, 0);
        return;
    }
    const [x, y] = customDataPairIndices(pair);
    out.set(x, y);
}

/**
 * Whether two layouts compile to the same shader: the same UV channel, and the offset bound or
 * not in both.
 * @internal
 */
export function textureUVShaderKeyEqual(a: TextureUV, b: TextureUV): boolean {
    return a.channel === b.channel && (boundOffset(a) === undefined) === (boundOffset(b) === undefined);
}

/** True when both lay a texture the same way. */
export function textureUVEqual(a: TextureUV, b: TextureUV): boolean {
    return (
        a === b ||
        (a.channel === b.channel &&
            a.offset[0] === b.offset[0] &&
            a.offset[1] === b.offset[1] &&
            textureLayoutEqual(a, b))
    );
}

/**
 * Whether two layouts tile, offset and scroll a texture the same, and read the same custom data,
 * whatever their channels (a constant offset counting only while it is not bound): the part of a {@link TextureUV} a material takes as uniforms, the
 * channel being part of its shader.
 * @internal
 */
export function textureLayoutEqual(a: TextureUV, b: TextureUV): boolean {
    return (
        a.tiling[0] === b.tiling[0] &&
        a.tiling[1] === b.tiling[1] &&
        a.scroll[0] === b.scroll[0] &&
        a.scroll[1] === b.scroll[1] &&
        boundOffset(a) === boundOffset(b) &&
        // A bound offset replaces the constant, which then reads nothing.
        (boundOffset(a) !== undefined || (a.offset[0] === b.offset[0] && a.offset[1] === b.offset[1]))
    );
}

/** The fields of `uv` that differ from `defaults`, for JSON written only when set. */
export function textureUVToJSON(uv: TextureUV, defaults: Partial<TextureUV> = {}): Partial<TextureUV> | undefined {
    const base = normalizeTextureUV(undefined, defaults);
    const json: Partial<TextureUV> = {};
    if (uv.channel !== base.channel) json.channel = uv.channel;
    if (uv.tiling[0] !== base.tiling[0] || uv.tiling[1] !== base.tiling[1]) json.tiling = [...uv.tiling];
    if (uv.offset[0] !== base.offset[0] || uv.offset[1] !== base.offset[1]) json.offset = [...uv.offset];
    if (uv.scroll[0] !== base.scroll[0] || uv.scroll[1] !== base.scroll[1]) json.scroll = [...uv.scroll];
    if (uv.bind?.offset !== undefined) json.bind = {offset: uv.bind.offset};
    return Object.keys(json).length > 0 ? json : undefined;
}

/**
 * `(tiling u, tiling v, offset u, offset v)` of `uv` at renderer `time`: what a shader samples
 * its texture at, `uv * xy + zw`. Only the scroll's share is wrapped, over two repeats (a mirrored
 * texture repeats every two, and wrapped over one it jumped to its mirror image at every wrap),
 * so it never grows until float32 UVs lose their fraction; an offset is kept as given, so a
 * clamped texture moved off its edge stays moved. A bound offset is left out: the shader adds the
 * particle's.
 * @internal
 */
export function textureTransform(
    uv: TextureUV,
    time: number,
    out: {set(x: number, y: number, z: number, w: number): unknown}
): void {
    const wrap = (value: number) => value - 2 * Math.floor(value / 2);
    const bound = boundOffset(uv) !== undefined;
    out.set(
        uv.tiling[0],
        uv.tiling[1],
        (bound ? 0 : uv.offset[0]) + wrap(uv.scroll[0] * time),
        (bound ? 0 : uv.offset[1]) + wrap(uv.scroll[1] * time)
    );
}

/**
 * Whether a colour texture's texels are read in linear space: its `gammaSpace` is false, as Babylon
 * reports for a texture in an sRGB GPU buffer (`useSRGBBuffer`), which the hardware decodes and
 * filters in linear space, or for one marked as holding linear colours. Every other colour texture
 * is in gamma space and converted in the shader. See `shaders/chunks/colorSpace.ts`.
 */
export function linearTexture(texture: {gammaSpace?: boolean} | null | undefined): boolean {
    return texture?.gammaSpace === false;
}
