import {Matrix4, Vector3, Vector4} from 'quarks.core';
import type {SpawnOverrides} from './ParticleSpawner';

/** An `emitParticles` call as it was made, with the values it was given rather than their objects. */
interface QueuedEmit {
    count: number;
    readonly matrix: Matrix4;
    hasOverrides: boolean;
    readonly overrides: SpawnOverrides;
    readonly position: Vector3;
    readonly velocity: Vector3;
    readonly worldPosition: Vector3;
    readonly worldVelocity: Vector3;
    readonly color: Vector4;
}

function emptyEmit(): QueuedEmit {
    return {
        count: 0,
        matrix: new Matrix4(),
        hasOverrides: false,
        overrides: {
            position: undefined,
            addShapePosition: false,
            velocity: undefined,
            worldPosition: undefined,
            worldVelocity: undefined,
            life: undefined,
            size: undefined,
            color: undefined,
        },
        position: new Vector3(),
        velocity: new Vector3(),
        worldPosition: new Vector3(),
        worldVelocity: new Vector3(),
        color: new Vector4(),
    };
}

/**
 * Calls of `ParticleSystem.emitParticles` that are to be made later. The entries are kept for the
 * next ones, so a system that queues some every step allocates nothing once it has as many.
 */
export class EmitQueue {
    private readonly entries: QueuedEmit[] = [];
    private length = 0;

    /** Keeps a call, copying what it was given. */
    add(count: number, matrix: Matrix4, overrides: SpawnOverrides | undefined): void {
        const entry = (this.entries[this.length++] ??= emptyEmit());
        entry.count = count;
        entry.matrix.copy(matrix);
        entry.hasOverrides = overrides !== undefined;
        if (overrides !== undefined) {
            const kept = entry.overrides;
            kept.addShapePosition = overrides.addShapePosition;
            kept.position = overrides.position && entry.position.copy(overrides.position);
            kept.velocity = overrides.velocity && entry.velocity.copy(overrides.velocity);
            kept.worldPosition = overrides.worldPosition && entry.worldPosition.copy(overrides.worldPosition);
            kept.worldVelocity = overrides.worldVelocity && entry.worldVelocity.copy(overrides.worldVelocity);
            kept.life = overrides.life;
            kept.size = overrides.size;
            kept.color = overrides.color && entry.color.copy(overrides.color);
        }
    }

    /** Has `emit` make the calls, in order, with any it adds itself, and forgets them. */
    flush(emit: (count: number, matrix: Matrix4, overrides: SpawnOverrides | undefined) => void): void {
        for (let i = 0; i < this.length; i++) {
            const entry = this.entries[i];
            emit(entry.count, entry.matrix, entry.hasOverrides ? entry.overrides : undefined);
        }
        this.length = 0;
    }

    /** Forgets the calls. */
    clear(): void {
        this.length = 0;
    }
}
