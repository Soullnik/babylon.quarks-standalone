/**
 * Custom Data: the `CustomData` behavior fills a particle's two streams, a surface layer's `bind`
 * ties its parameters to their components, and the batches hand the streams to the shader.
 */
import {Buffer} from '@babylonjs/core/Buffers/buffer';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {ShaderMaterial} from '@babylonjs/core/Materials/shaderMaterial';
import {Texture} from '@babylonjs/core/Materials/Textures/texture';
import type {Mesh} from '@babylonjs/core/Meshes/mesh';
import {Scene} from '@babylonjs/core/scene';
import fs from 'fs';
import path from 'path';
import {
    Bezier,
    ConstantColor,
    ConstantValue,
    CustomData,
    ParticleStore,
    PiecewiseBezier,
    PointEmitter,
    Vector2,
    Vector4,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleEmitter} from '../src/ParticleEmitter';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {QuarksLoader} from '../src/QuarksLoader';
import {
    CUSTOM_DATA_SCHEMA,
    customDataIndex,
    customDataPairIndices,
    normalizeCustomDataComponent,
    normalizeCustomDataPair,
} from '../src/surface/customData';
import {layerLiveEqual, layerShaderKeyEqual} from '../src/surface/fields';
import {surfaceLayer} from '../src/surface/layers';
import {surfaceColor, surfaceFragmentDeclaration} from '../src/surface/shader';
import {normalizeTextureUV, textureTransform, textureUVEqual} from '../src/surface/textureUV';
import type {TrailBatch} from '../src/TrailBatch';
import {normalizeSurfaceLayer, RenderMode} from '../src/VFXBatch';
import {instancesOf} from './instancesOf';
import {emptyMeta, notifyBind} from './internals';

let engine: NullEngine;
let scene: Scene;

beforeEach(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
});

afterEach(() => {
    scene.dispose();
    engine.dispose();
});

const ramp = (a: number, b: number) =>
    new PiecewiseBezier([[new Bezier(a, a + (b - a) / 3, a + (2 * (b - a)) / 3, b), 0]]);

function system(overrides: Partial<ParticleSystemParameters> = {}) {
    return new ParticleSystem({
        scene,
        duration: 1,
        looping: true,
        startLife: new ConstantValue(1),
        startSpeed: new ConstantValue(0),
        startSize: new ConstantValue(1),
        startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
        emissionOverTime: new ConstantValue(20),
        shape: new PointEmitter(),
        ...overrides,
    });
}

const batchOf = (renderer: BatchedRenderer, s: ParticleSystem) =>
    renderer.batches[renderer.systemToBatchIndex.get(s)!] as unknown as Record<string, unknown> & {
        mesh: {material: ShaderMaterial};
    };
const materialOf = (renderer: BatchedRenderer, s: ParticleSystem) => batchOf(renderer, s).mesh.material;
const options = (mat: ShaderMaterial) =>
    mat['options'] as {defines: string[]; uniforms: string[]; attributes: string[]};

describe('custom data components', () => {
    it('are named as Unity names its custom vertex streams', () => {
        expect(normalizeCustomDataComponent('custom1.x')).toBe('custom1.x');
        expect(normalizeCustomDataComponent('custom2.w')).toBe('custom2.w');
        for (const bad of ['custom3.x', 'custom1.xy', 'custom1.q', 'Custom1.x', 3, undefined]) {
            expect(normalizeCustomDataComponent(bad)).toBeUndefined();
        }
        expect(normalizeCustomDataPair('custom2.zw')).toBe('custom2.zw');
        expect(normalizeCustomDataPair('custom1.x')).toBeUndefined();
        expect(customDataIndex('custom1.x')).toBe(0);
        expect(customDataIndex('custom2.w')).toBe(7);
        expect(customDataPairIndices('custom2.yx')).toEqual([5, 4]);
    });

    it('are described by the effect schema', () => {
        const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '../schema/effect.schema.json'), 'utf8'));
        for (const [name, def] of Object.entries(CUSTOM_DATA_SCHEMA)) {
            expect(schema.$defs[name].pattern).toBe(def.pattern);
        }
        expect(schema.$defs.textureUV.properties.bind.properties.offset).toEqual({$ref: '#/$defs/customDataPair'});
    });
});

describe('surface layer bindings', () => {
    it('keep only valid bindings of bindable fields', () => {
        const ramp = new Texture(null, scene);
        const map = normalizeSurfaceLayer('gradientMap', {
            ramp,
            bind: {offset: 'custom1.z', channel: 'custom1.x', nope: 'custom1.y'} as never,
        });
        expect(map).toEqual({ramp, channel: 'r', offset: 0, bind: {offset: 'custom1.z'}});
        expect(normalizeSurfaceLayer('gradientMap', {ramp, bind: {offset: 'custom9.z'} as never})).not.toHaveProperty(
            'bind'
        );
        const erosion = normalizeSurfaceLayer('erosion', {bind: {level: 'custom2.x', edgeWidth: 'custom2.y'}});
        expect(erosion?.bind).toEqual({level: 'custom2.x', edgeWidth: 'custom2.y'});
        expect(erosion).not.toHaveProperty('level');
        // The mask has nothing but its layout's offset to bind.
        expect(normalizeSurfaceLayer('mask', {map: ramp, bind: {offset: 'custom1.x'}} as never)).not.toHaveProperty(
            'bind'
        );
        const uv = normalizeTextureUV({offset: [0.5, 0.5], bind: {offset: 'custom2.xy'}});
        expect(uv).toEqual({
            channel: 0,
            tiling: [1, 1],
            offset: [0.5, 0.5],
            scroll: [0, 0],
            bind: {offset: 'custom2.xy'},
        });
        expect(normalizeTextureUV({bind: {offset: 'custom2.x' as never}})).not.toHaveProperty('bind');
    });

    it('recompile when a field is bound or unbound, and write which component it reads in place', () => {
        const erosion = surfaceLayer('erosion');
        const at = (bind?: object) => normalizeSurfaceLayer('erosion', {bind} as never);
        expect(layerShaderKeyEqual(erosion, at(), at({level: 'custom1.x'}))).toBe(false);
        expect(layerShaderKeyEqual(erosion, at({level: 'custom1.x'}), at({level: 'custom2.w'}))).toBe(true);
        expect(layerLiveEqual(erosion, at({level: 'custom1.x'}), at({level: 'custom2.w'}))).toBe(false);
        expect(layerLiveEqual(erosion, at({level: 'custom1.x'}), at({level: 'custom1.x'}))).toBe(true);
        const mapUV = surfaceLayer('mapUV');
        const uv = (bind?: object) => normalizeSurfaceLayer('mapUV', {tiling: [2, 2], bind} as never);
        expect(layerShaderKeyEqual(mapUV, uv(), uv({offset: 'custom1.xy'}))).toBe(false);
        expect(layerShaderKeyEqual(mapUV, uv({offset: 'custom1.xy'}), uv({offset: 'custom2.zw'}))).toBe(true);
        expect(layerLiveEqual(mapUV, uv({offset: 'custom1.xy'}), uv({offset: 'custom2.zw'}))).toBe(false);
    });

    it('leave a bound offset to the shader, the scroll still on top', () => {
        const out = {set: jest.fn()};
        textureTransform(
            normalizeTextureUV({offset: [0.5, 0.25], scroll: [0.1, 0], bind: {offset: 'custom1.xy'}}),
            2,
            out
        );
        const [x, y, z, w] = out.set.mock.calls[0];
        expect([x, y, w]).toEqual([1, 1, 0]);
        expect(z).toBeCloseTo(0.2, 6);
    });

    it('keep the replaced constant offset without letting it split a batch', () => {
        const at = (offset: [number, number], bind?: object) =>
            normalizeSurfaceLayer('mapUV', {tiling: [2, 2], offset, bind} as never);
        const mapUV = surfaceLayer('mapUV');
        const bound = {offset: 'custom1.xy'};
        expect(layerLiveEqual(mapUV, at([0.5, 0], bound), at([0, 0.25], bound))).toBe(true);
        expect(layerLiveEqual(mapUV, at([0.5, 0]), at([0, 0.25]))).toBe(false);
        // As a value it is still there, saved and brought back when the binding goes.
        expect(textureUVEqual(at([0.5, 0], bound)!, at([0, 0.25], bound)!)).toBe(false);
    });

    it('compile the streams in on every render mode, their uniforms live', () => {
        const noise = new Texture(null, scene);
        const renderer = new BatchedRenderer('bound', scene);
        const modes = [
            RenderMode.BillBoard,
            RenderMode.StretchedBillBoard,
            RenderMode.Mesh,
            RenderMode.Trail,
            RenderMode.Beam,
        ];
        const systems = modes.map((renderMode) =>
            system({
                renderMode,
                mapUV: {tiling: [2, 1], offset: [0.5, 0], bind: {offset: 'custom2.zw'}},
                erosion: {bind: {level: 'custom1.x', softness: 'custom1.y'}},
                gradientMap: {ramp: noise, offset: 0.25, bind: {offset: 'custom1.w'}},
                uvDistortion: {map: noise, bind: {strength: 'custom2.x'}},
                mask: {map: noise, mapUV: {bind: {offset: 'custom2.xy'}}},
                behaviors: [new CustomData({custom1: {x: new ConstantValue(0.5)}})],
            })
        );
        systems.forEach((s) => renderer.addSystem(s));
        renderer.update(0.1);
        for (const s of systems) {
            const mat = materialOf(renderer, s);
            const {defines, uniforms, attributes} = options(mat);
            expect(defines).toEqual(
                expect.arrayContaining([
                    'CUSTOM_DATA',
                    'MAP_TRANSFORM_OFFSET_CUSTOM',
                    'EROSION_LEVEL_CUSTOM',
                    'EROSION_SOFTNESS_CUSTOM',
                    'GRADIENT_MAP_OFFSET_CUSTOM',
                    'UV_DISTORTION_STRENGTH_CUSTOM',
                    'MASK_MAP_OFFSET_CUSTOM',
                ])
            );
            expect(defines).not.toContain('EROSION_EDGE_WIDTH_CUSTOM');
            expect(attributes).toEqual(expect.arrayContaining(['customData1', 'customData2']));
            expect(uniforms).toEqual(
                expect.arrayContaining([
                    'mapOffsetCustom',
                    'erosionLevelCustom',
                    'erosionSoftnessCustom',
                    'gradientOffsetCustom',
                    'distortionStrengthCustom',
                    'maskMapOffsetCustom',
                ])
            );
            expect(mat['_floats'].erosionLevelCustom).toBe(0);
            expect(mat['_floats'].erosionSoftnessCustom).toBe(1);
            expect(mat['_floats'].gradientOffsetCustom).toBe(3);
            expect(mat['_floats'].distortionStrengthCustom).toBe(4);
            const mapIndices = mat['_vectors2'].mapOffsetCustom;
            expect([mapIndices.x, mapIndices.y]).toEqual([6, 7]);
            const maskIndices = mat['_vectors2'].maskMapOffsetCustom;
            expect([maskIndices.x, maskIndices.y]).toEqual([4, 5]);
            notifyBind(mat);
            // The bound offset is the shader's: only the tiling (and no scroll) is in the transform.
            const t = mat['_vectors4'].mapTransform;
            expect([t.x, t.y, t.z, t.w]).toEqual([2, 1, 0, 0]);
        }
        // Another component is a uniform written in place, not a new batch.
        const [first] = systems;
        const material = materialOf(renderer, first);
        first.erosion = {bind: {level: 'custom2.w', softness: 'custom1.y'}};
        renderer.update(0.016);
        expect(materialOf(renderer, first)).toBe(material);
        expect(material['_floats'].erosionLevelCustom).toBe(7);
    });

    it('allocate nothing, and compile nothing in, with no binding', () => {
        const renderer = new BatchedRenderer('unbound', scene);
        const sprite = system({erosion: {}});
        const trail = system({renderMode: RenderMode.Trail, erosion: {}});
        [sprite, trail].forEach((s) => renderer.addSystem(s));
        renderer.update(0.1);
        for (const s of [sprite, trail]) {
            const {defines, attributes} = options(materialOf(renderer, s));
            expect(defines).not.toContain('CUSTOM_DATA');
            expect(attributes).not.toContain('customData1');
            expect(s.store.customData.length).toBe(0);
        }
        expect(instancesOf(batchOf(renderer, sprite)).customData).toBeUndefined();
        expect((batchOf(renderer, trail) as unknown as TrailBatch)['customDataBuffer']).toBeNull();
    });

    it('read the shader source as the layers declare it', () => {
        for (const lang of ['glsl', 'wgsl'] as const) {
            const declarations = surfaceFragmentDeclaration(lang);
            expect(declarations).toMatch(/#ifdef CUSTOM_DATA[\s\S]*quarksCustomData/);
            const code = surfaceColor(lang, true);
            // Erosion's level: the custom data once bound, the alpha otherwise, which is then left alone.
            expect(code).toMatch(
                /#ifdef EROSION_LEVEL_CUSTOM\s+(float|let) erosionLevel = clamp\(erosion_level, 0\.0, 1\.0\);\s+#else\s+(float|let) erosionLevel = baseColor\.a;\s+baseColor\.a = 1\.0;/
            );
            expect(code).toContain('gradient_offset = min(max(quarksCustomData(');
            expect(code).toMatch(/#ifdef MAP_TRANSFORM_OFFSET_CUSTOM\s+mapUV = mapUV \+ vec2f?\(quarksCustomData/);
            expect(code).toMatch(/#ifdef MAP_TRANSFORM_OFFSET_CUSTOM\s+mapUV2 = mapUV2 \+ vec2f?\(quarksCustomData/);
            expect(code).toContain('+ gradient_offset, 0.0, 1.0)');
        }
    });

    it('save and load through JSON, clone and the loader', () => {
        const noise = new Texture(null, scene);
        const s = system({
            mapUV: {bind: {offset: 'custom2.zw'}},
            gradientMap: {ramp: noise, offset: -0.25, bind: {offset: 'custom1.z'}},
            erosion: {edgeWidth: 0.1, bind: {level: 'custom1.x'}},
            mask: {map: noise, mapUV: {tiling: [2, 2], bind: {offset: 'custom2.xy'}}},
            behaviors: [new CustomData({custom1: {x: ramp(1, 0), z: new ConstantValue(0.5)}})],
        });
        const meta = emptyMeta();
        const json = s.toJSON(meta);
        const material = meta.materials[json.material!];
        expect(material.mapUV).toEqual({bind: {offset: 'custom2.zw'}});
        expect({...material.gradientMap, ramp: undefined}).toEqual({
            ramp: undefined,
            offset: -0.25,
            bind: {offset: 'custom1.z'},
        });
        expect(material.erosion).toEqual({edgeWidth: 0.1, bind: {level: 'custom1.x'}});
        expect(material.mask?.mapUV).toEqual({tiling: [2, 2], bind: {offset: 'custom2.xy'}});
        expect(json.behaviors?.map((b) => b.type)).toEqual(['CustomData']);
        for (const copy of [ParticleSystem.fromJSON(json, meta, scene), s.clone()]) {
            expect(copy.mapUV).toEqual(s.mapUV);
            expect(copy.gradientMap).toEqual(s.gradientMap);
            expect(copy.erosion).toEqual(s.erosion);
            expect(copy.mask).toEqual(s.mask);
            expect((copy.behaviors[0] as CustomData).toJSON()).toEqual((s.behaviors[0] as CustomData).toJSON());
        }
        const loaded = new QuarksLoader(scene).parse({
            textures: [],
            materials: [{uuid: 'm', type: 'QuarksMaterial', erosion: {bind: {level: 'custom2.y'}}}],
            object: {
                uuid: 'e',
                type: 'ParticleEmitter',
                ps: {
                    ...system().toJSON(),
                    material: 'm',
                    behaviors: [{type: 'CustomData', custom2: {y: 0.75}}],
                },
            },
        });
        const read = (loaded as ParticleEmitter).system as ParticleSystem;
        expect(read.erosion?.bind).toEqual({level: 'custom2.y'});
        expect((read.behaviors[0] as CustomData).custom2?.y?.genValue([], 0)).toBe(0.75);
    });
});

describe('custom data in the batches', () => {
    const STRIDE = ParticleStore.CUSTOM_DATA_STRIDE;

    it('copies each particle’s streams per instance, zero where a stream is not filled', () => {
        const renderer = new BatchedRenderer('sprites', scene);
        const filled = system({
            erosion: {bind: {level: 'custom1.x'}},
            behaviors: [new CustomData({custom1: {x: new ConstantValue(0.25)}, custom2: {w: new ConstantValue(3)}})],
        });
        // Same shader, so the same batch: its instances read zero.
        const empty = system({erosion: {bind: {level: 'custom1.x'}}});
        renderer.addSystem(filled);
        renderer.addSystem(empty);
        expect(renderer.systemToBatchIndex.get(filled)).toBe(renderer.systemToBatchIndex.get(empty));
        for (let i = 0; i < 6; i++) renderer.update(1 / 60);
        const batch = batchOf(renderer, filled);
        const data = instancesOf(batch).customData!;
        const starts = batch.systemStarts as number[];
        const filledIndex = [...renderer.batches[renderer.systemToBatchIndex.get(filled)!].systems].indexOf(filled);
        const range = (s: number) => data.subarray(starts[s] * STRIDE, starts[s + 1] * STRIDE);
        const own = range(filledIndex);
        expect(own.length).toBeGreaterThan(0);
        for (let o = 0; o < own.length; o += STRIDE) {
            expect([...own.subarray(o, o + STRIDE)]).toEqual([0.25, 0, 0, 0, 0, 0, 0, 3]);
        }
        const other = range(1 - filledIndex);
        expect(other.length).toBeGreaterThan(0);
        expect(other.every((v) => v === 0)).toBe(true);
    });

    it('carries a curve on between steps as the colour is', () => {
        const renderer = new BatchedRenderer('carried', scene);
        const s = system({
            emissionOverTime: new ConstantValue(0),
            emissionBursts: [{time: 0, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1}],
            erosion: {bind: {level: 'custom1.x'}},
            behaviors: [new CustomData({custom1: {x: ramp(0, 1)}})],
        });
        renderer.addSystem(s);
        for (let i = 0; i < 10; i++) renderer.update(1 / 60);
        renderer.update(1 / 120);
        const store = s.store;
        const residual = s.simulationResidual ?? 0;
        const fraction = residual / (s.simulationStep ?? 1);
        const expected = store.customData[0] + (store.customData[0] - store.previousCustomData[0]) * fraction;
        const data = instancesOf(batchOf(renderer, s)).customData!;
        expect(data[0]).toBeCloseTo(expected, 5);
        expect(store.customData[0]).toBeGreaterThan(store.previousCustomData[0]);
    });

    it('frees the GPU buffer its streams are packed in with the batch', () => {
        const renderer = new BatchedRenderer('freed', scene);
        const s = system({renderMode: RenderMode.Mesh, erosion: {bind: {level: 'custom1.x'}}});
        renderer.addSystem(s);
        renderer.update(0.1);
        const batch = batchOf(renderer, s);
        const packed = (batch.pack as {buffer: Buffer}).buffer;
        const mesh = batch.mesh as unknown as Mesh;
        expect(mesh.getVertexBuffer('customData1')!.getBuffer()).toBe(packed.getBuffer());
        expect(mesh.getVertexBuffer('stretchX')!.getBuffer()).toBe(packed.getBuffer());
        const freed = jest.spyOn(Buffer.prototype, 'dispose');
        (batch as unknown as {dispose(): void}).dispose();
        expect(freed.mock.contexts).toContain(packed);
        freed.mockRestore();
    });

    it('does not carry its streams across a ring buffer’s jump back', () => {
        const renderer = new BatchedRenderer('ring', scene);
        const s = system({
            startLife: new ConstantValue(0.5),
            emissionOverTime: new ConstantValue(0),
            emissionBursts: [{time: 0, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1}],
            looping: false,
            maxParticles: 4,
            ringBufferMode: 'loopUntilReplaced',
            ringBufferLoopRange: new Vector2(0.2, 0.8),
            erosion: {bind: {level: 'custom1.x'}},
            behaviors: [new CustomData({custom1: {x: ramp(0, 1)}})],
        });
        renderer.addSystem(s);
        let wrapped = 0;
        let age = 0;
        for (let i = 0; i < 90; i++) {
            renderer.update(1 / 60);
            const now = s.particles[0].age;
            if (now < age) {
                wrapped++;
                expect(s.store.previousCustomData[0]).toBe(s.store.customData[0]);
            }
            age = now;
        }
        expect(wrapped).toBeGreaterThan(0);
    });

    it('starts a reused particle’s streams at zero', () => {
        const renderer = new BatchedRenderer('reused', scene);
        const s = system({
            startLife: new ConstantValue(0.05),
            erosion: {bind: {level: 'custom1.x'}},
            behaviors: [new CustomData({custom1: {x: new ConstantValue(1)}})],
        });
        renderer.addSystem(s);
        for (let i = 0; i < 4; i++) renderer.update(1 / 60);
        const store = s.store;
        // custom2 is filled by nothing: a stale value must not reach a newborn.
        for (let r = 0; r < store.capacity; r++) store.customData[r * STRIDE + 4] = 9;
        for (let i = 0; i < 12; i++) renderer.update(1 / 60);
        for (let r = 0; r < s.particleNum; r++) {
            expect(store.customData[r * STRIDE]).toBe(1);
            expect(store.customData[r * STRIDE + 4]).toBe(0);
        }
    });

    it('gives every vertex of a trail its particle’s streams', () => {
        const renderer = new BatchedRenderer('trail', scene);
        const s = system({
            renderMode: RenderMode.Trail,
            startLife: new ConstantValue(2),
            startSpeed: new ConstantValue(2),
            emissionOverTime: new ConstantValue(0),
            emissionBursts: [{time: 0, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1}],
            rendererEmitterSettings: {startLength: new ConstantValue(8), followLocalOrigin: false},
            gradientMap: {ramp: new Texture(null, scene), bind: {offset: 'custom2.y'}},
            behaviors: [new CustomData({custom2: {y: new ConstantValue(-0.5)}})],
        });
        renderer.addSystem(s);
        for (let i = 0; i < 20; i++) renderer.update(1 / 60);
        const batch = batchOf(renderer, s);
        const data = (batch as unknown as TrailBatch)['customDataBuffer']!;
        const vertices = (batch.systemVertices as number[])[1];
        expect(vertices).toBeGreaterThan(4);
        for (let v = 0; v < vertices; v++) {
            expect([...data.subarray(v * STRIDE, v * STRIDE + STRIDE)]).toEqual([0, 0, 0, 0, 0, -0.5, 0, 0]);
        }
        const {attributes} = options(materialOf(renderer, s));
        expect(attributes).toEqual(expect.arrayContaining(['customData1', 'customData2']));
    });
});
