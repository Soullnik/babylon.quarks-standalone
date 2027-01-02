import {ParticleStore, SpriteParticle} from 'quarks.core';
import type {VFXBatchSettings} from '../src/BatchedRenderer';
import {BoundsTracker} from '../src/system/BoundsTracker';
import {DeathListener, integrateSprites} from '../src/system/integrate';
import {RenderMode} from '../src/VFXBatch';

const DELTA = 0.125;

/** A store of particles by `kinds`: `b`orn in this step, `d`ying of age in it, `e`nded before it, or `l`iving on. */
function make(kinds: string): {store: ParticleStore; particles: SpriteParticle[]} {
    const store = new ParticleStore(kinds.length);
    const particles = Array.from(kinds, (kind, i) => {
        const particle = new SpriteParticle(store, i);
        particle.life = 2;
        particle.age = {b: 0, d: 1.9375, e: 3, l: 1}[kind]!;
        particle.speedModifier = 1 + (i % 2);
        particle.position.set((i * 7) % 11, -((i * 5) % 13), (i * 3) % 17);
        particle.velocity.set((i % 5) - 2, (i % 3) - 1, i % 4);
        particle.size.set(1 + (i % 6), 1, 1 + (i % 4));
        return particle;
    });
    return {store, particles};
}

function integrate({store, particles}: ReturnType<typeof make>, bounds: BoundsTracker, onDied?: DeathListener): number {
    return integrateSprites(
        DELTA,
        particles,
        store,
        particles.length,
        false,
        false,
        bounds,
        {
            rendererSettings: {renderMode: RenderMode.BillBoard} as VFXBatchSettings,
            rendererEmitterSettings: {},
            worldSpace: true,
            _ownFrames: false,
        },
        onDied,
        false
    );
}

/** What a step makes of `particle`, one by one: where it is, how old, and how fast it went. */
function expected(particle: SpriteParticle) {
    const step = particle.age >= particle.life ? 0 : DELTA * particle.speedModifier;
    const {position: p, velocity: v, size} = particle;
    return {
        particle,
        born: particle.age === 0,
        at: [p.x + v.x * step, p.y + v.y * step, p.z + v.z * step],
        age: particle.age + DELTA,
        dies: particle.age + DELTA >= particle.life,
        size: Math.max(size.x, size.y, size.z),
        speedSq: v.x * v.x + v.y * v.y + v.z * v.z,
    };
}

const least = (of: number[][], axis: number): number => Math.min(...of.map((at) => at[axis]));
const greatest = (of: number[][], axis: number): number => Math.max(...of.map((at) => at[axis]));

describe('the step of sprite particles', () => {
    it.each(['l', 'b', 'd', 'llllll', 'bbbb', 'dddd', 'lldlllbbllelld', 'bldlebldle', 'dllllb', 'bllllld'])(
        'moves, ages, removes and measures %s as one by one',
        (kinds) => {
            const scene = make(kinds);
            const all = scene.particles.map(expected);
            const bounds = new BoundsTracker();
            const died: unknown[] = [];
            const live = integrate(scene, bounds, (particle) => died.push(particle));

            const lasting = all.filter(({dies}) => !dies);
            expect(live).toBe(lasting.length);
            expect(new Set(scene.particles.slice(0, live))).toEqual(new Set(lasting.map(({particle}) => particle)));
            expect(new Set(died)).toEqual(new Set(all.filter(({dies}) => dies).map(({particle}) => particle)));
            for (const {particle, at, age} of all) {
                expect([particle.position.x, particle.position.y, particle.position.z, particle.age]).toEqual([
                    ...at,
                    age,
                ]);
            }
            if (live === 0) {
                expect(bounds.known).toBe(false);
                return;
            }
            const places = all.map(({at}) => at);
            expect([bounds.min.x, bounds.min.y, bounds.min.z]).toEqual([0, 1, 2].map((axis) => least(places, axis)));
            expect([bounds.max.x, bounds.max.y, bounds.max.z]).toEqual([0, 1, 2].map((axis) => greatest(places, axis)));
            expect(bounds.maxSize).toBe(Math.max(...all.map(({size}) => size)));
            expect(bounds.maxSpeedSq).toBe(Math.max(...all.map(({speedSq}) => speedSq)));
        }
    );

    it('only takes newborns into the bounds of a step that does not measure, and every speed', () => {
        const scene = make('llbllbll');
        const bounds = new BoundsTracker();
        integrate(make('l'), bounds);
        expect(bounds.due).toBe(false);
        const before = [[bounds.min.x, bounds.min.y, bounds.min.z]];
        const all = scene.particles.map(expected);
        integrate(scene, bounds);
        const places = [...before, ...all.filter(({born}) => born).map(({at}) => at)];
        expect([bounds.min.x, bounds.min.y, bounds.min.z]).toEqual([0, 1, 2].map((axis) => least(places, axis)));
        expect([bounds.max.x, bounds.max.y, bounds.max.z]).toEqual([0, 1, 2].map((axis) => greatest(places, axis)));
        expect(bounds.maxSpeedSq).toBe(Math.max(...all.map(({speedSq}) => speedSq)));
        for (const {particle, at} of all) {
            expect([particle.position.x, particle.position.y, particle.position.z]).toEqual(at);
        }
    });

    it('measures its own particles when a death listener steps another system', () => {
        const alone = new BoundsTracker();
        integrate(make('lldllbl'), alone);
        const bounds = new BoundsTracker();
        integrate(make('lldllbl'), bounds, () => {
            const other = make('lll');
            other.particles.forEach((particle) => particle.position.set(1e6, -1e6, 1e6));
            integrate(other, new BoundsTracker());
        });
        expect([bounds.min, bounds.max, bounds.maxSize, bounds.maxSpeedSq]).toEqual([
            alone.min,
            alone.max,
            alone.maxSize,
            alone.maxSpeedSq,
        ]);
    });
});
