import {
    ConstantValue,
    FunctionValueGenerator,
    IntervalValue,
    PiecewiseBezier,
    RandomBetweenCurves,
    ValueGenerator,
    ValueGeneratorFromJSON,
} from '../functions';
import type {ValueGeneratorJSON} from '../functions/FunctionJSON';
import type {GeneratorMemory} from '../functions/GeneratorMemory';
import {constantOrGenerator, refuseInput, valueGeneratorFrom, type ValueInput} from '../functions/inputs';
import type {IParticleSystem} from '../IParticleSystem';
import {IParticle, Particle} from '../Particle';
import {readPart} from '../util/JSONUtil';
import {Behavior, BehaviorJSON} from './Behavior';
import {stepEndAge, stepEndLife} from './stepAge';

/**
 * How {@link FrameOverLife} plays the sheet, beyond sampling `frame` over the
 * particle's life. Every field is optional, and leaving them all out keeps the
 * plain life-fraction behaviour.
 */
export interface FrameOverLifeOptions {
    /**
     * Frames per second. Above zero the sheet plays by the particle's age in
     * seconds instead of its life fraction, Unity's "FPS" time mode: `frame`
     * then gives the first frame of the segment, and the frame advances by one
     * every `1 / fps` seconds. Needs {@link frameCount}. As in Unity, the frame
     * runs on between whole frames (2.5 halfway from frame 2 to frame 3), so a
     * system with `blendTiles` fades each frame into the next at any frame rate;
     * without it the tile shown is the whole frame.
     */
    fps?: number;
    /**
     * Life mode only: how many times `frame` plays over the particle's life
     * (Unity's "Cycles"). Default 1.
     */
    cycles?: number;
    /**
     * Frames in the segment that plays, from the first frame. In FPS mode the
     * frame wraps (or holds, see {@link loop}) at it, counted from `frame`;
     * in life mode the curve plus a {@link startFrame} offset wraps into
     * `[0, frameCount)`, so the curve should start at frame 0. A curve that goes further
     * without one runs on into the cells that follow.
     *
     * With `blendTiles` the last frame fades into the first wherever the segment plays again: in FPS
     * mode for a particle that lives to see it, over the life from a start frame, from one of several
     * {@link cycles} to the next and, with {@link loop}, at the end. Played once over the life, the
     * segment ends on its last frame; in FPS mode that one fades into the cell after the segment.
     * 0, the default, means no segment.
     */
    frameCount?: number;
    /**
     * Whether the animation goes on from its last frame to its first. Default true in FPS mode and
     * false in life mode.
     *
     * In life mode it plays once, or {@link cycles} times, and ends: the last frame stays, whole, to
     * the end of the life. `true` has it fade into the first there too, in a system with
     * `blendTiles`: for a sheet that loops and that one particle hands over to the next, such as a
     * flame of particles that each play it once. The system's `looping` is another setting.
     *
     * In FPS mode it goes round for as long as the particle lives; `false` plays the segment once and
     * holds its last frame. A particle that lives for just that long needs it: without, it ends
     * where the next round begins.
     */
    loop?: boolean;
    /**
     * FPS mode: every `1 / fps` seconds show a random frame of the segment
     * instead of the next one, each particle its own sequence: the flicker of
     * lightning, sparks or a neon sign. Needs {@link frameCount}; `loop` does
     * not apply. The frames are whole, so `blendTiles` does not fade between
     * them: the next random frame is not the tile after this one. Default false.
     */
    random?: boolean;
    /**
     * Per-particle frame offset, sampled once at birth: `[0, n]`, an `IntervalValue(0, n)`,
     * starts each particle on a random frame (Unity's "Start Frame", which is a
     * fraction of the frames: this is that fraction times {@link frameCount}).
     * As in Unity it is added whole and fraction alike: 4.8 shows the frame 4
     * frames on, blended 0.8 into the next with `blendTiles`. Default none.
     */
    startFrame?: ValueInput<ValueGenerator>;
    /**
     * Play one row of a grid sheet instead of the whole sheet (Unity's Texture Sheet Animation
     * with Animation "Single Row"): the frames in a row, the sheet's columns. `frame`, the
     * cycles, {@link frameCount} and {@link startFrame} then count frames within the row, and the
     * first frame of the row ({@link row}, or a random one with {@link randomRow}) is added. No other
     * row shows: where the animation goes round, `blendTiles` fades the last frame into the first of
     * the row, and frames that run on past the row stay on its last. 0, the default, plays the whole
     * sheet.
     */
    rowLength?: number;
    /** Rows on the sheet, the rows {@link randomRow} picks from. Default 1. */
    rowCount?: number;
    /** With {@link rowLength}: the row played, from 0 at the top (Unity's Row Index). Default 0. */
    row?: number;
    /**
     * With {@link rowLength}: each particle plays a row picked at birth from the
     * {@link rowCount} rows instead of {@link row} (Unity's Row Mode "Random"): a sheet of
     * several takes of one animation, one per row. Default false.
     */
    randomRow?: boolean;
}

/** The JSON of a flipbook frame over life: a {@link FrameOverLife}. */
export interface FrameOverLifeJSON extends BehaviorJSON {
    /** The frame over life. */
    frame: ValueGeneratorJSON;
    /** Frames per second instead of over life. */
    fps?: number;
    /** Times the animation plays over a life. */
    cycles?: number;
    /** Frames the animation spans. */
    frameCount?: number;
    /** Whether the animation goes on from its last frame to its first; absent, it does at a frame rate alone. */
    loop?: boolean;
    /** Whether each particle starts on a random frame. */
    random?: boolean;
    /** The frame each particle starts on. */
    startFrame?: ValueGeneratorJSON;
    /** Frames in the one row played; absent, the whole sheet plays. */
    rowLength?: number;
    /** Rows on the sheet. */
    rowCount?: number;
    /** The row played. */
    row?: number;
    /** Whether each particle plays a random row. */
    randomRow?: boolean;
}

/** How the frames of a flipbook come round; see {@link FrameOverLife._tileLoop}. @internal */
export interface TileLoop {
    /**
     * How many there are from the first on, or Infinity where they run on. At a frame rate only for a
     * particle that lives to see them start over; see {@link FrameOverLife._startsOver}.
     */
    frames: number;
    /** Whether the last stays instead of fading into the first; true with no last one to do so. */
    held: boolean;
    /** How far past the first they get: to a part of the last frame, or only up to it. */
    reach: number;
    /** How far a curve takes them below the first, as a negative number, else 0. */
    low: number;
}

/**
 * Where the animation of a flipbook begins and ends over the life, and stays; see
 * {@link FrameOverLife._ends}. Frames count on from one round to the next here: 16 is the first of
 * the second round of 16. Times are parts of the life, from 0 to 1.
 * @internal
 */
export interface FrameEnds {
    /** How many frames play: of the segment, the row or the sheet; Infinity where that is not known. */
    frames: number;
    /** The last frame; Infinity with none. */
    last: number;
    /** From when on that one stays instead of leading on to the next; Infinity where it never does. */
    lastFrom: number;
    /** Until when it does. */
    lastTo: number;
    /** From when on the first frame, 0, stays instead of leading back to the last; Infinity where it never does. */
    firstFrom: number;
    /** Until when it does. */
    firstTo: number;
    /** Whether the last frame leads to the first anywhere, or back, by a jump of the curve or at the end. */
    rounds: boolean;
    /** The furthest the frames get; NaN where that is not known. */
    reach: number;
    /** The furthest back they get, below 0 before the first; NaN where that is not known. */
    low: number;
}

/** How far from a whole number a frame or a count still is one: sampled curves are off by less. */
const ROUNDING = 0.001;

/** One step of a sampled curve, across which a jump of it is spread. */
const CURVE_STEP = 1 / (PiecewiseBezier.TABLE_SIZE - 1);

/** How far off the start of a piece in a file may be: the Unity exporter works them out as float32. */
const START_ROUNDING = 1e-5;

/** The memory a curve is read with that takes nothing from it. */
const NO_MEMORY: GeneratorMemory = [];

/**
 * {@link FrameOverLife.loop}, a property of each flipbook like the settings next to it, that reads by
 * the mode until it is set. They share the one pair of functions: with a pair each, the engine would
 * keep them all as dictionaries.
 */
const LOOP: PropertyDescriptor & ThisType<FrameOverLife> = {
    configurable: true,
    enumerable: true,
    get(): boolean {
        return this._loop ?? this.fps > 0;
    },
    set(loop: boolean) {
        this._loop = loop;
    },
};

/**
 * Sets the particle's texture tile (`uvTile`) over its life.
 *
 * By default `frame` is sampled at the particle's life fraction. A curve from 0 to
 * the number of frames, 16 for a sheet of 16, gives each of them its share of the
 * life and ends on the last one. One that ends within the sheet, 4 to 8 for the
 * frames 4 to 7, ends on its way into the cell after them: a curve to the last of
 * them, 7, does not, nor does a row of the sheet. The {@link FrameOverLifeOptions}
 * add the rest of Unity's texture sheet animation: playing at a fixed frame rate,
 * several cycles per life, a frame segment that loops or holds, a random start
 * frame, and a random frame on every tick.
 *
 * To play the sheet several times, set {@link FrameOverLifeOptions.cycles} rather than write the rounds
 * into the curve: a curve is read from a table of samples ({@link PiecewiseBezier}), so where it jumps
 * back to the first frame it passes through those in between, for a 256th of the life. A curve in a
 * file that repeats one round so is read as that round and its `cycles`.
 */
export class FrameOverLife implements Behavior {
    type = 'FrameOverLife';

    private _frame!: FunctionValueGenerator | ValueGenerator;

    /** See {@link FrameOverLifeOptions.fps}. */
    fps: number;
    /** See {@link FrameOverLifeOptions.cycles}. */
    cycles: number;
    /** See {@link FrameOverLifeOptions.frameCount}. */
    frameCount: number;
    /** See {@link FrameOverLifeOptions.loop}. Until it is set it reads true in FPS mode, else false. */
    declare loop: boolean;
    /** See {@link FrameOverLifeOptions.random}. */
    random: boolean;
    /** See {@link FrameOverLifeOptions.startFrame}. */
    startFrame?: ValueGenerator;
    /** See {@link FrameOverLifeOptions.rowLength}. */
    rowLength: number;
    /** See {@link FrameOverLifeOptions.rowCount}. */
    rowCount: number;
    /** See {@link FrameOverLifeOptions.row}. */
    row: number;
    /** See {@link FrameOverLifeOptions.randomRow}. */
    randomRow: boolean;

    /** A per-particle sample that sets each particle's random sequence apart. */
    private readonly salt = new IntervalValue(0, 1);

    /** {@link loop} as set; unset, it goes by the mode. @internal */
    _loop?: boolean;

    /** The system the behavior runs in, whose sheet has the frames that play. */
    private _system?: IParticleSystem;

    /** What {@link _ends} returns. */
    private readonly ends: FrameEnds = {
        frames: Infinity,
        last: Infinity,
        lastFrom: Infinity,
        lastTo: 1,
        firstFrom: Infinity,
        firstTo: 1,
        rounds: false,
        reach: 0,
        low: 0,
    };

    /**
     * What {@link frameAt} has worked out {@link ends} from in the step being taken, see {@link renewEnds}.
     * Its `frame` is null without any, and undefined before the first step, when none are kept.
     */
    private readonly endsOf = {
        frame: undefined as FunctionValueGenerator | ValueGenerator | null | undefined,
        start: 0,
        cycles: 1,
        frameCount: 0,
        rowLength: 0,
        loop: false,
    };

    /** What {@link _tileLoop} returns. */
    private readonly tileLoop: TileLoop = {frames: Infinity, held: false, reach: 0, low: 0};

    /**
     * @param frame - See {@link FrameOverLife.frame}. A number is that one frame. `[min, max]` is
     *   refused, since it would hold each particle on one random frame where it reads as playing from
     *   the one to the other: give a curve to play frames, or an `IntervalValue` for a random one.
     * @param options - How the sheet plays.
     */
    constructor(frame: number | FunctionValueGenerator | ValueGenerator, options: FrameOverLifeOptions = {}) {
        this.frame =
            constantOrGenerator(frame) ??
            refuseInput('frame', 'a number, a curve that plays the frames or an IntervalValue for a random one', frame);
        this.fps = options.fps ?? 0;
        this.cycles = options.cycles ?? 1;
        this.frameCount = options.frameCount ?? 0;
        this._loop = options.loop ?? undefined;
        Object.defineProperty(this, 'loop', LOOP);
        this.random = options.random ?? false;
        this.startFrame = options.startFrame == null ? undefined : valueGeneratorFrom(options.startFrame, 'startFrame');
        this.rowLength = wholeAtLeast(options.rowLength, 0);
        this.rowCount = wholeAtLeast(options.rowCount, 1);
        this.row = wholeAtLeast(options.row, 0);
        this.randomRow = options.randomRow === true;
    }

    /**
     * The frame (texture tile index) over the particle's life fraction, or the first frame of the
     * segment in FPS mode.
     */
    get frame(): FunctionValueGenerator | ValueGenerator {
        return this._frame;
    }

    /**
     * The frame (texture tile index) over the particle's life fraction, or the first frame of the
     * segment in FPS mode.
     */
    set frame(frame: FunctionValueGenerator | ValueGenerator) {
        this._frame = frame;
    }

    /**
     * True when no option is in play and the frame is just `frame` at the life fraction, up to the
     * last one of the sheet.
     */
    isPlain(): boolean {
        return !(this.fps > 0) && this.cycles === 1 && this.startFrame === undefined && !(this.rowLength > 0);
    }

    initialize(particle: Particle, particleSystem?: IParticleSystem): void {
        if (particleSystem !== undefined) {
            this._system = particleSystem;
        }
        this._frame.startGen(particle.memory);
        this.startFrame?.startGen(particle.memory);
        // Claimed whether or not `random` is on, so turning it on mid-play
        // reads each particle's own salt, not another generator's slot.
        this.salt.startGen(particle.memory);
    }

    update(particle: Particle, delta: number): void {
        particle.uvTile = this.frameAt(particle, stepEndAge(particle, delta), stepEndLife(particle, delta));
    }

    updateAll(particles: Array<Particle>, count: number, delta: number): void {
        const ends = this._ends();
        const overridden = this.frameAt !== FrameOverLife.prototype.frameAt;
        for (let i = 0; i < count; i++) {
            const particle = particles[i];
            if (particle.age >= particle.life) {
                continue;
            }
            const age = stepEndAge(particle, delta);
            const t = stepEndLife(particle, delta);
            particle.uvTile = overridden ? this.frameAt(particle, age, t) : this.frameWithin(particle, age, t, ends);
        }
    }

    /** The tile for `particle` at `age` seconds, `t` being that age over its life. */
    frameAt(particle: Particle, age: number, t: number): number {
        // At a frame rate it has none.
        if (!(this.fps > 0)) {
            this.renewEnds();
        }
        return this.frameWithin(particle, age, t, this.ends);
    }

    /**
     * Works {@link ends} out where the options are not those it goes by. A subclass is asked for the
     * frame of each particle, and they all have the same ends, unless it sets an option for each.
     */
    private renewEnds(): void {
        const {endsOf: of, _frame: frame, startFrame, cycles, frameCount, rowLength, loop} = this;
        const start = startFrame !== undefined ? peakOf(startFrame) : -Infinity;
        if (
            of.frame === frame &&
            Object.is(of.start, start) &&
            of.cycles === cycles &&
            of.frameCount === frameCount &&
            of.rowLength === rowLength &&
            of.loop === loop
        ) {
            return;
        }
        const inStep = of.frame !== undefined;
        this._ends();
        if (inStep) {
            of.frame = frame;
            of.start = start;
            of.cycles = cycles;
            of.frameCount = frameCount;
            of.rowLength = rowLength;
            of.loop = loop;
        }
    }

    /**
     * {@link frameAt}, given where the animation ends. The two modes are functions of their own, short
     * enough for the engine to inline the one in use.
     */
    private frameWithin(particle: Particle, age: number, t: number, ends: FrameEnds): number {
        const frame = this.fps > 0 ? this.frameAtRate(particle, age, t) : this.frameOverLife(particle, t, ends);
        const length = this.rowLength;
        if (!(length > 0)) {
            return frame;
        }
        // Within the row, the frame never runs into the next one.
        return this.rowOf(particle) * length + Math.min(Math.max(frame, 0), length - ROUNDING);
    }

    /** The row a particle plays: the set one, or its own pick from its salt. */
    private rowOf(particle: Particle): number {
        if (!this.randomRow) {
            return this.row;
        }
        return Math.min(Math.floor(this.saltOf(particle) * this.rowCount), this.rowCount - 1);
    }

    /** The frame in FPS mode, counted from the first of the sheet or of the row. */
    private frameAtRate(particle: Particle, age: number, t: number): number {
        const first = this.sampleFrame(particle, t);
        const n = this.frameCount;
        // Unity's frame in FPS mode is not floored: the part past the whole frame is how far
        // it has blended into the next (AnimBlend), as in life mode.
        let played = age * this.fps + this.offset(particle);
        if (this.random && n > 0) {
            const tick = Math.floor(played);
            return first + Math.floor(FrameOverLife.hash(tick, this.saltOf(particle)) * n);
        }
        if (n > 0) {
            played = this.loop ? FrameOverLife.wrap(played, n) : Math.min(played, n - 1);
        }
        return first + played;
    }

    /** The frame in life mode, counted from the first of the sheet or of the row. */
    private frameOverLife(particle: Particle, t: number, ends: FrameEnds): number {
        let frame = this.sampleFrame(particle, this.curveTime(t)) + this.offset(particle);
        if (frame > ends.last && t >= ends.lastFrom && t <= ends.lastTo) {
            frame = ends.last;
        }
        if (frame < 0 && t >= ends.firstFrom && t <= ends.firstTo) {
            frame = 0;
        }
        return this.startFrame !== undefined && this.frameCount > 0
            ? FrameOverLife.wrap(frame, this.frameCount)
            : frame;
    }

    /** Where the curve is at `t` of the life: as far on, or as far through one of the {@link cycles}. */
    private curveTime(t: number): number {
        const {cycles} = this;
        if (cycles === 1 || !(cycles > 0)) {
            return t;
        }
        const turns = t * cycles;
        return t >= 1 ? this._cycleEnd() : turns - Math.floor(turns);
    }

    /**
     * How far through its last cycle the life ends. After whole {@link cycles} that is all the way:
     * the last instant shows the last frame, not the first of a new cycle.
     * @internal
     */
    _cycleEnd(): number {
        const part = this.cycles % 1;
        return part > ROUNDING ? part : 1;
    }

    /** The frames of the segment, whole; no end to them without one. */
    private segment(): number {
        return this.frameCount > 0 ? Math.max(Math.ceil(this.frameCount - ROUNDING), 1) : Infinity;
    }

    /**
     * Where the animation of the particles of `system` ends over the life, and where it begins.
     *
     * Its last frame fades into the first only where the animation goes on into it, from one round to
     * the next: where a cycle ends, where the curve itself jumps back, as the Unity exporter wrote
     * Cycles up to 1.5.0, where it runs on past the last frame, and with {@link loop} at the end.
     * Anywhere else, above all at the end of the last round, the last frame stays, whole. So does the
     * first for a curve that dips below it by less than a frame, above all at the start of the first
     * round. A frame that does not move has no end, nor has a curve of a kind that does not tell how
     * far it goes, but for the row it plays, or in a system that does not say how large its sheet is.
     * The object is reused.
     * @internal
     */
    _ends(system = this._system): FrameEnds {
        const {ends, startFrame, _frame: frame} = this;
        if (this.endsOf.frame) {
            this.endsOf.frame = null;
        }
        ends.last = ends.lastFrom = ends.firstFrom = Infinity;
        ends.lastTo = ends.firstTo = 1;
        ends.rounds = false;
        if (this.fps > 0) {
            return ends;
        }
        const start = startFrame !== undefined ? peakOf(startFrame) : 0;
        const reach = peakOf(frame) + start;
        const edge = edgeOf(frame) + start;
        ends.reach = reach;
        ends.low = lowOf(frame) + (startFrame !== undefined ? lowOf(startFrame) : 0);

        // The frames of the segment, where the curve keeps to it, else of the row, else of the sheet;
        // and the end of the round that the animation ends in.
        const wraps = startFrame !== undefined && this.frameCount > 0;
        const row = this.rowLength > 0 ? this.rowLength : Infinity;
        const segment = this.segment();
        // A system without a sheet, of one cell, has no frames of its own.
        const cells = cellsOf(system);
        let frames = wraps ? this.frameCount : row < Infinity ? row : cells > 1 ? cells : Infinity;
        let end = frames;
        if (!wraps && segment < frames && ends.low < segment - ROUNDING && endsBy(segment, reach, edge)) {
            frames = end = segment;
        } else if (wraps || row === Infinity) {
            end = Math.max(Math.round(reach / frames), 1) * frames;
            end = endsBy(end, reach, edge) ? end : Infinity;
        }
        ends.frames = frames;
        if (frame.type !== 'function' || !(Math.abs(frames - Math.round(frames)) <= ROUNDING)) {
            return ends;
        }

        ends.last = end - 1;
        ends.lastFrom = 0;
        // A start frame below 0 is one of those before the first, and leads on to it.
        if (startFrame === undefined && ends.low < 0 && ends.low > -1) {
            ends.firstFrom = 0;
        }
        // Frames that run past their row stay on its last one, in every cycle. So do those of a part of the
        // sheet where nothing fades: the cell after its last frame is none of the part.
        const cuts = (wraps || frames === segment) && system?._blendsTiles?.() === false;
        if (!cuts && (wraps || !(reach > row + ROUNDING))) {
            if (this.loop) {
                this.goRound();
            } else {
                this.findRounds(frame, frames, system);
            }
        }
        if (ends.lastFrom <= 0 && ends.lastTo >= 1 && !(reach <= ends.last)) {
            ends.reach = ends.last;
        }
        if (ends.firstFrom <= 0 && ends.firstTo >= 1) {
            ends.low = 0;
        }
        return ends;
    }

    /** Has the last frame lead on to the first throughout the life, and the first back to it. */
    private goRound(): void {
        const {ends} = this;
        ends.rounds = true;
        ends.lastFrom = ends.firstFrom = Infinity;
    }

    /**
     * Has {@link ends} go by where `curve` takes the `frames` from the end of a round to the start of
     * the next: between two cycles, at a jump of its own, and where a ring buffer has the particles
     * live over again.
     */
    private findRounds(
        curve: FunctionValueGenerator | ValueGenerator,
        frames: number,
        system: IParticleSystem | undefined
    ): void {
        if (curve instanceof RandomBetweenCurves) {
            this.findRounds(curve.curve1, frames, system);
            this.findRounds(curve.curve2, frames, system);
            return;
        }
        if (!(curve instanceof PiecewiseBezier)) {
            return;
        }
        const {functions} = curve;
        let before = NaN;
        for (let i = 0; i < functions.length; i++) {
            const start = functions[i][1];
            const length = curve.getEndX(i) - start;
            // A piece without a length shows nothing.
            if (length > 0) {
                const {p} = functions[i][0];
                this.addJump(before - p[0], start, frames);
                before = p[3];
                // One no longer than a step of the sampled curve is a jump itself. A saw-tooth drawn in
                // Unity falls so, for want of two keys at one time.
                if (length <= CURVE_STEP) {
                    this.addJump(p[0] - p[3], start, frames);
                }
            }
        }
        this.addJump(curve.genValue(NO_MEMORY, 1) - curve.genValue(NO_MEMORY, 0), 1, frames);
        const ring = system?._ringBufferStep?.();
        if (ring !== undefined && !ring.pause && ring.loopEnd > ring.loopStart) {
            const end = curve.genValue(NO_MEMORY, this.curveTime(ring.loopEnd));
            // A jump of the curve right where they come back to is behind them.
            const after = Math.min(ring.loopStart + CURVE_STEP / (this.cycles > 0 ? this.cycles : 1), 1);
            if (
                roundsIn(end - curve.genValue(NO_MEMORY, this.curveTime(ring.loopStart)), frames) !== 0 ||
                roundsIn(end - curve.genValue(NO_MEMORY, this.curveTime(after)), frames) !== 0
            ) {
                this.goRound();
            }
        }
    }

    /**
     * Has {@link ends} go by a jump of `drop` frames down at `at` in the curve, if it is one from round
     * to round. Until the first of them the first frame stays and from the last of them on the last
     * one does; in an animation that plays backwards, whose jumps go up, the other way about.
     */
    private addJump(drop: number, at: number, frames: number): void {
        const cycles = this.cycles > 0 ? this.cycles : 1;
        // Where the life begins it comes from no round, and where the life ends it leads to none: from the
        // first cycle to have one in between to the last.
        const first = at < CURVE_STEP ? 1 : 0;
        const last = Math.ceil(cycles - at - CURVE_STEP) - 1;
        if (last < first || roundsIn(drop, frames) === 0) {
            return;
        }
        const {ends} = this;
        ends.rounds = true;
        // A step of the sampled curve is still part of the jump.
        const until = (first + at - CURVE_STEP) / cycles;
        const from = (last + at + CURVE_STEP) / cycles;
        if (drop > 0) {
            ends.firstTo = Math.min(ends.firstTo, until);
            ends.lastFrom = Math.max(ends.lastFrom, from);
        } else {
            ends.lastTo = Math.min(ends.lastTo, until);
            ends.firstFrom = Math.max(ends.firstFrom, from);
        }
    }

    /**
     * Whether a frame of the particles of `system` fades into another cell than the next of the
     * sheet, so that each has to say into which; see {@link _writeTileSteps}.
     * @internal
     */
    _stepsTiles(system = this._system): boolean {
        if (!(this.rowLength > 0 || this.frameCount > 0)) {
            return false;
        }
        const {frames, held, reach, low} = this._tileLoop(system);
        const row = this.rowLength > 0 ? this.rowLength : Infinity;
        let start = 0;
        if (this.fps > 0) {
            const {_frame: frame} = this;
            // First frames that differ by particle can be any: between two cells, or late in the row.
            start = frame instanceof ConstantValue ? frame.value : this.rowLength + 0.5;
        }
        const first = Math.floor(start + ROUNDING);
        if (first + frames > row) {
            return true;
        }
        // The last cell of the sheet is followed by the first, unless it stays.
        const differs = frames < Infinity && (held || frames % cellsOf(system) !== 0);
        return differs && (!(reach + start - first <= frames - 1 + ROUNDING) || low < -ROUNDING);
    }

    /**
     * How the frames of the particles of `system` come round, counted from the first of the sheet or
     * of the row, at a frame rate from the particle's own first frame. They end with the row whatever
     * their number, and there the last one stays. A part of the sheet comes round where it plays
     * again and the curve keeps to it. The object is reused.
     * @internal
     */
    _tileLoop(system = this._system): TileLoop {
        const {tileLoop: loop, startFrame} = this;
        const segment = this.segment();
        loop.frames = segment;
        loop.held = false;
        loop.low = 0;
        if (this.fps > 0) {
            loop.held = this.random || !this.loop;
            loop.reach = loop.held ? segment - 1 : segment;
        } else {
            const {frames, reach, low, rounds} = this._ends(system);
            const wraps = startFrame !== undefined && segment < Infinity;
            const row = this.rowLength > 0 ? this.rowLength : Infinity;
            const inside = reach <= segment - 1 + ROUNDING && low >= -ROUNDING;
            loop.reach = wraps && !inside ? segment : reach;
            if (rounds && !wraps && row === Infinity) {
                loop.low = Math.min(low, 0);
            }
            if (loop.reach > row + ROUNDING) {
                loop.frames = Infinity;
            } else if (!(wraps || (rounds && frames === segment && loop.low >= -1 - ROUNDING)) || !(segment < row)) {
                loop.frames = row;
            }
        }
        loop.held ||= loop.frames === Infinity;
        return loop;
    }

    /** Whether the segment starts over at the frame rate before the life of `particle` ends. @internal */
    _startsOver(particle: Particle): boolean {
        return particle.life * this.fps + this.offset(particle) > this.frameCount + ROUNDING;
    }

    /**
     * Writes after each frame the step from its cell to the one it fades into, as VFX Graph's
     * `texIndexBlend`: 1 to the next, from the last frame of a row or of a part of the sheet back to
     * the first, and 0 where that one stays. The frames are those of the first `count` of
     * `particles`, `stride` apart in `tiles` from `at` on.
     *
     * With `mayDiffer` other code may have set some since: a behavior after this one, or a `frameAt`
     * of a subclass. Which frames such a one belongs to is not known, so it fades into the next cell.
     * Code can also set those of a paused system, which keeps them: next to the frames that come
     * round, such a one stays as it is.
     * @internal
     */
    _writeTileSteps(
        tiles: Float32Array,
        at: number,
        particles: ArrayLike<IParticle>,
        count: number,
        system = this._system,
        mayDiffer = false,
        stride = 2
    ): void {
        const {held, frames} = this._tileLoop(system);
        const {rowLength, ends} = this;
        const atRate = this.fps > 0;
        const paused = system?.paused === true;
        for (let i = 0, o = at; i < count; i++, o += stride) {
            if (mayDiffer && tiles[o] !== this.frameGiven(particles[i] as Particle, ends)) {
                tiles[o + 1] = 1;
                continue;
            }
            let first = 0;
            let end = frames;
            let stays = held;
            if (atRate) {
                const particle = particles[i] as Particle;
                const start = this.sampleFrame(particle, Math.min(particle.age / particle.life, 1));
                first = Math.floor(start + ROUNDING);
                if (!held && !this._startsOver(particle)) {
                    end = rowLength > 0 ? rowLength : Infinity;
                    stays = end === Infinity;
                }
                end += first;
            }
            let frame = tiles[o];
            let row = 0;
            if (rowLength > 0) {
                // Counted from the first of its row.
                row = Math.floor(frame / rowLength) * rowLength;
                frame -= row;
                first = Math.max(first, 0);
                if (end > rowLength) {
                    end = rowLength;
                    stays = true;
                }
            }
            // One past them or before, by a first frame between two cells, a curve or rounding.
            const past = Math.floor(frame) === end;
            const before = frame < first && frame >= first - 1 - ROUNDING;
            if (
                !stays &&
                (past || before) &&
                !(paused && tiles[o] !== this.frameGiven(particles[i] as Particle, ends))
            ) {
                // Brought up to the last, it must not round to the one past that.
                frame = past ? frame + first - end : Math.min(frame + end - first, end - ROUNDING);
                tiles[o] = row + frame;
            }
            const cell = Math.floor(frame);
            tiles[o + 1] = cell !== end - 1 ? 1 : stays ? 0 : first - cell;
        }
    }

    /** The frame the last step has given `particle`, as its `uvTile` holds it; not what a subclass makes of it. */
    private frameGiven(particle: Particle, ends: FrameEnds): number {
        const {life} = particle;
        const age = Math.min(particle.age, life);
        return Math.fround(this.frameWithin(particle, age, age / life, ends));
    }

    /** The start frame offset, fraction kept, as Unity adds its Start Frame. */
    private offset(particle: Particle): number {
        return this.startFrame !== undefined ? this.startFrame.genValue(particle.memory) : 0;
    }

    /** The particle's salt; 0 for a particle born before this behaviour was added. */
    private saltOf(particle: Particle): number {
        const value = particle.memory[this.salt.indexCount];
        return typeof value === 'number' ? value : 0;
    }

    /** A stable pseudo-random number in [0, 1) for a tick of a particle's sequence. */
    private static hash(step: number, salt: number): number {
        const x = Math.sin(step * 12.9898 + salt * 7833.233) * 43758.5453;
        return Math.min(x - Math.floor(x), 0.999999);
    }

    /**
     * `value` brought among the `n` frames from 0 on. One that is short of a whole frame by rounding, as
     * the ages of particles add up to, counts as whole: just below `n`, it would be `n` as a float32.
     */
    private static wrap(value: number, n: number): number {
        const frame = Math.max(value, Math.floor(value + ROUNDING));
        return Math.max(frame - Math.floor((frame + ROUNDING) / n) * n, 0);
    }

    private sampleFrame(particle: Particle, t: number): number {
        return this._frame.type === 'function'
            ? this._frame.genValue(particle.memory, t)
            : this._frame.genValue(particle.memory);
    }

    frameUpdate(delta: number, particleSystem?: IParticleSystem): void {
        if (particleSystem !== undefined) {
            this._system = particleSystem;
        }
        this._frame.refreshTable?.();
        this.endsOf.frame = null;
    }

    /** {@link loop} as set, a property that a subclass has put in its place included; undefined while it goes by the mode. */
    private loopSetting(): boolean | undefined {
        const byMode = this.fps > 0;
        return this.loop === byMode ? this._loop : this.loop;
    }

    toJSON(): FrameOverLifeJSON {
        const loop = this.loopSetting();
        return {
            type: this.type,
            frame: this.frame.toJSON(),
            ...(this.fps > 0 ? {fps: this.fps} : {}),
            ...(this.cycles !== 1 ? {cycles: this.cycles} : {}),
            ...(this.frameCount > 0 ? {frameCount: this.frameCount} : {}),
            ...(loop === false || (loop === true && !(this.fps > 0)) ? {loop} : {}),
            ...(this.random ? {random: true} : {}),
            ...(this.startFrame !== undefined ? {startFrame: this.startFrame.toJSON()} : {}),
            ...(this.rowLength > 0 ? {rowLength: this.rowLength} : {}),
            ...(this.rowCount !== 1 ? {rowCount: this.rowCount} : {}),
            ...(this.row !== 0 ? {row: this.row} : {}),
            ...(this.randomRow ? {randomRow: true} : {}),
        };
    }

    /**
     * Reads {@link FrameOverLife.toJSON} output; a field the JSON leaves out takes its default. A
     * curve over the life that repeats the same round from its start, each started by a jump, as the
     * Unity exporter wrote Cycles up to 1.5.0, is read as one round, played that many times the `cycles`.
     */
    static fromJSON(json: FrameOverLifeJSON): Behavior {
        let frame = readPart(json, 'frame', ValueGeneratorFromJSON) as FunctionValueGenerator | ValueGenerator;
        const fps = typeof json.fps === 'number' ? json.fps : 0;
        let cycles = typeof json.cycles === 'number' ? json.cycles : 1;
        const rounds = fps > 0 ? 1 : roundsOf(frame);
        if (rounds > 1) {
            frame = firstRound(frame, rounds);
            // No cycles is one.
            cycles = (cycles > 0 ? cycles : 1) * rounds;
        }
        return new FrameOverLife(frame, {
            fps,
            cycles,
            frameCount: typeof json.frameCount === 'number' ? json.frameCount : undefined,
            loop: typeof json.loop === 'boolean' ? json.loop : undefined,
            random: json.random === true,
            startFrame:
                json.startFrame !== undefined
                    ? (readPart(json, 'startFrame', ValueGeneratorFromJSON) as ValueGenerator)
                    : undefined,
            rowLength: typeof json.rowLength === 'number' ? json.rowLength : undefined,
            rowCount: typeof json.rowCount === 'number' ? json.rowCount : undefined,
            row: typeof json.row === 'number' ? json.row : undefined,
            randomRow: json.randomRow === true,
        });
    }

    clone(): Behavior {
        return new FrameOverLife(this.frame.clone(), {
            fps: this.fps,
            cycles: this.cycles,
            frameCount: this.frameCount,
            loop: this.loopSetting(),
            random: this.random,
            startFrame: this.startFrame?.clone() as ValueGenerator | undefined,
            rowLength: this.rowLength,
            rowCount: this.rowCount,
            row: this.row,
            randomRow: this.randomRow,
        });
    }
    reset(): void {}
}

/** The most `generator` gives over a life, whatever it rolls; NaN for one of a kind that does not tell. */
function peakOf(generator: FunctionValueGenerator | ValueGenerator): number {
    if (generator instanceof PiecewiseBezier) {
        generator.refreshTable();
        return generator._peak;
    }
    if (generator instanceof RandomBetweenCurves) {
        return Math.max(peakOf(generator.curve1), peakOf(generator.curve2));
    }
    if (generator instanceof IntervalValue) {
        return Math.max(generator.a, generator.b);
    }
    return generator instanceof ConstantValue ? generator.value : NaN;
}

/** The least `generator` gives over a life, as {@link peakOf} has the most. */
function lowOf(generator: FunctionValueGenerator | ValueGenerator): number {
    if (generator instanceof PiecewiseBezier) {
        generator.refreshTable();
        return generator._low;
    }
    if (generator instanceof RandomBetweenCurves) {
        return Math.min(lowOf(generator.curve1), lowOf(generator.curve2));
    }
    if (generator instanceof IntervalValue) {
        return Math.min(generator.a, generator.b);
    }
    return generator instanceof ConstantValue ? generator.value : NaN;
}

/** The most `generator` gives at either end of a life. */
function edgeOf(generator: FunctionValueGenerator | ValueGenerator): number {
    if (generator instanceof PiecewiseBezier) {
        return Math.max(generator.genValue(NO_MEMORY, 0), generator.genValue(NO_MEMORY, 1));
    }
    return generator instanceof RandomBetweenCurves
        ? Math.max(edgeOf(generator.curve1), edgeOf(generator.curve2))
        : peakOf(generator);
}

/**
 * Whether frames that get to `reach`, and to `edge` at either end of the life, end by `end`. They may
 * overshoot it by less than one on the way, as an eased curve does, but not stay past it.
 */
function endsBy(end: number, reach: number, edge: number): boolean {
    return reach < end + 1 && edge <= end + ROUNDING;
}

/**
 * How many times `frame` plays the same round, each started by a jump: the most there are, or 1 for
 * one that does not repeat. Of two curves at least one jumps; the other may stay where it is.
 */
function roundsOf(frame: FunctionValueGenerator | ValueGenerator): number {
    const curves = frame instanceof RandomBetweenCurves ? [frame.curve1, frame.curve2] : [frame];
    if (!curves.every((curve) => curve instanceof PiecewiseBezier) || !curves.some(jumpsBack)) {
        return 1;
    }
    let rounds = Math.max(...curves.map((curve) => curve.functions.length));
    while (rounds > 1 && !curves.every((curve) => repeats(curve, rounds))) {
        rounds--;
    }
    return rounds;
}

/** Whether `curve` ends elsewhere than it begins, so that a round of it starts with a jump. */
function jumpsBack({functions}: PiecewiseBezier): boolean {
    return functions.length > 0 && functions[functions.length - 1][0].p[3] !== functions[0][0].p[0];
}

/**
 * Whether `curve` is the same round `rounds` times over: the same pieces, to the digit, each as far
 * into its round. A single piece that stays at one value is that of any number of rounds.
 */
function repeats({functions}: PiecewiseBezier, rounds: number): boolean {
    const length = functions.length / rounds;
    // A curve is held before its first piece, once: with a later start no round is like the first.
    if (!(Math.abs(functions[0]?.[1]) <= START_ROUNDING)) {
        return false;
    }
    if (functions.length === 1) {
        const {p} = functions[0][0];
        return p.every((value) => value === p[0]);
    }
    return (
        length % 1 === 0 &&
        functions.slice(length).every(([{p}, start], i) => {
            const [before, startBefore] = functions[i];
            return (
                p.every((value, k) => value === before.p[k]) &&
                Math.abs(start - startBefore - 1 / rounds) <= START_ROUNDING
            );
        })
    );
}

/** The first of the `rounds` that `frame` repeats, over the whole of the life. */
function firstRound(
    frame: FunctionValueGenerator | ValueGenerator,
    rounds: number
): FunctionValueGenerator | ValueGenerator {
    if (frame instanceof RandomBetweenCurves) {
        return new RandomBetweenCurves(
            firstRound(frame.curve1, rounds) as PiecewiseBezier,
            firstRound(frame.curve2, rounds) as PiecewiseBezier
        );
    }
    const {functions} = frame as PiecewiseBezier;
    return new PiecewiseBezier(
        functions
            .slice(0, Math.ceil(functions.length / rounds))
            .map(([piece, start]) => [piece, Math.min(start * rounds, 1)])
    );
}

/** How many rounds of `frames` a jump of `drop` frames is, to within one of them; else 0. */
function roundsIn(drop: number, frames: number): number {
    const rounds = Math.round(drop / frames);
    return Math.abs(drop - rounds * frames) <= 1 + ROUNDING ? rounds : 0;
}

/** The cells of the flipbook sheet of `system`; no end to them when it does not say. */
function cellsOf(system: IParticleSystem | undefined): number {
    return (system?.uTileCount ?? Infinity) * (system?.vTileCount ?? Infinity);
}

/** `value` floored, when it is a finite number of at least `min`; else `min`. */
function wholeAtLeast(value: number | undefined, min: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.floor(value)) : min;
}
