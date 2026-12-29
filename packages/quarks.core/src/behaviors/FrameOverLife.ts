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
import type {IParticleSystem} from '../IParticleSystem';
import {IParticle, Particle} from '../Particle';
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
     * `[0, frameCount)`, so the curve should start at frame 0, and
     * {@link clampBlending} holds its last frame. A curve with neither runs on past it,
     * into the cells that follow.
     *
     * With `blendTiles` the last frame fades into the first wherever the segment plays again: in FPS
     * mode for a particle that lives to see it, over the life from a start frame and from one of
     * several {@link cycles} to the next. Played once, it fades into the cell after the segment,
     * unless it holds. 0, the default, means no segment.
     */
    frameCount?: number;
    /** FPS mode: wrap back to the first frame of the segment (default) or hold its last. */
    loop?: boolean;
    /**
     * Life mode only: the animation ends on its last frame, which stays, whole, instead of fading
     * into the first (Unity VFX Graph's "Clamp Blending"). It is for a sheet played once in a system
     * with `blendTiles`, such as an explosion or a puff of smoke, whose first frame otherwise comes
     * back as the particle dies. The `frame` curve can then run up to the number of frames, 16 for a
     * sheet of 16, which gives the last one its share of the life. Where the curve is below the first
     * frame, that one stays: from -0.5 to 15.5 the two have half a share each, as VFX Graph plays a
     * sheet.
     *
     * The frames that play are the segment's ({@link frameCount}), to the end of the row at most,
     * else the row's ({@link rowLength}), else all those of the system's sheet. From a
     * {@link startFrame} they go round to the one before it; only in a row without a segment they
     * end with the row. The system is the one `initialize` and `frameUpdate` are given: code that
     * calls them itself passes it on, or sets the segment.
     *
     * Between two {@link cycles} the last frame still fades into the first, as in a loop. In FPS mode
     * `loop: false` holds the last frame. Default false.
     */
    clampBlending?: boolean;
    /**
     * FPS mode: every `1 / fps` seconds show a random frame of the segment
     * instead of the next one, each particle its own sequence: the flicker of
     * lightning, sparks or a neon sign. Needs {@link frameCount}; `loop` does
     * not apply. The frames are whole, so `blendTiles` does not fade between
     * them: the next random frame is not the tile after this one. Default false.
     */
    random?: boolean;
    /**
     * Per-particle frame offset, sampled once at birth: an `IntervalValue(0, n)`
     * starts each particle on a random frame (Unity's "Start Frame", which is a
     * fraction of the frames: this is that fraction times {@link frameCount}).
     * As in Unity it is added whole and fraction alike: 4.8 shows the frame 4
     * frames on, blended 0.8 into the next with `blendTiles`. Default none.
     */
    startFrame?: ValueGenerator;
    /**
     * Play one row of a grid sheet instead of the whole sheet (Unity's Texture Sheet Animation
     * with Animation "Single Row"): the frames in a row, the sheet's columns. `frame`, the
     * cycles, {@link frameCount} and {@link startFrame} then count frames within the row, and the
     * first frame of the row ({@link row}, or a random one with {@link randomRow}) is added. No other
     * row shows: with `blendTiles` the last frame fades into the first of the row, and frames that
     * run on past the row stay on its last. 0, the default, plays the whole sheet.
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
    /** Whether the animation repeats. */
    loop?: boolean;
    /** Whether the last frame is held instead of fading into the first; absent, it fades. */
    clampBlending?: boolean;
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

/** How far from a whole number a frame or a count still is one: sampled curves are off by less. */
const ROUNDING = 0.001;

/**
 * Sets the particle's texture tile (`uvTile`) over its life.
 *
 * By default `frame` is sampled at the particle's life fraction. The
 * {@link FrameOverLifeOptions} add the rest of Unity's texture sheet
 * animation: playing at a fixed frame rate, several cycles per life, a frame
 * segment that loops or holds, a last frame that stays instead of fading into
 * the first, a random start frame, and a random frame on every tick.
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
    /** See {@link FrameOverLifeOptions.loop}. */
    loop: boolean;
    /** See {@link FrameOverLifeOptions.clampBlending}. */
    clampBlending: boolean;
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

    /** The system the behavior runs in, whose sheet {@link clampBlending} may need the size of. */
    private _system?: IParticleSystem;

    /** What {@link _tileLoop} returns. */
    private readonly tileLoop: TileLoop = {frames: Infinity, held: false, reach: 0, low: 0};

    constructor(frame: FunctionValueGenerator | ValueGenerator, options: FrameOverLifeOptions = {}) {
        this.frame = frame;
        this.fps = options.fps ?? 0;
        this.cycles = options.cycles ?? 1;
        this.frameCount = options.frameCount ?? 0;
        this.loop = options.loop ?? true;
        this.clampBlending = options.clampBlending === true;
        this.random = options.random ?? false;
        this.startFrame = options.startFrame;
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

    /** True when no option is in play and the frame is just `frame` at the life fraction. */
    isPlain(): boolean {
        return (
            !(this.fps > 0) &&
            this.cycles === 1 &&
            this.startFrame === undefined &&
            !(this.rowLength > 0) &&
            !this.clampBlending
        );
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
        // Decided here, not by `frameAt`: with the choice inlined as well, the engine stops short of
        // inlining all of the rest, and boxes the numbers it passes for every particle.
        const clamps = this.clamps();
        const frames = clamps ? this._framesPlayed() : 0;
        const fades = clamps && this._fadesRound();
        const overridden = this.frameAt !== FrameOverLife.prototype.frameAt;
        for (let i = 0; i < count; i++) {
            const particle = particles[i];
            if (particle.age >= particle.life) {
                continue;
            }
            if (overridden) {
                particle.uvTile = this.frameAt(particle, stepEndAge(particle, delta), stepEndLife(particle, delta));
            } else if (clamps) {
                particle.uvTile = this.clampedFrameAt(particle, stepEndLife(particle, delta), frames, fades);
            } else {
                particle.uvTile = this.unclampedFrameAt(
                    particle,
                    stepEndAge(particle, delta),
                    stepEndLife(particle, delta)
                );
            }
        }
    }

    /** The tile for `particle` at `age` seconds, `t` being that age over its life. */
    frameAt(particle: Particle, age: number, t: number): number {
        return this.clamps()
            ? this.clampedFrameAt(particle, t, this._framesPlayed(), this._fadesRound())
            : this.unclampedFrameAt(particle, age, t);
    }

    /** Whether {@link clampBlending} is on, in life mode, the one it applies to. */
    private clamps(): boolean {
        return this.clampBlending && !(this.fps > 0);
    }

    /**
     * {@link frameAt} without {@link clampBlending}. The two modes are functions of their own, short
     * enough for the engine to inline the one in use.
     */
    private unclampedFrameAt(particle: Particle, age: number, t: number): number {
        const frame = this.fps > 0 ? this.frameAtRate(particle, age, t) : this.frameOverLife(particle, t);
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
    private frameOverLife(particle: Particle, t: number): number {
        let frame: number;
        if (this.cycles !== 1 && this.cycles > 0) {
            const ct = t * this.cycles;
            frame = this.sampleFrame(particle, t >= 1 ? this._cycleEnd() : ct - Math.floor(ct));
        } else {
            frame = this.sampleFrame(particle, t);
        }
        if (this.startFrame !== undefined) {
            frame += this.offset(particle);
            if (this.frameCount > 0) {
                frame = FrameOverLife.wrap(frame, this.frameCount);
            }
        }
        return frame;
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

    /**
     * {@link frameAt} with {@link clampBlending}: from the first of the `frames` that play to the
     * last, which `fades` into the first where one cycle joins the next.
     */
    private clampedFrameAt(particle: Particle, t: number, frames: number, fades: boolean): number {
        const {rowLength} = this;
        const turns = this.cycles > 0 ? t * this.cycles : t;
        const cycle = Math.floor(turns);
        const at = t >= 1 ? this._cycleEnd() : turns - cycle;
        const first = this.offset(particle);
        let frame = this.sampleFrame(particle, at) + first;
        // From a start frame the frames go round to the one before it. In a row without a segment
        // nothing brings them round, and they end with the row.
        const goesRound = this.frameCount > 0 || !(rowLength > 0);
        const last = frames - 1 + (goesRound ? Math.floor(first) : 0);
        let wraps = this.startFrame !== undefined && this.frameCount > 0;
        if (!(frame >= first && frame <= last)) {
            if (fades && this.joinsCycles(particle, cycle, at, first, last, frame > last)) {
                frame = Math.min(Math.max(frame, first - 1), first + frames);
                wraps = true;
            } else {
                frame = Math.min(Math.max(frame, first), last);
            }
        }
        if (wraps) {
            frame = FrameOverLife.wrap(frame, frames);
        }
        return rowLength > 0
            ? this.rowOf(particle) * rowLength + Math.min(Math.max(frame, 0), rowLength - ROUNDING)
            : frame;
    }

    /**
     * Whether a frame outside those from `first` to `last`, `past` them or before them, is on the
     * way from one cycle to the next: the curve is out on that side at the end of its cycle, with
     * another to come, or at its start, with one before it. `at` is how far through the `cycle` the
     * particle is. The two ends decide alone, so a curve that leaves the frames, comes back and ends
     * outside them counts as on the way the first time too.
     */
    private joinsCycles(
        particle: Particle,
        cycle: number,
        at: number,
        first: number,
        last: number,
        past: boolean
    ): boolean {
        // A frame that is no curve is the same in every cycle.
        if (!(this.cycles > 1) || this._frame.type !== 'function') {
            return false;
        }
        const start = this.sampleFrame(particle, 0) + first;
        const end = this.sampleFrame(particle, 1) + first;
        const leaves = past ? end > last : end < first;
        const comes = past ? start > last : start < first;
        // Out at both ends, it is on the way to the nearer one.
        return leaves && (!comes || at >= 0.5) ? cycle + 1 < this.cycles - ROUNDING : comes && cycle > 0;
    }

    /**
     * How many frames the particles of `system` play, for {@link clampBlending}: the segment's,
     * else the row's, else those of its sheet. No end to them for a system that does not say how
     * large its sheet is.
     * @internal
     */
    _framesPlayed(system = this._system): number {
        const segment = this.frameCount > 0 ? Math.max(Math.floor(this.frameCount + ROUNDING), 1) : Infinity;
        if (this.rowLength > 0) {
            return Math.min(segment, this.rowLength);
        }
        return segment < Infinity ? segment : cellsOf(system);
    }

    /**
     * Whether the last of those frames fades into the first where a cycle joins the next. In a row
     * without a segment, frames counted from a start frame end with the row instead.
     * @internal
     */
    _fadesRound(system = this._system): boolean {
        const endsWithRow = this.rowLength > 0 && !(this.frameCount > 0) && this.startFrame !== undefined;
        return !endsWithRow && this._framesPlayed(system) < Infinity;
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
        return differs && (reach + start - first > frames - 1 + ROUNDING || low < -ROUNDING);
    }

    /**
     * How the frames of the particles of `system` come round, counted from the first of the sheet or
     * of the row, at a frame rate from the particle's own first frame. They end with the row whatever
     * their number, and there the last one stays. A part of the sheet comes round only where it plays
     * again and the curve keeps to it; a row, like a sheet of its own, also when played once. A
     * generator of a kind that does not tell how far it goes is taken to run past them all. The
     * object is reused.
     * @internal
     */
    _tileLoop(system = this._system): TileLoop {
        const {tileLoop: loop, startFrame} = this;
        const segment = this.frameCount > 0 ? Math.max(Math.ceil(this.frameCount - ROUNDING), 1) : Infinity;
        const wraps = startFrame !== undefined && segment < Infinity;
        const joins = this.cycles > 1 + ROUNDING && this._frame.type === 'function';
        loop.frames = segment;
        loop.held = false;
        loop.low = 0;
        if (this.fps > 0) {
            loop.held = this.random || !this.loop;
            loop.reach = loop.held ? segment - 1 : segment;
        } else if (this.clampBlending) {
            const frames = this._framesPlayed(system);
            loop.frames = frames;
            loop.reach = (wraps || joins) && this._fadesRound(system) ? frames : frames - 1;
        } else {
            const row = this.rowLength > 0 ? this.rowLength : Infinity;
            const reach = wraps ? segment : peakOf(this._frame) + (startFrame !== undefined ? peakOf(startFrame) : 0);
            loop.reach = reach;
            if (joins && !wraps && row === Infinity) {
                loop.low = Math.min(lowOf(this._frame), 0);
            }
            const comesRound = wraps || (joins && reach <= segment + ROUNDING && loop.low >= -1 - ROUNDING);
            if (!(reach <= row + ROUNDING)) {
                loop.frames = Infinity;
            } else if (!(comesRound && segment < row)) {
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
     * `particles`, every other number of `tiles` from `at` on.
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
        mayDiffer = false
    ): void {
        const {held, frames} = this._tileLoop(system);
        const {rowLength} = this;
        const atRate = this.fps > 0;
        const paused = system?.paused === true;
        for (let i = 0, o = at; i < count; i++, o += 2) {
            if (mayDiffer && tiles[o] !== this.frameGiven(particles[i] as Particle)) {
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
            if (!stays && (past || before) && !(paused && tiles[o] !== this.frameGiven(particles[i] as Particle))) {
                // Brought up to the last, it must not round to the one past that.
                frame = past ? frame + first - end : Math.min(frame + end - first, end - ROUNDING);
                tiles[o] = row + frame;
            }
            const cell = Math.floor(frame);
            tiles[o + 1] = cell !== end - 1 ? 1 : stays ? 0 : first - cell;
        }
    }

    /** The frame the last step has given `particle`, as its `uvTile` holds it. */
    private frameGiven(particle: Particle): number {
        const {life} = particle;
        const age = Math.min(particle.age, life);
        // Not what a subclass makes of it.
        return Math.fround(FrameOverLife.prototype.frameAt.call(this, particle, age, age / life));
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

    private static wrap(value: number, n: number): number {
        return ((value % n) + n) % n;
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
    }

    toJSON(): FrameOverLifeJSON {
        return {
            type: this.type,
            frame: this.frame.toJSON(),
            ...(this.fps > 0 ? {fps: this.fps} : {}),
            ...(this.cycles !== 1 ? {cycles: this.cycles} : {}),
            ...(this.frameCount > 0 ? {frameCount: this.frameCount} : {}),
            ...(this.loop ? {} : {loop: false}),
            ...(this.clampBlending ? {clampBlending: true} : {}),
            ...(this.random ? {random: true} : {}),
            ...(this.startFrame !== undefined ? {startFrame: this.startFrame.toJSON()} : {}),
            ...(this.rowLength > 0 ? {rowLength: this.rowLength} : {}),
            ...(this.rowCount !== 1 ? {rowCount: this.rowCount} : {}),
            ...(this.row !== 0 ? {row: this.row} : {}),
            ...(this.randomRow ? {randomRow: true} : {}),
        };
    }

    /** Reads {@link FrameOverLife.toJSON} output; a field the JSON leaves out takes its default. */
    static fromJSON(json: FrameOverLifeJSON): Behavior {
        return new FrameOverLife(ValueGeneratorFromJSON(json.frame) as FunctionValueGenerator | ValueGenerator, {
            fps: typeof json.fps === 'number' ? json.fps : undefined,
            cycles: typeof json.cycles === 'number' ? json.cycles : undefined,
            frameCount: typeof json.frameCount === 'number' ? json.frameCount : undefined,
            loop: typeof json.loop === 'boolean' ? json.loop : undefined,
            clampBlending: json.clampBlending === true,
            random: json.random === true,
            startFrame:
                json.startFrame !== undefined ? (ValueGeneratorFromJSON(json.startFrame) as ValueGenerator) : undefined,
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
            loop: this.loop,
            clampBlending: this.clampBlending,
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

/** The least the curve `generator` gives over a life, as {@link peakOf} has the most. */
function lowOf(generator: FunctionValueGenerator | ValueGenerator): number {
    if (generator instanceof PiecewiseBezier) {
        generator.refreshTable();
        return generator._low;
    }
    return generator instanceof RandomBetweenCurves ? Math.min(lowOf(generator.curve1), lowOf(generator.curve2)) : NaN;
}

/** The cells of the flipbook sheet of `system`; no end to them when it does not say. */
function cellsOf(system: IParticleSystem | undefined): number {
    return (system?.uTileCount ?? Infinity) * (system?.vTileCount ?? Infinity);
}

/** `value` floored, when it is a finite number of at least `min`; else `min`. */
function wholeAtLeast(value: number | undefined, min: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.floor(value)) : min;
}
