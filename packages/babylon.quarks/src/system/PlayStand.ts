import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import type {Node} from '@babylonjs/core/node';
import {type EffectPlacement, placeEffect, type RestTransform, restTransformOf} from '../effectPlacement';
import {ParticleEmitter} from '../ParticleEmitter';
import type {ParticleSystem} from '../ParticleSystem';
import {EmitterMatrix} from './emitterMatrix';
import {PlayEmission} from './PlayEmission';
import type {ScalingMode} from './types';

interface Layer {
    readonly system: ParticleSystem;
    readonly emission: PlayEmission;
    /** The scaling mode {@link emission} was last brought along in. */
    mode?: ScalingMode;
}

/**
 * What one play of a `SharedEffect` stands on: nodes placed to each other as the effect's root and
 * its emitters are, and the part each system has in the play. Taken again for a later one.
 * @internal
 */
export class PlayStand {
    readonly root: TransformNode;
    readonly layers: Layer[] = [];
    /** The nodes under {@link root}, parents first, each with the effect's `own` that it stands for. */
    private readonly nodes: Array<{readonly node: TransformNode; readonly own: TransformNode}> = [];
    /** Of the world matrix of {@link root} the emissions were last brought to. */
    private flag = -1;
    /** Whether the root was enabled or disabled, a node above it included, since {@link heed}. */
    private switched = false;
    /** Whether the play stands still, for its root is disabled, by itself or with a node above it. */
    private resting = false;

    constructor(effect: TransformNode, systems: ReadonlySet<ParticleSystem>) {
        this.root = new TransformNode(`${effect.name}.play`, effect.getScene());
        this.root.doNotSerialize = true;
        this.root.onEffectiveEnabledStateChangedObservable.add(() => {
            this.switched = true;
        });
        this.copyLayer(effect, this.root, systems);
        for (const child of effect.getChildren()) {
            this.copyUnder(child, this.root, systems);
        }
    }

    /** Puts the root at `place`, from `rest`, and the nodes under it where the effect has its own now. */
    place(place: EffectPlacement, rest: RestTransform): void {
        placeEffect(this.root, place, rest);
        for (const {node, own} of this.nodes) {
            node.scalingDeterminant = own.scalingDeterminant;
            placeEffect(node, {parent: node.parent}, restTransformOf(own));
        }
        this.root.setEnabled(true);
        this.resting = false;
        this.switched = !this.root.isEnabled();
    }

    /**
     * Goes by what was done to the root: moved, the emissions follow; enabled again, the play goes on
     * in its systems. Those it is to stand still in, disabled, are added to `standing` with its
     * emissions, for the caller to tell once of all the plays that are.
     */
    heed(standing: Map<ParticleSystem, PlayEmission[]>): void {
        const rests = this.switched ? !this.root.isEnabled() : this.resting;
        if (!rests) {
            // First: one enabled again goes on from where it is now.
            this.follow();
        }
        if (this.switched) {
            this.switched = false;
            for (const {system, emission} of this.layers) {
                if (!rests) {
                    system._wakePlay(emission);
                } else if (!this.resting) {
                    const others = standing.get(system);
                    if (others === undefined) {
                        standing.set(system, [emission]);
                    } else {
                        others.push(emission);
                    }
                }
            }
            this.resting = rests;
        }
    }

    /** Brings the emissions to where the root, just placed, is. */
    start(): void {
        this.root.computeWorldMatrix(true);
        for (const {node} of this.nodes) {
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

    /** Brings along the emissions that the root, moved, or a scaling mode, changed, puts elsewhere. */
    follow(): void {
        const flag = this.root.getWorldMatrix().updateFlag;
        const moved = flag !== this.flag;
        this.flag = flag;
        for (const layer of this.layers) {
            const {scalingMode} = layer.system;
            if (moved || scalingMode !== layer.mode) {
                layer.mode = scalingMode;
                layer.emission.follow(scalingMode);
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
        copy.parent = parent;
        const layers = this.layers.length;
        const index = this.nodes.push({node: copy, own: node}) - 1;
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
