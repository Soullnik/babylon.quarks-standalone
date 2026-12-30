import type {Texture} from '@babylonjs/core/Materials/Textures/texture.js';
import type {TransformNode} from '@babylonjs/core/Meshes/transformNode.js';
import {type ParticleSystem, RenderMode} from 'babylon.quarks';
import React, {useEffect, useSyncExternalStore} from 'react';
import {EffectBinding} from '../core/binding.js';
import {
    AttractorModule,
    CollisionModule,
    ColorBySpeedModule,
    EmitDirectionModule,
    ForceOverLifeModule,
    GravityModule,
    InheritVelocityModule,
    LimitSpeedOverLifeModule,
    NoiseModule,
    OrbitOverLifeModule,
    Rotation3DOverLifeModule,
    RotationBySpeedModule,
    RotationOverLifeModule,
    SequencesModule,
    SizeBySpeedModule,
    SpeedOverLifeModule,
    TextureSheetModule,
    TurbulenceModule,
    VelocityOverLifeModule,
    WidthOverTrailModule,
} from './behaviorModules.js';
import type {GeometryData, GeometryOption, TextureOption} from './modules.js';
import {
    ColorOverLifeModule,
    EmissionModule,
    MainModule,
    RendererModule,
    ShapeModule,
    SizeOverLifeModule,
} from './modules.js';
import {ObjectModule} from './ObjectModule.js';
import {SubEmittersModule} from './SubEmittersModule.js';
import {theme} from './theme.js';
import {TrailsModule} from './TrailsModule.js';

/** Props of {@link EffectEditor}. */
export interface EffectEditorProps {
    /** The effect the modules edit. */
    binding: EffectBinding;
    /** Currently selected system, lifted up so the timeline panel and this module stack agree. */
    selectedSystem: ParticleSystem;
    /** The node the Object module edits the transform of. */
    gizmoTargetNode: TransformNode;
    /** The Object module's title for that node. */
    gizmoTargetLabel: string;
    /** Texture presets offered in the Renderer module (host supplies the loader). */
    textureOptions?: TextureOption[];
    /** Mesh presets offered for the Mesh render mode (host supplies the geometry buffers). */
    geometryOptions?: GeometryOption[];
    /** Host texture loader for picked URLs; a plain `Texture` is made without it. */
    resolveTexture?: (url: string) => Texture | null | undefined;
    /** Host loader for "Load from file…" in the Mesh render mode (e.g. a GLB importer). */
    resolveGeometry?: (file: File) => Promise<GeometryData>;
}

/**
 * Shuriken-style effect editor: a stacked module inspector for the selected system.
 * Embed it anywhere React runs — the standalone examples page or a BabylonJS Editor plugin.
 * Module order mirrors Unity's Particle System inspector.
 */
export const EffectEditor = React.memo(function EffectEditor(props: EffectEditorProps) {
    useSyncExternalStore(
        (onStoreChange) => props.binding.subscribe(onStoreChange),
        () => props.binding.getRevision()
    );
    const allSystems = [props.binding.system, ...props.binding.subSystems];
    // Selection survives re-renders but falls back to root if the system was removed/replaced.
    const activeSystem = allSystems.includes(props.selectedSystem) ? props.selectedSystem : props.binding.system;

    // Inspector edits go through a per-system binding; changes route into the root
    // binding's undo history and re-render via the subscription below.
    const binding = React.useMemo(() => {
        if (activeSystem === props.binding.system) {
            return props.binding;
        }
        const nested = new EffectBinding(activeSystem);
        nested.onBeforeChange = () => props.binding.onBeforeChange?.();
        return nested;
    }, [props.binding, activeSystem]);
    // A sub-system edit is a change of the whole effect: the host's undo buttons, timeline and
    // wireframes all listen to the root binding.
    useEffect(
        () => (binding === props.binding ? undefined : binding.subscribe(() => props.binding.markChanged())),
        [binding, props.binding]
    );
    useSyncExternalStore(
        (onStoreChange) => binding.subscribe(onStoreChange),
        () => binding.getRevision()
    );

    const gizmoTargetIsEmitter = allSystems.some((s) => s.emitter === props.gizmoTargetNode);

    return (
        <div style={{fontFamily: theme.font, color: theme.text}}>
            <ObjectModule
                node={props.gizmoTargetNode}
                label={props.gizmoTargetLabel}
                onBeforeChange={() => props.binding.onBeforeChange?.()}
                onChanged={() => props.binding.markChanged()}
            />
            {!gizmoTargetIsEmitter && (
                <div style={{fontSize: 11, color: theme.textDim, margin: '0 0 10px', lineHeight: 1.45}}>
                    Modules below edit <strong>{activeSystem.emitter.name || 'particle system'}</strong>. Select its
                    emitter in the timeline to move it with the gizmo.
                </div>
            )}
            <MainModule binding={binding} />
            <EmissionModule binding={binding} />
            <ShapeModule binding={binding} />
            <EmitDirectionModule binding={binding} />
            <VelocityOverLifeModule binding={binding} />
            <SpeedOverLifeModule binding={binding} />
            <LimitSpeedOverLifeModule binding={binding} />
            <InheritVelocityModule binding={binding} />
            <ForceOverLifeModule binding={binding} />
            <GravityModule binding={binding} />
            <AttractorModule binding={binding} />
            <OrbitOverLifeModule binding={binding} />
            <ColorOverLifeModule binding={binding} />
            <ColorBySpeedModule binding={binding} />
            <SizeOverLifeModule binding={binding} />
            <SizeBySpeedModule binding={binding} />
            <RotationOverLifeModule binding={binding} />
            <Rotation3DOverLifeModule binding={binding} />
            <RotationBySpeedModule binding={binding} />
            <NoiseModule binding={binding} />
            <TurbulenceModule binding={binding} />
            <CollisionModule binding={binding} />
            <WidthOverTrailModule binding={binding} />
            {activeSystem.renderMode !== RenderMode.Trail && (
                <TrailsModule
                    binding={binding}
                    textureOptions={props.textureOptions}
                    resolveTexture={props.resolveTexture}
                />
            )}
            <SubEmittersModule binding={binding} rootBinding={props.binding} />
            <TextureSheetModule binding={binding} />
            <SequencesModule binding={binding} textureOptions={props.textureOptions} />
            <RendererModule
                binding={binding}
                textureOptions={props.textureOptions}
                geometryOptions={props.geometryOptions}
                resolveTexture={props.resolveTexture}
                resolveGeometry={props.resolveGeometry}
            />
        </div>
    );
});
