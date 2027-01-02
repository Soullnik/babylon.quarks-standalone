import type {DemoManifestEntry, DemoSection} from './types';

/** The gallery's order: the showcase first, then the features, each by category. */
export const SECTIONS: readonly {id: DemoSection; title: string; categories: readonly string[]}[] = [
    {id: 'showcase', title: 'Showcase', categories: ['Magic', 'Buffs and auras', 'Performance']},
    {
        id: 'features',
        title: 'Features',
        categories: [
            'Emission and shapes',
            'Motion and forces',
            'Rendering',
            'Textures and materials',
            'Trails',
            'Sub-emitters',
            'Playback and pooling',
            'Effect files',
            'Extending',
            'Performance',
        ],
    },
];

export const demoManifest: DemoManifestEntry[] = [
    {
        key: 'DarkSpellsDemo',
        name: 'Dark Spells',
        module: 'darkSpells',
        section: 'showcase',
        category: 'Magic',
        description:
            'Four spells of a dark action RPG, seen from above, and yours to cast: take the mage over with WASD, a click or a tap, and the foes come for you and get up from every blow. A shower of meteors that set the ground on fire (sheets of flame run up through a still mask), a frozen orb that throws shards and breaks into a ring of ice spikes, a surge of blood drawn out of a crowd and thrown back, and lightning that jumps from foe to foe. Meteors, wounds and strikes play in many places at once with the systems of one (SharedEffect); craters, blood and frost spread by erosion behind a glowing edge.',
        tags: ['SharedEffect', 'erosion', 'gradientMap', 'mask', 'CustomData', 'Beam', 'softParticles'],
        captureAt: 3.9,
    },
    {
        key: 'BlackHoleDemo',
        name: 'Black Hole',
        module: 'blackhole',
        section: 'showcase',
        category: 'Magic',
        description:
            'A black hole seen nearly edge-on: a disk of glowing gas built from geometry, some seventy ribbons swept along spirals round the hole, each turning about its length so the disk has a body from any side (mesh particles, mapUV scroll, gradientMap), its far side bent over and under the shadow by gravity, a thin photon ring with glints, long ribbons thrown up out of the disk, trails of light and faceted rocks orbiting in, and matter falling in, heated by its speed (OrbitOverLife, GravityForce, ColorBySpeed).',
        tags: ['ColorBySpeed', 'GravityForce', 'OrbitOverLife', 'mapUV', 'gradientMap'],
        captureAt: 3,
    },
    {
        key: 'ElectricBallDemo',
        name: 'Electric Ball',
        module: 'electricBall',
        section: 'showcase',
        category: 'Magic',
        description:
            'A ball of lightning drifting over the ground: a flickering core, a web of electricity crackling over it and in it (webs lit for a moment each, overlapping into a net), short bolts cracking out of it (a pivoted card on random frames), strikes to the ground now and then (a one-burst system restarted), and sparks left behind in world space.',
        tags: ['FrameOverLife', 'pivot', 'worldSpace'],
        captureAt: 1.3,
    },
    {
        key: 'LevelUpDemo',
        name: 'Level-Up',
        module: 'levelUp',
        section: 'showcase',
        category: 'Buffs and auras',
        description:
            'One-shot character effect: a magic circle opening on the ground, light gathering there, shafts of light flaring up round the character in waves, shockwaves and dust, spiralling trail ribbons and falling stars.',
        tags: ['Trail', 'OrbitOverLife', 'HorizontalBillBoard'],
        captureAt: 1.2,
    },
    {
        key: 'GpuSimulationDemo',
        name: 'GPU Simulation',
        module: 'gpuSimulation',
        section: 'showcase',
        category: 'Performance',
        description:
            "A spiral galaxy of 300,000 stars simulated in compute shaders (simulationTarget: 'gpu'), up to a million from the panel: two streams drawn in from the rim and round the core by VelocityOverLife, wound into arms, broken up into filaments by a TurbulenceField and dissolving into a bulge of old stars, coloured over life from rim to core, with gas, dust lanes and bright stars in the same stream. Compute shaders take WebGPU (?engine=webgpu, or the button in the panel); on WebGL the same systems run on the CPU with 6,000 stars.",
        tags: ['simulationTarget', 'activeSimulationTarget', 'VelocityOverLife', 'TurbulenceField'],
        captureAt: 3,
        engine: 'webgpu',
    },
    {
        key: 'EmitterShapeDemo',
        name: 'Emitter Shapes',
        module: 'emitterShape',
        section: 'features',
        category: 'Emission and shapes',
        description:
            'Every emitter shape side by side, each labelled: point, sphere, cone, circle, donut, grid and more.',
        tags: ['EmitterShape', 'ConeEmitter', 'GridEmitter'],
        captureAt: 3,
    },
    {
        key: 'EmissionTimingDemo',
        name: 'Emission Timing',
        module: 'emissionTiming',
        section: 'features',
        category: 'Emission and shapes',
        description:
            "One topic at a time: bursts, their waves and the chance of each; start delay, prewarm and a shorter warm-up; playback speed; seeded systems that play out alike; and the stop action with the 'finished' event that starts the next effect.",
        tags: ['emissionBursts', 'startDelay', 'prewarm', 'playbackSpeed', 'seed', 'stopAction'],
        captureAt: 1,
    },
    {
        key: 'FollowObjectDemo',
        name: 'Following Moving Objects',
        module: 'followObject',
        section: 'features',
        category: 'Emission and shapes',
        description:
            'Emitters parented to moving objects: emission over time against emission over distance, world-space wakes and local-space halos.',
        tags: ['emissionOverDistance', 'worldSpace'],
        captureAt: 3,
    },
    {
        key: 'RingBufferDemo',
        name: 'Ring Buffer',
        module: 'ringBuffer',
        section: 'features',
        category: 'Emission and shapes',
        description:
            'Ring Buffer Mode: a full system replaces its oldest particles, which wait paused (boot prints) or looping (pulsing wards) until then.',
        tags: ['ringBufferMode', 'maxParticles'],
        captureAt: 8,
    },
    {
        key: 'VelocityDemo',
        name: 'Velocity and Speed',
        module: 'velocity',
        section: 'features',
        category: 'Motion and forces',
        description:
            'One topic at a time: velocity over life (linear on a curve, orbital, radial, round an offset point); size, spin and colour by speed on fountains that stop at the top; start directions randomised or turned by an angle; and forces picked once per particle or every step, and gravity that scales with a half-size emitter or keeps its strength.',
        tags: [
            'VelocityOverLife',
            'SizeBySpeed',
            'RotationBySpeed',
            'ColorBySpeed',
            'RandomizeDirection',
            'ChangeEmitDirection',
            'ForceOverLife',
        ],
        captureAt: 2,
    },
    {
        key: 'NoiseDemo',
        name: 'Noise and Turbulence',
        module: 'noise',
        section: 'features',
        category: 'Motion and forces',
        description:
            'One topic at a time: rising wisps shaken by Noise, turned, scrolled faster and snapped through a remap curve; streaks each shaken its own way next to a turbulence field the whole cloud flows through, with one octave and three; and sparks from swinging emitters left behind, thrown along at birth or carried along by InheritVelocity.',
        tags: ['Noise', 'TurbulenceField', 'InheritVelocity'],
        captureAt: 2,
    },
    {
        key: 'ForceSpaceDemo',
        name: 'Force Space',
        module: 'forceSpace',
        section: 'features',
        category: 'Motion and forces',
        description:
            'Two tipping nozzles: a world-space gravity keeps pulling their sparks down, a local-space thrust turns with its nozzle.',
        tags: ['ApplyForce', 'ForceOverLife'],
        captureAt: 3,
    },
    {
        key: 'LimitVelocityAxesDemo',
        name: 'Limit Velocity Axes',
        module: 'limitVelocityAxes',
        section: 'features',
        category: 'Motion and forces',
        description:
            'Limit Velocity over Lifetime: one speed limit keeps a burst round, Separate Axes in local space flatten it into a leaning disc.',
        tags: ['LimitSpeedOverLife'],
        captureAt: 3,
    },
    {
        key: 'BillboardDemo',
        name: 'Render Modes',
        module: 'billboard',
        section: 'features',
        category: 'Rendering',
        description:
            'Every render mode doing what it is for, each on a labelled pad: billboards (smoke), stretched billboards (sparks), horizontal (ripples), vertical (flames), lit mesh particles (ice crystals), trails (ribbons) and a beam (a bolt between two points).',
        tags: ['RenderMode', 'StretchedBillBoard', 'Mesh', 'Trail', 'Beam'],
        captureAt: 2,
    },
    {
        key: 'RendererOptionsDemo',
        name: 'Renderer Options',
        module: 'rendererOptions',
        section: 'features',
        category: 'Rendering',
        description:
            'Eight pairs, option off on the left and on on the right: sort mode on light and dark smoke, align to direction on ice shards, min/max on-screen particle size, shape vs hierarchy scaling under a scaled parent, render face on tumbling leaves, render alignment on magic circles, billboard rings laid on the ground by render alignment, and flame tongues mirrored at random by flip. On WebGPU (?engine=webgpu, or the button in the panel) a switch simulates them all in compute shaders, sorted smoke included.',
        tags: ['sortMode', 'simulationTarget', 'renderAlignment', 'scalingMode', 'flip'],
        captureAt: 3,
    },
    {
        key: 'BlendingDemo',
        name: 'Blending and Material Colour',
        module: 'blending',
        section: 'features',
        category: 'Rendering',
        description:
            'One topic at a time: the same smoke in five blend modes rising from a bright horizon into a dark sky (premultiplied draws smoke that covers and a glow that adds from one map), the material colour, its scale and the particle colour left out, leaves cut out by an alpha test against blended ones, soft particles fading before the floor and pillars, and a sorting fudge that keeps the smoke over a nearer glow.',
        tags: [
            'blendMode',
            'premultipliedMap',
            'materialColor',
            'particleColor',
            'alphaTest',
            'softParticles',
            'sortingFudge',
        ],
        captureAt: 3,
    },
    {
        key: 'WaterAndGlassDemo',
        name: 'Water and Glass',
        module: 'waterAndGlass',
        section: 'features',
        category: 'Rendering',
        description:
            "Particles sorted by distance among the scene's own transparent meshes: a pane of glass turning between two columns of smoke, and a basin with smoke under its water and over it, all four systems of one batch. Switch sortWithSceneMeshes off and Babylon draws the glass and the water over every particle, those in front of them too.",
        tags: ['sortWithSceneMeshes', 'renderOrder'],
        captureAt: 1,
    },
    {
        key: 'MeshParticlesDemo',
        name: 'Mesh Particles',
        module: 'meshParticles',
        section: 'features',
        category: 'Rendering',
        description:
            "One topic at a time: ice and blood spikes bursting out of the ground, a texture coloured by a ramp with lit edges (gradientMap, rim); shards solid and fading along their own vertex colours; plates spun about the mesh's Z or an axis from their direction; tilted leaves spun about their own axis or keeping their tilt ('angles' integration); and leaves from a turning emitter, turning with it or upright in the world.",
        tags: ['instancingColors', 'rotationAxis', 'Rotation3DOverLife', 'renderAlignment'],
        captureAt: 0.8,
    },
    {
        key: 'ImageProcessingDemo',
        name: 'Image Processing',
        module: 'imageProcessing',
        section: 'features',
        category: 'Rendering',
        description:
            "The scene's tone mapping, exposure, contrast and vignette on the particles, as on its meshes; the right flame opts out with applyImageProcessing: false.",
        tags: ['applyImageProcessing', 'tone mapping'],
        captureAt: 3,
    },
    {
        key: 'MeshMaterialDemo',
        name: 'Mesh Particles with a Material',
        module: 'meshMaterial',
        section: 'features',
        category: 'Rendering',
        description:
            'Mesh particles drawn with a Babylon material: gold coins with an environment map thrown up, tumbling, falling and bouncing on the floor through a collision plane.',
        tags: ['Mesh', 'material', 'Rotation3DOverLife', 'ApplyCollision'],
        captureAt: 3,
    },
    {
        key: 'TextureEffectsDemo',
        name: 'Texture Effects',
        module: 'textureEffects',
        section: 'features',
        category: 'Textures and materials',
        description:
            'A spiral of light climbing a pillar (mapUV scroll), one greyscale fire sheet burning as fire, ice, poison or arcane (gradientMap, switch it in the panel), smoke burning away through a mask (erosion), a bolt reaching out and back (a mask on UV channel 1), fire rising through a still shape (mask), and fire puffs that each dissolve, colour and texture themselves from their own custom data (CustomData and bind).',
        tags: ['mapUV', 'gradientMap', 'erosion', 'mask', 'CustomData'],
        captureAt: 2,
    },
    {
        key: 'FlipbooksDemo',
        name: 'Flipbooks',
        module: 'flipbooks',
        section: 'features',
        category: 'Textures and materials',
        description:
            'One topic at a time: a sheet played once over life, three times (cycles), at a frame rate, and once then held; a sheet of four glyphs played whole, by one row, by a random row per particle and a random frame per tick; slow smoke frame by frame against crossfaded frames (blendTiles), beside one row that crossfades in a loop; and a puff of smoke that plays once and ends on its last frame beside a flame that goes round, its last frame fading into the first.',
        tags: ['FrameOverLife', 'cycles', 'fps', 'rowLength', 'randomRow', 'blendTiles', 'loop'],
        captureAt: 2,
    },
    {
        key: 'AuraTrailDemo',
        name: 'Aura and Weapon Trail',
        module: 'auraTrail',
        section: 'features',
        category: 'Textures and materials',
        description:
            'An aura round a character, a crown of tongues on a band mesh breathing through uvDistortion and faded where it faces you (rim), and a swinging blade whose trail is swept along its length (sideAxis).',
        tags: ['uvDistortion', 'rim', 'sideAxis', 'Trail'],
        captureAt: 2,
    },
    {
        key: 'SequencerDemo',
        name: 'Texture Sequencer',
        module: 'sequencer',
        section: 'features',
        category: 'Textures and materials',
        description: 'Ten thousand particles moving into the shape of an image, then of another.',
        tags: ['TextureSequencer', 'ApplySequences'],
        captureAt: 6.5,
    },
    {
        key: 'TrailDemo',
        name: 'Trails and Collision',
        module: 'trail',
        section: 'features',
        category: 'Trails',
        description:
            'Sparks thrown up in bursts, each a trail white-hot at its head and cooling down its length (ColorOverLength, WidthOverLength), falling and bouncing on the floor through a collision plane; and billboards and meshes drawn with a trail behind each (trails).',
        tags: ['Trail', 'trails', 'ColorOverLength', 'WidthOverLength', 'ApplyCollision'],
        captureAt: 0.6,
    },
    {
        key: 'TrailTextureDemo',
        name: 'Trail Texture Modes and Sampling',
        module: 'trailTexture',
        section: 'features',
        category: 'Trails',
        description:
            'Five trails of a moving emitter: the texture stretched by distance, distributed per segment, tiled per world unit with a minimum vertex distance and a lifetime, repeated per segment; and a teleporting emitter cleared with clearTrails().',
        tags: ['textureMode', 'clearTrails'],
        captureAt: 4.3,
    },
    {
        key: 'TrailSurfaceDemo',
        name: 'Surface Trails and Mesh UV2',
        module: 'trailSurface',
        section: 'features',
        category: 'Trails',
        description:
            'Trails shed from a spinning torus knot through a MeshSurfaceEmitter, smoothed and recorded in world space; and mesh-particle ripples whose map scrolls over a radial second UV set through a gradient map.',
        tags: ['MeshSurfaceEmitter', 'instancingUVs2'],
        captureAt: 3,
    },
    {
        key: 'SubEmitterDemo',
        name: 'Sub Emitter',
        module: 'subEmitter',
        section: 'features',
        category: 'Sub-emitters',
        description:
            'Fireworks from sub emitters built in code: rockets shed sparks while they fly (Birth) and carry a glow that goes out as they burst (Birth, dies with parent), burst into a shell in their own colour and flash where they die (Death, inherit colour), and some shell sparks crackle as they burn out (Death with a probability).',
        tags: ['EmitSubParticleSystem', 'SubParticleEmitMode', 'inherit', 'dieWithParent'],
        captureAt: 3.5,
    },
    {
        key: 'PooledHitsDemo',
        name: 'Pooled One-Shot Hits',
        module: 'pooledHits',
        section: 'features',
        category: 'Playback and pooling',
        description:
            'One hit effect cloned by an EffectPool and played on six targets in turn without allocating; QuarksUtil.getDuration paces the hits and emissionMultiplier makes every third one heavier.',
        tags: ['EffectPool', 'emissionMultiplier'],
        captureAt: 1.2,
    },
    {
        key: 'BurningFieldDemo',
        name: 'Burning Field',
        module: 'burningField',
        section: 'features',
        category: 'Playback and pooling',
        description:
            'One fire of four particle systems played on 25 tiles at once by a SharedEffect: each tile catches when the front reaches it, burns by its own clock and lives out its last flames once stopped, for the systems and the draws of one fire.',
        tags: ['SharedEffect', 'EffectPlay'],
        captureAt: 2,
    },
    {
        key: 'ScriptedHitsDemo',
        name: 'Scripted Hits',
        module: 'scriptedHits',
        section: 'features',
        category: 'Playback and pooling',
        description:
            "Volleys of 25 hits on a 5×5 field from one effect: a driver system that draws nothing (rendererEnabled: false) places a particle on each cell from code (emitParticles with a position), and each particle starts the hit's layers as Birth sub emitters, so 25 hits cost the systems and draw calls of one.",
        tags: ['emitParticles', 'rendererEnabled', 'EmitSubParticleSystem'],
        captureAt: 0.5,
    },
    {
        key: 'TimelineDemo',
        name: 'Timeline (QuarksPrefab)',
        module: 'timeline',
        section: 'features',
        category: 'Playback and pooling',
        description:
            'A charge, a release burst and lingering smoke scheduled on a QuarksPrefab timeline that advances with the scene; the end of the timeline lets particles die out, and every other blast plays in slow motion through timeScale.',
        tags: ['QuarksPrefab', 'timeScale'],
        captureAt: 1.4,
    },
    {
        key: 'LoadingEffectsDemo',
        name: 'Loading Effects',
        module: 'loadingEffects',
        section: 'features',
        category: 'Effect files',
        description:
            'One topic at a time: three effect files loaded together by QuarksLoader.loadAll; an effect built in code beside the same effect saved with serializeEffect and loaded back from its JSON; and one loaded effect with copies made by QuarksUtil.instantiate, sharing its textures and batches.',
        tags: ['QuarksLoader', 'loadAll', 'serializeEffect', 'loadFromJSON', 'instantiate'],
        captureAt: 0.6,
    },
    {
        key: 'CustomPluginDemo',
        name: 'Custom Plugin',
        module: 'customPlugin',
        section: 'features',
        category: 'Extending',
        description:
            'A behaviour of your own, registered with loadPlugin as docs/EXTENDING.md describes: a travelling wave that lifts and colours a grid of sparks; it shows in the editor and saves with the effect. On WebGPU (?engine=webgpu, or the button in the panel) a switch simulates it in compute shaders, by the WGSL the behaviour has beside its JavaScript.',
        tags: ['loadPlugin', 'Behavior', 'BehaviorWGSL', 'simulationTarget'],
        captureAt: 3,
    },
    {
        key: 'CullingDemo',
        name: 'Culling and Layers',
        module: 'culling',
        section: 'features',
        category: 'Performance',
        description:
            'One topic at a time: three clocks whose comets are moved off screen every few seconds, a mark on each face showing where a comet that never stopped is: one keeps running, one pauses and falls behind its mark, one pauses and catches up (cullingMode); and fountains on camera layers 1 and 2, the camera set in the panel to draw both or one (layers.mask, camera.layerMask).',
        tags: ['cullingMode', 'layerMask', 'layers'],
        captureAt: 9.5,
    },
    {
        key: 'MuzzleFlashDemo',
        name: 'Muzzle Flash Performance',
        module: 'muzzleFlash',
        section: 'features',
        category: 'Performance',
        description:
            'A hundred guns firing in waves, six one-shot systems each: six hundred systems drawn in a handful of batches, one per kind of layer.',
        tags: ['BatchedRenderer', 'batching'],
        captureAt: 0.5,
    },
];

/** The viewer page on `demo`, on the engine the demo is about; relative to the site's root. */
export function demoPage(demo: DemoManifestEntry): string {
    return `babylonDemo.html${demo.engine ? `?engine=${demo.engine}` : ''}#${demo.key}`;
}

/** `examples/public/previews/<file>.png`: the key in kebab case, without "Demo". */
export function previewFile(key: string): string {
    return (
        key
            .replace(/Demo$/u, '')
            .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
            .toLowerCase() + '.png'
    );
}
