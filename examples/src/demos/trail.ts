import {Constants} from '@babylonjs/core/Engines/constants';
import {Color3, Color4} from '@babylonjs/core/Maths/math.color';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import type {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import type {Scene} from '@babylonjs/core/scene';
import {
    ApplyCollision,
    ApplyForce,
    ColorOverLength,
    ColorOverLife,
    ConeEmitter,
    ConstantColor,
    ConstantValue,
    FrameOverLife,
    Gradient,
    IntervalValue,
    ParticleSystem,
    type ParticleSystemParameters,
    RandomColor,
    RandomQuatGenerator,
    RenderMode,
    SizeOverLife,
    WidthOverLength,
} from 'babylon.quarks';
import {curve, fade} from '../shared/curves';
import {crystal} from '../shared/geometry';
import {addCaption} from '../shared/labels';
import {addGround} from '../shared/stage';
import {baseTexture, kenneyTexture, sheetOf} from '../shared/textures';
import {every, replay} from '../shared/timing';
import {showTopics} from '../shared/topics';
import type {DemoContext, DemoRun} from '../types';

type Add = DemoContext['add'];

/**
 * Trails, one topic at a time (picked in the panel).
 *
 * - Trail render mode: sparks thrown up in bursts, each of them a trail and nothing else: white-hot
 *   at its head and cooling to red down its length (`ColorOverLength`), thinning toward its tail
 *   (`WidthOverLength`). They fall under a force and bounce on the floor, a collision plane in the
 *   emitter's space (`ApplyCollision` with `planes`), losing some of their speed and life at every
 *   bounce.
 * - Particles with trails: systems that draw their particles and a trail behind each (`trails`,
 *   Unity's Trails module), labelled in the scene. Sparks whose trails outlast them; spinning
 *   shards of crystal, a mesh, with a trail in the colour of each; and stars of which half have one.
 */
export function init({scene, camera, add, controls}: DemoContext): DemoRun {
    camera.setPosition(new BVector3(0, 4, 13));
    camera.setTarget(new BVector3(0, 1.6, 0));
    addGround(scene);

    let tick = (_delta: number): void => {};
    showTopics(scene, controls, [
        {
            name: 'Trail render mode',
            build(group) {
                const systems = buildBursts(scene, group, add);
                tick = every(3.2, () => replay(systems));
            },
        },
        {name: 'Particles with trails', build: (group) => buildFountains(scene, group, add)},
    ]);
    return {update: (delta) => tick(delta)};
}

/** The bursts of sparks that are trails, and the glow and flash they come out of. */
function buildBursts(scene: Scene, group: TransformNode, add: Add): ParticleSystem[] {
    const sparks = new ParticleSystem({
        scene,
        duration: 2,
        looping: false,
        startLife: new IntervalValue(2.2, 3),
        startSpeed: new IntervalValue(7, 11),
        startSize: new IntervalValue(0.2, 0.3),
        startColor: new RandomColor(new Color4(1, 0.95, 0.8, 1), new Color4(1, 0.8, 0.45, 1)),
        worldSpace: true,
        emissionOverTime: new ConstantValue(0),
        emissionBursts: [
            {time: 0, count: new ConstantValue(55), cycle: 1, interval: 0, probability: 1},
            {time: 0.35, count: new ConstantValue(35), cycle: 1, interval: 0, probability: 1},
        ],
        shape: new ConeEmitter({radius: 0.15, angle: 0.55}),
        renderMode: RenderMode.Trail,
        rendererEmitterSettings: {startLength: new ConstantValue(24)},
        // Soft edges and a bright line down the middle.
        texture: kenneyTexture(scene, 'ribbon'),
        transparent: true,
        blendMode: Constants.ALPHA_ADD,
    });
    sparks.emitter.name = 'Sparks';
    sparks.addBehavior(
        new ColorOverLength(
            new Gradient(
                [
                    [new Color3(1, 1, 1), 0],
                    [new Color3(1, 0.6, 0.15), 0.35],
                    [new Color3(0.8, 0.12, 0.02), 1],
                ],
                [
                    [1, 0],
                    [0, 1],
                ]
            )
        )
    );
    sparks.addBehavior(
        new WidthOverLength(
            curve([
                [0, 1],
                [1, 0.2],
            ])
        )
    );
    sparks.addBehavior(new ColorOverLife(fade(0, 0.75)));
    sparks.addBehavior(
        new SizeOverLife(
            curve([
                [0, 1],
                [1, 0.4],
            ])
        )
    );
    sparks.addBehavior(new ApplyForce(new BVector3(0, -1, 0), new ConstantValue(14)));
    // The floor as a plane in the emitter's space: the emitter is turned so its +z is up, so the
    // plane's normal is +z and it passes through the emitter, which stands on the ground.
    sparks.addBehavior(
        new ApplyCollision(undefined, 0.55, {
            planes: [{position: {x: 0, y: 0, z: 0}, normal: {x: 0, y: 0, z: 1}}],
            dampen: 0.15,
            lifetimeLoss: 0.1,
        })
    );
    sparks.emitter.rotation.x = -Math.PI / 2;
    sparks.emitter.position.y = 0.05;
    sparks.emitter.parent = group;
    add(sparks);

    // A glow on the floor where they burst from.
    const glow = new ParticleSystem({
        scene,
        duration: 2,
        looping: false,
        startLife: new ConstantValue(0.6),
        startSpeed: new ConstantValue(0),
        startSize: new ConstantValue(3),
        startColor: new ConstantColor(new Color4(1, 0.6, 0.25, 0.7)),
        emissionOverTime: new ConstantValue(0),
        emissionBursts: [
            {time: 0, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1},
            {time: 0.35, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1},
        ],
        shape: new ConeEmitter({radius: 0.01, angle: 0}),
        texture: baseTexture(scene, 'glow'),
        transparent: true,
        blendMode: Constants.ALPHA_ADD,
        renderMode: RenderMode.HorizontalBillBoard,
    });
    glow.emitter.name = 'Floor glow';
    glow.addBehavior(new ColorOverLife(fade(0.05, 0.3)));
    glow.emitter.position.y = 0.04;
    glow.emitter.parent = group;
    add(glow);

    // The flash they burst out of.
    const flash = new ParticleSystem({
        scene,
        duration: 2,
        looping: false,
        startLife: new ConstantValue(0.3),
        startSpeed: new ConstantValue(0),
        startSize: new IntervalValue(2.4, 2.8),
        startRotation: new IntervalValue(0, Math.PI * 2),
        startColor: new ConstantColor(new Color4(1, 0.85, 0.55, 1)),
        emissionOverTime: new ConstantValue(0),
        emissionBursts: [
            {time: 0, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1},
            {time: 0.35, count: new ConstantValue(1), cycle: 1, interval: 0, probability: 1},
        ],
        shape: new ConeEmitter({radius: 0.01, angle: 0}),
        texture: baseTexture(scene, 'flash'),
        ...sheetOf('flash'),
        transparent: true,
        blendMode: Constants.ALPHA_ADD,
    });
    flash.emitter.name = 'Flash';
    flash.addBehavior(
        new FrameOverLife(
            curve([
                [0, 0],
                [1, 5.99],
            ])
        )
    );
    flash.emitter.position.y = 0.5;
    flash.emitter.parent = group;
    add(flash);

    return [sparks, glow, flash];
}

/** Three fountains whose particles are drawn and have a trail behind each. */
function buildFountains(scene: Scene, group: TransformNode, add: Add): void {
    const white = new Color3(1, 1, 1);
    const fading = new Gradient(
        [
            [white, 0],
            [white, 1],
        ],
        [
            [1, 0],
            [0, 1],
        ]
    );
    const kinds: {title: string; code: string; parameters: Omit<ParticleSystemParameters, 'scene'>}[] = [
        {
            title: 'Sparks',
            code: 'trails: {lifetime: 0.25, dieWithParticles: false}',
            parameters: {
                startSize: new IntervalValue(0.3, 0.45),
                startColor: new RandomColor(new Color4(1, 0.9, 0.6, 1), new Color4(1, 0.65, 0.3, 1)),
                texture: baseTexture(scene, 'glint'),
                blendMode: Constants.ALPHA_ADD,
                trails: {
                    lifetime: new ConstantValue(0.25),
                    minVertexDistance: 0.05,
                    dieWithParticles: false,
                    texture: kenneyTexture(scene, 'ribbon'),
                    widthOverTrail: curve([
                        [0, 0.5],
                        [1, 0],
                    ]),
                    colorOverTrail: new Gradient(
                        [
                            [new Color3(1, 1, 1), 0],
                            [new Color3(1, 0.4, 0.1), 1],
                        ],
                        [
                            [1, 0],
                            [0, 1],
                        ]
                    ),
                },
            },
        },
        {
            title: 'Meshes',
            code: 'renderMode: Mesh, trails: {lifetime: 0.4}',
            parameters: {
                renderMode: RenderMode.Mesh,
                ...crystal(),
                startRotation: new RandomQuatGenerator(),
                startSize: new IntervalValue(0.5, 0.8),
                startColor: new RandomColor(new Color4(0.35, 0.8, 1, 1), new Color4(0.6, 0.45, 1, 1)),
                texture: null,
                blendMode: Constants.ALPHA_COMBINE,
                transparent: false,
                trails: {
                    lifetime: new ConstantValue(0.4),
                    minVertexDistance: 0.05,
                    texture: kenneyTexture(scene, 'ribbon'),
                    widthOverTrail: curve([
                        [0, 0.4],
                        [1, 0.1],
                    ]),
                    colorOverTrail: fading,
                },
            },
        },
        {
            title: 'Half of them',
            code: 'trails: {ratio: 0.5}',
            parameters: {
                startSize: new IntervalValue(0.35, 0.5),
                startRotation: new IntervalValue(0, Math.PI * 2),
                startColor: new RandomColor(new Color4(1, 0.5, 0.8, 1), new Color4(0.6, 1, 0.6, 1)),
                texture: baseTexture(scene, 'spark'),
                blendMode: Constants.ALPHA_ADD,
                trails: {
                    ratio: 0.5,
                    lifetime: new ConstantValue(0.5),
                    minVertexDistance: 0.05,
                    texture: kenneyTexture(scene, 'ribbon'),
                    widthOverTrail: new ConstantValue(0.3),
                    colorOverTrail: fading,
                },
            },
        },
    ];
    kinds.forEach(({title, code, parameters}, index) => {
        const x = (index - 1) * 4.6;
        const system = new ParticleSystem({
            scene,
            duration: 2,
            looping: true,
            prewarm: true,
            worldSpace: true,
            startLife: new IntervalValue(1.2, 1.6),
            startSpeed: new IntervalValue(4.5, 6),
            emissionOverTime: new ConstantValue(14),
            shape: new ConeEmitter({radius: 0.1, angle: 0.4}),
            transparent: true,
            ...parameters,
        });
        system.emitter.name = title;
        system.emitter.parent = group;
        system.emitter.position.set(x, 0.05, 0);
        system.emitter.rotation.x = -Math.PI / 2; // cones emit along +z; aim them up
        system.addBehavior(new ApplyForce(new BVector3(0, -1, 0), new ConstantValue(6.5)));
        system.addBehavior(new ColorOverLife(fade(0.03, 0.75)));
        add(system);
        addCaption(scene, group, x, title, code, 4.6);
    });
}
