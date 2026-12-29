import {Bezier, IntervalValue, ValueGeneratorFromJSON} from '../functions';
import type {IntervalValueJSON} from '../functions/FunctionJSON';
import {Vector3} from '../math';
import {Particle} from '../Particle';
import {Sequencer, SequencerFromJSON, SequencerJSON} from '../sequencers/Sequencer';
import {readPart} from '../util/JSONUtil';
import {Behavior, BehaviorJSON} from './Behavior';

/** The JSON of sequences of target points: a {@link ApplySequences}. */
export interface ApplySequencesJSON extends BehaviorJSON {
    /** The delay between particles; 0 when absent. */
    delay?: number;
    /** The sequences, each with the time range it plays in. */
    sequencers?: SequenceJSON[];
}

/** One sequence of an {@link ApplySequences}. */
export interface SequenceJSON {
    /** The time range the sequence plays in, in seconds. */
    range: IntervalValueJSON;
    /** The points it moves particles to. */
    sequencer: SequencerJSON;
}

/** Where one particle is in the sequences. */
interface SequenceState {
    /** The particle's order of emission; it picks the particle's point and delays its moves. */
    id: number;
    /** Where the current move started. */
    begin: Vector3;
    /** Where the current move ends. */
    dst: Vector3;
    /** Whether a move is under way. */
    inMotion: boolean;
    /** The sequence the move is to, so that a move cut short by the next sequence starts afresh. */
    sequence: number;
}

/**
 * Moves particles onto the points of one sequence after another, so that together they draw a
 * picture, such as a word or a logo, then re-form into the next: a scripted formation, as a
 * three.quarks sequence.
 *
 * Each sequence plays over its time range, in seconds since the behavior started. While it
 * plays, every particle moves along a straight line from where it was to its own point of the
 * sequence, easing in and out ({@link ApplySequences.BEZIER}); a {@link Sequencer} picks the
 * point from the particle's order of emission (the n-th particle emitted takes point n, wrapping
 * around). Each particle's move starts `delay` seconds after the one before it, so a cloud forms
 * in order rather than all at once. Outside its move, a particle is left to the system's forces
 * and velocity.
 *
 * A sequence ends where the next one starts: a particle delayed past that point leaves its move
 * unfinished and takes its move to the next sequence, from where it got to.
 *
 * The time and the emission count go back to zero when the behavior is reset, which the system
 * does when it restarts (`restart()`, `play()` after it finished, or a setter that restarts it),
 * not on each loop of a looping system, so particles emitted late in a long-running system take
 * ever later starts. Use it with a system that emits its particles at the start (a burst) and
 * plays the sequences once. The plays of a `SharedEffect` go by one time and one count, so those of
 * an effect with sequences must not overlap: an `EffectPool` gives each its own. Applies in every
 * render mode.
 */
export class ApplySequences implements Behavior {
    /**
     * The ease every move to a sequence point follows: `Bezier(0, 0, 1, 1)`, the smoothstep
     * `3t² − 2t³`, which starts and ends at rest. It is shared by every instance.
     */
    static BEZIER: Bezier = new Bezier(0, 0, 1, 1);
    type = 'ApplySequences';
    /** The sequences in time order, each with the time range it plays in. */
    sequencers: Array<[IntervalValue, Sequencer]> = [];

    /**
     * Seconds the behavior has run.
     * @internal
     */
    time = 0;
    /**
     * The sequence playing now.
     * @internal
     */
    index = 0;
    /**
     * Particles emitted since the behavior started; each takes the next point of a sequence. Goes
     * back to 0 on {@link ApplySequences.reset | reset}.
     * @internal
     */
    pCount = 0;

    /** Seconds between one particle's start of a move and the next one's; 0 moves them all together. */
    delay: number;
    /**
     * Scratch value.
     * @internal
     */
    tempV: Vector3 = new Vector3();

    constructor(delayBetweenParticles: number) {
        this.delay = delayBetweenParticles;
    }

    /** Each particle's place in the sequences; a pooled particle keeps its entry and reuses it. */
    private readonly states = new WeakMap<Particle, SequenceState>();

    initialize(particle: Particle): void {
        const state = this.states.get(particle);
        if (state) {
            state.id = this.pCount;
            state.inMotion = false;
        } else {
            this.states.set(particle, {
                id: this.pCount,
                begin: new Vector3(),
                dst: new Vector3(),
                inMotion: false,
                sequence: 0,
            });
        }
        this.pCount++;
    }

    /** Starts the sequences over: time 0, the first sequence, and the next particle emitted takes point 0. */
    reset() {
        this.time = 0;
        this.index = 0;
        this.pCount = 0;
    }

    update(particle: Particle, delta: number): void {
        const sequencer = this.sequencers[this.index];
        if (sequencer === undefined) {
            // Nothing appended yet (an editor adds the behavior before its sequences).
            return;
        }
        const state = this.states.get(particle);
        if (state === undefined) {
            // Not initialised by this behavior (added after the particle was emitted).
            return;
        }
        const [range, points] = sequencer;
        const delay = state.id * this.delay;
        if (this.time >= range.a + delay && this.time <= range.b + delay) {
            if (!state.inMotion || state.sequence !== this.index) {
                state.inMotion = true;
                state.sequence = this.index;
                state.begin.copy(particle.position);
                points.transform(state.dst, state.id);
            }
            // A range with no length jumps straight to the point.
            const span = range.b - range.a;
            particle.position.lerpVectors(
                state.begin,
                state.dst,
                ApplySequences.BEZIER.genValue(span > 0 ? (this.time - range.a - delay) / span : 1)
            );
        } else if (this.time > range.b + delay) {
            if (state.inMotion && state.sequence === this.index) {
                // The frame that steps past the end of the move lands the particle on its point.
                particle.position.copy(state.dst);
            }
            state.inMotion = false;
        }
    }

    frameUpdate(delta: number): void {
        while (this.index + 1 < this.sequencers.length && this.time >= this.sequencers[this.index + 1][0].a) {
            this.index++;
        }
        this.time += delta;
    }

    /** Adds `sequencer`, played over the time range `range` (its `a` to `b`, in seconds). */
    appendSequencer(range: IntervalValue, sequencer: Sequencer) {
        this.sequencers.push([range, sequencer]);
    }

    toJSON(): ApplySequencesJSON {
        return {
            type: this.type,
            delay: this.delay,
            sequencers: this.sequencers.map(([range, sequencer]) => ({
                range: range.toJSON(),
                sequencer: sequencer.toJSON(),
            })),
        };
    }

    /**
     * Reads {@link ApplySequences.toJSON} output; a sequence of a type this version does not know
     * is skipped.
     */
    static fromJSON(json: ApplySequencesJSON): Behavior {
        const seq = new ApplySequences(typeof json.delay === 'number' ? json.delay : 0);
        const read = (entry: SequenceJSON | null) => {
            const sequencer = entry ? readPart(entry, 'sequencer', SequencerFromJSON) : SequencerFromJSON(entry);
            if (entry && sequencer !== undefined) {
                seq.sequencers.push([readPart(entry, 'range', ValueGeneratorFromJSON) as IntervalValue, sequencer]);
            }
        };
        readPart(json, 'sequencers', (list) => {
            if (Array.isArray(list)) list.forEach((_, index) => readPart(list, index, read));
        });
        return seq;
    }

    clone(): Behavior {
        const applySequences = new ApplySequences(this.delay);
        applySequences.sequencers = this.sequencers.map((seq) => [seq[0].clone() as IntervalValue, seq[1].clone()]);
        return applySequences;
    }
}
