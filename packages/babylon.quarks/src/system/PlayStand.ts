import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import type {Node} from '@babylonjs/core/node';
import {placeEffect, restTransformOf} from '../effectPlacement';
import {ParticleEmitter} from '../ParticleEmitter';
import type {ParticleSystem} from '../ParticleSystem';
import {EmitterMatrix} from './emitterMatrix';
import {PlayEmission} from './PlayEmission';

/**
 * What one play of a `SharedEffect` stands on: nodes placed to each other as the effect's root and
 * its emitters are, and the part each system has in the play. Taken again for a later one.
 * @internal
 */
export class PlayStand {
    readonly root: TransformNode;
    readonly layers: Array<{readonly system: ParticleSystem; readonly emission: PlayEmission}> = [];
    /** The nodes under {@link root}, parents first. */
    private readonly nodes: TransformNode[] = [];
    /** Of the world matrix of {@link root} the emissions were last brought to. */
    private flag = -1;

    constructor(effect: TransformNode, systems: ReadonlySet<ParticleSystem>) {
        this.root = new TransformNode(`${effect.name}.play`, effect.getScene());
        this.root.doNotSerialize = true;
        this.copyLayer(effect, this.root, systems);
        for (const child of effect.getChildren()) {
            this.copyUnder(child, this.root, systems);
        }
    }

    /** Brings the emissions to where the root, just placed, is. */
    start(): void {
        this.root.computeWorldMatrix(true);
        for (const node of this.nodes) {
            node.computeWorldMatrix(true);
        }
        this.flag = -1;
        this.follow();
    }

    /** Has the emissions count the way they go from where the root is now. */
    startHere(): void {
        this.start();
        for (const {system, emission} of this.layers) {
            emission.startHere(system.scalingMode);
        }
    }

    /** Brings the emissions along when the root has moved. */
    follow(): void {
        const flag = this.root.getWorldMatrix().updateFlag;
        if (flag !== this.flag) {
            this.flag = flag;
            for (const {system, emission} of this.layers) {
                emission.follow(system.scalingMode);
            }
        }
    }

    /** Whether no system emits here any more. */
    get ended(): boolean {
        for (let i = 0; i < this.layers.length; i++) {
            if (!this.layers[i].emission.ended) {
                return false;
            }
        }
        return true;
    }

    end(): void {
        for (const {emission} of this.layers) {
            emission.ended = true;
        }
    }

    /** Copies `node` and what is under it, as far as there are `systems` there. */
    private copyUnder(node: Node, parent: TransformNode, systems: ReadonlySet<ParticleSystem>): void {
        if (!(node instanceof TransformNode)) {
            return;
        }
        const copy = new TransformNode(node.name, node.getScene());
        copy.doNotSerialize = true;
        copy.scalingDeterminant = node.scalingDeterminant;
        placeEffect(copy, {parent}, restTransformOf(node));
        const layers = this.layers.length;
        const index = this.nodes.push(copy) - 1;
        this.copyLayer(node, copy, systems);
        for (const child of node.getChildren()) {
            this.copyUnder(child, copy, systems);
        }
        if (this.layers.length === layers) {
            this.nodes.length = index;
            copy.dispose();
        }
    }

    private copyLayer(node: TransformNode, copy: TransformNode, systems: ReadonlySet<ParticleSystem>): void {
        const system = node instanceof ParticleEmitter ? (node.system as unknown as ParticleSystem) : undefined;
        if (system !== undefined && systems.has(system)) {
            this.layers.push({system, emission: new PlayEmission(new EmitterMatrix(copy))});
        }
    }
}
