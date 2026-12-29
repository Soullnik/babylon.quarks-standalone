import type {Mesh} from '@babylonjs/core/Meshes/mesh';
import type {SubMesh} from '@babylonjs/core/Meshes/subMesh';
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

/**
 * Keeps `mesh`, new, out of the freeze of its scene: in whatever list it is, it draws what it holds
 * at each draw, and nothing while it is hidden, its sub mesh is empty or the camera has no layer of
 * it.
 * @internal
 */
export function neverFreeze(mesh: Mesh): void {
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
    if (!keepsLists(scene) || isListed(mesh, subMesh)) {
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
 * Disposes `mesh` of a batch, taking it out of the lists of its scene. Babylon empties them for
 * every mesh that goes, and in a frozen scene fills them for good with what is in view just then:
 * the rest of the level would be gone.
 * @internal
 */
export function disposeDrawMesh(mesh: Mesh): void {
    const scene = mesh.getScene();
    if (scene.renderingManager.maintainStateBetweenFrames) {
        // Filled with what is in view, and added to as more comes into it. Babylon also takes every
        // mesh for one not listed yet, so lists that were kept would have each of them twice.
        mesh.dispose();
        return;
    }
    const lists = listsOf(mesh);
    for (const kind of LISTS) {
        remove(lists?.[kind], (subMesh) => subMesh.getMesh() === mesh);
    }
    for (const viewer of [scene, ...scene.cameras]) {
        remove(viewer.getActiveMeshes(), (active) => active === mesh);
    }
    // Set by itself: the public `blockfreeActiveMeshesAndRenderingGroups` empties the lists too.
    const holder = scene as unknown as {_preventFreeActiveMeshesAndRenderingGroups: boolean};
    const held = holder._preventFreeActiveMeshesAndRenderingGroups;
    holder._preventFreeActiveMeshesAndRenderingGroups = true;
    try {
        mesh.dispose();
    } finally {
        holder._preventFreeActiveMeshesAndRenderingGroups = held;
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

/** Whether `scene` draws lists it filled in an earlier frame. */
function keepsLists(scene: Scene): boolean {
    return scene._activeMeshesFrozen || scene.renderingManager.maintainStateBetweenFrames;
}

/**
 * Whether the camera being drawn for sees the layer of `mesh`. Babylon asks that only as it fills
 * its lists, which it does each time for a render target.
 */
function isForCamera(mesh: Mesh): boolean {
    const scene = mesh.getScene();
    const camera = scene.activeCamera;
    return (
        camera === null ||
        (mesh.layerMask & camera.layerMask) !== 0 ||
        !keepsLists(scene) ||
        scene._isInIntermediateRendering()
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
