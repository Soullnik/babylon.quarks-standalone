import type {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {Observable} from '@babylonjs/core/Misc/observable';
import type {Node} from '@babylonjs/core/node';
import {EmitSubParticleSystem, type Particle} from 'quarks.core';
import type {BatchedRenderer, FramePart} from './BatchedRenderer';
import {type EffectPlacement, type RestTransform, restTransformOf} from './effectPlacement';
import {ParticleSystem} from './ParticleSystem';
import {QuarksUtil} from './QuarksUtil';
import {type HostedPlay, leavePlay, type PlayEmission} from './system/PlayEmission';
import {PlayStand} from './system/PlayStand';

/** One play of a {@link SharedEffect}, from {@link SharedEffect.play}. */
export interface EffectPlay {
    /**
     * Where the effect plays: move, turn, scale or parent it, and what the play emits, and its
     * local-space particles, go with it, as they do with an effect's root. While it is disabled, by
     * itself or with a node it is under, the play is neither drawn nor simulated, and it picks up
     * where it left off when the node is enabled again; what it has in systems outside the effect
     * lives on. Disposing it, or a node it is under, drops the play at once. Once the play is
     * finished the node goes to a later one, so let go of it.
     */
    readonly root: TransformNode;
    /** Whether the play emits nothing more and its last particle is gone. */
    readonly isFinished: boolean;
    /**
     * Fires once, when the play is finished: at the end of the renderer's update that ends it, or
     * within the {@link stop}, {@link clear} or dispose that leaves nothing of it.
     */
    readonly onFinishedObservable: Observable<EffectPlay>;
    /**
     * Ends the play's emission and lets its particles live out, as `ParticleSystem.endEmit`: the
     * way to end a looping effect.
     */
    stop(): void;
    /**
     * Removes the play's particles at once and nothing else, as `ParticleSystem.clear`: what it
     * still has to emit goes on. Those in systems outside the effect go too, save in a ring buffer.
     * After {@link stop} the play is over with it. Called while the
     * renderer updates, from a `particleDied` listener say, it waits for the end of the update.
     *
     * @param filter - Only the particles of the systems it is true for; all by default.
     */
    clear(filter?: (system: ParticleSystem) => boolean): void;
    /**
     * Calls `visit` with each particle the play has alive, its sub emitters' included: what its own
     * systems' `particles` would be in a copy of the effect, for a light that breathes with this
     * flame, say. Not from inside the renderer's update. As `particles`, it has none of a system
     * that is simulated on the GPU: set `simulationTarget: 'cpu'` on one whose particles you read.
     */
    forEachParticle(visit: (particle: Particle, system: ParticleSystem) => void): void;
}

/**
 * Plays one effect in many places at once: a burning patch on each of nine tiles, a torch on each
 * wall, a hit on everyone a blast reaches. Where an {@link EffectPool} gives each play a copy of
 * the effect, here the effect's own systems emit for every play, so nine plays step and fill as
 * many systems as one does, and cost little more than their particles.
 *
 * Unity does it by hand, with `Emit(EmitParams)` on one system placed anew for each hit; Niagara
 * with a Data Channel that one system reads its spawns from. Here each {@link play} is a whole play
 * of the effect, with a node to stand on: it starts from the beginning at its own time, runs the
 * start delays, bursts, rates and sub emitters, moves with its node, and is finished when its own
 * last particle is.
 *
 * ```ts
 * const fire = await new QuarksLoader(scene).load('fire.json');
 * QuarksUtil.addToBatchRenderer(fire, renderer);
 * const shared = new SharedEffect(fire);
 * for (const tile of tiles) {
 *     shared.play({position: tile.position});
 * }
 * ```
 *
 * What is set on a system holds for every play: its tint, `emissionMultiplier`, playback speed,
 * `beamEnd`, pause. Plays that differ in those need a `SharedEffect` each. A play is told of by its
 * {@link EffectPlay}, not by the systems: they emit nothing of their own, so their `finished` and
 * `emitEnd` events, `stopAction` and `endEmit` are not a play's, and no play has what
 * `emitParticles` adds. Besides:
 *
 * - `maxParticles` is each play's, except in a ring buffer system (`ringBufferMode`), where the
 *   plays share one ring. A ring never lets go of its particles, {@link EffectPlay.stop} and
 *   {@link EffectPlay.clear} its play, and it is not prewarmed.
 * - A system is never culled (`cullingMode`), as it may be in many places.
 * - A system that stands still, paused or under a disabled node, keeps the plays with particles in
 *   it from finishing, as it does a copy.
 * - What a system draws for all its plays is sorted among the scene's transparent objects as one.
 * - A custom behavior that goes by where the emitter is implements `Behavior.followEmitter`, as the
 *   built-in ones do, and a custom shape that changes with time `EmitterShape.advance`; else they
 *   go by the latest play. The time of an `ApplySequences` is one for all plays.
 * - A shape swept in time by a sub emitter's target moves on for a play while that has particles
 *   there, also if the target loops, where a copy's sweeps from the start.
 * - A system with a `seed` emits the same for every play. What its behaviors roll while particles
 *   live, sub emissions among it, all the plays draw from one sequence, which starts over with a
 *   play that starts while no other runs.
 * - For now its systems are simulated on the CPU, whatever their `simulationTarget`, and so are
 *   systems outside the effect that they emit into, whose particles are a play's too. What the plays emit
 *   into a ring buffer outside the effect, such as decals that stay, is that system's own: no play
 *   waits for it or clears it, and the system runs where it did.
 * - The effect's own node places nothing meanwhile, those under it each play as it starts, and
 *   meshes in the effect are not shown for each play.
 *
 * While nothing plays, the effect is disabled and costs a frame nothing.
 */
export class SharedEffect {
    private readonly renderer: BatchedRenderer;
    private readonly systems = new Set<ParticleSystem>();
    /** The systems outside the effect that its own emit into, directly or through others. */
    private readonly outside = new Set<ParticleSystem>();
    /** Those a play can have particles in. */
    private readonly reached: ReadonlyArray<ReadonlySet<ParticleSystem>> = [this.systems, this.outside];
    /** The sub emitters of those systems, as far as {@link findOutside} last found them. */
    private readonly subEmitters = new Map<EmitSubParticleSystem, ParticleSystem>();
    /** The plays that come to a standstill, by the systems to tell; empty but in {@link heedNodes}. */
    private readonly standing = new Map<ParticleSystem, PlayEmission[]>();
    private readonly rest: RestTransform;
    private readonly wasEnabled: boolean;
    private readonly formerParent: Node | null;
    private readonly spare: PlayStand[] = [];
    /** Asked for since the renderer's last update; the next one starts all the systems of each in one step. */
    private readonly starting: SharedPlay[] = [];
    private readonly playing: SharedPlay[] = [];
    /** What was asked for during the renderer's update that takes particles out from under a step. */
    private readonly deferred: Array<() => void> = [];
    private updating = false;
    private disposed = false;

    /**
     * @param effect - The root of the effect to play. Its systems must be in a renderer already
     *   (`QuarksUtil.addToBatchRenderer`). A copy an {@link EffectPool} gave will do: it stays out
     *   of the pool while it is shared; dispose the `SharedEffect`, then release the copy.
     * @throws Error when the root has no system, or one that is in no renderer, in another than the
     *   rest, or shared already.
     */
    constructor(private readonly effect: TransformNode) {
        QuarksUtil.runOnAllParticleEmitters(effect, (emitter) => {
            this.systems.add(emitter.system as unknown as ParticleSystem);
        });
        const systems = [...this.systems];
        const renderer = systems[0]?._renderer;
        if (renderer === undefined || systems.some((system) => system._renderer !== renderer)) {
            throw new Error('SharedEffect: every system of the effect must be in one renderer first');
        }
        if (systems.some((system) => system._isShared)) {
            throw new Error('SharedEffect: the effect is shared already');
        }
        this.renderer = renderer;
        this.rest = restTransformOf(effect);
        this.wasEnabled = effect.isEnabled(false);
        this.formerParent = effect.parent;
        effect.setEnabled(false);
        // Under a node that is disabled every play would stand still.
        effect.parent = null;
        for (const system of this.systems) {
            system._share();
        }
        this.findOutside();
        effect.onDisposeObservable.addOnce(this.onEffectDisposed);
    }

    /** Plays not finished yet. */
    get activeCount(): number {
        return this.playing.length + this.starting.length;
    }

    /**
     * Starts the effect at `placement`, from its beginning, with the renderer's next update. Parts
     * left out are the effect root's own, as they were when the `SharedEffect` was made.
     *
     * A move of the play's root from there is motion from the first: it trails emission over
     * distance and inherits velocity. With no `placement` the play starts wherever the update finds
     * its root, so place that right after.
     *
     * @throws Error when the `SharedEffect`, or its effect, is disposed.
     */
    play(placement?: EffectPlacement): EffectPlay {
        if (this.disposed) {
            throw new Error('SharedEffect.play: the effect has been disposed');
        }
        if (this.activeCount === 0) {
            // From the start again: the behaviors' clocks, a custom shape, a seed.
            for (const system of this.systems) {
                const {paused} = system;
                system.restart();
                system.paused = paused;
            }
        }
        const stand = this.takeStand();
        stand.place(placement ?? {}, this.rest);
        const play = new SharedPlay(stand, this.reached, this.clearPlay, this.settle, this.takeIn);
        for (const {system, emission} of stand.layers) {
            system._rollPlay(emission, play);
        }
        if (placement !== undefined) {
            stand.startHere();
        }
        this.starting.push(play);
        this.renderer._addFramePart(this.framePart);
        return play;
    }

    /**
     * Drops every play, particles and all, and gives the effect back as it was: where it stood, at
     * its start, emitting for itself. Disposing the effect does it too.
     */
    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        if (this.updating) {
            this.deferred.push(() => this.giveBack());
        } else {
            this.giveBack();
        }
    }

    /**
     * Looks for the {@link outside} systems before every update, as nothing tells when a behavior is
     * added or aimed elsewhere; one aimed between the steps of an update is found by what it emits.
     * Each is kept to the end: its particles would not move with it.
     */
    private findOutside(): void {
        for (const [behavior, system] of this.subEmitters) {
            if (!system.behaviors.includes(behavior)) {
                // No step ends what it has running any more, which the plays would wait for.
                for (const play of this.playing) {
                    behavior._endEmissions(play);
                }
                this.subEmitters.delete(behavior);
            }
        }
        for (const system of this.systems) {
            this.followSubEmitters(system);
        }
        // Those found on the way are visited too.
        for (const system of this.outside) {
            this.followSubEmitters(system);
        }
        this.leaveRings();
    }

    /**
     * Has the outside systems that were made ring buffers since keep what the plays have in them, and
     * what that emits: it has no end to wait for now.
     */
    private leaveRings(): void {
        for (const system of this.outside) {
            if (!system.ringBufferActive) {
                continue;
            }
            const {particles, particleNum, behaviors} = system;
            for (let i = 0; i < particleNum; i++) {
                const {play} = particles[i];
                if (play !== undefined && this.playing.includes(play as SharedPlay)) {
                    leavePlay(particles[i]);
                }
            }
            for (const play of this.playing) {
                system._ribbons?.leave(play);
            }
            for (const behavior of behaviors) {
                if (behavior instanceof EmitSubParticleSystem) {
                    for (const play of this.playing) {
                        behavior._leavePlay(play);
                    }
                }
            }
        }
    }

    private followSubEmitters(system: ParticleSystem): void {
        const {behaviors} = system;
        for (let i = 0; i < behaviors.length; i++) {
            const behavior = behaviors[i];
            if (!(behavior instanceof EmitSubParticleSystem)) {
                continue;
            }
            this.subEmitters.set(behavior, system);
            const target = behavior.targetSystem;
            // A host may have a sink of its own there.
            if (target instanceof ParticleSystem) {
                this.takeIn(target);
            }
        }
    }

    private readonly takeIn = (system: ParticleSystem): void => {
        if (!this.systems.has(system) && !this.outside.has(system) && !system.ringBufferActive) {
            this.outside.add(system);
            system._takePlaysOf(1);
        }
    };

    /** A stand left by an earlier play, unless its node was disposed since, or a new one. */
    private takeStand(): PlayStand {
        let stand = this.spare.pop();
        while (stand?.root.isDisposed()) {
            stand = this.spare.pop();
        }
        return stand ?? new PlayStand(this.effect, this.systems);
    }

    private giveBack(): void {
        this.leaveRings();
        const plays = [...this.starting.splice(0), ...this.playing.splice(0)];
        for (const play of plays) {
            play.end();
            for (const {system, emission} of play.stand.layers) {
                system._removePlay(emission);
            }
            this.spare.push(play.stand);
        }
        for (const {root} of this.spare.splice(0)) {
            root.dispose();
        }
        this.renderer._removeFramePart(this.framePart);
        for (const system of this.systems) {
            system._unshare();
        }
        for (const system of this.outside) {
            for (const play of plays) {
                system._clearPlay(play);
            }
            system._takePlaysOf(-1);
        }
        this.effect.onDisposeObservable.removeCallback(this.onEffectDisposed);
        if (!this.effect.isDisposed()) {
            this.effect.parent = this.formerParent?.isDisposed() ? null : this.formerParent;
            this.effect.setEnabled(this.wasEnabled);
        }
        runAll(plays.map((play) => () => play.announceEnd()));
    }

    private readonly onEffectDisposed = (): void => this.dispose();

    private readonly framePart: FramePart = {
        beforeSteps: () => {
            this.findOutside();
            this.updating = true;
            if (this.starting.length > 0) {
                // First: the systems wake up, which forgets the way of the plays they have.
                this.effect.setEnabled(true);
            }
            for (const play of this.starting) {
                play.stand.start();
                for (const {system, emission} of play.stand.layers) {
                    system._addPlay(emission);
                }
                this.playing.push(play);
            }
            this.starting.length = 0;
            this.heedNodes();
        },
        beforeRefresh: () => {
            // Asked for from inside an update, the steps are not to lose particles.
            if (!this.updating) {
                this.heedNodes();
            }
        },
        afterSteps: () => {
            this.updating = false;
            if (this.deferred.length > 0) {
                runAll(this.deferred.splice(0));
            }
            for (let i = this.playing.length - 1; i >= 0; i--) {
                // A listener may have ended others.
                if (i < this.playing.length) {
                    this.settle(this.playing[i]);
                }
            }
            if (this.activeCount === 0) {
                this.renderer._removeFramePart(this.framePart);
            }
        },
    };

    /** Has the plays go by what was done to their nodes: moved, disabled, enabled again. */
    private heedNodes(): void {
        const {standing} = this;
        for (const {stand} of this.playing) {
            stand.heed(standing);
        }
        if (standing.size > 0) {
            standing.forEach((emissions, system) => system._holdPlays(emissions));
            standing.clear();
        }
    }

    /** Finishes `play` if nothing of it is left; while an update runs, that is left to its end. */
    private readonly settle = (play: SharedPlay): void => {
        if (!this.updating && !play.isFinished && play.alive === 0 && play.stand.ended) {
            this.finish(play);
        }
    };

    private finish(play: SharedPlay): void {
        const {stand} = play;
        const started = this.playing.indexOf(play);
        if (started === -1) {
            this.starting.splice(this.starting.indexOf(play), 1);
        } else {
            this.playing.splice(started, 1);
            for (const {system, emission} of stand.layers) {
                system._removePlay(emission);
            }
            if (this.playing.length === 0 && !this.effect.isDisposed()) {
                this.effect.setEnabled(false);
            }
        }
        if (!stand.root.isDisposed()) {
            stand.root.parent = null;
            this.spare.push(stand);
        }
        play.end();
        play.announceEnd();
    }

    private readonly clearPlay = (play: SharedPlay, filter?: (system: ParticleSystem) => boolean): void => {
        if (this.updating) {
            this.deferred.push(() => play.clear(filter));
            return;
        }
        this.leaveRings();
        for (const systems of this.reached) {
            for (const system of systems) {
                if (filter === undefined || filter(system)) {
                    system._clearPlay(play);
                }
            }
        }
        this.settle(play);
    };
}

/**
 * Runs each of `acts` whatever another throws, as a listener that asks a disposed effect for a play
 * does; the first error is thrown after the last.
 */
function runAll(acts: ReadonlyArray<() => void>): void {
    const errors: unknown[] = [];
    for (const act of acts) {
        try {
            act();
        } catch (error) {
            errors.push(error);
        }
    }
    if (errors.length > 0) {
        throw errors[0];
    }
}

class SharedPlay implements EffectPlay, HostedPlay {
    readonly root: TransformNode;
    readonly onFinishedObservable = new Observable<EffectPlay>();
    isFinished = false;
    alive = 0;

    constructor(
        readonly stand: PlayStand,
        private readonly reached: ReadonlyArray<ReadonlySet<ParticleSystem>>,
        private readonly clearPlay: (play: SharedPlay, filter?: (system: ParticleSystem) => boolean) => void,
        private readonly settle: (play: SharedPlay) => void,
        readonly reaches: (system: ParticleSystem) => void
    ) {
        this.root = stand.root;
        this.root.onDisposeObservable.addOnce(this.onRootDisposed);
    }

    stop(): void {
        if (!this.isFinished) {
            this.stand.end();
            this.settle(this);
        }
    }

    clear(filter?: (system: ParticleSystem) => boolean): void {
        if (!this.isFinished) {
            this.clearPlay(this, filter);
        }
    }

    forEachParticle(visit: (particle: Particle, system: ParticleSystem) => void): void {
        if (this.isFinished) {
            // Its systems may be on the GPU again, which holds their particles.
            return;
        }
        for (const systems of this.reached) {
            for (const system of systems) {
                const {particles, particleNum} = system;
                for (let i = 0; i < particleNum; i++) {
                    if (particles[i].play === this) {
                        visit(particles[i], system);
                    }
                }
                system._heldOf(this)?.forEach((particle) => visit(particle, system));
            }
        }
    }

    end(): void {
        this.isFinished = true;
        this.root.onDisposeObservable.removeCallback(this.onRootDisposed);
    }

    announceEnd(): void {
        this.onFinishedObservable.notifyObservers(this);
        this.onFinishedObservable.clear();
    }

    /** With its node gone the play is over: at once, or by the end of the update that runs. */
    private readonly onRootDisposed = (): void => {
        this.stop();
        this.clear();
    };
}
