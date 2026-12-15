import {Constants} from '@babylonjs/core/Engines/constants';
import {StandardMaterial} from '@babylonjs/core/Materials/standardMaterial';
import {Color3, Color4} from '@babylonjs/core/Maths/math.color';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {MeshBuilder} from '@babylonjs/core/Meshes/meshBuilder';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {
    ApplyForce,
    ColorOverLife,
    ConstantColor,
    ConstantValue,
    EmitSubParticleSystem,
    FrameOverLife,
    HemisphereEmitter,
    IntervalValue,
    type ParticleEmitter,
    ParticleSystem,
    type ParticleSystemParameters,
    PointEmitter,
    RandomColor,
    RenderMode,
    SizeOverLife,
    SpeedOverLife,
    SubParticleEmitMode,
} from 'babylon.quarks';
import {curve, fade} from '../shared/curves';
import {addCaption, addStatus} from '../shared/labels';
import {addGround} from '../shared/stage';
import {baseTexture, sheetOf} from '../shared/textures';
import type {DemoContext, DemoRun} from '../types';

const SIDE = 5;
const CELL = 1.6;
/** How long the hits of one volley are spread over, and how often a volley falls. */
const SPREAD = 0.45;
const PERIOD = 2.4;
/** How high over its tile a hit's layers start. */
const HIT_HEIGHT = 0.12;

/**
 * A volley of 25 hits on a 5×5 field, from one effect: a driver system that draws nothing
 * (`rendererEnabled: false`) and whose particles are placed from code (`emitParticles` with a
 * position), each one starting the hit's layers as Birth sub emitters. The layers run their own
 * timeline per hit inside one system each, so 25 hits cost the systems and draw calls of one.
 */
export function init(ctx: DemoContext): DemoRun {
    const {scene, camera, add, batchRenderer} = ctx;
    camera.setPosition(new BVector3(0, 7, 10.5));
    camera.setTarget(new BVector3(0, 0, 0.4));
    addGround(scene);

    const root = new TransformNode('scripted hits', scene);
    const tileMaterial = new StandardMaterial('tile', scene);
    tileMaterial.diffuseColor = new Color3(0.3, 0.31, 0.36);
    tileMaterial.specularColor = new Color3(0.05, 0.05, 0.05);
    const cells: BVector3[] = [];
    const half = ((SIDE - 1) * CELL) / 2;
    for (let row = 0; row < SIDE; row++) {
        for (let column = 0; column < SIDE; column++) {
            const cell = new BVector3(column * CELL - half, 0, row * CELL - half);
            cells.push(cell);
            const tile = MeshBuilder.CreateBox('tile', {width: CELL - 0.12, depth: CELL - 0.12, height: 0.04}, scene);
            tile.position.set(cell.x, 0.02, cell.z);
            tile.material = tileMaterial;
            tile.parent = root;
        }
    }

    // The driver: its particles are the hits, placed one by one; it draws nothing.
    const driver = add(
        new ParticleSystem({
            scene,
            duration: 1,
            looping: true,
            rendererEnabled: false,
            startLife: new ConstantValue(0.5),
            startSpeed: new ConstantValue(0),
            emissionOverTime: new ConstantValue(0),
            shape: new PointEmitter(),
            texture: null,
        })
    );
    driver.emitter.name = 'Driver';
    driver.emitter.parent = root;
    // A sub emitter's target runs in its parent particle's frame, not at its own node: turned so,
    // the driver's +Z is up for every layer, and a hit at local (x, -z, h) lands on world (x, h, z).
    driver.emitter.rotation.x = -Math.PI / 2;

    const layer = (name: string, parameters: Partial<ParticleSystemParameters>) => {
        const ps = add(
            new ParticleSystem({
                scene,
                duration: 1,
                looping: false,
                onlyUsedByOther: true,
                startSpeed: new ConstantValue(0),
                emissionOverTime: new ConstantValue(0),
                shape: new PointEmitter(),
                transparent: true,
                blendMode: Constants.ALPHA_ADD,
                ...parameters,
            } as ParticleSystemParameters)
        );
        ps.emitter.name = name;
        ps.emitter.parent = root;
        driver.addBehavior(
            new EmitSubParticleSystem(driver, false, ps.emitter as ParticleEmitter, SubParticleEmitMode.Birth)
        );
        return ps;
    };
    const burst = (count: number, time = 0) => [
        {time, count: new ConstantValue(count), cycle: 1, interval: 0.01, probability: 1},
    ];

    const flash = layer('Flash', {
        startLife: new IntervalValue(0.18, 0.24),
        startSize: new IntervalValue(1.3, 1.6),
        startRotation: new IntervalValue(0, Math.PI * 2),
        startColor: new RandomColor(new Color4(1, 0.95, 0.85, 1), new Color4(1, 0.75, 0.4, 1)),
        emissionBursts: burst(1),
        shape: new PointEmitter(),
        texture: baseTexture(scene, 'flash'),
        ...sheetOf('flash'),
        // Low over the tile, so drawn over it rather than cut by it.
        depthTest: false,
        renderOrder: 3,
    });
    flash.addBehavior(
        new FrameOverLife(
            curve([
                [0, 0],
                [1, 7.99],
            ])
        )
    );

    // A ring lying on the tile, sweeping out to its edges.
    const ring = layer('Ring', {
        startLife: new ConstantValue(0.32),
        startSize: new ConstantValue(1.7),
        startColor: new ConstantColor(new Color4(1, 0.6, 0.3, 1)),
        emissionBursts: burst(1, 0.02),
        texture: baseTexture(scene, 'ring'),
        renderMode: RenderMode.HorizontalBillBoard,
        renderOrder: 2,
    });
    ring.addBehavior(
        new SizeOverLife(
            curve([
                [0, 0.2],
                [0.4, 0.85],
                [1, 1],
            ])
        )
    );
    ring.addBehavior(new ColorOverLife(fade(0, 0.4)));

    // Sparks thrown up and out, left behind in the world as the next hits land.
    const sparks = layer('Sparks', {
        startLife: new IntervalValue(0.3, 0.55),
        startSpeed: new IntervalValue(4, 8),
        startSize: new IntervalValue(0.08, 0.13),
        startColor: new RandomColor(new Color4(1, 0.95, 0.7, 1), new Color4(1, 0.55, 0.2, 1)),
        worldSpace: true,
        emissionBursts: burst(10),
        shape: new HemisphereEmitter({radius: 0.15}),
        texture: baseTexture(scene, 'streak'),
        renderMode: RenderMode.StretchedBillBoard,
        rendererEmitterSettings: {speedFactor: 0.05, lengthFactor: 1},
        renderOrder: 4,
    });
    sparks.addBehavior(new ApplyForce(new BVector3(0, -1, 0), new ConstantValue(16)));

    // A little dust that hangs over the tile after the hit.
    const dust = layer('Dust', {
        startLife: new IntervalValue(0.9, 1.3),
        startSpeed: new IntervalValue(0.4, 0.9),
        startSize: new IntervalValue(0.5, 0.8),
        startRotation: new IntervalValue(0, Math.PI * 2),
        startColor: new RandomColor(new Color4(0.42, 0.39, 0.36, 0.6), new Color4(0.55, 0.51, 0.47, 0.7)),
        worldSpace: true,
        emissionBursts: burst(3, 0.04),
        shape: new HemisphereEmitter({radius: 0.3}),
        texture: baseTexture(scene, 'dust_puff'),
        ...sheetOf('dust_puff'),
        startTileIndex: new IntervalValue(0, 15),
        blendMode: Constants.ALPHA_COMBINE,
        renderOrder: 1,
    });
    dust.addBehavior(new ColorOverLife(fade(0.1, 0.5)));
    dust.addBehavior(
        new SizeOverLife(
            curve([
                [0, 0.6],
                [1, 1.5],
            ])
        )
    );
    dust.addBehavior(
        new SpeedOverLife(
            curve([
                [0, 1],
                [0.3, 0.2],
                [1, 0.1],
            ])
        )
    );

    addCaption(scene, root, 0, 'One driver, 25 hits', 'driver.emitParticles(1, {position: cell})', 3.5);
    const status = addStatus(scene, root, new BVector3(0, 2.6, 0.5));

    // A volley: every cell once, in a shuffled order, spread over SPREAD seconds.
    const order = cells.map((_, index) => index);
    let volleyTime = PERIOD;
    let next = order.length;
    const shuffle = () => {
        for (let i = order.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [order[i], order[j]] = [order[j], order[i]];
        }
    };
    const position = {x: 0, y: 0, z: HIT_HEIGHT};

    return {
        update(delta) {
            volleyTime += delta;
            if (volleyTime >= PERIOD) {
                volleyTime %= PERIOD;
                shuffle();
                next = 0;
            }
            while (next < order.length && volleyTime >= (next / order.length) * SPREAD) {
                const cell = cells[order[next++]];
                position.x = cell.x;
                position.y = -cell.z;
                driver.emitParticles(1, {position});
            }
            const drawing = batchRenderer.batches.filter((batch) => batch.systems.size > 0).length;
            status(`${ctx.systems.length} systems, ${drawing} draw calls`);
        },
    };
}
