import {Constants} from '@babylonjs/core/Engines/constants';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {
    ApplyCollision,
    CircleEmitter,
    ConeEmitter,
    ConstantValue,
    CustomData,
    EulerGenerator,
    IntervalValue,
    RandomQuatGenerator,
    RenderMode,
    Rotation3DOverLife,
    ShapeTransform,
    SphereEmitter,
    Vector3Function,
} from 'babylon.quarks';
import {curve} from '../shared/curves';
import {geometryOf} from '../shared/geometry';
import {type Arena, stone} from './arena';
import {IN_OUT, type SpellKit, spellSheet, type Timeline} from './kit';

const FALL = 0.62;
/** Where a meteor comes from, over where it lands: the far left of the sky. */
const SKY = new BVector3(-5.5, 13, -4.5);

/** Heat to colour: crust, dull red, orange, white-hot. */
const HEAT = [
    [0, '#050303', 0],
    [0.14, '#1c0905', 0.35],
    [0.32, '#6a1204', 0.9],
    [0.5, '#e0390a', 1],
    [0.72, '#ff8a1c', 1],
    [1, '#ffe7a0', 1],
] as const;

/** The same without soot: fire with nothing round it. */
const FLAME = [
    [0, '#2a0500', 0],
    [0.12, '#4a0c02', 0],
    [0.3, '#a32a08', 0.22],
    [0.48, '#e85a14', 0.52],
    [0.68, '#ff9436', 0.8],
    [0.86, '#ffc673', 0.95],
    [1, '#ffe6b8', 1],
] as const;

/** The burning ground, far edge to near: how wide it burns there, how deep, in how many sheets of fire. */
const ROWS = [
    [-1.7, 1.5, 0.9, 3],
    [-0.8, 2.1, 0.9, 4],
    [0.1, 2.3, 0.9, 4],
    [1, 1.9, 0.9, 4],
] as const;

/**
 * Meteors: burning rocks thrown down one after another, each two effects. The first is the rock in
 * the air, its play's root flown to the ground while its fire and smoke stay where they were shed;
 * the second its landing: a flash, a fireball, a ring of fire and dust, broken stone, and a crater
 * whose cracks open outward (an erosion by a ragged radial mask) and cool (custom data that slides
 * the gradient map's lookup down the heat ramp). Both are shared, so five meteors cost the systems
 * of one.
 */
export function createMeteor(kit: SpellKit, arena: Arena) {
    const {scene} = kit;
    const heat = kit.ramp('heat', HEAT);
    const flame = kit.ramp('flame', FLAME);
    const boulder = geometryOf(stone(scene, 'boulder', 5, 0.3, 4));
    const chip = geometryOf(stone(scene, 'chip', 23, 0.4, 1));

    const fall = kit.effect('Meteor', (layer) => {
        const rock = layer('Rock', {
            texture: kit.texture('rock', true),
            life: FALL,
            size: 1.7,
            alpha: [
                [0, 1],
                [1, 1],
            ],
            gain: 1.3,
            gradientMap: {ramp: heat, channel: 'r'},
            renderMode: RenderMode.Mesh,
            ...boulder,
            lighting: 'unlit',
            blendMode: Constants.ALPHA_DISABLE,
            transparent: false,
            startRotation: new RandomQuatGenerator(),
        });
        rock.addBehavior(
            new Rotation3DOverLife(
                new EulerGenerator(new IntervalValue(3, 7), new IntervalValue(-3, 3), new IntervalValue(-5, 5))
            )
        );
        layer('Glow', {
            texture: kit.base('glow'),
            life: FALL,
            size: 6.5,
            color: '#ff5a14',
            opacity: 0.55,
            alpha: [
                [0, 0],
                [0.2, 1],
                [1, 1],
            ],
        });
        layer('Fire', {
            texture: kit.texture('explosion'),
            ...spellSheet('explosion'),
            life: [0.3, 0.5],
            size: [1.7, 2.5],
            rate: 95,
            duration: FALL,
            worldSpace: true,
            shape: new SphereEmitter({radius: 0.35}),
            speed: [0.2, 1],
            blendMode: Constants.ALPHA_COMBINE,
            frames: [4, 27],
            grow: [
                [0, 1],
                [1, 0.45],
            ],
            gain: 1.5,
            spin: 2,
            renderOrder: 3,
        });
        layer('Smoke', {
            texture: kit.texture('smoke'),
            ...spellSheet('smoke'),
            life: [0.8, 1.3],
            size: [1.5, 2.3],
            rate: 42,
            duration: FALL,
            worldSpace: true,
            shape: new SphereEmitter({radius: 0.3}),
            speed: [0.1, 0.5],
            color: ['#2b2320', '#14100f'],
            opacity: 0.6,
            alpha: IN_OUT,
            blendMode: Constants.ALPHA_COMBINE,
            frames: [2, 24],
            grow: [
                [0, 0.6],
                [1, 1.35],
            ],
            spin: 0.7,
            renderOrder: 2,
        });
        layer('Sparks', {
            texture: kit.base('spark'),
            life: [0.35, 0.8],
            size: [0.05, 0.11],
            rate: 110,
            duration: FALL,
            worldSpace: true,
            shape: new SphereEmitter({radius: 0.5}),
            speed: [1, 4],
            color: ['#ffb347', '#ff5a14'],
            gain: 3,
            gravity: 5,
            renderMode: RenderMode.StretchedBillBoard,
            rendererEmitterSettings: {speedFactor: 0.06, lengthFactor: 1.5},
            renderOrder: 4,
        });
    });

    const impact = kit.effect('Impact', (layer) => {
        layer('Scorch', {
            texture: kit.texture('scorch'),
            life: 4.6,
            size: 7,
            y: 0.02,
            blendMode: Constants.ALPHA_COMBINE,
            renderMode: RenderMode.HorizontalBillBoard,
            grow: [
                [0, 0.5],
                [0.03, 1],
                [1, 1],
            ],
            alpha: [
                [0, 1],
                [0.7, 1],
                [1, 0],
            ],
        });
        const cracks = layer('Cracks', {
            texture: kit.texture('lava'),
            life: 3.8,
            size: 6.2,
            y: 0.035,
            gain: 1.5,
            blendMode: Constants.ALPHA_COMBINE,
            renderMode: RenderMode.HorizontalBillBoard,
            gradientMap: {ramp: heat, channel: 'r', bind: {offset: 'custom1.x'}},
            erosion: {
                mask: kit.texture('spread'),
                softness: 0.12,
                edgeWidth: 0.12,
                edgeColor: [3, 1.1, 0.25],
                bind: {level: 'custom1.y'},
            },
            alpha: [
                [0, 1],
                [0.8, 1],
                [1, 0],
            ],
            renderOrder: 1,
        });
        cracks.addBehavior(
            new CustomData({
                custom1: {
                    x: curve([
                        [0, 0.25],
                        [0.12, 0],
                        [0.6, -0.32],
                        [1, -0.75],
                    ]),
                    y: curve([
                        [0, 0.25],
                        [0.07, 0.95],
                        [0.1, 1],
                        [1, 1],
                    ]),
                },
            })
        );
        layer('Ground light', {
            texture: kit.base('glow'),
            life: 1.5,
            size: 11,
            y: 0.05,
            color: '#ff4d0f',
            opacity: 0.6,
            renderMode: RenderMode.HorizontalBillBoard,
            alpha: [
                [0, 1],
                [0.25, 0.5],
                [1, 0],
            ],
            renderOrder: 1,
        });
        layer('Shockwave', {
            texture: kit.base('ring'),
            life: 0.38,
            size: 10,
            y: 0.08,
            color: '#ff9a45',
            gain: 1.6,
            opacity: 0.8,
            renderMode: RenderMode.HorizontalBillBoard,
            grow: [
                [0, 0.1],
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
            size: 5.5,
            y: 1,
            color: '#ffc27a',
            gain: 1.5,
            alpha: [
                [0, 1],
                [1, 0],
            ],
            renderOrder: 6,
        });
        layer('Fireball', {
            texture: kit.texture('explosion'),
            ...spellSheet('explosion'),
            life: [0.75, 1],
            size: [4.6, 5.8],
            count: 3,
            y: 1.1,
            shape: new SphereEmitter({radius: 0.5}),
            speed: [0.2, 0.8],
            blendMode: Constants.ALPHA_COMBINE,
            frames: [2, 35],
            gain: 1.7,
            gravity: -1.5,
            spin: 0.25,
            alpha: [
                [0, 1],
                [1, 1],
            ],
            softParticles: true,
            softFarFade: 1.2,
            renderOrder: 4,
        });
        layer('Fire ring', {
            texture: kit.texture('explosion'),
            ...spellSheet('explosion'),
            life: [0.5, 0.85],
            size: [1.7, 2.8],
            count: 15,
            y: 0.35,
            up: true,
            shape: new ConeEmitter({radius: 0.8, angle: 1.45, thickness: 0.2}),
            speed: [5, 9],
            ease: 0.05,
            blendMode: Constants.ALPHA_COMBINE,
            frames: [3, 35],
            gain: 1.6,
            spin: 1,
            alpha: [
                [0, 1],
                [1, 1],
            ],
            softParticles: true,
            softFarFade: 0.7,
            renderOrder: 3,
        });
        layer('Dust', {
            texture: kit.texture('smoke'),
            ...spellSheet('smoke'),
            life: [1.1, 1.9],
            size: [1.8, 3],
            count: 24,
            y: 0.3,
            up: true,
            shape: new ConeEmitter({radius: 1, angle: 1.46, thickness: 0.3}),
            speed: [5, 10],
            ease: 0.03,
            color: ['#6d5a4b', '#3f342d'],
            opacity: 0.5,
            alpha: IN_OUT,
            blendMode: Constants.ALPHA_COMBINE,
            frames: [0, 24],
            grow: [
                [0, 0.5],
                [0.25, 1],
                [1, 1.4],
            ],
            spin: 0.5,
            softParticles: true,
            softFarFade: 0.8,
            renderOrder: 2,
        });
        layer('Smoke column', {
            texture: kit.texture('smoke'),
            ...spellSheet('smoke'),
            delay: 0.25,
            life: [1.6, 2.6],
            size: [2, 3.2],
            count: 7,
            y: 0.8,
            up: true,
            shape: new ConeEmitter({radius: 0.9, angle: 0.3}),
            speed: [0.8, 2.2],
            color: ['#1c1715', '#0c0a0a'],
            opacity: 0.62,
            alpha: IN_OUT,
            blendMode: Constants.ALPHA_COMBINE,
            frames: [0, 24],
            grow: [
                [0, 0.6],
                [1, 1.5],
            ],
            gravity: -0.7,
            spin: 0.35,
            softParticles: true,
            renderOrder: 2,
        });
        const debris = layer('Broken stone', {
            texture: null,
            life: [1.1, 1.9],
            size: [0.1, 0.4],
            count: 26,
            y: 0.2,
            up: true,
            shape: new ConeEmitter({radius: 0.7, angle: 0.95}),
            speed: [5, 11],
            color: ['#4a423d', '#211c1a'],
            gravity: 17,
            renderMode: RenderMode.Mesh,
            ...chip,
            blendMode: Constants.ALPHA_DISABLE,
            transparent: false,
            startRotation: new RandomQuatGenerator(),
            grow: [
                [0, 1],
                [0.8, 1],
                [1, 0],
            ],
        });
        debris.addBehavior(
            new Rotation3DOverLife(
                new EulerGenerator(new IntervalValue(-12, 12), new IntervalValue(-9, 9), new IntervalValue(-12, 12))
            )
        );
        debris.addBehavior(
            new ApplyCollision(undefined, 0.3, {
                planes: [{position: {x: 0, y: 0, z: -0.12}, normal: {x: 0, y: 0, z: 1}}],
                dampen: 0.45,
            })
        );
        layer('Hot splinters', {
            texture: kit.base('spark'),
            life: [0.4, 1.1],
            size: [0.07, 0.16],
            count: 60,
            y: 0.3,
            up: true,
            shape: new ConeEmitter({radius: 0.5, angle: 1.1}),
            speed: [6, 16],
            color: ['#ffd27a', '#ff6a1a'],
            gain: 3.5,
            gravity: 14,
            renderMode: RenderMode.StretchedBillBoard,
            rendererEmitterSettings: {speedFactor: 0.045, lengthFactor: 1.2},
            renderOrder: 5,
        });
        // The ground burns: long sheets of fire laid in rows, one behind another. Each is the same
        // endless fire run up through a still shape (mapUV scroll, mask), from a place of its own
        // and at a heat of its own, so no two are alike and none of them jumps.
        const burning = new CustomData({
            custom1: {
                x: curve([
                    [0, -0.55],
                    [0.12, 0.1],
                    [0.6, 0.02],
                    [1, -0.7],
                ]),
            },
            custom2: {x: new IntervalValue(0, 1), y: new IntervalValue(0, 1)},
        });
        for (const [i, [z, reach, deep, count]] of ROWS.entries()) {
            const sheets = layer(`Burning row ${i + 1}`, {
                texture: kit.texture('fire', true),
                mapUV: {tiling: [0.62, 0.3], scroll: [0, -0.5 - 0.04 * (i % 3)], bind: {offset: 'custom2.xy'}},
                uvDistortion: {
                    map: kit.base('swirl', true),
                    strength: 0.1,
                    mapUV: {tiling: [0.6, 0.4], scroll: [0.05, -0.42]},
                },
                // Bent along with the fire, so its tongues lick instead of standing.
                mask: {map: kit.texture('hearth'), distorted: true},
                gradientMap: {ramp: flame, channel: 'a', bind: {offset: 'custom1.x'}},
                delay: 0.1 + 0.05 * Math.abs(z),
                life: [2, 3.1],
                startSize: new Vector3Function(
                    new IntervalValue(1.7, 2.6),
                    new IntervalValue(2.2, 3.4),
                    new ConstantValue(1)
                ),
                startRotation: new ConstantValue(0),
                flip: {x: 0.5, y: 0},
                count,
                up: true,
                // Anywhere in its row, or the feet of the flames would draw lines on the ground.
                shape: new CircleEmitter({
                    radius: reach,
                    thickness: 1,
                    transform: new ShapeTransform(undefined, undefined, {x: 1, y: deep / reach / 2, z: 1}),
                }),
                pivot: {x: 0, y: 0.38, z: 0},
                gain: 1.05,
                opacity: 0.62,
                blendMode: Constants.ALPHA_ADD,
                renderMode: RenderMode.VerticalBillBoard,
                alpha: IN_OUT,
                softParticles: true,
                softFarFade: 1.1,
                renderOrder: 3,
            });
            sheets.addBehavior(burning.clone());
            sheets.emitter.position.z = z;
        }
        // The air over it, lit from below, and the thin smoke that leaves it.
        layer('Fire haze', {
            texture: kit.base('glow'),
            delay: 0.15,
            life: [0.9, 1.5],
            size: [2.4, 3.8],
            rate: 9,
            duration: 2.1,
            y: 0.7,
            up: true,
            shape: new CircleEmitter({radius: 1.7, thickness: 1}),
            speed: [0.3, 0.8],
            color: ['#ff6a1e', '#d93a0c'],
            opacity: 0.16,
            alpha: IN_OUT,
            softParticles: true,
            softFarFade: 1.2,
            renderOrder: 4,
        });
        layer('Fire smoke', {
            texture: kit.texture('smoke'),
            ...spellSheet('smoke'),
            delay: 0.6,
            life: [1.3, 2.1],
            size: [1.3, 2.2],
            rate: 7,
            duration: 2.2,
            y: 1.5,
            up: true,
            shape: new CircleEmitter({radius: 1.5, thickness: 1}),
            speed: [0.7, 1.4],
            color: ['#3a2a22', '#1d1715'],
            opacity: 0.26,
            alpha: IN_OUT,
            blendMode: Constants.ALPHA_COMBINE,
            frames: [2, 24],
            grow: [
                [0, 0.6],
                [1, 1.5],
            ],
            spin: 0.4,
            softParticles: true,
            renderOrder: 5,
        });
        layer('Burning ground', {
            texture: kit.texture('fire', true),
            mapUV: {tiling: [1.3, 1.3], scroll: [0.03, -0.1], bind: {offset: 'custom2.xy'}},
            uvDistortion: {
                map: kit.base('swirl', true),
                strength: 0.06,
                mapUV: {tiling: [1.5, 1.5], scroll: [0.08, -0.12]},
            },
            mask: {map: kit.texture('embers')},
            gradientMap: {ramp: flame, channel: 'a', bind: {offset: 'custom1.x'}},
            delay: 0.08,
            life: 2.8,
            size: 6.8,
            y: 0.06,
            gain: 0.9,
            opacity: 0.6,
            blendMode: Constants.ALPHA_COMBINE,
            renderMode: RenderMode.HorizontalBillBoard,
            alpha: IN_OUT,
            renderOrder: 1,
        }).addBehavior(burning.clone());
        layer('Embers', {
            texture: kit.base('spark'),
            delay: 0.1,
            life: [1, 2.2],
            size: [0.04, 0.09],
            rate: 26,
            duration: 2.4,
            y: 0.2,
            up: true,
            worldSpace: true,
            shape: new ConeEmitter({radius: 1.9, angle: 0.35}),
            speed: [0.5, 2],
            gravity: -1.1,
            color: ['#ffa63d', '#ff4a12'],
            gain: 3,
            renderOrder: 5,
        });
    });

    return {
        cast(timeline: Timeline) {
            const center = new BVector3(1.6, 0, -0.3);
            const throws = [
                {at: 0.25, x: -1.9, z: 1.7, scale: 0.62},
                {at: 0.5, x: 2.6, z: -1.6, scale: 0.7},
                {at: 0.72, x: 1.2, z: 2.2, scale: 0.55},
                {at: 0.95, x: -1.4, z: -2.3, scale: 0.66},
                {at: 1.55, x: 0, z: 0, scale: 1.2},
            ];
            for (const {at, x, z, scale} of throws) {
                const land = center.add(new BVector3(x, 0, z));
                const from = land.add(SKY);
                const size = new BVector3(scale, scale, scale);
                timeline.at(at, () => {
                    const play = kit.play(fall, {position: from, scaling: size});
                    timeline.during(at, FALL, (t) => {
                        // Let go of once it has landed: the node goes to a later play.
                        if (t < 1) {
                            BVector3.LerpToRef(from, land, t, play.root.position);
                            arena.carried.flash(play.root.position, '#ff7a2a', 1.1 * scale, 0.12);
                        }
                    });
                });
                timeline.at(at + FALL, () => {
                    kit.play(impact, {position: land, scaling: size});
                    arena.struck.flash(land.add(new BVector3(0, 1.6, 0)), '#ff7428', 4.2 * scale, 0.32);
                    arena.shake(0.16 * scale * scale);
                    arena.hitAround(land, 3.4 * scale, 1.1 * scale);
                });
            }
        },
    };
}
