import {
    type Color4Like,
    type FunctionColorGenerator,
    type FunctionValueGenerator,
    type GeneratorMemory,
    type IEmitter,
    type Matrix4,
    type Particle,
    type ParticlePlay,
    ParticleStore,
    type PiecewiseBezier,
    random,
    RandomColorBetweenGradient,
    setRandomSource,
    TrailParticle,
    type TrailSettings,
    type Vector3Like,
    Vector4,
} from 'quarks.core';
import type {VFXBatchSettings} from '../BatchedRenderer';
import type {ParticleSystem} from '../ParticleSystem';
import {RenderMode, type VFXBatch} from '../VFXBatch';
import {BoundsTracker} from './BoundsTracker';
import {cutTail, dropExpired, endsAtHead, followsParticle, newestToWorld} from './integrate';
import {isDefaultTrailGenerator, TRAIL_GENERATORS, trailMaterialSettings} from './particleTrails';
import {leavePlay} from './PlayEmission';
import type {ParticleTrails} from './types';

/** Points a ribbon has room for at first; it doubles as it fills up. */
const FIRST_POINTS = 32;
/** The most points of a ribbon, of a particle that never dies say; past it the oldest go. */
const MOST_POINTS = 4096;

/** The trail of one particle, or what is left of it. */
interface Ribbon {
    /** Its points, as the trail batch draws them, in a row of the ribbons' own store for good. */
    readonly trail: TrailParticle;
    /** The particle it follows, until that dies. */
    source: Particle | undefined;
    /** Which life of the {@link source} it follows, see `Particle.serial`. */
    life: number;
    /** The colour of the whole ribbon, before the colour over the trail. */
    readonly color: Vector4;
    /** The width of the whole ribbon, before the width over the trail. */
    width: number;
}

const tempColor = new Vector4();

/** The place in {@link ParticleRibbons.held} of the ribbons set aside by {@link ParticleRibbons.runApart}. */
const APART = {} as ParticlePlay;

const hasPoints = ({trail}: Ribbon): boolean => trail.historyCount > 0;

/** Tells the lives of a particle object apart: a dead one is born again as another particle. */
const lifeOf = (particle: Particle): number => particle.serial ?? 0;

// What the generators say of the ribbons, each in a loop of its own over all of them, and along a
// ribbon from the sampled table where the generator has one. A generator called for each point would
// allocate the numbers that go in and out wherever the engine does not take its code in, which it
// does or not by how large the function around the call is and by how many kinds of generators it saw.
// So would the getters of a particle, which is why its age, life and size are read off its store.

const tableOf = (over: object): Float32Array | null => (over as Partial<PiecewiseBezier>).sampledTable?.() ?? null;

/** Has a generator that samples itself into a table do so again if it was edited. */
function refresh(over: ParticleTrails[(typeof TRAIL_GENERATORS)[number]]): void {
    if (over instanceof RandomColorBetweenGradient) {
        over.gradient1.refreshTable();
        over.gradient2.refreshTable();
    } else {
        (over as FunctionValueGenerator).refreshTable?.();
    }
}

/** Whether the generator gives a ribbon one value, whatever it is read at. */
const alikeAllOver = ({type}: {type: string}): boolean => type === 'value';

/** Sets how long the points of the ribbons last, by the age of their particles. */
function timeAll(ribbons: readonly Ribbon[], over: FunctionValueGenerator, bySize: boolean): void {
    for (let i = 0; i < ribbons.length; i++) {
        const ribbon = ribbons[i];
        const {source} = ribbon;
        if (source !== undefined) {
            const {store, storeIndex} = source as TrailParticle;
            const at = storeIndex * ParticleStore.SCALAR_STRIDE;
            const age = store.scalars[at + ParticleStore.AGE];
            const life = store.scalars[at + ParticleStore.LIFE];
            const share = over.genValue(ribbon.trail.memory, life > 0 ? Math.min(1, age / life) : 1);
            ribbon.trail._lasts = share > 0 ? share * life * (bySize ? store.size[storeIndex * 3] : 1) : 0;
        }
    }
}

/** Drops the points that have lived for as long as they last, and cuts the oldest piece of each ribbon where it has. */
function expireAll(ribbons: readonly Ribbon[]): void {
    for (let i = 0; i < ribbons.length; i++) {
        const {trail} = ribbons[i];
        if (!(trail._lasts > 0)) {
            trail.resetHistory();
        } else if (dropExpired(trail)) {
            cutTail(trail);
        }
    }
}

// Of a mix of two gradients each is read by itself, the second laid over what the first left (`mix`),
// for the same reason: the mix is a function around two calls.

/** How much of the second gradient of `mix` a ribbon rolled; all, where `over` is no part of a mix. */
function shareOf(mix: RandomColorBetweenGradient | undefined, memory: GeneratorMemory): number {
    const roll = mix === undefined ? 1 : memory[mix.indexCount];
    return roll > -Infinity ? roll : 0.5;
}

/** Sets the colour of each ribbon as a whole, by the age of its particle. */
function colorAll(
    ribbons: readonly Ribbon[],
    over: FunctionColorGenerator,
    inherit: boolean,
    mix?: RandomColorBetweenGradient
): void {
    for (let i = 0; i < ribbons.length; i++) {
        const {source, trail, color} = ribbons[i];
        if (source !== undefined) {
            const {store, storeIndex} = source as TrailParticle;
            const at = storeIndex * ParticleStore.SCALAR_STRIDE;
            const age = store.scalars[at + ParticleStore.AGE];
            const life = store.scalars[at + ParticleStore.LIFE];
            const share = shareOf(mix, trail.memory);
            const rest = 1 - share;
            over.genColor(trail.memory, tempColor, life > 0 ? Math.min(1, age / life) : 1);
            color.x = color.x * rest + tempColor.x * share;
            color.y = color.y * rest + tempColor.y * share;
            color.z = color.z * rest + tempColor.z * share;
            color.w = color.w * rest + tempColor.w * share;
            if (inherit) {
                color.multiply(source.color);
            }
            trail.color.copy(color);
        }
    }
}

/** Gives each point its width, by how far along the ribbon it lies: 0 at the head, 1 at the tail. */
function widenAll(ribbons: readonly Ribbon[], over: FunctionValueGenerator): void {
    const table = tableOf(over);
    const same = alikeAllOver(over);
    for (let r = 0; r < ribbons.length; r++) {
        const {trail, width} = ribbons[r];
        const {memory, historyCount, historyCapacity, historyDistances: distances, historySizes: sizes} = trail;
        if (historyCount === 0) {
            continue;
        }
        let slot = trail.getHistoryIndex(0);
        const head = distances[trail.getHistoryIndex(historyCount - 1)];
        const length = head - distances[slot];
        const scale = length > 0 ? 1 / length : 0;
        const all = same ? over.genValue(memory, 0) : 1;
        for (let i = 0; i < historyCount; i++) {
            const t = (head - distances[slot]) * scale;
            let factor = all;
            if (table !== null) {
                const x = t * (table.length - 1);
                const cell = Math.min(x | 0, table.length - 2);
                factor = table[cell] + (table[cell + 1] - table[cell]) * (x - cell);
            } else if (!same) {
                factor = over.genValue(memory, t);
            }
            sizes[slot] = width * factor;
            slot = slot + 1 === historyCapacity ? 0 : slot + 1;
        }
    }
}

/** Gives each point its colour, as {@link widenAll} its width, and the head's to the tip that is drawn ahead of it. */
function paintAll(ribbons: readonly Ribbon[], over: FunctionColorGenerator, mix?: RandomColorBetweenGradient): void {
    const table = tableOf(over);
    const same = alikeAllOver(over);
    for (let r = 0; r < ribbons.length; r++) {
        const {trail, color} = ribbons[r];
        const {memory, historyCount, historyCapacity, historyDistances: distances, historyColors: colors} = trail;
        if (historyCount === 0) {
            continue;
        }
        let slot = trail.getHistoryIndex(0);
        const head = distances[trail.getHistoryIndex(historyCount - 1)];
        const length = head - distances[slot];
        const scale = length > 0 ? 1 / length : 0;
        if (same) {
            over.genColor(memory, tempColor, 0);
        }
        const share = shareOf(mix, memory);
        const rest = 1 - share;
        for (let i = 0; i < historyCount; i++) {
            const t = (head - distances[slot]) * scale;
            const o = slot * 4;
            if (table !== null) {
                const x = t * (table.length / 4 - 1);
                const cell = Math.min(x | 0, table.length / 4 - 2);
                const c = cell * 4;
                const f = x - cell;
                colors[o] = colors[o] * rest + color.x * (table[c] + (table[c + 4] - table[c]) * f) * share;
                colors[o + 1] =
                    colors[o + 1] * rest + color.y * (table[c + 1] + (table[c + 5] - table[c + 1]) * f) * share;
                colors[o + 2] =
                    colors[o + 2] * rest + color.z * (table[c + 2] + (table[c + 6] - table[c + 2]) * f) * share;
                colors[o + 3] =
                    colors[o + 3] * rest + color.w * (table[c + 3] + (table[c + 7] - table[c + 3]) * f) * share;
            } else {
                if (!same) {
                    over.genColor(memory, tempColor, t);
                }
                colors[o] = color.x * tempColor.x;
                colors[o + 1] = color.y * tempColor.y;
                colors[o + 2] = color.z * tempColor.z;
                colors[o + 3] = color.w * tempColor.w;
            }
            slot = slot + 1 === historyCapacity ? 0 : slot + 1;
        }
        const last = trail.getHistoryIndex(historyCount - 1) * 4;
        trail.color.set(colors[last], colors[last + 1], colors[last + 2], colors[last + 3]);
    }
}

/**
 * The ribbons behind the particles of a system with `trails`. It stands in a trail batch as a system
 * of its own, with as much of one as the batch reads: a list of trail particles, one to a ribbon.
 * The ribbons go by the system's particles after each step.
 * @internal
 */
export class ParticleRibbons {
    /** The ribbons' points, for the trail batch. */
    readonly particles: TrailParticle[] = [];
    readonly store = new ParticleStore(0);
    /** What the batch measured of the ribbons drawn last. */
    readonly bounds = new BoundsTracker();
    /** The batch they are drawn by, see `BatchedRenderer.placeTrails`. */
    batch: VFXBatch | undefined;
    /** The settings of the trail batch's render mode, from {@link settings}. */
    rendererEmitterSettings!: TrailSettings;
    /** The system's `trails`; undefined while it has none. */
    settings: ParticleTrails | undefined;

    /** In step with {@link particles}. */
    private live: Ribbon[] = [];
    /** Every ribbon ever made, by its row. */
    private readonly made: Ribbon[] = [];
    private readonly free: Ribbon[] = [];
    /** Those out of the system for now: of plays that stand still, and under {@link APART}. */
    private readonly held = new Map<ParticlePlay, Ribbon[]>();
    /** The life of each particle that was last looked at, whether it was given a ribbon or not. */
    private seen = new WeakMap<Particle, number>();
    /** The generators were replaced: the ribbons there are have to roll them. */
    private rolls = false;
    /** Whether the points are kept in world space. */
    private inWorld = false;

    constructor(private readonly owner: ParticleSystem) {}

    get particleNum(): number {
        return this.particles.length;
    }

    /** Whether there is anything to draw: no ribbon has a point with a `lifetime` of 0, say. */
    get drawn(): boolean {
        return this.live.some(hasPoints);
    }

    get emitter(): IEmitter {
        return this.owner.emitter;
    }

    get worldSpace(): boolean {
        return this.owner.worldSpace;
    }

    get simulationResidual(): number {
        return this.owner.simulationResidual;
    }

    get simulationStep(): number {
        return this.owner.simulationStep;
    }

    get tint(): Color4Like | undefined {
        return this.owner.tint;
    }

    get cameraOffset(): number {
        return this.owner.cameraOffset;
    }

    get culled(): boolean {
        return this.owner.culled;
    }

    get _ownFrames(): boolean {
        return this.owner._ownFrames;
    }

    /** They sort with the system, just before it: a trail is drawn under its particles. */
    get _drawRank(): number {
        return this.owner._drawRank;
    }

    set _drawRank(_rank: number) {
        // A batch gives it one, which is the system's to have.
    }

    get _drawPlace(): number {
        return this.owner._drawPlace - 0.5;
    }

    set _drawPlace(_place: number) {
        // As the rank.
    }

    /** What the draw order goes by: the whole system, so that nothing comes between it and its trails. */
    _lastWorldBounds(min: Vector3Like, max: Vector3Like): boolean {
        return this.owner._lastWorldBounds(min, max);
    }

    getWorldBounds(min: Vector3Like, max: Vector3Like): boolean {
        return this.bounds.valid && this.bounds.toWorld(min, max, this.owner.emitter);
    }

    setWorldBounds(
        minX: number,
        minY: number,
        minZ: number,
        maxX: number,
        maxY: number,
        maxZ: number,
        padding: number,
        followsEmitter: boolean
    ): void {
        const space = followsEmitter ? this.owner.emitter : undefined;
        this.bounds.setWorld(minX, minY, minZ, maxX, maxY, maxZ, padding, space);
    }

    /** What the trail batch is chosen by: the system's settings, with the trails' material for the particles'. */
    batchSettings(): VFXBatchSettings {
        return {
            ...this.owner.rendererSettings,
            renderMode: RenderMode.Trail,
            uTileCount: 1,
            vTileCount: 1,
            blendTiles: false,
            sortMode: 'none',
            particleColor: true,
            ...trailMaterialSettings(this.settings!),
        };
    }

    /** Takes other settings; the ribbons there are go on by them, and none are left without any. */
    assign(settings: ParticleTrails | undefined): void {
        const before = this.settings;
        this.settings = settings;
        if (settings === undefined) {
            this.clear();
            return;
        }
        const {minVertexDistance, textureMode, textureScale, tessellation, curveTension} = settings;
        this.rendererEmitterSettings = {
            uvFromHead: true,
            // Where nothing changes the colour along the ribbon, it is its particle's all over.
            colorFromParticle: isDefaultTrailGenerator(settings, 'colorOverTrail'),
            recordWorldSpace: settings.worldSpace,
            minVertexDistance,
            textureMode,
            textureScale,
            tessellation,
            curveTension,
        } as TrailSettings;
        // At once, as the batch reads the points by the settings, and a paused system takes no step.
        this.keepSpace(settings);
        this.rolls ||= before !== undefined && TRAIL_GENERATORS.some((name) => before[name] !== settings[name]);
    }

    /** Has the points start over when the space they are kept in changed: they are elsewhere in the other one. */
    private keepSpace(settings: ParticleTrails): void {
        const inWorld = settings.worldSpace || this.owner.worldSpace;
        if (inWorld !== this.inWorld) {
            this.inWorld = inWorld;
            this.startOver();
        }
    }

    /** Has the ribbons there are take up what changed since the last step. */
    private catchUp(settings: ParticleTrails): void {
        this.keepSpace(settings);
        if (this.rolls) {
            this.rolls = false;
            this.every((ribbon) => this.roll(ribbon.trail));
        }
    }

    /** Goes on by one step of `delta` seconds, which the system's particles have taken. */
    step(delta: number, emitterMatrix: Matrix4): void {
        const {owner} = this;
        const settings = this.settings!;
        for (let i = 0; i < TRAIL_GENERATORS.length; i++) {
            refresh(settings[TRAIL_GENERATORS[i]]);
        }
        this.catchUp(settings);
        for (let i = 0; i < owner.particleNum; i++) {
            const source = owner.particles[i];
            if (this.seen.get(source) !== lifeOf(source)) {
                this.follow(source);
            }
        }
        const {live, particles} = this;
        for (let i = 0; i < live.length; i++) {
            this.advance(live[i], settings, delta, emitterMatrix);
        }
        timeAll(live, settings.lifetime as FunctionValueGenerator, settings.sizeAffectsLifetime);
        const {colorOverLifetime, colorOverTrail, inheritParticleColor} = settings;
        if (colorOverLifetime instanceof RandomColorBetweenGradient) {
            colorAll(live, colorOverLifetime.gradient1, false);
            colorAll(live, colorOverLifetime.gradient2, inheritParticleColor, colorOverLifetime);
        } else {
            colorAll(live, colorOverLifetime as FunctionColorGenerator, inheritParticleColor);
        }
        expireAll(live);
        let kept = 0;
        for (let i = 0; i < live.length; i++) {
            const ribbon = live[i];
            const {source, trail} = ribbon;
            if (source !== undefined || (trail.historyCount > 0 && !settings.dieWithParticles)) {
                live[kept] = ribbon;
                particles[kept++] = trail;
            } else {
                this.release(ribbon);
            }
        }
        live.length = particles.length = kept;
        widenAll(live, settings.widthOverTrail as FunctionValueGenerator);
        if (!this.rendererEmitterSettings.colorFromParticle) {
            if (colorOverTrail instanceof RandomColorBetweenGradient) {
                paintAll(live, colorOverTrail.gradient1);
                paintAll(live, colorOverTrail.gradient2, colorOverTrail);
            } else {
                paintAll(live, colorOverTrail as FunctionColorGenerator);
            }
        }
        this.boundTheRest();
    }

    /** Gives a particle born since the last step a ribbon, if the ratio has it so. */
    private follow(source: Particle): void {
        this.seen.set(source, lifeOf(source));
        // Where several plays are in the system, each rolls on its own.
        const own = this.owner._partIn(source.play)?.random;
        const previous = own === undefined ? null : setRandomSource(own);
        try {
            const {ratio} = this.settings!;
            if (ratio < 1 && random() >= ratio) {
                return;
            }
            const ribbon = this.free.pop() ?? this.make();
            const {trail} = ribbon;
            trail.reset();
            this.roll(trail);
            ribbon.source = source;
            ribbon.life = lifeOf(source);
            trail.parentMatrix = source.parentMatrix;
            trail.play = source.play;
            if (trail.play !== undefined) {
                trail.play.alive++;
            }
            this.live.push(ribbon);
        } finally {
            if (own !== undefined) {
                setRandomSource(previous);
            }
        }
    }

    private make(): Ribbon {
        const {made, store} = this;
        const row = made.length;
        if (store.ensureCapacity(row + 1)) {
            made.forEach(({trail}) => trail.rebind());
        }
        const trail = new TrailParticle(store, row);
        trail.ensureHistoryCapacity(FIRST_POINTS);
        const ribbon = {trail, source: undefined, life: 0, color: new Vector4(), width: 0};
        made.push(ribbon);
        return ribbon;
    }

    /** Rolls the generators for a ribbon, always in the same order, as each keeps one slot for all of them. */
    private roll(trail: TrailParticle): void {
        const memory: number[] = trail.memory;
        memory.length = 0;
        for (const name of TRAIL_GENERATORS) {
            this.settings![name].startGen(memory);
        }
        this.store.recordMemory(trail.storeIndex, memory);
    }

    /** Has a ribbon go where its particle went in a step, or no further when that has died. */
    private advance(ribbon: Ribbon, settings: ParticleTrails, delta: number, emitterMatrix: Matrix4): void {
        const {trail, source} = ribbon;
        const {particles, particleNum} = this.owner;
        trail._trailAge += delta;
        if (source !== undefined) {
            const same = lifeOf(source) === ribbon.life;
            const at = (source as TrailParticle).storeIndex;
            if (same && at < particleNum && particles[at] === source) {
                this.take(ribbon, source, settings);
                this.record(trail, settings, emitterMatrix);
            } else {
                ribbon.source = undefined;
                if (same && !settings.dieWithParticles && source.age - delta * 0.99 >= source.life) {
                    // Something, a collision say, ended it where it is now, not its life on the way.
                    trail.position.copy(source.position);
                    if (!endsAtHead(trail, settings.worldSpace && !this.worldSpace, emitterMatrix)) {
                        this.record(trail, settings, emitterMatrix);
                    }
                }
                // It goes no further: the batch draws no tip ahead of it.
                trail.age = trail.life;
            }
        }
    }

    /**
     * Takes from the particle what the ribbon goes by: where it is, its age, size and custom data. From
     * column to column, as a getter of the particle may allocate the number it returns.
     */
    private take(ribbon: Ribbon, source: Particle, settings: ParticleTrails): void {
        const from = this.owner.store;
        const to = this.store;
        const at = (source as TrailParticle).storeIndex;
        const row = ribbon.trail.storeIndex;
        const scalar = row * ParticleStore.SCALAR_STRIDE;
        const fromScalar = at * ParticleStore.SCALAR_STRIDE;
        to.scalars[scalar + ParticleStore.AGE] = from.scalars[fromScalar + ParticleStore.AGE];
        to.scalars[scalar + ParticleStore.LIFE] = from.scalars[fromScalar + ParticleStore.LIFE];
        if (this.owner._holdsEnded) {
            // One held at its end for the next birth still goes on between the steps on screen, and so
            // does its trail.
            to.scalars[scalar + ParticleStore.LIFE] = Infinity;
        }
        for (let i = 0; i < 3; i++) {
            to.position[row * 3 + i] = from.position[at * 3 + i];
            to.previousPosition[row * 3 + i] = from.previousPosition[at * 3 + i];
        }
        if (from.customData.length > 0) {
            to.keepCustomData();
            const stride = ParticleStore.CUSTOM_DATA_STRIDE;
            for (let i = 0; i < stride; i++) {
                to.customData[row * stride + i] = from.customData[at * stride + i];
                to.previousCustomData[row * stride + i] = from.previousCustomData[at * stride + i];
            }
        }
        ribbon.width = settings.sizeAffectsWidth ? from.size[at * 3] : 1;
    }

    private record(trail: TrailParticle, settings: ParticleTrails, emitterMatrix: Matrix4): void {
        const follows = followsParticle(trail, settings.minVertexDistance);
        const {historyCapacity} = trail;
        if (!follows && trail.historyCount === historyCapacity && historyCapacity < MOST_POINTS) {
            trail._growHistory(historyCapacity * 2);
        }
        const toWorld = settings.worldSpace && !this.worldSpace;
        trail.record(follows, !toWorld);
        if (toWorld) {
            newestToWorld(trail, emitterMatrix);
        }
    }

    private release(ribbon: Ribbon): void {
        leavePlay(ribbon.trail);
        ribbon.source = undefined;
        ribbon.trail.resetHistory();
        this.free.push(ribbon);
    }

    /** Takes the live ribbons that `goes` says out of the system and returns them; the others keep their order. */
    private takeOut(goes: (ribbon: Ribbon) => boolean): Ribbon[] {
        const {live, particles} = this;
        const gone: Ribbon[] = [];
        this.live = [];
        particles.length = 0;
        for (const ribbon of live) {
            if (goes(ribbon)) {
                gone.push(ribbon);
            } else {
                this.live.push(ribbon);
                particles.push(ribbon.trail);
            }
        }
        this.boundTheRest();
        return gone;
    }

    private putBack(ribbons: readonly Ribbon[]): void {
        for (const ribbon of ribbons) {
            this.live.push(ribbon);
            this.particles.push(ribbon.trail);
        }
    }

    private boundTheRest(): void {
        if (!this.drawn) {
            // The batch measures what it draws, and has nothing to measure.
            this.bounds.forget();
        }
    }

    private every(act: (ribbon: Ribbon) => void): void {
        this.live.forEach(act);
        this.held.forEach((ribbons) => ribbons.forEach(act));
    }

    /** Drops all ribbons, those of plays that stand still too. The particles alive are given others. */
    clear(): void {
        this.takeOut(() => true).forEach((ribbon) => this.release(ribbon));
        this.held.forEach((ribbons) => ribbons.forEach((ribbon) => this.release(ribbon)));
        this.held.clear();
        this.seen = new WeakMap();
    }

    /** Drops every point: the ribbons of the particles alive start over, the others are gone. */
    startOver(): void {
        this.takeOut(({source}) => source === undefined).forEach((ribbon) => this.release(ribbon));
        this.every(({trail}) => trail.resetHistory());
        this.boundTheRest();
    }

    /** Drops the ribbons of `play`. */
    dropPlay(play: ParticlePlay): void {
        this.takeOut(({trail}) => trail.play === play).forEach((ribbon) => this.release(ribbon));
        this.held.get(play)?.forEach((ribbon) => this.release(ribbon));
        this.held.delete(play);
    }

    /** Has the ribbons of `play` go on without it, which does not wait for them now. */
    leave(play: ParticlePlay): void {
        this.every(({trail}) => {
            if (trail.play === play) {
                leavePlay(trail);
            }
        });
    }

    /** Takes the ribbons of `plays` out as they are, each play's until {@link resume}. */
    hold(plays: ReadonlySet<ParticlePlay>): void {
        plays.forEach((play) => this.held.set(play, []));
        this.takeOut(({trail}) => trail.play !== undefined && plays.has(trail.play)).forEach((ribbon) =>
            this.held.get(ribbon.trail.play!)!.push(ribbon)
        );
    }

    /** Puts back what {@link hold} took of `play`. */
    resume(play: ParticlePlay): void {
        this.putBack(this.held.get(play) ?? []);
        this.held.delete(play);
    }

    /** Runs `during` with no ribbon in the system, then puts those it leaves behind the ones there were. */
    runApart(during: () => void): void {
        if (this.settings !== undefined) {
            // Before, so that the steps in there roll nothing for the others.
            this.catchUp(this.settings);
        }
        this.held.set(
            APART,
            this.takeOut(() => true)
        );
        try {
            during();
        } finally {
            const born = this.takeOut(() => true);
            this.resume(APART);
            this.putBack(born);
        }
    }
}
