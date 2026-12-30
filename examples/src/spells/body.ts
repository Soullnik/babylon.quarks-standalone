import type {AnimationGroup} from '@babylonjs/core/Animations/animationGroup';
import type {AssetContainer} from '@babylonjs/core/assetContainer';
import {LoadAssetContainerAsync} from '@babylonjs/core/Loading/sceneLoader';
import {PBRMaterial} from '@babylonjs/core/Materials/PBR/pbrMaterial';
import {Color3} from '@babylonjs/core/Maths/math.color';
import type {AbstractMesh} from '@babylonjs/core/Meshes/abstractMesh';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import type {Scene} from '@babylonjs/core/scene';
import '../shared/loaders';

/** Frames a second the glTF loader lays its clips out at. */
const FPS = 60;

/** The one thing a character does besides standing there. */
interface Move {
    clip: string;
    speed: number;
    /** Seconds into the clip that it starts back to standing, and that it matters most. */
    end: number;
    peak: number;
    /** Turned by this, in radians, it makes the move towards its front. */
    turn: number;
}

interface Character {
    file: string;
    /** The node its spells leave from. */
    hand: string;
    /** Turned by this, in radians, it stands facing its front: the files look along their X. */
    turn: number;
    /** How much brighter than painted it is shown. */
    lift: number;
    move: Move;
}

export const MAGE: Character = {
    file: 'models/spells/mage.glb',
    hand: 'R_Hand',
    turn: -1.2,
    lift: 3.6,
    // Gathers it between the hands and pushes it out, well to its left.
    move: {clip: 'cast_a_spell', speed: 1.5, end: 3.9, peak: 2.46, turn: -1.3},
};

export const GHOUL: Character = {
    file: 'models/spells/ghoul.glb',
    hand: 'R_Hand',
    turn: -Math.PI / 2,
    lift: 1.25,
    move: {clip: 'hit_to_body_01', speed: 1.25, end: 0.85, peak: 0.35, turn: -Math.PI / 2},
};

export function loadCharacter(scene: Scene, character: Character): Promise<AssetContainer> {
    return LoadAssetContainerAsync(character.file, scene);
}

/** A character out of its file: it stands and breathes, and makes its one move when told to. */
export class Body {
    readonly root: TransformNode;
    readonly meshes: AbstractMesh[];
    readonly hand: TransformNode;
    private readonly idle: AnimationGroup;
    private readonly act: AnimationGroup;
    private readonly move: Move;
    private readonly turn: number;
    /** Seconds into each clip, and how much of the pose is the move's. */
    private breath: number;
    private at = Infinity;
    private weight = 0;

    /** `skin` tints it; `phase` is where in its breath it starts, in seconds. */
    constructor(scene: Scene, character: Character, file: AssetContainer, name: string, skin = '#ffffff', phase = 0) {
        const entries = file.instantiateModelsToScene((part) => `${name}:${part}`, true);
        this.root = new TransformNode(name, scene);
        for (const node of entries.rootNodes) node.parent = this.root;
        this.meshes = this.root.getChildMeshes();
        for (const mesh of this.meshes) {
            mesh.alwaysSelectAsActiveMesh = true;
            const material = mesh.material;
            if (!(material instanceof PBRMaterial)) continue;
            material.maxSimultaneousLights = 5;
            material.usePhysicalLightFalloff = false;
            // Painted for daylight: lifted, so the moon is enough to see them by.
            material.albedoColor = Color3.FromHexString(skin).toLinearSpace().scale(character.lift);
            material.specularIntensity = 0.7;
        }
        this.hand = this.root
            .getDescendants()
            .find((node) => node.name === `${name}:${character.hand}`) as TransformNode;
        const clip = (wanted: string) => entries.animationGroups.find((group) => group.name === `${name}:${wanted}`)!;
        this.move = character.move;
        this.turn = character.turn;
        this.idle = clip('idle');
        this.act = clip(this.move.clip);
        this.breath = phase;
        for (const group of [this.idle, this.act]) {
            group.start(true);
            group.pause();
        }
    }

    /** Makes the move, its peak `seconds` from now, or as soon as the clip can. */
    perform(seconds = 0): void {
        this.at = Math.max(0, this.move.peak - seconds * this.move.speed);
    }

    get acting(): boolean {
        return this.at < this.move.end;
    }

    update(delta: number): void {
        const step = delta / (this.acting ? 0.18 : 0.45);
        this.weight = this.acting ? Math.min(1, this.weight + step) : Math.max(0, this.weight - step);
        const eased = this.weight * this.weight * (3 - 2 * this.weight);
        // Set by hand, frame by frame, so the characters stop, slow down and film with the demo.
        this.breath += delta;
        this.at += delta * this.move.speed;
        this.idle.setWeightForAllAnimatables(1 - eased);
        this.act.setWeightForAllAnimatables(eased);
        this.idle.goToFrame((this.breath * FPS) % this.idle.to, true);
        this.act.goToFrame(Math.min(this.at * FPS, this.act.to), true);
        this.root.rotation.y = this.turn + (this.move.turn - this.turn) * eased;
    }
}
