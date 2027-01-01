import type {AssetContainer} from '@babylonjs/core/assetContainer';
import {VertexBuffer} from '@babylonjs/core/Buffers/buffer';
import type {ArcRotateCamera} from '@babylonjs/core/Cameras/arcRotateCamera';
import {DirectionalLight} from '@babylonjs/core/Lights/directionalLight';
import {PointLight} from '@babylonjs/core/Lights/pointLight';
import {ShadowGenerator} from '@babylonjs/core/Lights/Shadows/shadowGenerator';
import '@babylonjs/core/Lights/Shadows/shadowGeneratorSceneComponent';
import {LoadAssetContainerAsync} from '@babylonjs/core/Loading/sceneLoader';
import {ImageProcessingConfiguration} from '@babylonjs/core/Materials/imageProcessingConfiguration';
import {PBRMaterial} from '@babylonjs/core/Materials/PBR/pbrMaterial';
import {ShaderMaterial} from '@babylonjs/core/Materials/shaderMaterial';
import {StandardMaterial} from '@babylonjs/core/Materials/standardMaterial';
import type {Texture} from '@babylonjs/core/Materials/Textures/texture';
import {Color3, Color4} from '@babylonjs/core/Maths/math.color';
import {Vector3 as BVector3, Matrix, Quaternion} from '@babylonjs/core/Maths/math.vector';
import type {AbstractMesh} from '@babylonjs/core/Meshes/abstractMesh';
import {Mesh} from '@babylonjs/core/Meshes/mesh';
import {VertexData} from '@babylonjs/core/Meshes/mesh.vertexData';
import {MeshBuilder} from '@babylonjs/core/Meshes/meshBuilder';
import '@babylonjs/core/Meshes/thinInstanceMesh';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {DefaultRenderingPipeline} from '@babylonjs/core/PostProcesses/RenderPipeline/Pipelines/defaultRenderingPipeline';
import '@babylonjs/core/Rendering/depthRendererSceneComponent';
import type {Scene} from '@babylonjs/core/scene';
import type {BatchedRenderer} from 'babylon.quarks';
import '../shared/loaders';
import {Body, GHOUL, loadCharacter, MAGE} from './body';
import {deadTree} from './deadTree';
import {spellTexture} from './kit';
import type {Puppet} from './puppet';

/** Random numbers that come out the same every time, for the arena's stones. */
function seeded(seed: number): () => number {
    let state = seed;
    return () => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 4294967296;
    };
}

/** Where the dead trees stand, x and z, and how big: round the place, none before the camera. */
const TREES = [
    [-6.3, -3.6, 1],
    [-3.4, -5.6, 1],
    [1.9, -6, 1.05],
    [5.2, -5, 1],
    [7.6, -2.4, 1],
    [-8, 0.4, 0.95],
    [8.6, 1.6, 0.9],
    [-5, -7.6, 1.2],
    [-0.6, -8, 1.2],
    [3.8, -8.6, 1.25],
    [7.6, -7.2, 1.2],
    [-9, -5.8, 1.2],
    [10.4, -4.6, 1.15],
    [-10, 3, 1],
    [11, 4, 1],
    [-7.4, -10, 1.3],
    [1.4, -11.4, 1.35],
    [9.6, -10.6, 1.3],
] as const;

/** The foes, five of one kind: how pale each is and how big. */
const FOES = [
    ['#ffffff', 1.12],
    ['#f0d9cb', 0.94],
    ['#dde8f0', 1.26],
    ['#fff4da', 1],
    ['#e2ead2', 1.08],
] as const;

/** A lump of stone about 1 across, broken into flat faces. */
export function stone(scene: Scene, name: string, seed: number, rough = 0.32, subdivisions = 2, flat = true): Mesh {
    const mesh = MeshBuilder.CreateIcoSphere(name, {radius: 0.5, subdivisions, flat, updatable: true}, scene);
    const random = seeded(seed);
    const waves = Array.from({length: 7}, () => ({
        k: new BVector3(random() - 0.5, random() - 0.5, random() - 0.5).scale(11),
        phase: random() * 6.28,
    }));
    const positions = mesh.getVerticesData(VertexBuffer.PositionKind)!;
    const p = new BVector3();
    for (let i = 0; i < positions.length; i += 3) {
        p.set(positions[i], positions[i + 1], positions[i + 2]);
        let out = 0;
        for (const wave of waves) out += Math.sin(BVector3.Dot(p, wave.k) + wave.phase);
        const scale = 1 + (out / waves.length) * rough * 1.6;
        positions[i] *= scale;
        positions[i + 1] *= scale;
        positions[i + 2] *= scale;
    }
    mesh.updateVerticesData(VertexBuffer.PositionKind, positions);
    const normals: number[] = [];
    VertexData.ComputeNormals(positions, mesh.getIndices(), normals);
    mesh.updateVerticesData(VertexBuffer.NormalKind, normals);
    return mesh;
}

/** Someone standing in the arena, who flinches when hit. */
export class Figure {
    readonly root: TransformNode;
    body: Body | null = null;
    /** Plays its clips in place of the body's own while the figure is steered. */
    puppet: Puppet | null = null;
    /** Told of every hit; true for one that it has seen to, which the figure then does not lean from. */
    onHit: ((from: BVector3, force: number) => boolean) | null = null;
    private readonly lean = new BVector3();
    private readonly leaning = new BVector3();

    constructor(
        scene: Scene,
        name: string,
        readonly height: number
    ) {
        this.root = new TransformNode(name, scene);
    }

    wear(body: Body): void {
        body.root.parent = this.root;
        this.body = body;
    }

    /** Casts: throws its hands out `release` seconds from now. */
    cast(release: number): void {
        this.body?.perform(release);
    }

    /** Where it is hit. */
    chest(): BVector3 {
        return this.root.position.add(new BVector3(0, this.height * 0.62, 0));
    }

    /** Knocked back from `from`, `force` about 1 for a heavy hit. */
    hit(from: BVector3, force = 1): void {
        if (this.onHit?.(from, force)) {
            this.lean.setAll(0);
            this.leaning.setAll(0);
            return;
        }
        const away = this.root.position.subtract(from);
        away.y = 0;
        if (away.lengthSquared() > 1e-4) away.normalize();
        this.leaning.addInPlace(away.scale(force * 2.5));
        if (force > 0.4 && !this.puppet && !this.body?.acting) this.body?.perform(0.15);
    }

    face(target: BVector3): void {
        const to = target.subtract(this.root.position);
        this.root.rotation.y = Math.atan2(to.x, to.z);
    }

    update(delta: number): void {
        if (this.puppet) this.puppet.update(delta);
        else this.body?.update(delta);
        this.leaning.addInPlace(this.lean.scale(-120 * delta)).scaleInPlace(Math.exp(-7 * delta));
        this.lean.addInPlace(this.leaning.scale(delta));
        const turn = this.root.rotation.y;
        // The push is in the world, the lean in the figure's own axes.
        const x = Math.cos(turn) * this.lean.x - Math.sin(turn) * this.lean.z;
        const z = Math.sin(turn) * this.lean.x + Math.cos(turn) * this.lean.z;
        this.root.rotation.x = Math.max(-0.6, Math.min(0.6, z));
        this.root.rotation.z = Math.max(-0.6, Math.min(0.6, -x));
    }
}

/** A light that a spell flares and lets die. */
class Flare {
    private readonly light: PointLight;
    private strength = 0;
    private decay = 1;

    constructor(scene: Scene, name: string) {
        this.light = new PointLight(name, new BVector3(0, 2, 0), scene);
        this.light.intensity = 0;
        this.light.range = 22;
        this.light.specular = new Color3(0.35, 0.35, 0.35);
    }

    /** Lit at `position`, going out by half every `half` seconds. */
    flash(position: BVector3, color: string, strength: number, half: number): void {
        this.light.position.copyFrom(position);
        this.light.diffuse = Color3.FromHexString(color);
        this.strength = strength;
        this.decay = Math.LN2 / half;
    }

    update(delta: number, time: number): void {
        this.strength *= Math.exp(-this.decay * delta);
        const flicker = 1 + 0.12 * Math.sin(time * 37) * Math.sin(time * 23.7);
        this.light.intensity = this.strength < 0.005 ? 0 : this.strength * flicker;
    }

    off(): void {
        this.strength = 0;
    }
}

/**
 * The stage the spells are cast on, lit and filmed as an action RPG is: cracked earth under a cold,
 * weak moon, seen from above; a graded, blooming picture, so that what lights the place is the
 * spell. Its lights, the shake of the camera and the figures' flinching are the game's part of an
 * effect, outside of the particle library.
 */
export class Arena {
    readonly hero: Figure;
    /** Those that are there now. */
    foes: Figure[];
    /** The hero's hand, where the spells that need one start. */
    hand: TransformNode;
    /** Two lights, so a spell in flight and one landing can both light the ground. */
    readonly carried: Flare;
    readonly struck: Flare;
    private readonly shadows: ShadowGenerator;
    private readonly rim: PointLight;
    /** Every foe made so far, and the file to make more from. */
    private readonly crowd: Figure[];
    private ghoul: AssetContainer | null = null;
    private shaking = 0;
    private time = 0;

    constructor(
        private readonly scene: Scene,
        readonly camera: ArcRotateCamera,
        renderer: BatchedRenderer
    ) {
        scene.clearColor = new Color4(0.006, 0.007, 0.01, 1);
        scene.fogMode = 2;
        scene.fogDensity = 0.027;
        scene.fogColor = new Color3(0.012, 0.014, 0.02);
        const sky = scene.lights[0];
        sky.intensity = 1.5;
        sky.diffuse = new Color3(0.62, 0.72, 0.95);
        const moon = new DirectionalLight('moon', new BVector3(0.65, -0.62, 0.35), scene);
        moon.intensity = 6.5;
        moon.diffuse = new Color3(0.68, 0.76, 1);
        moon.specular = new Color3(0.2, 0.22, 0.3);
        this.shadows = new ShadowGenerator(2048, moon);
        this.shadows.usePercentageCloserFiltering = true;
        this.shadows.bias = 0.002;
        this.shadows.normalBias = 0.02;
        // Light on the caster alone, from behind and above, as a game marks its hero out.
        const rim = new PointLight('rim', new BVector3(-0.6, 3.4, -1.9), scene);
        rim.diffuse = new Color3(0.75, 0.8, 1);
        rim.intensity = 16;
        rim.range = 9;
        this.rim = rim;
        this.carried = new Flare(scene, 'carried');
        this.struck = new Flare(scene, 'struck');

        this.buildGround();
        this.foes = FOES.map(([, scale], i) => new Figure(scene, `foe${i}`, 1.95 * scale));
        this.crowd = [...this.foes];
        this.hero = new Figure(scene, 'hero', 1.9);
        this.hand = this.hero.root;

        const depth = scene.enableDepthRenderer(camera);
        // The map is for what stands in the scene: its own shader does not know where the particles
        // of a mesh are, and would draw the opaque ones (the stones a meteor breaks) anywhere.
        // Not by `renderListPredicate`: that fills the map's list anew every frame, and every time
        // Babylon takes the lights of all materials for changed and works their shaders out again.
        const solid: AbstractMesh[] = [];
        depth.getDepthMap().getCustomRenderList = () => {
            solid.length = 0;
            const {data, length} = scene.getActiveMeshes();
            for (let i = 0; i < length; i++) {
                if (!(data[i].material instanceof ShaderMaterial)) solid.push(data[i]);
            }
            return solid;
        };
        renderer.setDepthTexture(depth);
        renderer.setMeshLighting({
            direction: new BVector3(0.5, -0.8, 0.2),
            color: new Color3(0.75, 0.78, 0.9),
            ambient: new Color3(0.3, 0.31, 0.36),
        });
        const film = new DefaultRenderingPipeline('film', true, scene, [camera]);
        film.samples = 4;
        film.fxaaEnabled = true;
        film.bloomEnabled = true;
        film.bloomThreshold = 0.62;
        film.bloomWeight = 0.55;
        film.bloomKernel = 72;
        film.bloomScale = 0.5;
        film.imageProcessing.toneMappingEnabled = true;
        film.imageProcessing.toneMappingType = ImageProcessingConfiguration.TONEMAPPING_ACES;
        film.imageProcessing.exposure = 1.45;
        film.imageProcessing.contrast = 1.08;
        film.imageProcessing.vignetteEnabled = true;
        film.imageProcessing.vignetteWeight = 1.3;
        film.imageProcessing.vignetteColor = new Color4(0, 0, 0, 0);
    }

    private material(name: string, color: Color3): StandardMaterial {
        const material = new StandardMaterial(name, this.scene);
        material.diffuseColor = color;
        material.specularColor = new Color3(0.06, 0.06, 0.07);
        material.maxSimultaneousLights = 4;
        return material;
    }

    private buildGround(): void {
        const material = this.material('earth', new Color3(1, 1, 1));
        const tiles = 8;
        const earth = spellTexture(this.scene, 'ground', true);
        const bumps = spellTexture(this.scene, 'ground_n', true);
        for (const texture of [earth, bumps]) {
            texture.uScale = tiles;
            texture.vScale = tiles;
            texture.anisotropicFilteringLevel = 8;
        }
        material.diffuseTexture = earth;
        material.bumpTexture = bumps;
        material.specularColor = new Color3(0.1, 0.1, 0.11);
        material.specularPower = 24;
        const ground = MeshBuilder.CreateGround('earth', {width: 70, height: 70}, this.scene);
        ground.material = material;
        ground.isPickable = false;
        ground.receiveShadows = true;
    }

    /** Stones, statues and dead trees round the place the spells land, thin instances of one file's. */
    private async buildRuins(): Promise<void> {
        const file = await LoadAssetContainerAsync('models/spells/ruins.glb', this.scene);
        const models = new Map<string, Mesh>();
        for (const mesh of file.meshes) {
            if (!(mesh instanceof Mesh) || !mesh.getTotalVertices()) continue;
            // Out from under the file's root, which mirrors what it holds.
            mesh.setParent(null);
            mesh.bakeCurrentTransformIntoVertices();
            mesh.isVisible = false;
            const material = mesh.material as PBRMaterial;
            material.maxSimultaneousLights = 4;
            material.usePhysicalLightFalloff = false;
            material.specularIntensity = 0.4;
            material.albedoColor = mesh.name.startsWith('rock_moss')
                ? new Color3(0.62, 0.58, 0.58)
                : new Color3(0.75, 0.72, 0.72);
            models.set(mesh.name, mesh);
        }
        file.addAllToScene();
        // Nothing here ever moves, so all of a kind is one mesh of thin instances. What is too small
        // for the shadow map to show stands apart, casting nothing.
        const groups = new Map<string, {model: Mesh; casts: boolean; places: Matrix[]}>();
        const stand = (model: Mesh, x: number, y: number, z: number, scale: number, turn: BVector3) => {
            const casts = scale > 0.12;
            const name = `${model.name}-${casts ? 'tall' : 'small'}`;
            let group = groups.get(name);
            if (!group) groups.set(name, (group = {model, casts, places: []}));
            group.places.push(
                Matrix.Compose(
                    new BVector3(scale, scale, scale),
                    // The scans keep the way they were made; what is grown here is turned.
                    model.rotationQuaternion ?? Quaternion.FromEulerVector(turn),
                    new BVector3(x, y, z)
                )
            );
        };
        const named = (start: string) => [...models].filter(([name]) => name.startsWith(start)).map(([, mesh]) => mesh);
        const random = seeded(9);
        const boulders = [...named('rock_moss_set_01'), ...named('namaqualand')];
        const rocks = [...named('rock_moss_set_02'), ...boulders];
        for (let i = 0; i < 46; i++) {
            const angle = (i / 46) * Math.PI * 2 + random() * 0.2;
            const far = 7.6 + random() ** 1.5 * 12;
            const [x, z] = [Math.cos(angle) * far * 1.08, Math.sin(angle) * far * 0.85 - 0.6];
            // Low towards the camera, or they stand in its way.
            const size = z > 3.5 ? 0.3 + random() * 0.35 : 0.55 + random() * 1.1;
            stand(boulders[i % boulders.length], x, -0.25 * size, z, size, new BVector3(0, random() * 6.28, 0));
        }
        for (let i = 0; i < 260; i++) {
            const angle = random() * Math.PI * 2;
            const far = 3 + random() * 13;
            const size = 0.05 + random() ** 3 * (far < 6 ? 0.07 : 0.3);
            const turn = new BVector3(random() * 0.6, random() * 6.28, random() * 0.6);
            stand(
                rocks[i % rocks.length],
                Math.cos(angle) * far,
                -0.2 * size,
                Math.sin(angle) * far * 0.85,
                size,
                turn
            );
        }
        const [statue] = named('gothic_statue');
        for (const [x, z, turn] of [
            [-5.6, -6.2, 0.35],
            [0.6, -7.4, 0],
            [6.6, -5.8, -0.4],
        ]) {
            stand(statue, x, -0.05, z, 1.9, new BVector3(0, turn, 0));
        }
        const [trunk] = named('dead_quiver_trunk');
        const bark = trunk.material as PBRMaterial;
        bark.albedoColor = new Color3(0.42, 0.37, 0.35);
        // Fallen ones are the scanned trunk; the standing ones are grown, in its bark.
        for (const [x, z, scale, turn] of [
            [-6.4, 4.2, 1.5, 2.4],
            [7.4, 3.4, 1.5, 0.9],
            [-7.2, -2, 1.3, 1.1],
        ]) {
            stand(trunk, x, 0.15, z, scale, new BVector3(1.5, turn, 0));
        }
        // The scan's own maps are cut to its shape; the dried earth goes round any trunk.
        const wood = new PBRMaterial('wood', this.scene);
        wood.albedoTexture = spellTexture(this.scene, 'ground', true);
        wood.bumpTexture = spellTexture(this.scene, 'ground_n', true);
        for (const map of [wood.albedoTexture, wood.bumpTexture] as Texture[]) {
            map.uScale = 0.5;
            map.vScale = 0.35;
        }
        wood.albedoColor = new Color3(0.95, 0.82, 0.74);
        wood.metallic = 0;
        wood.roughness = 0.92;
        wood.maxSimultaneousLights = 4;
        wood.usePhysicalLightFalloff = false;
        const trees = [3.4, 4.2, 3.8, 3].map((height, i) => {
            const tree = deadTree(this.scene, `tree${i}`, seeded(41 + i * 7), height);
            tree.material = wood;
            tree.isVisible = false;
            return tree;
        });
        for (const [i, [x, z, scale]] of TREES.entries()) {
            stand(trees[i % trees.length], x, 0, z, scale, new BVector3(0, i * 2.4, 0));
        }
        (statue.material as PBRMaterial).albedoColor = new Color3(0.4, 0.38, 0.38);
        for (const [name, {model, casts, places}] of groups) {
            const pieces = model.clone(name);
            // The places are kept with the geometry: clones sharing one would all stand where the last does.
            pieces.makeGeometryUnique();
            const matrices = new Float32Array(places.length * 16);
            places.forEach((place, i) => place.copyToArray(matrices, i * 16));
            pieces.thinInstanceSetBuffer('matrix', matrices, 16, true);
            pieces.isVisible = true;
            pieces.isPickable = false;
            pieces.freezeWorldMatrix();
            if (casts) this.shadows.addShadowCaster(pieces, false);
        }
    }

    /** Loads what stands in the arena: the ruins, the hero and the foes. */
    async populate(): Promise<void> {
        const [mage, ghoul] = await Promise.all([
            loadCharacter(this.scene, MAGE),
            loadCharacter(this.scene, GHOUL),
            this.buildRuins(),
        ]);
        this.ghoul = ghoul;
        const hero = new Body(this.scene, MAGE, mage, 'mage');
        this.dress(this.hero, hero);
        this.rim.parent = this.hero.root;
        this.rim.includedOnlyMeshes = hero.meshes;
        this.hand = hero.hand;
        this.foes.forEach((foe, i) => this.dress(foe, this.ghoulBody(i)));
        // Everyone there from the first frame on.
        await this.scene.whenReadyAsync();
    }

    private dress(figure: Figure, body: Body): void {
        figure.wear(body);
        for (const mesh of body.meshes) this.shadows.addShadowCaster(mesh, false);
    }

    private ghoulBody(i: number): Body {
        const [skin, scale] = FOES[i % FOES.length];
        const body = new Body(this.scene, GHOUL, this.ghoul!, `ghoul${i}`, skin, i * 2.7);
        body.root.scaling.setAll(scale);
        return body;
    }

    /** Has `count` foes there: new ones come from the edge of the place, those too many go. */
    gather(count: number = FOES.length): void {
        for (let i = this.crowd.length; i < count; i++) {
            const figure = new Figure(this.scene, `foe${i}`, 1.95 * FOES[i % FOES.length][1]);
            this.dress(figure, this.ghoulBody(i));
            this.crowd.push(figure);
        }
        for (const [i, {root}] of this.crowd.entries()) {
            root.setEnabled(i < count);
            if (i < this.foes.length || i >= count) continue;
            const angle = 3.6 + i * 1.9;
            root.position.set(Math.cos(angle) * 6.6, 0, Math.sin(angle) * 5 - 0.6);
        }
        this.foes = this.crowd.slice(0, count);
    }

    /** Sets the figures for a spell: the hero and the foes round where it lands. */
    place(hero: readonly [number, number], foes: readonly (readonly [number, number])[]): void {
        this.hero.root.position.set(hero[0], 0, hero[1]);
        const middle = new BVector3();
        this.foes.forEach((foe, i) => {
            const at = foes[i % foes.length];
            foe.root.position.set(at[0], 0, at[1]);
            middle.addInPlace(foe.root.position);
        });
        middle.scaleInPlace(1 / this.foes.length);
        this.hero.face(middle);
        for (const foe of this.foes) foe.face(this.hero.root.position);
        this.carried.off();
        this.struck.off();
        for (const each of [this.hero, ...this.foes]) each.root.computeWorldMatrix(true);
    }

    shake(amount: number): void {
        this.shaking = Math.max(this.shaking, amount);
    }

    /** Hits every foe within `radius` of `center`. */
    hitAround(center: BVector3, radius: number, force: number): Figure[] {
        const near = this.foes.filter((foe) => BVector3.Distance(foe.root.position, center) < radius);
        for (const foe of near) foe.hit(center, force);
        return near;
    }

    update(delta: number): void {
        this.time += delta;
        this.carried.update(delta, this.time);
        this.struck.update(delta, this.time + 3);
        this.hero.update(delta);
        for (const foe of this.foes) foe.update(delta);
        this.shaking *= Math.exp(-6.5 * delta);
        const t = this.time * 46;
        this.camera.targetScreenOffset.set(
            this.shaking * (Math.sin(t) + 0.5 * Math.sin(t * 2.3)),
            this.shaking * (Math.cos(t * 1.13) + 0.5 * Math.sin(t * 1.9))
        );
    }
}
