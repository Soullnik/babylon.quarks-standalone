import type {Effect} from '@babylonjs/core/Materials/effect';
import {Observable} from '@babylonjs/core/Misc/observable';
import type {RenderMode} from './batchSettings';

/**
 * A shader program a batch of a {@link BatchedRenderer} compiled, from
 * {@link BatchedRenderer.onProgramCompiledObservable}. For diagnostics: the defines and the
 * program's name are not part of the library's contract and change between releases.
 */
export interface ProgramCompiledInfo {
    /** The Babylon effect being compiled. */
    effect: Effect;
    /** The render mode of the batch that asked for it. */
    renderMode: RenderMode;
    /** The emitter names of the systems it was compiled for. */
    systems: readonly string[];
    /**
     * True when {@link BatchedRenderer.warmUp} asked for it, or a draw did while a warm-up was
     * waiting on the batch; false when a draw did otherwise.
     */
    warmUp: boolean;
    /** Its preprocessor defines, without `#define`. */
    defines: readonly string[];
}

/** What {@link BatchedRenderer.warmUp} did. */
export interface WarmUpReport {
    /** Programs the call compiled. */
    compiled: number;
    /** Programs the systems draw with that were already compiled. */
    cached: number;
}

/** Options of {@link BatchedRenderer.warmUp}. */
export interface WarmUpOptions {
    /**
     * Stops waiting when aborted: the promise rejects with the signal's reason. What was compiled
     * stays compiled. Pair it with `AbortSignal.timeout()` when a texture may never load.
     */
    signal?: AbortSignal;
}

/** Who asked for the programs being compiled now. @internal */
export interface ProgramRequest {
    renderMode: RenderMode;
    systems: () => readonly string[];
    /** The warm-up asking, which counts the programs it compiled; null for a draw. */
    warmUp: WarmUpReport | null;
}

/**
 * The programs a renderer's batches compiled, each held by one reference of its own. Babylon
 * frees a program when nothing holds it, and a batch that has stayed empty a while is disposed
 * with its material, so an effect that plays again later could compile again in the frame it is
 * drawn. As Unity keeps a shader variant loaded with its shader rather than with the
 * material that first used it, the renderer keeps them until it is disposed or
 * {@link BatchedRenderer.releasePrograms} is called.
 * @internal
 */
export class ProgramCache {
    private readonly held = new Set<Effect>();
    private observable: Observable<ProgramCompiledInfo> | null = null;

    get onProgramCompiled(): Observable<ProgramCompiledInfo> {
        return (this.observable ??= new Observable<ProgramCompiledInfo>());
    }

    /** How many programs are held. */
    get size(): number {
        return this.held.size;
    }

    has(effect: Effect): boolean {
        return this.held.has(effect);
    }

    /**
     * Holds `effect`, which a batch's material has just created or taken from the engine's cache.
     * Must be called synchronously after the material asked for it, while the reference the
     * material took is the only one a new program has.
     */
    hold(effect: Effect, request: ProgramRequest): void {
        if (this.held.has(effect)) {
            return;
        }
        // The engine gives a new program one reference and adds one for each later request with
        // the same key, so a program seen with one reference has just been made. Babylon has no
        // public way to hold an effect: a second createEffect with a rebuilt key would compile a
        // copy if the key came out different.
        const created = effect._refCount === 1;
        this.held.add(effect);
        effect._refCount++;
        if (!created) {
            return;
        }
        if (request.warmUp) {
            request.warmUp.compiled++;
        }
        const observable = this.observable;
        if (observable?.hasObservers()) {
            observable.notifyObservers({
                effect,
                renderMode: request.renderMode,
                systems: request.systems(),
                warmUp: request.warmUp !== null,
                defines: effect.defines
                    .split('\n')
                    .map((line) => line.replace(/^#define\s+/, '').trim())
                    .filter((line) => line !== ''),
            });
        }
    }

    /** Gives back every reference held; a program no material uses any more is freed. */
    release(): void {
        for (const effect of this.held) {
            effect.dispose();
        }
        this.held.clear();
    }

    dispose(): void {
        this.release();
        this.observable?.clear();
        this.observable = null;
    }
}
