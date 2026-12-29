import type {DataBuffer} from '@babylonjs/core/Buffers/dataBuffer';
import type {IParticleSystem} from 'quarks.core';
import {bindInstances, sameLayout} from '../instancePack';
import type {ParticleSystem} from '../ParticleSystem';
import {SpriteBatch} from '../SpriteBatch';
import {SIMULATION_STEP} from '../system/SimulationClock';

/**
 * The draw of one system simulated on the GPU: a sprite batch whose instances the simulation's
 * kernels write, bound to the mesh where they are, so none of them passes through the CPU. The
 * instances of two systems lie in two buffers, so each has a batch of its own.
 * @internal
 */
export class GpuSpriteBatch extends SpriteBatch {
    /** The buffer the mesh draws its instances from, while it is a simulation's. */
    private bound: DataBuffer | undefined;
    private drawn = 0;

    /** Nothing is filled here: the mesh draws from an empty pack until a simulation has instances. */
    protected override allocateArrays(): void {}

    /** Whether the batch is free for a system to take. */
    get vacant(): boolean {
        return this.systems.size === 0;
    }

    /**
     * The system, once render settings of it changed that no update has taken up: a paused one goes
     * through none. The kernels write its instances for the settings of now, which may be another
     * batch's to draw.
     */
    get edited(): ParticleSystem | undefined {
        const system = this.systemsToFill()[0] as ParticleSystem | undefined;
        return system?._renderSettingsChanged() ? system : undefined;
    }

    override update(): void {
        const system = this.systemsToFill()[0] as ParticleSystem | undefined;
        // Asked for as before a step: a paused system takes none, and may have been edited.
        const simulation = system?._simulation.current();
        this.drawn = 0;
        if (simulation !== undefined && sameLayout(simulation.layout, this.instanceLayout)) {
            this.drawn = simulation.commit(system!.simulationResidual / SIMULATION_STEP);
        }
        if (this.drawn === 0) {
            this.hide();
            return;
        }
        const instances = simulation!.instances!;
        if (instances !== this.bound) {
            this.bound = instances;
            bindInstances(this.mesh, instances, this.instanceLayout);
            simulation!.onInstancesGone = (gone) => {
                if (gone === this.bound) {
                    this.unbind();
                }
            };
        }
        this.mesh.isVisible = true;
        this.mesh.forcedInstanceCount = this.drawn;
        this.placeDraw(this.mesh, 0, 0, 1);
    }

    override drawnInstances(): number {
        return this.drawn;
    }

    /** Stops drawing at once: the next update may come after the next draw. */
    private unbind(): void {
        this.bound = undefined;
        this.drawn = 0;
        this.hide();
    }

    /** @internal */
    override removeSystem(system: IParticleSystem): void {
        super.removeSystem(system);
        this.unbind();
    }

    /** The mesh no longer draws from the simulation it did. */
    override setupBuffers(): void {
        super.setupBuffers();
        this.bound = undefined;
    }

    override restoreBuffers(): void {
        super.restoreBuffers();
        this.bound = undefined;
    }

    override isSettled(): boolean {
        return !this.mesh.isVisible;
    }
}
