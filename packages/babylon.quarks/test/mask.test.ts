/**
 * The texture mask (`ParticleSystem.mask`): one channel of a second texture, at its own UV, scales
 * the map's alpha before the gradient map and erosion read it.
 */
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {ShaderMaterial} from '@babylonjs/core/Materials/shaderMaterial';
import {Texture} from '@babylonjs/core/Materials/Textures/texture';
import {Scene} from '@babylonjs/core/scene';
import {ConstantColor, ConstantValue, PointEmitter, Vector4} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleEmitter} from '../src/ParticleEmitter';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {QuarksLoader} from '../src/QuarksLoader';
import particleFragGLSL from '../src/shaders/particle_frag.glsl';
import particleFragWGSL from '../src/shaders/particle_frag.wgsl';
import physicsFragGLSL from '../src/shaders/particle_physics_frag.glsl';
import physicsFragWGSL from '../src/shaders/particle_physics_frag.wgsl';
import trailFragGLSL from '../src/shaders/trail_frag.glsl';
import trailFragWGSL from '../src/shaders/trail_frag.wgsl';
import {surfaceColor} from '../src/surface/shader';
import {normalizeSurfaceLayer, RenderMode} from '../src/VFXBatch';
import {emptyMeta, notifyBind, textureOf} from './internals';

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

function system(overrides: Partial<ParticleSystemParameters> = {}) {
    return new ParticleSystem({
        scene,
        duration: 1,
        looping: true,
        startLife: new ConstantValue(1),
        startSpeed: new ConstantValue(0),
        startSize: new ConstantValue(1),
        startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
        emissionOverTime: new ConstantValue(10),
        shape: new PointEmitter(),
        ...overrides,
    });
}

const materialOf = (renderer: BatchedRenderer, s: ParticleSystem) =>
    renderer.batches[renderer.systemToBatchIndex.get(s)!].mesh.material as ShaderMaterial;
const defines = (mat: ShaderMaterial) => mat.options.defines!;
const uniforms = (mat: ShaderMaterial) => mat['options'].uniforms as string[];
const samplers = (mat: ShaderMaterial) => mat['options'].samplers as string[];

describe('texture mask', () => {
    it('needs a map, and fills in defaults', () => {
        const shape = new Texture(null, scene);
        expect(normalizeSurfaceLayer('mask', undefined)).toBeUndefined();
        expect(normalizeSurfaceLayer('mask', {channel: 'a'})).toBeUndefined();
        expect(normalizeSurfaceLayer('mask', {map: shape})).toEqual({
            map: shape,
            channel: 'r',
            mapUV: {channel: 0, tiling: [1, 1], offset: [0, 0], scroll: [0, 0]},
            distorted: false,
        });
        expect(normalizeSurfaceLayer('mask', {map: shape, channel: 'x' as never})?.channel).toBe('r');
        const s = system();
        expect(s.mask).toBeUndefined();
        s.mask = {map: shape, channel: 'a'};
        expect(s.mask?.channel).toBe('a');
        expect(s.neededToUpdateRender).toBe(true);
    });

    it('compiles in on every render mode, its layout and channel live', () => {
        const shape = new Texture(null, scene);
        const renderer = new BatchedRenderer('mask', scene);
        const modes = [
            RenderMode.BillBoard,
            RenderMode.StretchedBillBoard,
            RenderMode.Mesh,
            RenderMode.Trail,
            RenderMode.Beam,
        ];
        const systems = modes.map((renderMode) =>
            system({renderMode, mask: {map: shape, channel: 'g', mapUV: {tiling: [2, 1], scroll: [0, 0.25]}}})
        );
        systems.forEach((s) => renderer.addSystem(s));
        renderer.update(2);
        for (const s of systems) {
            const mat = materialOf(renderer, s);
            expect(defines(mat)).toContain('MASK');
            expect(defines(mat)).not.toContain('MASK_DISTORTED');
            expect(defines(mat)).not.toContain('UV1');
            expect(samplers(mat)).toContain('maskMap');
            expect(uniforms(mat)).toEqual(expect.arrayContaining(['maskMapTransform', 'maskChannel']));
            expect(mat['_textures'].maskMap).toBe(shape);
            const channel = mat['_vectors4'].maskChannel;
            expect([channel.x, channel.y, channel.z, channel.w]).toEqual([0, 1, 0, 0]);
            notifyBind(mat);
            const t = mat['_vectors4'].maskMapTransform;
            expect([t.x, t.y, t.z]).toEqual([2, 1, 0]);
            expect(t.w).toBeCloseTo(0.5, 6);
        }
        // The channel is written in place; the map and the switch are the shader's.
        const [first] = systems;
        const material = materialOf(renderer, first);
        first.mask = {map: shape, channel: 'a', mapUV: {tiling: [2, 1], scroll: [0, 0.25]}};
        renderer.update(0.016);
        expect(materialOf(renderer, first)).toBe(material);
        expect(material['_vectors4'].maskChannel.w).toBe(1);
        first.mask = {map: shape, distorted: true};
        renderer.update(0.016);
        expect(defines(materialOf(renderer, first))).toContain('MASK_DISTORTED');
        for (const source of [
            particleFragGLSL,
            particleFragWGSL,
            physicsFragGLSL,
            physicsFragWGSL,
            trailFragGLSL,
            trailFragWGSL,
        ]) {
            expect(source).toContain('#ifdef MASK');
        }
    });

    it('lays its map on UV channel 1 when asked', () => {
        const shape = new Texture(null, scene);
        const renderer = new BatchedRenderer('maskUV1', scene);
        const s = system({renderMode: RenderMode.Trail, mask: {map: shape, mapUV: {channel: 1}}});
        renderer.addSystem(s);
        expect(defines(materialOf(renderer, s))).toEqual(expect.arrayContaining(['UV1', 'MASK', 'MASK_MAP_UV1']));
    });

    it('scales the alpha before the gradient map, and the whole texel of a premultiplied map', () => {
        for (const lang of ['glsl', 'wgsl'] as const) {
            const code = surfaceColor(lang, true);
            // The hook, not the prologue that lays the mask's UV.
            const mask = code.indexOf('#ifdef MASK\n    {');
            expect(mask).toBeGreaterThan(code.indexOf('quarksSampleMap(mapUV)'));
            const gradient = code.indexOf('rampAt = ');
            expect(mask).toBeLessThan(gradient);
            const block = code.slice(mask, gradient);
            expect(block).toContain('texColor.a *= maskValue');
            expect(block).toMatch(/#ifdef MAP_PREMULTIPLIED\s+(\/\/[^\n]*\s+)?texColor \*= maskValue/);
            expect(block).toContain('maskAt += quarksUVOffset');
            // A distorted mask without a distortion reads a push of zero.
            expect(code).toMatch(/#elif defined\(MASK_DISTORTED\)\s+(vec2|let) quarksUVOffset = vec2f?\(0\.0\);/);
            // With no map the mask still shapes the particle: the texel block runs for it.
            expect(code).toContain('defined(MASK)');
        }
    });

    it('batches different masks apart, and round-trips through JSON, clone and the loader', () => {
        const shape = new Texture(null, scene);
        const renderer = new BatchedRenderer('maskBatch', scene);
        const a = system({mask: {map: shape, channel: 'a', mapUV: {tiling: [2, 2]}, distorted: true}});
        const b = system({mask: {map: shape, channel: 'a', mapUV: {tiling: [2, 2]}, distorted: true}});
        const c = system({mask: {map: shape}});
        const none = system();
        [a, b, c, none].forEach((s) => renderer.addSystem(s));
        const index = (s: ParticleSystem) => renderer.systemToBatchIndex.get(s);
        expect(index(a)).toBe(index(b));
        expect(new Set([a, c, none].map(index)).size).toBe(3);

        const meta = emptyMeta();
        const json = a.toJSON(meta);
        const material = meta.materials[json.material!];
        expect(textureOf(meta, material.mask?.map)).toBe(shape);
        expect({...material.mask, map: undefined}).toEqual({
            map: undefined,
            channel: 'a',
            mapUV: {tiling: [2, 2]},
            distorted: true,
        });
        for (const copy of [ParticleSystem.fromJSON(json, meta, scene), a.clone()]) {
            expect(copy.mask).toEqual(a.mask);
        }
        const plain = emptyMeta();
        expect(plain.materials[c.toJSON(plain).material!].mask).toEqual({map: expect.any(String)});
        expect('mask' in plain.materials[none.toJSON(plain).material!]).toBe(false);

        const loader = new QuarksLoader(scene);
        const loaded = loader.parse({
            images: [{uuid: 'img', url: 'textures/shape.png'}],
            textures: [{uuid: 'tex', image: 'img'}],
            materials: [
                {
                    uuid: 'm',
                    type: 'QuarksMaterial',
                    mask: {map: 'tex', channel: 'b', mapUV: {channel: 1, tiling: [3, 1]}, distorted: true},
                },
            ],
            object: {uuid: 'e', type: 'ParticleEmitter', ps: {...system().toJSON(), material: 'm'}},
        });
        const loadedMask = ((loaded as ParticleEmitter).system as ParticleSystem).mask;
        expect(loadedMask?.map).toBeInstanceOf(Texture);
        expect((loadedMask?.map as Texture).url).toContain('shape.png');
        expect({...loadedMask, map: undefined}).toEqual({
            map: undefined,
            channel: 'b',
            mapUV: {channel: 1, tiling: [3, 1], offset: [0, 0], scroll: [0, 0]},
            distorted: true,
        });
        const root = loader.parse({
            textures: [],
            materials: [{uuid: 'm', type: 'QuarksMaterial', mask: {map: 'missing', channel: 'b'}}],
            object: {uuid: 'e', type: 'ParticleEmitter', ps: {...system().toJSON(), material: 'm'}},
        });
        // A map the file does not carry leaves no mask.
        expect(((root as ParticleEmitter).system as ParticleSystem).mask).toBeUndefined();
    });
});
