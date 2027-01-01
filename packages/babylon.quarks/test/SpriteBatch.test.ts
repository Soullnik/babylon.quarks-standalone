import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {Constants} from '@babylonjs/core/Engines/constants';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {ShaderMaterial} from '@babylonjs/core/Materials/shaderMaterial';
import {RawTexture} from '@babylonjs/core/Materials/Textures/rawTexture';
import {Vector3} from '@babylonjs/core/Maths/math.vector';
import {Scene} from '@babylonjs/core/scene';
import {
    ConstantColor,
    ConstantValue,
    EmitSubParticleSystem,
    IntervalValue,
    Matrix4,
    PointEmitter,
    Vector3 as QVector3,
    SubParticleEmitMode,
    Vector4,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem} from '../src/ParticleSystem';
import stretched_bb_particle_vert from '../src/shaders/stretched_bb_particle_vert.glsl';
import stretched_bb_particle_vert_wgsl from '../src/shaders/stretched_bb_particle_vert.wgsl';
import {SpriteBatch} from '../src/SpriteBatch';
import {RenderMode} from '../src/VFXBatch';
import {instancesOf} from './instancesOf';
import {notifyBind} from './internals';

describe('SpriteBatch', () => {
    let engine: NullEngine;
    let scene: Scene;

    beforeAll(() => {
        engine = new NullEngine();
        scene = new Scene(engine);
    });

    afterAll(() => {
        scene.dispose();
        engine.dispose();
    });

    const createSpriteSystem = (overrides: Partial<ConstructorParameters<typeof ParticleSystem>[0]> = {}) =>
        new ParticleSystem({
            scene,
            duration: 5,
            looping: true,
            startLife: new ConstantValue(5),
            startSpeed: new ConstantValue(1),
            startSize: new ConstantValue(1),
            startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
            emissionOverTime: new ConstantValue(200),
            shape: new PointEmitter(),
            renderMode: RenderMode.BillBoard,
            ...overrides,
        });

    const getSpriteBatch = (renderer: BatchedRenderer): SpriteBatch => renderer.batches[0] as SpriteBatch;

    it('makes a new white map when the shared one was disposed', () => {
        const white = SpriteBatch['whiteTexture'](scene);
        expect(SpriteBatch['whiteTexture'](scene)).toBe(white);
        white.dispose();
        const again = SpriteBatch['whiteTexture'](scene);
        expect(again).not.toBe(white);
        expect(again.getInternalTexture()).not.toBeNull();
    });

    it('skips hidden emitter systems during update', () => {
        const renderer = new BatchedRenderer('sprite-hidden', scene);
        const system = createSpriteSystem();
        renderer.addSystem(system);
        system.emitter.visible = false;

        for (let i = 0; i < 30; i++) {
            renderer.update(1 / 60);
        }

        const batch = getSpriteBatch(renderer);
        expect(batch).toBeInstanceOf(SpriteBatch);
        expect(batch.mesh.forcedInstanceCount).toBe(0);
        // Mesh stays enabled to avoid one-frame visibility toggles when particle count hits zero.
        expect(batch.mesh.isEnabled()).toBe(true);

        renderer.dispose();
        system.dispose();
    });

    it('clears instance buffers after all particles die', () => {
        const renderer = new BatchedRenderer('sprite-empty', scene);
        const system = createSpriteSystem({
            looping: false,
            duration: 1,
            emissionOverTime: new ConstantValue(0),
            emissionOverDistance: new ConstantValue(0),
            startLife: new ConstantValue(0.05),
            emissionBursts: [{time: 0, count: new ConstantValue(4), probability: 1, interval: 0.01, cycle: 1}],
        });
        renderer.addSystem(system);
        for (let i = 0; i < 10; i++) {
            renderer.update(1 / 60);
        }
        expect(system.particleNum).toBe(0);
        const batch = getSpriteBatch(renderer);
        expect(batch.mesh.forcedInstanceCount).toBe(0);
        const colorBuffer = instancesOf(batch).color;
        expect(colorBuffer[3]).toBe(0);

        renderer.dispose();
        system.dispose();
    });

    it('uploads the cleared instance once per empty stretch, not every frame', () => {
        const renderer = new BatchedRenderer('sprite-empty-once', scene);
        const system = createSpriteSystem({
            looping: false,
            duration: 1,
            emissionOverTime: new ConstantValue(0),
            startLife: new ConstantValue(0.05),
            emissionBursts: [{time: 0, count: new ConstantValue(4), probability: 1, interval: 0.01, cycle: 1}],
        });
        renderer.addSystem(system);
        for (let i = 0; i < 10; i++) {
            renderer.update(1 / 60);
        }
        expect(system.particleNum).toBe(0);
        const batch = getSpriteBatch(renderer);
        const colorUploads = jest.spyOn(batch['pack']!['buffer']!, 'update');
        for (let i = 0; i < 20; i++) {
            renderer.update(1 / 60);
        }
        expect(colorUploads).not.toHaveBeenCalled();

        // Particles again, then empty again: one more clearing upload is due.
        system.restart();
        for (let i = 0; i < 2; i++) {
            renderer.update(1 / 60);
        }
        expect(system.particleNum).toBeGreaterThan(0);
        colorUploads.mockClear();
        for (let i = 0; i < 20; i++) {
            renderer.update(1 / 60);
        }
        expect(system.particleNum).toBe(0);
        expect(colorUploads).toHaveBeenCalledTimes(1);

        renderer.dispose();
        system.dispose();
    });

    it('populates instance buffers and applies local-space scale', () => {
        const renderer = new BatchedRenderer('sprite-local-space', scene);
        const system = createSpriteSystem({worldSpace: false});
        system.emitter.scaling.set(2, 3, 4);
        renderer.addSystem(system);

        for (let i = 0; i < 30; i++) {
            renderer.update(1 / 60);
        }

        const batch = getSpriteBatch(renderer);
        const sizeBuffer = instancesOf(batch).size;
        expect(system.particleNum).toBeGreaterThan(0);
        expect(batch.mesh.forcedInstanceCount).toBe(system.particleNum);
        expect(sizeBuffer[0]).toBeGreaterThan(1);

        renderer.dispose();
        system.dispose();
    });

    it('expands dynamic sprite buffers for dense particle counts', () => {
        const renderer = new BatchedRenderer('sprite-expand', scene);
        const system = createSpriteSystem({
            emissionOverTime: new ConstantValue(4000),
            startLife: new ConstantValue(8),
        });
        renderer.addSystem(system);

        const batch = getSpriteBatch(renderer);
        expect(batch['maxParticles']).toBe(1000);

        for (let i = 0; i < 60; i++) {
            renderer.update(1 / 60);
        }

        expect(system.particleNum).toBeGreaterThan(1000);
        expect(batch['maxParticles']).toBeGreaterThan(1000);

        renderer.dispose();
        system.dispose();
    });

    it('scales stretched billboard velocity buffers by the speed factor, with 0 kept to a hair of length', () => {
        const renderer = new BatchedRenderer('sprite-stretched', scene);
        const system = createSpriteSystem({
            renderMode: RenderMode.StretchedBillBoard,
            rendererEmitterSettings: {
                speedFactor: 0,
                lengthFactor: 3,
            },
            worldSpace: true,
        });
        renderer.addSystem(system);
        renderer.update(1 / 60);
        renderer.update(1 / 60);

        for (let i = 0; i < system.particleNum; i++) {
            system.particles[i].velocity.set(3, 0, 0);
        }

        renderer.update(1 / 60);

        const batch = getSpriteBatch(renderer);
        const velocityBuffer = instancesOf(batch).velocity!;
        const material = batch.mesh.material as ShaderMaterial;
        expect(velocityBuffer[0]).toBeCloseTo(0.0003, 7);
        expect(velocityBuffer[3]).toBe(3);
        // The speed is baked into the velocity attribute; the shader has no speed uniform.
        expect(material['_options'].uniforms).not.toContain('speedFactor');

        renderer.dispose();
        system.dispose();
    });

    it('applies opaque mesh material depth settings', () => {
        const renderer = new BatchedRenderer('sprite-mesh-material', scene);
        const system = createSpriteSystem({
            renderMode: RenderMode.Mesh,
            transparent: false,
            depthWrite: true,
            worldSpace: false,
        });
        renderer.addSystem(system);
        renderer.update(1 / 60);

        const batch = getSpriteBatch(renderer);
        const material = batch.mesh.material as ShaderMaterial;
        const rotationBuffer = instancesOf(batch).rotation;
        expect(rotationBuffer.length % 4).toBe(0);
        expect(material.alphaMode).toBe(Constants.ALPHA_DISABLE);
        expect(material.forceDepthWrite).toBe(true);
        expect(material.disableDepthWrite).toBe(false);

        renderer.dispose();
        system.dispose();
    });

    const expectShaderDefines = (mat: ShaderMaterial, subset: string[]) => {
        const defs = mat.options.defines as string[];
        for (const d of subset) {
            expect(defs).toContain(d);
        }
    };

    it('enables USE_MAP when a texture is bound', () => {
        const tex = RawTexture.CreateRGBTexture(new Uint8Array([255, 0, 0, 255]), 1, 1, scene);
        const renderer = new BatchedRenderer('sprite-map', scene);
        const system = createSpriteSystem({texture: tex});
        renderer.addSystem(system);
        renderer.update(1 / 60);
        const mat = getSpriteBatch(renderer).mesh.material as ShaderMaterial;
        expectShaderDefines(mat, ['USE_MAP']);
        renderer.dispose();
        system.dispose();
        tex.dispose();
    });

    it('enables UV_TILE and TILE_BLEND for multi-tile atlases', () => {
        const renderer = new BatchedRenderer('sprite-tiles', scene);
        const system = createSpriteSystem({uTileCount: 4, vTileCount: 2, blendTiles: true});
        renderer.addSystem(system);
        renderer.update(1 / 60);
        const mat = getSpriteBatch(renderer).mesh.material as ShaderMaterial;
        expectShaderDefines(mat, ['UV_TILE', 'TILE_BLEND']);
        expect(mat['_floats'].tileCountX).toBe(4);
        expect(mat['_floats'].tileCountY).toBe(2);
        renderer.dispose();
        system.dispose();
    });

    it('enables SOFT_PARTICLES and USE_ALPHATEST with depth and camera', () => {
        scene.activeCamera = new FreeCamera('cam-soft', new Vector3(0, 0, -10), scene);
        const depthTex = RawTexture.CreateLuminanceTexture(new Uint8Array([200]), 1, 1, scene);
        const renderer = new BatchedRenderer('sprite-soft', scene);
        renderer.setDepthTexture(depthTex);
        const system = createSpriteSystem({
            softParticles: true,
            softNearFade: 0.05,
            softFarFade: 2,
            alphaTest: 0.35,
        });
        renderer.addSystem(system);
        renderer.update(1 / 60);
        const mat = getSpriteBatch(renderer).mesh.material as ShaderMaterial;
        expectShaderDefines(mat, ['SOFT_PARTICLES', 'USE_ALPHATEST']);
        expect(mat['_floats'].alphaTest).toBeCloseTo(0.35, 5);
        notifyBind(mat);
        expect(mat['_vectors4'].projParams).toBeDefined();
        renderer.dispose();
        system.dispose();
        depthTex.dispose();
    });

    it('uses VERTICAL and HORIZONTAL billboard defines', () => {
        const rendererV = new BatchedRenderer('sprite-vert', scene);
        const sysV = createSpriteSystem({renderMode: RenderMode.VerticalBillBoard});
        rendererV.addSystem(sysV);
        rendererV.update(1 / 60);
        expectShaderDefines(getSpriteBatch(rendererV).mesh.material as ShaderMaterial, ['VERTICAL']);
        rendererV.dispose();
        sysV.dispose();

        const rendererH = new BatchedRenderer('sprite-horiz', scene);
        const sysH = createSpriteSystem({renderMode: RenderMode.HorizontalBillBoard});
        rendererH.addSystem(sysH);
        rendererH.update(1 / 60);
        expectShaderDefines(getSpriteBatch(rendererH).mesh.material as ShaderMaterial, ['HORIZONTAL']);
        rendererH.dispose();
        sysH.dispose();
    });

    it('covers mesh rotation with parent matrix in local space', () => {
        const renderer = new BatchedRenderer('sprite-mesh-parent', scene);
        const system = createSpriteSystem({
            renderMode: RenderMode.Mesh,
            worldSpace: false,
            emissionOverTime: new ConstantValue(50),
            startLife: new ConstantValue(3),
        });
        renderer.addSystem(system);
        renderer.update(1 / 60);
        const batch = getSpriteBatch(renderer);
        const babylonWorld = system.emitter.getWorldMatrix();
        const parentMat = new Matrix4();
        for (let i = 0; i < 16; i++) {
            parentMat['elements'][i] = babylonWorld.m[i];
        }
        for (let i = 0; i < system.particleNum; i++) {
            system.particles[i]['parentMatrix'] = parentMat;
        }
        renderer.update(1 / 60);
        expect(batch.mesh.forcedInstanceCount).toBeGreaterThan(0);
        renderer.dispose();
        system.dispose();
    });

    it('covers stretched velocity with parent matrix in local space', () => {
        const renderer = new BatchedRenderer('sprite-stretch-parent', scene);
        const system = createSpriteSystem({
            renderMode: RenderMode.StretchedBillBoard,
            rendererEmitterSettings: {speedFactor: 1, lengthFactor: 2},
            worldSpace: false,
            emissionOverTime: new ConstantValue(80),
            startLife: new ConstantValue(3),
        });
        renderer.addSystem(system);
        renderer.update(1 / 60);
        const babylonWorld = system.emitter.getWorldMatrix();
        const parentMat = new Matrix4();
        for (let i = 0; i < 16; i++) {
            parentMat['elements'][i] = babylonWorld.m[i];
        }
        for (let i = 0; i < system.particleNum; i++) {
            system.particles[i]['parentMatrix'] = parentMat;
            system.particles[i].velocity.set(0, 1, 0);
        }
        renderer.update(1 / 60);
        expect(getSpriteBatch(renderer).mesh.forcedInstanceCount).toBeGreaterThan(0);
        renderer.dispose();
        system.dispose();
    });

    it('stretched and beam shaders declare no speedFactor uniform', () => {
        expect(stretched_bb_particle_vert).not.toContain('speedFactor');
        expect(stretched_bb_particle_vert_wgsl).not.toContain('speedFactor');
    });

    it('mesh world-space path reads particle quaternion without parent matrix', () => {
        const renderer = new BatchedRenderer('sprite-mesh-ws', scene);
        const system = createSpriteSystem({
            renderMode: RenderMode.Mesh,
            worldSpace: true,
            emissionOverTime: new ConstantValue(120),
            startLife: new ConstantValue(3),
        });
        renderer.addSystem(system);
        renderer.update(1 / 60);
        expect(getSpriteBatch(renderer).mesh.forcedInstanceCount).toBeGreaterThan(0);
        renderer.dispose();
        system.dispose();
    });
    it('range-copies world space attributes identically to the per-particle path', () => {
        const renderer = new BatchedRenderer('sprite-bulk', scene);
        const system = createSpriteSystem({worldSpace: true, startSpeed: new ConstantValue(3)});
        renderer.addSystem(system);
        for (let i = 0; i < 20; i++) {
            renderer.update(1 / 60);
        }

        const batch = getSpriteBatch(renderer);
        expect(system.particleNum).toBeGreaterThan(1);
        for (let i = 0; i < system.particleNum; i++) {
            const particle = system.particles[i];
            expect(instancesOf(batch).offset[i * 3]).toBeCloseTo(particle.position.x, 5);
            expect(instancesOf(batch).offset[i * 3 + 1]).toBeCloseTo(particle.position.y, 5);
            expect(instancesOf(batch).offset[i * 3 + 2]).toBeCloseTo(particle.position.z, 5);
            expect(instancesOf(batch).size[i * 3]).toBeCloseTo(particle.size.x, 5);
            expect(instancesOf(batch).color[i * 4 + 3]).toBeCloseTo(particle.color.w, 5);
        }

        renderer.dispose();
        system.dispose();
    });

    it('keeps store rows aligned with particle slots as particles die', () => {
        const renderer = new BatchedRenderer('sprite-rows', scene);
        const system = createSpriteSystem({
            startLife: new IntervalValue(0.1, 0.6),
            emissionOverTime: new ConstantValue(300),
            worldSpace: true,
        });
        renderer.addSystem(system);
        for (let i = 0; i < 60; i++) {
            renderer.update(1 / 60);
        }
        expect(system.particleNum).toBeGreaterThan(1);

        for (let i = 0; i < system.particleNum; i++) {
            const particle = system.particles[i];
            // Slot k must own row k, and its views must read that row.
            expect(particle).toHaveProperty('storeIndex', i);
            expect(system.store.position[i * 3]).toBeCloseTo(particle.position.x, 5);
            expect(system.store.color[i * 4 + 3]).toBeCloseTo(particle.color.w, 5);
        }

        renderer.dispose();
        system.dispose();
    });
    it.each([
        ['billboards as meshes', RenderMode.BillBoard, RenderMode.Mesh, [0, 0, 0, 1]],
        ['stretched billboards as meshes', RenderMode.StretchedBillBoard, RenderMode.Mesh, [0, 0, 0, 1]],
        ['meshes as billboards', RenderMode.Mesh, RenderMode.BillBoard, [0]],
        ['meshes as beams', RenderMode.Mesh, RenderMode.Beam, [0]],
    ])('draws the particles of a system that came to draw %s, unturned', (_name, from, to, unturned) => {
        const renderer = new BatchedRenderer('sprite-switched', scene);
        // One system emits for itself, the other particles that each have a frame of their own.
        const parent = createSpriteSystem({
            emissionOverTime: new ConstantValue(0),
            emissionBursts: [{time: 0, count: new ConstantValue(2), cycle: 1, interval: 0, probability: 1}],
        });
        parent.rendererEnabled = false;
        const systems = [0, 1].map(() => createSpriteSystem({worldSpace: false, renderMode: from}));
        for (const system of systems) system.beamEnd = new QVector3(0, 0, 9);
        parent.addBehavior(new EmitSubParticleSystem(parent, false, systems[1].emitter, SubParticleEmitMode.Birth));
        for (const system of [parent, ...systems]) renderer.addSystem(system);
        for (let i = 0; i < 10; i++) renderer.update(1 / 60);
        const alive = systems.map(({particleNum}) => particleNum);
        expect(Math.min(...alive)).toBeGreaterThan(5);

        for (const system of systems) system.renderMode = to;
        renderer.update(1 / 60);
        expect(systems.map(({particleNum}, i) => particleNum > alive[i])).toEqual([true, true]);
        const count = systems[0].particleNum + systems[1].particleNum;
        const batch = renderer.batches.find((each) => each.drawnInstances() === count) as SpriteBatch;
        expect(batch.settings.renderMode).toBe(to);
        const width = unturned.length;
        const rotations = instancesOf(batch).rotation.subarray(0, count * width);
        expect(Array.from(rotations)).toEqual(Array.from({length: count}, () => unturned).flat());
        expect(
            instancesOf(batch)
                .offset.subarray(0, count * 3)
                .every(Number.isFinite)
        ).toBe(true);
        renderer.dispose();
    });

    it('range-copies local space attributes through the emitter transform', () => {
        const renderer = new BatchedRenderer('sprite-bulk-local', scene);
        const system = createSpriteSystem({worldSpace: false, startSpeed: new ConstantValue(3)});
        system.emitter.position.set(3, -2, 5);
        system.emitter.scaling.set(2, 2, 2);
        system.emitter.rotation.set(0.3, 0.7, 0);
        renderer.addSystem(system);
        for (let i = 0; i < 20; i++) {
            renderer.update(1 / 60);
        }

        const batch = getSpriteBatch(renderer);
        expect(system.particleNum).toBeGreaterThan(1);
        const expected = new QVector3();
        for (let i = 0; i < system.particleNum; i++) {
            const particle = system.particles[i];
            expected.copy(particle.position).applyMatrix4(system.emitter.matrixWorld);
            expect(instancesOf(batch).offset[i * 3]).toBeCloseTo(expected.x, 4);
            expect(instancesOf(batch).offset[i * 3 + 1]).toBeCloseTo(expected.y, 4);
            expect(instancesOf(batch).offset[i * 3 + 2]).toBeCloseTo(expected.z, 4);
            // local space multiplies size by the emitter scale
            expect(instancesOf(batch).size[i * 3]).toBeCloseTo(particle.size.x * 2, 4);
        }

        renderer.dispose();
        system.dispose();
    });
});
