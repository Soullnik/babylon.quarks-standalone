import type {EmissionState} from 'quarks.core';
import type {ParticleSystem} from '../ParticleSystem';
import {leavePlay} from '../system/PlayEmission';
import type {SimulationTarget} from '../system/types';
import {computeFailed, supportsCompute} from './ComputeDevice';
import {GpuSimulation} from './GpuSimulation';

/**
 * Particles alive at once from which `'auto'` picks the GPU. A system there costs what some hundreds
 * of particles do on the CPU (dispatches and a draw of its own, whatever it holds), measured with the
 * benchmark page on a desktop; the rest is a margin for weaker GPUs.
 */
const AUTO_PARTICLES = 1000;
/**
 * The same for a system with a `sortMode`, which adds up to some two dozen dispatches a frame, however
 * few its particles are. Measured likewise, they cost as much as the CPU takes to sort and move some
 * 2,500 to 3,000 particles; the rest is the margin.
 */
const AUTO_SORTED_PARTICLES = 5000;

const NONE: readonly string[] = [];
const NOT_LOADED = "Babylon.js's compute shaders could not be loaded";
const WAITS: readonly string[] = ['the particles alive, which would not come along: it moves once they are gone'];

/**
 * Decides whether a system runs on the CPU or the GPU, and keeps to it: from the target it asks
 * for, what the engine can do and what the effect is made of. Particles do not come along when a
 * system moves, so one that was not told to by its user waits until that loses none for good.
 * @internal
 */
export class SimulationHost {
    /** The system's simulation on the GPU, or undefined while it runs on the CPU. */
    simulation: GpuSimulation | undefined;
    /** Why a system that asked for the GPU runs on the CPU; empty when it does not, or asked for the CPU. */
    reasons: readonly string[] = NONE;
    /** Whose target the system goes by while it is in no renderer: the one that is warming it up. */
    private warmedBy: {readonly simulationTarget: SimulationTarget} | undefined;
    private settledFor: SimulationTarget = 'cpu';
    /** The simulation {@link reasons} are about, which can tell whether they still hold. */
    private rejected: GpuSimulation | undefined;
    /** The one the system moves to once that costs it no particles. */
    private next: GpuSimulation | undefined;
    /** The system has just come into a renderer whose target it takes, with particles from before that. */
    private joined = false;
    /** Something it goes by changed when the system could not move: it chooses at the next frame. */
    private choosesAgain = false;
    /** `'auto'` chose before the play began, and does so again at its first frame if there are no particles. */
    private choosesAtFirst = false;
    /**
     * The kernels of {@link rejected} did not compile, and no class of the user's is known to be to
     * blame, which would be turned down by itself. An edit alone does not have others tried: that takes
     * a new start after it, or another target in between.
     */
    private broken = false;
    /** The system had particles on the CPU, or was done, before it moved to {@link simulation}. */
    private playedBefore = false;
    /** The emission as a call left it that starting over is not to undo, or undefined after none. */
    private replaysFrom: EmissionState | undefined;
    /** The system starts over because its kernels failed. */
    private replays = false;
    /** Whether {@link reasons} are news to a user who told this very system to run on the GPU. */
    private tells = false;
    private warned = false;

    constructor(private readonly system: ParticleSystem) {}

    private get wanted(): SimulationTarget {
        const {system, warmedBy} = this;
        const renderer = system._renderer;
        // A renderer a system was taken out of is still known to it, and has no say in a warm-up for another.
        const from = warmedBy === undefined || renderer?._holds(system) ? renderer : warmedBy;
        const target = system.simulationTarget ?? from?.simulationTarget;
        return target === 'gpu' || target === 'auto' ? target : 'cpu';
    }

    /** The system comes into a renderer; `fromNone` when it was in none before, and so on the CPU for want of one. */
    joins(fromNone: boolean): void {
        const {system} = this;
        this.warmedBy = undefined;
        this.joined ||=
            fromNone &&
            this.simulation === undefined &&
            system.simulationTarget === undefined &&
            system.particleNum > 0;
    }

    /** `renderer` warms the system up before it comes into it, for where it will run there. */
    warmsUp(renderer: {readonly simulationTarget: SimulationTarget}): void {
        this.joins(this.system._renderer === undefined);
        this.warmedBy = renderer;
    }

    /** Whether the system is at work on its particles, and cannot move from under itself. */
    private get midStep(): boolean {
        return this.system._integrating || this.system._runsBehaviors;
    }

    /**
     * The simulation the system runs on now, up to date with its settings, or undefined for the
     * CPU. Asked before every step and spawn: a system on the CPU answers with a comparison.
     */
    current(): GpuSimulation | undefined {
        const {wanted, simulation} = this;
        if (wanted !== this.settledFor) {
            if (!this.midStep) {
                this.settle(wanted, !this.joined);
                this.joined = false;
            }
        } else if (simulation !== undefined && !simulation.refresh()) {
            this.reject(simulation);
        }
        return this.simulation;
    }

    /**
     * {@link current} for the start of a frame, when a system can still start over: one whose
     * kernels failed goes to the CPU, from the beginning if nothing of it was drawn yet. A system
     * that asks for the GPU gets it once what kept it on the CPU is gone; `'auto'` keeps to what it
     * chose until the next start.
     */
    beginFrame(): GpuSimulation | undefined {
        const {system, wanted, next} = this;
        if (wanted === this.settledFor && !this.midStep) {
            const changed = next !== undefined ? !next.isCurrent() : wanted === 'gpu' && this.obstacleGone();
            const first = this.choosesAtFirst && system.particleNum === 0;
            if (this.choosesAgain || first || changed) {
                this.settle(wanted);
            } else if (next !== undefined && this.movesFreely()) {
                this.move(next);
            }
        }
        const simulation = this.current();
        this.joined = false;
        this.choosesAtFirst = false;
        if (simulation?.poll() === 'failed') {
            this.fallBack(simulation);
        }
        if (this.simulation === undefined) {
            this.warn();
        }
        if (this.simulation?.started !== false) {
            system._unseenEmits.clear();
        }
        return this.simulation;
    }

    /** Goes on on the CPU, as the kernels of `simulation` cannot run; with what none of has been drawn, anew. */
    private fallBack(simulation: GpuSimulation): void {
        const {system, playedBefore, replaysFrom} = this;
        const loaded = !computeFailed(system.emitter.getScene().getEngine());
        const {reasons, blames} = loaded ? simulation.failure : {reasons: [NOT_LOADED], blames: false};
        this.reject(simulation, reasons);
        this.broken = !blames;
        if (simulation.started) {
            return;
        }
        if (!playedBefore) {
            const {paused} = system;
            this.replays = true;
            system.restart();
            this.replays = false;
            system.paused = paused;
            Object.assign(system.emissionState, replaysFrom);
        }
        system._emitUnseen();
    }

    /**
     * Goes on on the CPU if the kernels have failed, and tells whether it does: all that
     * {@link beginFrame} has to see to for a paused system, or for one that was just warmed up.
     */
    leaveFailed(): boolean {
        const simulation = this.simulation && this.current();
        if (simulation?.poll() !== 'failed') {
            return false;
        }
        this.fallBack(simulation);
        return true;
    }

    /**
     * The system's user changed what it is about to emit: it was cleared, set to another time or,
     * with `ended`, told to emit no more. If its kernels turn out not to compile, the play starts
     * over from here, not from its beginning, and one that `ended` only goes on.
     */
    steered(ended = false): void {
        if (this.simulation?.started !== false) {
            return;
        }
        this.playedBefore ||= ended;
        const {emissionState} = this.system;
        const burstWaves = emissionState.burstWaves?.slice();
        this.replaysFrom = {...emissionState, burstWaves, previousWorldPos: undefined};
    }

    /** Whether the system may be one the GPU can run by now, where it was not before. */
    private obstacleGone(): boolean {
        return !this.broken && this.rejected?.isCurrent() === false;
    }

    /** Whether a move loses the system nothing: it has no particles, or goes on emitting others. */
    private movesFreely(): boolean {
        return this.system.particleNum === 0 || this.system._refills();
    }

    /** Takes up render settings that were changed. */
    renderSettingsChanged(): void {
        const {simulation} = this;
        if (this.next !== undefined) {
            // Written for other instances than the system is drawn from now.
            this.choosesAgain = true;
        }
        if (simulation !== undefined && !simulation.refreshLayout()) {
            this.reject(simulation);
        }
    }

    /** The system starts over. */
    restart(): void {
        if (this.replays) {
            return;
        }
        this.system._unseenEmits.clear();
        this.playedBefore = false;
        this.replaysFrom = undefined;
        this.joined = false;
        if (this.midStep) {
            this.choosesAgain = true;
            return;
        }
        const {wanted} = this;
        if (wanted === 'auto' || this.rejected !== undefined || this.next !== undefined) {
            this.settle(wanted, true);
        }
        this.simulation?.restart();
    }

    /** The system was given another seed. */
    reseed(): void {
        this.simulation?.reseed();
        this.next?.reseed();
    }

    dispose(): void {
        this.simulation?.dispose();
        this.simulation = undefined;
        this.rejected = undefined;
        this.next = undefined;
    }

    /** Takes up `wanted`: at once if `asked` for by the system's user, or else once that costs no particles. */
    private settle(wanted: SimulationTarget, asked = false): void {
        const {system} = this;
        this.settledFor = wanted;
        this.choosesAgain = false;
        this.choosesAtFirst = wanted === 'auto' && system.time === 0 && system.particleNum === 0;
        this.next = undefined;
        if (system.isDisposed) {
            return;
        }
        if (wanted === 'cpu') {
            this.rejected = undefined;
            this.leave(NONE);
            return;
        }
        if (this.rejected?.isCurrent()) {
            // Nothing has changed that kept it on the CPU before.
            return;
        }
        this.rejected = undefined;
        this.broken = false;
        const engine = system.emitter.getScene().getEngine();
        if (!supportsCompute(engine)) {
            this.leave(['the engine has no compute shaders, which take WebGPU']);
            return;
        }
        if (computeFailed(engine)) {
            this.leave([NOT_LOADED], true);
            this.warn();
            return;
        }
        const expected = system._expectedParticles();
        const enough = system.sortMode === 'none' ? AUTO_PARTICLES : AUTO_SORTED_PARTICLES;
        if (wanted === 'auto' && expected < enough) {
            this.leave([`about ${Math.round(expected)} particles at a time, too few for the GPU to be faster`]);
            return;
        }
        if (this.simulation !== undefined) {
            return;
        }
        const simulation = new GpuSimulation(system, expected);
        if (simulation.unsupported.length > 0) {
            this.reject(simulation);
            return;
        }
        if (asked || this.movesFreely()) {
            this.move(simulation);
        } else {
            this.next = simulation;
            this.reasons = WAITS;
            this.tells = false;
        }
    }

    /** Runs the system on the GPU from here on. */
    private move(simulation: GpuSimulation): void {
        const {system} = this;
        this.playedBefore = system.finishedEventFired || system.isEmitEnded || system.particleNum > 0;
        this.replaysFrom = undefined;
        this.next = undefined;
        this.reasons = NONE;
        this.tells = false;
        this.simulation = simulation;
        if (system.time > 0) {
            // It had begun, with nothing to see yet: only what it does from here on is played again.
            this.steered();
        }
        system._unseenEmits.clear();
        this.moved();
    }

    /** Runs the system on the CPU until `simulation` would be written otherwise. */
    private reject(simulation: GpuSimulation, reasons = simulation.unsupported): void {
        // First: what follows a move asks for the simulation again.
        this.rejected = simulation;
        this.leave(reasons, true);
        this.warn();
    }

    /**
     * Says in the console, once, why a system that was told to run on the GPU does not. Whoever asked
     * it of a whole scene did not ask it of this system.
     */
    private warn(): void {
        const {system} = this;
        if (this.tells && !this.warned && system.simulationTarget === 'gpu') {
            this.warned = true;
            console.warn(
                `[babylon.quarks] "${system.emitter.name}" is simulated on the CPU, not the GPU it asked for: ` +
                    `${this.reasons.join('; ')}.`
            );
        }
    }

    /** Runs the system on the CPU, because of `reasons`; see {@link tells}. */
    private leave(reasons: readonly string[], tells = false): void {
        this.reasons = reasons;
        this.tells = tells;
        if (this.simulation !== undefined) {
            this.simulation.dispose();
            this.simulation = undefined;
            this.moved();
        }
    }

    /** The particles do not come along: the CPU's are dropped, the GPU's would take frames to read. */
    private moved(): void {
        const {system} = this;
        system.particles.forEach(leavePlay);
        system.liveCount = 0;
        system._holdsEnded = false;
        system.particles.length = 0;
        system.bounds.forget();
        system._renderer?._simulationMoved(system);
    }
}
