import type {RenderTargetTexture} from '@babylonjs/core/Materials/Textures/renderTargetTexture';
import type {Mesh} from '@babylonjs/core/Meshes/mesh';
import {SubMesh} from '@babylonjs/core/Meshes/subMesh';
import type {SmartArray} from '@babylonjs/core/Misc/smartArray';
import type {Scene} from '@babylonjs/core/scene';

// Effects in a scene that froze its active meshes.
//
// After `Scene.freezeActiveMeshes` Babylon draws the lists it filled at that moment for every
// camera, and each mesh in them as it was then, with its instances and programs, shown or hidden
// since. The Aggressive performance priority keeps its lists as well, only adding to them, and
// freezes each mesh at its first draw. That suits what stands still. An effect starts and ends,
// outgrows its buffers, and is drawn in more pieces or fewer as others move between its systems. So
// the meshes of a batch are never frozen, draw only what the batch shows now, and join the lists and
// leave them by themselves. A frame graph fills lists of its own, which are left as they are.

/** Where a rendering group lists its draws, by kind, the kinds of a batch first. */
const LISTS = ['_transparentSubMeshes', '_opaqueSubMeshes', '_alphaTestSubMeshes', '_depthOnlySubMeshes'] as const;

/** The lists of a rendering group; private in Babylon but for the first. */
type DrawLists = Partial<Record<(typeof LISTS)[number], SmartArray<SubMesh>>>;

/** The meshes that batches draw, which see to it that they are listed. */
const drawMeshes = new WeakSet<object>();

/**
 * Keeps `mesh`, new, out of the freeze of its scene: in whatever list it is, it draws what it holds
 * at each draw, and nothing while it is hidden, its sub mesh is empty or the camera has no layer of
 * it.
 * @internal
 */
export function neverFreeze(mesh: Mesh): void {
    drawMeshes.add(mesh);
    mesh._freeze = () => {};
    const render = mesh.render;
    mesh.render = (subMesh, enableAlphaMode, replacement) =>
        mesh.isVisible && mesh.isEnabled() && subMesh.indexCount > 0 && isForCamera(mesh)
            ? render.call(mesh, subMesh, enableAlphaMode, replacement)
            : mesh;
}

/**
 * Has a scene that keeps its lists of draws draw `subMesh` of `mesh` too, unless it does already:
 * it was hidden as the lists were frozen, or not there yet. Called for each draw of a batch, each
 * frame.
 * @internal
 */
export function joinFrozenDraws(mesh: Mesh, subMesh: SubMesh): void {
    const scene = mesh.getScene();
    if (!keepsLists(scene)) {
        return;
    }
    const {isInFrustum} = SubMesh.prototype;
    if (subMesh.isInFrustum === isInFrustum) {
        // A frozen scene that kept its frustum culling asks this alone, and what has only just started
        // on the GPU is not measured yet where it is now.
        subMesh.isInFrustum = (planes) => mesh.alwaysSelectAsActiveMesh || isInFrustum.call(subMesh, planes);
    }
    if (isListed(mesh, subMesh)) {
        return;
    }
    // Set in an earlier frame, before the lists were kept, or by a render target, which has lists of
    // its own: it would keep the draw out of the scene's.
    subMesh._wasDispatched = false;
    if (scene._activeMeshesFrozen) {
        const active = scene.getActiveMeshes();
        if (active.length === 0) {
            // Babylon looks for active meshes until it finds one, again once a mesh is disposed.
            return;
        }
        if (!active.contains(mesh)) {
            // The meshes that a render target without a list of its own draws.
            active.push(mesh);
        }
    }
    scene.renderingManager.dispatch(subMesh, mesh);
}

/**
 * Lists `mesh`, hidden until now, among the active meshes of the last frame, if it would have been
 * there: a render target with no list of its own draws those before the scene looks for them again,
 * and would miss the first frame of an effect. {@link joinFrozenDraws} sees to a frozen scene.
 * @internal
 */
export function joinActiveMeshes(mesh: Mesh): void {
    const scene = mesh.getScene();
    const active = scene.getActiveMeshes();
    if (!scene._activeMeshesFrozen && !active.contains(mesh) && isActive(mesh)) {
        active.push(mesh);
    }
}

/** What Babylon asks of a mesh that is shown before it lists it as active, by the last camera drawn for. */
function isActive(mesh: Mesh): boolean {
    const scene = mesh.getScene();
    const camera = scene.activeCamera;
    // None before the first frame.
    const planes = scene.frustumPlanes as typeof scene.frustumPlanes | undefined;
    if (!camera || !planes || (mesh.layerMask & camera.layerMask) === 0) {
        return false;
    }
    if (!scene.skipFrustumClipping && !mesh.alwaysSelectAsActiveMesh && !mesh.isInFrustum(planes)) {
        return false;
    }
    // Those of an octree, or of the application.
    const {data, length} = scene.getActiveMeshCandidates();
    const index = data.indexOf(mesh);
    return index >= 0 && index < length;
}

/**
 * Disposes `mesh` of a batch, taking it out of the lists of its scene. Babylon empties them for
 * every mesh that goes. A frozen scene would fill them for good with what is in view just then, the
 * rest of the level gone; under the Aggressive priority the scene would list nothing that a texture
 * drawn before it has in a list of its own; and one that draws what is active would be blank.
 * @internal
 */
export function disposeDrawMesh(mesh: Mesh): void {
    const scene = mesh.getScene();
    const manager = scene.renderingManager;
    let listsOthers = false;
    for (const lists of manager.renderingGroups as unknown as (DrawLists | undefined)[]) {
        for (const kind of LISTS) {
            const list = lists?.[kind];
            remove(list, (subMesh) => subMesh.getMesh() === mesh);
            for (let i = 0; !listsOthers && i < (list?.length ?? 0); i++) {
                listsOthers = !drawMeshes.has(list!.data[i].getMesh());
            }
        }
    }
    for (const viewer of [scene, ...scene.cameras]) {
        remove(viewer.getActiveMeshes(), (active) => active === mesh);
    }
    for (const texture of scene.textures as RenderTargetTexture[]) {
        // None but these have one; their lists are filled each time they are drawn.
        if (texture.renderList) {
            texture.freeRenderingGroups();
        }
    }
    // Set by themselves: the public properties for them empty the lists, or have every mesh taken
    // for one that is not listed yet, which would then be there twice.
    const holder = scene as unknown as {_preventFreeActiveMeshesAndRenderingGroups: boolean};
    const keeper = manager as unknown as {_maintainStateBetweenFrames: boolean};
    const held = holder._preventFreeActiveMeshesAndRenderingGroups;
    const kept = keeper._maintainStateBetweenFrames;
    holder._preventFreeActiveMeshesAndRenderingGroups = true;
    keeper._maintainStateBetweenFrames = false;
    try {
        mesh.dispose();
    } finally {
        holder._preventFreeActiveMeshesAndRenderingGroups = held;
        keeper._maintainStateBetweenFrames = kept;
    }
    if (kept && !listsOthers) {
        // An application that frees several meshes in a row has the lists emptied before the first
        // (`blockfreeActiveMeshesAndRenderingGroups`), and each that goes has them filled again.
        manager.freeRenderingGroups();
        manager.restoreDispachedFlags();
    }
}

/** Takes what `isGone` names out of `list`. */
function remove<T>(list: SmartArray<T> | undefined, isGone: (value: T) => boolean): void {
    for (let i = (list?.length ?? 0) - 1; i >= 0; i--) {
        if (isGone(list!.data[i])) {
            list!.data.splice(i, 1);
            list!.length--;
        }
    }
}

/** Whether `mesh` is one that a batch draws with, of any renderer. @internal */
export function isDrawMesh(mesh: object): boolean {
    return drawMeshes.has(mesh);
}

/** Whether `scene` draws lists it filled in an earlier frame. @internal */
export function keepsLists(scene: Scene): boolean {
    return scene._activeMeshesFrozen || scene.renderingManager.maintainStateBetweenFrames;
}

/**
 * Whether the camera being drawn for sees the layer of `mesh`. Babylon asks that only as it fills
 * its lists, which it does each time for a texture, drawn in a pass of its own.
 */
function isForCamera(mesh: Mesh): boolean {
    const scene = mesh.getScene();
    const camera = scene.activeCamera;
    return (
        !camera ||
        (mesh.layerMask & camera.layerMask) !== 0 ||
        !keepsLists(scene) ||
        scene.getEngine().currentRenderPassId !== (camera.outputRenderTarget?.renderPassId ?? camera.renderPassId)
    );
}

/** The lists that the draws of `mesh` are in, undefined while its group has drawn nothing. */
function listsOf(mesh: Mesh): DrawLists | undefined {
    const groups: ArrayLike<unknown> = mesh.getScene().renderingManager.renderingGroups;
    return groups[mesh.renderingGroupId] as DrawLists | undefined;
}

/**
 * Whether the scene has `subMesh` of `mesh` in its lists. Said of every draw when this Babylon
 * keeps a list elsewhere: one that joins without being found would join again each frame.
 */
function isListed(mesh: Mesh, subMesh: SubMesh): boolean {
    const lists = listsOf(mesh);
    if (lists === undefined) {
        // The group has drawn nothing yet.
        return false;
    }
    for (const kind of LISTS) {
        const list = lists[kind];
        if (list === undefined || list.contains(subMesh)) {
            return true;
        }
    }
    return false;
}
