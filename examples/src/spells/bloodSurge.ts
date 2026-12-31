import {Constants} from '@babylonjs/core/Engines/constants';
import {Color3} from '@babylonjs/core/Maths/math.color';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {
    ColorOverLength,
    ConeEmitter,
    ConstantValue,
    Gradient,
    IntervalValue,
    RenderMode,
    SizeOverLife,
    SphereEmitter,
    Vector3Function,
    WidthOverLength,
} from 'babylon.quarks';
import {curve} from '../shared/curves';
import {kenneySheet} from '../shared/textures';
import type {Arena} from './arena';
import {HOLD, IN_OUT, type LayerOptions, type SpellKit, spellSheet, type Timeline} from './kit';
import {crown, drop, gout, wetReflection} from './liquid';

const DRAW = 0.62;
/** How far from the caster it draws blood. */
const REACH = 7;

/**
 * A blood surge: threads of blood torn out of everyone round the caster (one shared effect, three
 * plays a victim, each flown in on its own arc and drawing its trail) pool in and burst out again:
 * crowns of liquid run outward one behind another, throwing gouts and drops, over a pool that floods
 * open behind a bright wet edge, an erosion by a ragged radial mask, with roots of clotted blood in
 * it. All that flies is lit mesh particles with a reflection (`reflectionAtlas`); only the pool is flat.
 */
export function createBloodSurge(kit: SpellKit, arena: Arena) {
    const wet = [
        [0, 1],
        [0.75, 1],
        [1, 0],
    ] as const;
    // Liquid is geometry: smooth meshes, lit, that mirror a few soft lights as they turn.
    const mirror = {reflectionAtlas: wetReflection(kit.scene), reflectionLevel: 0.7};
    const liquid: Omit<LayerOptions, 'life'> = {
        texture: null,
        material: mirror,
        color: ['#b0060b', '#780307'],
        alpha: HOLD,
        renderMode: RenderMode.Mesh,
        lighting: 'fixed',
        rim: {color: [0.6, 0.02, 0.02], power: 2.4, strength: 0.6},
        blendMode: Constants.ALPHA_DISABLE,
        transparent: false,
        alignToDirection: true,
        grow: [
            [0, 0.35],
            [0.15, 1],
            [0.7, 0.85],
            [1, 0],
        ],
    };
    const drops = drop();
    const gouts = [gout(3), gout(11, 1.7), gout(23, 1.3)];

    const thread = kit.effect('Blood thread', (layer) => {
        const ribbon = layer('Thread', {
            texture: kit.kenney('ribbon'),
            life: DRAW + 0.12,
            size: 0.34,
            color: '#d00a10',
            gain: 1.7,
            alpha: wet,
            blendMode: Constants.ALPHA_COMBINE,
            worldSpace: true,
            renderMode: RenderMode.Trail,
            rendererEmitterSettings: {startLength: new ConstantValue(22), followLocalOrigin: true},
            renderOrder: 3,
        });
        ribbon.addBehavior(
            new WidthOverLength(
                curve([
                    [0, 1],
                    [0.3, 0.7],
                    [1, 0],
                ])
            )
        );
        ribbon.addBehavior(
            new ColorOverLength(
                new Gradient(
                    [
                        [new Color3(1, 0.75, 0.7), 0],
                        [new Color3(0.8, 0.2, 0.2), 0.35],
                        [new Color3(0.35, 0.05, 0.05), 1],
                    ],
                    [
                        [1, 0],
                        [0.9, 0.5],
                        [0, 1],
                    ]
                )
            )
        );
        layer('Drops', {
            ...liquid,
            ...drops,
            life: [0.25, 0.6],
            size: [0.12, 0.3],
            rate: 48,
            duration: DRAW,
            worldSpace: true,
            shape: new SphereEmitter({radius: 0.12}),
            speed: [0.2, 1.4],
            gravity: 6,
        });
        layer('Head', {
            texture: kit.base('glow'),
            life: DRAW,
            size: 0.42,
            color: '#ff2a20',
            gain: 1.3,
            alpha: [
                [0, 1],
                [1, 1],
            ],
            renderOrder: 4,
        });
    });

    const wound = kit.effect('Wound', (layer) => {
        gouts.forEach((shape, i) =>
            layer(`Gouts ${i + 1}`, {
                ...liquid,
                ...shape,
                life: [0.35, 0.6],
                size: [0.5, 1.15],
                count: 3,
                shape: new SphereEmitter({radius: 0.12}),
                speed: [2, 4.6],
                gravity: 11,
            })
        );
        layer('Spray', {
            ...liquid,
            ...drops,
            life: [0.35, 0.8],
            size: [0.14, 0.38],
            count: 22,
            shape: new SphereEmitter({radius: 0.1}),
            speed: [2, 6.5],
            gravity: 13,
        });
    });

    const gather = kit.effect('Gathering blood', (layer) => {
        layer('Heart', {
            texture: kit.base('glow'),
            life: 0.6,
            size: 3.4,
            color: '#ff1212',
            gain: 1.5,
            grow: [
                [0, 0.1],
                [0.85, 1],
                [1, 0.2],
            ],
            alpha: [
                [0, 0],
                [0.7, 1],
                [1, 1],
            ],
            renderOrder: 4,
        });
        layer('Drawn in', {
            texture: kit.texture('smoke'),
            ...spellSheet('smoke'),
            life: [0.3, 0.5],
            size: [0.8, 1.4],
            rate: 24,
            duration: 0.45,
            shape: new SphereEmitter({radius: 1.5, thickness: 0.1}),
            speed: [-3.5, -2.2],
            color: ['#5c0507', '#2c0203'],
            opacity: 0.6,
            alpha: IN_OUT,
            blendMode: Constants.ALPHA_COMBINE,
            frames: [4, 20],
            grow: [
                [0, 1],
                [1, 0.4],
            ],
            renderOrder: 2,
        });
    });

    const surge = kit.effect('Blood surge', (layer) => {
        layer('Pool', {
            texture: kit.texture('blood'),
            life: 2.9,
            size: 10.5,
            y: 0.03,
            gain: 0.36,
            blendMode: Constants.ALPHA_COMBINE,
            renderMode: RenderMode.HorizontalBillBoard,
            erosion: {mask: kit.texture('spread'), softness: 0.05, edgeWidth: 0.1, edgeColor: [0.42, 0.012, 0.012]},
            alpha: [
                [0, 0.12],
                [0.06, 0.72],
                [0.13, 1],
                [0.55, 1],
                [1, 0],
            ],
        });
        layer('Ground light', {
            texture: kit.base('glow'),
            life: 1.2,
            size: 12,
            y: 0.05,
            color: '#c00808',
            opacity: 0.35,
            renderMode: RenderMode.HorizontalBillBoard,
            alpha: [
                [0, 1],
                [1, 0],
            ],
            renderOrder: 1,
        });
        layer('Shockwave', {
            texture: kit.base('ring'),
            life: 0.42,
            size: 11,
            y: 0.08,
            color: '#a80c0a',
            renderMode: RenderMode.HorizontalBillBoard,
            grow: [
                [0, 0.12],
                [0.4, 0.75],
                [1, 1],
            ],
            alpha: [
                [0, 1],
                [1, 0],
            ],
            renderOrder: 1,
        });
        layer('Flash', {
            depthTest: false,
            texture: kit.base('glow'),
            life: 0.16,
            size: 4,
            y: 1,
            color: '#ff3a2a',
            gain: 1.2,
            alpha: [
                [0, 1],
                [1, 0],
            ],
            renderOrder: 6,
        });
        // The wave: rings of liquid thrown up one behind another, each running out as it falls back.
        for (const [name, delay, life, shape, reach, height] of [
            ['Crown', 0, 0.68, crown(27, 5), 4.1, 2.3],
            ['Second crown', 0.1, 0.62, crown(21, 9), 2.9, 1.9],
            ['Third crown', 0.2, 0.52, crown(14, 14), 1.7, 1.4],
        ] as const) {
            const wave = layer(name, {
                ...liquid,
                ...shape,
                delay,
                life,
                y: 0.01,
                color: '#9c050a',
                alignToDirection: false,
                grow: undefined,
                // Torn open as it falls: holes that widen till only drops are left.
                blendMode: Constants.ALPHA_COMBINE,
                transparent: true,
                depthWrite: true,
                erosion: {
                    mask: kit.texture('rock', true),
                    softness: 0.03,
                    edgeWidth: 0.05,
                    edgeColor: [0.5, 0.01, 0.01],
                },
                alpha: [
                    [0, 1],
                    [0.38, 1],
                    [1, 0],
                ],
                renderOrder: 3,
            });
            const wide = curve([
                [0, reach * 0.16],
                [0.35, reach * 0.62],
                [1, reach],
            ]);
            wave.addBehavior(
                new SizeOverLife(
                    new Vector3Function(
                        wide,
                        curve([
                            [0, height * 0.25],
                            [0.22, height],
                            [0.5, height * 0.95],
                            [1, height * 0.4],
                        ]),
                        wide
                    )
                )
            );
        }
        gouts.forEach((shape, i) =>
            layer(`Gouts ${i + 1}`, {
                ...liquid,
                ...shape,
                life: [0.6, 1],
                size: [0.7, 1.7],
                count: 11,
                y: 0.5,
                up: true,
                shape: new ConeEmitter({radius: 0.9, angle: 1.05}),
                speed: [5, 11],
                gravity: 16,
            })
        );
        layer('Rising light', {
            texture: kit.kenney('shafts'),
            ...kenneySheet('shafts'),
            life: [0.5, 0.9],
            startSize: new Vector3Function(
                new IntervalValue(0.5, 1.2),
                new IntervalValue(3, 5.5),
                new ConstantValue(1)
            ),
            count: 12,
            y: 1.9,
            up: true,
            shape: new ConeEmitter({radius: 2.4, angle: 0, thickness: 1}),
            speed: [0.4, 1.2],
            startTileIndex: new IntervalValue(0, 4),
            color: ['#ff1f1f', '#c4060f'],
            opacity: 0.55,
            renderMode: RenderMode.VerticalBillBoard,
            alpha: IN_OUT,
            softParticles: true,
            softFarFade: 1.2,
            renderOrder: 4,
        });
        layer('Drops', {
            ...liquid,
            ...drops,
            life: [0.6, 1.2],
            size: [0.14, 0.4],
            count: 110,
            y: 0.4,
            up: true,
            shape: new ConeEmitter({radius: 0.7, angle: 1.15}),
            speed: [4, 13],
            gravity: 15,
        });
        layer('Red mist', {
            texture: kit.texture('smoke'),
            ...spellSheet('smoke'),
            life: [0.9, 1.7],
            size: [1.8, 3],
            count: 18,
            y: 0.5,
            up: true,
            shape: new ConeEmitter({radius: 0.9, angle: 1.4}),
            speed: [3, 8],
            ease: 0.04,
            color: ['#7a0a0c', '#2c0304'],
            opacity: 0.42,
            alpha: IN_OUT,
            blendMode: Constants.ALPHA_COMBINE,
            frames: [0, 24],
            grow: [
                [0, 0.5],
                [1, 1.35],
            ],
            spin: 0.5,
            softParticles: true,
            softFarFade: 0.8,
            renderOrder: 2,
        });
    });

    return {
        cast(timeline: Timeline) {
            const hero = arena.hero.root.position.clone();
            const heart = hero.add(new BVector3(0, 1.25, 0));
            const foes = arena.foes.filter((foe) => BVector3.Distance(foe.root.position, hero) < REACH);
            foes.forEach((foe, f) => {
                const start = 0.25 + f * 0.05;
                // Where it is by then: it may be on its way.
                const chest = new BVector3();
                timeline.at(start, () => {
                    chest.copyFrom(foe.chest());
                    kit.play(wound, {position: chest});
                    foe.hit(hero, -0.5);
                });
                const way = heart.subtract(foe.chest());
                const side = BVector3.Cross(way, BVector3.Up()).normalize();
                for (let k = 0; k < 3; k++) {
                    const bow = side
                        .scale((k - 1) * 1.5 + (f % 2 ? 0.4 : -0.4))
                        .add(new BVector3(0, 1.1 - k * 0.35, 0));
                    const at = start + k * 0.055;
                    timeline.at(at, () => {
                        const play = kit.play(thread, {position: chest});
                        timeline.during(at, DRAW, (t) => {
                            if (t >= 1) return;
                            const s = t * t * (1.6 - 0.6 * t);
                            BVector3.LerpToRef(chest, heart, s, play.root.position);
                            play.root.position.addInPlace(bow.scale(Math.sin(Math.PI * s)));
                        });
                    });
                }
            });
            timeline.at(0.45, () => kit.play(gather, {position: heart}));
            timeline.during(0.4, 0.75, (t) => arena.carried.flash(heart, '#ff1a14', 1.8 * t, 0.12));
            timeline.at(1.15, () => {
                kit.play(surge, {position: hero});
                arena.struck.flash(hero.add(new BVector3(0, 1.5, 0)), '#ff1c14', 4, 0.4);
                arena.shake(0.15);
            });
            for (const foe of foes) {
                // The wave reaches each when it has run that far.
                const far = BVector3.Distance(foe.root.position, hero);
                timeline.at(1.15 + far * 0.055, () => {
                    foe.hit(hero, 1.1);
                    kit.play(wound, {position: foe.chest(), scaling: new BVector3(1.3, 1.3, 1.3)});
                });
            }
        },
    };
}
