import {EmitSubParticleSystem, type IParticleSystem} from 'quarks.core';
import {OrderedSubset} from './orderedSubset';
import type {ParticleSystem} from './ParticleSystem';

/** A system in the {@link UpdateOrder}. @internal */
export interface UpdateSlot {
    readonly system: IParticleSystem;
    /** Whether its emitter is enabled, its parents included; the frame passes a sleeping one over. */
    awake: boolean;
    /** Where it stands among the systems in the order they were added. */
    readonly added: number;
    /** The systems its behaviors emit into, whether the renderer holds them or not. */
    targets: readonly IParticleSystem[];
    /** {@link added} of the system it was reached from, and when; null until it has a place. */
    place: {readonly root: number; readonly reached: number} | null;
}

/**
 * Below zero when `a` is stepped before `b`. One without a place yet counts as it does on its own,
 * linked to no other.
 * @internal
 */
export function compareSteps(a: UpdateSlot, b: UpdateSlot): number {
    return (b.place?.root ?? b.added) - (a.place?.root ?? a.added) || (b.place?.reached ?? 0) - (a.place?.reached ?? 0);
}

const NO_TARGETS: readonly IParticleSystem[] = [];

/**
 * The order a renderer steps its systems in, so that one emitting into another comes first.
 *
 * A sub emitter's particles are created by its parent's behaviors, part way through the parent's
 * step. A sub system updated before its parent has already fixed the list of particles it will run
 * behaviors over, so those new particles are drawn that frame with nothing but their start values:
 * white where a colour curve would have coloured them, at their start size, sitting at the point
 * they were born.
 *
 * The order is depth first over "emits into" links from each system in turn, recording each once
 * all the systems it feeds have been, then reversed: a system lands ahead of everything it emits
 * into, however deep the chain. A cycle cannot be satisfied by any order; it is left as found.
 * Where a system stands hangs on the systems linked to it alone, asleep or awake, so a change
 * places those again and no other, and a frame walks the awake ones only.
 * @internal
 */
export class UpdateOrder<S extends UpdateSlot> {
    private readonly awake = new OrderedSubset<S>(compareSteps);
    /** By system, those that emit into it. */
    private readonly feeders = new Map<IParticleSystem, Set<S>>();
    /** Whose links may have changed since they were read. */
    private readonly unread = new Set<S>();
    /** Whose place may have changed with a link of theirs. */
    private readonly displaced = new Set<S>();

    /** @param slotOf - The systems the renderer holds. */
    constructor(private readonly slotOf: ReadonlyMap<IParticleSystem, S>) {}

    /** Reads the slot's links again before the next update; a slot has its first place from there. */
    relink(slot: S): void {
        this.unread.add(slot);
    }

    /** Called when {@link UpdateSlot.awake} changed. */
    wokenOrAsleep(slot: S): void {
        if (slot.place) {
            this.awake.set(slot, slot.awake);
        }
        if (slot.awake) {
            this.unread.add(slot);
        }
    }

    /** Called once the renderer has let the system go. */
    remove(slot: S): void {
        if (slot.place) {
            this.awake.set(slot, false);
        }
        for (const feeder of this.feeders.get(slot.system) ?? []) {
            this.displaced.add(feeder);
        }
        this.link(slot, NO_TARGETS);
        this.unread.delete(slot);
        this.displaced.delete(slot);
    }

    clear(): void {
        this.awake.items.length = 0;
        this.feeders.clear();
        this.unread.clear();
        this.displaced.clear();
    }

    /** Settles what changed since the last update. During one, the places stay as they are. */
    settle(): void {
        if (this.unread.size === 0 && this.displaced.size === 0) {
            return;
        }
        // A link is a plain field of a behavior, and nothing tells when it is set: with any change
        // the awake ones are read again too, few beside the sleeping ones, read as they wake.
        for (const slot of this.awake.items) {
            this.unread.add(slot);
        }
        for (const slot of this.unread) {
            const targets = targetsOf(slot.system as ParticleSystem);
            const same =
                targets.length === slot.targets.length && targets.every((target, i) => target === slot.targets[i]);
            if (!same) {
                this.link(slot, targets);
            }
            if (!same || !slot.place) {
                this.displaced.add(slot);
            }
        }
        this.unread.clear();
        this.placeDisplaced();
    }

    /** The awake system to step first. */
    first(): S | undefined {
        return this.awake.items[0];
    }

    /** The awake system to step after `slot`, whatever its step has woken, put to sleep or removed. */
    after(slot: S): S | undefined {
        return this.awake.after(slot);
    }

    private link(slot: S, targets: readonly IParticleSystem[]): void {
        for (const target of slot.targets) {
            const feeders = this.feeders.get(target);
            feeders?.delete(slot);
            if (feeders?.size === 0) {
                this.feeders.delete(target);
            }
            const held = this.slotOf.get(target);
            if (held) {
                this.displaced.add(held);
            }
        }
        slot.targets = targets;
        for (const target of targets) {
            const feeders = this.feeders.get(target);
            if (feeders) {
                feeders.add(slot);
            } else {
                this.feeders.set(target, new Set([slot]));
            }
        }
    }

    /** Places the {@link displaced} and all they are linked to, through others too. */
    private placeDisplaced(): void {
        const linked = new Set(this.displaced);
        this.displaced.clear();
        for (const each of linked) {
            for (const target of each.targets) {
                const held = this.slotOf.get(target);
                if (held) {
                    linked.add(held);
                }
            }
            for (const feeder of this.feeders.get(each.system) ?? []) {
                linked.add(feeder);
            }
        }
        // All out before any is in: two parted systems can have the same place, one old and one new.
        for (const each of linked) {
            if (each.place) {
                this.awake.set(each, false);
                each.place = null;
            }
        }
        for (const root of [...linked].sort((a, b) => a.added - b.added)) {
            let reached = 0;
            const visit = (each: S): void => {
                if (!linked.delete(each)) {
                    return;
                }
                for (const target of each.targets) {
                    const held = this.slotOf.get(target);
                    if (held) {
                        visit(held);
                    }
                }
                each.place = {root: root.added, reached: reached++};
                if (each.awake) {
                    this.awake.set(each, true);
                }
            };
            visit(root);
        }
    }
}

function targetsOf(system: ParticleSystem): readonly IParticleSystem[] {
    let targets: IParticleSystem[] | undefined;
    for (const behavior of system.behaviors ?? []) {
        const target = behavior instanceof EmitSubParticleSystem ? behavior.targetSystem : undefined;
        if (target) {
            (targets ??= []).push(target);
        }
    }
    return targets ?? NO_TARGETS;
}
