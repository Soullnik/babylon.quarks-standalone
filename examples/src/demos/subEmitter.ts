import {Constants} from '@babylonjs/core/Engines/constants';
import {Color3, Color4} from '@babylonjs/core/Maths/math.color';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {
    ApplyForce,
    ColorOverLife,
    ConeEmitter,
    ConstantColor,
    ConstantValue,
    EmitSubParticleSystem,
    Gradient,
    IntervalValue,
    LimitSpeedOverLife,
    type ParticleEmitter,
    ParticleSystem,
    type ParticleSystemParameters,
    PointEmitter,
    RandomColor,
    RenderMode,
    SizeOverLife,
    SphereEmitter,
    SubParticleEmitMode,
    WidthOverLength,
} from 'babylon.quarks';
import {curve, fade} from '../shared/curves';
import {addGround} from '../shared/stage';
import {baseTexture, kenneySheet, kenneyTexture} from '../shared/textures';
import type {DemoContext} from '../types';

/**
 * Fireworks, built from sub emitters (`EmitSubParticleSystem`), each a system of its own that
 * only its parent drives (`onlyUsedByOther`):
 *
 * - Birth: while a rocket flies it sheds a stream of sparks, the spark system's rate running for
 *   each rocket as long as it lives.
 * - Birth, carried: a glow rides on each rocket's head, a local-space system whose particles live
 *   in the rocket's frame, and goes out the moment the rocket bursts (`dieWithParent`) rather
 *   than hanging in the sky for the rest of its particles' life.
 * - Death: where a rocket dies a shell bursts, sparks thrown out round it, in the rocket's colour
 *   (`inherit: ['color']`), and a flash.
 * - Death with a probability: about a third of the shell's sparks crackle as they burn out
 *   (`emitProbability` 0.35), a little white pop each.
 */
export function init({scene, camera, add}: DemoContext) {
    camera.setPosition(new BVector3(0, 5, 18));
    camera.setTarget(new BVector3(0, 8, 0));
    addGround(scene);
    const spark = baseTexture(scene, 'spark');
    const ribbon = kenneyTexture(scene, 'ribbon');
    const stars = kenneyTexture(scene, 'stars');
    const glint = baseTexture(scene, 'glint');

    const system = (name: string, parameters: Partial<ParticleSystemParameters>) => {
        const ps = new ParticleSystem({
            scene,
            duration: 1,
            looping: false,
            worldSpace: true,
            transparent: true,
            blendMode: Constants.ALPHA_ADD,
            emissionOverTime: new ConstantValue(0),
            ...parameters,
        } as ParticleSystemParameters);
        ps.emitter.name = name;
        add(ps);
        return ps;
    };
    const burst = (count: number) => [
        {time: 0, count: new ConstantValue(count), cycle: 1, interval: 0, probability: 1},
    ];

    // The rockets: shot up at a slant, slowing under gravity, each its own colour.
    const rockets = system('Rockets', {
        duration: 3,
        looping: true,
        prewarm: true,
        startLife: new IntervalValue(1.1, 1.4),
        startSpeed: new IntervalValue(10, 12),
        startSize: new ConstantValue(0.16),
        startColor: new RandomColor(new Color4(1, 0.35, 0.2, 1), new Color4(0.35, 0.75, 1, 1)),
        emissionOverTime: new ConstantValue(2.6),
        shape: new ConeEmitter({radius: 3, angle: 0.22}),
        texture: spark,
    });
    rockets.addBehavior(new ApplyForce(new BVector3(0, -1, 0), new ConstantValue(5)));
    rockets.emitter.rotation.x = -Math.PI / 2;

    // Birth: the stream of sparks a rocket sheds while it flies, falling behind it.
    const trail = system('Rocket sparks', {
        duration: 1,
        looping: true,
        onlyUsedByOther: true,
        startLife: new IntervalValue(0.3, 0.6),
        startSpeed: new IntervalValue(0.2, 0.8),
        startSize: new IntervalValue(0.08, 0.14),
        startColor: new ConstantColor(new Color4(1, 0.8, 0.5, 1)),
        emissionOverTime: new ConstantValue(60),
        shape: new SphereEmitter({radius: 0.05}),
        texture: spark,
    });
    trail.addBehavior(new ApplyForce(new BVector3(0, -1, 0), new ConstantValue(3)));
    trail.addBehavior(new ColorOverLife(fade(0, 0.3)));

    // Birth, carried: a flickering glow on the rocket's head, moving with it.
    const glow = system('Rocket glow', {
        looping: true,
        worldSpace: false,
        onlyUsedByOther: true,
        startLife: new IntervalValue(0.3, 0.5),
        startSize: new IntervalValue(0.5, 0.8),
        startRotation: new IntervalValue(0, Math.PI * 2),
        startColor: new ConstantColor(new Color4(1, 0.85, 0.65, 0.8)),
        emissionOverTime: new ConstantValue(24),
        shape: new PointEmitter(),
        texture: glint,
    });
    glow.addBehavior(new ColorOverLife(fade(0.2, 0.4)));

    // Death: the shell bursting, its sparks in the rocket's colour, eased out, falling.
    const shell = system('Shell', {
        duration: 0.2,
        onlyUsedByOther: true,
        startLife: new IntervalValue(1.2, 1.7),
        startSpeed: new IntervalValue(6, 8),
        startSize: new IntervalValue(0.12, 0.2),
        startColor: new ConstantColor(new Color4(1, 1, 1, 1)),
        emissionBursts: burst(150),
        shape: new SphereEmitter({radius: 0.1}),
        // Each spark trails light behind it, narrowing to its tail.
        texture: ribbon,
        renderMode: RenderMode.Trail,
        rendererEmitterSettings: {startLength: new ConstantValue(26), followLocalOrigin: false},
    });
    shell.addBehavior(
        new WidthOverLength(
            curve([
                [0, 0],
                [1, 1],
            ])
        )
    );
    shell.addBehavior(
        new LimitSpeedOverLife(
            curve([
                [0, 8],
                [0.3, 2.5],
                [1, 0.5],
            ]),
            1
        )
    );
    shell.addBehavior(new ApplyForce(new BVector3(0, -1, 0), new ConstantValue(2)));
    shell.addBehavior(
        new ColorOverLife(
            new Gradient(
                [
                    [new Color3(1, 1, 1), 0],
                    [new Color3(1, 1, 1), 0.5],
                    [new Color3(0.8, 0.4, 0.3), 1],
                ],
                [
                    [1, 0],
                    [1, 0.6],
                    [0, 1],
                ]
            )
        )
    );
    const flash = system('Flash', {
        duration: 0.2,
        onlyUsedByOther: true,
        startLife: new ConstantValue(0.35),
        startSize: new ConstantValue(6),
        startRotation: new IntervalValue(0, Math.PI * 2),
        startColor: new ConstantColor(new Color4(1, 0.92, 0.75, 1)),
        emissionBursts: burst(1),
        shape: new PointEmitter(),
        // A flare: a hot point with a halo and thin rays.
        texture: stars,
        ...kenneySheet('stars'),
        startTileIndex: new ConstantValue(3),
    });
    flash.addBehavior(
        new SizeOverLife(
            curve([
                [0, 0.3],
                [0.2, 1],
                [1, 0.6],
            ])
        )
    );
    flash.addBehavior(new ColorOverLife(fade(0, 0.2)));

    // Death, sometimes: a shell spark crackling as it burns out.
    const crackle = system('Crackle', {
        duration: 0.2,
        onlyUsedByOther: true,
        startLife: new IntervalValue(0.12, 0.2),
        startSize: new IntervalValue(0.25, 0.45),
        startRotation: new IntervalValue(0, Math.PI),
        startColor: new ConstantColor(new Color4(1, 1, 1, 1)),
        emissionBursts: burst(1),
        shape: new PointEmitter(),
        texture: glint,
    });
    crackle.addBehavior(new ColorOverLife(fade(0, 0.3)));

    const sub = (parent: ParticleSystem, target: ParticleSystem, mode: SubParticleEmitMode, probability = 1) =>
        parent.addBehavior(
            new EmitSubParticleSystem(parent, false, target.emitter as ParticleEmitter, mode, probability, ['color'])
        );
    sub(rockets, trail, SubParticleEmitMode.Birth);
    rockets.addBehavior(
        new EmitSubParticleSystem(
            rockets,
            false,
            glow.emitter as ParticleEmitter,
            SubParticleEmitMode.Birth,
            1,
            ['color'],
            true
        )
    );
    sub(rockets, shell, SubParticleEmitMode.Death);
    sub(rockets, flash, SubParticleEmitMode.Death);
    sub(shell, crackle, SubParticleEmitMode.Death, 0.35);
}
