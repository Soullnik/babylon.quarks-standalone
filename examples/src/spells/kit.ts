import {Constants} from '@babylonjs/core/Engines/constants';
import {Texture} from '@babylonjs/core/Materials/Textures/texture';
import {Color3, Color4} from '@babylonjs/core/Maths/math.color';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import type {Scene} from '@babylonjs/core/scene';
import {
    ApplyForce,
    ColorOverLife,
    ConeEmitter,
    ConstantColor,
    ConstantValue,
    type EffectPlacement,
    type EffectPlay,
    FrameOverLife,
    Gradient,
    IntervalValue,
    LimitSpeedOverLife,
    ParticleSystem,
    type ParticleSystemParameters,
    PointEmitter,
    RandomColor,
    RenderMode,
    RotationOverLife,
    SharedEffect,
    SizeOverLife,
} from 'babylon.quarks';
import {curve} from '../shared/curves';
import {baseTexture, kenneyTexture, rampTexture} from '../shared/textures';
import type {DemoContext} from '../types';

/**
 * The spells' own textures, `public/textures/spells/`, all drawn by `tools/spell-textures/make.py`:
 * nothing in them is a picture of anything.
 */
export const SPELL_SHEETS = {
    /** A fireball bursting and burning out into soot, in colour; frames in order. */
    explosion: {cols: 6, rows: 6},
    /** A billow rolling open, lit from above, greyscale; frames in order. */
    smoke: {cols: 5, rows: 5},
    /** Eight bolts along U, one per row. */
    bolts: {cols: 1, rows: 8},
} as const;

export type SpellTexture =
    | keyof typeof SPELL_SHEETS
    | 'fire'
    | 'hearth'
    | 'embers'
    | 'spread'
    | 'lava'
    | 'scorch'
    | 'rock'
    | 'frost'
    | 'ice'
    | 'blood'
    | 'ground'
    | 'ground_n';

/** A texture of the spells' set, clamped unless `wrap`. */
export function spellTexture(scene: Scene, name: SpellTexture, wrap = false): Texture {
    const texture = new Texture(`textures/spells/${name}.webp`, scene);
    texture.name = `spells/${name}`;
    texture.wrapU = wrap ? Texture.WRAP_ADDRESSMODE : Texture.CLAMP_ADDRESSMODE;
    texture.wrapV = texture.wrapU;
    return texture;
}

/** The sheet layout of a spell texture, as a system's tile settings. */
export function spellSheet(name: keyof typeof SPELL_SHEETS): {uTileCount: number; vTileCount: number} {
    return {uTileCount: SPELL_SHEETS[name].cols, vTileCount: SPELL_SHEETS[name].rows};
}

/** `[t, value]` points over a particle's life, straight between them. */
export type Keys = readonly (readonly [number, number])[];
export type Range = number | readonly [number, number];
/** `[t, '#rrggbb']` points over a particle's life. */
export type Tint = readonly (readonly [number, string])[];

/** Alphas over life: held and let go late, in fast and out late, there for a moment. */
export const HOLD: Keys = [
    [0, 1],
    [0.65, 1],
    [1, 0],
];
export const IN_OUT: Keys = [
    [0, 0],
    [0.12, 1],
    [0.6, 1],
    [1, 0],
];
export const CUT: Keys = [
    [0, 1],
    [0.4, 1],
    [1, 0],
];

export const value = (range: Range) =>
    typeof range === 'number' ? new ConstantValue(range) : new IntervalValue(range[0], range[1]);

/** One burst of `count` at `time` seconds into the system. */
export const burst = (count: Range, time = 0) => ({
    time,
    count: value(count),
    cycle: 1,
    interval: 0,
    probability: 1,
});

/** One layer of an effect: a system's parameters, and what most layers want in short. */
export interface LayerOptions extends Omit<
    Partial<ParticleSystemParameters>,
    'texture' | 'startColor' | 'startLife' | 'startSpeed'
> {
    texture: Texture | null;
    life: Range;
    /** Side of a particle in world units; `startSize` for one that is not square. */
    size?: Range;
    speed?: Range;
    /** Particles at the start, or `rate` a second for `duration`. */
    count?: Range;
    rate?: number;
    delay?: number;
    /** Start colour, `#rrggbb`, or two to pick between; `opacity` scales its alpha. */
    color?: string | readonly [string, string];
    opacity?: number;
    /** Brightness over the colour, above 1 for light that blooms. */
    gain?: number;
    tint?: Tint;
    alpha?: Keys;
    grow?: Keys;
    /** Most a particle turns, radians per second, either way. */
    spin?: number;
    /** Fall, units per second squared; negative rises. */
    gravity?: number;
    /** Lets a throw out fast and holds it back: the speed left at the end, as a fraction. */
    ease?: number;
    /** Plays these frames of the sheet, first to last, once over the life. */
    frames?: readonly [number, number];
    /** Height over the effect's root. */
    y?: number;
    /** Turns the emitter so its shape sends particles up, as a cone's +z. */
    up?: boolean;
}

/** The parts of a spell: textures shared by its layers, and a way to add layers to an effect. */
export class SpellKit {
    readonly scene: Scene;
    private readonly textures = new Map<string, Texture>();
    private readonly shared: SharedEffect[] = [];
    private readonly plays = new Set<EffectPlay>();

    constructor(private readonly ctx: DemoContext) {
        this.scene = ctx.scene;
    }

    /** A texture of the spells' set, one for all the layers that ask for it. */
    texture(name: SpellTexture, wrap = false): Texture {
        return this.once(`${name}:${wrap}`, () => spellTexture(this.scene, name, wrap));
    }

    base(name: Parameters<typeof baseTexture>[1], wrap = false): Texture {
        return this.once(`base:${name}:${wrap}`, () => baseTexture(this.scene, name, wrap));
    }

    kenney(name: Parameters<typeof kenneyTexture>[1], wrap = false): Texture {
        return this.once(`kenney:${name}:${wrap}`, () => kenneyTexture(this.scene, name, wrap));
    }

    ramp(name: string, stops: Parameters<typeof rampTexture>[2]): Texture {
        return this.once(`ramp:${name}`, () => rampTexture(this.scene, name, stops));
    }

    private once(key: string, make: () => Texture): Texture {
        let texture = this.textures.get(key);
        if (!texture) {
            texture = make();
            this.textures.set(key, texture);
        }
        return texture;
    }

    /**
     * An effect of the layers `build` adds, played in as many places at once as the spell asks
     * for by the systems of one (`SharedEffect`).
     */
    effect(name: string, build: (layer: (name: string, options: LayerOptions) => ParticleSystem) => void) {
        const root = new TransformNode(name, this.scene);
        build((layerName, options) => this.layer(root, layerName, options));
        this.ctx.addEffect(root);
        const shared = new SharedEffect(root);
        this.shared.push(shared);
        return shared;
    }

    /** One system under `root`, from a layer's options. */
    layer(root: TransformNode, name: string, options: LayerOptions): ParticleSystem {
        const {
            life,
            size = 1,
            speed = 0,
            count = 1,
            rate,
            delay = 0,
            color = '#ffffff',
            opacity = 1,
            gain = 1,
            tint,
            alpha = HOLD,
            grow,
            spin,
            gravity,
            ease,
            frames,
            y = 0,
            up,
            ...parameters
        } = options;
        const longest = typeof life === 'number' ? life : life[1];
        const colorOf = (hex: string) => {
            // Raised in the colour, authored in gamma space, not by `materialColorScale`, which
            // scales the alpha too: above 1 that is no coverage an alpha blend can use.
            const c = Color3.FromHexString(hex).scale(gain ** (1 / 2.2));
            return new Color4(c.r, c.g, c.b, opacity);
        };
        const flat = parameters.renderMode === RenderMode.HorizontalBillBoard;
        const billboard = parameters.renderMode === undefined || parameters.renderMode === RenderMode.BillBoard;
        const system = new ParticleSystem({
            scene: this.scene,
            looping: false,
            duration: rate ? 1 : 0.1,
            startDelay: new ConstantValue(delay),
            startLife: value(life),
            startSpeed: value(speed),
            startSize: value(size),
            startRotation: billboard || flat ? new IntervalValue(0, Math.PI * 2) : new ConstantValue(0),
            startColor:
                typeof color === 'string'
                    ? new ConstantColor(colorOf(color))
                    : new RandomColor(colorOf(color[0]), colorOf(color[1])),
            emissionOverTime: new ConstantValue(rate ?? 0),
            emissionBursts: rate ? [] : [burst(count)],
            shape: up ? new ConeEmitter({radius: 0.1, angle: 0.4}) : new PointEmitter(),
            transparent: true,
            blendMode: Constants.ALPHA_ADD,
            // A play scaled as a whole scales every layer.
            scalingMode: 'hierarchy',
            blendTiles: frames !== undefined,
            ...parameters,
        });
        system.emitter.name = name;
        system.emitter.parent = root;
        system.emitter.position.y = y;
        if (up) system.emitter.rotation.x = -Math.PI / 2;

        system.addBehavior(
            new ColorOverLife(
                new Gradient(
                    (tint ?? [[0, '#ffffff'] as const, [1, '#ffffff'] as const]).map(([t, hex]) => [
                        Color3.FromHexString(hex),
                        t,
                    ]),
                    alpha.map(([t, a]) => [a, t])
                )
            )
        );
        if (grow) system.addBehavior(new SizeOverLife(curve(grow)));
        if (spin) system.addBehavior(new RotationOverLife(new IntervalValue(-spin, spin)));
        if (gravity) system.addBehavior(new ApplyForce(new BVector3(0, -1, 0), new ConstantValue(gravity)));
        if (ease !== undefined) {
            const top = typeof speed === 'number' ? speed : speed[1];
            system.addBehavior(
                new LimitSpeedOverLife(
                    curve([
                        [0, top],
                        [0.25, top * (ease + (1 - ease) * 0.35)],
                        [1, top * ease],
                    ]),
                    longest > 0 ? 0.6 : 1
                )
            );
        }
        if (frames) {
            system.addBehavior(
                new FrameOverLife(
                    curve([
                        [0, frames[0]],
                        [1, frames[1]],
                    ])
                )
            );
        }
        return system;
    }

    /** Plays `effect` until {@link clear}. */
    play(effect: SharedEffect, placement?: EffectPlacement): EffectPlay {
        const play = effect.play(placement);
        this.plays.add(play);
        play.onFinishedObservable.addOnce((done) => this.plays.delete(done));
        return play;
    }

    /** Ends everything that plays, at once. */
    clear(): void {
        for (const play of [...this.plays]) {
            play.stop();
            play.clear();
        }
        this.plays.clear();
    }

    dispose(): void {
        for (const each of this.shared) each.dispose();
    }
}

/** What a spell does over time: each call at its second after the cast. */
export class Timeline {
    private time = 0;
    private cues: {at: number; run: () => void}[] = [];

    /** Drops what is left and counts from `lead` seconds before the first call. */
    start(lead = 0): void {
        this.time = -lead;
        this.cues = [];
    }

    /** Whether nothing is left to come. */
    get over(): boolean {
        return this.cues.length === 0;
    }

    at(seconds: number, run: () => void): void {
        this.cues.push({at: seconds, run});
    }

    /** Calls `move` every frame from `from` seconds for `length` more, with 0 to 1 of the way, and 1 last. */
    during(from: number, length: number, move: (t: number) => void): void {
        const step = () => {
            const t = Math.min(1, (this.time - from) / length);
            move(t);
            if (t < 1) this.cues.push({at: this.time + 1e-4, run: step});
        };
        this.at(from, step);
    }

    update(delta: number): void {
        this.time += delta;
        const due = this.cues.filter((cue) => cue.at <= this.time).sort((a, b) => a.at - b.at);
        if (due.length === 0) return;
        this.cues = this.cues.filter((cue) => cue.at > this.time);
        for (const cue of due) cue.run();
    }
}
