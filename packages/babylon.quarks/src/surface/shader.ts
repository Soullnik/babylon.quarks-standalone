import type {BaseTexture} from '@babylonjs/core/Materials/Textures/baseTexture';
import {Vector2, Vector3, Vector4} from '@babylonjs/core/Maths/math.vector';
import {customDataIndex} from './customData';
import {
    layerBindings,
    layerReadsCustomData,
    layoutNames,
    SurfaceField,
    SurfaceHook,
    SurfaceLayerDefinition,
    textureNames,
    uniformNames,
    upperSnake,
} from './fields';
import type {SurfaceLayerName, SurfaceLayerSettings} from './layerTypes';
import {readsUV1, SURFACE_PIPELINE} from './layers';
import {boundOffset, boundOffsetIndices, linearTexture, textureTransform, TextureUV} from './textureUV';

// The surface layers' part of a material, derived from their declarations: the defines, uniforms
// and samplers a program is built with, the shader code in both languages, and the values a batch
// writes to its material.

type Language = 'glsl' | 'wgsl';
type LayerRecord = Record<string, unknown>;

/** The layers of `settings` that are on, with their values. */
function activeLayers(settings: SurfaceLayerSettings): Array<[SurfaceLayerDefinition, unknown]> {
    const out: Array<[SurfaceLayerDefinition, unknown]> = [];
    for (const def of SURFACE_PIPELINE) {
        const value = settings[def.name as SurfaceLayerName];
        if (value) {
            out.push([def, value]);
        }
    }
    return out;
}

function fieldsOf(def: SurfaceLayerDefinition): Array<[string, SurfaceField]> {
    return Object.entries(def.fields);
}

/**
 * Whether a layer of `settings` reads the particle's custom data, so its batch gives the material
 * the `customData1` and `customData2` attributes (`CUSTOM_DATA`).
 */
export function surfaceReadsCustomData(settings: SurfaceLayerSettings): boolean {
    return activeLayers(settings).some(([def, value]) => layerReadsCustomData(def, value));
}

/** The texture-UV field that lays the texture field `key`, if any. */
function layoutOf(def: SurfaceLayerDefinition, key: string): string | undefined {
    return fieldsOf(def).find(([, field]) => field.kind === 'textureUV' && field.texture === key)?.[0];
}

/**
 * Adds the surface layers' defines, uniforms and samplers for `settings` to a program's lists.
 * `UV1` comes first, for the vertex shaders, when a texture reads UV channel 1.
 */
export function surfaceProgramParts(
    settings: SurfaceLayerSettings,
    defines: string[],
    uniforms: string[],
    samplers: string[]
): void {
    if (readsUV1(settings)) {
        defines.push('UV1');
    }
    if (surfaceReadsCustomData(settings)) {
        defines.push('CUSTOM_DATA');
    }
    for (const [def, value] of activeLayers(settings)) {
        defines.push(def.define);
        if (def.layout) {
            const names = layoutNames(def);
            uniforms.push(names.transform);
            if ((value as TextureUV).channel === 1) {
                defines.push(names.uv1);
            }
            if (boundOffset(value as TextureUV) !== undefined) {
                defines.push(names.offsetCustom);
                uniforms.push(names.offsetIndex);
            }
            continue;
        }
        const layer = value as LayerRecord;
        for (const key of Object.keys(layerBindings(layer) ?? {})) {
            const names = uniformNames(def, key);
            defines.push(names.custom);
            uniforms.push(names.index);
        }
        for (const [key, field] of fieldsOf(def)) {
            switch (field.kind) {
                case 'texture': {
                    const texture = layer[key] as BaseTexture | null;
                    if (!texture) break;
                    const names = textureNames(def, key);
                    if (def.requires !== key) defines.push(names.define);
                    if (field.content === 'color' && linearTexture(texture)) defines.push(names.linear);
                    samplers.push(names.sampler);
                    const uv = layoutOf(def, key);
                    if (uv !== undefined) {
                        uniforms.push(names.transform);
                        if ((layer[uv] as TextureUV).channel === 1) defines.push(names.uv1);
                        if (boundOffset(layer[uv] as TextureUV) !== undefined) {
                            defines.push(names.offsetCustom);
                            uniforms.push(names.offsetIndex);
                        }
                    }
                    break;
                }
                case 'number':
                case 'enum':
                case 'color3':
                    uniforms.push(uniformNames(def, key).uniform);
                    break;
                case 'boolean':
                    if (layer[key] === true) defines.push(`${def.define}_${upperSnake(key)}`);
                    break;
            }
        }
        for (const derived of def.derived ?? []) {
            uniforms.push(uniformNames(def, derived.name).uniform);
        }
    }
}

/** The colour textures the layers of `settings` sample, whose colour space their program reads. */
export function surfaceColorTextures(settings: SurfaceLayerSettings): BaseTexture[] {
    const out: BaseTexture[] = [];
    for (const [def, value] of activeLayers(settings)) {
        if (def.layout) continue;
        for (const [key, field] of fieldsOf(def)) {
            const texture = (value as LayerRecord)[key];
            if (field.kind === 'texture' && field.content === 'color' && texture) out.push(texture as BaseTexture);
        }
    }
    return out;
}

/**
 * What a batch writes the surface layers to: its material, or the effect bound for the draw.
 * ShaderMaterial keeps the vector it is given, not a copy, so each uniform gets a vector of its own.
 */
interface UniformTarget {
    setTexture?(name: string, texture: BaseTexture): unknown;
    setFloat(name: string, value: number): unknown;
    setVector2(name: string, value: Vector2): unknown;
    setVector3(name: string, value: Vector3): unknown;
    setVector4(name: string, value: Vector4): unknown;
}

/** Sets the textures of the layers of `settings` on `material`. */
export function bindSurfaceTextures(settings: SurfaceLayerSettings, material: UniformTarget): void {
    for (const [def, value] of activeLayers(settings)) {
        if (def.layout) continue;
        for (const [key, field] of fieldsOf(def)) {
            const texture = (value as LayerRecord)[key];
            if (field.kind === 'texture' && texture) {
                material.setTexture?.(textureNames(def, key).sampler, texture as BaseTexture);
            }
        }
    }
}

/**
 * Writes the uniforms the layers' live parameters set: their numbers, names and colours, and
 * where in the custom data each binding reads.
 */
export function writeSurfaceUniforms(settings: SurfaceLayerSettings, material: UniformTarget): void {
    for (const [def, value] of activeLayers(settings)) {
        if (def.layout) {
            if (boundOffset(value as TextureUV) !== undefined) {
                const indices = new Vector2();
                boundOffsetIndices(value as TextureUV, indices);
                material.setVector2(layoutNames(def).offsetIndex, indices);
            }
            continue;
        }
        const layer = value as LayerRecord;
        const bind = layerBindings(layer);
        for (const key of Object.keys(bind ?? {})) {
            material.setFloat(uniformNames(def, key).index, customDataIndex(bind![key]));
        }
        for (const [key, field] of fieldsOf(def)) {
            const name = uniformNames(def, key).uniform;
            if (field.kind === 'number') {
                material.setFloat(name, layer[key] as number);
            } else if (field.kind === 'enum') {
                const [x, y, z, w] = field.encode(layer[key] as string);
                material.setVector4(name, new Vector4(x, y, z, w));
            } else if (field.kind === 'color3') {
                const [x, y, z] = layer[key] as number[];
                material.setVector3(name, new Vector3(x, y, z));
            } else if (field.kind === 'textureUV' && layer[field.texture] && boundOffset(layer[key] as TextureUV)) {
                const indices = new Vector2();
                boundOffsetIndices(layer[key] as TextureUV, indices);
                material.setVector2(textureNames(def, field.texture).offsetIndex, indices);
            }
        }
    }
}

/** One uniform a bind writes: its name, the vector it keeps, and how to fill it from the layer. */
interface BindEntry {
    readonly layer: SurfaceLayerName;
    readonly name: string;
    readonly vector: Vector2 | Vector4;
    write(layer: LayerRecord, time: number, out: Vector2 | Vector4): void;
}

/**
 * A function that writes what changes from bind to bind (each texture's layout at the renderer's
 * time, and the derived uniforms) to `targets`, reading the layers off `settings()` each time so a
 * live change reaches the next draw; or null when the layers of `settings()` have none. What it
 * writes is planned once, from the layers that are on and the textures they have, which a
 * material's program fixes (changing them makes a new batch), so a bind only computes and sets.
 */
export function surfaceBindWriter(
    settings: () => SurfaceLayerSettings
): ((time: number, targets: ReadonlyArray<UniformTarget | null | undefined>) => void) | null {
    const plan: BindEntry[] = [];
    for (const [def, value] of activeLayers(settings())) {
        const layer = def.name as SurfaceLayerName;
        if (def.layout) {
            plan.push({
                layer,
                name: layoutNames(def).transform,
                vector: new Vector4(),
                write: (uv, time, out) => textureTransform(uv as unknown as TextureUV, time, out as Vector4),
            });
            continue;
        }
        for (const [key, field] of fieldsOf(def)) {
            if (field.kind !== 'textureUV' || !(value as LayerRecord)[field.texture]) continue;
            plan.push({
                layer,
                name: textureNames(def, field.texture).transform,
                vector: new Vector4(),
                write: (record, time, out) => textureTransform(record[key] as TextureUV, time, out as Vector4),
            });
        }
        for (const derived of def.derived ?? []) {
            plan.push({
                layer,
                name: uniformNames(def, derived.name).uniform,
                vector: new Vector2(),
                write: (record, _time, out) => derived.value(record, out as Vector2),
            });
        }
    }
    if (plan.length === 0) {
        return null;
    }
    return (time, targets) => {
        const layers = settings();
        for (let i = 0; i < plan.length; i++) {
            const entry = plan[i];
            const layer = layers[entry.layer] as LayerRecord | undefined;
            if (!layer) continue;
            entry.write(layer, time, entry.vector);
            for (let t = 0; t < targets.length; t++) {
                const target = targets[t];
                if (!target) continue;
                if (entry.vector instanceof Vector4) target.setVector4(entry.name, entry.vector);
                else target.setVector2(entry.name, entry.vector);
            }
        }
    };
}

// The shader code. Every layer's declarations sit inside `#ifdef <its define>`, and so does its
// code at each hook; a prologue reads each of its parameters into a local (`<prefix>_<field>`) and
// lays each of its textures' UVs (`<prefix>_<texture>UV`), which the code reads.

const TYPES: Record<Language, Record<string, string>> = {
    glsl: {float: 'float', vec2: 'vec2', vec3: 'vec3', vec4: 'vec4'},
    wgsl: {float: 'f32', vec2: 'vec2f', vec3: 'vec3f', vec4: 'vec4f'},
};

function uniformDeclaration(lang: Language, name: string, type: string): string {
    return lang === 'glsl' ? `uniform ${TYPES.glsl[type]} ${name};` : `uniform ${name}: ${TYPES.wgsl[type]};`;
}

function samplerDeclaration(lang: Language, name: string): string {
    return lang === 'glsl'
        ? `uniform sampler2D ${name};`
        : `var ${name}Sampler: sampler;\nvar ${name}: texture_2d<f32>;`;
}

/** The type of the uniform a field is read from, or undefined for one that has none. */
function uniformType(field: SurfaceField): string | undefined {
    switch (field.kind) {
        case 'number':
            return 'float';
        case 'enum':
            return 'vec4';
        case 'color3':
            return 'vec3';
        default:
            return undefined;
    }
}

/** Every layer's uniform and sampler declarations, and its own declarations, in `lang`. */
export function surfaceDeclarations(lang: Language): string {
    const out: string[] = [];
    for (const def of SURFACE_PIPELINE) {
        out.push(`#ifdef ${def.define}`);
        if (def.layout) {
            const names = layoutNames(def);
            out.push(uniformDeclaration(lang, names.transform, 'vec4'));
            out.push(`#ifdef ${names.offsetCustom}`, uniformDeclaration(lang, names.offsetIndex, 'vec2'), '#endif');
        }
        for (const [key, field] of fieldsOf(def)) {
            const type = uniformType(field);
            if (type) {
                out.push(uniformDeclaration(lang, uniformNames(def, key).uniform, type));
            } else if (field.kind === 'texture') {
                const names = textureNames(def, key);
                const optional = def.requires !== key;
                if (optional) out.push(`#ifdef ${names.define}`);
                out.push(samplerDeclaration(lang, names.sampler));
                if (layoutOf(def, key) !== undefined) {
                    out.push(uniformDeclaration(lang, names.transform, 'vec4'));
                    out.push(
                        `#ifdef ${names.offsetCustom}`,
                        uniformDeclaration(lang, names.offsetIndex, 'vec2'),
                        '#endif'
                    );
                }
                if (optional) out.push('#endif');
            }
            if (bindable(field)) {
                const names = uniformNames(def, key);
                out.push(`#ifdef ${names.custom}`, uniformDeclaration(lang, names.index, 'float'), '#endif');
            }
        }
        for (const derived of def.derived ?? []) {
            out.push(uniformDeclaration(lang, uniformNames(def, derived.name).uniform, derived.type));
        }
        if (def[lang].declarations) out.push(def[lang].declarations!);
        out.push('#endif');
    }
    return out.join('\n');
}

/** Whether `field` can be bound to custom data by the layer's `bind`. */
function bindable(field: SurfaceField): boolean {
    return field.kind === 'input' || (field.kind === 'number' && field.bindable === true);
}

/** The custom data component at the `float` index `index` (an expression), in `lang`. */
function customRead(index: string): string {
    return `quarksCustomData(quarksCustom1, quarksCustom2, ${index})`;
}

/** `+ <the custom data pair at the vec2 uniform `indices`>` for a bound offset, in `lang`. */
function customPair(lang: Language, indices: string): string {
    const i = uniformRef(lang, indices);
    return ` + ${lang === 'glsl' ? 'vec2' : 'vec2f'}(${customRead(`${i}.x`)}, ${customRead(`${i}.y`)})`;
}

/** `name` read from the material's uniforms in `lang`. */
function uniformRef(lang: Language, name: string): string {
    return lang === 'glsl' ? name : `uniforms.${name}`;
}

/** A varying read in the fragment shader in `lang`. */
function varyingRef(lang: Language, name: string): string {
    return lang === 'glsl' ? name : `fragmentInputs.${name}`;
}

function local(lang: Language, name: string, type: string, value: string): string {
    return lang === 'glsl' ? `    ${TYPES.glsl[type]} ${name} = ${value};` : `    let ${name} = ${value};`;
}

/**
 * `uv` laid by the `vec4` uniform `transform`, on `vUV1` under `uv1`, on `vUV` otherwise, plus the
 * custom data pair at the uniform `offsetIndex` under `offsetCustom`.
 */
function laidUV(
    lang: Language,
    name: string,
    transform: string,
    uv1: string,
    offsetCustom: string,
    offsetIndex: string
): string {
    const t = uniformRef(lang, transform);
    const decl = (source: string, extra: string) =>
        lang === 'glsl'
            ? `    vec2 ${name} = ${varyingRef(lang, source)} * ${t}.xy + ${t}.zw${extra};`
            : `    let ${name} = ${varyingRef(lang, source)} * ${t}.xy + ${t}.zw${extra};`;
    const lay = (extra: string) => [`#ifdef ${uv1}`, decl('vUV1', extra), '#else', decl('vUV', extra), '#endif'];
    return [`#ifdef ${offsetCustom}`, ...lay(customPair(lang, offsetIndex)), '#else', ...lay(''), '#endif'].join('\n');
}

/** A bound number read from custom data, kept within the field's range. */
function boundValue(lang: Language, field: SurfaceField, index: string): string {
    let value = customRead(uniformRef(lang, index));
    if (field.kind === 'number' && field.min !== undefined) value = `max(${value}, ${float(field.min)})`;
    if (field.kind === 'number' && field.max !== undefined) value = `min(${value}, ${float(field.max)})`;
    return value;
}

/** A number as a shader float literal. */
function float(value: number): string {
    const text = String(value);
    return /[.e]/.test(text) ? text : `${text}.0`;
}

/** Each layer's prologue: its parameters as locals and its textures' UVs. */
function prologues(lang: Language): string {
    const out: string[] = [];
    for (const def of SURFACE_PIPELINE) {
        if (def.layout) continue;
        const lines: string[] = [];
        for (const [key, field] of fieldsOf(def)) {
            const type = uniformType(field);
            const names = uniformNames(def, key);
            if (field.kind === 'input') {
                lines.push(
                    `#ifdef ${names.custom}`,
                    local(lang, names.local, 'float', boundValue(lang, field, names.index)),
                    '#endif'
                );
            } else if (type && bindable(field)) {
                lines.push(
                    `#ifdef ${names.custom}`,
                    local(lang, names.local, type, boundValue(lang, field, names.index)),
                    '#else',
                    local(lang, names.local, type, uniformRef(lang, names.uniform)),
                    '#endif'
                );
            } else if (type) {
                lines.push(local(lang, names.local, type, uniformRef(lang, names.uniform)));
            } else if (field.kind === 'texture' && layoutOf(def, key) !== undefined) {
                const tex = textureNames(def, key);
                const optional = def.requires !== key;
                if (optional) lines.push(`#ifdef ${tex.define}`);
                lines.push(laidUV(lang, tex.uv, tex.transform, tex.uv1, tex.offsetCustom, tex.offsetIndex));
                if (optional) lines.push('#endif');
            }
        }
        for (const derived of def.derived ?? []) {
            const names = uniformNames(def, derived.name);
            lines.push(local(lang, names.local, derived.type, uniformRef(lang, names.uniform)));
        }
        if (lines.length > 0) out.push(`#ifdef ${def.define}`, ...lines, '#endif');
    }
    return out.join('\n');
}

/** Every layer's code at `hook`, in pipeline order. */
function hookCode(lang: Language, hook: SurfaceHook): string {
    return SURFACE_PIPELINE.filter((def) => def[lang][hook])
        .map((def) => `#ifdef ${def.define}${def[lang][hook]}\n#endif`)
        .join('\n');
}

/** `#if` condition true when any layer that `has` is on. */
function anyOn(has: (def: SurfaceLayerDefinition) => boolean): string[] {
    return SURFACE_PIPELINE.filter(has).map((def) => `defined(${def.define})`);
}

/**
 * `#if` terms, joined by `&&`, true while no layer reads the map's texel as a key: the texel is
 * then colour-converted. Empty when no layer does.
 */
function mapAsColorTerms(): string[] {
    return SURFACE_PIPELINE.filter((def) => def.mapAsData).map((def) => `!defined(${def.define})`);
}

/** Fragment-side declarations, in `lang`: the map's sampling helper and the layers' uniforms. */
export function surfaceFragmentDeclaration(lang: Language): string {
    const terms = mapAsColorTerms();
    const linear = [...terms, 'defined(MAP_LINEAR)'].join(' && ');
    const gamma = terms.length > 0 ? `#elif ${terms.join(' && ')}` : '#else';
    const sampleMap =
        lang === 'glsl'
            ? /* glsl */ `
#ifdef USE_MAP
vec4 quarksSampleMap(vec2 uv) {
    vec4 texel = texture2D(map, uv);
#if ${linear}
    texel.rgb = quarksFromLinear(texel.rgb);
${gamma}
    texel.rgb = quarksFromGamma(texel.rgb);
#endif
    return texel;
}
#endif`
            : /* wgsl */ `
#ifdef USE_MAP
fn quarksSampleMap(uv: vec2f) -> vec4f {
    var texel = textureSample(map, mapSampler, uv);
#if ${linear}
    texel = vec4f(quarksFromLinear(texel.rgb), texel.a);
${gamma}
    texel = vec4f(quarksFromGamma(texel.rgb), texel.a);
#endif
    return texel;
}
#endif`;
    const customData =
        lang === 'glsl'
            ? /* glsl */ `
#ifdef CUSTOM_DATA
varying vec4 vCustomData1;
varying vec4 vCustomData2;
// The component at index of the particle's custom data: 0 to 3 custom1.xyzw, 4 to 7 custom2.xyzw.
float quarksCustomData(vec4 custom1, vec4 custom2, float index) {
    vec4 stream = index < 3.5 ? custom1 : custom2;
    float axis = index < 3.5 ? index : index - 4.0;
    return dot(stream, vec4(lessThan(abs(vec4(axis) - vec4(0.0, 1.0, 2.0, 3.0)), vec4(0.5))));
}
#endif`
            : /* wgsl */ `
#ifdef CUSTOM_DATA
varying vCustomData1: vec4f;
varying vCustomData2: vec4f;
// The component at index of the particle's custom data: 0 to 3 custom1.xyzw, 4 to 7 custom2.xyzw.
fn quarksCustomData(custom1: vec4f, custom2: vec4f, index: f32) -> f32 {
    let stream = select(custom2, custom1, index < 3.5);
    let axis = select(index - 4.0, index, index < 3.5);
    return dot(stream, select(vec4f(0.0), vec4f(1.0), abs(vec4f(axis) - vec4f(0.0, 1.0, 2.0, 3.0)) < vec4f(0.5)));
}
#endif`;
    return `${sampleMap}\n${customData}\n${surfaceDeclarations(lang)}\n`;
}

/**
 * The surface pipeline in `lang`: declares `baseColor` from the particle's colour and the map,
 * with every layer that is on applied, in pipeline order (see {@link SURFACE_LAYERS}). `tileBlend` adds
 * the second cell of `TILE_BLEND`.
 */
export function surfaceColor(lang: Language, tileBlend: boolean): string {
    const glsl = lang === 'glsl';
    const v = (name: string) => varyingRef(lang, name);
    const mapLayout = SURFACE_PIPELINE.find((def) => def.layout)!;
    const {transform, uv1, offsetCustom, offsetIndex} = layoutNames(mapLayout);
    const mapOffset = (name: string, indent: string) =>
        `${indent}#ifdef ${offsetCustom}\n${indent}    ${name} = ${name}${customPair(lang, offsetIndex)};\n${indent}#endif`;
    const t = uniformRef(lang, transform);
    const offsets = anyOn((def) => !!def[lang].uv);
    const texel = ['defined(USE_MAP)', ...anyOn((def) => !!def.readsTexel)].join(' || ');
    const vec2 = glsl ? 'vec2' : 'vec2f';
    const vec4 = glsl ? 'vec4' : 'vec4f';
    const mutable = glsl ? 'vec2' : 'var';
    const sample = glsl ? 'vec4 texColor' : 'var texColor';
    const offsetCondition = offsets.join(' || ');
    // Switches whose code reads the push; with no layer pushing, they read zero.
    const offsetReaders = SURFACE_PIPELINE.flatMap((def) =>
        fieldsOf(def)
            .filter(([, field]) => field.kind === 'boolean' && field.readsUVOffset)
            .map(([key]) => `defined(${def.define}_${upperSnake(key)})`)
    ).join(' || ');
    const zeroOffset = `    ${glsl ? 'vec2' : 'let'} quarksUVOffset = ${vec2}(0.0);`;
    const offsetBlock = offsetCondition
        ? `#if ${offsetCondition}
    ${glsl ? 'vec2' : 'var'} quarksUVOffset = ${vec2}(0.0);
${hookCode(lang, 'uv')}
    mapUV += quarksUVOffset;
${
    offsetReaders
        ? `#elif ${offsetReaders}
${zeroOffset}
`
        : ''
}#endif`
        : offsetReaders
          ? `#if ${offsetReaders}
${zeroOffset}
#endif`
          : '';
    const tile = tileBlend
        ? `
    #ifdef TILE_BLEND
    #if defined(${mapLayout.define}) && defined(${uv1})
        ${glsl ? 'vec2' : 'let'} mapUV2 = mapUV;
    #else
        #ifdef ${mapLayout.define}
            ${mutable} mapUV2 = ${v('vUV2')} * ${t}.xy + ${t}.zw;
${mapOffset('mapUV2', '            ')}
        #else
            ${mutable} mapUV2 = ${v('vUV2')};
        #endif
        ${
            offsetCondition
                ? `#if ${offsetCondition}
            mapUV2 += quarksUVOffset;
        #endif`
                : ''
        }
    #endif
        ${glsl ? 'vec4' : 'let'} texColor2 = quarksSampleMap(mapUV2);
        texColor = mix(texColor, texColor2, ${v('vTileBlend')});
    #endif`
        : '';
    return `
    ${glsl ? 'vec4' : 'var'} baseColor = ${v('vColor')};
#ifdef CUSTOM_DATA
    ${glsl ? 'vec4' : 'let'} quarksCustom1 = ${v('vCustomData1')};
    ${glsl ? 'vec4' : 'let'} quarksCustom2 = ${v('vCustomData2')};
#endif
#ifdef MAP_PREMULTIPLIED
    // A premultiplied map's alpha does not cover its colour: it only lets the frame through,
    // and is put on the alpha after the blend resolve (see blend.ts).
    ${glsl ? 'float' : 'var'} quarksMapAlpha = 1.0;
#endif
${prologues(lang)}
${hookCode(lang, 'start')}
#if defined(${mapLayout.define}) && defined(${uv1})
    ${mutable} mapUV = ${v('vUV1')} * ${t}.xy + ${t}.zw;
#elif defined(${mapLayout.define})
    ${mutable} mapUV = ${v('vUV')} * ${t}.xy + ${t}.zw;
#else
    ${mutable} mapUV = ${v('vUV')};
#endif
#ifdef ${mapLayout.define}
${mapOffset('mapUV', '    ')}
#endif
${offsetBlock}
#if ${texel}
#ifdef USE_MAP
    ${sample} = quarksSampleMap(mapUV);${tile}
#else
    // No map: the layers read white.
    ${sample} = ${vec4}(1.0);
#endif
${hookCode(lang, 'texel')}
    #ifdef MAP_PREMULTIPLIED
        quarksMapAlpha = texColor.a;
        texColor.a = 1.0;
    #endif
    baseColor *= texColor;
#endif
${hookCode(lang, 'final')}
`;
}
