import {Constants} from '@babylonjs/core/Engines/constants';
import {StandardMaterial} from '@babylonjs/core/Materials/standardMaterial';
import {Color3, Color4} from '@babylonjs/core/Maths/math.color';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import type {Mesh} from '@babylonjs/core/Meshes/mesh';
import {MeshBuilder} from '@babylonjs/core/Meshes/meshBuilder';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import type {Scene} from '@babylonjs/core/scene';
import {
    ColorOverLife,
    ConeEmitter,
    ConstantColor,
    ConstantValue,
    FrameOverLife,
    IntervalValue,
    ParticleSystem,
    SizeOverLife,
} from 'babylon.quarks';
import {curve, fade} from '../shared/curves';
import {addLabel, addStatus} from '../shared/labels';
import {addGround} from '../shared/stage';
import {baseTexture, sheetOf} from '../shared/textures';
import type {DemoContext, DemoRun} from '../types';

const FLOOR = -2.6;
/** Height of the water in its basin. */
const WATER = -1;
/** How far each stand is from the middle. */
const SIDE = 3.6;

/** An unlit see-through `color`, both sides drawn: a transparent mesh like any other of a scene. */
function seeThrough(scene: Scene, name: string, color: Color3, alpha: number): StandardMaterial {
    const material = new StandardMaterial(name, scene);
    material.emissiveColor = color;
    material.disableLighting = true;
    material.specularColor = Color3.Black();
    material.backFaceCulling = false;
    material.alpha = alpha;
    return material;
}

/**
 * Particles among the scene's own transparent meshes: a pane of glass turning between two columns of
 * smoke, and a basin with smoke under its water and over it. All four systems share one material and
 * so one batch.
 *
 * With `sortWithSceneMeshes` on, the renderer's switch in the panel, the batch is drawn in as many
 * parts as it takes: what is behind the glass is seen through it and what is in front is not,
 * whichever column that is. Off, Babylon draws the glass and the water after every particle, so the
 * near column looks as if it stood behind the pane, and the smoke over the basin as if it were in it.
 */
export function init({scene, camera, batchRenderer, add, controls}: DemoContext): DemoRun {
    camera.setPosition(new BVector3(0, 5, 12));
    camera.setTarget(new BVector3(0, 0, 0));
    addGround(scene, FLOOR);
    const smoke = baseTexture(scene, 'smoke_puff');

    /** Smoke rising `height` or so from `position` in `parent`; it differs from the others in colour alone. */
    const column = (parent: TransformNode, position: BVector3, color: Color4, height: number, size: number) => {
        const ps = new ParticleSystem({
            scene,
            duration: 3,
            looping: true,
            prewarm: true,
            startLife: new IntervalValue(2.4, 2.8),
            startSpeed: new IntervalValue(height / 2.8, height / 2.4),
            startSize: new IntervalValue(size, size * 1.25),
            startRotation: new IntervalValue(0, Math.PI * 2),
            startColor: new ConstantColor(color),
            emissionOverTime: new ConstantValue(6),
            shape: new ConeEmitter({radius: 0.25, angle: 0.1}),
            texture: smoke,
            ...sheetOf('smoke_puff'),
            blendTiles: true,
            transparent: true,
            blendMode: Constants.ALPHA_COMBINE,
            sortMode: 'distance',
        });
        ps.emitter.parent = parent;
        ps.emitter.position.copyFrom(position);
        ps.emitter.rotation.x = -Math.PI / 2; // cones emit along +z; aim them up
        ps.addBehavior(
            new FrameOverLife(
                curve([
                    [0, 0],
                    [1, 16],
                ])
            )
        );
        ps.addBehavior(
            new SizeOverLife(
                curve([
                    [0, 0.6],
                    [1, 1.2],
                ])
            )
        );
        ps.addBehavior(new ColorOverLife(fade(0.15, 0.65)));
        add(ps);
    };

    const metal = new StandardMaterial('metal', scene);
    metal.diffuseColor = new Color3(0.42, 0.45, 0.52);
    metal.specularColor = Color3.Black();
    const solid = (mesh: Mesh, parent: TransformNode, x: number, y: number) => {
        mesh.material = metal;
        mesh.position.set(x, y, 0);
        mesh.isPickable = false;
        mesh.parent = parent;
    };

    // The glass, in a frame, on a turntable with a column of smoke on either side of it.
    const table = new TransformNode('turntable', scene);
    table.position.x = -SIDE;
    const glass = MeshBuilder.CreatePlane('glass', {width: 3, height: 3.6}, scene);
    glass.material = seeThrough(scene, 'glass', new Color3(0.2, 0.62, 0.72), 0.6);
    glass.position.y = FLOOR + 1.9;
    glass.isPickable = false;
    glass.parent = table;
    for (const x of [-1.55, 1.55]) {
        solid(MeshBuilder.CreateBox('post', {width: 0.1, height: 3.8, depth: 0.1}, scene), table, x, FLOOR + 1.9);
    }
    for (const y of [0.05, 3.75]) {
        solid(MeshBuilder.CreateBox('rail', {width: 3.2, height: 0.1, depth: 0.1}, scene), table, 0, FLOOR + y);
    }
    column(table, new BVector3(0, FLOOR + 0.5, 1.5), new Color4(1, 0.5, 0.25, 0.95), 2.4, 1.5);
    column(table, new BVector3(0, FLOOR + 0.5, -1.5), new Color4(0.62, 0.45, 1, 0.95), 2.4, 1.5);

    // The water, in a rim that stands on posts, so what is under it is seen from the side as well.
    const basin = new TransformNode('basin', scene);
    basin.position.x = SIDE;
    const water = MeshBuilder.CreateDisc('water', {radius: 2, tessellation: 64}, scene);
    water.rotation.x = Math.PI / 2;
    water.position.y = WATER;
    water.material = seeThrough(scene, 'water', new Color3(0.08, 0.32, 0.6), 0.65);
    water.isPickable = false;
    water.parent = basin;
    const rim = MeshBuilder.CreateTorus('rim', {diameter: 4.1, thickness: 0.14, tessellation: 64}, scene);
    solid(rim, basin, 0, WATER);
    for (const x of [-2.05, 2.05]) {
        const height = WATER - FLOOR;
        solid(MeshBuilder.CreateBox('leg', {width: 0.12, height, depth: 0.12}, scene), basin, x, FLOOR + height / 2);
    }
    column(basin, new BVector3(-0.7, FLOOR + 0.5, -0.3), new Color4(0.45, 1, 0.55, 0.95), 0.5, 1.3);
    // Towards the camera, so that the water is behind most of it.
    column(basin, new BVector3(0.5, WATER + 0.45, 0.9), new Color4(1, 0.92, 0.8, 0.95), 0.9, 1.1);

    const captions = new TransformNode('captions', scene);
    for (const [x, title] of [
        [-SIDE, 'Glass between two columns of smoke'],
        [SIDE, 'Smoke under water and over it'],
    ] as const) {
        addLabel(scene, title, new BVector3(x, 3, 0.5), {height: 0.36}).parent = captions;
    }
    const status = addStatus(scene, captions, new BVector3(0, 3.7, 0.5));
    const sort = (on: boolean) => {
        batchRenderer.sortWithSceneMeshes = on;
        status(`sortWithSceneMeshes: ${on}`);
    };
    sort(true);
    controls.toggle('sortWithSceneMeshes', true, sort);

    return {
        update(delta) {
            table.rotation.y += delta * 0.5;
        },
    };
}
