import {VertexBuffer} from '@babylonjs/core/Buffers/buffer';
import type {DrawWrapper} from '@babylonjs/core/Materials/drawWrapper';
import type {Effect} from '@babylonjs/core/Materials/effect';
import {ShaderMaterial} from '@babylonjs/core/Materials/shaderMaterial';
import type {BaseTexture} from '@babylonjs/core/Materials/Textures/baseTexture';
import type {AbstractMesh} from '@babylonjs/core/Meshes/abstractMesh';
import type {SubMesh} from '@babylonjs/core/Meshes/subMesh';

/** What a program was made for, of all that can change while its material lives. */
interface MadeFor {
    effect: Effect;
    defines: readonly string[];
    /** See {@link BatchMaterial.drawnWith}. */
    drawnWith: number;
}

const MULTIVIEW = 1;
const LOGARITHMIC_DEPTH = 2;
const VERTEX_COLOR = 4;
const INSTANCES = 8;

/**
 * The material of a batch. Before each draw Babylon's ShaderMaterial lists its defines anew and joins
 * them into a string, to find that the program is the one it has: work and garbage for every batch on
 * screen, every frame. This one compares what the program depends on, and lets Babylon list the defines
 * when something in it has changed.
 * @internal
 */
export class BatchMaterial extends ShaderMaterial {
    /** By draw wrapper: each sub mesh has one in each render pass, with a program of its own. */
    private readonly madeFor = new WeakMap<DrawWrapper, MadeFor>();
    private readonly textureOf = new Map<string, BaseTexture>();
    private readonly textures: BaseTexture[] = [];

    override isReady(mesh?: AbstractMesh, useInstances?: boolean, subMesh?: SubMesh): boolean {
        if (this.isFrozen) {
            // Babylon says at once that it is ready, whatever has changed since it was frozen.
            return super.isReady(mesh, useInstances, subMesh);
        }
        const wrapper = subMesh?._drawWrapper ?? this._drawWrapper;
        const defines = this.options.defines as readonly string[];
        const drawnWith = this.drawnWith(mesh, useInstances);
        const made = this.madeFor.get(wrapper);
        if (
            made?.effect.isReady() &&
            made.effect === wrapper.effect &&
            made.drawnWith === drawnWith &&
            sameItems(made.defines, defines)
        ) {
            return this.texturesReady();
        }
        const ready = super.isReady(mesh, useInstances, subMesh);
        if (ready && wrapper.effect) {
            this.madeFor.set(wrapper, {effect: wrapper.effect, defines: defines.slice(), drawnWith});
        }
        return ready;
    }

    override setTexture(name: string, texture: BaseTexture): ShaderMaterial {
        this.textureOf.set(name, texture);
        this.listTextures();
        return super.setTexture(name, texture);
    }

    override removeTexture(name: string): void {
        this.textureOf.delete(name);
        this.listTextures();
        super.removeTexture(name);
    }

    private listTextures(): void {
        this.textures.length = 0;
        this.textures.push(...this.textureOf.values());
    }

    private texturesReady(): boolean {
        for (const texture of this.textures) {
            if (!texture.isReady()) {
                return false;
            }
        }
        return true;
    }

    /** The defines Babylon adds to the material's own, by the camera and the mesh: a bit for each. */
    private drawnWith(mesh: AbstractMesh | undefined, useInstances: boolean | undefined): number {
        let bits = 0;
        const output = this.getScene().activeCamera?.outputRenderTarget;
        if (output && output.getViewCount() > 1) {
            bits |= MULTIVIEW;
        }
        if (this.useLogarithmicDepth) {
            bits |= LOGARITHMIC_DEPTH;
        }
        if (mesh?.isVerticesDataPresent(VertexBuffer.ColorKind)) {
            bits |= VERTEX_COLOR;
        }
        if (useInstances) {
            bits |= INSTANCES;
        }
        return bits;
    }
}

function sameItems(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every((item, i) => item === b[i]);
}
