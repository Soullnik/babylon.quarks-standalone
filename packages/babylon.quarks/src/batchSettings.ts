import type {BaseTexture} from '@babylonjs/core/Materials/Textures/baseTexture';
import {Color3} from '@babylonjs/core/Maths/math.color';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import type {Vector3Like} from 'quarks.core';
import type {SurfaceLayerSettings} from './surface/layerTypes';

export type {CustomDataAxis, CustomDataComponent, CustomDataPair, CustomDataStreamName} from './surface/customData';
export {SURFACE_STAGES} from './surface/fields';
export type {
    SurfaceBooleanField,
    SurfaceColorField,
    SurfaceDerivedUniform,
    SurfaceEnumField,
    SurfaceField,
    SurfaceFieldInfo,
    SurfaceHook,
    SurfaceInputField,
    SurfaceLayerDefinition,
    SurfaceNumberField,
    SurfaceShaderCode,
    SurfaceStage,
    SurfaceTextureField,
    SurfaceTextureUVField,
} from './surface/fields';
export {
    EROSION_DEFAULT_SOFTNESS,
    erosionEqual,
    GRADIENT_MAP_WEIGHTS,
    gradientMapEqual,
    mapUVEqual,
    normalizeErosion,
    normalizeGradientMap,
    normalizeMapUV,
    normalizeSurfaceLayer,
    normalizeSurfaceLayers,
    normalizeUVDistortion,
    readsUV1,
    SURFACE_LAYERS,
    surfaceLayer,
    surfaceLayerEqual,
    surfaceLayersOf,
    UV_DISTORTION_DEFAULT_STRENGTH,
    UV_DISTORTION_DEFAULT_UV,
    uvDistortionEqual,
} from './surface/layers';
export type {
    GradientMapChannel,
    ParticleErosion,
    ParticleErosionBindings,
    ParticleErosionOptions,
    ParticleGradientMap,
    ParticleGradientMapBindings,
    ParticleMask,
    ParticleMaskOptions,
    ParticleUVDistortion,
    ParticleUVDistortionBindings,
    ParticleUVDistortionOptions,
    SurfaceLayerName,
    SurfaceLayerOptions,
    SurfaceLayerParameters,
    SurfaceLayerSettings,
    SurfaceLayerValues,
    TextureChannel,
} from './surface/layerTypes';
export {normalizeTextureUV, textureUVEqual, textureUVToJSON} from './surface/textureUV';
export type {TextureUV, TextureUVBindings, UVChannel} from './surface/textureUV';

// The settings a batch's systems share and the helpers that normalise and compare them. They live
// apart from VFXBatch so the batch key (batchKey.ts) can read them without importing the batch.

/**
 * The order a system's particles are drawn in (Unity's Sort Mode). Alpha
 * blended particles cover what was drawn before them, so the order shows.
 *
 * - `'none'`: as they are. Right for additive blending.
 * - `'distance'`: farthest from the camera first, so nearer particles cover
 *   farther ones. The order is computed once a frame, from the first of the
 *   scene's active cameras (`scene.activeCameras[0]`, else `activeCamera`);
 *   other cameras, a second viewport or a render target, draw the same order.
 * - `'oldestInFront'` / `'youngestInFront'`: by age.
 *
 * The order is the same whether the system is simulated on the CPU or on the GPU
 * (see {@link ParticleSystem.simulationTarget}). Particles at the same distance,
 * or of the same age as those of one burst are, have no promised order among
 * themselves.
 *
 * As in Unity, each system's particles are sorted among themselves, after each
 * fill; the transparent systems are drawn back to front by the centre of their
 * bounds (see {@link VFXBatchSettings.sortingFudge}). Trails are not sorted.
 */
export type SortMode = 'none' | 'distance' | 'oldestInFront' | 'youngestInFront';

/**
 * Which faces of a mesh particle are drawn (Unity's Render Face, Unreal's Two Sided): `'both'`
 * (the default), `'front'` (back faces culled, the usual choice for a closed mesh) or `'back'`
 * (front faces culled, to see the inside of a dome or a shell). Front faces are the ones a Babylon
 * mesh shows with back-face culling on, the outside of a box or sphere. It applies to the Mesh
 * render mode only: billboards, stretched billboards, beams and trails are flat sheets whose
 * winding follows the camera or the particle's path, so they always draw both faces.
 *
 * The culling is set once for the whole batch. A mesh particle mirrored by a negative size on an
 * odd number of axes turns its winding inside out, so `'front'` then shows its inside and
 * `'back'` its outside.
 */
export type RenderFace = 'both' | 'front' | 'back';

/**
 * Which axes a mesh particle's rotation is measured in, and which a billboard's quad is laid
 * along (Unity's renderer Render Alignment). A mesh is first laid along these axes, then turned
 * by the particle's own 3D rotation inside them.
 *
 * - `'simulation'` (the default): the axes of the space the system simulates in, as quarks has
 *   always drawn meshes. A local-space system's meshes turn with the emitter, as Unity's Local
 *   alignment does. A world-space system's meshes are measured in the world axes with the
 *   emitter's rotation at their birth applied, so each keeps the turn it was born with.
 *   Billboards face the camera, as for `'view'`.
 * - `'view'`: the camera's axes (Unity's View, its default): the mesh's x runs to the right of
 *   the screen, its y up and its z along the view direction, away from the camera (towards it in
 *   a right-handed scene, whose cameras look down −z). A flat quad in the mesh's XY plane then
 *   faces the camera however the camera turns. Computed in the vertex shader from the view matrix
 *   the batch is drawn with, so each camera, viewport or render target sees the meshes turned
 *   towards itself. Billboards face the camera, as they always have.
 * - `'world'`: the world axes (Unity's World), whatever the emitter's rotation and space.
 * - `'local'`: the emitter's axes of the moment (Unity's Local), so the meshes turn with the
 *   emitter even when the system simulates in world space.
 *
 * Only the rotation follows the alignment: positions and sizes stay in the simulation space. The
 * start rotation and the rotation behaviors are measured in the alignment's axes, and
 * {@link ParticleSystem.alignToDirection} points the mesh's +Z along the particle's travel in
 * them; for `'view'` the travel is taken in the emitter's axes, since the camera is not known at
 * birth.
 *
 * A `'world'` or `'local'` billboard no longer faces the camera: its quad lies in the XY plane of
 * the alignment's axes, its x along their X and its y along their Y, so that seen from their −Z
 * it reads as a camera-facing billboard reads on screen (measured in Unity 6 with
 * `ParticleSystemRenderer.BakeMesh`). The particle's rotation spins it about their Z, its size
 * (with the emitter's scale, as for any billboard) stretches it along x and y, and the
 * {@link ParticleSystem.pivot} moves it along their X, Y and Z. Seen from behind, the quad is
 * mirrored, as in Unity. Unity scales a `'local'` quad by the emitter's scale along the world
 * axes rather than its own, which differs only for an emitter scaled unevenly and turned.
 *
 * It applies to the Mesh and BillBoard render modes. Stretched, horizontal and vertical
 * billboards ignore it, as in Unity, and beams and trails follow the particle's path. Unity's
 * Facing (towards the camera's position rather than its plane) and Velocity (along the particle's
 * velocity) are not supported yet; `'view'` is the nearest to Facing.
 */
export type RenderAlignment = 'simulation' | 'view' | 'world' | 'local';

/**
 * Unity's Length Scale, and the `lengthFactor` a stretched billboard uses when the setting is left
 * out. The constructor, the draw, the culling bounds and the editor all read this value.
 */
export const STRETCHED_LENGTH_FACTOR = 2;

/** How a system draws its particles (Unity's Render Mode), see {@link ParticleSystem.renderMode}. */
export enum RenderMode {
    /** A quad facing the camera (Unity's Billboard). The default. */
    BillBoard = 0,
    /**
     * A quad facing the camera and stretched along the particle's velocity (Unity's Stretched
     * Billboard), by `speedFactor` and `lengthFactor` in the system's `rendererEmitterSettings`.
     */
    StretchedBillBoard = 1,
    /** The system's mesh, one instance per particle (Unity's Mesh), see {@link ParticleSystem.instancingGeometry}. */
    Mesh = 2,
    /**
     * A ribbon drawn through the particle's past positions (Unity's Trails module, Niagara's
     * ribbon), facing the camera; its settings are `TrailSettings` in `rendererEmitterSettings`.
     */
    Trail = 3,
    /** A quad lying flat in the world's XZ plane, facing up (Unity's Horizontal Billboard). */
    HorizontalBillBoard = 4,
    /** A quad standing upright and turning only about the world's Y axis to face the camera (Unity's Vertical Billboard). */
    VerticalBillBoard = 5,
    /**
     * A quad laid from each particle to the system's {@link ParticleSystem.beamEnd}
     * and turned about its length to face the camera (a line renderer): U runs
     * from the particle (0) to the end (1), V across, the particle's size is
     * the width. Lightning, tethers, lasers.
     */
    Beam = 6,
}

/**
 * How mesh particles are lit.
 *
 * - `'fixed'` (default): one directional light plus ambient, the same for every
 *   mesh batch of a renderer, set with {@link BatchedRenderer.setMeshLighting}.
 * - `'unlit'`: no lighting term — the texture times the particle colour, for
 *   emissive meshes (fire, energy, glowing blades).
 * - `'scene'`: follows the scene's first enabled `DirectionalLight` or
 *   `HemisphericLight` every frame, falling back to the fixed light when there
 *   is none.
 *
 * Only mesh particles are lit; other render modes ignore it.
 */
export type MeshLighting = 'unlit' | 'fixed' | 'scene';

/** The light {@link MeshLighting} `'fixed'` mesh particles are lit by. */
export interface MeshLightingSettings {
    /** Direction the light travels in, world space. Default `(0.4, -1, 0.6)`. */
    direction: BVector3;
    /** Light colour, intensity folded in. Default white. */
    color: Color3;
    /** Light every face gets regardless of its direction. Default `(0.35, 0.35, 0.35)`. */
    ambient: Color3;
}

/** The light mesh particles have always been lit by. */
export function defaultMeshLighting(): MeshLightingSettings {
    return {
        direction: new BVector3(0.4, -1, 0.6),
        color: new Color3(1, 1, 1),
        ambient: new Color3(0.35, 0.35, 0.35),
    };
}

/**
 * A rim (Fresnel) term on mesh particles: a colour that grows where the surface
 * turns away from the camera, `pow(1 - |N·V|, power) * strength`. Unset: no rim.
 * Only mesh particles draw it.
 */
export interface MeshRim {
    /** Edge colour, in gamma space like the particle colours (see `shaders/chunks/colorSpace.ts`). Default `[1, 1, 1]`. */
    color: [number, number, number];
    /** Falloff exponent; higher keeps the rim to a thinner edge. Default 2. */
    power: number;
    /** How much of the rim is applied, usually 0…1. Default 1. */
    strength: number;
    /**
     * `'add'` (default) adds the colour, for a glowing edge; `'mix'` blends the
     * surface toward it, for an outline (a dark ink line with a dark colour);
     * `'fade'` leaves the colour and fades the faces turned to the camera by
     * `strength` instead, alpha times `1 - strength * (1 - edge)`: a wall of
     * light that reads thick along its silhouette and thin across its face.
     */
    mode: 'add' | 'mix' | 'fade';
}

/**
 * A complete rim from a partial one, every field defaulted and kept in range,
 * or undefined when `rim` is unset.
 */
export function normalizeMeshRim(rim: Partial<MeshRim> | null | undefined): MeshRim | undefined {
    if (!rim || typeof rim !== 'object') {
        return undefined;
    }
    const color = Array.isArray(rim.color) ? rim.color : [1, 1, 1];
    const channel = (value: unknown, fallback: number) =>
        typeof value === 'number' && Number.isFinite(value) ? value : fallback;
    return {
        color: [channel(color[0], 1), channel(color[1], 1), channel(color[2], 1)],
        power: Math.max(0.01, channel(rim.power, 2)),
        strength: Math.max(0, channel(rim.strength, 1)),
        mode: rim.mode === 'mix' || rim.mode === 'fade' ? rim.mode : 'add',
    };
}

/** True when both describe the same rim (or both none). */
export function meshRimEqual(a: MeshRim | undefined, b: MeshRim | undefined): boolean {
    if (a === b) {
        return true;
    }
    if (!a || !b) {
        return false;
    }
    return (
        a.mode === b.mode &&
        a.power === b.power &&
        a.strength === b.strength &&
        a.color[0] === b.color[0] &&
        a.color[1] === b.color[1] &&
        a.color[2] === b.color[2]
    );
}

/**
 * A batch's copy of the {@link VFXBatchSettings} its systems share: every optional field
 * defaulted, and every field the batch's render mode ignores at its default (an opaque batch's
 * `materialBlendMode` reads `ALPHA_DISABLE`, a billboard batch's `rim` is unset). The renderer
 * adds a system to the batch whose settings match its own.
 */
export interface StoredBatchSettings extends SurfaceLayerSettings {
    /** See {@link VFXBatchSettings.instancingGeometry}. */
    instancingGeometry: Float32Array;
    /** See {@link VFXBatchSettings.instancingIndices}. */
    instancingIndices: Uint32Array | Uint16Array;
    /** See {@link VFXBatchSettings.instancingUVs}. */
    instancingUVs?: Float32Array;
    /** The mesh's second UV set, see {@link UVChannel}. */
    instancingUVs2?: Float32Array;
    /** See {@link VFXBatchSettings.instancingNormals}. */
    instancingNormals?: Float32Array;
    /** See {@link VFXBatchSettings.instancingColors}. */
    instancingColors?: Float32Array;
    /** See {@link VFXBatchSettings.renderMode}. */
    renderMode: RenderMode;
    /** See {@link VFXBatchSettings.renderOrder}. */
    renderOrder: number;
    /** See {@link VFXBatchSettings.uTileCount}. */
    uTileCount: number;
    /** See {@link VFXBatchSettings.vTileCount}. */
    vTileCount: number;
    /** See {@link VFXBatchSettings.blendTiles}. */
    blendTiles: boolean;
    /** See {@link VFXBatchSettings.softParticles}. */
    softParticles: boolean;
    /** See {@link VFXBatchSettings.premultipliedMap}; false without a texture. */
    premultipliedMap: boolean;
    /** See {@link VFXBatchSettings.particleColor}. */
    particleColor: boolean;
    /** See {@link VFXBatchSettings.materialColor}. */
    materialColor: readonly [number, number, number, number];
    /** See {@link VFXBatchSettings.materialColorScale}. */
    materialColorScale: number;
    /** See {@link VFXBatchSettings.sortingFudge}. */
    sortingFudge: number;
    /** See {@link VFXBatchSettings.softNearFade}. */
    softNearFade: number;
    /** See {@link VFXBatchSettings.softFarFade}. */
    softFarFade: number;
    /** See {@link VFXBatchSettings.materialBlendMode}. */
    materialBlendMode: number;
    /** See {@link VFXBatchSettings.materialTransparent}. */
    materialTransparent: boolean;
    /** See {@link VFXBatchSettings.materialDepthTest}. */
    materialDepthTest: boolean;
    /** See {@link VFXBatchSettings.materialDepthWrite}. */
    materialDepthWrite: boolean;
    /** See {@link VFXBatchSettings.materialAlphaTest}. */
    materialAlphaTest: number;
    /** See {@link VFXBatchSettings.texture}. */
    texture: BaseTexture | null;
    /** See {@link VFXBatchSettings.reflectionTexture}. */
    reflectionTexture: BaseTexture | null;
    /** See {@link VFXBatchSettings.reflectionLevel}. */
    reflectionLevel: number;
    /** See {@link VFXBatchSettings.reflectionAtlas}. */
    reflectionAtlas: BaseTexture | null;
    /** See {@link VFXBatchSettings.layerMask}. */
    layerMask: number;
    /** Babylon rendering group the batch mesh draws in, see {@link VFXBatchSettings.renderingGroupId}. */
    renderingGroupId: number;
    /** Whether the scene's fog is applied, see {@link VFXBatchSettings.applyFog}. */
    applyFog: boolean;
    /** Whether the scene's image processing is applied, see {@link VFXBatchSettings.applyImageProcessing}. */
    applyImageProcessing: boolean;
    /** Billboard pivot in particle-size units, see {@link VFXBatchSettings.pivot}. */
    pivot?: Vector3Like;
    /** Draw order within each system, see {@link SortMode}. */
    sortMode: SortMode;
    /** Which faces a mesh particle draws, see {@link RenderFace}; `'both'` outside the Mesh render mode. */
    renderFace: RenderFace;
    /**
     * The axes a mesh particle's rotation is measured in and a billboard's quad is laid along, see
     * {@link RenderAlignment}. `'simulation'` outside the Mesh render mode and for camera-facing
     * billboards (`'view'` included).
     */
    renderAlignment: RenderAlignment;
    /** Smallest size a particle may have on screen, see {@link VFXBatchSettings.minParticleSize}. */
    minParticleSize: number;
    /** Largest size a particle may have on screen, see {@link VFXBatchSettings.maxParticleSize}. */
    maxParticleSize: number;
    /** Mesh particle lighting, see {@link VFXBatchSettings.lighting}. */
    lighting?: MeshLighting;
    /** Mesh particle rim, see {@link VFXBatchSettings.rim}. */
    rim?: MeshRim;
}
