import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {ImageProcessingConfiguration} from '@babylonjs/core/Materials/imageProcessingConfiguration';
import {ShaderMaterial} from '@babylonjs/core/Materials/shaderMaterial';
import {RenderTargetTexture} from '@babylonjs/core/Materials/Textures/renderTargetTexture';
import {Texture} from '@babylonjs/core/Materials/Textures/texture';
import {Vector3} from '@babylonjs/core/Maths/math.vector';
import {Scene} from '@babylonjs/core/scene';
import {ConstantValue, PointEmitter} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem} from '../src/ParticleSystem';
import {SpriteBatch} from '../src/SpriteBatch';
import {RenderMode, VFXBatch} from '../src/VFXBatch';

const FRAME = 1 / 60;

const MODES: Array<[string, RenderMode]> = [
    ['billboard', RenderMode.BillBoard],
    ['stretched', RenderMode.StretchedBillBoard],
    ['mesh', RenderMode.Mesh],
    ['trail', RenderMode.Trail],
    ['beam', RenderMode.Beam],
];

describe('the material of a batch', () => {
    let engine: NullEngine;
    let scene: Scene;
    let listed: jest.SpyInstance;

    beforeEach(() => {
        engine = new NullEngine();
        scene = new Scene(engine);
        scene.activeCamera = new FreeCamera('eye', new Vector3(0, 0, -10), scene);
        // The null engine never finishes a raw texture; a browser has it at once.
        SpriteBatch['whiteTexture'](scene).getInternalTexture()!.isReady = true;
        listed = jest.spyOn(ShaderMaterial.prototype, 'isReady');
    });

    afterEach(() => {
        listed.mockRestore();
        scene.dispose();
        engine.dispose();
    });

    function mount(renderMode = RenderMode.BillBoard) {
        const system = new ParticleSystem({
            scene,
            looping: true,
            duration: 1,
            startLife: new ConstantValue(1),
            startSpeed: new ConstantValue(1),
            emissionOverTime: new ConstantValue(60),
            shape: new PointEmitter(),
            renderMode,
            ...(renderMode === RenderMode.Trail ? {rendererEmitterSettings: {startLength: new ConstantValue(4)}} : {}),
        });
        const renderer = new BatchedRenderer('played', scene);
        renderer.addSystem(system);
        system.play();
        const batch = renderer.batches[0];
        const frame = () => {
            renderer.update(FRAME);
            scene.render();
        };
        for (let i = 0; i < 10; i++) frame();
        listed.mockClear();
        return {batch, frame, material: batch.mesh.material as ShaderMaterial};
    }

    /** What the program drawn with was compiled for. */
    function definesOf(batch: VFXBatch): string {
        return batch.mesh.subMeshes[0].effect!.defines;
    }

    function drawnIn(batch: VFXBatch, frame: () => void): boolean {
        let drawn = false;
        const observer = batch.mesh.material!.onBindObservable.add(() => {
            drawn = true;
        });
        frame();
        observer.remove();
        return drawn;
    }

    it.each(MODES)('has its defines listed once, not at every draw of a %s', (_name, mode) => {
        const {batch, frame} = mount(mode);
        expect(drawnIn(batch, frame)).toBe(true);
        for (let i = 0; i < 5; i++) frame();
        expect(listed.mock.calls.length).toBe(0);
    });

    it('follows the image processing of the scene', () => {
        const {batch, frame} = mount();
        const config = scene.imageProcessingConfiguration;
        config.toneMappingEnabled = true;
        config.toneMappingType = ImageProcessingConfiguration.TONEMAPPING_ACES;
        frame();
        expect(definesOf(batch)).toContain('TONEMAPPING');
        config.toneMappingEnabled = false;
        frame();
        expect(definesOf(batch)).not.toMatch(/#define TONEMAPPING [1-9]/);
    });

    it('follows a define set on it, its logarithmic depth and a camera of several views', () => {
        const {batch, frame, material} = mount();
        material.setDefine('MINE', true);
        frame();
        expect(definesOf(batch)).toContain('#define MINE');

        engine.getCaps().fragmentDepthSupported = true;
        material.useLogarithmicDepth = true;
        frame();
        expect(definesOf(batch)).toContain('#define LOGARITHMICDEPTH');

        engine.getCaps().multiview = true;
        const views = new RenderTargetTexture('views', 16, scene);
        views.getViewCount = () => 2;
        scene.activeCamera!.outputRenderTarget = views;
        expect(material.isReady(batch.mesh, false, batch.mesh.subMeshes[0])).toBe(true);
        expect(definesOf(batch)).toContain('#define MULTIVIEW');
    });

    it('follows what changed while the materials of the scene were frozen', () => {
        const {batch, frame} = mount();
        scene.freezeMaterials();
        frame();
        scene.imageProcessingConfiguration.toneMappingEnabled = true;
        frame();
        scene.unfreezeMaterials();
        frame();
        expect(definesOf(batch)).toMatch(/#define TONEMAPPING [1-9]/);
    });

    it('is not ready while a texture set on it loads', () => {
        const {batch, frame, material} = mount();
        const loading = new Texture(null, scene);
        const ready = jest.spyOn(loading, 'isReady').mockReturnValue(false);
        material.setTexture('later', loading);
        expect(drawnIn(batch, frame)).toBe(false);
        ready.mockReturnValue(true);
        expect(drawnIn(batch, frame)).toBe(true);
        ready.mockReturnValue(false);
        material.removeTexture('later');
        expect(drawnIn(batch, frame)).toBe(true);
    });

    it('is not ready while its program is compiled again, as after a lost context', () => {
        const {batch, frame} = mount();
        const compiling = jest.spyOn(batch.mesh.subMeshes[0].effect!, 'isReady').mockReturnValue(false);
        expect(drawnIn(batch, frame)).toBe(false);
        compiling.mockRestore();
        expect(drawnIn(batch, frame)).toBe(true);
    });
});
