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
    SphereEmitter,
    Vector3Function,
    WidthOverLength,
} from 'babylon.quarks';
import {curve} from '../shared/curves';
import {kenneySheet} from '../shared/textures';
import type {Arena} from './arena';
import {IN_OUT, type SpellKit, spellSheet, type Timeline} from './kit';

const DRAW = 0.62;

/**
 * A blood surge: threads of blood torn out of everyone round the caster (one shared effect, three
 * plays a victim, each flown in on its own arc and drawing its trail) pool in and burst out again:
 * a wall of splashes runs outward over a pool that floods open behind a bright wet edge, an erosion
 * by a ragged radial mask, with roots of clotted blood standing in it.
 */
export function createBloodSurge(kit: SpellKit, arena: Arena) {
    const wet = [
        [0, 1],
        [0.75, 1],
        [1, 0],
    ] as const;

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
            texture: kit.base('disc'),
            life: [0.25, 0.6],
            size: [0.04, 0.11],
            rate: 55,
            duration: DRAW,
            worldSpace: true,
            shape: new SphereEmitter({radius: 0.12}),
            speed: [0.2, 1.4],
            color: ['#8d0508', '#4a0204'],
            gravity: 6,
            blendMode: Constants.ALPHA_COMBINE,
            renderMode: RenderMode.StretchedBillBoard,
            rendererEmitterSettings: {speedFactor: 0.05, lengthFactor: 1.2},
            renderOrder: 3,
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
        layer('Splash', {
            texture: kit.texture('splash'),
            ...spellSheet('splash'),
            life: [0.3, 0.45],
            size: [1.1, 1.8],
            count: 3,
            startTileIndex: new IntervalValue(0, 4),
            blendMode: Constants.ALPHA_COMBINE,
            shape: new SphereEmitter({radius: 0.15}),
            speed: [0.5, 1.5],
            grow: [
                [0, 0.3],
                [0.3, 1],
                [1, 1.15],
            ],
            alpha: wet,
            gravity: 3,
            cameraOffset: 0.4,
            renderOrder: 3,
        });
        layer('Spray', {
            texture: kit.base('disc'),
            life: [0.35, 0.8],
            size: [0.04, 0.12],
            count: 18,
            shape: new SphereEmitter({radius: 0.1}),
            speed: [2, 6],
            gravity: 13,
            color: ['#a00609', '#540204'],
            blendMode: Constants.ALPHA_COMBINE,
            renderMode: RenderMode.StretchedBillBoard,
            rendererEmitterSettings: {speedFactor: 0.05, lengthFactor: 1.3},
            renderOrder: 3,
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
            gain: 0.6,
            blendMode: Constants.ALPHA_COMBINE,
            renderMode: RenderMode.HorizontalBillBoard,
            erosion: {mask: kit.texture('spread'), softness: 0.05, edgeWidth: 0.1, edgeColor: [0.75, 0.02, 0.018]},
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
        for (const [name, delay, count, radius, speed, size] of [
            ['Crown', 0, 13, 0.6, [6.5, 8], [2.3, 3.3]],
            ['Second crown', 0.09, 16, 1.3, [6.5, 8.5], [1.7, 2.7]],
        ] as const) {
            layer(name, {
                texture: kit.texture('splash'),
                ...spellSheet('splash'),
                delay,
                life: [0.45, 0.65],
                size,
                count,
                y: 0.02,
                up: true,
                shape: new ConeEmitter({radius, angle: 1.5, thickness: 0.1}),
                speed,
                ease: 0.15,
                pivot: {x: 0, y: 0.45, z: 0},
                startTileIndex: new IntervalValue(0, 4),
                flip: {x: 0.5, y: 0},
                gain: 2,
                blendMode: Constants.ALPHA_COMBINE,
                renderMode: RenderMode.VerticalBillBoard,
                grow: [
                    [0, 0.25],
                    [0.3, 1],
                    [0.65, 0.95],
                    [1, 0.35],
                ],
                alpha: wet,
                sortMode: 'distance',
                renderOrder: 3,
            });
        }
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
            texture: kit.base('disc'),
            life: [0.6, 1.2],
            size: [0.05, 0.17],
            count: 90,
            y: 0.4,
            up: true,
            shape: new ConeEmitter({radius: 0.7, angle: 1.15}),
            speed: [4, 13],
            gravity: 15,
            color: ['#b3070b', '#4c0204'],
            blendMode: Constants.ALPHA_COMBINE,
            renderMode: RenderMode.StretchedBillBoard,
            rendererEmitterSettings: {speedFactor: 0.045, lengthFactor: 1.2},
            renderOrder: 4,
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
            arena.foes.forEach((foe, f) => {
                const start = 0.25 + f * 0.05;
                const chest = foe.chest();
                timeline.at(start, () => {
                    kit.play(wound, {position: chest});
                    foe.hit(hero, -0.5);
                });
                const way = heart.subtract(chest);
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
            for (const foe of arena.foes) {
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
