import type {BaseTexture} from '@babylonjs/core/Materials/Textures/baseTexture';
import {normalizeTextureUV, textureLayoutEqual, TextureUV, textureUVEqual, textureUVToJSON} from './textureUV';

// How a surface layer is declared: its fields, each of a kind that says how it is normalised,
// compared, drawn, saved and described, and the code it adds to the fragment shader. Everything
// a layer needs elsewhere (the batch key, the material's defines and uniforms, the file, the
// schema, an editor's panel) is derived from this declaration, see `layers.ts`.

/** What every field of a surface layer says about itself, for an editor to show it. */
export interface SurfaceFieldInfo {
    /** A short name for an editor's label. */
    readonly label: string;
    /** One or two sentences for an editor's tooltip. */
    readonly description: string;
}

/**
 * A texture of a layer. Its identity is part of the shader key: systems that use different
 * textures are drawn by different batches.
 */
export interface SurfaceTextureField extends SurfaceFieldInfo {
    /** See {@link SurfaceField}. */
    readonly kind: 'texture';
    /**
     * `'color'`: a colour texture, brought into the working colour space by its own `gammaSpace`.
     * `'data'`: numbers (a mask, a noise, a key), read as they are stored.
     */
    readonly content: 'color' | 'data';
}

/** How one of the layer's textures is laid over the particle, see {@link TextureUV}. */
export interface SurfaceTextureUVField extends SurfaceFieldInfo {
    /** See {@link SurfaceField}. */
    readonly kind: 'textureUV';
    /** The layer's texture field this one lays. */
    readonly texture: string;
    /** What the fields left out read as. */
    readonly default: Readonly<Partial<TextureUV>>;
}

/** A number the shader reads as a uniform: changing it does not recompile. */
export interface SurfaceNumberField extends SurfaceFieldInfo {
    /** See {@link SurfaceField}. */
    readonly kind: 'number';
    /** What it reads as when left out or not finite. */
    readonly default: number;
    /** The smallest value it takes; a smaller one is raised to it. */
    readonly min?: number;
    /** The largest value it takes; a larger one is lowered to it. */
    readonly max?: number;
}

/** One of a set of names, read by the shader as the vector `encode` gives it. */
export interface SurfaceEnumField extends SurfaceFieldInfo {
    /** See {@link SurfaceField}. */
    readonly kind: 'enum';
    /** What it reads as when left out or not one of {@link values}. */
    readonly default: string;
    /** The names it may take, in the order an editor lists them. */
    readonly values: readonly string[];
    /** The `vec4` uniform the shader reads for `value`. */
    encode(value: string): readonly [number, number, number, number];
}

/** An RGB colour, in gamma space like the particle colours; may exceed 1. */
export interface SurfaceColorField extends SurfaceFieldInfo {
    /** See {@link SurfaceField}. */
    readonly kind: 'color3';
    /** What it reads as when left out; a channel that is not finite reads as its default. */
    readonly default: readonly [number, number, number];
}

/** A switch compiled into the shader: changing it recompiles. Off when left out. */
export interface SurfaceBooleanField extends SurfaceFieldInfo {
    /** See {@link SurfaceField}. */
    readonly kind: 'boolean';
    /**
     * True when the layer's code reads `quarksUVOffset`, the UV distortion's push, while the
     * switch is on; it reads zero when no layer distorts.
     */
    readonly readsUVOffset?: boolean;
}

/**
 * One field of a {@link SurfaceLayerDefinition}, by kind:
 *
 * | Kind | Shader key (a change recompiles) | Live (a uniform) | File |
 * | --- | --- | --- | --- |
 * | `texture` | the texture | — | the texture's uuid |
 * | `textureUV` | the channel | tiling, offset, scroll | the fields that differ from its default |
 * | `number` | — | the value | when it differs from its default |
 * | `enum` | — | `encode(value)` | when it differs from its default |
 * | `color3` | — | the colour | when it differs from its default |
 * | `boolean` | on or off | — | when on |
 */
export type SurfaceField =
    | SurfaceTextureField
    | SurfaceTextureUVField
    | SurfaceNumberField
    | SurfaceEnumField
    | SurfaceColorField
    | SurfaceBooleanField;

/**
 * Where a layer's code runs in the fragment shader, in this order (see `shaders/chunks/surface.ts`):
 *
 * - `start`: before anything is sampled; `baseColor` holds the particle's colour.
 * - `uv`: after the map's UV is laid by its own layout; a layer adds to `quarksUVOffset`, which
 *   moves the map's UV (both cells of a blended sheet) once every `uv` hook has run.
 * - `texel`: after the map is sampled at that UV (white without a map), in `texColor`, before the
 *   particle's colour multiplies it.
 * - `final`: after the particle's colour has multiplied the texel, in `baseColor`.
 */
export type SurfaceHook = 'start' | 'uv' | 'texel' | 'final';

/** A layer's shader code in one language: declarations at file scope, and code for each hook. */
export type SurfaceShaderCode = Partial<Record<SurfaceHook | 'declarations', string>>;

/**
 * A uniform a layer derives from its value rather than reads from a field, written on every bind
 * (the gradient ramp's texel-centre range, read off the ramp's size).
 */
export interface SurfaceDerivedUniform {
    /** Appended to the layer's prefix for the uniform's name, and to `<prefix>_` for its local. */
    readonly name: string;
    /** Its type; only two-component vectors are needed so far. */
    readonly type: 'vec2';
    /** Writes its value for the layer to `out`, as `out.set(x, y)`; it runs on every bind, so it allocates nothing. */
    value(layer: Record<string, unknown>, out: {set(x: number, y: number): unknown}): void;
}

/**
 * Where a layer sits in the surface pipeline: its code at each hook runs in the order of
 * {@link SURFACE_STAGES}. See {@link SURFACE_LAYERS}.
 */
export type SurfaceStage = 'uv' | 'distortion' | 'mask' | 'gradient' | 'erosion';

/** The stages of the surface pipeline, in the order the fragment shader runs them. */
export const SURFACE_STAGES: readonly SurfaceStage[] = ['uv', 'distortion', 'mask', 'gradient', 'erosion'];

/**
 * One surface layer: a texture effect of a particle's surface, declared once. Its value is an
 * object of its {@link fields}, or, for a {@link layout} layer, the {@link TextureUV} it lays the
 * main map with. See {@link SURFACE_LAYERS}.
 *
 * A description to read, for an editor or a tool: the library draws the layers of its own table
 * and takes none from an app. Its {@link define}, {@link prefix}, {@link glsl} and {@link wgsl}
 * are part of the generated shader sources, which a minor may change.
 */
export interface SurfaceLayerDefinition {
    /** Its setting on a system and in the batch settings, and its field in a material entry. */
    readonly name: string;
    /** A short name for an editor. */
    readonly label: string;
    /** What it does, for an editor. */
    readonly description: string;
    /** Its place in the pipeline. */
    readonly stage: SurfaceStage;
    /** The define compiled in while the layer is on; its fields' defines start with it. */
    readonly define: string;
    /** The stem of its uniforms, samplers and shader locals. */
    readonly prefix: string;
    /**
     * True for the main map's own layout (`mapUV`): the value is a {@link TextureUV}, and unset
     * when it is the identity, which costs nothing.
     */
    readonly layout?: boolean;
    /** Its fields, in the order a file writes them and an editor shows them. */
    readonly fields: Readonly<Record<string, SurfaceField>>;
    /** A texture field without which the layer is off. Left out, any value given turns it on. */
    readonly requires?: string;
    /** True when the layer needs a texel without a map: it is then white. */
    readonly readsTexel?: boolean;
    /** True when the layer reads the map's texel as a key, so the map is not colour-converted. */
    readonly mapAsData?: boolean;
    /** Uniforms derived from the value; see {@link SurfaceDerivedUniform}. */
    readonly derived?: readonly SurfaceDerivedUniform[];
    /** Its code, in both languages. */
    readonly glsl: SurfaceShaderCode;
    /** See {@link glsl}. */
    readonly wgsl: SurfaceShaderCode;
}

/** A layer value seen generically: a record of its fields, or for a layout layer a {@link TextureUV}. */
type LayerRecord = Record<string, unknown>;

function finite(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function isRecord(value: unknown): value is LayerRecord {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** The complete value of `def` from a partial one, or undefined when the layer is off. */
export function normalizeLayer(def: SurfaceLayerDefinition, value: unknown): unknown {
    if (!isRecord(value)) {
        return undefined;
    }
    if (def.layout) {
        const uv = normalizeTextureUV(value as Partial<TextureUV>);
        return textureUVToJSON(uv) === undefined ? undefined : uv;
    }
    if (def.requires !== undefined && !value[def.requires]) {
        return undefined;
    }
    const out: LayerRecord = {};
    for (const [key, field] of Object.entries(def.fields)) {
        out[key] = normalizeField(field, value[key]);
    }
    return out;
}

function normalizeField(field: SurfaceField, value: unknown): unknown {
    switch (field.kind) {
        case 'texture':
            return value ?? null;
        case 'textureUV':
            return normalizeTextureUV(value as Partial<TextureUV> | undefined, field.default);
        case 'number': {
            let n = finite(value, field.default);
            if (field.min !== undefined) n = Math.max(field.min, n);
            if (field.max !== undefined) n = Math.min(field.max, n);
            return n;
        }
        case 'enum':
            return typeof value === 'string' && field.values.includes(value) ? value : field.default;
        case 'color3': {
            const color = Array.isArray(value) ? value : field.default;
            return [
                finite(color[0], field.default[0]),
                finite(color[1], field.default[1]),
                finite(color[2], field.default[2]),
            ];
        }
        case 'boolean':
            return value === true;
    }
}

/**
 * True when both values of `def` are the same (or both off), field by field: what a file would
 * write for them is the same. Both must be normalised. A batch compares less, see
 * {@link layerShaderKeyEqual} and {@link layerLiveEqual}.
 */
export function layerEqual(def: SurfaceLayerDefinition, a: unknown, b: unknown): boolean {
    if (a === b) {
        return true;
    }
    if (!a || !b) {
        return false;
    }
    if (def.layout) {
        return textureUVEqual(a as TextureUV, b as TextureUV);
    }
    const x = a as LayerRecord;
    const y = b as LayerRecord;
    for (const [key, field] of Object.entries(def.fields)) {
        if (field.kind === 'textureUV') {
            if (!textureUVEqual(x[key] as TextureUV, y[key] as TextureUV)) return false;
        } else if (field.kind === 'color3') {
            const p = x[key] as number[];
            const q = y[key] as number[];
            if (p[0] !== q[0] || p[1] !== q[1] || p[2] !== q[2]) return false;
        } else if (x[key] !== y[key]) {
            return false;
        }
    }
    return true;
}

/** The texture `field` lays, when the layer has it set: a layout without its texture compiles to nothing. */
function laidTexture(layer: LayerRecord, field: SurfaceTextureUVField): unknown {
    return layer[field.texture];
}

/**
 * Whether two normalised values of `def` compile to the same shader: both off, or both on with
 * the same textures, the same UV channel for each texture set, and the same switches.
 */
export function layerShaderKeyEqual(def: SurfaceLayerDefinition, a: unknown, b: unknown): boolean {
    if (!a || !b) {
        return !a === !b;
    }
    if (def.layout) {
        return (a as TextureUV).channel === (b as TextureUV).channel;
    }
    const x = a as LayerRecord;
    const y = b as LayerRecord;
    for (const [key, field] of Object.entries(def.fields)) {
        if (field.kind === 'texture' || field.kind === 'boolean') {
            if (x[key] !== y[key]) return false;
        } else if (field.kind === 'textureUV' && laidTexture(x, field)) {
            if ((x[key] as TextureUV).channel !== (y[key] as TextureUV).channel) return false;
        }
    }
    return true;
}

/**
 * Whether two normalised values of `def` with the same shader key set its uniforms to the same
 * values: its numbers, names and colours, and how each texture is tiled, offset and scrolled.
 */
export function layerLiveEqual(def: SurfaceLayerDefinition, a: unknown, b: unknown): boolean {
    if (!a || !b) {
        return !a === !b;
    }
    if (def.layout) {
        return textureLayoutEqual(a as TextureUV, b as TextureUV);
    }
    const x = a as LayerRecord;
    const y = b as LayerRecord;
    for (const [key, field] of Object.entries(def.fields)) {
        switch (field.kind) {
            case 'number':
            case 'enum':
                if (x[key] !== y[key]) return false;
                break;
            case 'color3': {
                const p = x[key] as number[];
                const q = y[key] as number[];
                if (p[0] !== q[0] || p[1] !== q[1] || p[2] !== q[2]) return false;
                break;
            }
            case 'textureUV':
                if (!textureLayoutEqual(x[key] as TextureUV, y[key] as TextureUV)) return false;
                break;
        }
    }
    return true;
}

/** Whether a texture of the normalised `layer` is sampled on UV channel 1. */
export function layerReadsUV1(def: SurfaceLayerDefinition, layer: unknown): boolean {
    if (!layer) {
        return false;
    }
    if (def.layout) {
        return (layer as TextureUV).channel === 1;
    }
    const record = layer as LayerRecord;
    return Object.entries(def.fields).some(
        ([key, field]) =>
            field.kind === 'textureUV' && !!laidTexture(record, field) && (record[key] as TextureUV).channel === 1
    );
}

/**
 * The normalised `layer` as a material entry writes it: each field only when it differs from its
 * default, textures as `textureRef` gives them (`slot` names the field in a warning).
 */
export function layerToJSON(
    def: SurfaceLayerDefinition,
    layer: unknown,
    textureRef: (texture: BaseTexture | null, slot: string) => string | undefined
): unknown {
    if (!layer) {
        return undefined;
    }
    if (def.layout) {
        return textureUVToJSON(layer as TextureUV);
    }
    const record = layer as LayerRecord;
    const json: LayerRecord = {};
    for (const [key, field] of Object.entries(def.fields)) {
        const value = record[key];
        let written: unknown;
        switch (field.kind) {
            case 'texture':
                written = textureRef(value as BaseTexture | null, `${def.name}.${key}`);
                break;
            case 'textureUV':
                written = textureUVToJSON(value as TextureUV, field.default);
                break;
            case 'number':
            case 'enum':
                written = value !== field.default ? value : undefined;
                break;
            case 'color3': {
                const color = value as [number, number, number];
                written = color.some((c, i) => c !== field.default[i]) ? [...color] : undefined;
                break;
            }
            case 'boolean':
                written = value === true ? true : undefined;
                break;
        }
        if (written !== undefined) {
            json[key] = written;
        }
    }
    return json;
}

/**
 * The value of `def` a material entry's `json` gives, its textures resolved by `texture`, to be
 * normalised by whoever takes it; undefined when the entry has none.
 */
export function layerFromJSON<T>(def: SurfaceLayerDefinition, json: unknown, texture: (ref: unknown) => T): unknown {
    if (!isRecord(json)) {
        return undefined;
    }
    if (def.layout) {
        return json;
    }
    const out: LayerRecord = {...json};
    for (const [key, field] of Object.entries(def.fields)) {
        if (field.kind === 'texture' && key in json) {
            out[key] = texture(json[key]);
        }
    }
    return out;
}

/** The JSON Schema of the layer's field in a material entry (`$defs` of `effect.schema.json`). */
export function layerSchema(def: SurfaceLayerDefinition): Record<string, unknown> {
    if (def.layout) {
        return {$ref: '#/$defs/textureUV'};
    }
    const properties: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(def.fields)) {
        switch (field.kind) {
            case 'texture':
                properties[key] = {$ref: '#/$defs/uuid'};
                break;
            case 'textureUV':
                properties[key] = {$ref: '#/$defs/textureUV'};
                break;
            case 'number':
                properties[key] = {type: 'number'};
                break;
            case 'enum':
                properties[key] = {enum: [...field.values]};
                break;
            case 'color3':
                properties[key] = {$ref: '#/$defs/vec3'};
                break;
            case 'boolean':
                properties[key] = {type: 'boolean'};
                break;
        }
    }
    return {type: 'object', additionalProperties: false, properties};
}

/** `name` with its first letter upper-cased. */
export function capitalize(name: string): string {
    return name.charAt(0).toUpperCase() + name.slice(1);
}

/** `camelCase` as `CAMEL_CASE`. */
export function upperSnake(name: string): string {
    return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
}

/** The names a texture field of `def` goes by in the shader. */
export function textureNames(def: SurfaceLayerDefinition, key: string) {
    const sampler = def.prefix + capitalize(key);
    const define = `${def.define}_${upperSnake(key)}`;
    return {
        /** The sampler (and, in WGSL, `<sampler>Sampler`). */
        sampler,
        /** Defined while the texture is set (not for the layer's required texture, which is always). */
        define,
        /** Defined when a colour texture's texels are linear. */
        linear: `${define}_LINEAR`,
        /** The `vec4` its layout is written to. */
        transform: `${sampler}Transform`,
        /** Defined when its layout reads UV channel 1. */
        uv1: `${define}_UV1`,
        /** The shader local holding the UV it is sampled at. */
        uv: `${def.prefix}_${key}UV`,
    };
}

/** The names the main map's layout (a {@link SurfaceLayerDefinition.layout} layer) goes by. */
export function layoutNames(def: SurfaceLayerDefinition) {
    return {transform: `${def.prefix}Transform`, uv1: `${def.define}_UV1`};
}

/** The uniform a number, name, colour or derived value of `def` is written to, and its shader local. */
export function uniformNames(def: SurfaceLayerDefinition, key: string) {
    return {uniform: def.prefix + capitalize(key), local: `${def.prefix}_${key}`};
}
