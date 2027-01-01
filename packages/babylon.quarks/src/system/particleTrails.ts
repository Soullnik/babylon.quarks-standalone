import {Constants} from '@babylonjs/core/Engines/constants';
import {
    type ColorGenerator,
    colorGeneratorFrom,
    ColorGeneratorFromJSON,
    ColorRange,
    ConstantColor,
    ConstantValue,
    type FunctionColorGenerator,
    type FunctionValueGenerator,
    RandomColor,
    readFormatPart,
    readPart,
    type ValueGenerator,
    valueGeneratorFrom,
    ValueGeneratorFromJSON,
    warnFormat,
} from 'quarks.core';
import type {VFXBatchSettings} from '../BatchedRenderer';
import {normalizeSurfaceLayers} from '../surface/layers';
import {
    trailCurveTension,
    type TrailOptions,
    trailTessellation,
    trailTextureMode,
    trailTextureScale,
} from '../trailSettings';
import {resolveMaterialSettings} from './materialResolve';
import {validAlphaTest, validMaterialColor, validMaterialColorScale, WHITE_MATERIAL_COLOR} from './normalize';
import type {ParticleTrails, ParticleTrailsJSON, ParticleTrailsParameters} from './types';

// The `trails` setting of a system: normalised, written, read and copied from one table, so a field
// cannot be added to one and forgotten in another. The ribbons themselves are in ParticleRibbons.ts.

type Generator = ValueGenerator | FunctionValueGenerator | ColorGenerator | FunctionColorGenerator;
type PlainName =
    | 'ratio'
    | 'minVertexDistance'
    | 'worldSpace'
    | 'dieWithParticles'
    | 'sizeAffectsWidth'
    | 'sizeAffectsLifetime'
    | 'inheritParticleColor'
    | 'textureMode'
    | 'textureScale'
    | 'tessellation'
    | 'curveTension'
    | 'premultipliedMap'
    | 'materialColorScale';
type GeneratorName = 'lifetime' | 'colorOverLifetime' | 'colorOverTrail' | 'widthOverTrail';

const onUnlessFalse = (value: unknown): boolean => value !== false;
const offUnlessTrue = (value: unknown): boolean => value === true;

/** Each plain setting's value for one given; what it gives for undefined is the default. */
const PLAIN: {readonly [name in PlainName]: (value: unknown) => ParticleTrails[name]} = {
    ratio: (value) => (typeof value === 'number' && value < 1 ? Math.max(0, value) : 1),
    minVertexDistance: (value) => (typeof value === 'number' && value >= 0 && value < Infinity ? value : 0.2),
    worldSpace: offUnlessTrue,
    dieWithParticles: onUnlessFalse,
    sizeAffectsWidth: onUnlessFalse,
    sizeAffectsLifetime: offUnlessTrue,
    inheritParticleColor: onUnlessFalse,
    textureMode: (textureMode) => trailTextureMode({textureMode} as TrailOptions),
    textureScale: (textureScale) => trailTextureScale({textureScale} as TrailOptions),
    tessellation: (tessellation) => trailTessellation({tessellation} as TrailOptions),
    curveTension: (curveTension) => trailCurveTension({curveTension} as TrailOptions),
    premultipliedMap: offUnlessTrue,
    materialColorScale: validMaterialColorScale,
};

const one = (): Generator => new ConstantValue(1);
const white = (): Generator => new ConstantColor({r: 1, g: 1, b: 1, a: 1});

/** Each generator setting's default, reader, and what makes one of the short forms it may be given in. */
const GENERATORS: {
    readonly [name in GeneratorName]: readonly [
        fallback: () => Generator,
        read: (json: never) => Generator,
        from: (input: never, setting: string) => Generator,
    ];
} = {
    lifetime: [one, ValueGeneratorFromJSON, valueGeneratorFrom],
    colorOverLifetime: [white, ColorGeneratorFromJSON, colorGeneratorFrom],
    colorOverTrail: [white, ColorGeneratorFromJSON, colorGeneratorFrom],
    widthOverTrail: [one, ValueGeneratorFromJSON, valueGeneratorFrom],
};

/** The names of the generator settings, in the order each ribbon rolls them. */
export const TRAIL_GENERATORS = Object.keys(GENERATORS) as readonly GeneratorName[];

const defaultGeneratorJSON = Object.fromEntries(
    TRAIL_GENERATORS.map((name) => [name, JSON.stringify(GENERATORS[name][0]().toJSON())])
);

/** Whether the generator setting `name` of `trails` is what it is when left out. */
export function isDefaultTrailGenerator(trails: ParticleTrails, name: GeneratorName): boolean {
    return JSON.stringify(trails[name].toJSON()) === defaultGeneratorJSON[name];
}

/** A generator setting as given, or its default; a random colour is rolled once for each ribbon. */
function validGenerator(name: GeneratorName, value: unknown): Generator {
    const [fallback, , from] = GENERATORS[name];
    if (value === undefined || value === null) {
        return fallback();
    }
    if (name !== 'lifetime' && Array.isArray(value)) {
        // It would read as going from the one to the other, along the trail or over the life.
        throw new TypeError(
            `trails.${name}: takes no pair; give a curve or a gradient, or a generator for a random one`
        );
    }
    const generator = from(value as never, `trails.${name}`);
    return generator instanceof RandomColor ? new ColorRange(generator.a, generator.b) : generator;
}

/** The `trails` of a system from what it was given: every default filled in, or undefined for none. */
export function normalizeTrails(given: ParticleTrailsParameters | null | undefined): ParticleTrails | undefined {
    if (given === null || typeof given !== 'object') {
        return undefined;
    }
    const out: Record<string, unknown> = {};
    for (const name of Object.keys(PLAIN) as PlainName[]) {
        out[name] = PLAIN[name](given[name]);
    }
    for (const name of TRAIL_GENERATORS) {
        out[name] = validGenerator(name, given[name]);
    }
    // Read as the system's own material is: what is given here wins, what neither names is the default.
    const resolved = resolveMaterialSettings(given.material, given, {
        texture: null,
        materialBlendMode: Constants.ALPHA_ADD,
        materialTransparent: true,
        materialDepthTest: true,
        materialAlphaTest: 0,
    } as VFXBatchSettings);
    const {texture, blendMode, depthTest} = resolved;
    // A material that never blends may say so with undefined.
    const transparent = Boolean(resolved.transparent);
    const [r, g, b, a] = validMaterialColor(given.materialColor);
    return {
        ...out,
        texture,
        blendMode,
        transparent,
        depthTest,
        // Until it is chosen, it follows the surface.
        depthWrite: (resolved.depthWrite as boolean | undefined) ?? !transparent,
        alphaTest: validAlphaTest(resolved.alphaTest),
        materialColor: {r, g, b, a},
        ...normalizeSurfaceLayers(given),
    } as ParticleTrails;
}

/** The part of a system's render settings that `trails` have of their own. */
export function trailMaterialSettings(trails: ParticleTrails): Partial<VFXBatchSettings> {
    return {
        texture: trails.texture,
        materialBlendMode: trails.blendMode,
        materialTransparent: trails.transparent,
        materialDepthTest: trails.depthTest,
        materialDepthWrite: trails.depthWrite,
        materialAlphaTest: trails.alphaTest,
        premultipliedMap: trails.premultipliedMap,
        materialColor: validMaterialColor(trails.materialColor),
        materialColorScale: trails.materialColorScale,
        // Those that are off too, which clear the particles' own.
        ...normalizeSurfaceLayers(trails),
    };
}

/** `trails` as JSON, each setting only when it is not the default; `material` names their material entry. */
export function trailsToJSON(trails: ParticleTrails, material: string): ParticleTrailsJSON {
    const json: Record<string, unknown> = {};
    for (const name of Object.keys(PLAIN) as PlainName[]) {
        if (trails[name] !== PLAIN[name](undefined)) {
            json[name] = trails[name];
        }
    }
    for (const name of TRAIL_GENERATORS) {
        if (!isDefaultTrailGenerator(trails, name)) {
            json[name] = trails[name].toJSON();
        }
    }
    const color = validMaterialColor(trails.materialColor);
    if (color !== WHITE_MATERIAL_COLOR) {
        json.materialColor = [...color];
    }
    json.material = material;
    return json;
}

/**
 * The `trails` a file gives, with what `material` reads of the entry they name. Anything but an object
 * warns and is none.
 */
export function trailsFromJSON(
    json: unknown,
    material: (uuid: string | undefined) => ParticleTrailsParameters
): ParticleTrailsParameters | undefined {
    if (json === undefined || json === null) {
        return undefined;
    }
    return readFormatPart('trails', () => {
        if (typeof json !== 'object' || Array.isArray(json)) {
            warnFormat('The trails are not an object; the particles have none');
            return undefined;
        }
        const given = json as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const name of Object.keys(PLAIN)) {
            out[name] = given[name];
        }
        for (const name of TRAIL_GENERATORS) {
            const value = given[name];
            if (typeof value === 'number' && GENERATORS[name][1] === ValueGeneratorFromJSON) {
                out[name] = new ConstantValue(value);
            } else if (value !== undefined && value !== null) {
                out[name] = readPart(given, name, (part) => GENERATORS[name][1](part as never));
            }
        }
        return {
            ...out,
            materialColor: given.materialColor as ParticleTrailsParameters['materialColor'],
            ...material(given.material as string | undefined),
        };
    });
}

/** `trails` for a copy of the system: generators of its own, the same material and textures. */
export function cloneTrails(trails: ParticleTrails): ParticleTrailsParameters {
    return {
        ...trails,
        lifetime: trails.lifetime.clone(),
        colorOverLifetime: trails.colorOverLifetime.clone(),
        colorOverTrail: trails.colorOverTrail.clone(),
        widthOverTrail: trails.widthOverTrail.clone(),
    };
}
