import {Constants} from '@babylonjs/core/Engines/constants';
import {Color3} from '@babylonjs/core/Maths/math.color';
import {Vector3 as BVector3, Matrix, Quaternion} from '@babylonjs/core/Maths/math.vector';
import {MeshBuilder} from '@babylonjs/core/Meshes/meshBuilder';
import {
    CircleEmitter,
    ColorOverLength,
    ConeEmitter,
    ConstantValue,
    CustomData,
    EmitterMode,
    EulerGenerator,
    Gradient,
    HemisphereEmitter,
    IntervalValue,
    type ParticleSystem,
    RandomQuatGenerator,
    RenderMode,
    Rotation3DOverLife,
    SphereEmitter,
    WidthOverLength,
} from 'babylon.quarks';
import {curve} from '../shared/curves';
import {band, crystal, geometryOf, type InstancingGeometry, spike} from '../shared/geometry';
import type {Arena} from './arena';
import {IN_OUT, type SpellKit, spellSheet, type Timeline} from './kit';

const FLIGHT = 1.7;

/** Cold to colour: the deep of the ice, blue, cyan, white. */
const COLD = [
    [0, '#02122e', 1],
    [0.3, '#0a4f9c', 1],
    [0.52, '#2fb4f0', 1],
    [0.74, '#a8ecff', 1],
    [1, '#ffffff', 1],
] as const;

/** `shape` turned and moved by `matrix`; its normals turn along. */
function placed(shape: InstancingGeometry, matrix: Matrix): InstancingGeometry {
    const points = new Float32Array(shape.instancingGeometry.length);
    const normals = new Float32Array(shape.instancingNormals.length);
    const v = new BVector3();
    for (let i = 0; i < points.length; i += 3) {
        BVector3.TransformCoordinatesFromFloatsToRef(...at(shape.instancingGeometry, i), matrix, v);
        v.toArray(points, i);
        BVector3.TransformNormalFromFloatsToRef(...at(shape.instancingNormals, i), matrix, v);
        v.normalize().toArray(normals, i);
    }
    return {...shape, instancingGeometry: points, instancingNormals: normals};
}

const at = (data: Float32Array, i: number) => [data[i], data[i + 1], data[i + 2]] as const;

function merged(shapes: InstancingGeometry[]): InstancingGeometry {
    const floats = (key: 'instancingGeometry' | 'instancingNormals' | 'instancingUVs') =>
        Float32Array.from(shapes.flatMap((shape) => Array.from(shape[key])));
    let first = 0;
    const indices = shapes.flatMap((shape) => {
        const own = Array.from(shape.instancingIndices, (i) => i + first);
        first += shape.instancingGeometry.length / 3;
        return own;
    });
    return {
        instancingGeometry: floats('instancingGeometry'),
        instancingNormals: floats('instancingNormals'),
        instancingUVs: floats('instancingUVs'),
        instancingIndices: Uint32Array.from(indices),
    };
}

/** A dome a unit in radius standing on y = 0: bands stacked up to its top. */
function dome(rows = 9): InstancingGeometry {
    return merged(
        Array.from({length: rows}, (_, i) => {
            const a = (i / rows) * (Math.PI / 2);
            const b = ((i + 1) / rows) * (Math.PI / 2);
            return band({
                bottom: Math.cos(a),
                top: Math.cos(b),
                height: Math.sin(b) - Math.sin(a),
                base: Math.sin(a),
                segments: 40,
            });
        })
    );
}

/** A flat blade pointing along +z, the way `alignToDirection` sends a mesh. */
const arrow = (radius: number) =>
    placed(
        spike(radius),
        Matrix.Compose(new BVector3(1.2, 1, 0.45), Quaternion.Identity(), new BVector3(0, -0.45, 0)).multiply(
            Matrix.RotationX(Math.PI / 2)
        )
    );

/**
 * A frozen orb: a ball of glowing ice, its cracks run round inside it (mapUV scroll, uvDistortion
 * and a cold gradient map) under a skin of frost that shows at its edge (rim), drawing rime in out of
 * the air. It floats off throwing shards all round itself (a circle swept by `EmitterMode.Loop`, a
 * second system on the same sweep drawing their streaks) and leaves frost and cold mist behind; then
 * it breaks, under a dome of ice lit by its rim, into a burst of shards, and spikes stand up out of
 * the frozen ground.
 */
export function createFrozenOrb(kit: SpellKit, arena: Arena) {
    const shard = arrow(0.11);
    const ball = geometryOf(MeshBuilder.CreateSphere('ice ball', {diameter: 1, segments: 24}, kit.scene));
    const cold = kit.ramp('cold', COLD);
    const ice = kit.texture('ice', true);
    const forever = [
        [0, 1],
        [1, 1],
    ] as const;

    /** A trail that fades in inside its shard, which is clear, then thins to nothing, white to blue. */
    const trailing = (system: ParticleSystem) => {
        system.addBehavior(
            new WidthOverLength(
                curve([
                    [0, 0.15],
                    [0.22, 1],
                    [0.45, 0.65],
                    [1, 0],
                ])
            )
        );
        system.addBehavior(
            new ColorOverLength(
                new Gradient(
                    [
                        [new Color3(1, 1, 1), 0],
                        [new Color3(0.45, 0.8, 1), 0.3],
                        [new Color3(0.2, 0.55, 0.95), 1],
                    ],
                    [
                        [0, 0],
                        [0.15, 0.08],
                        [1, 0.26],
                        [0.55, 0.5],
                        [0, 1],
                    ]
                )
            )
        );
    };

    const orb = kit.effect('Frozen orb', (layer) => {
        const spun = (system: ParticleSystem, x: number, y: number) =>
            system.addBehavior(
                new Rotation3DOverLife(
                    new EulerGenerator(new ConstantValue(x), new ConstantValue(y), new ConstantValue(0))
                )
            );
        const swell = [
            [0, 0.2],
            [0.1, 1],
            [0.85, 1.05],
            [1, 1.3],
        ] as const;
        // Frozen light: the ice's own cracks run round inside the ball, blue in the deep and white
        // where they meet, and never still.
        spun(
            layer('Ball', {
                texture: ice,
                life: FLIGHT,
                size: 1.5,
                gain: 1.6,
                alpha: forever,
                mapUV: {tiling: [2, 1], scroll: [0.16, 0.1]},
                uvDistortion: {
                    map: kit.base('swirl', true),
                    strength: 0.09,
                    mapUV: {tiling: [2, 1], scroll: [-0.22, 0.3]},
                },
                gradientMap: {ramp: cold, channel: 'r'},
                blendMode: Constants.ALPHA_DISABLE,
                transparent: false,
                renderMode: RenderMode.Mesh,
                ...ball,
                lighting: 'unlit',
                rim: {color: [0.55, 1.5, 2.2], power: 2.2, strength: 1},
                grow: swell,
            }),
            0.6,
            1.6
        );
        // A skin of clear frost round it, seen at the edge alone, turning the other way.
        spun(
            layer('Frost skin', {
                texture: ice,
                life: FLIGHT,
                size: 1.95,
                color: '#8fe0ff',
                gain: 1.6,
                opacity: 0.8,
                alpha: forever,
                mapUV: {tiling: [3, 2]},
                renderMode: RenderMode.Mesh,
                ...ball,
                lighting: 'unlit',
                rim: {power: 1.7, strength: 0.96, mode: 'fade'},
                grow: swell,
                renderOrder: 3,
            }),
            -0.9,
            -2.4
        );
        layer('Core', {
            texture: kit.base('glow'),
            life: FLIGHT,
            size: 3.4,
            color: '#8fe2ff',
            opacity: 0.75,
            gain: 1.3,
            alpha: forever,
            renderOrder: 4,
        });
        // Its cold comes off it in rays that turn, and in rime drawn round it.
        layer('Rays', {
            texture: kit.base('glint'),
            life: FLIGHT,
            size: [4.2, 5.2],
            count: 2,
            color: '#a9ecff',
            opacity: 0.55,
            alpha: forever,
            spin: 1.1,
            renderOrder: 4,
        });
        layer('Rime', {
            texture: kit.base('spark'),
            life: [0.5, 0.9],
            size: [0.05, 0.12],
            rate: 90,
            duration: FLIGHT,
            shape: new SphereEmitter({radius: 1.9, thickness: 0.3}),
            speed: [-2.6, -1.6],
            color: ['#ffffff', '#8adcff'],
            gain: 2.4,
            alpha: IN_OUT,
            renderMode: RenderMode.StretchedBillBoard,
            rendererEmitterSettings: {speedFactor: 0.07, lengthFactor: 1.2},
            renderOrder: 4,
        });
        layer('Cold light', {
            texture: kit.base('glow'),
            life: FLIGHT,
            size: 6.5,
            y: -1.04,
            color: '#2f9fe6',
            opacity: 0.55,
            alpha: forever,
            renderMode: RenderMode.HorizontalBillBoard,
            renderOrder: 1,
        });
        layer('Aura', {
            texture: kit.base('glow'),
            life: FLIGHT,
            size: 6,
            color: '#2f8fd8',
            opacity: 0.4,
            alpha: forever,
            renderOrder: 2,
        });
        layer('Cold mist', {
            texture: kit.texture('smoke'),
            ...spellSheet('smoke'),
            life: [0.8, 1.5],
            size: [1.4, 2.4],
            rate: 34,
            duration: FLIGHT,
            worldSpace: true,
            shape: new SphereEmitter({radius: 0.6}),
            speed: [0.2, 0.9],
            gravity: 0.9,
            color: ['#a9d8f0', '#6aa6cc'],
            opacity: 0.2,
            alpha: IN_OUT,
            blendMode: Constants.ALPHA_COMBINE,
            frames: [3, 24],
            grow: [
                [0, 0.6],
                [1, 1.4],
            ],
            spin: 0.6,
            softParticles: true,
            renderOrder: 1,
        });
        // The shards, their light, their trails and the frost in the air behind them: every layer the
        // same sweep of the same circle, so each part has its shard.
        const sweep = () =>
            new CircleEmitter({radius: 0.45, thickness: 0, mode: EmitterMode.Loop, speed: new ConstantValue(2.35)});
        const thrown = {
            life: 0.5,
            rate: 46,
            duration: FLIGHT,
            worldSpace: true,
            speed: 12,
            up: true,
        } as const;
        layer('Shards', {
            ...thrown,
            shape: sweep(),
            texture: ice,
            startSize: new ConstantValue(1.25),
            // Lit from within: frozen light in the ball's own colours, whitest at the edges.
            gradientMap: {ramp: cold, channel: 'r', bind: {offset: 'custom1.x'}},
            gain: 1.15,
            lighting: 'unlit',
            blendMode: Constants.ALPHA_COMBINE,
            renderMode: RenderMode.Mesh,
            ...shard,
            alignToDirection: true,
            rim: {color: [0.35, 1.2, 1.9], power: 2, strength: 0.9},
            renderOrder: 4,
        }).addBehavior(new CustomData({custom1: {x: new ConstantValue(-0.06)}}));
        layer('Shard light', {
            ...thrown,
            shape: sweep(),
            texture: kit.base('glow'),
            size: 1.1,
            color: '#4fc3ff',
            opacity: 0.42,
            gain: 1.2,
            renderOrder: 3,
        });
        trailing(
            layer('Shard trails', {
                ...thrown,
                shape: sweep(),
                texture: kit.kenney('ribbon'),
                size: 0.6,
                color: '#8fdcff',
                gain: 2.2,
                renderMode: RenderMode.Trail,
                rendererEmitterSettings: {startLength: new ConstantValue(18)},
                renderOrder: 2,
            })
        );
        layer('Shard mist', {
            ...thrown,
            rate: 92,
            shape: sweep(),
            texture: kit.texture('smoke'),
            ...spellSheet('smoke'),
            life: [0.6, 1.1],
            speed: [3, 13],
            ease: 0.04,
            size: [0.7, 1.3],
            color: ['#bfe8fb', '#6fb2da'],
            opacity: 0.26,
            alpha: IN_OUT,
            blendMode: Constants.ALPHA_COMBINE,
            frames: [2, 24],
            grow: [
                [0, 0.4],
                [1, 1.5],
            ],
            spin: 0.8,
            softParticles: true,
            renderOrder: 1,
        });
        layer('Shard snow', {
            ...thrown,
            rate: 130,
            shape: sweep(),
            texture: kit.base('spark'),
            life: [0.4, 1],
            speed: [3, 13],
            ease: 0.05,
            size: [0.03, 0.08],
            color: ['#ffffff', '#8fdcff'],
            gain: 2.2,
            gravity: 1.2,
            renderOrder: 3,
        });
        layer('Frost trail', {
            texture: kit.texture('frost'),
            life: [2, 2.8],
            size: [2.8, 4.2],
            rate: 5,
            duration: FLIGHT,
            y: -1.08,
            worldSpace: true,
            opacity: 0.32,
            blendMode: Constants.ALPHA_COMBINE,
            renderMode: RenderMode.HorizontalBillBoard,
            alpha: IN_OUT,
        });
        layer('Snow', {
            texture: kit.base('spark'),
            life: [0.6, 1.4],
            size: [0.03, 0.08],
            rate: 60,
            duration: FLIGHT,
            worldSpace: true,
            shape: new SphereEmitter({radius: 0.8}),
            speed: [0.4, 2.2],
            color: ['#ffffff', '#9fe2ff'],
            gain: 2,
            gravity: 1.6,
            renderOrder: 4,
        });
    });

    const nova = kit.effect('Ice nova', (layer) => {
        layer('Frost', {
            texture: kit.texture('frost'),
            life: 3,
            size: 9,
            y: 0.025,
            opacity: 1,
            blendMode: Constants.ALPHA_COMBINE,
            renderMode: RenderMode.HorizontalBillBoard,
            erosion: {mask: kit.texture('spread'), softness: 0.12, edgeWidth: 0.16, edgeColor: [0.3, 1.1, 1.8]},
            alpha: [
                [0, 0.2],
                [0.1, 1],
                [0.6, 1],
                [1, 0],
            ],
        });
        layer('Ground light', {
            texture: kit.base('glow'),
            life: 1.1,
            size: 11,
            y: 0.05,
            color: '#2c9be0',
            opacity: 0.7,
            renderMode: RenderMode.HorizontalBillBoard,
            alpha: [
                [0, 1],
                [1, 0],
            ],
            renderOrder: 1,
        });
        layer('Flash', {
            depthTest: false,
            texture: kit.base('glow'),
            life: 0.18,
            size: 5,
            y: 1,
            color: '#9fdcff',
            gain: 1.4,
            alpha: [
                [0, 1],
                [1, 0],
            ],
            renderOrder: 6,
        });
        layer('Dome', {
            texture: ice,
            life: 0.62,
            size: 3.5,
            color: '#7fcdf2',
            opacity: 0.75,
            gain: 1.5,
            mapUV: {tiling: [3, 1]},
            renderMode: RenderMode.Mesh,
            ...dome(),
            lighting: 'unlit',
            rim: {power: 1.5, strength: 0.93, mode: 'fade'},
            grow: [
                [0, 0.15],
                [0.3, 0.82],
                [1, 1],
            ],
            alpha: [
                [0, 1],
                [0.35, 0.9],
                [1, 0],
            ],
            renderOrder: 5,
        });
        layer('Shockwave', {
            texture: kit.base('ring'),
            life: 0.45,
            size: 10,
            y: 0.08,
            color: '#7fd6ff',
            gain: 1.5,
            renderMode: RenderMode.HorizontalBillBoard,
            grow: [
                [0, 0.1],
                [0.4, 0.8],
                [1, 1],
            ],
            alpha: [
                [0, 1],
                [1, 0],
            ],
            renderOrder: 1,
        });
        layer('Burst shards', {
            texture: ice,
            life: [0.35, 0.65],
            size: [0.6, 1.5],
            count: 54,
            y: 0.7,
            up: true,
            shape: new HemisphereEmitter({radius: 0.6}),
            speed: [6, 14],
            ease: 0.12,
            gradientMap: {ramp: cold, channel: 'r', bind: {offset: 'custom1.x'}},
            gain: 1.15,
            lighting: 'unlit',
            blendMode: Constants.ALPHA_COMBINE,
            renderMode: RenderMode.Mesh,
            ...shard,
            alignToDirection: true,
            rim: {color: [0.35, 1.2, 1.9], power: 2, strength: 0.9},
            renderOrder: 4,
        }).addBehavior(new CustomData({custom1: {x: new ConstantValue(-0.06)}}));
        trailing(
            layer('Burst trails', {
                texture: kit.kenney('ribbon'),
                life: [0.35, 0.6],
                size: [0.35, 0.65],
                count: 30,
                y: 0.7,
                up: true,
                worldSpace: true,
                shape: new HemisphereEmitter({radius: 0.6}),
                speed: [7, 15],
                ease: 0.12,
                color: '#7fd8ff',
                gain: 1.6,
                renderMode: RenderMode.Trail,
                rendererEmitterSettings: {startLength: new ConstantValue(20)},
                renderOrder: 3,
            })
        );
        // Spikes round the middle, leaning out: a cone's particles, their +y up, thrown nowhere.
        for (const [name, count, radius, height, lean] of [
            ['Inner spikes', 7, 0.55, [1.7, 2.6], 0.28],
            ['Outer spikes', 12, 1.6, [1, 1.9], 0.55],
        ] as const) {
            for (let i = 0; i < count; i++) {
                const angle = ((i + (i % 3) * 0.17) / count) * Math.PI * 2;
                const one = layer(`${name} ${i + 1}`, {
                    texture: ice,
                    delay: radius * 0.05,
                    life: 1.9 + (i % 4) * 0.1,
                    startSize: new IntervalValue(height[0], height[1]),
                    color: '#b8e9ff',
                    opacity: 0.95,
                    gain: 2.4,
                    alpha: [
                        [0, 1],
                        [0.75, 1],
                        [1, 0],
                    ],
                    blendMode: Constants.ALPHA_COMBINE,
                    renderMode: RenderMode.Mesh,
                    renderAlignment: 'local',
                    ...spike(0.15),
                    depthWrite: true,
                    rim: {color: [0.25, 0.7, 1], power: 1.8, strength: 0.9},
                    grow: [
                        [0, 0],
                        [0.045, 1.12],
                        [0.08, 1],
                        [0.85, 1],
                        [1, 0.7],
                    ],
                    renderOrder: 3,
                });
                const far = radius * (0.85 + ((i * 0.618) % 1) * 0.35);
                one.emitter.position.set(Math.cos(angle) * far, -0.05, Math.sin(angle) * far);
                // Leaning away from the middle: turned about the axis square to the way out.
                one.emitter.rotationQuaternion = Quaternion.RotationAxis(
                    new BVector3(Math.sin(angle), 0, -Math.cos(angle)),
                    lean
                );
            }
        }
        layer('Mist', {
            texture: kit.texture('smoke'),
            ...spellSheet('smoke'),
            life: [1.2, 2.2],
            size: [1.8, 3.2],
            count: 20,
            y: 0.4,
            up: true,
            shape: new ConeEmitter({radius: 0.9, angle: 1.4, thickness: 0.5}),
            speed: [3, 8],
            ease: 0.03,
            color: ['#b8e2f5', '#6fa9cc'],
            opacity: 0.17,
            alpha: IN_OUT,
            blendMode: Constants.ALPHA_COMBINE,
            frames: [0, 24],
            grow: [
                [0, 0.5],
                [1, 1.4],
            ],
            spin: 0.4,
            softParticles: true,
            softFarFade: 0.8,
            renderOrder: 2,
        });
        layer('Chips', {
            texture: null,
            life: [0.7, 1.3],
            size: [0.05, 0.16],
            count: 36,
            y: 0.6,
            up: true,
            shape: new ConeEmitter({radius: 0.6, angle: 1}),
            speed: [3, 9],
            gravity: 13,
            color: ['#d8f4ff', '#6cbce6'],
            blendMode: Constants.ALPHA_DISABLE,
            transparent: false,
            renderMode: RenderMode.Mesh,
            ...crystal(0.35),
            startRotation: new RandomQuatGenerator(),
            rim: {color: [0.3, 0.8, 1], power: 1.5, strength: 1},
        });
        layer('Glitter', {
            texture: kit.base('glint'),
            delay: 0.1,
            life: [0.3, 0.7],
            size: [0.15, 0.4],
            rate: 34,
            duration: 1.5,
            y: 0.1,
            shape: new SphereEmitter({radius: 2.4}),
            color: ['#ffffff', '#a5e4ff'],
            gain: 2,
            alpha: IN_OUT,
            renderOrder: 5,
        });
    });

    const HEIGHT = 1.1;
    return {
        cast(timeline: Timeline, aim?: BVector3) {
            const hero = arena.hero.root.position;
            const to = aim ? new BVector3(aim.x, HEIGHT, aim.z) : new BVector3(3.1, HEIGHT, -0.4);
            const way = aim ? new BVector3(aim.x - hero.x, 0, aim.z - hero.z).normalize() : BVector3.Right();
            const from = hero.add(way.scale(0.9)).addInPlaceFromFloats(0, HEIGHT, 0);
            timeline.at(0.3, () => {
                const play = kit.play(orb, {position: from});
                let spat = 0;
                timeline.during(0.3, FLIGHT, (t) => {
                    if (t >= 1) return;
                    // Thrown fast, it slows and hangs over the crowd.
                    BVector3.LerpToRef(from, to, 1 - (1 - t) ** 1.9, play.root.position);
                    arena.carried.flash(play.root.position, '#58baff', 1.5, 0.15);
                    if (t > spat) {
                        spat += 0.14;
                        arena.hitAround(play.root.position, 4, 0.22);
                    }
                });
            });
            timeline.at(0.3 + FLIGHT, () => {
                const ground = new BVector3(to.x, 0, to.z);
                kit.play(nova, {position: ground});
                arena.struck.flash(to.add(new BVector3(0, 0.8, 0)), '#6cc8ff', 4.4, 0.4);
                arena.shake(0.13);
                arena.hitAround(ground, 5, 1);
            });
        },
    };
}
