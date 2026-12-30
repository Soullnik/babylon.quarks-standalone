import {Constants} from '@babylonjs/core/Engines/constants';
import type {
    Color4Like,
    ColorGeneratorJSON,
    RotationGeneratorJSON,
    ValueGeneratorJSON,
    Vector2Like,
    Vector3GeneratorJSON,
    Vector3Like,
} from 'quarks.core';
import {
    ColorGenerator,
    ColorGeneratorFromJSON,
    ConstantColor,
    ConstantValue,
    FunctionColorGenerator,
    FunctionValueGenerator,
    GeneratorFromJSON,
    readPart,
    RotationGenerator,
    ValueGenerator,
    ValueGeneratorFromJSON,
    Vector3Generator,
    warnFormat,
} from 'quarks.core';
import type {ParticleSystem} from '../ParticleSystem';
import {RenderMode} from '../VFXBatch';
import {
    DEFAULT_SOFT_FAR_FADE,
    finiteOr0,
    normalizeBursts,
    validCullingMode,
    validLoopRange,
    validMaterialColor,
    validMaterialColorScale,
    validRenderAlignment,
    validRenderFace,
    validRingBufferMode,
    validRotationAxis,
    validScalingMode,
    validSortMode,
    validStopAction,
    validTileCount,
    WHITE_MATERIAL_COLOR,
} from './normalize';
import type {
    BurstParameters,
    BurstParametersJSON,
    ParticleSystemJSONParameters,
    ParticleSystemParameters,
} from './types';

/**
 * One setting of a {@link ParticleSystem} that is a plain value or a generator: how to read it
 * from a system, what its default is, and how it goes to and from JSON and into a copy. The
 * table below drives `toJSON` (which writes only values that differ from the default),
 * `fromJSON` and `clone`, so a setting cannot be added to one and forgotten in another.
 *
 * Settings that live in the document's meta (geometry, material, texture and the texture
 * effects), the render mode's own settings, the shape and the behaviors are handled by the
 * callers, since they need the meta or the system itself.
 */
export interface SettingDescriptor {
    /** The constructor parameter. */
    readonly param: keyof ParticleSystemParameters;
    /** The JSON field, when it is named differently from the parameter. */
    readonly json?: keyof ParticleSystemJSONParameters;
    /** The current value on a system. */
    get(system: ParticleSystem): unknown;
    /**
     * Whether `value` is what the constructor gives a system that leaves the setting out; `system`
     * for a default that depends on its other settings.
     */
    isDefault(value: unknown, system: ParticleSystem): boolean;
    /** The value as JSON. */
    toJSON(value: unknown): unknown;
    /** The constructor parameter for a JSON value that is present; undefined takes the default. */
    fromJSON(json: unknown): unknown;
    /** A copy that shares no mutable state with `value`. */
    clone(value: unknown): unknown;
}

type Generator = {toJSON(): unknown; clone(): unknown};

/** A burst as files hold it, any field left out. */
type BurstJSON = Partial<BurstParametersJSON>;

/** The burst a list holds at `index`, for {@link normalizeBursts}; one that is no object warns and is skipped. */
function readBurst(list: BurstJSON[], index: number): Partial<BurstParameters>[] {
    return readPart(list, index, (burst) => {
        if (typeof burst !== 'object' || burst === null) {
            warnFormat('This burst is not an object; it is skipped.');
            return [];
        }
        const {count} = burst;
        return [
            {
                time: burst.time,
                count:
                    typeof count === 'number'
                        ? new ConstantValue(count)
                        : readPart(burst, 'count', () => ValueGeneratorFromJSON(count)),
                probability: burst.probability,
                interval: burst.interval,
                cycle: burst.cycle ?? burst.cycleCount,
            },
        ];
    });
}

/** A number, boolean or string compared by value. */
function plain<T>(
    param: keyof ParticleSystemParameters,
    get: (system: ParticleSystem) => T,
    defaultValue: T,
    read: (json: unknown) => T | undefined,
    options: {json?: keyof ParticleSystemJSONParameters} = {}
): SettingDescriptor {
    return {
        param,
        json: options.json,
        get,
        isDefault: (value) => value === defaultValue,
        toJSON: (value) => value,
        fromJSON: read,
        clone: (value) => value,
    };
}

function number(json: unknown): number | undefined {
    return typeof json === 'number' ? json : undefined;
}

/** A flipbook count: a whole number of at least 1, see {@link validTileCount}. */
function tileCount(json: unknown): number | undefined {
    return typeof json === 'number' ? validTileCount(json) : undefined;
}

/** A soft fade distance: finite and at least 0, as `validSoftFade`; an invalid one takes the default. */
function softFade(json: unknown): number | undefined {
    return typeof json === 'number' && Number.isFinite(json) && json >= 0 ? json : undefined;
}

/** A boolean; a number counts as true unless it is 0, as files with 0/1 flags meant it. */
function boolean(json: unknown): boolean | undefined {
    if (typeof json === 'number') return json !== 0;
    return typeof json === 'boolean' ? json : undefined;
}

/**
 * A generator, compared with its default through its JSON. `read` turns the JSON back into one;
 * a bare number is read as a constant, but for the colour, whose reader warns about it.
 */
function generator<J>(
    param: keyof ParticleSystemParameters,
    get: (system: ParticleSystem) => Generator,
    defaultValue: () => Generator,
    read: (json: J) => unknown
): SettingDescriptor {
    const defaultJSON = JSON.stringify(defaultValue().toJSON());
    return {
        param,
        get,
        isDefault: (value) => JSON.stringify((value as Generator).toJSON()) === defaultJSON,
        toJSON: (value) => (value as Generator).toJSON(),
        // The generator readers check the JSON they are given, and warn about what they cannot read.
        fromJSON: (json) =>
            typeof json === 'number' && param !== 'startColor' ? new ConstantValue(json) : read(json as J),
        clone: (value) => (value as Generator).clone(),
    };
}

function vectorJSON(value: unknown): number[] | undefined {
    const v = value as {x: number; y: number; z?: number} | undefined;
    if (v === undefined) return undefined;
    return v.z === undefined ? [v.x, v.y] : [v.x, v.y, v.z];
}

/** Every plain and generator setting, in the order `toJSON` writes them. */
export const SETTINGS: ReadonlyArray<SettingDescriptor> = [
    plain('stopAction', (s) => s.stopAction, 'none', validStopAction),
    plain('looping', (s) => s.looping, true, boolean),
    plain('prewarm', (s) => s.prewarm, false, boolean),
    plain('prewarmTime', (s) => s.prewarmTime, 0, number),
    plain('duration', (s) => s.duration, 1, number),
    generator(
        'startDelay',
        (s) => s.startDelay,
        () => new ConstantValue(0),
        ValueGeneratorFromJSON
    ),
    generator(
        'startLife',
        (s) => s.startLife,
        () => new ConstantValue(5),
        ValueGeneratorFromJSON
    ),
    generator(
        'startSpeed',
        (s) => s.startSpeed,
        () => new ConstantValue(0),
        ValueGeneratorFromJSON
    ),
    generator(
        'startRotation',
        (s) => s.startRotation,
        () => new ConstantValue(0),
        (json: ValueGeneratorJSON | RotationGeneratorJSON) =>
            GeneratorFromJSON(json) as RotationGenerator | ValueGenerator | FunctionValueGenerator
    ),
    generator(
        'startSize',
        (s) => s.startSize,
        () => new ConstantValue(1),
        (json: ValueGeneratorJSON | Vector3GeneratorJSON) =>
            GeneratorFromJSON(json) as Vector3Generator | ValueGenerator | FunctionValueGenerator
    ),
    generator(
        'startColor',
        (s) => s.startColor,
        () => new ConstantColor({r: 1, g: 1, b: 1, a: 1}),
        (json: ColorGeneratorJSON) => ColorGeneratorFromJSON(json) as ColorGenerator | FunctionColorGenerator
    ),
    generator(
        'emissionOverTime',
        (s) => s.emissionOverTime,
        () => new ConstantValue(10),
        ValueGeneratorFromJSON
    ),
    generator(
        'emissionOverDistance',
        (s) => s.emissionOverDistance,
        () => new ConstantValue(0),
        ValueGeneratorFromJSON
    ),
    {
        param: 'emissionBursts',
        get: (s) => s.emissionBursts,
        isDefault: (value) => (value as BurstParameters[]).length === 0,
        toJSON: (value) =>
            (value as BurstParameters[]).map((burst) => ({
                time: burst.time,
                count: burst.count.toJSON(),
                probability: burst.probability,
                interval: burst.interval,
                cycle: burst.cycle,
            })),
        fromJSON: (json) =>
            Array.isArray(json)
                ? normalizeBursts(json.flatMap((_, index) => readBurst(json as BurstJSON[], index)))
                : undefined,
        clone: (value) => (value as BurstParameters[]).map((burst) => ({...burst, count: burst.count.clone()})),
    },
    plain('maxParticles', (s) => s.maxParticles, undefined, number),
    plain('ringBufferMode', (s) => s.ringBufferMode, 'disabled', validRingBufferMode),
    {
        param: 'ringBufferLoopRange',
        get: (s) => s.ringBufferLoopRange,
        isDefault: (value) => (value as Vector2Like).x === 0 && (value as Vector2Like).y === 1,
        toJSON: vectorJSON,
        fromJSON: (json) => (Array.isArray(json) ? validLoopRange({x: json[0], y: json[1]}) : undefined),
        clone: (value) => ({x: (value as Vector2Like).x, y: (value as Vector2Like).y}),
    },
    plain('onlyUsedByOther', (s) => s.onlyUsedByOther, false, boolean),
    plain('renderMode', (s) => s.renderMode, RenderMode.BillBoard, number),
    plain('renderOrder', (s) => s.renderOrder, 0, number),
    plain('renderingGroupId', (s) => s.renderingGroupId, 0, number),
    plain(
        'applyFog',
        (s) => s.applyFog,
        true,
        (json) => json !== false
    ),
    plain(
        'applyImageProcessing',
        (s) => s.applyImageProcessing,
        true,
        (json) => json !== false
    ),
    plain('playbackSpeed', (s) => s.playbackSpeed, 1, number),
    plain('cullingMode', (s) => s.cullingMode, 'always', validCullingMode),
    plain(
        'rendererEnabled',
        (s) => s.rendererEnabled,
        true,
        (json) => json !== false
    ),
    plain('scalingMode', (s) => s.scalingMode, 'local', validScalingMode),
    plain('rotationAxis', (s) => s.rotationAxis, 'z', validRotationAxis),
    plain('seed', (s) => s.seed, undefined, number),
    plain('sortMode', (s) => s.sortMode, 'none', validSortMode),
    plain('renderFace', (s) => s.renderFace, 'both', validRenderFace),
    plain('renderAlignment', (s) => s.renderAlignment, 'simulation', validRenderAlignment),
    plain(
        'alignToDirection',
        (s) => s.alignToDirection,
        false,
        (json) => json === true
    ),
    plain('minParticleSize', (s) => s.minParticleSize, 0, number),
    plain('maxParticleSize', (s) => s.maxParticleSize, Infinity, number),
    plain('layerMask', (s) => s.layers.mask, 0x0fffffff, number, {json: 'layers'}),
    generator(
        'startTileIndex',
        (s) => s.startTileIndex,
        () => new ConstantValue(0),
        ValueGeneratorFromJSON
    ),
    plain('uTileCount', (s) => s.uTileCount, 1, tileCount),
    plain('vTileCount', (s) => s.vTileCount, 1, tileCount),
    plain('blendTiles', (s) => s.blendTiles, false, boolean),
    plain('softParticles', (s) => s.softParticles, false, boolean),
    plain(
        'premultipliedMap',
        (s) => s.premultipliedMap,
        false,
        (json) => json === true
    ),
    plain('particleColor', (s) => s.particleColor, true, boolean),
    {
        param: 'materialColor',
        get: (s) => s.materialColor,
        isDefault: (value) => validMaterialColor(value) === WHITE_MATERIAL_COLOR,
        toJSON: (value) => [...validMaterialColor(value)],
        fromJSON: (json) => {
            if (!Array.isArray(json)) return undefined;
            const [r, g, b, a] = validMaterialColor(json);
            return {r, g, b, a};
        },
        clone: (value) => ({...(value as Color4Like)}),
    },
    plain(
        'materialColorScale',
        (s) => s.materialColorScale,
        1,
        (json) => (typeof json === 'number' ? validMaterialColorScale(json) : undefined)
    ),
    plain(
        'sortingFudge',
        (s) => s.sortingFudge,
        0,
        (json) => (typeof json === 'number' ? finiteOr0(json) : undefined)
    ),
    plain(
        'cameraOffset',
        (s) => s.cameraOffset,
        0,
        (json) => (typeof json === 'number' ? finiteOr0(json) : undefined)
    ),
    plain('softFarFade', (s) => s.softFarFade, DEFAULT_SOFT_FAR_FADE, softFade),
    plain('softNearFade', (s) => s.softNearFade, 0, softFade),
    plain('blendMode', (s) => s.blending, Constants.ALPHA_ADD, number, {json: 'blending'}),
    plain('transparent', (s) => s.transparent, true, boolean),
    plain('depthTest', (s) => s.depthTest, true, boolean),
    {
        // Its default follows the surface: written only when it differs from `!transparent`.
        param: 'depthWrite',
        get: (s) => s.depthWrite,
        isDefault: (value, system) => value === !system.transparent,
        toJSON: (value) => value,
        fromJSON: boolean,
        clone: (value) => value,
    },
    plain('alphaTest', (s) => s.alphaTest, 0, number),
    plain('worldSpace', (s) => s.worldSpace, false, boolean),
    {
        param: 'pivot',
        get: (s) => s.pivot,
        isDefault: (value) => value === undefined,
        toJSON: vectorJSON,
        fromJSON: (json) => (Array.isArray(json) ? {x: json[0] ?? 0, y: json[1] ?? 0, z: json[2] ?? 0} : undefined),
        clone: (value) => {
            const v = value as Vector3Like | undefined;
            return v === undefined ? undefined : {x: v.x, y: v.y, z: v.z};
        },
    },
    {
        param: 'flip',
        get: (s) => s.flip,
        isDefault: (value) => value === undefined,
        toJSON: vectorJSON,
        fromJSON: (json) => (Array.isArray(json) ? {x: json[0] ?? 0, y: json[1] ?? 0} : undefined),
        clone: (value) => {
            const v = value as Vector2Like | undefined;
            return v === undefined ? undefined : {x: v.x, y: v.y};
        },
    },
];

/** The JSON field a setting is written under. */
export function settingJSONKey(setting: SettingDescriptor): string {
    return setting.json ?? setting.param;
}

/** The settings of `system` that differ from their defaults, as JSON fields. */
export function settingsToJSON(system: ParticleSystem): Record<string, unknown> {
    const json: Record<string, unknown> = {};
    for (const setting of SETTINGS) {
        const value = setting.get(system);
        if (!setting.isDefault(value, system)) {
            json[settingJSONKey(setting)] = setting.toJSON(value);
        }
    }
    return json;
}

/** Constructor parameters for the settings a document has; missing ones are left out, so they take the default. */
export function settingsFromJSON(json: ParticleSystemJSONParameters): Partial<ParticleSystemParameters> {
    const parameters: Record<string, unknown> = {};
    const fields = json as unknown as Record<string, unknown>;
    for (const setting of SETTINGS) {
        const value = fields[settingJSONKey(setting)];
        if (value === undefined || value === null) {
            continue;
        }
        const key = settingJSONKey(setting);
        const read = readPart(fields, key, (value) => setting.fromJSON(value));
        if (read !== undefined) {
            parameters[setting.param] = read;
        }
    }
    // Files before 0.29 wrote the stop action as `autoDestroy`.
    if (parameters.stopAction === undefined && fields.autoDestroy === true) {
        parameters.stopAction = 'destroy';
    }
    return parameters as Partial<ParticleSystemParameters>;
}

/** Constructor parameters that copy every setting of `system`. */
export function settingsForClone(system: ParticleSystem): Partial<ParticleSystemParameters> {
    const parameters: Record<string, unknown> = {};
    for (const setting of SETTINGS) {
        parameters[setting.param] = setting.clone(setting.get(system));
    }
    return parameters as Partial<ParticleSystemParameters>;
}
