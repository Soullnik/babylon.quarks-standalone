import type {Mesh} from '@babylonjs/core/Meshes/mesh';
import type {SubMesh} from '@babylonjs/core/Meshes/subMesh';
import type {SmartArray} from '@babylonjs/core/Misc/smartArray';

// Effects in a scene that froze its active meshes.
//
// After `Scene.freezeActiveMeshes` Babylon draws the lists it filled at that moment, and each mesh
// in them as it was then, with its instances and programs, shown or hidden since. The Aggressive
// performance priority keeps its lists as well, only adding to them, and freezes each mesh at its
// first draw. That suits what stands still. An effect starts and ends, outgrows its buffers, and is
// drawn in more pieces or fewer as others move between its systems. So the meshes of a batch are
// never frozen, draw only what the batch shows now, and join the lists by themselves. A frame graph
// fills lists of its own, which are left as they are.

/** Where a rendering group lists its draws, by kind, the kinds of a batch first. */
const LISTS = ['_transparentSubMeshes', '_opaqueSubMeshes', '_alphaTestSubMeshes', '_depthOnlySubMeshes'] as const;

/** The lists of a rendering group; private in Babylon but for the first. */
type DrawLists = Partial<Record<(typeof LISTS)[number], SmartArray<SubMesh>>>;

/**
 * Keeps `mesh`, new, out of the freeze of its scene: in whatever list it is, it draws what it holds
 * at each draw, and nothing while it is hidden or its sub mesh is empty.
 * @internal
 */
export function neverFreeze(mesh: Mesh): void {
    mesh._freeze = () => {};
    const render = mesh.render;
    mesh.render = (subMesh, enableAlphaMode, replacement) =>
        mesh.isVisible && mesh.isEnabled() && subMesh.indexCount > 0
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
    const frozen = scene._activeMeshesFrozen;
    const manager = scene.renderingManager;
    if ((!frozen && !manager.maintainStateBetweenFrames) || isListed(mesh, subMesh)) {
        return;
    }
    // Set in an earlier frame, before the lists were kept, it would keep the draw out of them.
    subMesh._wasDispatched = false;
    const active = scene.getActiveMeshes();
    if (!frozen || active.length === 0) {
        // Babylon looks for active meshes in this frame: under the Aggressive priority as in every
        // other, and in a frozen scene until it finds one, again once any mesh is disposed.
        return;
    }
    const camera = scene.activeCamera;
    if (camera === null || (mesh.layerMask & camera.layerMask) === 0) {
        return;
    }
    if (!active.contains(mesh)) {
        // The meshes that a render target without a list of its own draws.
        active.push(mesh);
    }
    manager.dispatch(subMesh, mesh);
}

/**
 * Whether the scene has `subMesh` of `mesh` in its lists. Said of every draw when this Babylon
 * keeps a list elsewhere: one that joins without being found would join again each frame.
 */
function isListed(mesh: Mesh, subMesh: SubMesh): boolean {
    const groups: ArrayLike<unknown> = mesh.getScene().renderingManager.renderingGroups;
    const lists = groups[mesh.renderingGroupId] as DrawLists | undefined;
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
