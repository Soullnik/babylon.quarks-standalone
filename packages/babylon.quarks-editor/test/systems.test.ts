import {Constants} from '@babylonjs/core/Engines/constants';
import {Texture} from '@babylonjs/core/Materials/Textures/texture';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {BatchedRenderer, EmitSubParticleSystem, type ParticleSystem} from 'babylon.quarks';
import {EffectBinding} from '../src/core/binding';
import {EffectHistory} from '../src/core/history';
import {canRemoveNode, createChildSystem, dropNode, removeNode, unlinkSubEmitterReferences} from '../src/core/systems';
import {makeSystem, useScene} from './helpers';

describe('child systems', () => {
    const scene = useScene();

    it('makes a looping child under the parent emitter that shares its texture and blending', () => {
        const texture = new Texture(null, scene.get());
        const parent = makeSystem(scene.get(), {texture, blendMode: Constants.ALPHA_COMBINE, duration: 3});
        const child = createChildSystem(parent);
        expect(child.emitter.parent).toBe(parent.emitter);
        expect(child.emitter.name).toBe('child-system');
        expect(child.texture).toBe(texture);
        expect(child.blending).toBe(Constants.ALPHA_COMBINE);
        expect(child.duration).toBe(3);
        expect(child.looping).toBe(true);
        expect(child.onlyUsedByOther).toBe(false);
        expect(child.emissionBursts).toHaveLength(0);
    });

    it('makes a one-shot sub-emitter target that bursts once and is only used by others', () => {
        const parent = makeSystem(scene.get());
        const group = new TransformNode('group', scene.get());
        const child = createChildSystem(parent, {oneShot: true, name: 'spark', parentNode: group});
        expect(child.emitter.parent).toBe(group);
        expect(child.emitter.name).toBe('spark');
        expect(child.looping).toBe(false);
        expect(child.onlyUsedByOther).toBe(true);
        expect(child.emissionBursts).toHaveLength(1);
        expect(child.texture).toBeNull();
    });
});

describe('removing systems', () => {
    const scene = useScene();

    it('strips sub-emitter behaviors that point at a removed system', () => {
        const main = makeSystem(scene.get());
        const target = makeSystem(scene.get());
        const other = makeSystem(scene.get());
        main.addBehavior(new EmitSubParticleSystem(main, false, target.emitter));
        main.addBehavior(new EmitSubParticleSystem(main, false, other.emitter));
        unlinkSubEmitterReferences([main], [target]);
        expect(main.behaviors).toHaveLength(1);
        expect((main.behaviors[0] as EmitSubParticleSystem).subParticleSystem).toBe(other.emitter);
    });

    /** An effect whose root is a group, with `main` in it and the other systems beside `main`. */
    function effectOf(main: ParticleSystem, ...others: ParticleSystem[]) {
        const root = new TransformNode('fx', scene.get());
        const renderer = new BatchedRenderer('r', scene.get());
        for (const system of [main, ...others]) {
            system.emitter.parent = root;
            renderer.addSystem(system);
        }
        return {root, renderer, binding: new EffectBinding(main, others, root)};
    }

    it('disposes a system, unlinks it and takes it out of the binding, as one change', () => {
        const main = makeSystem(scene.get());
        const sub = makeSystem(scene.get());
        main.addBehavior(new EmitSubParticleSystem(main, false, sub.emitter));
        const {binding, renderer} = effectOf(main, sub);
        const captures = jest.fn(() => binding.subSystems.length);
        binding.onBeforeChange = captures;
        expect(removeNode(binding, sub.emitter)).toBe(true);
        expect(binding.subSystems).toHaveLength(0);
        expect(main.behaviors).toHaveLength(0);
        expect(sub.isDisposed).toBe(true);
        expect(renderer.systemToBatchIndex.has(sub)).toBe(false);
        // One undo step, taken while the system was still there.
        expect(captures.mock.results.map((r) => r.value)).toEqual([1]);
    });

    it('is an undo step of its own right after another edit', () => {
        const main = makeSystem(scene.get());
        const [first, second] = [makeSystem(scene.get()), makeSystem(scene.get())];
        const {binding} = effectOf(main, first, second);
        const history = new EffectHistory();
        history.attach(binding);
        binding.apply((system) => (system.duration = 2));
        removeNode(binding, first.emitter);
        removeNode(binding, second.emitter);
        const systemsIn = (json: string) => json.split('"ParticleEmitter"').length - 1;
        expect(history.saveStacks().undo.map(systemsIn)).toEqual([3, 3, 2]);
    });

    it('takes the systems and groups under a removed one with it', () => {
        const main = makeSystem(scene.get());
        const parent = makeSystem(scene.get());
        const child = makeSystem(scene.get());
        const grandchild = makeSystem(scene.get());
        const {binding, root, renderer} = effectOf(main, parent, child, grandchild);
        const group = new TransformNode('group', scene.get());
        group.parent = root;
        const nested = new TransformNode('nested', scene.get());
        nested.parent = group;
        parent.emitter.parent = group;
        child.emitter.parent = parent.emitter;
        grandchild.emitter.parent = nested;

        expect(removeNode(binding, parent.emitter)).toBe(true);
        expect([parent, child, grandchild].map((s) => s.isDisposed)).toEqual([true, true, false]);
        expect(binding.subSystems).toEqual([grandchild]);

        expect(removeNode(binding, group)).toBe(true);
        expect(grandchild.isDisposed).toBe(true);
        expect([group, nested].map((node) => node.isDisposed())).toEqual([true, true]);
        expect(binding.subSystems).toEqual([]);
        expect([...renderer.systemToBatchIndex.keys()]).toEqual([main]);
        expect(root.getChildren()).toEqual([main.emitter]);
    });

    it('promotes another top-level system when the main one is removed', () => {
        const main = makeSystem(scene.get());
        const oneShot = makeSystem(scene.get());
        oneShot.onlyUsedByOther = true;
        const next = makeSystem(scene.get());
        const {binding} = effectOf(main, oneShot, next);
        expect(removeNode(binding, main.emitter)).toBe(true);
        expect(binding.system).toBe(next);
        expect(binding.subSystems).toEqual([oneShot]);
        expect(main.isDisposed).toBe(true);
    });

    it('keeps the root, and what the effect would have nothing to play without', () => {
        const main = makeSystem(scene.get());
        const oneShot = makeSystem(scene.get());
        oneShot.onlyUsedByOther = true;
        const {binding, root} = effectOf(main, oneShot);
        const group = new TransformNode('group', scene.get());
        group.parent = root;
        main.emitter.parent = group;
        const empty = new TransformNode('empty', scene.get());
        empty.parent = root;
        binding.onBeforeChange = jest.fn();
        for (const node of [root, main.emitter, group]) {
            expect(canRemoveNode(binding, node)).toBe(false);
            expect(removeNode(binding, node)).toBe(false);
        }
        expect(binding.onBeforeChange).not.toHaveBeenCalled();
        expect(main.isDisposed).toBe(false);
        expect(removeNode(binding, empty)).toBe(true);
        expect(empty.isDisposed()).toBe(true);
        expect(removeNode(binding, oneShot.emitter)).toBe(true);
        expect(binding.system).toBe(main);
    });

    it('drops a node inside a change that is already being made', () => {
        const main = makeSystem(scene.get());
        const target = makeSystem(scene.get());
        target.onlyUsedByOther = true;
        const under = makeSystem(scene.get());
        const {binding} = effectOf(main, target, under);
        under.emitter.parent = target.emitter;
        binding.onBeforeChange = jest.fn();
        binding.apply(() => dropNode(binding, target.emitter));
        expect(binding.onBeforeChange).toHaveBeenCalledTimes(1);
        expect(binding.subSystems).toEqual([]);
        expect(under.isDisposed).toBe(true);
    });
});
