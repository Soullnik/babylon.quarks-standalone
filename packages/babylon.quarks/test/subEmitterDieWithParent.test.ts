import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Scene} from '@babylonjs/core/scene';
import {
    ApplyCollision,
    Behavior,
    ConeEmitter,
    ConstantValue,
    EmitSubParticleSystem,
    EmitSubParticleSystemJSON,
    Matrix4,
    PhysicsResolver,
    PointEmitter,
    SubParticleEmitMode,
    TrailParticle,
} from 'quarks.core';
import type {BurstParameters} from '../src';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {RenderMode} from '../src/VFXBatch';

const STEP = 1 / 60;
let engine: NullEngine;
let scene: Scene;

beforeEach(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
});

afterEach(() => {
    scene.dispose();
    engine.dispose();
});

function burst(time: number, count = 1): BurstParameters {
    return {time, count: new ConstantValue(count), cycle: 1, interval: 0, probability: 1};
}

function system(parameters: Partial<ParticleSystemParameters> = {}): ParticleSystem {
    return new ParticleSystem({
        scene,
        duration: 1,
        looping: true,
        worldSpace: false,
        startLife: new ConstantValue(5),
        startSpeed: new ConstantValue(0),
        emissionOverTime: new ConstantValue(0),
        emissionBursts: [],
        shape: new PointEmitter(),
        ...parameters,
    });
}

/** A child that emits all the time for as long as its parent lives, its particles living on. */
function child(parameters: Partial<ParticleSystemParameters> = {}): ParticleSystem {
    return system({onlyUsedByOther: true, emissionOverTime: new ConstantValue(60), ...parameters});
}

/** Parents born by `bursts`, living long, each starting `target` as `mode` says. */
function parentOf(
    target: ParticleSystem,
    mode: SubParticleEmitMode,
    dieWithParent: boolean,
    bursts: BurstParameters[] = [burst(0)]
): ParticleSystem {
    const parent = system({duration: 10, looping: false, startLife: new ConstantValue(10), emissionBursts: bursts});
    parent.addBehavior(new EmitSubParticleSystem(parent, false, target.emitter, mode, 1, [], dieWithParent));
    return parent;
}

function run(renderer: BatchedRenderer, steps: number): void {
    for (let i = 0; i < steps; i++) renderer.update(STEP);
}

function play(...systems: ParticleSystem[]): BatchedRenderer {
    const renderer = new BatchedRenderer('dies-with-parent', scene);
    for (const ps of systems) renderer.addSystem(ps);
    for (const ps of systems) ps.play();
    return renderer;
}

function kill(parent: ParticleSystem, index = 0): void {
    const particle = parent.particles[index];
    particle.age = particle.life;
}

/** How many of `ps`'s particles live in each frame. */
function byFrame(ps: ParticleSystem): Map<Matrix4 | undefined, number> {
    const counts = new Map<Matrix4 | undefined, number>();
    for (let i = 0; i < ps.particleNum; i++) {
        const frame = ps.particles[i].parentMatrix;
        counts.set(frame, (counts.get(frame) ?? 0) + 1);
    }
    return counts;
}

describe('a sub emitter whose particles die with their parent', () => {
    it.each([
        ['Birth', SubParticleEmitMode.Birth],
        ['Frame', SubParticleEmitMode.Frame],
    ])('ends what a %s emission carries, and emits no more for it', (_, mode) => {
        const target = child();
        const parent = parentOf(target, mode, true);
        const renderer = play(parent, target);
        run(renderer, 10);
        expect(target.particleNum).toBeGreaterThan(0);
        kill(parent);
        run(renderer, 2);
        expect(target.particleNum).toBe(0);
        run(renderer, 10);
        expect(target.particleNum).toBe(0);
        renderer.dispose();
    });

    it.each([
        ['Birth', SubParticleEmitMode.Birth],
        ['Frame', SubParticleEmitMode.Frame],
    ])('ends what a %s emission carries in the step its parent dies, as its Death emissions fire', (_, mode) => {
        const target = child();
        const parent = parentOf(target, mode, true);
        parent.startLife = new ConstantValue(0.3);
        const renderer = play(parent, target);
        let steps = 0;
        while (parent.particleNum > 0 && steps < 60) {
            expect(target.particleNum).toBeGreaterThanOrEqual(steps === 0 ? 0 : 1);
            renderer.update(STEP);
            steps++;
        }
        expect(parent.particleNum).toBe(0);
        expect(target.particleNum).toBe(0);
        renderer.dispose();
    });

    describe.each(['before', 'after'])('listed %s what ends its parent', (place) => {
        const floor: PhysicsResolver = {
            resolve: (position, normal) => {
                normal.x = normal.y = 0;
                normal.z = -1;
                return position.z >= 1;
            },
        };
        const planes = [{position: {x: 0, y: 0, z: 1}, normal: {x: 0, y: 0, z: -1}}];
        const ages: Behavior = {
            type: 'Ages',
            initialize: () => {},
            update: (particle) => {
                if (particle.age > 0.3) particle.age = particle.life;
            },
            frameUpdate: () => {},
            reset: () => {},
            toJSON: () => ({type: 'Ages'}),
            clone: () => ages,
        };
        it.each<[string, Behavior]>([
            ['a plane', new ApplyCollision(undefined, 0, {planes, lifetimeLoss: 1, radiusScale: 0})],
            ['a resolver', new ApplyCollision(floor, 0, {lifetimeLoss: 1})],
            ['a behavior', ages],
        ])('ends the glow of the last shot that %s ends', (_name, ends) => {
            const glow = child({
                looping: false,
                emissionOverTime: new ConstantValue(0),
                emissionBursts: [burst(0)],
                startLife: new ConstantValue(8),
            });
            const shot = parentOf(glow, SubParticleEmitMode.Birth, true);
            shot.duration = 0.1;
            shot.startSpeed = new ConstantValue(3);
            shot.emitterShape = new ConeEmitter({radius: 0, angle: 0});
            shot.behaviors.splice(place === 'before' ? 1 : 0, 0, ends);
            const renderer = play(shot, glow);
            run(renderer, 10);
            expect([shot.particleNum, glow.particleNum]).toEqual([1, 1]);
            run(renderer, 20);
            expect([shot.particleNum, glow.particleNum]).toEqual([0, 0]);
            renderer.dispose();
        });
    });

    it("ends only the dying parent's particles", () => {
        const target = child();
        const parent = parentOf(target, SubParticleEmitMode.Birth, true, [burst(0, 2)]);
        const renderer = play(parent, target);
        run(renderer, 10);
        const before = byFrame(target);
        expect(before.size).toBe(2);
        kill(parent, 0);
        run(renderer, 2);
        const after = byFrame(target);
        expect(after.size).toBe(1);
        const [frame, count] = [...after][0];
        expect(before.has(frame)).toBe(true);
        expect(count).toBeGreaterThan(before.get(frame)!);
        renderer.dispose();
    });

    it("spares an earlier emission's particles that its state was reused for", () => {
        // The target emits for 0.1 s, so the state of the first parent's emission is free again
        // when the second parent is born, while the first one's particles still live.
        const target = child({duration: 0.1, looping: false});
        const parent = parentOf(target, SubParticleEmitMode.Birth, true, [burst(0), burst(0.5)]);
        const renderer = play(parent, target);
        run(renderer, 20);
        const first = target.particleNum;
        expect(first).toBeGreaterThan(0);
        for (let i = 0; i < 40 && parent.particleNum < 2; i++) renderer.update(STEP);
        run(renderer, 2);
        expect(target.particleNum).toBeGreaterThan(first);
        kill(parent, 1);
        run(renderer, 2);
        expect(target.particleNum).toBe(first);
        renderer.dispose();
    });

    it('leaves them living without it', () => {
        const target = child();
        const parent = parentOf(target, SubParticleEmitMode.Birth, false);
        const renderer = play(parent, target);
        run(renderer, 10);
        const alive = target.particleNum;
        kill(parent);
        run(renderer, 2);
        expect(target.particleNum).toBe(alive);
        renderer.dispose();
    });

    it("leaves a world-space target's particles living, as they are on their own", () => {
        const target = child({worldSpace: true});
        const parent = parentOf(target, SubParticleEmitMode.Birth, true);
        const renderer = play(parent, target);
        run(renderer, 10);
        const alive = target.particleNum;
        expect(alive).toBeGreaterThan(0);
        kill(parent);
        run(renderer, 2);
        expect(target.particleNum).toBe(alive);
        renderer.dispose();
    });

    it("lets a ring buffer target's particles live on, as they outlive their life", () => {
        const target = child({maxParticles: 50, ringBufferMode: 'pauseUntilReplaced'});
        const parent = parentOf(target, SubParticleEmitMode.Birth, true);
        const renderer = play(parent, target);
        run(renderer, 10);
        const lives = Array.from({length: target.particleNum}, (_, i) => target.particles[i].life);
        expect(lives.length).toBeGreaterThan(0);
        kill(parent);
        run(renderer, 2);
        for (let i = 0; i < lives.length; i++) {
            expect(target.particles[i].life).toBe(lives[i]);
            expect(target.particles[i].age).toBeLessThan(lives[i]);
        }
        renderer.dispose();
    });

    it('fires the Death sub emitters of the particles that die with it', () => {
        const target = child();
        const ash = system({onlyUsedByOther: true, worldSpace: true, emissionBursts: [burst(0)]});
        target.addBehavior(new EmitSubParticleSystem(target, false, ash.emitter, SubParticleEmitMode.Death));
        const parent = parentOf(target, SubParticleEmitMode.Birth, true);
        const renderer = play(parent, target, ash);
        run(renderer, 10);
        const carried = target.particleNum;
        expect(carried).toBeGreaterThan(0);
        expect(ash.particleNum).toBe(0);
        kill(parent);
        run(renderer, 3);
        expect(target.particleNum).toBe(0);
        expect(ash.particleNum).toBe(carried);
        renderer.dispose();
    });

    it("spares what a cleared parent system's emissions laid from the parents born after it", () => {
        const target = child();
        const parent = parentOf(target, SubParticleEmitMode.Birth, true, [burst(0), burst(0.5)]);
        const renderer = play(parent, target);
        run(renderer, 10);
        parent.clear();
        const laid = target.particleNum;
        expect(laid).toBeGreaterThan(0);
        const frames = new Set(byFrame(target).keys());
        for (let i = 0; i < 40 && parent.particleNum === 0; i++) renderer.update(STEP);
        expect(parent.particleNum).toBe(1);
        run(renderer, 2);
        for (const frame of byFrame(target).keys()) {
            if (frames.has(frame)) expect(byFrame(target).get(frame)).toBe(laid);
        }
        kill(parent);
        run(renderer, 2);
        expect(target.particleNum).toBe(laid);
        renderer.dispose();
    });

    it('ends what a parent carried when a ring buffer replaces it', () => {
        const target = child();
        const parent = system({
            duration: 10,
            looping: false,
            startLife: new ConstantValue(0.1),
            maxParticles: 1,
            ringBufferMode: 'loopUntilReplaced',
            emissionBursts: [burst(0), burst(0.3)],
        });
        parent.addBehavior(
            new EmitSubParticleSystem(parent, false, target.emitter, SubParticleEmitMode.Birth, 1, [], true)
        );
        const renderer = play(parent, target);
        run(renderer, 15);
        expect(byFrame(target).size).toBe(1);
        const first = [...byFrame(target).keys()][0];
        run(renderer, 10);
        expect(parent.particleNum).toBe(1);
        expect(byFrame(target).has(first)).toBe(false);
        expect(target.particleNum).toBeGreaterThan(0);
        renderer.dispose();
    });

    it('ends a carried trail, leaving its ribbon to empty', () => {
        const target = child({renderMode: RenderMode.Trail, emissionOverTime: new ConstantValue(0)});
        target.emissionBursts = [burst(0)];
        const parent = parentOf(target, SubParticleEmitMode.Birth, true);
        const renderer = play(parent, target);
        run(renderer, 10);
        expect(target.particleNum).toBe(1);
        kill(parent);
        run(renderer, 2);
        const trail = target.particles[0] as TrailParticle;
        expect(target.particleNum).toBe(1);
        expect(trail.age).toBeGreaterThanOrEqual(trail.life);
        expect(trail.historyCount).toBeGreaterThan(0);
        run(renderer, 120);
        expect(target.particleNum).toBe(0);
        renderer.dispose();
    });

    it('leaves a Death emission alone, its parent already gone', () => {
        const target = child({duration: 0.5, looping: false});
        const parent = parentOf(target, SubParticleEmitMode.Death, true);
        parent.startLife = new ConstantValue(0.1);
        const renderer = play(parent, target);
        run(renderer, 20);
        expect(parent.particleNum).toBe(0);
        expect(target.particleNum).toBeGreaterThan(0);
        renderer.dispose();
    });
});

describe("the sub emitter's dieWithParent", () => {
    function emitter(dieWithParent: boolean): EmitSubParticleSystem {
        const target = child();
        const parent = system();
        return new EmitSubParticleSystem(
            parent,
            false,
            target.emitter,
            SubParticleEmitMode.Birth,
            1,
            [],
            dieWithParent
        );
    }

    it('is off by default and written only when on', () => {
        const target = child();
        const parent = system();
        const plain = new EmitSubParticleSystem(parent, false, target.emitter);
        expect(plain.dieWithParent).toBe(false);
        expect('dieWithParent' in plain.toJSON()).toBe(false);
        expect(emitter(true).toJSON().dieWithParent).toBe(true);
    });

    it('reads back from JSON, only a true counting', () => {
        const parent = system();
        const json = emitter(true).toJSON();
        expect((EmitSubParticleSystem.fromJSON(json, parent) as EmitSubParticleSystem).dieWithParent).toBe(true);
        const loose = {...json, dieWithParent: 'yes'} as unknown as EmitSubParticleSystemJSON;
        expect((EmitSubParticleSystem.fromJSON(loose, parent) as EmitSubParticleSystem).dieWithParent).toBe(false);
    });

    it('is kept by a clone', () => {
        expect((emitter(true).clone() as EmitSubParticleSystem).dieWithParent).toBe(true);
        expect((emitter(false).clone() as EmitSubParticleSystem).dieWithParent).toBe(false);
    });
});
