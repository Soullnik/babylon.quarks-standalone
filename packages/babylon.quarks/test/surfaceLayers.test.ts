/**
 * The surface layer table (`src/surface/`): every layer's normalisation, comparison, file fields,
 * schema, shader names and program parts are derived from its declaration. These tests hold the
 * derivation to the table, for the layers there are and for the kinds of field none uses yet.
 */
import type {BaseTexture} from '@babylonjs/core/Materials/Textures/baseTexture';
import * as fs from 'fs';
import * as path from 'path';
import {SURFACE_LAYERS as PUBLIC_LAYERS} from '../src';
import {
    layerEqual,
    layerFromJSON,
    layerLiveEqual,
    layerReadsUV1,
    layerSchema,
    layerShaderKeyEqual,
    layerToJSON,
    normalizeLayer,
    SURFACE_STAGES,
    SurfaceLayerDefinition,
    textureNames,
    uniformNames,
} from '../src/surface/fields';
import {
    normalizeSurfaceLayer,
    normalizeSurfaceLayers,
    SURFACE_LAYERS,
    SURFACE_PIPELINE,
    surfaceLayer,
    surfaceLayerEqual,
    surfaceLayersFromJSON,
    surfaceLayersOf,
    surfaceLayersToJSON,
} from '../src/surface/layers';
import {surfaceBindWriter, surfaceColor, surfaceDeclarations, surfaceProgramParts} from '../src/surface/shader';

const texture = (name: string) => ({name}) as unknown as BaseTexture;
const A = texture('a');
const B = texture('b');

/** A layer with one field of every kind, to exercise kinds no shipped layer uses yet. */
const PROBE: SurfaceLayerDefinition = {
    name: 'probe',
    label: 'Probe',
    description: 'Every kind of field.',
    stage: 'mask',
    define: 'PROBE',
    prefix: 'probe',
    requires: 'map',
    fields: {
        map: {kind: 'texture', content: 'data', label: 'Map', description: 'Required.'},
        mapUV: {kind: 'textureUV', texture: 'map', default: {}, label: 'Map UV', description: 'Its layout.'},
        extra: {kind: 'texture', content: 'color', label: 'Extra', description: 'Optional.'},
        amount: {kind: 'number', default: 0.5, min: 0, max: 1, label: 'Amount', description: 'Clamped.'},
        mode: {
            kind: 'enum',
            default: 'x',
            values: ['x', 'y'],
            encode: (v) => (v === 'x' ? [1, 0, 0, 0] : [0, 1, 0, 0]),
            label: 'Mode',
            description: 'A name.',
        },
        tint: {kind: 'color3', default: [1, 1, 1], label: 'Tint', description: 'A colour.'},
        flipped: {kind: 'boolean', label: 'Flipped', description: 'A switch.'},
    },
    glsl: {texel: '\n    texColor.a *= probe_amount;'},
    wgsl: {texel: '\n    texColor.a *= probe_amount;'},
};

describe('surface layers', () => {
    it('are the public table, in the order files write them, run by stage', () => {
        expect(PUBLIC_LAYERS).toBe(SURFACE_LAYERS);
        expect(SURFACE_LAYERS.map((def) => def.name)).toEqual([
            'mapUV',
            'gradientMap',
            'erosion',
            'uvDistortion',
            'mask',
        ]);
        expect(SURFACE_PIPELINE.map((def) => def.name)).toEqual([
            'mapUV',
            'uvDistortion',
            'mask',
            'gradientMap',
            'erosion',
        ]);
        const stages = SURFACE_PIPELINE.map((def) => SURFACE_STAGES.indexOf(def.stage));
        expect(stages).toEqual([...stages].sort((a, b) => a - b));
        expect(stages.every((s) => s >= 0)).toBe(true);
        for (const def of SURFACE_LAYERS) expect(surfaceLayer(def.name as never)).toBe(def);
    });

    it('each declare distinct defines and prefixes, with a label and description on every field', () => {
        expect(new Set(SURFACE_LAYERS.map((def) => def.define)).size).toBe(SURFACE_LAYERS.length);
        expect(new Set(SURFACE_LAYERS.map((def) => def.prefix)).size).toBe(SURFACE_LAYERS.length);
        for (const def of SURFACE_LAYERS) {
            expect(def.label).toBeTruthy();
            expect(def.description).toBeTruthy();
            for (const field of Object.values(def.fields)) {
                expect(field.label).toBeTruthy();
                expect(field.description).toBeTruthy();
                if (field.kind === 'textureUV') expect(def.fields[field.texture]?.kind).toBe('texture');
            }
            if (def.requires) expect(def.fields[def.requires]?.kind).toBe('texture');
        }
    });

    it('are described by the effect schema exactly as the table declares them', () => {
        const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '../schema/effect.schema.json'), 'utf8'));
        const material = schema.$defs.material.properties;
        for (const def of SURFACE_LAYERS) expect(material[def.name]).toEqual(layerSchema(def));
    });

    it('normalise every kind of field: defaults, ranges, names, colours and switches', () => {
        expect(normalizeLayer(PROBE, undefined)).toBeUndefined();
        expect(normalizeLayer(PROBE, [])).toBeUndefined();
        expect(normalizeLayer(PROBE, {amount: 0.2})).toBeUndefined();
        expect(normalizeLayer(PROBE, {map: A})).toEqual({
            map: A,
            mapUV: {channel: 0, tiling: [1, 1], offset: [0, 0], scroll: [0, 0]},
            extra: null,
            amount: 0.5,
            mode: 'x',
            tint: [1, 1, 1],
            flipped: false,
        });
        const odd = normalizeLayer(PROBE, {map: A, amount: 7, mode: 'z', tint: [NaN, 2, 'x'], flipped: 1}) as never;
        expect(odd).toMatchObject({amount: 1, mode: 'x', tint: [1, 2, 1], flipped: false});
        expect((normalizeLayer(PROBE, {map: A, amount: -1}) as {amount: number}).amount).toBe(0);
        expect((normalizeLayer(PROBE, {map: A, amount: Infinity}) as {amount: number}).amount).toBe(0.5);
        const value = normalizeLayer(PROBE, {map: A, flipped: true, mode: 'y'});
        expect(normalizeLayer(PROBE, value)).toEqual(value);
    });

    it('split what recompiles from what is written in place', () => {
        const base = normalizeLayer(PROBE, {map: A});
        const live = normalizeLayer(PROBE, {map: A, amount: 0.1, mode: 'y', tint: [0, 1, 0], mapUV: {scroll: [1, 0]}});
        expect(layerShaderKeyEqual(PROBE, base, live)).toBe(true);
        expect(layerLiveEqual(PROBE, base, live)).toBe(false);
        expect(layerEqual(PROBE, base, base)).toBe(true);
        for (const changed of [{map: B}, {map: A, extra: B}, {map: A, flipped: true}, {map: A, mapUV: {channel: 1}}]) {
            expect(layerShaderKeyEqual(PROBE, base, normalizeLayer(PROBE, changed))).toBe(false);
        }
        expect(layerShaderKeyEqual(PROBE, base, undefined)).toBe(false);
        expect(layerShaderKeyEqual(PROBE, undefined, undefined)).toBe(true);
        expect(layerLiveEqual(PROBE, undefined, base)).toBe(false);
        expect(layerReadsUV1(PROBE, normalizeLayer(PROBE, {map: A, mapUV: {channel: 1}}))).toBe(true);
        expect(layerReadsUV1(PROBE, base)).toBe(false);
        expect(layerReadsUV1(PROBE, undefined)).toBe(false);
    });

    it('compare whole values apart from what a batch compares', () => {
        // Neither samples a mask, so they batch together, but a file writes them differently.
        const still = normalizeSurfaceLayer('erosion', {});
        const onUV1 = normalizeSurfaceLayer('erosion', {maskUV: {channel: 1}});
        expect(surfaceLayerEqual('erosion', still, onUV1)).toBe(false);
        expect(layerShaderKeyEqual(surfaceLayer('erosion'), still, onUV1)).toBe(true);
        expect(layerLiveEqual(surfaceLayer('erosion'), still, onUV1)).toBe(true);
        const base = normalizeLayer(PROBE, {map: A});
        for (const changed of [{map: B}, {map: A, flipped: true}, {map: A, amount: 0.1}, {map: A, tint: [1, 0, 1]}]) {
            expect(layerEqual(PROBE, base, normalizeLayer(PROBE, changed))).toBe(false);
        }
        expect(layerEqual(PROBE, base, normalizeLayer(PROBE, {map: A}))).toBe(true);
        expect(layerEqual(PROBE, base, undefined)).toBe(false);
        const uv = surfaceLayer('mapUV');
        expect(layerEqual(uv, normalizeLayer(uv, {channel: 1}), normalizeLayer(uv, {channel: 1, tiling: [1, 1]}))).toBe(
            true
        );
    });

    it('are frozen', () => {
        expect(Object.isFrozen(SURFACE_LAYERS)).toBe(true);
        for (const def of SURFACE_LAYERS) {
            expect(Object.isFrozen(def)).toBe(true);
            expect(Object.isFrozen(def.fields)).toBe(true);
            for (const field of Object.values(def.fields)) expect(Object.isFrozen(field)).toBe(true);
        }
        // Values made from a frozen default are the caller's to change.
        const distortion = normalizeSurfaceLayer('uvDistortion', {map: A})!;
        distortion.mapUV.scroll[0] = 1;
        expect(distortion.mapUV.scroll).toEqual([1, 0.5]);
    });

    it('write only what differs from the defaults, and read it back', () => {
        const refs = new Map<BaseTexture | null, string>([
            [A, 'tex-a'],
            [B, 'tex-b'],
        ]);
        const slots: string[] = [];
        const ref = (t: BaseTexture | null, slot: string) => (slots.push(slot), refs.get(t));
        expect(layerToJSON(PROBE, undefined, ref)).toBeUndefined();
        expect(layerToJSON(PROBE, normalizeLayer(PROBE, {map: A}), ref)).toEqual({map: 'tex-a'});
        expect(slots).toEqual(['probe.map', 'probe.extra']);
        const full = normalizeLayer(PROBE, {
            map: A,
            extra: B,
            mapUV: {tiling: [2, 2]},
            amount: 0.25,
            mode: 'y',
            tint: [2, 1, 1],
            flipped: true,
        });
        const json = layerToJSON(PROBE, full, ref);
        expect(json).toEqual({
            map: 'tex-a',
            mapUV: {tiling: [2, 2]},
            extra: 'tex-b',
            amount: 0.25,
            mode: 'y',
            tint: [2, 1, 1],
            flipped: true,
        });
        const back = layerFromJSON(PROBE, json, (r) => (r === 'tex-a' ? A : r === 'tex-b' ? B : null));
        expect(normalizeLayer(PROBE, back)).toEqual(full);
        expect(layerFromJSON(PROBE, 'nope', () => null)).toBeUndefined();
        expect(layerSchema(PROBE)).toEqual({
            type: 'object',
            additionalProperties: false,
            properties: {
                map: {$ref: '#/$defs/uuid'},
                mapUV: {$ref: '#/$defs/textureUV'},
                extra: {$ref: '#/$defs/uuid'},
                amount: {type: 'number'},
                mode: {enum: ['x', 'y']},
                tint: {$ref: '#/$defs/vec3'},
                flipped: {type: 'boolean'},
            },
        });
    });

    it('name their shader inputs from their prefix and define', () => {
        expect(textureNames(PROBE, 'extra')).toEqual({
            sampler: 'probeExtra',
            define: 'PROBE_EXTRA',
            linear: 'PROBE_EXTRA_LINEAR',
            transform: 'probeExtraTransform',
            uv1: 'PROBE_EXTRA_UV1',
            uv: 'probe_extraUV',
            offsetCustom: 'PROBE_EXTRA_OFFSET_CUSTOM',
            offsetIndex: 'probeExtraOffsetCustom',
        });
        expect(uniformNames(PROBE, 'amount')).toEqual({
            uniform: 'probeAmount',
            local: 'probe_amount',
            custom: 'PROBE_AMOUNT_CUSTOM',
            index: 'probeAmountCustom',
        });
        expect(textureNames(surfaceLayer('gradientMap'), 'ramp').linear).toBe('GRADIENT_MAP_RAMP_LINEAR');
        expect(textureNames(surfaceLayer('erosion'), 'mask')).toMatchObject({
            sampler: 'erosionMask',
            define: 'EROSION_MASK',
            transform: 'erosionMaskTransform',
            uv1: 'EROSION_MASK_UV1',
        });
        expect(textureNames(surfaceLayer('uvDistortion'), 'map')).toMatchObject({
            sampler: 'distortionMap',
            transform: 'distortionMapTransform',
            uv1: 'UV_DISTORTION_MAP_UV1',
        });
    });

    it('declare and run every layer in both languages, by define', () => {
        for (const lang of ['glsl', 'wgsl'] as const) {
            const declarations = surfaceDeclarations(lang);
            const color = surfaceColor(lang, true);
            for (const def of SURFACE_LAYERS) {
                expect(declarations).toContain(`#ifdef ${def.define}`);
                for (const hook of ['start', 'uv', 'texel', 'final'] as const) {
                    if (def[lang][hook]) expect(color).toContain(`#ifdef ${def.define}${def[lang][hook]}`);
                    expect(!!def.glsl[hook]).toBe(!!def.wgsl[hook]);
                }
            }
            // Hooks of one kind run in pipeline order.
            const at = (name: string) => color.indexOf(`#ifdef ${surfaceLayer(name as never).define}\n`);
            expect(at('gradientMap')).toBeLessThan(color.lastIndexOf('#ifdef EROSION\n'));
        }
    });

    it('build a program part for each layer that is on, nothing for one that is off', () => {
        const parts = (settings: object) => {
            const defines: string[] = [];
            const uniforms: string[] = [];
            const samplers: string[] = [];
            surfaceProgramParts(settings, defines, uniforms, samplers);
            return {defines, uniforms, samplers};
        };
        expect(parts({})).toEqual({defines: [], uniforms: [], samplers: []});
        const every = normalizeSurfaceLayers({
            mapUV: {channel: 1, tiling: [2, 2]},
            uvDistortion: {map: A, mapUV: {channel: 1}},
            gradientMap: {ramp: {gammaSpace: false} as BaseTexture, channel: 'a'},
            erosion: {mask: B},
        });
        const p = parts(every);
        expect(p.defines).toEqual([
            'UV1',
            'MAP_TRANSFORM',
            'MAP_TRANSFORM_UV1',
            'UV_DISTORTION',
            'UV_DISTORTION_MAP_UV1',
            'GRADIENT_MAP',
            'GRADIENT_MAP_RAMP_LINEAR',
            'EROSION',
            'EROSION_MASK',
        ]);
        expect(p.samplers).toEqual(['distortionMap', 'gradientRamp', 'erosionMask']);
        expect(p.uniforms).toEqual(
            expect.arrayContaining([
                'mapTransform',
                'distortionMapTransform',
                'distortionStrength',
                'gradientChannel',
                'gradientRange',
                'erosionMaskTransform',
                'erosionSoftness',
                'erosionEdgeWidth',
                'erosionEdgeColor',
            ])
        );
    });

    it('write each texture layout and derived value to its own vector on bind', () => {
        expect(surfaceBindWriter(() => ({}))).toBeNull();
        expect(surfaceBindWriter(() => normalizeSurfaceLayers({erosion: {}}))).toBeNull();
        let settings = normalizeSurfaceLayers({
            mapUV: {scroll: [0.5, 0]},
            erosion: {mask: A, maskUV: {scroll: [0, 0.25]}},
            gradientMap: {ramp: {getSize: () => ({width: 4, height: 1})} as unknown as BaseTexture},
        });
        const write = surfaceBindWriter(() => settings)!;
        const written: Record<string, {x: number; y: number}> = {};
        const target = {
            setFloat: () => undefined,
            setVector2: (name: string, v: {x: number; y: number}) => (written[name] = v),
            setVector3: () => undefined,
            setVector4: (name: string, v: {x: number; y: number}) => (written[name] = v),
        };
        write(2, [target as never, null]);
        expect(written.mapTransform).not.toBe(written.erosionMaskTransform);
        expect(written.mapTransform).toMatchObject({x: 1, y: 1, z: 1, w: 0});
        expect(written.erosionMaskTransform).toMatchObject({x: 1, y: 1, z: 0, w: 0.5});
        expect(written.gradientRange).toMatchObject({x: 0.125, y: 0.875});
        // A live change reaches the next bind.
        settings = {...settings, mapUV: normalizeSurfaceLayer('mapUV', {offset: [0.25, 0]})};
        write(2, [target as never]);
        expect(written.mapTransform).toMatchObject({z: 0.25});
    });

    it('save and load every layer through the table, in table order', () => {
        const settings = normalizeSurfaceLayers({
            uvDistortion: {map: B},
            gradientMap: {ramp: A},
            erosion: {},
        });
        const json = surfaceLayersToJSON(settings, (t) => (t === A ? 'a' : t === B ? 'b' : undefined));
        expect(Object.keys(json)).toEqual(['gradientMap', 'erosion', 'uvDistortion']);
        expect(json).toEqual({gradientMap: {ramp: 'a'}, erosion: {}, uvDistortion: {map: 'b'}});
        const loaded = normalizeSurfaceLayers(
            surfaceLayersFromJSON(json, (r) => (r === 'a' ? A : r === 'b' ? B : null))
        );
        for (const def of SURFACE_LAYERS) {
            expect(surfaceLayerEqual(def.name as never, loaded[def.name as never], settings[def.name as never])).toBe(
                true
            );
        }
        expect(surfaceLayersFromJSON(undefined, () => null)).toEqual({});
        expect(Object.keys(surfaceLayersOf(settings))).toEqual(['gradientMap', 'erosion', 'uvDistortion']);
    });
});
