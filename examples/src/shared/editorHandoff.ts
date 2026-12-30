import {Texture} from '@babylonjs/core/Materials/Textures/texture';
import {type ParticleSystem, serializeEffect, SURFACE_LAYERS, type SurfaceLayerName} from 'babylon.quarks';
// The one module, not the editor's package: the bundler keeps most of that in the file of the editor's
// page, which starts the editor wherever it is loaded, and these pages have no place for one.
import {ensurePortableTextureUrl} from '../../../packages/babylon.quarks-editor/src/core/textureExport';
import type {DemoContext} from '../types';
import {effectRoots} from './host';

// "Open in editor", of the demo viewer and of the landing page's stage. The effect goes to the
// editor's page through IndexedDB: an effect that carries its textures and meshes with it is tens
// of megabytes of JSON, many times what session storage holds. Each effect handed over is a record
// of its own, named in the editor's address (`editor.html?effect=<id>`), so a reload opens the same
// effect again and two tabs do not get each other's.

const DATABASE = 'quarks-editor-handoff';
const STORE = 'effects';
/** Effects kept; an editor tab opened before them has nothing to reload and shows its projects. */
const KEPT = 5;

/** Runs `use` in a transaction of its own; resolves to its result once the transaction is done. */
function transact<T>(mode: IDBTransactionMode, use: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        const open = indexedDB.open(DATABASE, 1);
        open.onupgradeneeded = () => open.result.createObjectStore(STORE, {autoIncrement: true});
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const db = open.result;
            try {
                const transaction = db.transaction(STORE, mode);
                const request = use(transaction.objectStore(STORE));
                transaction.oncomplete = () => {
                    db.close();
                    resolve(request.result);
                };
                transaction.onabort = () => {
                    db.close();
                    reject(transaction.error ?? new Error('The browser stored nothing'));
                };
            } catch (error) {
                db.close();
                reject(error);
            }
        };
    });
}

/**
 * The textures `system` draws with: its map and those of its surface layers (a ramp, a mask, a noise),
 * and the same of its trails.
 */
function texturesOf(system: ParticleSystem): Texture[] {
    const textures: unknown[] = [];
    for (const drawn of [system, system.trails]) {
        textures.push(drawn?.texture);
        for (const layer of SURFACE_LAYERS) {
            const value = drawn?.[layer.name as SurfaceLayerName] as Record<string, unknown> | undefined;
            for (const [name, field] of Object.entries(layer.fields)) {
                if (field.kind === 'texture') textures.push(value?.[name]);
            }
        }
    }
    return textures.filter((texture) => texture instanceof Texture);
}

/** Leaves for the editor's page with the effect `ctx` runs, every root of it, under `name`. */
export async function openInEditor(ctx: DemoContext, name: string): Promise<void> {
    // Some demos draw a texture in code or take one straight off a loaded GLB's material: neither
    // has a url the editor's page could load, so its pixels go along as a data URI.
    for (const texture of new Set(ctx.systems.flatMap(texturesOf))) {
        await ensurePortableTextureUrl(texture);
    }
    // The images are named as this page loads them, not as the effect's file does from its folder: the
    // editor's page stands beside this one.
    const roots = effectRoots(ctx);
    const effect = serializeEffect(roots.length === 1 ? roots[0] : roots, {name, imageUrl: ({url}) => url});
    const json = JSON.stringify(effect);
    const id = await transact('readwrite', (store) => {
        const added = store.add(json);
        added.onsuccess = () => store.delete(IDBKeyRange.upperBound(Number(added.result) - KEPT));
        return added;
    });
    window.location.href = `./editor.html?effect=${id}`;
}

/** The effect handed over as `id`, or undefined when there is none: it is no longer kept, or never was. */
export async function handedOverEffect(id: string): Promise<unknown> {
    const key = Number(id);
    if (!Number.isInteger(key)) {
        return undefined;
    }
    const json: unknown = await transact('readonly', (store) => store.get(key));
    return typeof json === 'string' ? JSON.parse(json) : undefined;
}
