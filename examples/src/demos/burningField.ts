import {Constants} from '@babylonjs/core/Engines/constants';
import {StandardMaterial} from '@babylonjs/core/Materials/standardMaterial';
import {Color3, Color4} from '@babylonjs/core/Maths/math.color';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {MeshBuilder} from '@babylonjs/core/Meshes/meshBuilder';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {
    ApplyForce,
    CircleEmitter,
    ColorOverLife,
    ConstantColor,
    ConstantValue,
    type EffectPlay,
    FrameOverLife,
    IntervalValue,
    ParticleSystem,
    type ParticleSystemParameters,
    PointEmitter,
    RandomColor,
    RenderMode,
    SharedEffect,
    SizeOverLife,
} from 'babylon.quarks';
import {curve, fade} from '../shared/curves';
import {addStatus} from '../shared/labels';
import {addGround} from '../shared/stage';
import {baseTexture, kenneySheet, kenneyTexture, sheetOf} from '../shared/textures';
import type {DemoContext, DemoRun} from '../types';

const SIDE = 5;
const CELL = 1.7;
/** Seconds the front takes from one diagonal of tiles to the next, and a tile burns. */
const SPREAD = 0.22;
const BURN = 2.4;
/** Seconds between two fronts. */
const PERIOD = 6;

/** A patch of fire, four looping layers: a glow on the ground, flames, embers and smoke. */
function createFire({scene, addEffect}: DemoContext): TransformNode {
    const root = new TransformNode('fire', scene);
    const layer = (name: string, parameters: Partial<ParticleSystemParameters>) => {
        const ps = new ParticleSystem({
            scene,
            duration: 2,
            looping: true,
            startSpeed: new IntervalValue(0.4, 0.9),
            shape: new CircleEmitter({radius: 0.55, thickness: 1}),
            transparent: true,
            blendMode: Constants.ALPHA_ADD,
            ...parameters,
        } as ParticleSystemParameters);
        ps.emitter.name = name;
        ps.emitter.parent = root;
        return ps;
    };
    const up = new BVector3(0, 1, 0);

    const glow = layer('Glow', {
        startLife: new ConstantValue(0.5),
        startSpeed: new ConstantValue(0),
        startSize: new IntervalValue(2.4, 3),
        startColor: new ConstantColor(new Color4(1, 0.38, 0.1, 0.45)),
        emissionOverTime: new ConstantValue(4),
        shape: new PointEmitter(),
        texture: baseTexture(scene, 'glow'),
        renderMode: RenderMode.HorizontalBillBoard,
        renderOrder: 1,
    });
    glow.emitter.position.y = 0.06;
    glow.addBehavior(new ColorOverLife(fade(0.3, 0.6)));

    const flames = layer('Flames', {
        startLife: new IntervalValue(0.45, 0.8),
        startSpeed: new ConstantValue(0),
        startSize: new IntervalValue(0.8, 1.4),
        startColor: new RandomColor(new Color4(1, 0.75, 0.35, 1), new Color4(1, 0.45, 0.15, 1)),
        emissionOverTime: new ConstantValue(20),
        texture: baseTexture(scene, 'fire'),
        ...sheetOf('fire'),
        renderOrder: 3,
    });
    flames.emitter.position.y = 0.7;
    flames.emitter.rotation.x = -Math.PI / 2;
    flames.addBehavior(
        new FrameOverLife(
            curve([
                [0, 0],
                [1, 15.99],
            ])
        )
    );
    flames.addBehavior(new ApplyForce(up, new ConstantValue(1.6)));
    flames.addBehavior(new ColorOverLife(fade(0.15, 0.6)));

    const embers = layer('Embers', {
        startLife: new IntervalValue(0.8, 1.5),
        startSize: new IntervalValue(0.05, 0.11),
        startColor: new RandomColor(new Color4(1, 0.8, 0.4, 1), new Color4(1, 0.45, 0.1, 1)),
        worldSpace: true,
        emissionOverTime: new ConstantValue(9),
        texture: baseTexture(scene, 'spark'),
        renderOrder: 4,
    });
    embers.emitter.rotation.x = -Math.PI / 2;
    embers.addBehavior(new ApplyForce(up, new ConstantValue(1.8)));
    embers.addBehavior(new ColorOverLife(fade(0.1, 0.6)));

    const smoke = layer('Smoke', {
        startLife: new IntervalValue(1.4, 2),
        startSize: new IntervalValue(0.7, 1.1),
        startRotation: new IntervalValue(0, Math.PI * 2),
        startColor: new RandomColor(new Color4(0.2, 0.18, 0.18, 0.5), new Color4(0.34, 0.31, 0.3, 0.6)),
        worldSpace: true,
        emissionOverTime: new ConstantValue(4),
        texture: kenneyTexture(scene, 'puffs'),
        ...kenneySheet('puffs'),
        startTileIndex: new IntervalValue(0, 25),
        blendMode: Constants.ALPHA_COMBINE,
        // Unsorted, a puff that dies gives its place to the last one drawn, which jumps behind the others.
        sortMode: 'oldestInFront',
        renderOrder: 2,
    });
    smoke.emitter.position.y = 0.8;
    smoke.emitter.rotation.x = -Math.PI / 2;
    smoke.addBehavior(new ApplyForce(up, new ConstantValue(0.9)));
    smoke.addBehavior(new ColorOverLife(fade(0.25, 0.45)));
    smoke.addBehavior(
        new SizeOverLife(
            curve([
                [0, 0.6],
                [1, 1.9],
            ])
        )
    );
    return addEffect(root);
}

/**
 * A field that catches fire corner to corner: one fire, four particle systems, played on 25 tiles
 * at once by a `SharedEffect`. Each tile's fire is a play of its own: it starts when the front
 * reaches the tile, is stopped when the tile has burnt, and lives out its last flames there, while
 * the four systems step and draw as one fire's do.
 */
export function init(ctx: DemoContext): DemoRun {
    const {scene, camera} = ctx;
    camera.setPosition(new BVector3(0, 6.6, 9.2));
    camera.setTarget(new BVector3(0, 0.6, 0));
    addGround(scene);

    const board = new TransformNode('board', scene);
    const half = ((SIDE - 1) * CELL) / 2;
    const tiles = Array.from({length: SIDE * SIDE}, (_, i) => {
        const column = i % SIDE;
        const row = Math.floor(i / SIDE);
        const material = new StandardMaterial('tile', scene);
        material.diffuseColor = new Color3(0.3, 0.31, 0.36);
        material.specularColor = new Color3(0.05, 0.05, 0.05);
        const tile = MeshBuilder.CreateBox('tile', {width: CELL - 0.12, depth: CELL - 0.12, height: 0.04}, scene);
        tile.position.set(column * CELL - half, 0.02, row * CELL - half);
        tile.material = material;
        tile.parent = board;
        return {tile, material, lit: (column + row) * SPREAD, fire: null as EffectPlay | null, burnt: false};
    });

    const shared = new SharedEffect(createFire(ctx));
    const status = addStatus(scene, board, new BVector3(0, 3.6, -half - 0.8), {height: 0.36});

    let time = 0;
    return {
        update(delta) {
            time += delta;
            if (time >= PERIOD) {
                time -= PERIOD;
                for (const each of tiles) {
                    each.burnt = false;
                }
            }
            for (const each of tiles) {
                if (!each.fire && !each.burnt && time >= each.lit) {
                    each.fire = shared.play({position: each.tile.position});
                } else if (each.fire && time >= each.lit + BURN) {
                    each.fire.stop();
                    each.fire = null;
                    each.burnt = true;
                }
            }
            const count = shared.activeCount;
            status(`${count} ${count === 1 ? 'fire' : 'fires'}, ${ctx.systems.length} particle systems`);
        },
        dispose: () => shared.dispose(),
    };
}
