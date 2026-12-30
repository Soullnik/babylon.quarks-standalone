import type {Vector3} from '@babylonjs/core/Maths/math.vector';
import type {SubMesh} from '@babylonjs/core/Meshes/subMesh';
import type {Observer} from '@babylonjs/core/Misc/observable';
import type {SmartArray} from '@babylonjs/core/Misc/smartArray';
import type {Scene} from '@babylonjs/core/scene';
import {isDrawMesh, keepsLists} from './frozenScene';

/** A rendering group's list of its transparent draws; private in Babylon. */
interface TransparentDraws {
    _transparentSubMeshes?: SmartArray<SubMesh>;
}

/**
 * The scene's own transparent meshes in view, water and glass, for a renderer that sorts its systems
 * among them (see `BatchedRenderer.sortWithSceneMeshes`). They are taken from the lists Babylon fills
 * for each camera, right after it filled them for the first, the one the systems are sorted from. The
 * lists do not hold until the next frame: the next camera fills them anew, and Babylon empties them
 * whenever a mesh is disposed. So a mesh that comes into view is in here a frame later.
 *
 * What is kept are the sub meshes alone; where they are and what they are sorted by is read as it is
 * by then.
 * @internal
 */
export class SceneMeshes {
    /** How many renderers of the scene sort among them. */
    users = 0;
    private readonly subMeshes: SubMesh[] = [];
    /** The frame they were taken in. */
    private frame = -1;
    private readonly observer: Observer<Scene>;

    constructor(private readonly scene: Scene) {
        // Not raised while the active meshes are frozen: the lists stay as they are then, and so does
        // what was taken from them.
        this.observer = scene.onAfterActiveMeshesEvaluationObservable.add(() => {
            const camera = scene.activeCamera;
            const first = scene.activeCameras?.[0];
            // With one camera it is that one, or an eye of it.
            if (!first || camera === first || camera?.rigParent === first) {
                this.take();
            }
        });
        // What the last frame drew, which is all there is of a scene that is frozen already.
        this.take();
    }

    /** Takes in the lists as they are, together with those of the camera's other eye in this frame. */
    private take(): void {
        const {scene, subMeshes} = this;
        const frame = scene.getFrameId();
        const before = frame === this.frame ? subMeshes.length : 0;
        this.frame = frame;
        let count = before;
        const groups = scene.renderingManager.renderingGroups as unknown as ArrayLike<TransparentDraws | undefined>;
        for (let g = 0; g < groups.length; g++) {
            const list = groups[g]?._transparentSubMeshes;
            for (let i = 0; i < (list?.length ?? 0); i++) {
                const subMesh = list!.data[i];
                if (!isDrawMesh(subMesh.getMesh()) && (before === 0 || !subMeshes.includes(subMesh))) {
                    subMeshes[count++] = subMesh;
                }
            }
        }
        // None that is out of view, or gone, is held on to.
        subMeshes.length = count;
    }

    /** How many there are to ask for with {@link at}. */
    get length(): number {
        return this.subMeshes.length;
    }

    /**
     * The `index`th sub mesh, where it is now; null when it is no longer drawn. The scene brings world
     * matrices up to date only as it renders, after the systems are sorted.
     */
    at(index: number): SubMesh | null {
        const subMesh = this.subMeshes[index];
        const mesh = subMesh.getMesh();
        // A level of detail is drawn, and moved, for the mesh it is a level of.
        const shown = mesh._masterMesh ?? mesh;
        if (mesh.isDisposed()) {
            return null;
        }
        // A scene that keeps its lists draws what is hidden since, and a mesh with instances is drawn
        // for them, hidden or not.
        if (
            !keepsLists(this.scene) &&
            !shown.hasInstances &&
            !(shown.isVisible && shown.visibility > 0 && shown.isEnabled())
        ) {
            return null;
        }
        if (shown['_isDirty'] || !shown.isSynchronized()) {
            // Forced, as Babylon takes the matrix of the last render for current until the next.
            shown.computeWorldMatrix(true);
        }
        return subMesh;
    }

    dispose(): void {
        this.observer.remove();
    }
}

/** The distance Babylon sorts `subMesh` by, as seen from `eye`. @internal */
export function distanceTo(subMesh: SubMesh, eye: Vector3): number {
    const {centerWorld} = subMesh.getBoundingInfo().boundingSphere;
    const dx = centerWorld.x - eye.x;
    const dy = centerWorld.y - eye.y;
    const dz = centerWorld.z - eye.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
}
