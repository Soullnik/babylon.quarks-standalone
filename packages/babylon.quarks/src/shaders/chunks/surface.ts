import {surfaceColor, surfaceFragmentDeclaration} from '../../surface/shader';

/**
 * The surface pipeline shared by the sprite, mesh and trail fragment shaders, in both shader
 * languages, assembled from the surface layers' declarations (`surface/layers.ts`):
 *
 * 1. The map's UV: `vUV` (the sprite sheet's cell), or under `MAP_TRANSFORM` the map's own layout
 *    (`mapTransform`, `uv * xy + zw`, the offset holding its scroll, wrapped on the CPU so it
 *    never loses precision), on `vUV1` under `MAP_TRANSFORM_UV1`. `vUV1` is the particle's own UV,
 *    which the sheet never moves (see `UVChannel`); the vertex shader passes it under `UV1`.
 * 2. `uv` hooks: a layer adds to `quarksUVOffset` (the UV distortion's noise push), which then
 *    moves the map's UV, both cells of a blended sheet. On a sheet the pushed UV can reach the
 *    neighbouring cell, as a scroll of a map laid on the sheet's UV can.
 * 3. The map is sampled, its second cell blended in under `TILE_BLEND` (not on a map laid on UV
 *    channel 1, which the sheet does not apply to); white without a map when a layer reads a texel.
 * 4. `texel` hooks, in pipeline order: the mask scales the texel's alpha (the whole texel of a
 *    premultiplied map); the gradient map recolours the texel; erosion takes its alpha as its
 *    mask when it has no mask of its own.
 * 5. The particle colour multiplies the texel (a premultiplied map keeps its alpha aside).
 * 6. `final` hooks: erosion cuts by its level and adds its edge band.
 *
 * Every other texture of a layer is read at its own UV (`<prefix>_<texture>UV`, laid by its own
 * transform, on `vUV1` under `<…>_UV1`), undistorted unless the layer asks for the push (the
 * mask's `MASK_DISTORTED`, which reads `quarksUVOffset`, zero without a UV distortion).
 *
 * Every colour comes into the working space (`colorSpace.ts`) on its own: each texel of the map as
 * it is sampled (`MAP_LINEAR` when the map's `gammaSpace` is false, an sRGB buffer's texels already
 * linear), the ramp's texel by the ramp's space (`GRADIENT_MAP_RAMP_LINEAR`), and the erosion edge
 * colour, given in gamma space like the particle colours, where it is added. Under a gradient map
 * the map's texel is the ramp's lookup key and is read as it is stored, and a mask or distortion
 * texel is data, never converted.
 */

/** Fragment-side declarations, GLSL. */
export const surfaceFragmentDeclarationGLSL = surfaceFragmentDeclaration('glsl');

/**
 * Declares `baseColor` from `vColor` and the map, with the surface layers applied, GLSL.
 * `tileBlend` adds the second tile of `TILE_BLEND`.
 */
export function surfaceColorGLSL(tileBlend: boolean): string {
    return surfaceColor('glsl', tileBlend);
}

/** Fragment-side declarations, WGSL. */
export const surfaceFragmentDeclarationWGSL = surfaceFragmentDeclaration('wgsl');

/** Declares `baseColor` from `vColor` and the map, with the surface layers applied, WGSL. */
export function surfaceColorWGSL(tileBlend: boolean): string {
    return surfaceColor('wgsl', tileBlend);
}
