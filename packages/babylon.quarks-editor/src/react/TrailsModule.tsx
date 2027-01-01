import {Texture} from '@babylonjs/core/Materials/Textures/texture.js';
import type {ParticleTrailsParameters, TrailTextureMode} from 'babylon.quarks';
import {ColorGeneratorField} from './ColorGeneratorField.js';
import {ModuleSection, type ModuleProps} from './ModuleSection.js';
import {TextureSelect} from './TextureSelect.js';
import {ValueField} from './ValueField.js';
import {CheckboxField, NumberField, Row, SelectField} from './fields.js';
import type {TextureOption} from './modules.js';

/**
 * The Trails module (Unity's Trails in Particles mode): a ribbon behind each particle, next to what
 * the render mode draws. A system in the Trail render mode is its trails and does without it.
 */
export function TrailsModule({
    binding,
    textureOptions,
    resolveTexture,
}: ModuleProps & {
    /** Texture presets for the trail texture menu. */
    textureOptions?: TextureOption[];
    /** Turns a picked URL into a texture; without it the module loads one itself. */
    resolveTexture?: (url: string) => Texture | null | undefined;
}) {
    const {trails} = binding.system;
    const patch = (change: ParticleTrailsParameters) => binding.apply((s) => (s.trails = {...s.trails, ...change}));
    const flag = (
        label: string,
        name:
            | 'worldSpace'
            | 'dieWithParticles'
            | 'sizeAffectsWidth'
            | 'sizeAffectsLifetime'
            | 'inheritParticleColor'
            | 'depthWrite',
        hintKey?: string
    ) => (
        <Row label={label} hintKey={hintKey}>
            <CheckboxField value={trails![name]} onChange={(v) => patch({[name]: v})} />
        </Row>
    );
    return (
        <ModuleSection
            title="Trails"
            enabled={!!trails}
            defaultOpen={false}
            onToggle={(enabled) => binding.apply((s) => (s.trails = enabled ? {} : undefined))}
        >
            {trails && (
                <>
                    <Row label="Ratio">
                        <NumberField
                            value={trails.ratio}
                            min={0}
                            max={1}
                            step={0.05}
                            onChange={(ratio) => patch({ratio})}
                        />
                    </Row>
                    <ValueField
                        label="Lifetime"
                        hintKey="trails.lifetime"
                        generator={trails.lifetime}
                        min={0}
                        curveMax={1}
                        onChange={(lifetime) => patch({lifetime})}
                    />
                    <Row label="Min vertex distance">
                        <NumberField
                            value={trails.minVertexDistance}
                            min={0}
                            step={0.05}
                            onChange={(minVertexDistance) => patch({minVertexDistance})}
                        />
                    </Row>
                    {flag('World space', 'worldSpace', 'trails.worldSpace')}
                    {flag('Die with particles', 'dieWithParticles')}
                    <Row label="Texture mode">
                        <SelectField<TrailTextureMode>
                            value={trails.textureMode}
                            options={[
                                {value: 'stretch', label: 'Stretch (once, by distance)'},
                                {value: 'distributePerSegment', label: 'Distribute per segment'},
                                {value: 'tile', label: 'Tile (per world unit)'},
                                {value: 'repeatPerSegment', label: 'Repeat per segment'},
                            ]}
                            onChange={(textureMode) => patch({textureMode})}
                        />
                    </Row>
                    <Row label="Texture scale">
                        <NumberField
                            value={trails.textureScale}
                            min={0.01}
                            step={0.1}
                            onChange={(textureScale) => patch({textureScale})}
                        />
                    </Row>
                    {flag('Size affects width', 'sizeAffectsWidth')}
                    {flag('Size affects lifetime', 'sizeAffectsLifetime')}
                    {flag('Inherit particle color', 'inheritParticleColor')}
                    <ColorGeneratorField
                        label="Color over lifetime"
                        generator={trails.colorOverLifetime}
                        noRandom
                        onChange={(colorOverLifetime) => patch({colorOverLifetime})}
                    />
                    <ValueField
                        label="Width over trail"
                        generator={trails.widthOverTrail}
                        min={0}
                        curveMax={2}
                        onChange={(widthOverTrail) => patch({widthOverTrail})}
                    />
                    <ColorGeneratorField
                        label="Color over trail"
                        generator={trails.colorOverTrail}
                        noRandom
                        onChange={(colorOverTrail) => patch({colorOverTrail})}
                    />
                    <Row label="Tessellation">
                        <NumberField
                            value={trails.tessellation}
                            min={0}
                            max={16}
                            step={1}
                            onChange={(v) => patch({tessellation: Math.round(v)})}
                        />
                    </Row>
                    <Row label="Texture" hintKey="trails.texture">
                        <TextureSelect
                            value={trails.texture}
                            textureOptions={textureOptions}
                            loadTexture={(url) =>
                                resolveTexture
                                    ? resolveTexture(url)
                                    : new Texture(url, binding.system.emitter.getScene())
                            }
                            onChange={(texture) => patch({texture})}
                            promptTitle="Trail texture URL"
                            preview
                        />
                    </Row>
                    <Row label="Blend mode">
                        <SelectField
                            value={trails.blendMode}
                            options={[
                                {value: 1, label: 'Additive'},
                                {value: 2, label: 'Alpha blend'},
                                {value: 3, label: 'Subtract'},
                                {value: 4, label: 'Multiply'},
                            ]}
                            onChange={(blendMode) => patch({blendMode})}
                        />
                    </Row>
                    {flag('Depth write', 'depthWrite')}
                </>
            )}
        </ModuleSection>
    );
}
