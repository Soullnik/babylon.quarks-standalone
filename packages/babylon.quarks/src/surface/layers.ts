import type {BaseTexture} from '@babylonjs/core/Materials/Textures/baseTexture';
import {
    layerEqual,
    layerFromJSON,
    layerReadsUV1,
    layerToJSON,
    normalizeLayer,
    SURFACE_STAGES,
    SurfaceLayerDefinition,
    SurfaceShaderCode,
} from './fields';
import type {
    GradientMapChannel,
    ParticleErosion,
    ParticleErosionOptions,
    ParticleGradientMap,
    ParticleUVDistortion,
    ParticleUVDistortionOptions,
    SurfaceLayerName,
    SurfaceLayerOptions,
    SurfaceLayerSettings,
    SurfaceLayerValues,
} from './layerTypes';
import type {TextureUV} from './textureUV';

// The surface layers: the texture effects of a particle's surface, each declared once. Their
// normalisation, batch keys, defines, uniforms, shader code, binding and file fields are derived
// from these entries, and the schema is tested against them (see `fields.ts` for the kinds of
// field and `shaders/chunks/surface.ts` for the pipeline).

/** The weights a texel is dotted with to look up the ramp, per {@link GradientMapChannel}. */
export const GRADIENT_MAP_WEIGHTS: Readonly<Record<GradientMapChannel, readonly [number, number, number, number]>> = {
    r: [1, 0, 0, 0],
    g: [0, 1, 0, 0],
    b: [0, 0, 1, 0],
    a: [0, 0, 0, 1],
    luminance: [0.2126, 0.7152, 0.0722, 0],
};

/** The width of the soft band an erosion cut fades over when `softness` is left out, in mask units. */
export const EROSION_DEFAULT_SOFTNESS = 0.05;

/** The distortion noise's default layout: drifting up half a repeat a second. */
export const UV_DISTORTION_DEFAULT_UV: Partial<TextureUV> = {scroll: [0, 0.5]};

/** How far a distortion pushes the map's UV at most when `strength` is left out, in UV units. */
export const UV_DISTORTION_DEFAULT_STRENGTH = 0.05;

const NO_CODE: SurfaceShaderCode = {};

const mapUV: SurfaceLayerDefinition = {
    name: 'mapUV',
    label: 'Map UV',
    description:
        "How the main map is laid over the particle: its UV channel, tiling, offset and scroll (Unity's Tiling / Offset, Unreal's Panner).",
    stage: 'uv',
    define: 'MAP_TRANSFORM',
    prefix: 'map',
    layout: true,
    fields: {},
    // The map's UV is laid by the pipeline itself, before every layer (`chunks/surface.ts`).
    glsl: NO_CODE,
    wgsl: NO_CODE,
};

const uvDistortion: SurfaceLayerDefinition = {
    name: 'uvDistortion',
    label: 'UV Distortion',
    description:
        "The map's UV pushed about by a noise texture: heat shimmer, licking flames, breathing auras. On a sprite sheet the pushed UV can reach the neighbouring cell.",
    stage: 'distortion',
    define: 'UV_DISTORTION',
    prefix: 'distortion',
    requires: 'map',
    fields: {
        map: {
            kind: 'texture',
            content: 'data',
            label: 'Noise',
            description: 'Red and green, around 0.5, push U and V. It should wrap (repeat).',
        },
        mapUV: {
            kind: 'textureUV',
            texture: 'map',
            default: UV_DISTORTION_DEFAULT_UV,
            label: 'Noise UV',
            description: 'How the noise is laid over the particle; by default it drifts up half a repeat a second.',
        },
        strength: {
            kind: 'number',
            default: UV_DISTORTION_DEFAULT_STRENGTH,
            min: 0,
            bindable: true,
            label: 'Strength',
            description: "How far the map's UV is pushed at most, in UV units.",
        },
    },
    glsl: {
        uv: /* glsl */ `
    quarksUVOffset += (texture2D(distortionMap, distortion_mapUV).rg - 0.5) * 2.0 * distortion_strength;`,
    },
    wgsl: {
        uv: /* wgsl */ `
    quarksUVOffset += (textureSample(distortionMap, distortionMapSampler, distortion_mapUV).rg - 0.5) * 2.0 * distortion_strength;`,
    },
};

const gradientMap: SurfaceLayerDefinition = {
    name: 'gradientMap',
    label: 'Gradient Map',
    description:
        "The map recoloured through a ramp: a channel of the texel (or its luminance) picks the colour along the ramp's U. Without a map it reads white, the ramp's right-hand end.",
    stage: 'gradient',
    define: 'GRADIENT_MAP',
    prefix: 'gradient',
    requires: 'ramp',
    readsTexel: true,
    mapAsData: true,
    fields: {
        ramp: {
            kind: 'texture',
            content: 'color',
            label: 'Ramp',
            description: 'Read along U at mid V, low values on the left. Make it without mipmaps and clamped.',
        },
        channel: {
            kind: 'enum',
            default: 'r',
            values: ['r', 'g', 'b', 'a', 'luminance'],
            encode: (value) => GRADIENT_MAP_WEIGHTS[value as GradientMapChannel],
            label: 'Channel',
            description:
                "The texel value the ramp is looked up by. With 'a' the ramp's alpha becomes the texel's; with any other the ramp's alpha multiplies the map's.",
        },
        offset: {
            kind: 'number',
            default: 0,
            min: -1,
            max: 1,
            bindable: true,
            label: 'Offset',
            description:
                'Added to the looked-up value before the ramp is read, so the texel reads further along the ramp (to the right when positive). Bound to custom data, each particle reads its own part of the ramp: a fire that cools as it rises.',
        },
    },
    derived: [
        {
            // Texel centres of the first and last texel, so a repeating ramp does not blend its two
            // ends at black and white.
            name: 'range',
            type: 'vec2',
            value: (layer, out) => {
                const width = (layer.ramp as {getSize(): {width: number}}).getSize().width;
                const half = width > 0 ? 0.5 / width : 0;
                out.set(half, 1 - half);
            },
        },
    ],
    glsl: {
        texel: /* glsl */ `
    {
        float rampAt = clamp(dot(texColor, gradient_channel) + gradient_offset, 0.0, 1.0);
        vec4 ramp = texture2D(gradientRamp, vec2(mix(gradient_range.x, gradient_range.y, rampAt), 0.5));
    #ifdef GRADIENT_MAP_RAMP_LINEAR
        ramp.rgb = quarksFromLinear(ramp.rgb);
    #else
        ramp.rgb = quarksFromGamma(ramp.rgb);
    #endif
        texColor = vec4(ramp.rgb, ramp.a * mix(texColor.a, 1.0, gradient_channel.a));
    }`,
    },
    wgsl: {
        texel: /* wgsl */ `
    {
        let rampAt = clamp(dot(texColor, gradient_channel) + gradient_offset, 0.0, 1.0);
        var ramp = textureSample(gradientRamp, gradientRampSampler, vec2f(mix(gradient_range.x, gradient_range.y, rampAt), 0.5));
    #ifdef GRADIENT_MAP_RAMP_LINEAR
        ramp = vec4f(quarksFromLinear(ramp.rgb), ramp.a);
    #else
        ramp = vec4f(quarksFromGamma(ramp.rgb), ramp.a);
    #endif
        texColor = vec4f(ramp.rgb, ramp.a * mix(texColor.a, 1.0, gradient_channel.a));
    }`,
    },
};

// At level 1 the cut sits below the lowest mask value by the soft band and the edge band, so
// nothing is cut and no edge shows; at level 0 above the highest. The edge then grows in as the
// cut rises, rather than popping. The edge band is added after the particle colour, untinted.
const erosion: SurfaceLayerDefinition = {
    name: 'erosion',
    label: 'Erosion',
    description:
        "The particle's alpha (or the custom data its level is bound to) decides how much of its shape is left instead of how transparent it is: a noise mask dissolves the shape as alpha falls, a gradient mask wipes it.",
    stage: 'erosion',
    define: 'EROSION',
    prefix: 'erosion',
    fields: {
        level: {
            kind: 'input',
            label: 'Level',
            description:
                "How much of the shape is left, 1 all of it, 0 none. The particle's alpha, unless it is bound to custom data; the alpha then stays a transparency.",
        },
        mask: {
            kind: 'texture',
            content: 'data',
            label: 'Mask',
            description:
                "Its red channel orders what goes first. Without one, the map's alpha (after the mask and gradient layers), so a soft shape shrinks from its edges.",
        },
        maskUV: {
            kind: 'textureUV',
            texture: 'mask',
            default: {},
            label: 'Mask UV',
            description:
                'How the mask is laid over the particle. On UV channel 1 a gradient mask wipes a whole trail or mesh however its map repeats.',
        },
        softness: {
            kind: 'number',
            default: EROSION_DEFAULT_SOFTNESS,
            min: 0.0001,
            bindable: true,
            label: 'Softness',
            description: 'Width of the soft transition at the cut, in mask units.',
        },
        edgeWidth: {
            kind: 'number',
            default: 0,
            min: 0,
            bindable: true,
            label: 'Edge width',
            description: 'Width of the glowing band above the cut, in mask units; 0 draws none.',
        },
        edgeColor: {
            kind: 'color3',
            default: [1, 1, 1],
            label: 'Edge color',
            description: 'Colour added in the edge band, in gamma space like the particle colours; may exceed 1.',
        },
    },
    glsl: {
        start: /* glsl */ `
#ifdef EROSION_LEVEL_CUSTOM
    float erosionLevel = clamp(erosion_level, 0.0, 1.0);
#else
    float erosionLevel = baseColor.a;
    baseColor.a = 1.0;
#endif
    float erosionMaskValue = 1.0;`,
        texel: /* glsl */ `
    erosionMaskValue = texColor.a;`,
        final: /* glsl */ `
#ifdef EROSION_MASK
    erosionMaskValue = texture2D(erosionMask, erosion_maskUV).r;
#endif
    {
        float cut = mix(-(erosion_softness + erosion_edgeWidth), 1.0, 1.0 - erosionLevel);
        float visible = smoothstep(cut, cut + erosion_softness, erosionMaskValue);
        if (erosion_edgeWidth > 0.0) {
            float edge = 1.0 - smoothstep(cut + erosion_softness, cut + erosion_softness + erosion_edgeWidth, erosionMaskValue);
            baseColor.rgb += quarksFromGamma(erosion_edgeColor) * edge;
        }
        baseColor.a *= visible;
    }`,
    },
    wgsl: {
        start: /* wgsl */ `
#ifdef EROSION_LEVEL_CUSTOM
    let erosionLevel = clamp(erosion_level, 0.0, 1.0);
#else
    let erosionLevel = baseColor.a;
    baseColor.a = 1.0;
#endif
    var erosionMaskValue = 1.0;`,
        texel: /* wgsl */ `
    erosionMaskValue = texColor.a;`,
        final: /* wgsl */ `
#ifdef EROSION_MASK
    erosionMaskValue = textureSample(erosionMask, erosionMaskSampler, erosion_maskUV).r;
#endif
    {
        let cut = mix(-(erosion_softness + erosion_edgeWidth), 1.0, 1.0 - erosionLevel);
        let visible = smoothstep(cut, cut + erosion_softness, erosionMaskValue);
        if (erosion_edgeWidth > 0.0) {
            let edge = 1.0 - smoothstep(cut + erosion_softness, cut + erosion_softness + erosion_edgeWidth, erosionMaskValue);
            baseColor = vec4f(baseColor.rgb + quarksFromGamma(erosion_edgeColor) * edge, baseColor.a);
        }
        baseColor.a *= visible;
    }`,
    },
};

/** The texture mask: one channel of its texture scales the texel's alpha. */
const mask: SurfaceLayerDefinition = {
    name: 'mask',
    label: 'Mask',
    description:
        "One channel of a second texture, at its own UV, scales the map's alpha before the gradient map and erosion read it, so a moving map runs through a still shape (Shader Graph's mask, Unreal's masked panner). Without a map it shapes the particle colour.",
    stage: 'mask',
    define: 'MASK',
    prefix: 'mask',
    requires: 'map',
    readsTexel: true,
    fields: {
        map: {
            kind: 'texture',
            content: 'data',
            label: 'Mask',
            description: 'The shape, read as data; its channel scales the alpha.',
        },
        channel: {
            kind: 'enum',
            default: 'r',
            values: ['r', 'g', 'b', 'a', 'luminance'],
            encode: (value) => GRADIENT_MAP_WEIGHTS[value as GradientMapChannel],
            label: 'Channel',
            description: 'The texel value that scales the alpha, clamped to 0..1.',
        },
        mapUV: {
            kind: 'textureUV',
            texture: 'map',
            default: {},
            label: 'Mask UV',
            description: 'How the mask is laid over the particle.',
        },
        distorted: {
            kind: 'boolean',
            readsUVOffset: true,
            label: 'Distorted',
            description: 'Whether the UV distortion pushes the mask as it does the map; off, the shape stays still.',
        },
    },
    glsl: {
        texel: /* glsl */ `
    {
        vec2 maskAt = mask_mapUV;
    #ifdef MASK_DISTORTED
        maskAt += quarksUVOffset;
    #endif
        float maskValue = clamp(dot(texture2D(maskMap, maskAt), mask_channel), 0.0, 1.0);
    #ifdef MAP_PREMULTIPLIED
        // A premultiplied texel is scaled whole, as its colour already carries its alpha.
        texColor *= maskValue;
    #else
        texColor.a *= maskValue;
    #endif
    }`,
    },
    wgsl: {
        texel: /* wgsl */ `
    {
        var maskAt = mask_mapUV;
    #ifdef MASK_DISTORTED
        maskAt += quarksUVOffset;
    #endif
        let maskValue = clamp(dot(textureSample(maskMap, maskMapSampler, maskAt), mask_channel), 0.0, 1.0);
    #ifdef MAP_PREMULTIPLIED
        texColor *= maskValue;
    #else
        texColor.a *= maskValue;
    #endif
    }`,
    },
};

/** `value` and every object and array it holds, frozen; functions are left as they are. */
function deepFreeze<T>(value: T): T {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const child of Object.values(value as object)) deepFreeze(child);
    }
    return value;
}

/**
 * The surface layers, in the order they were added to the library, which is the order a material
 * entry writes them in; a new layer goes at the end, so files saved before it keep their texture
 * ids. Each declares its fields (kind, default, range, label and description), its textures and
 * how each is laid, the shader code it adds, and its {@link SurfaceStage}: the batch key, the
 * material and the file are derived from it, the effect schema is tested against it, and an editor
 * can build its panels from it. The table and its entries are frozen.
 *
 * The fragment shader runs the layers by stage ({@link SURFACE_STAGES}), for every render mode:
 *
 * 1. **UV** (`'uv'`). Each texture is laid by its own {@link TextureUV} on its own UV channel.
 *    `mapUV` lays the main map.
 * 2. **Distortion** (`'distortion'`, `uvDistortion`): a noise texture, read at its own UV, pushes
 *    the map's UV.
 * 3. **Map.** The map is sampled at the distorted UV, its sprite sheet cell and tile blend applied.
 * 4. **Mask** (`'mask'`, `mask`): one channel of its texture, at its own UV (distorted only when
 *    `distorted` is set), scales the texel's alpha (the whole texel under a premultiplied map).
 * 5. **Gradient map** (`'gradient'`, `gradientMap`): a channel of the texel picks the colour along
 *    a ramp.
 * 6. **Particle colour.** The texel is multiplied by the particle's colour and the material's.
 * 7. **Erosion** (`'erosion'`, `erosion`): the particle's alpha cuts its mask (its own texture at
 *    its own UV, else the texel's alpha), and the edge band is added untinted.
 *
 * Only the map, and a mask set to `distorted`, read the distorted UV; every other texture reads its
 * own UV undistorted.
 * Afterwards come, as always, lighting (meshes), the alpha test, the blend, soft particles, fog
 * and image processing.
 */
export const SURFACE_LAYERS: readonly SurfaceLayerDefinition[] = deepFreeze([
    mapUV,
    gradientMap,
    erosion,
    uvDistortion,
    mask,
]);

/**
 * {@link SURFACE_LAYERS} in pipeline order: by {@link SurfaceStage}, layers of one stage in table order.
 * @internal
 */
export const SURFACE_PIPELINE: readonly SurfaceLayerDefinition[] = [...SURFACE_LAYERS].sort(
    (a, b) => SURFACE_STAGES.indexOf(a.stage) - SURFACE_STAGES.indexOf(b.stage)
);

const BY_NAME = new Map(SURFACE_LAYERS.map((def) => [def.name, def]));

/** The declaration of the surface layer `name`. */
export function surfaceLayer(name: SurfaceLayerName): SurfaceLayerDefinition {
    return BY_NAME.get(name)!;
}

/** The complete value of the surface layer `name`, every field defaulted, or undefined when it is off. */
export function normalizeSurfaceLayer<K extends SurfaceLayerName>(
    name: K,
    value: SurfaceLayerOptions[K] | null | undefined
): SurfaceLayerValues[K] | undefined {
    return normalizeLayer(surfaceLayer(name), value) as SurfaceLayerValues[K] | undefined;
}

/** True when two complete values of the surface layer `name` are the same (or both off). */
export function surfaceLayerEqual<K extends SurfaceLayerName>(
    name: K,
    a: SurfaceLayerValues[K] | undefined,
    b: SurfaceLayerValues[K] | undefined
): boolean {
    return a === b || layerEqual(surfaceLayer(name), a, b);
}

/** Every surface layer of `parameters`, normalised: what a system holds. @internal */
export function normalizeSurfaceLayers(parameters: object): SurfaceLayerSettings {
    const out: Record<string, unknown> = {};
    for (const def of SURFACE_LAYERS) {
        out[def.name] = normalizeLayer(def, (parameters as Record<string, unknown>)[def.name]);
    }
    return out as SurfaceLayerSettings;
}

/**
 * The material entry's fields for the surface layers of `settings`, in table order; a set layer
 * writes its non-default fields (an all-default layer an empty object), an unset one nothing.
 * `textureRef` gives a texture's reference in the file, `slot` naming it for warnings.
 * @internal
 */
export function surfaceLayersToJSON(
    settings: SurfaceLayerSettings,
    textureRef: (texture: BaseTexture | null, slot: string) => string | undefined
): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const def of SURFACE_LAYERS) {
        const json = layerToJSON(def, settings[def.name as SurfaceLayerName], textureRef);
        if (json !== undefined) out[def.name] = json;
    }
    return out;
}

/**
 * The surface layers a material entry gives, their textures resolved by `texture`, each to be
 * normalised by the system that takes it; layers the entry has not are left out.
 * @internal
 */
export function surfaceLayersFromJSON<T>(
    material: object | null | undefined,
    texture: (ref: unknown) => T
): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (!material) return out;
    for (const def of SURFACE_LAYERS) {
        const value = layerFromJSON(def, (material as Record<string, unknown>)[def.name], texture);
        if (value !== undefined) out[def.name] = value;
    }
    return out;
}

/**
 * The surface layers of `settings`, each as it is (unset ones left out).
 * @internal
 */
export function surfaceLayersOf(settings: SurfaceLayerSettings): SurfaceLayerSettings {
    const out: Record<string, unknown> = {};
    for (const def of SURFACE_LAYERS) {
        const value = settings[def.name as SurfaceLayerName];
        if (value !== undefined) out[def.name] = value;
    }
    return out as SurfaceLayerSettings;
}

/**
 * True when a texture effect of `settings` samples UV channel 1, see
 * {@link UVChannel}: the map, or a texture of any surface layer, laid on it.
 */
export function readsUV1(settings: SurfaceLayerSettings): boolean {
    return SURFACE_LAYERS.some((def) => layerReadsUV1(def, settings[def.name as SurfaceLayerName]));
}

/** A complete gradient map, or undefined when unset or without a ramp. */
export function normalizeGradientMap(
    gradientMap: Partial<ParticleGradientMap> | null | undefined
): ParticleGradientMap | undefined {
    return normalizeSurfaceLayer('gradientMap', gradientMap);
}

/** True when both recolour the same way (or both not at all). */
export function gradientMapEqual(a: ParticleGradientMap | undefined, b: ParticleGradientMap | undefined): boolean {
    return surfaceLayerEqual('gradientMap', a, b);
}

/** A complete erosion from a partial one, every field defaulted, or undefined when `erosion` is unset. */
export function normalizeErosion(erosion: ParticleErosionOptions | null | undefined): ParticleErosion | undefined {
    return normalizeSurfaceLayer('erosion', erosion);
}

/** True when both describe the same erosion (or both none). */
export function erosionEqual(a: ParticleErosion | undefined, b: ParticleErosion | undefined): boolean {
    return surfaceLayerEqual('erosion', a, b);
}

/** A complete distortion from a partial one, or undefined when unset or without a map. */
export function normalizeUVDistortion(
    distortion: ParticleUVDistortionOptions | null | undefined
): ParticleUVDistortion | undefined {
    return normalizeSurfaceLayer('uvDistortion', distortion);
}

/** True when both describe the same distortion (or both none). */
export function uvDistortionEqual(a: ParticleUVDistortion | undefined, b: ParticleUVDistortion | undefined): boolean {
    return surfaceLayerEqual('uvDistortion', a, b);
}

/**
 * The main map's layout, or undefined when it is the identity (channel 0,
 * untiled, unmoved, still), which costs nothing in the shader.
 */
export function normalizeMapUV(uv: Partial<TextureUV> | null | undefined): TextureUV | undefined {
    return normalizeSurfaceLayer('mapUV', uv);
}

/** True when both lay the map the same way (or both as drawn). */
export function mapUVEqual(a: TextureUV | undefined, b: TextureUV | undefined): boolean {
    return surfaceLayerEqual('mapUV', a, b);
}
