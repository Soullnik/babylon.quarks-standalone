/** @jest-environment jsdom */
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {PointerEventTypes} from '@babylonjs/core/Events/pointerEvents';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {Scene} from '@babylonjs/core/scene';
import {ConstantValue, serializeEffect, type ParticleSystem} from 'babylon.quarks';
import {setAssetDragSession} from '../src/core/assetDragSession';
import type {EffectAsset} from '../src/core/assets';
import {ASSET_DRAG_MIME} from '../src/core/assetTree';
import type {EffectBinding} from '../src/core/binding';
import {
    createEditorSession,
    normalizeAssetPath,
    type EditorSession,
    type EditorSessionOptions,
    type EditorSessionView,
    type EffectEditorHostHandle,
} from '../src/core/editorSession';
import {buildEffectTree, collectSystems} from '../src/core/effectTree';
import {createPlaybackState, markFocusFinished} from '../src/core/playback';
import type {ProjectStore, StoredAsset, StoredScene} from '../src/core/projectStore';
import {createChildSystem, removeNode} from '../src/core/systems';
import {notifyTransformChanged} from '../src/core/transformStore';
import {GalleryViewportPicker} from '../src/core/viewportPicker';
import {makeSystem} from './helpers';
import {fileAt, installFilePolyfills} from './polyfills';

installFilePolyfills();
// jsdom's Blob has no text(); asset import reads files with it.
if (!Blob.prototype.text) {
    Blob.prototype.text = function (this: Blob) {
        return new Promise<string>((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as string);
            reader.readAsText(this);
        });
    };
}

/** A view that records what the session told it. */
function recordingView() {
    const state = {
        binding: null as EffectBinding | null,
        selected: null as TransformNode | null,
        focusedRoot: null as TransformNode | null,
        entries: [] as unknown[],
        assets: [] as EffectAsset[],
        visible: [] as number[],
        solo: null as number | null,
        loading: [] as unknown[],
        sceneDirty: false,
        projectLoaded: 0,
        prefab: null as {name: string; path: string} | null,
        prefabDirty: false,
        prefabSwitch: null as {id: number; name: string} | null,
        dragHover: null as {label: string; count: number} | null,
        revealed: 0,
        refreshes: 0,
        toasts: [] as string[],
        messages: [] as Array<{title: string; text: string}>,
        handles: [] as EffectEditorHostHandle[],
        frames: [] as Array<{fps: number; counter: string}>,
    };
    const view: EditorSessionView = {
        bindingChanged: (b) => (state.binding = b),
        selectedNodeChanged: (n) => (state.selected = n),
        focusedRootChanged: (r) => (state.focusedRoot = r),
        entriesChanged: (e) => (state.entries = e),
        assetsChanged: (a) => (state.assets = a),
        visibleChanged: (v) => (state.visible = v),
        soloChanged: (s) => (state.solo = s),
        assetsLoadingChanged: (p) => state.loading.push(p),
        sceneDirtyChanged: (d) => (state.sceneDirty = d),
        projectLoaded: () => state.projectLoaded++,
        prefabChanged: (p) => (state.prefab = p),
        prefabDirtyChanged: (d) => (state.prefabDirty = d),
        prefabSwitchRequested: (a) => (state.prefabSwitch = a),
        dragHoverChanged: (h) => (state.dragHover = h),
        assetsRevealed: () => state.revealed++,
        refresh: () => state.refreshes++,
        toast: (t) => state.toasts.push(t),
        message: (title, text) => state.messages.push({title, text}),
        ready: (h) => state.handles.push(h),
        frame: (f) => state.frames.push(f),
    };
    return {state, view};
}

/** A project store in memory. */
function memoryStore(scene: StoredScene | null = null, assets: StoredAsset[] = []) {
    const saved = {scene, assets: [...assets], deleted: [] as string[]};
    const store = {
        loadAssets: jest.fn(async () => saved.assets),
        loadScene: jest.fn(async () => saved.scene),
        putAssets: jest.fn(async (_id: string, put: StoredAsset[]) => {
            for (const asset of put) {
                saved.assets = [...saved.assets.filter((a) => a.path !== asset.path), asset];
            }
        }),
        deleteAssets: jest.fn(async (_id: string, paths: string[]) => {
            saved.deleted.push(...paths);
        }),
        saveScene: jest.fn(async (_id: string, next: StoredScene) => {
            saved.scene = next;
        }),
    };
    return {store: store as unknown as ProjectStore, mocks: store, saved};
}

/** Quarks JSON of a one-system effect named `name`. */
function effectJson(name = 'Spark'): Record<string, unknown> {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const root = new TransformNode(name, scene);
    const system = makeSystem(scene);
    system.emitter.name = name;
    system.emitter.parent = root;
    const json = serializeEffect(root, {name}) as unknown as Record<string, unknown>;
    scene.dispose();
    engine.dispose();
    return json;
}

/** The last item of a list (`Array.prototype.at` is ES2022, past the test target). */
const last = <T>(items: readonly T[]): T | undefined => items[items.length - 1];

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('editor session', () => {
    let engine: NullEngine;
    let session: EditorSession | null = null;
    let renderLoop: (() => void) | null = null;
    let consoleError: jest.SpyInstance;
    let consoleWarn: jest.SpyInstance;

    beforeEach(() => {
        engine = new NullEngine();
        renderLoop = null;
        jest.spyOn(engine, 'runRenderLoop').mockImplementation((fn: () => void) => {
            renderLoop = fn;
        });
        consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
        consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        localStorage.clear();
    });
    afterEach(() => {
        session?.dispose();
        session = null;
        engine.dispose();
        consoleError.mockRestore();
        consoleWarn.mockRestore();
        setAssetDragSession(null);
    });

    function open(extra: Partial<EditorSessionOptions> = {}) {
        const recorded = recordingView();
        const playback = createPlaybackState();
        session = createEditorSession({engine, playback, view: recorded.view, ...extra});
        session.start();
        return {...recorded, playback, session};
    }

    it('starts once, disposes once, and drops a project load that finishes after dispose', async () => {
        const {store} = memoryStore({
            savedAt: 1,
            entries: [{name: 'Saved', assetPath: null, json: effectJson('Saved'), visible: true}],
        });
        const {state, session: s} = open({project: {id: 'p', name: 'Demo', store}});
        s.start();
        expect(engine.runRenderLoop).toHaveBeenCalledTimes(1);
        s.dispose();
        s.dispose();
        await flush();
        expect(s.sceneEntries).toHaveLength(0);
        expect(state.entries).toEqual([]);
        expect(state.handles).toHaveLength(0);
        expect(state.projectLoaded).toBe(0);
        session = null;
    });

    it('drops an asset import that finishes after dispose', async () => {
        const {state, session: s} = open();
        const pending = s.importAssets([fileAt('fx/Late.json', JSON.stringify(effectJson('Late')))]);
        s.dispose();
        await pending;
        expect(s.assets).toHaveLength(0);
        expect(state.assets).toEqual([]);
        session = null;
    });

    it('runs with only the view callbacks a host passes', () => {
        const ready = jest.fn();
        session = createEditorSession({engine, playback: createPlaybackState(), view: {ready}});
        session.start();
        expect(ready).toHaveBeenCalledTimes(1);
        expect(session.sceneEntries).toHaveLength(1);
    });

    it('starts with a default effect, focused, shown and handed to the host', () => {
        const {state, session: s} = open({defaultTextureUrl: 'textures/glow.png'});
        expect(s.sceneEntries).toHaveLength(1);
        expect(state.entries).toBe(s.sceneEntries);
        expect(state.visible).toEqual([s.sceneEntries[0].root.uniqueId]);
        expect(state.binding).toBe(s.binding);
        expect(state.selected).toBe(s.sceneEntries[0].root);
        expect(state.handles).toHaveLength(1);
        const handle = state.handles[0];
        expect(handle.binding).toBe(s.binding);
        expect(handle.scene).toBe(s.scene);
        expect(handle.renderer).toBe(s.renderer);
        expect(handle.history).toBe(s.history);
        expect(handle).not.toHaveProperty('importGallery');
        expect(JSON.parse(handle.exportJson()).metadata).toBeDefined();
        // In memory, nothing is ever dirty.
        expect(state.sceneDirty).toBe(true);
        expect(s.isPrefabOpen).toBe(false);
        expect(renderLoop).not.toBeNull();
    });

    it('opens the effect it is given, and adds it to Assets', () => {
        const {state, session: s} = open({effectJson: effectJson('Spark')});
        expect(s.sceneEntries).toHaveLength(1);
        expect(s.sceneEntries[0].name).toBe('Spark');
        expect(state.assets.map((a) => a.path)).toEqual(['_opened/Spark.json']);
    });

    it('refuses JSON without systems', () => {
        const {session: s} = open();
        expect(() => s.importJson({metadata: {}, object: {type: 'Group', uuid: 'x', children: []}})).toThrow(
            'No particle systems'
        );
    });

    it('replaces the scene on importJson', () => {
        const {state, session: s} = open();
        const before = s.sceneEntries[0];
        s.importJson(effectJson('Ice'));
        expect(s.sceneEntries).toHaveLength(1);
        expect(s.sceneEntries[0].name).toBe('Ice');
        expect(before.root.isDisposed()).toBe(true);
        expect(state.solo).toBeNull();
        expect(last(state.handles)!.binding.root).toBe(s.sceneEntries[0].root);
    });

    it('throws from the handle when nothing is focused', () => {
        const {state, session: s} = open();
        s.deleteEntry(s.sceneEntries[0]);
        expect(s.binding).toBeNull();
        expect(() => last(state.handles)!.binding).toThrow('No effect is focused');
        expect(() => s.makeHandle().exportJson()).toThrow('No effect is focused');
    });

    it('shows, hides and solos entries, and brings the others back when solo ends', () => {
        const {state, session: s} = open();
        s.createDefault();
        s.createDefault();
        const [a, b, c] = s.sceneEntries;
        expect(s.binding!.root).toBe(c.root);

        s.toggleVisible(b);
        expect(state.visible).toEqual([a.root.uniqueId, c.root.uniqueId]);
        s.toggleVisible(c);
        s.toggleVisible(c);
        expect(state.visible).toContain(c.root.uniqueId);

        s.toggleSolo(a);
        expect(state.solo).toBe(a.root.uniqueId);
        expect(state.visible).toEqual([a.root.uniqueId]);
        expect(s.binding!.root).toBe(a.root);
        s.toggleSolo(a);
        expect(state.solo).toBeNull();
        expect(new Set(state.visible)).toEqual(new Set([a.root.uniqueId, c.root.uniqueId]));

        // Solo of a hidden, already focused entry shows it.
        s.toggleSolo(b);
        expect(state.visible).toEqual([b.root.uniqueId]);
        s.toggleSolo(b);
        s.toggleSolo(b);
        // Deleting the solo entry ends solo first.
        s.deleteEntry(b);
        expect(state.solo).toBeNull();
        expect(s.sceneEntries).toEqual([a, c]);
        expect(s.binding!.root).toBe(c.root);
    });

    it('removes the focused effect with deleteFocused, and ignores entries it does not have', () => {
        const {session: s} = open();
        const entry = s.sceneEntries[0];
        s.deleteEntry({...entry});
        expect(s.sceneEntries).toHaveLength(1);
        expect(s.deleteFocused()).toBe(true);
        expect(s.sceneEntries).toHaveLength(0);
        expect(s.deleteFocused()).toBe(false);
    });

    it('marks the project scene dirty on every change, and clean once saved', async () => {
        const {store, mocks, saved} = memoryStore();
        const {state, session: s} = open({project: {store, id: 'p', name: 'P'}});
        await flush();
        expect(state.projectLoaded).toBe(1);
        expect(s.sceneEntries).toHaveLength(1);
        expect(state.sceneDirty).toBe(false);

        s.createDefault();
        expect(state.sceneDirty).toBe(true);
        expect(await s.saveScene()).toBe(true);
        expect(state.sceneDirty).toBe(false);
        expect(saved.scene!.entries).toHaveLength(2);
        // The first save explains what it saved; later ones only toast.
        expect(last(state.messages)!.title).toBe('Scene saved');
        notifyTransformChanged();
        expect(state.sceneDirty).toBe(true);
        expect(await s.saveScene()).toBe(true);
        expect(last(state.toasts)).toBe('Scene saved · assets unchanged');

        mocks.saveScene.mockRejectedValueOnce(new Error('disk full'));
        expect(await s.saveScene()).toBe(false);
        expect(last(state.messages)).toEqual({title: 'Save scene', text: 'disk full'});
    });

    it('does not save a scene without a project', async () => {
        const {session: s} = open();
        expect(await s.saveScene()).toBe(false);
    });

    it('reopens a saved scene with its visibility and asset links', async () => {
        const json = effectJson('Fire');
        const scene: StoredScene = {
            savedAt: 1,
            entries: [
                {name: 'Fire A', assetPath: 'fx/Fire.json', json, visible: true},
                {name: 'Fire B', assetPath: null, json, visible: false},
                {
                    name: 'Broken',
                    assetPath: null,
                    json: {metadata: {}, object: {type: 'Group', uuid: 'g'}},
                    visible: true,
                },
            ],
        };
        const {store} = memoryStore(scene, [{path: 'fx/Fire.json', name: 'Fire', json, missingFiles: ['a.png']}]);
        const {state, session: s} = open({project: {store, id: 'p', name: 'P'}});
        await flush();
        expect(s.sceneEntries.map((e) => e.name)).toEqual(['Fire A', 'Fire B']);
        expect(s.sceneEntries[0].assetId).toBe(state.assets[0].id);
        expect(s.sceneEntries[1].assetId).toBeNull();
        expect(s.sceneEntries[1].path).toBe('_created/Fire B.json');
        expect(state.visible).toEqual([s.sceneEntries[0].root.uniqueId]);
        expect(s.assets[0]).toMatchObject({path: 'fx/Fire.json', missingFiles: ['a.png']});
        expect(state.sceneDirty).toBe(false);
    });

    it('reports a project that cannot be opened', async () => {
        const {store, mocks} = memoryStore();
        mocks.loadAssets.mockRejectedValueOnce(new Error('gone'));
        const {state} = open({project: {store, id: 'p', name: 'P'}});
        await flush();
        expect(state.messages).toEqual([{title: 'Open project', text: 'gone'}]);
        expect(state.projectLoaded).toBe(1);
    });

    it('imports asset files, persists the new ones and refuses an import with nothing new', async () => {
        const {store, mocks} = memoryStore();
        const {state, session: s} = open({project: {store, id: 'p', name: 'P'}});
        await flush();
        const file = fileAt('Burst.json', JSON.stringify(effectJson('Burst')));
        await s.importAssets([file]);
        expect(state.assets.map((a) => a.path)).toEqual(['Burst.json']);
        expect(state.loading[0]).toEqual({done: 0, total: 0, loaded: 0, failed: 0});
        expect(last(state.loading)).toBeNull();
        expect(state.revealed).toBe(1);
        expect(mocks.putAssets).toHaveBeenCalledTimes(1);
        await expect(s.importAssets([file])).rejects.toThrow('already in Assets');
        await expect(s.importAssets([fileAt('empty.json', '{}')])).rejects.toThrow('No particle effects');
    });

    it('reports a failed write to the project', async () => {
        const {store, mocks} = memoryStore();
        const {state, session: s} = open({project: {store, id: 'p', name: 'P'}});
        await flush();
        mocks.putAssets.mockRejectedValueOnce(new Error('quota'));
        s.saveEntryAsAsset(s.sceneEntries[0], 'Fire/Big');
        await flush();
        expect(last(state.messages)).toEqual({title: 'Project storage', text: 'quota'});
    });

    it('saves an entry as a new asset at a free path and links the entry to it', () => {
        const {state, session: s} = open();
        const entry = s.sceneEntries[0];
        s.saveEntryAsAsset(entry, ' Fire \\ Big ');
        s.saveEntryAsAsset(entry, 'Fire/Big.json');
        s.saveEntryAsAsset(entry, '');
        expect(state.assets.map((a) => a.path)).toEqual(['Fire/Big.json', 'Fire/Big 2.json', 'Effect.json']);
        expect(entry.assetId).toBe(state.assets[2].id);
        expect(last(state.toasts)).toBe('Saved as asset “Effect”');
    });

    it('adds assets to the scene, by asset or by folder, and deletes them', async () => {
        const {store, mocks, saved} = memoryStore();
        const {state, session: s} = open({project: {store, id: 'p', name: 'P'}});
        await flush();
        s.saveEntryAsAsset(s.sceneEntries[0], 'fx/One');
        s.saveEntryAsAsset(s.sceneEntries[0], 'fx/Two');
        s.addToScene({kind: 'asset', id: state.assets[0].id});
        expect(s.sceneEntries).toHaveLength(2);
        s.addToScene({kind: 'folder', path: 'fx'});
        expect(s.sceneEntries).toHaveLength(4);
        s.deleteAssets({kind: 'asset', id: state.assets[0].id});
        await flush();
        expect(state.assets.map((a) => a.path)).toEqual(['fx/Two.json']);
        expect(mocks.deleteAssets).toHaveBeenCalledWith('p', ['fx/One.json']);
        expect(saved.deleted).toEqual(['fx/One.json']);
    });

    it('reports assets that fail to load when added', () => {
        const {state, session: s} = open();
        s.saveEntryAsAsset(s.sceneEntries[0], 'Good');
        // An asset whose JSON has no systems is skipped.
        state.assets[0].json = {metadata: {}, object: {type: 'Group', uuid: 'g', children: []}};
        s.addToScene({kind: 'asset', id: state.assets[0].id});
        expect(last(state.messages)!.title).toBe('Add to scene');
        expect(s.sceneEntries).toHaveLength(1);
    });

    it('previews and places a drag of assets from the drawer', () => {
        const {state, session: s} = open();
        s.saveEntryAsAsset(s.sceneEntries[0], 'Dragged');
        s.previewDrop(10, 10);
        expect(state.dragHover).toBeNull();
        setAssetDragSession({kind: 'folder', path: 'missing'});
        s.previewDrop(10, 10);
        expect(state.dragHover).toBeNull();
        setAssetDragSession({kind: 'asset', id: state.assets[0].id});
        s.previewDrop(10, 10);
        expect(state.dragHover).toEqual({label: 'Dragged', count: 1});
        const data = new Map<string, string>([
            [ASSET_DRAG_MIME, JSON.stringify({kind: 'asset', id: state.assets[0].id})],
        ]);
        s.placeDrop(10, 10, {getData: (type: string) => data.get(type) ?? ''} as unknown as DataTransfer);
        expect(state.dragHover).toBeNull();
        expect(s.sceneEntries).toHaveLength(2);
        // Nothing dragged: nothing placed.
        s.placeDrop(10, 10);
        expect(s.sceneEntries).toHaveLength(2);
    });

    it('edits an asset as a prefab, then restores the scene and camera', async () => {
        const {store, mocks} = memoryStore();
        const {state, session: s} = open({project: {store, id: 'p', name: 'P'}});
        await flush();
        const sceneEntry = s.sceneEntries[0];
        s.saveEntryAsAsset(sceneEntry, 'fx/Prefab');
        s.createDefault();
        s.toggleSolo(s.sceneEntries[1]);
        const asset = state.assets[0];
        const alpha = s.camera.alpha;

        s.openPrefab(asset.id);
        expect(s.isPrefabOpen).toBe(true);
        expect(state.solo).toBeNull();
        expect(state.prefab).toEqual({name: 'Prefab', path: 'fx/Prefab.json'});
        expect(s.sceneEntries).toHaveLength(1);
        expect(s.sceneEntries[0]).not.toBe(sceneEntry);
        expect(s.prefabInstanceCount()).toBe(1);
        s.openPrefab(asset.id);
        expect(s.sceneEntries).toHaveLength(1);

        // The scene's actions wait for the scene.
        s.createDefault();
        expect(last(state.toasts)).toMatch(/go back to the scene/);
        s.addToScene({kind: 'asset', id: asset.id});
        s.toggleSolo(s.sceneEntries[0]);
        s.deleteEntry(s.sceneEntries[0]);
        expect(s.deleteFocused()).toBe(false);
        expect(s.sceneEntries).toHaveLength(1);
        expect(await s.saveScene()).toBe(false);

        const sceneDirty = state.sceneDirty;
        s.binding!.apply((system) => (system.startLife = new ConstantValue(4)));
        expect(state.prefabDirty).toBe(true);
        expect(state.sceneDirty).toBe(sceneDirty);
        s.overwritePrefab();
        expect(state.prefabDirty).toBe(false);
        expect(mocks.putAssets).toHaveBeenLastCalledWith('p', [expect.objectContaining({path: 'fx/Prefab.json'})]);
        expect(JSON.stringify(state.assets[0].json)).toContain('"startLife":{"type":"ConstantValue","value":4}');

        s.binding!.markChanged();
        s.savePrefabAsNew('fx/Copy');
        expect(state.prefab).toEqual({name: 'Copy', path: 'fx/Copy.json'});
        expect(s.prefabInstanceCount()).toBe(0);

        s.camera.alpha = alpha + 1;
        s.closePrefab();
        expect(s.isPrefabOpen).toBe(false);
        expect(state.prefab).toBeNull();
        expect(s.sceneEntries).toHaveLength(2);
        expect(s.sceneEntries[0]).toBe(sceneEntry);
        expect(s.camera.alpha).toBeCloseTo(alpha);
        s.closePrefab();
    });

    it('asks before swapping a prefab with unsaved edits, and swaps in place when told to', () => {
        const {state, session: s} = open();
        s.saveEntryAsAsset(s.sceneEntries[0], 'A');
        s.saveEntryAsAsset(s.sceneEntries[0], 'B');
        const [a, b] = state.assets;
        s.openPrefab(a.id);
        s.binding!.markChanged();
        s.openPrefab(b.id);
        expect(state.prefabSwitch).toEqual({id: b.id, name: 'B'});
        expect(state.prefab!.name).toBe('A');
        s.openPrefab(b.id, true);
        expect(state.prefab!.name).toBe('B');
        expect(state.prefabDirty).toBe(false);
        expect(s.sceneEntries).toHaveLength(1);
        s.closePrefab();
        expect(s.sceneEntries).toHaveLength(1);
        // Unknown assets and assets without systems do not open.
        s.openPrefab(-5);
        state.assets[0].json = {metadata: {}, object: {type: 'Group', uuid: 'g', children: []}};
        s.openPrefab(state.assets[0].id);
        expect(last(state.messages)!.title).toBe('Open prefab');
        expect(s.isPrefabOpen).toBe(false);
    });

    it('does nothing with prefab saves outside prefab mode', () => {
        const {state, session: s} = open();
        s.overwritePrefab();
        s.savePrefabAsNew('X');
        expect(state.assets).toHaveLength(0);
        expect(s.prefabInstanceCount()).toBe(0);
    });

    it('undoes and redoes by rebuilding the entry in place, keeping the selected node and solo', () => {
        const {state, session: s} = open();
        s.createDefault();
        const first = s.sceneEntries[0];
        s.focusEntry(first, false);
        s.toggleSolo(first);
        const child = createChildSystem(s.binding!.system, {name: 'Child'});
        s.renderer.addSystem(child);
        s.binding!.markChanged();

        s.binding!.apply((system) => (system.startLife = new ConstantValue(7)));
        const before = s.sceneEntries[0].root;
        s.historyStep(false);
        const rebuilt = s.sceneEntries[0];
        expect(rebuilt.root).not.toBe(before);
        expect(rebuilt.name).toBe(first.name);
        expect(state.solo).toBe(rebuilt.root.uniqueId);
        expect(state.focusedRoot).toBe(rebuilt.root);
        expect((rebuilt.systems[0].startLife as ConstantValue).value).not.toBe(7);
        s.historyStep(true);
        expect((s.sceneEntries[0].systems[0].startLife as ConstantValue).value).toBe(7);
        // Nothing left to redo.
        const refreshes = state.refreshes;
        s.historyStep(true);
        expect(state.refreshes).toBe(refreshes + 1);
    });

    it('keeps the selected node across an undo', () => {
        let selected: TransformNode | null = null;
        // An effect as it loads from JSON, so an undo rebuilds the same tree.
        const {state, session: s} = open({getSelectedNode: () => selected, effectJson: effectJson('Spark')});
        const child = createChildSystem(s.binding!.system, {name: 'Child'});
        s.renderer.addSystem(child);
        s.binding!.markChanged();
        selected = child.emitter as TransformNode;
        s.binding!.apply((system) => (system.startLife = new ConstantValue(3)));
        s.historyStep(false);
        expect(state.selected!.name).toBe('Child');
    });

    it('ignores undo without a focused effect', () => {
        const {state, session: s} = open();
        s.focusEntry(null);
        expect([s.canUndo, s.canRedo]).toEqual([false, false]);
        const refreshes = state.refreshes;
        s.historyStep(false);
        s.historyStep(true);
        expect(state.refreshes).toBe(refreshes);
    });

    /** Adds a system to the focused effect, as the timeline does. */
    function addSystem(s: EditorSession, name: string, under: ParticleSystem = s.binding!.system): ParticleSystem {
        const child = createChildSystem(under, {name});
        s.binding!.apply(() => s.renderer.addSystem(child));
        s.binding!.addSubSystem(child);
        return child;
    }
    /** The names of an effect's systems, in tree order. */
    const systemNames = (root: TransformNode) =>
        collectSystems(buildEffectTree(root)).map((system) => system.emitter.name);

    it('deletes the selected system with what is under it, not the effect, and undo brings it back', () => {
        let selected: TransformNode | null = null;
        const {state, session: s} = open({getSelectedNode: () => selected});
        const main = s.binding!.system;
        const sparks = addSystem(s, 'Sparks');
        const tail = addSystem(s, 'Tail', sparks);
        s.createDefault();
        const other = s.sceneEntries[1];
        s.focusEntry(s.sceneEntries[0], false);

        selected = sparks.emitter;
        expect(s.deleteSelection()).toBe(true);
        expect(s.sceneEntries).toHaveLength(2);
        expect(systemNames(s.sceneEntries[0].root)).toEqual(['particleEmitter']);
        expect([sparks.isDisposed, tail.isDisposed, main.isDisposed]).toEqual([true, true, false]);
        // Nothing of it is drawn any more, and what is left is selected.
        expect([...s.renderer.systemToBatchIndex.keys()]).toEqual([main, ...other.systems]);
        expect(state.selected).toBe(main.emitter);

        selected = main.emitter;
        s.historyStep(false);
        // The rebuilt effect's lone top system is its root, under the effect's name.
        expect(systemNames(s.sceneEntries[0].root)).toEqual(['Effect', 'Sparks', 'Tail']);
        expect(s.binding!.subSystems).toHaveLength(2);
    });

    it('keeps the last system that plays and says how to delete the effect', () => {
        let selected: TransformNode | null = null;
        const {state, session: s} = open({getSelectedNode: () => selected});
        selected = s.binding!.system.emitter;
        expect(selected).not.toBe(s.binding!.root);
        expect(s.deleteSelection()).toBe(true);
        expect(s.sceneEntries).toHaveLength(1);
        expect(s.canUndo).toBe(false);
        expect(last(state.toasts)).toBe(
            '“Effect” has nothing else to play — to delete the effect, select it in the Scene list'
        );
        // With the effect itself selected, or nothing in it, the effect goes.
        selected = s.binding!.root;
        expect(s.deleteSelection()).toBe(true);
        expect(s.sceneEntries).toHaveLength(0);
        expect(s.deleteSelection()).toBe(false);
    });

    it('brings a deleted effect back where it was, with its undo steps, and redo deletes it again', () => {
        const {state, session: s} = open();
        s.createDefault();
        s.createDefault();
        const [a, b, c] = s.sceneEntries;
        s.focusEntry(b, false);
        s.binding!.apply((system) => (system.duration = 7));
        b.root.position.x = 5;
        s.deleteEntry(b);
        expect(last(state.toasts)).toBe(`Deleted “${b.name}” · Ctrl+Z brings it back`);
        expect(s.sceneEntries).toEqual([a, c]);
        expect([s.canUndo, s.canRedo]).toEqual([true, false]);

        s.historyStep(false);
        const back = s.sceneEntries[1];
        expect(s.sceneEntries).toEqual([a, back, c]);
        expect([back.name, back.root.name, back.path]).toEqual([b.name, b.name, b.path]);
        expect(back.root.position.x).toBe(5);
        expect(back.systems[0].duration).toBe(7);
        expect(state.visible).toContain(back.root.uniqueId);
        expect(s.binding!.root).toBe(back.root);
        expect(state.selected).toBe(back.root);

        // Its own steps go on from there, and then forward up to the removal.
        expect([s.canUndo, s.canRedo]).toEqual([true, true]);
        s.historyStep(false);
        expect(s.binding!.system.duration).not.toBe(7);
        expect([s.canUndo, s.canRedo]).toEqual([false, true]);
        s.historyStep(true);
        expect(s.binding!.system.duration).toBe(7);
        s.historyStep(true);
        expect(s.sceneEntries).toEqual([a, c]);
        s.historyStep(false);
        expect(s.sceneEntries.map((entry) => entry.name)).toEqual([a.name, b.name, c.name]);

        // Once changed, it has nothing to redo.
        s.binding!.apply((system) => (system.duration = 3));
        expect(s.canRedo).toBe(false);
        s.historyStep(true);
        expect(s.sceneEntries).toHaveLength(3);
    });

    it('undoes removals and changes in the order they were made', () => {
        const {session: s} = open();
        s.createDefault();
        s.createDefault();
        const [a, b, c] = s.sceneEntries.map((entry) => entry.name);
        const names = () => s.sceneEntries.map((entry) => entry.name);
        const duration = () => s.binding!.system.duration;
        s.focusEntry(s.sceneEntries[0], false);
        s.binding!.apply((system) => (system.duration = 11));
        s.deleteEntry(s.sceneEntries[1]);
        s.binding!.apply((system) => (system.duration = 12));
        s.deleteEntry(s.sceneEntries[1]);
        expect(names()).toEqual([a]);

        s.historyStep(false);
        expect(names()).toEqual([a, c]);
        s.focusEntry(s.sceneEntries[0], false);
        s.historyStep(false);
        expect([names(), duration()]).toEqual([[a, c], 11]);
        s.historyStep(false);
        expect(names()).toEqual([a, b, c]);
        s.focusEntry(s.sceneEntries[0], false);
        s.historyStep(false);
        expect(duration()).not.toBe(11);
        expect(s.canUndo).toBe(false);
    });

    it('goes back and forth over the changes of the focused effect and the removals of others', () => {
        const {session: s} = open();
        s.createDefault();
        const [a, b] = s.sceneEntries.map((entry) => entry.name);
        s.focusEntry(s.sceneEntries[0], false);
        s.binding!.apply((system) => (system.duration = 7));
        s.deleteEntry(s.sceneEntries[1]);
        s.binding!.apply((system) => (system.duration = 8));
        const steps = [false, false, false, true, true, true].map((redo) => {
            s.historyStep(redo);
            // An effect that was not in focus when it was deleted does not take the focus.
            expect(s.binding!.root.name).toBe(a);
            const names = s.sceneEntries.map((entry) => entry.name);
            return [names.join(' + '), s.binding!.system.duration, s.canUndo, s.canRedo];
        });
        expect(steps).toEqual([
            [a, 7, true, true],
            [`${a} + ${b}`, 7, true, true],
            [`${a} + ${b}`, 4, false, true],
            [`${a} + ${b}`, 7, true, true],
            [a, 7, true, true],
            [a, 8, true, false],
        ]);
    });

    it('redoes several removals, and not a step of the focused effect that was undone before them', () => {
        const {session: s} = open();
        for (let i = 0; i < 3; i++) s.createDefault();
        const names = () => s.sceneEntries.map((entry) => entry.name);
        const [a, b, c, d] = names();
        s.binding!.apply((system) => (system.duration = 9));
        s.historyStep(false);
        s.deleteEntry(s.sceneEntries[2]);
        s.deleteEntry(s.sceneEntries[1]);
        s.historyStep(false);
        s.historyStep(false);
        expect(names()).toEqual([a, b, c, d]);
        s.historyStep(true);
        expect(names()).toEqual([a, b, d]);
        s.historyStep(true);
        expect([names(), s.binding!.system.duration]).toEqual([[a, d], 4]);
        // Then the older one.
        s.historyStep(true);
        expect(s.binding!.system.duration).toBe(9);
        expect(s.canRedo).toBe(false);

        // Deleted by hand instead, or with an effect added since, nothing is left to repeat.
        s.historyStep(false);
        s.historyStep(false);
        expect([names(), s.canRedo]).toEqual([[a, b, d], true]);
        s.createDefault();
        expect(s.canRedo).toBe(false);
    });

    it('selects what an undo brought back, so the next Delete is about the same system', () => {
        let selected: TransformNode | null = null;
        const {session: s} = open({
            getSelectedNode: () => selected,
            view: {selectedNodeChanged: (node) => (selected = node)},
        });
        const root = s.binding!.root;
        for (const name of ['A', 'B', 'C']) addSystem(s, name).emitter.parent = root;
        const names = () => systemNames(s.binding!.root);
        const all = ['particleEmitter', 'A', 'B', 'C'];
        for (const name of all) {
            const rest = all.filter((other) => other !== name);
            const system = [s.binding!.system, ...s.binding!.subSystems].find((item) => item.emitter.name === name)!;
            selected = system.emitter;
            s.deleteSelection();
            expect(names()).toEqual(rest);
            s.historyStep(false);
            expect([names(), selected!.name]).toEqual([all, name]);
            // Redone, the main system is selected as after the removal: never the effect itself.
            s.historyStep(true);
            expect([names(), selected]).toEqual([rest, s.binding!.system.emitter]);
            expect(selected).not.toBe(s.binding!.root);
            s.historyStep(false);
        }
        // What was selected stays selected over any other step.
        const change = () => s.binding!.apply((system) => (system.duration = 1 + system.duration));
        for (const name of ['B', s.binding!.root.name]) {
            selected = name === 'B' ? (s.binding!.root.getChildTransformNodes(true)[2] ?? null) : s.binding!.root;
            change();
            s.historyStep(false);
            expect(selected!.name).toBe(name);
            s.historyStep(true);
            expect(selected!.name).toBe(name);
        }
        expect(selected).toBe(s.binding!.root);
    });

    it('selects the system that comes back beside one that was the whole effect meanwhile', () => {
        let selected: TransformNode | null = null;
        const {session: s} = open({
            getSelectedNode: () => selected,
            view: {selectedNodeChanged: (node) => (selected = node)},
        });
        addSystem(s, 'Other').emitter.parent = s.binding!.root;
        selected = s.binding!.subSystems[0].emitter;
        s.deleteSelection();
        s.historyStep(false);
        // Rebuilt with one system, the effect is that system, without a group around it.
        s.historyStep(true);
        expect(selected).toBe(s.binding!.root);
        s.historyStep(false);
        expect(selected!.name).toBe('Other');
    });

    it('takes a removed system out of the picture of a paused stage', () => {
        let selected: TransformNode | null = null;
        const {playback, session: s} = open({getSelectedNode: () => selected});
        const extra = addSystem(s, 'Extra');
        jest.spyOn(engine, 'getDeltaTime').mockReturnValue(100);
        for (let i = 0; i < 5; i++) renderLoop!();
        playback.stagePlaying = false;
        s.syncPlayback();
        const drawn = () =>
            s.renderer.batches.reduce(
                (sum, batch) => sum + (batch as unknown as {drawnInstances(): number}).drawnInstances(),
                0
            );
        const main = s.binding!.system;
        expect(extra.particleNum).toBeGreaterThan(0);
        expect(drawn()).toBe(main.particleNum + extra.particleNum);
        selected = extra.emitter;
        s.deleteSelection();
        renderLoop!();
        expect(drawn()).toBe(main.particleNum);
    });

    it('brings an effect back into an empty scene, and one with a name taken since', () => {
        const {session: s} = open();
        const {name} = s.sceneEntries[0];
        s.deleteFocused();
        expect([s.binding, s.canUndo]).toEqual([null, true]);
        s.historyStep(false);
        expect(s.sceneEntries.map((entry) => entry.name)).toEqual([name]);
        s.deleteFocused();
        s.createDefault();
        expect(s.sceneEntries.map((entry) => entry.name)).toEqual([name]);
        s.historyStep(false);
        expect(s.sceneEntries.map((entry) => [entry.name, entry.root.name])).toEqual([
            [`${name} (2)`, `${name} (2)`],
            [name, name],
        ]);
    });

    it('brings an effect back hidden when it was, and lets solo hide it until solo ends', () => {
        const {state, session: s} = open();
        s.createDefault();
        s.createDefault();
        const [a, b, c] = s.sceneEntries;
        s.toggleVisible(b);
        s.deleteEntry(b);
        s.historyStep(false);
        const hidden = s.sceneEntries[1];
        expect(state.visible).toEqual([a.root.uniqueId, c.root.uniqueId]);
        expect(hidden.root.isEnabled()).toBe(false);

        s.toggleSolo(a);
        s.deleteEntry(c);
        s.historyStep(false);
        const waiting = s.sceneEntries[2];
        expect(state.visible).toEqual([a.root.uniqueId]);
        expect(waiting.root.isEnabled()).toBe(false);
        s.toggleSolo(a);
        expect(state.visible).toEqual([a.root.uniqueId, waiting.root.uniqueId]);
        expect([hidden, waiting].map((entry) => entry.root.isEnabled())).toEqual([false, true]);

        // Deleted while solo hid it, brought back after solo ended.
        s.toggleSolo(a);
        s.deleteEntry(waiting);
        s.toggleSolo(a);
        s.historyStep(false);
        expect(state.visible).toEqual([a.root.uniqueId, s.sceneEntries[2].root.uniqueId]);
    });

    it('leaves the scene alone while a prefab is open, but deletes systems of the prefab', () => {
        let selected: TransformNode | null = null;
        const {state, session: s} = open({getSelectedNode: () => selected});
        s.saveEntryAsAsset(s.sceneEntries[0], 'A');
        s.deleteEntry(s.sceneEntries[0]);
        s.openPrefab(state.assets[0].id);
        expect(s.canUndo).toBe(false);
        s.historyStep(false);
        expect(s.sceneEntries).toHaveLength(1);

        selected = s.binding!.root;
        expect(s.deleteSelection()).toBe(false);
        const extra = addSystem(s, 'Extra');
        selected = extra.emitter;
        expect(s.deleteSelection()).toBe(true);
        expect(extra.isDisposed).toBe(true);

        s.closePrefab();
        expect(s.sceneEntries).toHaveLength(0);
        s.historyStep(false);
        expect(s.sceneEntries.map((entry) => entry.path)).toEqual(['A.json']);
    });

    it('forgets the oldest removals, and all of them when another effect replaces the scene', () => {
        const {session: s} = open();
        for (let i = 0; i < 24; i++) s.createDefault();
        while (s.sceneEntries.length > 0) s.deleteFocused();
        for (let i = 0; i < 25; i++) s.historyStep(false);
        expect(s.sceneEntries).toHaveLength(20);
        s.deleteFocused();
        s.importJson(effectJson('Ice'));
        expect(s.canUndo).toBe(false);
        s.historyStep(false);
        expect(s.sceneEntries.map((entry) => entry.name)).toEqual(['Ice']);
    });

    it('keeps fewer removals when they are large, the last one whatever its size', () => {
        const {session: s} = open();
        for (let i = 0; i < 3; i++) s.createDefault();
        const names = s.sceneEntries.map((entry) => entry.name);
        const deleteFirst = (megabytes: number) => {
            s.focusEntry(s.sceneEntries[0], false);
            s.history.restoreStacks({undo: ['x'.repeat(megabytes * 1e6)], redo: []});
            s.deleteFocused();
        };
        for (const megabytes of [90, 90, 90]) deleteFirst(megabytes);
        s.historyStep(false);
        s.historyStep(false);
        expect(s.sceneEntries.map((entry) => entry.name)).toEqual(names.slice(1));
        s.focusEntry(null);
        expect(s.canUndo).toBe(false);

        deleteFirst(90);
        deleteFirst(300);
        s.historyStep(false);
        expect(s.sceneEntries.map((entry) => entry.name)).toEqual(names.slice(2));
        s.focusEntry(null);
        expect(s.canUndo).toBe(false);
    });

    it('knows the systems added to an effect after another one was focused', () => {
        const {session: s} = open();
        s.createDefault();
        const [a, b] = s.sceneEntries;
        s.focusEntry(a, false);
        const main = s.binding!.system;
        const added = addSystem(s, 'Added');
        const next = addSystem(s, 'Next');
        s.focusEntry(b, false);
        s.focusEntry(a, false);
        expect([s.binding!.system, ...s.binding!.subSystems]).toEqual([main, added, next]);
        // And forgets the ones that were removed, the main one too.
        removeNode(s.binding!, main.emitter);
        s.focusEntry(b, false);
        s.focusEntry(a, false);
        expect(a.systems.every((system) => !system.isDisposed)).toBe(true);
        expect(s.binding!.system.isDisposed).toBe(false);
    });

    it('keeps each effect its own undo history', () => {
        const {session: s} = open();
        s.createDefault();
        const [a, b] = s.sceneEntries;
        s.focusEntry(a, false);
        s.binding!.apply((system) => (system.startLife = new ConstantValue(2)));
        expect(s.history.canUndo).toBe(true);
        s.focusEntry(b, false);
        expect(s.history.canUndo).toBe(false);
        s.focusEntry(a, false);
        expect(s.history.canUndo).toBe(true);
    });

    it('simulates, counts and parks the focused effect in the render loop', () => {
        const {state, playback, session: s} = open();
        jest.spyOn(engine, 'getDeltaTime').mockReturnValue(100);
        s.binding!.apply((system) => (system.looping = false));
        for (let i = 0; i < 120; i++) renderLoop!();
        expect(state.frames.length).toBe(120);
        expect(last(state.frames)!.counter).toMatch(/s \/ .*s \(end\) · \d+ particles/);
        const id = s.binding!.root.uniqueId;
        expect(playback.focusFinishedByRoot.has(id)).toBe(true);

        // Paused, a queued step advances one frame.
        playback.stagePlaying = false;
        s.syncPlayback();
        playback.stepQueued = true;
        renderLoop!();
        expect(playback.stepQueued).toBe(false);
        playback.scrubbing = true;
        renderLoop!();

        // A looping effect shows ⟳.
        playback.scrubbing = false;
        playback.stagePlaying = true;
        playback.focusFinishedByRoot.clear();
        s.binding!.apply((system) => (system.looping = true));
        renderLoop!();
        expect(last(state.frames)!.counter).toMatch(/⟳/);

        // With nothing focused the counter only counts.
        s.deleteFocused();
        renderLoop!();
        expect(last(state.frames)!.counter).toMatch(/^\d+ particles$/);
    });

    it('stops simulating hidden effects and keeps finished focus marks per effect', () => {
        const {playback, session: s} = open();
        const id = s.binding!.root.uniqueId;
        markFocusFinished(playback, id);
        s.toggleVisible(s.sceneEntries[0]);
        expect(playback.focusFinishedByRoot.has(id)).toBe(false);
        renderLoop!();
    });

    it('focuses an effect clicked in the viewport and highlights the one under the pointer', () => {
        const pick = jest.spyOn(GalleryViewportPicker.prototype, 'pick');
        const hover = jest.spyOn(GalleryViewportPicker.prototype, 'setHover');
        let dragging = false;
        const {state, session: s} = open({isAssetDragActive: () => dragging});
        s.createDefault();
        const [a, b] = s.sceneEntries;
        const send = (type: number, button = 0) =>
            s.scene.onPointerObservable.notifyObservers({type, event: {clientX: 1, clientY: 2, button}} as never);

        pick.mockReturnValue(a.root);
        send(PointerEventTypes.POINTERMOVE);
        expect(hover).toHaveBeenLastCalledWith(a.root);
        send(PointerEventTypes.POINTERDOWN, 2);
        expect(s.binding!.root).toBe(b.root);
        send(PointerEventTypes.POINTERDOWN);
        expect(s.binding!.root).toBe(a.root);
        expect(state.selected).toBe(a.root);
        send(PointerEventTypes.POINTERMOVE);
        expect(hover).toHaveBeenLastCalledWith(null);

        pick.mockReturnValue(null);
        send(PointerEventTypes.POINTERDOWN);
        expect(s.binding!.root).toBe(a.root);
        dragging = true;
        pick.mockReturnValue(b.root);
        send(PointerEventTypes.POINTERDOWN);
        expect(s.binding!.root).toBe(a.root);
        pick.mockRestore();
        hover.mockRestore();
    });

    it('frees what it built on dispose', () => {
        const {session: s} = open();
        const scene = s.scene;
        s.dispose();
        session = null;
        expect(scene.isDisposed).toBe(true);
    });
});

describe('asset paths', () => {
    it('normalises typed asset paths', () => {
        expect(normalizeAssetPath('a\\b/ c ')).toBe('a/b/c.json');
        expect(normalizeAssetPath('x.JSON')).toBe('x.JSON');
        expect(normalizeAssetPath('//')).toBe('Effect.json');
    });
});
