import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Scene} from '@babylonjs/core/scene';
import {
    ApplyForce,
    Behavior,
    ConstantValue,
    EmitSubParticleSystem,
    Noise,
    PointEmitter,
    SubParticleEmitMode,
    Vector3,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem} from '../src/ParticleSystem';

/**
 * A Noise takes back each step the offset it added to a particle the step before. What it keeps
 * for that belongs to it, wherever it stands in a system's list and whatever system runs it.
 */
let engine: NullEngine;
let scene: Scene;
let renderer: BatchedRenderer;

beforeEach(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
    renderer = new BatchedRenderer('noise', scene);
});

afterEach(() => {
    renderer.dispose();
    scene.dispose();
    engine.dispose();
});

const constant = (value: number) => new ConstantValue(value);
const noise = (power = 2) => new Noise(constant(1), constant(power));

/** One particle, which nothing but its behaviors moves. */
function single(behaviors: Behavior[]): ParticleSystem {
    const ps = new ParticleSystem({
        scene,
        seed: 3,
        duration: 100,
        startLife: constant(100),
        startSpeed: constant(0),
        emissionOverTime: constant(0),
        emissionBursts: [{time: 0, count: constant(1), cycle: 1, interval: 0, probability: 1}],
        shape: new PointEmitter(),
        behaviors,
    });
    renderer.addSystem(ps);
    return ps;
}

/** Where the particle is every ten frames, `edit` called before each. */
function track(ps: ParticleSystem, edit: (nth: number) => void = () => {}): number[][] {
    return Array.from({length: 6}, (_, nth) => {
        edit(nth);
        for (let i = 0; i < 10; i++) {
            renderer.update(1 / 60);
        }
        const {x, y, z} = ps.particles[0].position;
        return [x, y, z];
    });
}

describe('a Noise in the systems that run it', () => {
    it('moves the particles alive as before, whatever is put before it or taken away', () => {
        const alone = track(single([noise()]));
        const ps = single([noise()]);
        const own = ps.behaviors[0];
        const edited = track(ps, (nth) => {
            const still = noise(0);
            const lists: Record<number, Behavior[]> = {
                1: [still, own],
                2: [new ApplyForce(new Vector3(0, 0, 0), constant(1)), still, own],
                3: [own],
                4: [own.clone()],
            };
            ps.behaviors = lists[nth] ?? ps.behaviors;
        });
        edited.forEach((at, i) => at.forEach((x, axis) => expect(x).toBeCloseTo(alone[i][axis], 5)));
        expect(Math.hypot(...alone[5])).toBeGreaterThan(0.1);
    });

    /** Sixty particles a second that live for half of one, and nothing but `behaviors` moves. */
    function fountain(behaviors: Behavior[]): ParticleSystem {
        const ps = single(behaviors);
        ps.emissionBursts = [];
        ps.emissionOverTime = constant(60);
        ps.startLife = constant(0.5);
        return ps;
    }

    function frames(count: number): void {
        for (let i = 0; i < count; i++) {
            renderer.update(1 / 60);
        }
    }

    it('leaves nothing of itself on the particles born after it, however often it is replaced', () => {
        /** The most a particle of the pool keeps for behaviors, of which there may be none left. */
        const longest = (ps: ParticleSystem) => {
            const lengths = ps.particles.map((particle) => {
                let length = 0;
                let state = (particle as unknown as {_noiseState?: {next?: object}})._noiseState;
                for (; state !== undefined; state = state.next) {
                    length++;
                }
                return length;
            });
            return Math.max(...lengths);
        };
        const steady = noise();
        const lists: Array<[most: number, list: (ps: ParticleSystem, nth: number) => Behavior[]]> = [
            // Another now and then, with none between.
            [1, (_, nth) => (nth % 2 ? [] : [noise()])],
            // The same beside one that stays.
            [2, (_, nth) => (nth % 2 ? [steady] : [steady, noise()])],
            // A copy put in its place while the particles live.
            [1, (ps) => ps.behaviors.map((behavior) => behavior.clone())],
        ];
        for (const [most, list] of lists) {
            const ps = fountain([noise()]);
            for (let nth = 0; nth < 40; nth++) {
                ps.behaviors = list(ps, nth);
                frames(nth % 2 ? 13 : 7);
            }
            // The living may still keep one that has gone; a whole life later none do.
            frames(40);
            expect(longest(ps)).toBeLessThanOrEqual(most);
        }
    });

    it('takes nothing back from the particles born while it was out of the list', () => {
        const own = noise();
        const ps = fountain([own]);
        for (const gap of [40, 5]) {
            frames(60);
            ps.behaviors = [];
            frames(gap);
            const born = ps.particles.slice(0, ps.particleNum).filter(({age}) => (age ?? 0) < (gap - 0.5) / 60);
            expect(born.length).toBeGreaterThan(Math.min(gap, 30) - 2);
            ps.behaviors = [own];
            frames(1);
            // They start from where they are, as under a Noise added while they live.
            for (const {position} of born) {
                expect(Math.hypot(position.x, position.y, position.z)).toBe(0);
            }
        }
    });

    it('goes on in a system whose sub emitter has it too, in another place', () => {
        const shared = noise();
        const sub = single([noise(0), shared]);
        sub.onlyUsedByOther = true;
        const parent = single([]);
        parent.behaviors = [new EmitSubParticleSystem(parent, true, sub.emitter, SubParticleEmitMode.Frame), shared];
        const path = track(parent);
        for (let i = 1; i < path.length; i++) {
            expect(Math.hypot(...path[i].map((x, axis) => x - path[i - 1][axis]))).toBeGreaterThan(0.01);
        }
    });
});
