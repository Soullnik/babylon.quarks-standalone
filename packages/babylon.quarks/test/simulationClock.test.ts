import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Scene} from '@babylonjs/core/scene';
import {Bezier, ConstantValue, IntervalValue, PiecewiseBezier, PointEmitter, SizeOverLife} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {RenderMode} from '../src/VFXBatch';
import {
    MAX_CATCH_UP_SECONDS,
    MAX_FRAME_SECONDS,
    MAX_STEPS_PER_FRAME,
    mergedSteps,
    SIMULATION_STEP,
    SimulationClock,
    validLongestStep,
} from '../src/system/SimulationClock';

describe('SimulationClock', () => {
    it('runs one step per 60 Hz frame and keeps the residual near zero', () => {
        const clock = new SimulationClock();
        let steps = 0;
        for (let i = 0; i < 600; i++) {
            steps += clock.accrue(1 / 60);
            expect(Math.abs(clock.residual)).toBeLessThan(1e-9);
        }
        expect(steps).toBe(600);
    });

    it('runs a step every other frame at exactly 120 Hz', () => {
        const clock = new SimulationClock();
        const pattern = Array.from({length: 6}, () => clock.accrue(1 / 120));
        expect(pattern).toEqual([0, 1, 0, 1, 0, 1]);
    });

    it('rounds to the nearest step, so a frame just short of one still runs it', () => {
        const clock = new SimulationClock();
        expect(clock.accrue(SIMULATION_STEP * 0.9)).toBe(1);
        expect(clock.residual).toBeCloseTo(-SIMULATION_STEP * 0.1, 12);
        expect(clock.accrue(SIMULATION_STEP * 0.4)).toBe(0);
    });

    it('caps the steps of one frame and drops the time it could not simulate', () => {
        const clock = new SimulationClock();
        expect(clock.accrue(1)).toBe(MAX_STEPS_PER_FRAME);
        expect(clock.residual).toBe(SIMULATION_STEP);
        clock.reset();
        expect(clock.residual).toBe(0);
    });

    it('raises the step cap with the playback speed', () => {
        const clock = new SimulationClock();
        expect(clock.accrue(1, 10)).toBe(60);
        expect(clock.accrue(2, 10)).toBe(MAX_STEPS_PER_FRAME * 10);
        expect(clock.accrue(1, 0.5)).toBe(MAX_STEPS_PER_FRAME);
    });

    it('clamps the host frame before scaling it by the playback speed', () => {
        expect(SimulationClock.frameSeconds(1 / 60, 10)).toBeCloseTo(1 / 6, 12);
        expect(SimulationClock.frameSeconds(5, 10)).toBe(MAX_FRAME_SECONDS * 10);
        expect(SimulationClock.frameSeconds(5, 0)).toBe(0);
        expect(SimulationClock.frameSeconds(NaN, 1)).toBe(0);
        expect(SimulationClock.frameSeconds(-1, 1)).toBe(0);
    });

    it('takes the steps off the clock before they run, so a dropped step is not carried', () => {
        const clock = new SimulationClock();
        const steps = clock.accrue(3 * SIMULATION_STEP);
        expect(steps).toBe(3);
        // Whether the caller runs 1 or 3 of them, the residual is the same.
        expect(clock.residual).toBeCloseTo(0, 12);
    });

    it('waits out the start delay and carries the rest of the frame that ends it', () => {
        const clock = new SimulationClock();
        clock.setStartDelay(0.25);
        expect(clock.delaying).toBe(true);
        expect(clock.consumeStartDelay(0.1)).toBe(0);
        expect(clock.consumeStartDelay(0.1)).toBe(0);
        expect(clock.consumeStartDelay(0.1)).toBeCloseTo(0.05, 12);
        expect(clock.delaying).toBe(false);
        expect(clock.consumeStartDelay(0.1)).toBe(0.1);
    });

    it('ends a delay with at most one frame of time, and ignores a negative or NaN delay', () => {
        const clock = new SimulationClock();
        clock.setStartDelay(0.05);
        expect(clock.consumeStartDelay(1)).toBe(MAX_FRAME_SECONDS);
        clock.setStartDelay(-1);
        expect(clock.delaying).toBe(false);
        clock.setStartDelay(NaN);
        expect(clock.delaying).toBe(false);
    });

    it('owes whole steps for time spent culled, up to the cap', () => {
        const clock = new SimulationClock();
        clock.deferCatchUp(0.5);
        clock.deferCatchUp(5);
        expect(clock.owesCatchUp).toBe(true);
        expect(clock.takeCatchUpSteps()).toBe(MAX_CATCH_UP_SECONDS * 60);
        expect(clock.owesCatchUp).toBe(false);
        clock.deferCatchUp(SIMULATION_STEP / 2);
        expect(clock.takeCatchUpSteps()).toBe(0);
        clock.deferCatchUp(1);
        clock.reset();
        expect(clock.owesCatchUp).toBe(false);
    });
});

describe('the longest step', () => {
    it('is no shorter than a step and no longer than a frame, and a step for what is no time', () => {
        expect(validLongestStep(0.05)).toBe(0.05);
        expect(validLongestStep(5)).toBe(MAX_FRAME_SECONDS);
        for (const wrong of [0, -1, 0.001, NaN, undefined as unknown as number]) {
            expect(validLongestStep(wrong)).toBe(SIMULATION_STEP);
        }
    });

    it('covers the time owed in as few steps as it allows', () => {
        expect([0, 1, 2, 3, 8].map((owed) => mergedSteps(owed, SIMULATION_STEP))).toEqual([0, 1, 2, 3, 8]);
        // Two of them in 1/30 s, though the division leaves a hair less.
        expect([0, 1, 2, 3, 8].map((owed) => mergedSteps(owed, 1 / 30))).toEqual([0, 1, 1, 2, 4]);
        expect([1, 3, 4, 8].map((owed) => mergedSteps(owed, 0.05))).toEqual([1, 1, 2, 3]);
        expect(mergedSteps(6, MAX_FRAME_SECONDS)).toBe(1);
        // Not a whole number of 1/60 s: two of 0.025 s.
        expect(mergedSteps(3, 0.03)).toBe(2);
    });
});

describe('the clock in a particle system', () => {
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

    function system(parameters: Partial<ParticleSystemParameters> = {}): ParticleSystem {
        return new ParticleSystem({
            scene,
            looping: false,
            duration: 1,
            startLife: new ConstantValue(0.5),
            startSpeed: new ConstantValue(0),
            emissionOverTime: new ConstantValue(60),
            shape: new PointEmitter(),
            ...parameters,
        });
    }

    describe('with longer steps allowed', () => {
        /** The ages and places of what a system has after `seconds`, and how many steps that took. */
        function after(seconds: number, frame: number, maxSimulationStep?: number) {
            const renderer = new BatchedRenderer('renderer', scene);
            if (maxSimulationStep !== undefined) {
                renderer.maxSimulationStep = maxSimulationStep;
            }
            const moving = system({
                seed: 3,
                duration: 10,
                startLife: new ConstantValue(4),
                startSpeed: new ConstantValue(2),
                emissionOverTime: new ConstantValue(20),
                emissionBursts: [{time: 0.2, count: new IntervalValue(3, 9), cycle: 1, interval: 0, probability: 1}],
            });
            moving.addBehavior(new SizeOverLife(new PiecewiseBezier([[new Bezier(2, 2, 2, 2), 0]])));
            renderer.addSystem(moving);
            let steps = 0;
            const run = moving['simulateStep'];
            moving['simulateStep'] = function (...args) {
                steps++;
                return run.apply(this, args);
            };
            for (let time = 0; time < seconds - 1e-9; time += frame) {
                renderer.update(frame);
            }
            const live = moving.particles.slice(0, moving.particleNum);
            const of = {
                steps,
                step: moving.simulationStep,
                count: live.length,
                // How far each has flown against how long it has lived.
                speeds: live.map(({position, age}) => position.length() / age),
                oldest: Math.max(...live.map(({age}) => age)),
            };
            renderer.dispose();
            moving.dispose();
            return of;
        }

        it('runs a late frame in one, and emits and moves as much', () => {
            const short = after(1, 0.05);
            const long = after(1, 0.05, 0.05);
            expect([short.steps, long.steps]).toEqual([60, 20]);
            expect(short.step).toBe(SIMULATION_STEP);
            expect(long.step).toBeCloseTo(0.05, 12);
            expect(long.count).toBe(short.count);
            expect(long.oldest).toBeCloseTo(short.oldest, 1);
            for (const speed of [...short.speeds, ...long.speeds]) {
                expect(speed).toBeCloseTo(2, 5);
            }
        });

        it('changes nothing at 60 frames a second, and nothing by default', () => {
            expect(after(1, SIMULATION_STEP, 0.05)).toEqual(after(1, SIMULATION_STEP));
            expect(new BatchedRenderer('renderer', scene).maxSimulationStep).toBe(SIMULATION_STEP);
        });

        /** Runs `system` for `seconds` in frames of `frame`, and returns it. */
        function played(of: ParticleSystem, seconds: number, frame: number, maxSimulationStep: number) {
            const renderer = new BatchedRenderer('renderer', scene);
            renderer.maxSimulationStep = maxSimulationStep;
            renderer.addSystem(of);
            for (let time = 0; time < seconds - 1e-9; time += frame) {
                renderer.update(frame);
            }
            renderer.dispose();
            return of;
        }

        it.each([0.07, 0.08, SIMULATION_STEP])('fires each burst of each loop, in frames of %f s', (frame) => {
            for (const time of [0, 0.5, 0.95, 0.98, 0.99]) {
                for (const longest of [SIMULATION_STEP, 0.03, 0.1]) {
                    const looping = system({
                        looping: true,
                        startLife: new ConstantValue(100),
                        emissionOverTime: new ConstantValue(0),
                        emissionBursts: [{time, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1}],
                    });
                    expect([time, longest, played(looping, 10.4, frame, longest).particleNum]).toEqual([
                        time,
                        longest,
                        time < 0.4 ? 11 : 10,
                    ]);
                    looping.dispose();
                }
            }
        });

        it('keeps the time of a loop shorter than a step', () => {
            const count = (longest: number) => {
                const looping = system({
                    looping: true,
                    duration: 0.05,
                    startLife: new ConstantValue(100),
                    emissionOverTime: new ConstantValue(0),
                    emissionBursts: [{time: 0, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1}],
                });
                const {particleNum, time} = played(looping, 6, 0.1, longest);
                looping.dispose();
                expect(time).toBeLessThan(0.05 + 0.1 + 1e-6);
                return particleNum;
            };
            expect(Math.abs(count(0.1) - count(SIMULATION_STEP))).toBeLessThanOrEqual(2);
        });

        it('owes a loop cut short by a change of the duration no bursts', () => {
            const looping = system({
                looping: true,
                duration: 10,
                startLife: new ConstantValue(100),
                emissionOverTime: new ConstantValue(0),
                emissionBursts: [{time: 0.5, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1}],
            });
            played(looping, 8.2, SIMULATION_STEP, SIMULATION_STEP);
            looping.duration = 1;
            played(looping, SIMULATION_STEP * 2, SIMULATION_STEP, SIMULATION_STEP);
            expect(looping.particleNum).toBe(1);
            looping.dispose();
        });

        it.each([0.05, 0.25])('emits no more at the end of a duration of %f s', (duration) => {
            const counts = [SIMULATION_STEP, 0.05, 0.1].map((longest) => {
                const once = system({
                    duration,
                    startLife: new ConstantValue(100),
                    emissionOverTime: new ConstantValue(200),
                });
                const {particleNum} = played(once, 0.6, 0.1, longest);
                once.dispose();
                return particleNum;
            });
            expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
        });

        it('leaves a trail as long as it is at any frame rate', () => {
            const reach = (longest: number) => {
                const trail = system({
                    renderMode: RenderMode.Trail,
                    startLife: new ConstantValue(4),
                    startSpeed: new ConstantValue(1),
                    rendererEmitterSettings: {startLength: new ConstantValue(12), followLocalOrigin: false},
                });
                const {simulationStep} = played(trail, 1, 0.1, longest);
                trail.dispose();
                return simulationStep;
            };
            expect([reach(SIMULATION_STEP), reach(0.1)]).toEqual([SIMULATION_STEP, SIMULATION_STEP]);
        });

        it('runs as many as the frame needs when they do not cover it', () => {
            // 6 steps of 1/60 s: two of 0.05 s.
            expect(after(0.5, 0.1, 0.05).steps).toBe(10);
            expect(after(0.5, 0.1, 1).steps).toBe(5);
        });
    });

    it('reads an invalid playback speed as 0, and an invalid duration as one step', () => {
        const ps = system({playbackSpeed: -1, duration: 0});
        expect(ps.playbackSpeed).toBe(0);
        expect(ps.duration).toBe(SIMULATION_STEP);
        ps.playbackSpeed = NaN;
        expect(ps.playbackSpeed).toBe(0);
        ps.playbackSpeed = Infinity;
        expect(ps.playbackSpeed).toBe(0);
        ps.duration = NaN;
        expect(ps.duration).toBe(SIMULATION_STEP);
        ps.duration = 3;
        expect(ps.duration).toBe(3);
        ps.dispose();
    });

    it('does not run backwards at a negative playback speed', () => {
        const ps = system({playbackSpeed: -1, looping: true});
        for (let i = 0; i < 120; i++) ps.update(1 / 60);
        expect(ps.particleNum).toBe(0);
        ps.playbackSpeed = 1;
        for (let i = 0; i < 6; i++) ps.update(1 / 60);
        expect(ps.particleNum).toBe(6);
        ps.dispose();
    });

    it('advances ten seconds per second at playback speed 10', () => {
        const ps = system({playbackSpeed: 10, looping: true, startLife: new ConstantValue(100)});
        for (let i = 0; i < 60; i++) ps.update(1 / 60);
        expect(ps.particleNum).toBe(600);
        expect(ps.particles[0].age).toBeCloseTo(10, 6);
        ps.dispose();
    });

    it('validates the culling mode and the particle cap in the constructor', () => {
        const ps = system({cullingMode: 'bogus' as never, maxParticles: -5});
        expect(ps.cullingMode).toBe('always');
        expect(ps.maxParticles).toBeUndefined();
        const capped = system({maxParticles: 2.7});
        expect(capped.maxParticles).toBe(2);
        ps.dispose();
        capped.dispose();
    });

    it('a system with a zero duration fires its bursts and finishes', () => {
        const ps = system({
            duration: 0,
            emissionOverTime: new ConstantValue(0),
            emissionBursts: [{time: 0, count: new ConstantValue(5), cycle: 1, interval: 0, probability: 1}],
        });
        ps.update(1 / 60);
        expect(ps.particleNum).toBe(5);
        for (let i = 0; i < 60; i++) ps.update(1 / 60);
        expect(ps.isFinished()).toBe(true);
        ps.dispose();
    });

    it('stops simulating in the frame a finished listener stops the system', () => {
        const ps = system({duration: 0.2, startLife: new ConstantValue(0.1)});
        let fired = 0;
        ps.addEventListener('finished', () => {
            fired++;
            ps.stop();
        });
        for (let i = 0; i < 30; i++) ps.update(0.1);
        expect(fired).toBe(1);
        expect(ps.particleNum).toBe(0);
        expect(ps.paused).toBe(true);
        ps.dispose();
    });

    it('stops simulating in the frame a listener pauses the system', () => {
        const ps = system({looping: true});
        const stepped = jest.spyOn(ps as never, 'simulateStep' as never);
        ps.addEventListener('particleDied', () => ps.pause());
        for (let i = 0; i < 6; i++) ps.update(0.1);
        // The first death comes in the 31st step; nothing after it.
        expect(ps.paused).toBe(true);
        expect(stepped).toHaveBeenCalledTimes(31);
        expect(ps.particleNum).toBe(30);
        ps.dispose();
    });

    it('stops simulating in the frame the destroy stop action disposes the system', () => {
        const ps = system({stopAction: 'destroy', duration: 0.2, startLife: new ConstantValue(0.1)});
        const stepped = jest.spyOn(ps as never, 'simulateStep' as never);
        let stepsAtDestroy = -1;
        ps.addEventListener('destroy', () => (stepsAtDestroy = stepped.mock.calls.length));
        for (let i = 0; i < 30; i++) ps.update(0.1);
        // The step that disposed it was the last one, in a frame of 6.
        expect(stepsAtDestroy).toBeGreaterThan(12);
        expect(stepsAtDestroy % 6).not.toBe(0);
        expect(stepped).toHaveBeenCalledTimes(stepsAtDestroy);
    });

    it('reports a trail particle dying once its ribbon has faded', () => {
        const ps = system({
            renderMode: RenderMode.Trail,
            duration: 0.1,
            startLife: new ConstantValue(0.1),
            emissionOverTime: new ConstantValue(60),
            rendererEmitterSettings: {startLength: new ConstantValue(3)},
        });
        let died = 0;
        let born = 0;
        let live = 0;
        ps.addEventListener('particleDied', () => died++);
        for (let i = 0; i < 60; i++) {
            const diedBefore = died;
            ps.update(1 / 60);
            born += ps.particleNum - (live - (died - diedBefore));
            live = ps.particleNum;
        }
        expect(born).toBeGreaterThan(0);
        expect(died).toBe(born);
        expect(ps.particleNum).toBe(0);
        ps.dispose();
    });

    it('stops simulating in the frame a particleDied listener disposes the system', () => {
        const ps = system({duration: 0.2, startLife: new ConstantValue(0.1)});
        let died = 0;
        ps.addEventListener('particleDied', () => {
            died++;
            ps.dispose();
        });
        for (let i = 0; i < 30; i++) ps.update(0.1);
        expect(died).toBe(1);
        expect(ps.particleNum).toBe(0);
    });

    it('stops a catch-up in the frame a listener stops the system', () => {
        const ps = system({cullingMode: 'pauseAndCatchUp', duration: 0.2, startLife: new ConstantValue(0.1)});
        let fired = 0;
        ps.addEventListener('finished', () => {
            fired++;
            ps.stop();
        });
        ps.culled = true;
        for (let i = 0; i < 10; i++) ps.update(0.1);
        ps.culled = false;
        ps.update(1 / 60, Infinity, Infinity);
        expect(fired).toBe(1);
        expect(ps.particleNum).toBe(0);
        ps.dispose();
    });

    it('prewarms to the steady state in whole steps, without a frame clamp', () => {
        const ps = system({looping: true, prewarm: true, duration: 2, startLife: new ConstantValue(0.5)});
        ps.update(1 / 60);
        // One particle per step over the last 0.5 s of the cycle: the steady state from the first frame.
        expect(ps.particleNum).toBe(30);
        // The cycle wraps on the step after it ends, as it always has.
        expect(ps.time).toBeCloseTo(ps.duration + SIMULATION_STEP, 6);
        ps.dispose();
    });

    it('prewarms a whole cycle whatever the playback speed', () => {
        for (const playbackSpeed of [0, 0.5, 2]) {
            const ps = system({looping: true, prewarm: true, duration: 2, playbackSpeed});
            ps.update(1 / 60);
            expect([playbackSpeed, ps.particleNum]).toEqual([playbackSpeed, 30]);
            ps.dispose();
        }
    });

    it('fires the waves of an earlier burst that fall inside a partial prewarm', () => {
        const was = ParticleSystem.maxPrewarmSeconds;
        ParticleSystem.maxPrewarmSeconds = 10;
        try {
            const ps = system({
                looping: true,
                prewarm: true,
                duration: 30,
                startLife: new ConstantValue(100),
                emissionOverTime: new ConstantValue(0),
                emissionBursts: [{time: 5, count: new ConstantValue(1), cycle: 20, interval: 1, probability: 1}],
            });
            ps.update(1 / 60);
            // Waves at 5..24 s; the warm-up covers 20..30 s, so waves 15..19 (at 20..24 s) fire.
            expect(ps.particleNum).toBe(5);
            ps.dispose();
        } finally {
            ParticleSystem.maxPrewarmSeconds = was;
        }
    });

    it('prewarms a long cycle over its last part only, skipping the bursts before it', () => {
        const was = ParticleSystem.maxPrewarmSeconds;
        ParticleSystem.maxPrewarmSeconds = 1;
        try {
            const ps = system({
                looping: true,
                prewarm: true,
                duration: 30,
                startLife: new ConstantValue(100),
                emissionOverTime: new ConstantValue(0),
                emissionBursts: [
                    {time: 5, count: new ConstantValue(1000), cycle: 1, interval: 0, probability: 1},
                    {time: 29.5, count: new ConstantValue(7), cycle: 1, interval: 0, probability: 1},
                ],
            });
            const stepped = jest.spyOn(ps as never, 'simulateStep' as never);
            ps.update(1 / 60);
            expect(stepped).toHaveBeenCalledTimes(61);
            expect(ps.particleNum).toBe(7);
            expect(ps.time).toBeCloseTo(ps.duration + SIMULATION_STEP, 6);
            ps.dispose();
        } finally {
            ParticleSystem.maxPrewarmSeconds = was;
        }
    });

    it('prewarms while culled, when the system first comes into view', () => {
        const ps = system({looping: true, prewarm: true, duration: 2, cullingMode: 'pause'});
        ps.culled = true;
        ps.update(1 / 60);
        expect(ps.particleNum).toBe(0);
        ps.culled = false;
        ps.update(1 / 60);
        expect(ps.particleNum).toBe(30);
        ps.dispose();
    });
});
