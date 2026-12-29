import {Constants} from '@babylonjs/core/Engines/constants';
import type {BaseTexture} from '@babylonjs/core/Materials/Textures/baseTexture';
import {Vector3} from 'quarks.core';
import {ShaderContext, ShaderImageProcessing, shaderProgram, ShaderProgram, ShaderSettings} from './shaderProgram';
import {bindableKeys, normalizeLayer, SurfaceLayerDefinition} from './surface/fields';
import {SURFACE_LAYERS} from './surface/layers';
import type {SurfaceLayerSettings} from './surface/layerTypes';
import {normalizeMeshRim, RenderMode} from './VFXBatch';

/**
 * One shader the library can compile: a {@link ShaderProgram} with the settings that produce it,
 * named for the renderer's benefit. See {@link shaderVariants}.
 */
export interface ShaderVariant {
    /** The render mode and the features compiled in, for a report. */
    name: string;
    /** The program a batch with these settings builds. */
    program: ShaderProgram;
}

/** A texture reference for settings that only ask whether one is set; it is never sampled. */
const TEXTURE = {} as BaseTexture;

/**
 * The settings of a bare batch in `renderMode`: no texture, no effects, fog off, 1×1 sheet. Image
 * processing is applied, and compiles in only with an image processing axis in the context.
 */
function bare(renderMode: RenderMode): ShaderSettings {
    return {
        renderMode,
        texture: null,
        reflectionAtlas: null,
        uTileCount: 1,
        vTileCount: 1,
        blendTiles: false,
        softParticles: false,
        materialAlphaTest: 0,
        materialTransparent: true,
        materialBlendMode: Constants.ALPHA_COMBINE,
        applyFog: false,
        applyImageProcessing: true,
        pivot: undefined,
        minParticleSize: 0,
        maxParticleSize: Infinity,
        lighting: renderMode === RenderMode.Mesh ? 'fixed' : undefined,
        renderAlignment: 'simulation',
        rim: undefined,
        ...Object.fromEntries(SURFACE_LAYERS.map((def) => [def.name, undefined])),
    };
}

/** A settings change with the name it adds to the variant. */
interface Axis {
    name: string;
    settings?: Partial<ShaderSettings>;
    context?: Partial<ShaderContext>;
}

const NONE: Axis = {name: ''};

/**
 * The render modes and the mode-specific features: quad pivot and size limits, billboard and mesh
 * alignment, mesh lighting, rim and reflection.
 */
const TARGETS: Axis[] = [
    {name: 'billboard', settings: {renderMode: RenderMode.BillBoard}},
    {name: 'billboard aligned', settings: {renderMode: RenderMode.BillBoard, renderAlignment: 'local'}},
    {name: 'vertical billboard', settings: {renderMode: RenderMode.VerticalBillBoard}},
    {name: 'horizontal billboard', settings: {renderMode: RenderMode.HorizontalBillBoard}},
    {name: 'stretched', settings: {renderMode: RenderMode.StretchedBillBoard}},
    {name: 'beam', settings: {renderMode: RenderMode.Beam}},
    {name: 'mesh', settings: {renderMode: RenderMode.Mesh}},
    {name: 'mesh scene lit', settings: {renderMode: RenderMode.Mesh, lighting: 'scene'}},
    {name: 'mesh unlit', settings: {renderMode: RenderMode.Mesh, lighting: 'unlit'}},
    {name: 'mesh view aligned', settings: {renderMode: RenderMode.Mesh, renderAlignment: 'view'}},
    {name: 'mesh rim', settings: {renderMode: RenderMode.Mesh, rim: normalizeMeshRim({mode: 'add'})}},
    {
        name: 'mesh unlit rim mix',
        settings: {renderMode: RenderMode.Mesh, lighting: 'unlit', rim: normalizeMeshRim({mode: 'mix'})},
    },
    {
        name: 'mesh unlit rim fade',
        settings: {renderMode: RenderMode.Mesh, lighting: 'unlit', rim: normalizeMeshRim({mode: 'fade'})},
    },
    {
        name: 'mesh reflecting',
        settings: {renderMode: RenderMode.Mesh, reflectionAtlas: TEXTURE},
        context: {envAtlasReady: true},
    },
    {
        name: 'mesh unlit reflecting rim fade',
        settings: {
            renderMode: RenderMode.Mesh,
            lighting: 'unlit',
            reflectionAtlas: TEXTURE,
            rim: normalizeMeshRim({mode: 'fade'}),
        },
        context: {envAtlasReady: true},
    },
    {
        name: 'mesh view aligned scene lit reflecting rim mix',
        settings: {
            renderMode: RenderMode.Mesh,
            renderAlignment: 'view',
            lighting: 'scene',
            reflectionAtlas: TEXTURE,
            rim: normalizeMeshRim({mode: 'mix'}),
        },
        context: {envAtlasReady: true},
    },
    {name: 'trail', settings: {renderMode: RenderMode.Trail}},
];

/** Pivot and screen-size limits, which only the quad modes read. */
const QUAD: Axis[] = [
    NONE,
    {name: 'pivot', settings: {pivot: new Vector3(0.5, 0, 0)}},
    {name: 'size limits', settings: {minParticleSize: 0.01}},
    {name: 'pivot size limits', settings: {pivot: new Vector3(0, 0.5, 0.5), maxParticleSize: 0.5}},
];

const TILE: Axis[] = [
    NONE,
    {name: 'sheet', settings: {uTileCount: 4, vTileCount: 2}},
    {name: 'sheet blend', settings: {uTileCount: 4, vTileCount: 2, blendTiles: true}},
];
/** Cells that blend into another than the next of the sheet: a matter of the vertex shaders alone. */
const TILE_STEPS: Axis = {
    name: 'sheet blend steps',
    settings: {uTileCount: 4, vTileCount: 2, blendTiles: true, tileSteps: true},
};
const MAP: Axis[] = [NONE, {name: 'map', settings: {texture: TEXTURE}}];
const SOFT: Axis[] = [
    NONE,
    {name: 'soft', settings: {softParticles: true}, context: {depth: {packed: false}}},
    {name: 'soft packed', settings: {softParticles: true}, context: {depth: {packed: true}}},
];
const ALPHA_TEST: Axis[] = [NONE, {name: 'alpha test', settings: {materialAlphaTest: 0.5}}];
const FOG: Axis[] = [
    NONE,
    {name: 'fog', settings: {applyFog: true}},
    {name: 'fog additive', settings: {applyFog: true, materialBlendMode: Constants.ALPHA_ADD}},
];

/** The blend resolves (see `blendCategory`), with and without the fog each one takes. */
const BLEND: Axis[] = [
    {name: 'premultiplied', settings: {materialBlendMode: Constants.ALPHA_PREMULTIPLIED}},
    {name: 'premultiplied fog', settings: {materialBlendMode: Constants.ALPHA_PREMULTIPLIED, applyFog: true}},
    {
        name: 'premultiplied map',
        settings: {materialBlendMode: Constants.ALPHA_PREMULTIPLIED, premultipliedMap: true, texture: TEXTURE},
    },
    {name: 'one-one', settings: {materialBlendMode: Constants.ALPHA_ONEONE}},
    {name: 'one-one fog', settings: {materialBlendMode: Constants.ALPHA_ONEONE, applyFog: true}},
    {name: 'multiply', settings: {materialBlendMode: Constants.ALPHA_MULTIPLY}},
    {name: 'multiply fog', settings: {materialBlendMode: Constants.ALPHA_MULTIPLY, applyFog: true}},
    {
        name: 'multiply fog alpha test',
        settings: {materialBlendMode: Constants.ALPHA_MULTIPLY, applyFog: true, materialAlphaTest: 0.5},
    },
    {name: 'opaque', settings: {materialTransparent: false}},
];

/** The custom data a bound variant reads: a component per bindable field, a pair per offset. */
const BOUND_COMPONENTS = ['custom1.x', 'custom1.w', 'custom2.y', 'custom2.z'];
const BOUND_OFFSET = {offset: 'custom2.xy'};

/**
 * The value of `def` with every texture of `textures` set (its required one always), each laid on
 * UV channel `channel`, and every switch of `switches` on; a layout layer tiled on `channel`.
 * `bound`: every bindable field and every texture's offset read from custom data.
 */
function layerVariant(
    def: SurfaceLayerDefinition,
    channel: 0 | 1,
    textures: readonly string[],
    switches: readonly string[] = [],
    texture: BaseTexture = TEXTURE,
    bound = false
): unknown {
    if (def.layout) {
        return normalizeLayer(def, {channel, tiling: [2, 2], bind: bound ? BOUND_OFFSET : undefined});
    }
    const value: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(def.fields)) {
        if (field.kind === 'texture' && (key === def.requires || textures.includes(key))) value[key] = texture;
        if (field.kind === 'textureUV') value[key] = {channel, bind: bound ? BOUND_OFFSET : undefined};
        if (field.kind === 'boolean' && switches.includes(key)) value[key] = true;
    }
    if (bound) {
        value.bind = Object.fromEntries(
            bindableKeys(def).map((key, i) => [key, BOUND_COMPONENTS[i % BOUND_COMPONENTS.length]])
        );
    }
    return normalizeLayer(def, value);
}

/** The keys of `def`'s fields of `kind`. */
function fieldKeys(def: SurfaceLayerDefinition, kind: string): string[] {
    return Object.entries(def.fields)
        .filter(([, field]) => field.kind === kind)
        .map(([key]) => key);
}

/**
 * Every layer with all its textures and switches, on `channel`, the map's layout on `mapChannel`;
 * `bound`, with everything it can read from custom data bound to it.
 */
function everyLayer(channel: 0 | 1, mapChannel: 0 | 1 = channel, bound = false): SurfaceLayerSettings {
    return Object.fromEntries(
        SURFACE_LAYERS.map((def) => [
            def.name,
            layerVariant(
                def,
                def.layout ? mapChannel : channel,
                fieldKeys(def, 'texture'),
                fieldKeys(def, 'boolean'),
                TEXTURE,
                bound
            ),
        ])
    );
}

/**
 * The surface layers (`surface/layers.ts`), from their table: each alone with only what it
 * requires, with each of its other textures, each texture on UV channel 1, each switch on, and
 * with everything it can read from custom data bound (`CUSTOM_DATA`); then every layer together
 * on channel 0, on channel 1, the map alone on channel 1, and every layer bound.
 */
const SURFACE: Axis[] = (() => {
    const axes: Axis[] = [];
    for (const def of SURFACE_LAYERS) {
        const name = (suffix: string) => (suffix ? `${def.name} ${suffix}` : def.name);
        const textures = fieldKeys(def, 'texture').filter((key) => key !== def.requires);
        axes.push({name: name(''), settings: {[def.name]: layerVariant(def, 0, [])}});
        // Everything bound, with every texture set so each texture's offset is read too.
        axes.push({
            name: name('bound'),
            settings: {[def.name]: layerVariant(def, 0, fieldKeys(def, 'texture'), [], TEXTURE, true)},
        });
        if (def.layout) {
            axes.push({name: name('uv1'), settings: {[def.name]: layerVariant(def, 1, [])}});
            continue;
        }
        for (const key of textures) {
            axes.push({name: name(key), settings: {[def.name]: layerVariant(def, 0, [key])}});
        }
        for (const key of fieldKeys(def, 'textureUV')) {
            const texture = (def.fields[key] as {texture: string}).texture;
            axes.push({name: name(`${key} uv1`), settings: {[def.name]: layerVariant(def, 1, [texture])}});
        }
        for (const key of fieldKeys(def, 'boolean')) {
            axes.push({name: name(key), settings: {[def.name]: layerVariant(def, 0, [], [key])}});
        }
    }
    axes.push({name: 'every layer', settings: everyLayer(0)});
    axes.push({name: 'every layer on uv1', settings: everyLayer(1)});
    axes.push({name: 'every layer, map on uv1', settings: everyLayer(0, 1)});
    axes.push({name: 'every layer bound', settings: everyLayer(0, 0, true)});
    axes.push({name: 'every layer bound on uv1', settings: everyLayer(1, 1, true)});
    return axes;
})();

/** A colour texture whose texels are read in linear space, as an sRGB buffer's are (see `linearTexture`). */
const LINEAR_TEXTURE = {gammaSpace: false} as BaseTexture;

/** The map, and with it each colour texture of a layer, in linear space. */
const LINEAR_TEXTURES: Axis[] = [
    {name: 'linear map', settings: {texture: LINEAR_TEXTURE}},
    ...SURFACE_LAYERS.flatMap((def) =>
        Object.entries(def.fields)
            .filter(([, field]) => field.kind === 'texture' && field.content === 'color')
            .map(([key]) => ({
                name: `linear map linear ${def.name} ${key}`,
                settings: {texture: LINEAR_TEXTURE, [def.name]: layerVariant(def, 0, [key], [], LINEAR_TEXTURE)},
            }))
    ),
];

/** The targets the texture effects are tried on: one per vertex shader and fragment family. */
const SURFACE_TARGETS = [
    'billboard',
    'stretched',
    'beam',
    'mesh',
    'mesh unlit',
    'mesh unlit rim mix',
    'mesh reflecting',
    'trail',
];

/** A scene configuration's defines with `on` set and the rest off, see {@link ShaderImageProcessing}. */
function imageProcessing(on: Partial<ShaderImageProcessing>): ShaderImageProcessing {
    return {
        IMAGEPROCESSING: false,
        WHITEBALANCE: false,
        VIGNETTE: false,
        VIGNETTEBLENDMODEMULTIPLY: false,
        VIGNETTEBLENDMODEOPAQUE: false,
        TONEMAPPING: 0,
        CONTRAST: false,
        EXPOSURE: false,
        COLORCURVES: false,
        COLORGRADING: false,
        COLORGRADING3D: false,
        SAMPLER3DGREENDEPTH: false,
        SAMPLER3DBGRMAP: false,
        DITHER: false,
        IMAGEPROCESSINGPOSTPROCESS: false,
        SKIPFINALCOLORCLAMP: false,
        ...on,
    };
}

/**
 * The scene's image processing: applied by a post process, and in the material with each of its
 * effects and tone mappers at least once.
 */
const IMAGE_PROCESSING: Axis[] = [
    {name: 'post-processed', context: {imageProcessing: imageProcessing({IMAGEPROCESSINGPOSTPROCESS: true})}},
    {name: 'tone mapped', context: {imageProcessing: imageProcessing({IMAGEPROCESSING: true, TONEMAPPING: 1})}},
    {
        name: 'aces exposure contrast',
        context: {
            imageProcessing: imageProcessing({IMAGEPROCESSING: true, TONEMAPPING: 2, EXPOSURE: true, CONTRAST: true}),
        },
    },
    {
        name: 'neutral vignette dither',
        context: {
            imageProcessing: imageProcessing({
                IMAGEPROCESSING: true,
                TONEMAPPING: 3,
                VIGNETTE: true,
                VIGNETTEBLENDMODEMULTIPLY: true,
                DITHER: true,
            }),
        },
    },
    {
        name: 'opaque vignette curves white balance grading',
        context: {
            imageProcessing: imageProcessing({
                IMAGEPROCESSING: true,
                VIGNETTE: true,
                VIGNETTEBLENDMODEOPAQUE: true,
                COLORCURVES: true,
                WHITEBALANCE: true,
                COLORGRADING: true,
                SKIPFINALCOLORCLAMP: true,
            }),
        },
    },
    {
        name: 'grading 3d green depth bgr',
        context: {
            imageProcessing: imageProcessing({
                IMAGEPROCESSING: true,
                COLORGRADING: true,
                COLORGRADING3D: true,
                SAMPLER3DGREENDEPTH: true,
                SAMPLER3DBGRMAP: true,
            }),
        },
    },
];

/** The blends image processing is tried with: over, premultiplied, additive and multiply. */
const IMAGE_PROCESSING_BLEND: Axis[] = [
    NONE,
    {name: 'premultiplied', settings: {materialBlendMode: Constants.ALPHA_PREMULTIPLIED}},
    {name: 'additive fog', settings: {materialBlendMode: Constants.ALPHA_ADD, applyFog: true}},
    {name: 'multiply', settings: {materialBlendMode: Constants.ALPHA_MULTIPLY}},
];

/** The particle's colour left out (`particleColor` off), as Unity's mesh shaders draw a particle. */
const NO_PARTICLE_COLOR: Axis = {name: 'no particle colour', settings: {particleColor: false}};

/** A mesh batch whose geometry has a second UV set. */
const MESH_UV2: Axis = {name: 'uv2', context: {meshUV2: true}};
/**
 * A mesh batch whose geometry has a second UV set and vertex colours: the colours alone where the
 * surface reads no second UV set, both, after one another in the geometry, where it does.
 */
const MESH_UV2_COLORS: Axis = {name: 'uv2 vertex colours', context: {meshUV2: true, meshColors: true}};

/** Soft, alpha-tested and fogged at once, to try the effects with the rest of the fragment. */
const EVERYTHING_ELSE: Axis = {
    name: 'soft packed alpha test fog one-one',
    settings: {softParticles: true, materialAlphaTest: 0.5, applyFog: true, materialBlendMode: Constants.ALPHA_ONEONE},
    context: {depth: {packed: true}},
};

/**
 * Every shader program the library can compile, one per distinct set of defines: every render
 * mode with every combination of sheet, map, soft particles, alpha test and fog, the crossfade of a
 * part of a sheet with every way to place a quad, every blend resolve with and without fog and soft
 * particles, the texture effects alone and together on each shader family, and the scene's image
 * processing on every render mode. What a shader validator compiles, and what an application can
 * warm the shader cache with before its first frame (Unity's ShaderVariantCollection). Built by
 * {@link shaderProgram}, so a variant here is a material a batch would build.
 */
export function shaderVariants(): ShaderVariant[] {
    const seen = new Set<string>();
    const out: ShaderVariant[] = [];
    const add = (axes: Axis[]) => {
        const settings = bare(RenderMode.BillBoard);
        const context: ShaderContext = {depth: null, envAtlasReady: false, meshUV2: false, imageProcessing: null};
        for (const axis of axes) {
            Object.assign(settings, axis.settings);
            Object.assign(context, axis.context);
        }
        const program = shaderProgram(settings, context);
        const key = program.name + ' ' + program.defines.join(',');
        if (seen.has(key)) {
            return;
        }
        seen.add(key);
        const features = axes.map((axis) => axis.name).filter((name) => name !== '');
        out.push({name: `${features.join(', ')} [${program.defines.join(',') || 'none'}]`, program});
    };

    for (const target of TARGETS)
        for (const quad of QUAD)
            for (const tile of TILE)
                for (const map of MAP)
                    for (const soft of SOFT)
                        for (const alphaTest of ALPHA_TEST)
                            for (const fog of FOG) add([target, quad, tile, map, soft, alphaTest, fog]);

    // Tried with each way to place a quad, and with all that an instance and a mesh can have beside a frame.
    const everyAttribute = SURFACE.find((axis) => axis.name === 'every layer bound on uv1')!;
    for (const target of TARGETS) {
        for (const quad of QUAD) for (const rest of [NONE, EVERYTHING_ELSE]) add([target, quad, TILE_STEPS, rest]);
        add([target, TILE_STEPS, everyAttribute, MESH_UV2_COLORS]);
    }

    for (const target of TARGETS)
        for (const blend of BLEND)
            for (const soft of SOFT.slice(0, 2)) for (const map of MAP) add([target, blend, soft, map]);

    for (const target of TARGETS.filter((t) => SURFACE_TARGETS.includes(t.name)))
        for (const uv2 of target.settings?.renderMode === RenderMode.Mesh ? [NONE, MESH_UV2, MESH_UV2_COLORS] : [NONE])
            for (const surface of SURFACE)
                for (const map of MAP)
                    for (const tile of [NONE, TILE[2]])
                        for (const rest of [NONE, EVERYTHING_ELSE]) add([target, uv2, surface, map, tile, rest]);

    for (const target of TARGETS)
        for (const ip of IMAGE_PROCESSING)
            for (const blend of IMAGE_PROCESSING_BLEND) for (const map of MAP) add([target, ip, blend, map]);

    // With the rest of the fragment: soft, alpha-tested, fogged and with every texture effect.
    const everySurface = SURFACE.find((axis) => axis.name === 'every layer')!;
    for (const target of TARGETS.filter((t) => SURFACE_TARGETS.includes(t.name)))
        for (const ip of IMAGE_PROCESSING) add([target, ip, everySurface, MAP[MAP.length - 1], EVERYTHING_ELSE]);

    // Linear colour textures, converted to gamma space without image processing and read as they
    // are with it.
    for (const target of TARGETS.filter((t) => SURFACE_TARGETS.includes(t.name)))
        for (const ip of [NONE, IMAGE_PROCESSING[0]]) for (const linear of LINEAR_TEXTURES) add([target, ip, linear]);

    // Without the particle colour, in gamma and in linear space, alpha-tested as a cutout is.
    for (const target of TARGETS)
        for (const ip of [NONE, IMAGE_PROCESSING[0]])
            for (const alphaTest of ALPHA_TEST) add([target, NO_PARTICLE_COLOR, ip, alphaTest, MAP[1]]);
    return out;
}
