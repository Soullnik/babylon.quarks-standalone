import type {BaseTexture} from '@babylonjs/core/Materials/Textures/baseTexture';
import type {CustomDataComponent} from './customData';
import type {TextureUV} from './textureUV';

// The public types of the surface layers: what each layer holds once normalised, and what may be
// given for it. The table in `layers.ts` declares how each one is read, compared, drawn and saved.

/**
 * Which value of a texel a layer reads: one channel, so a texture can pack several masks (Unreal's
 * and Unity's channel-packed textures), or the Rec. 709 luminance of its colour.
 */
export type TextureChannel = 'r' | 'g' | 'b' | 'a' | 'luminance';

/** Which value of the map's texel picks the colour along a gradient map's ramp, see {@link TextureChannel}. */
export type GradientMapChannel = TextureChannel;

/**
 * A gradient map (colour ramp): the map is recoloured by looking its
 * {@link channel} up along U of {@link ramp}. Without a map the lookup reads
 * white, so the ramp's right-hand end tints every particle, in every render
 * mode alike. See {@link VFXBatchSettings.gradientMap}.
 */
export interface ParticleGradientMap {
    /**
     * The ramp, read along U at mid V: low values on the left. Make it without
     * mipmaps and clamped. Required: without one there is no gradient map.
     */
    ramp: BaseTexture | null;
    /**
     * The texel value the ramp is looked up by. Default `'r'`. With `'a'` the
     * ramp's alpha becomes the texel's alpha, so a soft shape can glow at its
     * fringe and stay solid at its heart; with any other channel the ramp's
     * alpha multiplies the map's.
     */
    channel: GradientMapChannel;
    /**
     * Added to the looked-up value before the ramp is read, -1 to 1, so the texel reads further
     * along the ramp (to the right when positive). Default 0, which a normalised gradient map
     * always holds; optional so settings written before it was added still type-check.
     */
    offset?: number;
    /**
     * Parameters read per particle from its custom data instead of their constants, see
     * {@link CustomDataComponent}: bound to `offset`, each particle reads its own part of the
     * ramp, a fire that cools as it rises. Left out (the default), none.
     */
    bind?: ParticleGradientMapBindings;
}

/** What of a {@link ParticleGradientMap} a particle's custom data may drive. */
export interface ParticleGradientMapBindings {
    /** See {@link ParticleGradientMap.offset}. */
    offset?: CustomDataComponent;
}

/**
 * Alpha erosion: the particle's alpha decides how much of its shape is left
 * instead of how transparent it is, so `ColorOverLife` fading alpha out
 * dissolves (noise mask) or wipes (gradient mask) the shape away. See
 * {@link VFXBatchSettings.erosion}.
 */
export interface ParticleErosion {
    /**
     * Mask whose red channel orders what goes first, laid by {@link maskUV}.
     * Null: the map's own alpha, so a soft shape shrinks from its edges.
     */
    mask: BaseTexture | null;
    /**
     * How the mask is laid over the particle, see {@link TextureUV}. On UV
     * channel 1 a gradient mask wipes a whole trail or mesh however its map
     * repeats. Default channel 0, untiled, still.
     */
    maskUV: TextureUV;
    /** Width of the soft transition at the cut, in mask units. Default 0.05. */
    softness: number;
    /** Width of the glowing band above the cut, in mask units; 0 (default) draws none. */
    edgeWidth: number;
    /** Colour added in the edge band, in gamma space like the particle colours, may exceed 1. Default `[1, 1, 1]`. */
    edgeColor: [number, number, number];
    /**
     * Parameters read per particle from its custom data instead of their constants, see
     * {@link CustomDataComponent}. Bound to `level`, the erosion follows the custom data rather
     * than the alpha, which then stays a transparency: a shape can dissolve and fade apart. Left
     * out (the default), none.
     */
    bind?: ParticleErosionBindings;
}

/** What of a {@link ParticleErosion} a particle's custom data may drive. */
export interface ParticleErosionBindings {
    /**
     * How much of the shape is left, 1 all of it, 0 none, clamped to that range. Unbound, the
     * particle's alpha.
     */
    level?: CustomDataComponent;
    /** See {@link ParticleErosion.softness}. */
    softness?: CustomDataComponent;
    /** See {@link ParticleErosion.edgeWidth}. */
    edgeWidth?: CustomDataComponent;
}
// Limits worth knowing: with neither a mask nor a map there is
// nothing to order the cut by, so the shape goes all at once near alpha 0.
// Scrolling runs on the renderer's clock, not a system's playback speed.

/** {@link ParticleErosion} as given: any field may be left out, the mask's layout too. */
export type ParticleErosionOptions = Partial<Omit<ParticleErosion, 'maskUV'>> & {
    /** See {@link ParticleErosion.maskUV}; fields left out take their defaults. */
    maskUV?: Partial<TextureUV>;
};

/**
 * UV distortion: the map's UV pushed about by a noise texture, for heat
 * shimmer, licking flames and breathing auras. See
 * {@link VFXBatchSettings.uvDistortion}.
 */
export interface ParticleUVDistortion {
    /**
     * Noise whose red and green channels, around 0.5, push U and V. It should
     * wrap (repeat). Required: without one there is no distortion.
     */
    map: BaseTexture | null;
    /**
     * How the noise is laid over the particle, see {@link TextureUV}. Default
     * channel 0, untiled, scrolling `[0, 0.5]`.
     */
    mapUV: TextureUV;
    /** How far the map's UV is pushed at most, in UV units. Default 0.05. */
    strength: number;
    /**
     * Parameters read per particle from its custom data instead of their constants, see
     * {@link CustomDataComponent}. Left out (the default), none.
     */
    bind?: ParticleUVDistortionBindings;
}

/** What of a {@link ParticleUVDistortion} a particle's custom data may drive. */
export interface ParticleUVDistortionBindings {
    /** See {@link ParticleUVDistortion.strength}. */
    strength?: CustomDataComponent;
}

/** {@link ParticleUVDistortion} as given: any field may be left out, the noise's layout too. */
export type ParticleUVDistortionOptions = Partial<Omit<ParticleUVDistortion, 'mapUV'>> & {
    /** See {@link ParticleUVDistortion.mapUV}; fields left out take their defaults. */
    mapUV?: Partial<TextureUV>;
};

/**
 * A texture mask: one channel of a second texture, laid by its own {@link TextureUV}, scales the
 * map's alpha (1 without a map) before the gradient map and erosion read it, so a scrolling,
 * distorted noise map runs through a still shape: the mask slot of Unity's Shader Graph VFX, the
 * masked panner of Unreal's particle materials. Under a premultiplied map it scales the whole
 * texel. See {@link VFXBatchSettings.mask}.
 *
 * The gradient map reads the masked texel. Its ramp then decides what a masked-out texel looks
 * like when the ramp is looked up by the alpha (`gradientMap.channel` `'a'`), where the ramp's
 * alpha replaces the texel's: the mask moves the lookup towards the ramp's left end, which cuts
 * only when that end is transparent. The same holds for a premultiplied map under a gradient
 * map, whose colour is the ramp's. A ramp that fades out at its left end, as a fire ramp does,
 * keeps the shape.
 */
export interface ParticleMask {
    /** The mask texture, read as data. Required: without one there is no mask. */
    map: BaseTexture | null;
    /** The texel value that scales the alpha, clamped to 0..1. Default `'r'`. */
    channel: TextureChannel;
    /** How the mask is laid over the particle, see {@link TextureUV}. Default channel 0, untiled, still. */
    mapUV: TextureUV;
    /**
     * Whether the UV distortion pushes the mask as it does the map. Default false: the shape
     * stays still while the map moves through it.
     */
    distorted: boolean;
}

/** {@link ParticleMask} as given: any field may be left out, the mask's layout too. */
export type ParticleMaskOptions = Partial<Omit<ParticleMask, 'mapUV'>> & {
    /** See {@link ParticleMask.mapUV}; fields left out take their defaults. */
    mapUV?: Partial<TextureUV>;
};

/**
 * Each surface layer as a batch holds it: complete, every field defaulted. See
 * {@link SURFACE_LAYERS} for the order they are drawn in and what each field means.
 */
export interface SurfaceLayerValues {
    /** The main map's layout, see {@link ParticleSystem.mapUV}. */
    mapUV: TextureUV;
    /** Map UV distortion, see {@link ParticleSystem.uvDistortion}. */
    uvDistortion: ParticleUVDistortion;
    /** Colour ramp for the map, see {@link ParticleSystem.gradientMap}. */
    gradientMap: ParticleGradientMap;
    /** Alpha erosion, see {@link ParticleSystem.erosion}. */
    erosion: ParticleErosion;
    /** Texture mask on the map's alpha, see {@link ParticleSystem.mask}. */
    mask: ParticleMask;
}

/** Each surface layer as it may be given: any field left out takes its default. */
export interface SurfaceLayerOptions {
    /** See {@link SurfaceLayerValues.mapUV}. */
    mapUV: Partial<TextureUV>;
    /** See {@link SurfaceLayerValues.uvDistortion}. */
    uvDistortion: ParticleUVDistortionOptions;
    /** See {@link SurfaceLayerValues.gradientMap}. */
    gradientMap: Partial<ParticleGradientMap>;
    /** See {@link SurfaceLayerValues.erosion}. */
    erosion: ParticleErosionOptions;
    /** See {@link SurfaceLayerValues.mask}. */
    mask: ParticleMaskOptions;
}

/** The name of a surface layer: its setting on a system and its field in a material entry. */
export type SurfaceLayerName = keyof SurfaceLayerValues;

/**
 * The surface layers of a batch's settings, each complete or unset (off). Systems whose layers
 * differ are batched apart.
 */
export type SurfaceLayerSettings = Partial<SurfaceLayerValues>;

/** The surface layers as a system is given them, each partial or unset (off). */
export type SurfaceLayerParameters = Partial<SurfaceLayerOptions>;
