import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {Scene} from '@babylonjs/core/scene';
import {
    Bezier,
    ColorOverLife,
    ConeEmitter,
    ConstantColor,
    ConstantValue,
    CustomData,
    EmitSubParticleSystem,
    Gradient,
    IntervalValue,
    OrbitOverLife,
    PiecewiseBezier,
    Quaternion,
    SizeOverLife,
    SpeedOverLife,
    SubParticleEmitMode,
    Vector3,
    Vector4,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import type {ParticleEmitter} from '../src/ParticleEmitter';
import type {ParticleSystemParameters} from '../src/ParticleSystem';
import {ParticleSystem} from '../src/ParticleSystem';
import {RenderMode} from '../src/VFXBatch';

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

const STEP = 1 / 60;

function system(parameters: Partial<ParticleSystemParameters> = {}): ParticleSystem {
    return new ParticleSystem({
        scene,
        duration: 1,
        looping: true,
        worldSpace: true,
        startLife: new ConstantValue(2),
        startSpeed: new ConstantValue(3),
        startSize: new ConstantValue(1),
        startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
        emissionOverTime: new ConstantValue(0),
        emissionBursts: [],
        // Straight along the emitter's +Z.
        shape: new ConeEmitter({radius: 0, angle: 0}),
        texture: null,
        ...parameters,
    });
}

/** Moves, turns a quarter about Y and doubles the emitter, so a missed conversion shows. */
function placed(ps: ParticleSystem): ParticleSystem {
    ps.emitter.position.set(5, 1, -2);
    ps.emitter.rotation.y = Math.PI / 2;
    ps.emitter.scaling.set(2, 2, 2);
    return ps;
}

function close(v: {x: number; y: number; z: number}, x: number, y: number, z: number): void {
    expect(v.x).toBeCloseTo(x, 5);
    expect(v.y).toBeCloseTo(y, 5);
    expect(v.z).toBeCloseTo(z, 5);
}

describe('emitParticles', () => {
    test('emits the count at once, rounded down, without a step', () => {
        const ps = system();
        ps.emitParticles(3.9);
        expect(ps.particleNum).toBe(3);
    });

    test.each([0, 0.5, -2, Number.NaN, Infinity])('emits nothing for a count of %p', (count) => {
        const ps = system();
        ps.emitParticles(count);
        expect(ps.particleNum).toBe(0);
    });

    test('is not scaled by the quality factor or the emission multiplier', () => {
        const ps = system();
        ps.setQualityFactor(0.1);
        ps.emissionMultiplier = 0;
        ps.emitParticles(4);
        expect(ps.particleNum).toBe(4);
    });

    test('leaves the system its own emission: time, bursts and rate', () => {
        const ps = system({
            emissionBursts: [{time: 0.5, count: new ConstantValue(2), cycle: 1, interval: 0, probability: 1}],
        });
        ps.update(STEP);
        const time = ps.time;
        ps.emitParticles(5);
        expect(ps.time).toBe(time);
        for (let i = 0; i < 40; i++) ps.update(STEP);
        expect(ps.particleNum).toBe(7);
    });

    test('without params places them with the shape, from where the emitter stands at the call', () => {
        const ps = placed(system());
        ps.emitParticles(1);
        const p = ps.particles[0];
        close(p.position, 5, 1, -2);
        // The point shape sends along its +Z, turned to +X, at a start speed of 3 times the scale.
        close(p.velocity, 6, 0, 0);
        expect(p.life).toBe(2);
    });

    test('a position in a world-space system is a world point, whatever the emitter', () => {
        const ps = placed(system());
        ps.emitParticles(2, {position: {x: 1, y: 2, z: 3}});
        close(ps.particles[0].position, 1, 2, 3);
        close(ps.particles[1].position, 1, 2, 3);
    });

    test("a position in a local system is in the emitter's own axes", () => {
        const ps = placed(system({worldSpace: false}));
        ps.emitParticles(1, {position: {x: 1, y: 2, z: 3}});
        close(ps.particles[0].position, 1, 2, 3);
    });

    test('applyShapeToPosition adds the position to where the shape puts it', () => {
        const ps = placed(system());
        ps.emitParticles(1, {position: {x: 1, y: 0, z: 0}, applyShapeToPosition: true});
        // The emitter's point plus a world offset, not turned or scaled by it.
        close(ps.particles[0].position, 6, 1, -2);

        const local = system({worldSpace: false});
        local.emitParticles(1, {position: {x: 0, y: 4, z: 0}, applyShapeToPosition: true});
        close(local.particles[0].position, 0, 4, 0);
    });

    test('a velocity replaces the shape direction and the start speed, in the simulation space', () => {
        const ps = placed(system());
        ps.emitParticles(1, {velocity: {x: 0, y: -4, z: 0}});
        const p = ps.particles[0];
        close(p.velocity, 0, -4, 0);
        expect(p.startSpeed).toBeCloseTo(2, 5);
        // Measured in the emitter's axes, scaled 2: 4 world units a second are 2 of its own.

        const local = system({worldSpace: false});
        local.emitParticles(1, {velocity: {x: 1, y: 0, z: 0}});
        close(local.particles[0].velocity, 1, 0, 0);
        expect(local.particles[0].startSpeed).toBe(1);
    });

    test('the speed behaviors scale an overridden velocity, not the start speed it replaced', () => {
        const ps = system({worldSpace: false, startSpeed: new ConstantValue(100)});
        ps.addBehavior(new SpeedOverLife(new PiecewiseBezier([[new Bezier(0.5, 0.5, 0.5, 0.5), 0]])));
        ps.emitParticles(1, {velocity: {x: 0, y: 2, z: 0}});
        ps.update(STEP);
        close(ps.particles[0].position, 0, STEP, 0);
    });

    test('a billboard aligned to its direction faces the overridden velocity', () => {
        const ps = system({worldSpace: false, alignToDirection: true});
        ps.emitParticles(1, {velocity: {x: 1, y: 0, z: 0}});
        expect(ps.particles[0].rotation as number).toBeCloseTo(-Math.PI / 2, 5);
    });

    test('a mesh aligned to its direction in world space faces the overridden world velocity', () => {
        const ps = placed(system({renderMode: RenderMode.Mesh, alignToDirection: true}));
        ps.emitParticles(1, {velocity: {x: 0, y: 0, z: -3}});
        const forward = new Vector3(0, 0, 1).applyQuaternion(ps.particles[0].rotation as Quaternion);
        close(forward, 0, 0, -1);
    });

    test("an emission rotation axis keeps an overridden velocity's speed", () => {
        const ps = system({
            worldSpace: false,
            renderMode: RenderMode.Mesh,
            rotationAxis: 'emission',
            startSpeed: new ConstantValue(5),
        });
        ps.emitParticles(1, {velocity: {x: 2, y: 0, z: 0}});
        const p = ps.particles[0];
        close(p.velocity, 2, 0, 0);
        // Square to Z and to the way it moves.
        close(p.rotationAxis!, 0, 1, 0);
    });

    test('lifetime, size and colour replace what the start settings roll', () => {
        const ps = system({startLife: new IntervalValue(1, 3)});
        ps.emitParticles(1, {startLifetime: 0.25, startSize: 4, startColor: {r: 1, g: 0.5, b: 0, a: 0.5}});
        const p = ps.particles[0];
        expect(p.life).toBe(0.25);
        close(p.startSize, 4, 4, 4);
        expect([p.startColor.x, p.startColor.y, p.startColor.z, p.startColor.w]).toEqual([1, 0.5, 0, 0.5]);
        expect([p.color.x, p.color.y, p.color.z, p.color.w]).toEqual([1, 0.5, 0, 0.5]);
    });

    test("the emitter's scale still applies to an overridden size in world space", () => {
        const ps = placed(system());
        ps.emitParticles(1, {startSize: 3});
        close(ps.particles[0].startSize, 6, 6, 6);
    });

    test.each([
        ['a lifetime of 0', {startLifetime: 0}],
        ['a negative size', {startSize: -1}],
        ['a NaN position', {position: {x: Number.NaN, y: 0, z: 0}}],
        ['an infinite velocity', {velocity: {x: 0, y: Infinity, z: 0}}],
        ['a colour with NaN', {startColor: {r: 1, g: 1, b: Number.NaN, a: 1}}],
    ])('counts %s as left out', (_name, params) => {
        const ps = placed(system());
        ps.emitParticles(1, params);
        const p = ps.particles[0];
        expect(p.life).toBe(2);
        close(p.startSize, 2, 2, 2);
        close(p.position, 5, 1, -2);
        close(p.velocity, 6, 0, 0);
        expect([p.color.x, p.color.y, p.color.z, p.color.w]).toEqual([1, 1, 1, 1]);
    });

    test('one call reuses its scratch: a later call with fewer params sets only those', () => {
        const ps = system({worldSpace: false});
        ps.emitParticles(1, {position: {x: 1, y: 1, z: 1}, startLifetime: 0.5});
        ps.emitParticles(1, {startSize: 2});
        const second = ps.particles[1];
        close(second.position, 0, 0, 0);
        expect(second.life).toBe(2);
        close(second.startSize, 2, 2, 2);
    });

    test('a world-space emitter scaled to nothing still places them exactly, never at NaN', () => {
        const ps = system();
        ps.emitter.position.set(1, 0, 0);
        ps.emitter.scaling.set(0, 0, 0);
        ps.emitParticles(1, {position: {x: 4, y: 4, z: 4}, velocity: {x: 1, y: 0, z: 0}});
        const p = ps.particles[0];
        close(p.position, 4, 4, 4);
        close(p.velocity, 1, 0, 0);
    });

    test('a full system emits only what it has room for', () => {
        const ps = system({maxParticles: 3});
        ps.emitParticles(2);
        ps.emitParticles(5);
        expect(ps.particleNum).toBe(3);
    });

    test('particles of a paused system stay where they start until it plays', () => {
        const ps = system({worldSpace: false});
        ps.pause();
        ps.emitParticles(1, {velocity: {x: 1, y: 0, z: 0}});
        ps.update(STEP);
        close(ps.particles[0].position, 0, 0, 0);
        ps.play();
        ps.update(STEP);
        expect(ps.particles[0].position.x).toBeGreaterThan(0);
    });

    test('a disposed system emits nothing', () => {
        const ps = system();
        ps.dispose();
        ps.emitParticles(3);
        expect(ps.particleNum).toBe(0);
    });

    test('keeps a finished system alive until its particles die', () => {
        const ps = system({looping: false, duration: 0.1, startLife: new ConstantValue(0.5)});
        let finished = 0;
        ps.addEventListener('finished', () => finished++);
        for (let i = 0; i < 12; i++) ps.update(STEP);
        expect(finished).toBe(1);
        ps.emitParticles(1);
        expect(ps.isFinished()).toBe(false);
        for (let i = 0; i < 40; i++) ps.update(STEP);
        expect(ps.particleNum).toBe(0);
        expect(finished).toBe(2);
    });

    test("an emitted particle starts its Birth sub emitter where it starts, on the child's own timeline", () => {
        const renderer = new BatchedRenderer('emit', scene);
        const child = system({
            onlyUsedByOther: true,
            startSpeed: new ConstantValue(0),
            emissionBursts: [
                {time: 0, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1},
                {time: 0.25, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1},
            ],
        });
        const driver = system({
            worldSpace: false,
            startSpeed: new ConstantValue(0),
            startLife: new ConstantValue(1),
        });
        driver.addBehavior(
            new EmitSubParticleSystem(driver, false, child.emitter as ParticleEmitter, SubParticleEmitMode.Birth)
        );
        renderer.addSystem(driver);
        renderer.addSystem(child);

        driver.emitParticles(1, {position: {x: 3, y: 0, z: 0}});
        // As for any parent particle: the driver's step starts the emission, the next one spawns.
        renderer.update(STEP);
        renderer.update(STEP);
        expect(child.particleNum).toBe(1);
        close(child.particles[0].position, 3, 0, 0);

        for (let i = 0; i < 6; i++) renderer.update(STEP);
        driver.emitParticles(1, {position: {x: -3, y: 0, z: 0}});
        for (let i = 0; i < 30; i++) renderer.update(STEP);
        // Each cell ran both bursts on its own clock.
        expect(child.particleNum).toBe(4);
        const xs = child.particles
            .slice(0, child.particleNum)
            .map((p) => Math.round(p.position.x))
            .sort();
        expect(xs).toEqual([-3, -3, 3, 3]);
    });

    describe('off screen', () => {
        let camera: FreeCamera;

        beforeEach(() => {
            camera = new FreeCamera('cam', new BVector3(0, 0, -10), scene);
            camera.setTarget(BVector3.Zero());
        });

        /** A system off screen: its one particle far behind the camera, so it is culled. */
        function culledSystem(renderer: BatchedRenderer, cullingMode: 'pause' | 'pauseAndCatchUp'): ParticleSystem {
            const ps = system({cullingMode, startSpeed: new ConstantValue(0), startLife: new ConstantValue(10)});
            renderer.addSystem(ps);
            ps.emitParticles(1, {position: {x: 0, y: 0, z: -1000}});
            for (let i = 0; i < 5; i++) renderer.update(STEP);
            expect(ps.culled).toBe(true);
            return ps;
        }

        test('a paused system looks again, so particles emitted in view run and draw', () => {
            const renderer = new BatchedRenderer('pause', scene);
            const ps = culledSystem(renderer, 'pause');
            ps.emitParticles(1, {position: {x: 0, y: 0, z: 0}});
            for (let i = 0; i < 3; i++) renderer.update(STEP);
            expect(ps.culled).toBe(false);
            expect(ps.particles[1].age).toBeCloseTo(3 * STEP, 6);
            renderer.dispose();
        });

        test('one that catches up runs the time it owes before the new particles are born', () => {
            const renderer = new BatchedRenderer('catch up', scene);
            renderer.catchUpBudgetMs = Infinity;
            const ps = culledSystem(renderer, 'pauseAndCatchUp');
            const old = ps.particles[0];
            // Frozen while culled, the time owed.
            expect(old.age).toBeLessThan(5 * STEP - 1e-6);
            ps.emitParticles(1, {position: {x: 0, y: 0, z: 0}});
            expect(old.age).toBeCloseTo(5 * STEP, 6);
            renderer.update(STEP);
            expect(ps.particles[1].age).toBeCloseTo(STEP, 6);
            renderer.dispose();
        });

        test('one in a renderer catches up on the budget of the renderer, and drops the steps past it', () => {
            const renderer = new BatchedRenderer('catch up budget', scene);
            renderer.catchUpBudgetMs = 0;
            const ps = culledSystem(renderer, 'pauseAndCatchUp');
            const old = ps.particles[0];
            const frozen = old.age;
            ps.emitParticles(1, {position: {x: 0, y: 0, z: 0}});
            // The first owed step always runs; the budget is spent by then.
            expect(old.age).toBeCloseTo(frozen + STEP, 6);
            renderer.update(STEP);
            expect(ps.particles[1].age).toBeCloseTo(STEP, 6);
            renderer.dispose();
        });
    });

    describe.each([
        [120, 1],
        [144, 1],
        [60, 0.2],
    ])('on a display of %d Hz, at a playback speed of %d', (hz, playbackSpeed) => {
        /** What the batch draws of `ps`: each particle's place, size and alpha. */
        const drawn = (renderer: BatchedRenderer, ps: ParticleSystem) => {
            const {offsetBuffer, sizeBuffer, colorBuffer} = renderer.batches[0] as unknown as Record<
                string,
                Float32Array
            >;
            return Array.from({length: ps.particleNum}, (_, i) => ({
                particle: ps.particles[i],
                at: Array.from(offsetBuffer.subarray(i * 3, i * 3 + 3)),
                size: sizeBuffer[i * 3],
                alpha: colorBuffer[i * 4 + 3],
            }));
        };

        test('draws them where and as they are born until their first step, whoever had their place before', () => {
            const renderer = new BatchedRenderer('between steps', scene);
            const curve = (from: number, to: number) => new PiecewiseBezier([[new Bezier(from, from, to, to), 0]]);
            const ps = system({
                startLife: new ConstantValue(0.06),
                renderMode: RenderMode.StretchedBillBoard,
                rendererEmitterSettings: {speedFactor: 1},
                behaviors: [
                    new SizeOverLife(curve(1, 5)),
                    new ColorOverLife(
                        new Gradient(
                            [[{r: 1, g: 1, b: 1}, 0]],
                            [
                                [1, 0],
                                [0, 1],
                            ]
                        )
                    ),
                    new OrbitOverLife(new ConstantValue(5)),
                    new CustomData({custom1: {x: curve(0, 9)}}),
                ],
            });
            ps.playbackSpeed = playbackSpeed;
            renderer.addSystem(ps);
            let born = 0;
            for (let frame = 0; frame < 200; frame++) {
                renderer.update(1 / hz);
                if (frame % 7 === 0) {
                    ps.emitParticles(1, {position: {x: (frame * 37) % 50, y: 3, z: 0}, startSize: 0.5});
                }
                renderer.refreshBatches();
                for (const {particle, at, size, alpha} of drawn(renderer, ps)) {
                    if (particle.age > 0) continue;
                    born++;
                    close(particle.position, at[0], at[1], at[2]);
                    expect([size, alpha]).toEqual([0.5, 1]);
                }
            }
            expect(born).toBeGreaterThanOrEqual(29);
            renderer.dispose();
        });

        test('draws the splash of a system on another clock where it is born', () => {
            const renderer = new BatchedRenderer('another clock', scene);
            const still = {startSpeed: new ConstantValue(0), playbackSpeed};
            const splash = system({...still, startLife: new ConstantValue(0.07)});
            splash.emissionBursts = [{time: 0, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1}];
            const drops = system({...still, startLife: new ConstantValue(0.05), renderMode: RenderMode.Mesh});
            drops.addBehavior(
                new EmitSubParticleSystem(drops, false, splash.emitter as ParticleEmitter, SubParticleEmitMode.Death)
            );
            renderer.addSystem(drops);
            let seen = 0;
            for (let frame = 0; frame < 200; frame++) {
                if (frame === 3) renderer.addSystem(splash);
                if (frame % 5 === 0) drops.emitParticles(1, {position: {x: (frame * 37) % 50, y: 3, z: 0}});
                renderer.update(1 / hz);
                const batch = renderer.batches.find((each) => each.systems.has(splash));
                if (batch === undefined) continue;
                const {offsetBuffer} = batch as unknown as {offsetBuffer: Float32Array};
                for (let i = 0; i < splash.particleNum; i++, seen++) {
                    const [x, y, z] = offsetBuffer.subarray(i * 3, i * 3 + 3);
                    close(splash.particles[i].position, x, y, z);
                }
            }
            expect(seen).toBeGreaterThan(100);
            renderer.dispose();
        });
    });

    test("from the system's own particleDied listener, the particles are born after the step", () => {
        const ps = system({worldSpace: false, startSpeed: new ConstantValue(0), startLife: new ConstantValue(0.05)});
        let reborn = 0;
        ps.addEventListener('particleDied', () => {
            if (reborn++ < 4) ps.emitParticles(1, {position: {x: 2, y: 0, z: 0}, startLifetime: 1});
        });
        ps.emitParticles(4);
        for (let i = 0; i < 6; i++) ps.update(STEP);
        expect(reborn).toBe(4);
        expect(ps.particleNum).toBe(4);
        for (let i = 0; i < 4; i++) close(ps.particles[i].position, 2, 0, 0);
    });

    test('calls deferred in one step reuse their entries in the next', () => {
        const ps = system({worldSpace: false, startLife: new ConstantValue(0.05)});
        let calls = 0;
        ps.addEventListener('particleDied', () => {
            calls++;
            if (calls <= 2) ps.emitParticles(1, {startLifetime: calls === 1 ? 0.05 : 1});
        });
        ps.emitParticles(1);
        for (let i = 0; i < 12; i++) ps.update(STEP);
        expect(calls).toBe(2);
        expect(ps.particleNum).toBe(1);
        expect(ps.particles[0].life).toBe(1);
    });

    test("a world-space trail keeps an offset added to the shape's position in its local origin", () => {
        const ps = system({
            renderMode: RenderMode.Trail,
            rendererEmitterSettings: {followLocalOrigin: true},
            startSpeed: new ConstantValue(0),
        });
        ps.emitter.position.set(1, 0, 0);
        ps.emitParticles(1, {position: {x: 0, y: 3, z: 0}, applyShapeToPosition: true});
        close(ps.particles[0].position, 1, 3, 0);
        ps.update(STEP);
        close(ps.particles[0].position, 1, 3, 0);
    });
});
