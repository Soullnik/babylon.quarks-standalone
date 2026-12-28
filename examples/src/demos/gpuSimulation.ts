import {Constants} from '@babylonjs/core/Engines/constants';
import {Color3, Color4} from '@babylonjs/core/Maths/math.color';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {
    CircleEmitter,
    ColorOverLife,
    ConstantColor,
    ConstantValue,
    Gradient,
    IntervalValue,
    LimitSpeedOverLife,
    ParticleSystem,
    type ParticleSystemParameters,
    PointEmitter,
    RandomBetweenCurves,
    RandomColor,
    RandomColorBetweenGradient,
    SizeOverLife,
    SphereEmitter,
    TurbulenceField,
    VelocityOverLife,
} from 'babylon.quarks';
import {curve, fade} from '../shared/curves';
import {addStatus} from '../shared/labels';
import {baseTexture, kenneySheet, kenneyTexture} from '../shared/textures';
import type {DemoContext, DemoRun} from '../types';

/** Stars in the arms and the disk when the CPU simulates them: what the effect is authored with. */
const CPU_STARS = 6000;
/** And on the GPU: the count it starts with, and those the panel offers. */
const GPU_STARS = 300_000;
const GPU_CHOICES = [100_000, GPU_STARS, 1_000_000];

/** The longest a particle takes from the core to the rim, seconds, and the least. */
const LIFE = 9;
const SHORTEST_LIFE = 7.5;

const number = (count: number) => count.toLocaleString('en-US');

/** Colours by the way to the rim, faded in at the core and out at the rim. */
function hues(...colors: readonly [string, string, string, string, string]): Gradient {
    const at = [0, 0.12, 0.28, 0.48, 0.75];
    return new Gradient(
        colors.map((hex, i) => [Color3.FromHexString(hex), at[i]]),
        [
            [0, 0],
            [0.35, 0.03],
            [0.6, 0.3],
            [0.85, 0.65],
            [0, 1],
        ]
    );
}

/** A number over the life between two curves, a particle's own share of the way from one to the other. */
const between = (low: readonly (readonly [number, number])[], high: readonly (readonly [number, number])[]) =>
    new RandomBetweenCurves(curve(low), curve(high));

/**
 * A spiral galaxy of 300,000 stars, simulated in compute shaders (`simulationTarget: 'gpu'`).
 *
 * Its arms are two streams. The stars are born at two points beside the core (a `CircleEmitter`
 * with a `spread` of half the circle) and carried outward and round it by `VelocityOverLife`
 * (radial and orbital), fast near the core and slow at the rim, which winds each stream into a
 * spiral; a `TurbulenceField` breaks the spirals up into filaments. How far out a star is, is how
 * old it is, so the colour over life is the colour of the galaxy from its core to its rim. Between
 * the arms lies a disk of stars born all round. Clouds of gas, dark lanes of dust and a few bright
 * stars run with the same stream.
 *
 * Compute shaders take WebGPU (`?engine=webgpu`). Elsewhere the same systems run on the CPU, which
 * `activeSimulationTarget` tells, and the galaxy makes do with 6,000 stars, drawn larger. The effect
 * is written for that count, and `emissionMultiplier` raises it on the GPU.
 */
export function init({scene, camera, add, controls}: DemoContext): DemoRun {
    camera.setPosition(new BVector3(0, 7.6, 10.4));
    camera.setTarget(new BVector3(0, -0.4, 0));
    scene.clearColor = new Color4(0.012, 0.012, 0.035, 1);
    const glow = baseTexture(scene, 'glow');
    const spark = baseTexture(scene, 'spark');

    // The galaxy leans a little, and turns about its own axis.
    const sky = new TransformNode('sky', scene);
    sky.rotation.z = 0.2;
    const galaxy = new TransformNode('galaxy', scene);
    galaxy.parent = sky;

    const system = (name: string, parameters: Partial<ParticleSystemParameters>) => {
        const ps = new ParticleSystem({
            scene,
            duration: LIFE,
            looping: true,
            startColor: new ConstantColor(new Color4(1, 1, 1, 1)),
            transparent: true,
            blendMode: Constants.ALPHA_ADD,
            ...parameters,
        });
        ps.emitter.name = name;
        ps.emitter.parent = galaxy;
        ps.emitter.rotation.x = -Math.PI / 2; // the circle lies in the emitter's XY plane; lay it flat
        add(ps);
        return ps;
    };

    const warm = hues('#fff4d8', '#ffc476', '#ff5f8f', '#b84bff', '#4d6bff');
    const cold = hues('#fff8ea', '#ffdca8', '#ff9ad0', '#7a86ff', '#4cc8ff');

    const streams: ParticleSystem[] = [];
    /**
     * A system of `count` particles at a time carried out from the core; `loose` is how far their
     * orbital speeds differ, which makes the arms wide.
     */
    const stream = (name: string, count: number, loose: number, parameters: Partial<ParticleSystemParameters>) => {
        const ps = system(name, {
            simulationTarget: 'gpu',
            prewarm: true,
            startLife: new IntervalValue(SHORTEST_LIFE, LIFE),
            startSpeed: new ConstantValue(0),
            emissionOverTime: new ConstantValue((count * 2) / (SHORTEST_LIFE + LIFE)),
            shape: new CircleEmitter({radius: 0.5, thickness: 0.8, spread: 1 / 2}),
            ...parameters,
        });
        const orbital = between(
            [
                [0, 2.2 - loose],
                [0.25, 0.9 - loose * 0.4],
                [1, 0.2 - loose * 0.1],
            ],
            [
                [0, 2.2 + loose],
                [0.25, 0.9 + loose * 0.4],
                [1, 0.2 + loose * 0.1],
            ]
        );
        const radial = between(
            [
                [0, 0.6],
                [1, 0.75],
            ],
            [
                [0, 0.95],
                [1, 1.35],
            ]
        );
        const none = new ConstantValue(0);
        ps.addBehavior(new VelocityOverLife(none, none, none, none, none, orbital, 'local', radial));
        // One field for every stream, so gas, dust and stars bend alike; the limit keeps its push a drift.
        const cell = {x: 1.15, y: 1.15, z: 1.15};
        const drift = {x: 0.05, y: 0.05, z: 0.05};
        ps.addBehavior(new TurbulenceField(cell, 2, {x: 1.8, y: 1.8, z: 0.9}, drift, 1));
        ps.addBehavior(new LimitSpeedOverLife(new ConstantValue(0.18), 0.08));
        streams.push(ps);
        return ps;
    };

    const starField = (name: string, count: number, loose: number, parameters: Partial<ParticleSystemParameters>) => {
        const size = new IntervalValue(0, 0);
        const ps = stream(name, count, loose, {startSize: size, texture: spark, renderOrder: 2, ...parameters});
        ps.addBehavior(new ColorOverLife(new RandomColorBetweenGradient(warm, cold)));
        ps.addBehavior(
            new SizeOverLife(
                curve([
                    [0, 0.45],
                    [0.35, 0.95],
                    [0.75, 1.2],
                    [1, 0.4],
                ])
            )
        );
        return {ps, size};
    };
    const arms = starField('Arms', (CPU_STARS * 2) / 3, 0.12, {});
    const disk = starField('Disk', CPU_STARS / 3, 0.3, {
        startColor: new ConstantColor(new Color4(0.7, 0.7, 1, 0.7)),
        shape: new CircleEmitter({radius: 0.6}),
    });

    const gas = stream('Gas', 340, 0.16, {
        startSize: new IntervalValue(1.1, 2.4),
        startRotation: new IntervalValue(0, Math.PI * 2),
        startColor: new ConstantColor(new Color4(1, 1, 1, 0.09)),
        texture: kenneyTexture(scene, 'puffs'),
        ...kenneySheet('puffs'),
        startTileIndex: new IntervalValue(0, 25),
        renderOrder: 1,
    });
    gas.addBehavior(new ColorOverLife(new RandomColorBetweenGradient(warm, cold)));
    gas.addBehavior(
        new SizeOverLife(
            curve([
                [0, 0.35],
                [1, 1.6],
            ])
        )
    );

    // Dust along the inner edge of the arms: dark, drawn over their stars.
    const dust = stream('Dust lanes', 700, 0.12, {
        startSize: new IntervalValue(0.4, 1.1),
        startColor: new RandomColor(new Color4(0.03, 0.005, 0.05, 0.32), new Color4(0.09, 0.015, 0.05, 0.16)),
        texture: glow,
        blendMode: Constants.ALPHA_COMBINE,
        renderOrder: 3,
    });
    dust.emitter.rotate(new BVector3(0, 0, 1), 0.5);
    dust.addBehavior(new ColorOverLife(fade(0.15, 0.5)));
    dust.addBehavior(
        new SizeOverLife(
            curve([
                [0, 0.3],
                [1, 1.5],
            ])
        )
    );

    const bright = stream('Bright stars', 300, 0.2, {
        startSize: new IntervalValue(0.12, 0.42),
        texture: baseTexture(scene, 'glint'),
        renderOrder: 4,
    });
    bright.addBehavior(new ColorOverLife(new RandomColorBetweenGradient(warm, cold)));

    // What stands still: the light of the core, the glow round the galaxy and the stars far behind it.
    const standing = (name: string, count: number, parameters: Partial<ParticleSystemParameters>) =>
        system(name, {
            looping: false,
            startLife: new ConstantValue(1e6),
            startSpeed: new ConstantValue(0),
            emissionOverTime: new ConstantValue(0),
            emissionBursts: [{time: 0, count: new ConstantValue(count), cycle: 1, interval: 0, probability: 1}],
            shape: new PointEmitter(),
            texture: glow,
            ...parameters,
        });
    standing('Glow', 1, {
        startSize: new ConstantValue(13),
        startColor: new ConstantColor(new Color4(0.42, 0.3, 0.95, 0.22)),
        renderOrder: 0,
    });
    standing('Core', 1, {
        startSize: new ConstantValue(3.6),
        startColor: new ConstantColor(new Color4(1, 0.72, 0.42, 0.95)),
        renderOrder: 5,
    });
    standing('Far stars', 700, {
        startSize: new IntervalValue(0.1, 0.45),
        startColor: new RandomColor(new Color4(0.7, 0.8, 1, 0.75), new Color4(1, 0.75, 0.6, 0.2)),
        shape: new SphereEmitter({radius: 60, thickness: 0.2}),
        texture: spark,
        renderOrder: 0,
    }).emitter.parent = sky;

    const caption = new TransformNode('caption', scene);
    const title = addStatus(scene, caption, new BVector3(0, -3.6, 3), {height: 0.42, color: '#dfe7ff'});
    const setting = addStatus(scene, caption, new BVector3(0, -4.15, 3));

    /** As many stars as where they run carries: more of them are drawn smaller. */
    const populate = (gpuStars: number) => {
        const onGpu = arms.ps.activeSimulationTarget === 'gpu';
        const stars = onGpu ? gpuStars : CPU_STARS;
        const scale = (GPU_STARS / stars) ** 0.25;
        for (const {ps, size} of [arms, disk]) {
            ps.emissionMultiplier = stars / CPU_STARS;
            size.a = 0.018 * scale;
            size.b = 0.055 * scale;
        }
        title(`${number(stars)} stars on the ${onGpu ? 'GPU' : 'CPU'}`);
        setting(onGpu ? "simulationTarget: 'gpu'" : `${number(GPU_STARS)} on the GPU with WebGPU`);
    };
    populate(GPU_STARS);

    if (arms.ps.activeSimulationTarget === 'gpu') {
        controls.choice('Stars', GPU_CHOICES.map(number), number(GPU_STARS), (picked) => {
            populate(GPU_CHOICES[GPU_CHOICES.map(number).indexOf(picked)]);
            // All of them, so the field that bends them starts over for each.
            for (const ps of streams) {
                ps.restart();
            }
        });
    } else if ('gpu' in navigator && !scene.getEngine().isWebGPU) {
        controls.button('Run on WebGPU', () => {
            window.location.search = '?engine=webgpu';
        });
    }

    return {
        update(delta) {
            galaxy.rotation.y += delta * 0.12;
        },
    };
}
