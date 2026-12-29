import {FunctionValueGenerator, IntervalValue, ValueGenerator, ValueGeneratorFromJSON} from '../functions';
import type {ValueGeneratorJSON} from '../functions/FunctionJSON';
import type {IParticleSystem} from '../IParticleSystem';
import {Particle} from '../Particle';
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
     * {@link clampBlending} holds its last frame. 0, the default, means no segment.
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
     * end with the row.
     *
     * Between two {@link cycles} the last frame of a whole sheet still fades into the first, as in a
     * loop. That of a row or of a part of the sheet is held there too, as `blendTiles` fades a frame
     * into the next cell of the sheet, whichever frames play. In FPS mode `loop: false` holds the
     * last frame. Default false.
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
     * first frame of the row ({@link row}, or a random one with {@link randomRow}) is added.
     * 0, the default, plays the whole sheet.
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
        return this.rowOf(particle) * length + Math.min(Math.max(frame, 0), length - 0.001);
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
            // The last instant of the life shows the last frame, not the first of a new cycle.
            const ct = t * this.cycles;
            frame = this.sampleFrame(particle, t >= 1 ? 1 : ct - Math.floor(ct));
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
     * {@link frameAt} with {@link clampBlending}: from the first of the `frames` that play to the
     * last, which `fades` into the first where one cycle joins the next.
     */
    private clampedFrameAt(particle: Particle, t: number, frames: number, fades: boolean): number {
        const {rowLength} = this;
        const turns = this.cycles > 0 ? t * this.cycles : t;
        const cycle = Math.floor(turns);
        const at = t >= 1 ? 1 : turns - cycle;
        const first = this.offset(particle);
        let frame = this.sampleFrame(particle, at) + first;
        // From a start frame the frames go round to the one before it. In a row without a segment
        // nothing brings them round, and they end with the row.
        const goesRound = this.frameCount > 0 || !(rowLength > 0);
        const last = frames - 1 + (goesRound ? Math.floor(first) : 0);
        if (!(frame >= first && frame <= last)) {
            frame =
                fades && this.joinsCycles(particle, cycle, at, first, last, frame > last)
                    ? Math.min(Math.max(frame, first - 1), first + frames)
                    : Math.min(Math.max(frame, first), last);
        }
        if (this.startFrame !== undefined && this.frameCount > 0) {
            frame = FrameOverLife.wrap(frame, frames);
            if (!fades) {
                frame = Math.min(frame, frames - 1);
            }
        }
        return rowLength > 0 ? this.rowOf(particle) * rowLength + Math.max(frame, 0) : frame;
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
        return leaves && (!comes || at >= 0.5) ? cycle + 1 < this.cycles : comes && cycle > 0;
    }

    /**
     * How many frames the particles of `system` play, for {@link clampBlending}: the segment's,
     * else the row's, else those of its sheet. No end to them for a system that does not say how
     * large its sheet is.
     * @internal
     */
    _framesPlayed(system = this._system): number {
        const segment = this.frameCount > 0 ? Math.max(Math.floor(this.frameCount), 1) : Infinity;
        if (this.rowLength > 0) {
            return Math.min(segment, this.rowLength);
        }
        return segment < Infinity ? segment : cellsOf(system);
    }

    /**
     * Whether the last of those frames can fade into the first: the cell after it is that one
     * only when they go round the whole sheet.
     * @internal
     */
    _fadesRound(system = this._system): boolean {
        return !(this.rowLength > 0) && this._framesPlayed(system) % cellsOf(system) === 0;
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

/** The cells of the flipbook sheet of `system`; no end to them when it does not say. */
function cellsOf(system: IParticleSystem | undefined): number {
    return (system?.uTileCount ?? Infinity) * (system?.vTileCount ?? Infinity);
}

/** `value` floored, when it is a finite number of at least `min`; else `min`. */
function wholeAtLeast(value: number | undefined, min: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.floor(value)) : min;
}
