import type {TransformNode} from '@babylonjs/core/Meshes/transformNode.js';
import {
    ConeEmitter,
    ConstantColor,
    ConstantValue,
    EmitSubParticleSystem,
    IntervalValue,
    ParticleSystem,
    RenderMode,
    type ParticleEmitter,
} from 'babylon.quarks';
import type {EffectBinding} from './binding.js';
import {buildEffectTree, collectSystems} from './effectTree.js';
import {countChange} from './history.js';

/** How {@link createChildSystem} builds a new system. */
export interface ChildSystemOptions {
    /** The new emitter's name. */
    name?: string;
    /** One-shot burst (sub-emitter target) instead of a looping stream. */
    oneShot?: boolean;
    /** Attach point override — defaults to `parent.emitter`. Lets a new system land as a
     * sibling under a group node instead of nesting under an existing system. */
    parentNode?: TransformNode;
}

/**
 * Creates a child system sharing the parent's scene/texture/blending, parented to the
 * parent emitter (or `options.parentNode` when given) — the Unity pattern where an effect is
 * a hierarchy of systems and groups.
 */
export function createChildSystem(parent: ParticleSystem, options: ChildSystemOptions = {}): ParticleSystem {
    const oneShot = options.oneShot ?? false;
    const child = new ParticleSystem({
        scene: parent.emitter.getScene(),
        duration: oneShot ? 1 : parent.duration,
        looping: !oneShot,
        startLife: new IntervalValue(0.3, oneShot ? 0.6 : 1.2),
        startSpeed: new IntervalValue(1, 3),
        startSize: new IntervalValue(0.05, 0.2),
        startColor: new ConstantColor({r: 1, g: 0.9, b: 0.6, a: 1}),
        emissionOverTime: new ConstantValue(oneShot ? 0 : 30),
        emissionBursts: oneShot
            ? [{time: 0, count: new ConstantValue(8), cycle: 1, interval: 0.01, probability: 1}]
            : [],
        shape: new ConeEmitter({radius: 0.1, angle: Math.PI / 3}),
        renderMode: RenderMode.BillBoard,
        texture: parent.texture ?? undefined,
        transparent: true,
        blendMode: parent.blending,
        worldSpace: true,
    });
    child.emitter.name = options.name ?? (oneShot ? 'sub-emitter' : 'child-system');
    // The editor previews over and over; the stop action is saved, not applied.
    child.ignoreStopAction = true;
    if (oneShot) {
        child.onlyUsedByOther = true;
    }
    child.emitter.parent = options.parentNode ?? parent.emitter;
    return child;
}

/**
 * Strips EmitSubParticleSystem behaviors that point at any of the removed systems, so
 * deleting a sub-emitter target never leaves a dangling reference (which crashes the next
 * update with `reading 'duration'` on the disposed emitter).
 */
export function unlinkSubEmitterReferences(systems: ParticleSystem[], removed: ParticleSystem[]): void {
    const removedEmitters = new Set(removed.map((system) => system.emitter));
    for (const system of systems) {
        const behaviors = system.behaviors;
        for (let i = behaviors.length - 1; i >= 0; i--) {
            const behavior = behaviors[i];
            if (
                behavior instanceof EmitSubParticleSystem &&
                typeof behavior.subParticleSystem === 'object' &&
                removedEmitters.has(behavior.subParticleSystem as ParticleEmitter)
            ) {
                behaviors.splice(i, 1);
            }
        }
    }
}

/** The system that is the effect's main one once `going` are gone; undefined when none can be. */
function mainWithout(binding: EffectBinding, going: ParticleSystem[]): ParticleSystem | undefined {
    if (!going.includes(binding.system)) {
        return binding.system;
    }
    return binding.subSystems.find((s) => !going.includes(s) && !s.onlyUsedByOther);
}

/**
 * Whether a system or a group can be taken out of the effect together with everything under it. The
 * effect's root cannot, and some system that plays by itself has to stay. The main system can go
 * when another such system takes over its role: being main vs. sub is an internal bookkeeping
 * detail (see EffectBinding.promoteToMain), not something that should make one arbitrary track
 * permanently un-deletable in the UI.
 */
export function canRemoveNode(binding: EffectBinding, node: TransformNode): boolean {
    return node !== binding.root && mainWithout(binding, collectSystems(buildEffectTree(node))) !== undefined;
}

/**
 * Disposes a node that {@link canRemoveNode} allows to go, with the systems and groups under it, and
 * takes them out of the binding and out of the sub-emitter behaviors that target them. Takes no undo
 * snapshot: call it inside `binding.apply`, or use {@link removeNode}.
 */
export function dropNode(binding: EffectBinding, node: TransformNode): void {
    const going = collectSystems(buildEffectTree(node));
    const main = mainWithout(binding, going);
    if (main && main !== binding.system) {
        binding.promoteToMain(main);
    }
    unlinkSubEmitterReferences([binding.system, ...binding.subSystems], going);
    for (const system of going) {
        binding.removeSubSystem(system);
        system._renderer?.deleteSystem(system);
        system.dispose();
    }
    if (!node.isDisposed()) {
        node.dispose();
    }
}

/**
 * Removes a system or a group from the effect with everything under it, as one undo step. Returns
 * false, changing nothing, when {@link canRemoveNode} does not allow it.
 */
export function removeNode(binding: EffectBinding, node: TransformNode): boolean {
    if (!canRemoveNode(binding, node)) {
        return false;
    }
    // Never part of a burst of edits, however soon it follows one.
    countChange();
    binding.apply(() => dropNode(binding, node));
    return true;
}
