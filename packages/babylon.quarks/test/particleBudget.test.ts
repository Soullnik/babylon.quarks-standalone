import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Scene} from '@babylonjs/core/scene';
import {
    ConstantColor,
    ConstantValue,
    EmitSubParticleSystem,
    IntervalValue,
    PointEmitter,
    SubParticleEmitMode,
    Vector4,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem} from '../src/ParticleSystem';
import {RenderMode} from '../src/VFXBatch';

let engine: NullEngine;
let scene: Scene;

beforeAll(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
});

afterAll(() => {
    scene.dispose();
    engine.dispose();
});

const STEP = 1 / 60;

/** A system that keeps `rate` particles a second alive for a second each on average: `rate` alive at rest. */
function streamSystem(rate: number): ParticleSystem {
    return new ParticleSystem({
        scene,
        duration: 1,
        looping: true,
        startLife: new IntervalValue(0.7, 1.3),
        startSpeed: new ConstantValue(0),
        startSize: new ConstantValue(1),
        startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
        emissionOverTime: new ConstantValue(rate),
        shape: new PointEmitter(),
        renderMode: RenderMode.BillBoard,
    });
}

function burstSystem(count: number, onlyUsedByOther = false): ParticleSystem {
    return new ParticleSystem({
        scene,
        onlyUsedByOther,
        duration: 1,
        looping: false,
        startLife: new ConstantValue(5),
        startSpeed: new ConstantValue(0),
        startSize: new ConstantValue(1),
        startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
        emissionOverTime: new ConstantValue(0),
        emissionBursts: [{time: 0, count: new ConstantValue(count), cycle: 1, interval: 0, probability: 1}],
        shape: new PointEmitter(),
        renderMode: RenderMode.BillBoard,
    });
}

function crowd(renderer: BatchedRenderer, systems: number, rate: number): ParticleSystem[] {
    const list: ParticleSystem[] = [];
    for (let i = 0; i < systems; i++) {
        const system = streamSystem(rate);
        renderer.addSystem(system);
        list.push(system);
    }
    return list;
}

function run(renderer: BatchedRenderer, seconds: number): void {
    for (let t = 0; t < seconds - 1e-9; t += STEP) {
        renderer.update(STEP);
    }
}

function live(systems: ParticleSystem[]): number {
    return systems.reduce((sum, system) => sum + system.particleNum, 0);
}

function dispose(renderer: BatchedRenderer, systems: ParticleSystem[]): void {
    for (const system of systems) {
        system.dispose();
    }
    renderer.dispose();
}

describe('particle budget', () => {
    it('is off by default: every system emits at its full rate', () => {
        const renderer = new BatchedRenderer('budget-off', scene);
        const systems = crowd(renderer, 10, 200);
        run(renderer, 2);
        const state = renderer.getParticleBudgetState();
        expect(state.enabled).toBe(false);
        expect(state.currentScale).toBe(1);
        expect(state.liveParticles).toBe(live(systems));
        expect(live(systems)).toBeGreaterThan(1900);
        expect(systems[0].emissionFactor()).toBe(1);
        dispose(renderer, systems);
    });

    it('holds the live particles of all its systems near the budget, thinning each alike', () => {
        const renderer = new BatchedRenderer('budget-hold', scene);
        renderer.configureParticleBudget({targetParticles: 500});
        const systems = crowd(renderer, 10, 200);
        run(renderer, 4);
        const total = live(systems);
        // 2000 alive without the budget; with it, emission and deaths balance near 460 at a
        // scale near 0.23 (L = 2000 s, s falling from 1 at 250 to 0.1 at 500).
        expect(total).toBeGreaterThan(420);
        expect(total).toBeLessThan(500);
        const scale = renderer.getParticleBudgetState().currentScale;
        expect(scale).toBeGreaterThan(0.15);
        expect(scale).toBeLessThan(0.32);
        const mean = total / systems.length;
        for (const system of systems) {
            expect(Math.abs(system.particleNum - mean)).toBeLessThan(mean * 0.3);
        }
        dispose(renderer, systems);
    });

    it('cuts the scale at once when the crowd comes, and lets what is alive play out', () => {
        const renderer = new BatchedRenderer('budget-cut', scene);
        renderer.configureParticleBudget({targetParticles: 100});
        const burst = burstSystem(1000);
        renderer.addSystem(burst);
        renderer.update(STEP);
        expect(burst.particleNum).toBe(1000);
        expect(renderer.getParticleBudgetState().currentScale).toBeCloseTo(0.1, 5);
        dispose(renderer, [burst]);
    });

    it('thins bursts as it thins rates', () => {
        const renderer = new BatchedRenderer('budget-burst', scene);
        renderer.configureParticleBudget({targetParticles: 1000, minScale: 0.5});
        const filler = burstSystem(4000);
        renderer.addSystem(filler);
        renderer.update(STEP);
        expect(renderer.getParticleBudgetState().currentScale).toBe(0.5);
        const burst = burstSystem(1000);
        renderer.addSystem(burst);
        renderer.update(STEP);
        expect(burst.particleNum).toBe(500);
        dispose(renderer, [filler, burst]);
    });

    it('never thins below minScale', () => {
        const renderer = new BatchedRenderer('budget-floor', scene);
        renderer.configureParticleBudget({targetParticles: 0, minScale: 0.2});
        const systems = crowd(renderer, 2, 100);
        run(renderer, 1);
        expect(renderer.getParticleBudgetState().currentScale).toBeCloseTo(0.2, 10);
        dispose(renderer, systems);
    });

    it('reads the scale off the count, evenly from thinningStart down to minScale', () => {
        const renderer = new BatchedRenderer('budget-linear', scene);
        renderer.configureParticleBudget({targetParticles: 1000, minScale: 0.2, thinningStart: 0.5});
        const burst = burstSystem(750);
        renderer.addSystem(burst);
        renderer.update(STEP);
        expect(renderer.getParticleBudgetState().currentScale).toBeCloseTo(0.6, 10);
        renderer.configureParticleBudget({thinningStart: 0.8});
        renderer.update(STEP);
        expect(renderer.getParticleBudgetState().currentScale).toBe(1);
        dispose(renderer, [burst]);
    });

    it('with thinningStart 1, emits in full under targetParticles and at minScale from it', () => {
        const renderer = new BatchedRenderer('budget-step', scene);
        renderer.configureParticleBudget({targetParticles: 750, minScale: 0.3, thinningStart: 1});
        const burst = burstSystem(749);
        renderer.addSystem(burst);
        renderer.update(STEP);
        expect(renderer.getParticleBudgetState().currentScale).toBe(1);
        renderer.configureParticleBudget({targetParticles: 749});
        renderer.update(STEP);
        expect(renderer.getParticleBudgetState().currentScale).toBeCloseTo(0.3, 10);
        dispose(renderer, [burst]);
    });

    it('puts emission back in full once the crowd is gone', () => {
        const renderer = new BatchedRenderer('budget-recover', scene);
        renderer.configureParticleBudget({targetParticles: 100});
        const systems = crowd(renderer, 4, 200);
        run(renderer, 1);
        expect(renderer.getParticleBudgetState().currentScale).toBeLessThan(0.5);
        // Parked, as a pool parks an effect: its particles no longer count.
        for (const system of systems) {
            system.emitter.setEnabled(false);
        }
        renderer.update(STEP);
        expect(renderer.getParticleBudgetState()).toMatchObject({liveParticles: 0, currentScale: 1});
        dispose(renderer, systems);
    });

    it('multiplies with the quality factor and the system emission multiplier', () => {
        const renderer = new BatchedRenderer('budget-multiply', scene);
        renderer.configureParticleBudget({targetParticles: 10, minScale: 0.25});
        const systems = crowd(renderer, 1, 600);
        run(renderer, 0.5);
        expect(renderer.getParticleBudgetState().currentScale).toBe(0.25);
        systems[0].setQualityFactor(0.5);
        systems[0].emissionMultiplier = 2;
        expect(systems[0].emissionFactor()).toBeCloseTo(0.25, 10);
        dispose(renderer, systems);
    });

    it('turned off, puts every system back at its full rate', () => {
        const renderer = new BatchedRenderer('budget-disable', scene);
        renderer.configureParticleBudget({targetParticles: 10});
        const systems = crowd(renderer, 2, 300);
        run(renderer, 0.5);
        expect(systems[0].emissionFactor()).toBeLessThan(1);
        renderer.disableParticleBudget();
        expect(renderer.getParticleBudgetState()).toMatchObject({enabled: false, currentScale: 1});
        expect(systems[0].emissionFactor()).toBe(1);
        run(renderer, 0.5);
        expect(renderer.getParticleBudgetState().currentScale).toBe(1);
        dispose(renderer, systems);
    });

    it('frees a system taken out of the renderer from its budget', () => {
        const renderer = new BatchedRenderer('budget-delete', scene);
        renderer.configureParticleBudget({targetParticles: 10});
        const systems = crowd(renderer, 1, 300);
        run(renderer, 0.5);
        expect(systems[0].emissionFactor()).toBeLessThan(1);
        renderer.deleteSystem(systems[0]);
        expect(systems[0]._renderer).toBeUndefined();
        expect(systems[0].emissionFactor()).toBe(1);
        // A settings change, taken in its next step, no longer puts it back.
        systems[0].blending = 2;
        systems[0].update(STEP);
        expect(renderer.batches.some((batch) => batch.systems.has(systems[0]))).toBe(false);
        dispose(renderer, systems);
    });

    it('keeps options left out, ignores negative or NaN ones, and reads minScale up to 1', () => {
        const renderer = new BatchedRenderer('budget-options', scene);
        renderer.configureParticleBudget();
        expect(renderer.getParticleBudgetState()).toMatchObject({
            enabled: true,
            targetParticles: 4000,
            minScale: 0.1,
            thinningStart: 0.5,
            currentScale: 1,
        });
        renderer.configureParticleBudget({targetParticles: -1, minScale: NaN, thinningStart: 0.25});
        expect(renderer.getParticleBudgetState()).toMatchObject({
            targetParticles: 4000,
            minScale: 0.1,
            thinningStart: 0.25,
        });
        renderer.configureParticleBudget({targetParticles: 250.7, minScale: 3, thinningStart: 2});
        expect(renderer.getParticleBudgetState()).toMatchObject({targetParticles: 250, minScale: 1, thinningStart: 1});
        // From plain JavaScript: null is no number, though `null >= 0` holds.
        renderer.configureParticleBudget({targetParticles: null as unknown as number});
        expect(renderer.getParticleBudgetState().targetParticles).toBe(250);
        renderer.dispose();
    });

    it('leaves out the frozen particles of a paused system', () => {
        const renderer = new BatchedRenderer('budget-paused', scene);
        renderer.configureParticleBudget({targetParticles: 500});
        const frozen = burstSystem(500);
        renderer.addSystem(frozen);
        renderer.update(STEP);
        expect(renderer.getParticleBudgetState().currentScale).toBeCloseTo(0.1, 10);
        frozen.pause();
        const systems = crowd(renderer, 1, 100);
        run(renderer, 2);
        expect(frozen.particleNum).toBe(500);
        expect(renderer.getParticleBudgetState()).toMatchObject({
            currentScale: 1,
            liveParticles: systems[0].particleNum,
        });
        expect(systems[0].particleNum).toBeGreaterThan(80);
        dispose(renderer, [frozen, ...systems]);
    });

    it('thins the effects of a crowd started on one frame, after the first', () => {
        const renderer = new BatchedRenderer('budget-crowd', scene);
        renderer.configureParticleBudget({targetParticles: 300, minScale: 0.1});
        const bursts = Array.from({length: 10}, () => burstSystem(100));
        for (const burst of bursts) {
            renderer.addSystem(burst);
        }
        renderer.update(STEP);
        const counts = bursts.map((burst) => burst.particleNum);
        expect(Math.max(...counts)).toBe(100);
        expect(Math.min(...counts)).toBeLessThanOrEqual(11);
        // 1000 without the budget.
        expect(live(bursts)).toBeLessThan(500);
        dispose(renderer, bursts);
    });

    it('thins a crowd whose particles sub emitters spawn, as they are born', () => {
        const renderer = new BatchedRenderer('budget-sub', scene);
        renderer.configureParticleBudget({targetParticles: 200, minScale: 0.1});
        const all: ParticleSystem[] = [];
        const debris: ParticleSystem[] = [];
        for (let i = 0; i < 10; i++) {
            const parent = burstSystem(1);
            const child = burstSystem(100, true);
            parent.addBehavior(new EmitSubParticleSystem(parent, false, child.emitter, SubParticleEmitMode.Birth, 1));
            renderer.addSystem(parent);
            renderer.addSystem(child);
            all.push(parent, child);
            debris.push(child);
        }
        run(renderer, 3 * STEP);
        const counts = debris.map((child) => child.particleNum);
        expect(Math.max(...counts)).toBe(100);
        // 1000 without the budget.
        expect(live(debris)).toBeLessThan(400);
        dispose(renderer, all);
    });

    it('lets a prewarm under the thinning start play in full', () => {
        const renderer = new BatchedRenderer('budget-prewarm', scene);
        renderer.configureParticleBudget({targetParticles: 1000});
        const systems: ParticleSystem[] = [];
        for (let i = 0; i < 2; i++) {
            const system = streamSystem(200);
            system.duration = 5;
            system.prewarm = true;
            renderer.addSystem(system);
            systems.push(system);
        }
        renderer.update(STEP);
        // About 200 each in a steady state, 400 together: under the 500 thinning starts at.
        for (const system of systems) {
            expect(system.particleNum).toBeGreaterThan(150);
        }
        dispose(renderer, systems);
    });

    it('thins short-lived systems alike, whatever their order of update', () => {
        const renderer = new BatchedRenderer('budget-short', scene);
        renderer.configureParticleBudget({targetParticles: 500});
        const systems: ParticleSystem[] = [];
        for (let i = 0; i < 10; i++) {
            const system = streamSystem(2000);
            system.startLife = new ConstantValue(0.1);
            renderer.addSystem(system);
            systems.push(system);
        }
        run(renderer, 1);
        const totals = systems.map(() => 0);
        for (let frame = 0; frame < 60; frame++) {
            renderer.update(STEP);
            systems.forEach((system, i) => (totals[i] += system.particleNum));
        }
        expect(Math.max(...totals) / Math.min(...totals)).toBeLessThan(1.3);
        dispose(renderer, systems);
    });

    it('is a target, not a cap: effects that ask for more even at minScale go past it', () => {
        const renderer = new BatchedRenderer('budget-target', scene);
        renderer.configureParticleBudget({targetParticles: 500, minScale: 0.5});
        const systems = crowd(renderer, 10, 200);
        run(renderer, 3);
        expect(renderer.getParticleBudgetState().currentScale).toBeCloseTo(0.5, 10);
        // Half of the 2000 asked for.
        expect(live(systems)).toBeGreaterThan(850);
        dispose(renderer, systems);
    });

    it('thins emission over distance too', () => {
        const renderer = new BatchedRenderer('budget-distance', scene);
        renderer.configureParticleBudget({targetParticles: 0, minScale: 0.25});
        const trail = streamSystem(0);
        trail.emissionOverDistance = new ConstantValue(100);
        trail.worldSpace = true;
        renderer.addSystem(trail);
        renderer.update(STEP);
        for (let i = 1; i <= 60; i++) {
            trail.emitter.position.x = i * 0.1;
            trail.emitter.computeWorldMatrix(true);
            renderer.update(STEP);
        }
        // 6 units at 100 a unit is 600 at full rate.
        expect(trail.particleNum).toBeGreaterThan(120);
        expect(trail.particleNum).toBeLessThan(180);
        dispose(renderer, [trail]);
    });
});
