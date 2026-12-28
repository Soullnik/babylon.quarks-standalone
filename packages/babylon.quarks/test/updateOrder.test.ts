import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Scene} from '@babylonjs/core/scene';
import {ConstantValue, EmitSubParticleSystem, PointEmitter, SubParticleEmitMode} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem} from '../src/ParticleSystem';
import {forceSet, stepOrder} from './internals';

describe('the order systems are stepped in', () => {
    let engine: NullEngine;
    let scene: Scene;
    let renderer: BatchedRenderer;

    beforeEach(() => {
        engine = new NullEngine();
        scene = new Scene(engine);
        renderer = new BatchedRenderer('order', scene);
    });

    afterEach(() => {
        scene.dispose();
        engine.dispose();
    });

    function system(): ParticleSystem {
        return new ParticleSystem({scene, startLife: new ConstantValue(1), shape: new PointEmitter()});
    }

    function emitInto(parent: ParticleSystem, target: ParticleSystem): EmitSubParticleSystem {
        const link = new EmitSubParticleSystem(parent, false, target.emitter, SubParticleEmitMode.Birth);
        parent.addBehavior(link);
        return link;
    }

    /** Depth first over the links of all the systems, asleep too, reversed: the order by its definition. */
    function byDefinition(added: readonly ParticleSystem[]): ParticleSystem[] {
        const visited = new Set<ParticleSystem>();
        const order: ParticleSystem[] = [];
        const visit = (each: ParticleSystem): void => {
            if (!added.includes(each) || visited.has(each)) return;
            visited.add(each);
            for (const behavior of each.behaviors) {
                if (behavior instanceof EmitSubParticleSystem && typeof behavior.subParticleSystem === 'object') {
                    visit(behavior.subParticleSystem.system as ParticleSystem);
                }
            }
            order.push(each);
        };
        added.forEach(visit);
        return order.reverse().filter((each) => each.emitter.isEnabled());
    }

    it('takes the last added first, whichever was enabled last', () => {
        const three = [system(), system(), system()];
        for (const each of three) {
            renderer.addSystem(each);
            each.emitter.setEnabled(false);
        }
        for (const index of [2, 0, 1]) three[index].emitter.setEnabled(true);
        expect(stepOrder(renderer)).toEqual([three[2], three[1], three[0]]);
    });

    it('keeps a target where a sleeping parent put it', () => {
        const [parent, other, target] = [system(), system(), system()];
        emitInto(parent, target);
        parent.emitter.setEnabled(false);
        for (const each of [parent, other, target]) renderer.addSystem(each);
        expect(stepOrder(renderer)).toEqual([other, target]);
    });

    it('follows a link added, turned elsewhere and taken away', () => {
        const [first, parent, second] = [system(), system(), system()];
        for (const each of [first, parent, second]) renderer.addSystem(each);
        expect(stepOrder(renderer)).toEqual([second, parent, first]);
        const link = emitInto(parent, second);
        expect(stepOrder(renderer)).toEqual([parent, second, first]);
        // Nothing tells of a field set: read with the next change, or as the system wakes.
        link.subParticleSystem = first.emitter;
        const another = system();
        renderer.addSystem(another);
        expect(stepOrder(renderer)).toEqual([another, second, parent, first]);
        renderer.deleteSystem(another);
        parent.emitter.setEnabled(false);
        link.subParticleSystem = second.emitter;
        parent.emitter.setEnabled(true);
        expect(stepOrder(renderer)).toEqual([parent, second, first]);
        renderer.deleteSystem(parent);
        expect(stepOrder(renderer)).toEqual([second, first]);
    });

    it('finds a target added after its parent, and one added back', () => {
        const [parent, other, target] = [system(), system(), system()];
        emitInto(parent, target);
        for (const each of [parent, other]) renderer.addSystem(each);
        expect(stepOrder(renderer)).toEqual([other, parent]);
        renderer.addSystem(target);
        expect(stepOrder(renderer)).toEqual([other, parent, target]);
        renderer.deleteSystem(target);
        expect(stepOrder(renderer)).toEqual([other, parent]);
        renderer.addSystem(target);
        expect(stepOrder(renderer)).toEqual([other, parent, target]);
    });

    it.each([null, undefined, 'a uuid no loader linked'])('passes a link of %p over', (link) => {
        const [first, second] = [system(), system()];
        forceSet(emitInto(first, second), 'subParticleSystem', link);
        for (const each of [first, second]) renderer.addSystem(each);
        expect(stepOrder(renderer)).toEqual([second, first]);
        expect(() => renderer.update(1 / 60)).not.toThrow();
    });

    it('places both ends of a chain again when its middle goes', () => {
        const [parent, middle, target] = [system(), system(), system()];
        emitInto(parent, middle);
        emitInto(middle, target);
        for (const each of [parent, middle, target]) renderer.addSystem(each);
        expect(stepOrder(renderer)).toEqual([parent, middle, target]);
        renderer.deleteSystem(middle);
        expect(stepOrder(renderer)).toEqual([target, parent]);
        renderer.deleteSystem(target);
        expect(stepOrder(renderer)).toEqual([parent]);
    });

    it.each(Array.from({length: 20}, (_, seed) => seed))('is the one its definition gives, history %i', (seed) => {
        let state = seed * 7919 + 1;
        const roll = (below: number): number => {
            state = (state * 48271) % 2147483647;
            return state % below;
        };
        const all = Array.from({length: 12}, system);
        const added: ParticleSystem[] = [];
        for (let change = 0; change < 150; change++) {
            const one = all[roll(all.length)];
            const held = added.indexOf(one);
            switch (roll(5)) {
                case 0:
                    if (held === -1) added.push(one);
                    renderer.addSystem(one);
                    break;
                case 1:
                    if (held !== -1 && roll(3) === 0) {
                        added.splice(held, 1);
                        renderer.deleteSystem(one);
                    }
                    break;
                case 2:
                    if (one.behaviors.length < 2) emitInto(one, all[roll(all.length)]);
                    break;
                default:
                    one.emitter.setEnabled(!one.emitter.isEnabled());
            }
            if (roll(2) === 0) {
                expect(stepOrder(renderer)).toEqual(byDefinition(added));
            }
        }
    });
});
