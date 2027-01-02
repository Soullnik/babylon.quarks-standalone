import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {ShaderMaterial} from '@babylonjs/core/Materials/shaderMaterial';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {Scene} from '@babylonjs/core/scene';
import {ConstantValue, PointEmitter, SpriteParticle} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {gather, sortByKey, SortScratch} from '../src/instanceSort';
import {ParticleSystem} from '../src/ParticleSystem';
import {SpriteBatch} from '../src/SpriteBatch';
import {RenderMode} from '../src/VFXBatch';
import {instancesOf} from './instancesOf';

/** The order of `keys` by comparison, which the sort has to give to the last index; NaN comes first. */
function expectedOrder(keys: ArrayLike<number>): number[] {
    const rank = (i: number): number => (Number.isNaN(keys[i]) ? -Infinity : keys[i]);
    return Array.from({length: keys.length}, (_, i) => i).sort((a, b) => {
        const [x, y] = [rank(a), rank(b)];
        return x < y ? -1 : x > y ? 1 : Number(Number.isNaN(keys[b])) - Number(Number.isNaN(keys[a])) || a - b;
    });
}

/** The order the sort gives `values`, as 32-bit floats; those that lie in order already as they are. */
function sortedOrder(values: ArrayLike<number>, scratch = new SortScratch(values.length)): number[] {
    scratch.ensure(values.length);
    scratch.keys.set(Float32Array.from(values));
    const order = sortByKey(scratch, values.length);
    return order === undefined
        ? Array.from({length: values.length}, (_, i) => i)
        : Array.from(order.subarray(0, values.length));
}

describe('instance sorting', () => {
    const noise = (i: number): number => ((Math.sin(i * 12.9898) * 43758.5453) % 1) + 1;
    const spreads: Record<string, (i: number, count: number) => number> = {
        'an even spread': noise,
        'negative keys': (i) => -900 - 400 * noise(i),
        'keys on both sides of zero': (i) => noise(i) - 1,
        'few different keys': (i) => Math.floor(noise(i) * 4) * 0.3,
        'one key apart from the rest': (i) => (i === 5 ? 1e12 : noise(i)),
        'keys over many magnitudes': (i) => Math.exp(noise(i) * 15),
        'the reverse order': (i, count) => count - i,
        'order but for a few': (i) => (i % 97 === 3 ? 0 : i),
        'an endless key': (i) => (i === 3 ? -Infinity : noise(i)),
        'keys that are no numbers': (i) => (i % 7 === 3 ? NaN : noise(i)),
    };

    it.each(Object.keys(spreads))('sorts %s, equal keys in their own order', (spread) => {
        // One scratch for all, as the systems of a batch share theirs.
        const scratch = new SortScratch(4);
        for (const count of [2, 3, 9, 64, 128, 129, 700, 5000]) {
            const keys = Float32Array.from({length: count}, (_, i) => spreads[spread](i, count));
            expect(sortedOrder(keys, scratch)).toEqual(expectedOrder(keys));
        }
    });

    it('says when the keys lie in order already, equal ones among them', () => {
        const scratch = new SortScratch(4);
        for (const keys of [[1], [1, 1, 1], [-3, -2, -2, 7]]) {
            scratch.keys.set(keys);
            expect(sortByKey(scratch, keys.length)).toBeUndefined();
        }
        scratch.keys.set([1, 2, 3, 2]);
        expect(sortByKey(scratch, 3)).toBeUndefined();
        expect(sortByKey(scratch, 4)).toBeDefined();
    });

    it.each([1, 4, 11, 12, 23, 31])('gathers instances of %d floats in order, from any instance on', (stride) => {
        const first = 3;
        // The longer one is read ahead.
        for (const count of [50, 7001]) {
            const source = Float32Array.from({length: (first + count + 1) * stride}, (_, i) => i);
            const target = new Float32Array(source.length).fill(-1);
            const order = Uint32Array.from({length: count}, (_, i) => (i * 4999) % count);
            const expected = target.slice();
            order.forEach((from, i) => {
                const start = (first + from) * stride;
                expected.set(source.subarray(start, start + stride), (first + i) * stride);
            });
            gather(source, target, order, count, stride, first);
            expect(target).toEqual(expected);
        }
    });
});

describe('sort mode and screen-size limits', () => {
    let engine: NullEngine;
    let scene: Scene;
    let camera: FreeCamera;
    const STEP = 1 / 60;

    beforeEach(() => {
        engine = new NullEngine();
        scene = new Scene(engine);
        camera = new FreeCamera('cam', new BVector3(0, 0, -10), scene);
        camera.setTarget(BVector3.Zero());
    });

    afterEach(() => {
        engine.dispose();
    });

    function makeSystem(parameters: Partial<ConstructorParameters<typeof ParticleSystem>[0]> = {}): ParticleSystem {
        return new ParticleSystem({
            scene,
            looping: false,
            emissionOverTime: new ConstantValue(0),
            emissionBursts: [{time: 0, count: new ConstantValue(3), cycle: 1, interval: 0, probability: 1}],
            startLife: new ConstantValue(10),
            startSpeed: new ConstantValue(0),
            startSize: new ConstantValue(0.2),
            shape: new PointEmitter(),
            renderMode: RenderMode.BillBoard,
            texture: null,
            ...parameters,
        });
    }

    /** The batch's instance buffers, which are private to it. */
    /** z of each drawn instance, in draw order. */
    function drawnZ(renderer: BatchedRenderer): number[] {
        const batch = renderer.batches[0] as SpriteBatch;
        const count = batch.mesh.forcedInstanceCount ?? 0;
        const offsets = instancesOf(batch).offset;
        const out: number[] = [];
        for (let i = 0; i < count; i++) {
            out.push(offsets[i * 3 + 2]);
        }
        return out;
    }

    it("draws the farthest particles first with 'distance'", () => {
        const renderer = new BatchedRenderer('r', scene);
        // Three systems at z = 0, 5 and -5 added in that order; the camera is at z = -10.
        for (const z of [0, 5, -5]) {
            const system = makeSystem({sortMode: 'distance'});
            system.emitter.position.z = z;
            renderer.addSystem(system);
        }
        expect(renderer.batches).toHaveLength(1);
        renderer.update(STEP);
        const zs = drawnZ(renderer);
        expect(zs).toHaveLength(9);
        expect(zs.slice(0, 3)).toEqual([5, 5, 5]);
        expect(zs.slice(3, 6)).toEqual([0, 0, 0]);
        expect(zs.slice(6)).toEqual([-5, -5, -5]);
        // The colours travelled with their particles.
        expect(instancesOf(renderer.batches[0]).color[3]).toBe(1);
        renderer.dispose();
    });

    it('draws by age in either direction, and not at all by default', () => {
        const make = (mode: 'none' | 'oldestInFront' | 'youngestInFront') => {
            const renderer = new BatchedRenderer('r', scene);
            const older = makeSystem({sortMode: mode});
            older.emitter.position.z = 1;
            renderer.addSystem(older);
            renderer.update(STEP);
            renderer.update(STEP);
            const younger = makeSystem({sortMode: mode});
            younger.emitter.position.z = 2;
            renderer.addSystem(younger);
            renderer.update(STEP);
            const zs = drawnZ(renderer);
            renderer.dispose();
            return zs;
        };
        // No particle order: the systems back to front, as Unity draws its renderers. The camera
        // looks from z -10, so the younger system at z 2 is the farther and comes first.
        expect(make('none')).toEqual([2, 2, 2, 1, 1, 1]);
        // By age within each system, as Unity sorts the particles of each renderer among
        // themselves; the systems stay back to front. Their particles share an age, so the order
        // is the same either way.
        expect(make('oldestInFront')).toEqual([2, 2, 2, 1, 1, 1]);
        expect(make('youngestInFront')).toEqual([2, 2, 2, 1, 1, 1]);
    });

    it('keeps the systems that lie in order as they are when another of the batch is sorted', () => {
        const renderer = new BatchedRenderer('r', scene);
        // The systems are drawn far to near, and the particles of each lie in one place.
        const systems = [9, 5, 0].map((z) => {
            const system = makeSystem({sortMode: 'distance'});
            system.emitter.position.z = z;
            renderer.addSystem(system);
            return system;
        });
        renderer.update(STEP);
        const batch = renderer.batches[0] as unknown as {instances: Float32Array};
        const held = batch.instances;
        renderer.update(STEP);
        // Nothing to sort: the instances were not copied.
        expect(batch.instances).toBe(held);
        const nearest = systems[1].particles[0] as SpriteParticle;
        nearest.position.z -= 1;
        nearest.previousPosition.z -= 1;
        renderer.update(0);
        expect(drawnZ(renderer)).toEqual([9, 9, 9, 5, 5, 4, 0, 0, 0]);
        renderer.dispose();
    });

    it('batches systems with different sort modes or size limits apart', () => {
        const renderer = new BatchedRenderer('r', scene);
        renderer.addSystem(makeSystem());
        renderer.addSystem(makeSystem({sortMode: 'distance'}));
        renderer.addSystem(makeSystem({maxParticleSize: 0.5}));
        renderer.addSystem(makeSystem({maxParticleSize: 0.5}));
        expect(renderer.batches).toHaveLength(3);
        renderer.dispose();
    });

    it('compiles the size limits into billboard and stretched shaders only', () => {
        const renderer = new BatchedRenderer('r', scene);
        const defines = (parameters: Partial<ConstructorParameters<typeof ParticleSystem>[0]>) => {
            renderer.addSystem(makeSystem(parameters));
            const batch = renderer.batches[renderer.batches.length - 1];
            return (batch.mesh.material as ShaderMaterial).options.defines;
        };
        expect(defines({})).not.toContain('SIZE_LIMITS');
        expect(defines({minParticleSize: 0.01})).toContain('SIZE_LIMITS');
        expect(defines({maxParticleSize: 0.5, renderMode: RenderMode.StretchedBillBoard})).toContain('SIZE_LIMITS');
        expect(defines({maxParticleSize: 0.5, renderMode: RenderMode.HorizontalBillBoard})).toContain('SIZE_LIMITS');
        expect(defines({maxParticleSize: 0.5, renderMode: RenderMode.Mesh})).not.toContain('SIZE_LIMITS');
        renderer.dispose();
    });

    it('round-trips sort mode and size limits through JSON only when set', () => {
        const defaults = makeSystem().toJSON();
        expect(defaults.sortMode).toBeUndefined();
        expect(defaults.minParticleSize).toBeUndefined();
        expect(defaults.maxParticleSize).toBeUndefined();
        const json = makeSystem({sortMode: 'oldestInFront', minParticleSize: 0.02, maxParticleSize: 0.5}).toJSON();
        expect(json.sortMode).toBe('oldestInFront');
        expect(json.minParticleSize).toBe(0.02);
        expect(json.maxParticleSize).toBe(0.5);
        const loaded = ParticleSystem.fromJSON(json, {textures: {}, materials: {}, geometries: {}}, scene);
        expect(loaded.sortMode).toBe('oldestInFront');
        expect(loaded.minParticleSize).toBe(0.02);
        expect(loaded.maxParticleSize).toBe(0.5);
        const cloned = loaded.clone();
        expect(cloned.sortMode).toBe('oldestInFront');
        expect(cloned.maxParticleSize).toBe(0.5);
        json.sortMode = 'sideways' as never;
        expect(ParticleSystem.fromJSON(json, {textures: {}, materials: {}, geometries: {}}, scene).sortMode).toBe(
            'none'
        );
    });
});
