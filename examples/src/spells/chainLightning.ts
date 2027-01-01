import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {
    ConeEmitter,
    ConstantValue,
    FrameOverLife,
    IntervalValue,
    type ParticleSystem,
    RenderMode,
    SphereEmitter,
} from 'babylon.quarks';
import {kenneySheet} from '../shared/textures';
import type {DemoContext} from '../types';
import type {Arena, Figure} from './arena';
import {type SpellKit, spellSheet, type Timeline} from './kit';

const JUMP = 0.12;
/** Bolts drawn at once at most: a jump lives a few jumps long. */
const BOLTS = 5;

/** One jump of the lightning: beams between two points that can be put anywhere. */
interface Bolt {
    from: TransformNode;
    to: TransformNode;
    systems: ParticleSystem[];
}

/** `foes`, each the nearest left to the one before it, the first to `aim`. */
function chainFrom(aim: BVector3, foes: readonly Figure[]): Figure[] {
    const left = [...foes];
    const chain: Figure[] = [];
    for (let at = aim; left.length > 0; at = chain[chain.length - 1].root.position) {
        const far = left.map((foe) => BVector3.Distance(foe.root.position, at));
        chain.push(...left.splice(far.indexOf(Math.min(...far)), 1));
    }
    return chain;
}

/**
 * Chain lightning: beams (`RenderMode.Beam`) from the caster's hand to a foe and on from foe to foe, each a
 * hot thread, a second one apart from it and a wide violet glow, all jumping between the eight bolts
 * of a sheet; and where it strikes, a shared effect: webs of electricity crackling over the body,
 * arcs over the ground, sparks that fall and a scorch.
 */
export function createChainLightning(kit: SpellKit, arena: Arena, ctx: DemoContext) {
    const {scene} = kit;
    const flicker = [
        [0, 1],
        [0.22, 0.45],
        [0.3, 1],
        [0.55, 0.5],
        [0.62, 0.85],
        [1, 0],
    ] as const;

    const bolts: Bolt[] = Array.from({length: BOLTS}, (_, i) => {
        const from = new TransformNode(`Bolt ${i + 1}`, scene);
        const to = new TransformNode(`Bolt ${i + 1} end`, scene);
        const systems = (
            [
                ['Glow', 2.6, '#5a3cff', 0.5, 1.2, 1],
                ['Second thread', 1.5, '#8f7dff', 0.7, 2, 2],
                ['Thread', 1, '#dcd6ff', 1, 3.6, 3],
            ] as const
        ).map(([name, width, color, opacity, gain, order]) => {
            const system = kit.layer(from, name, {
                texture: kit.texture('bolts'),
                ...spellSheet('bolts'),
                life: 0.42,
                size: width,
                color,
                opacity,
                gain,
                alpha: flicker,
                startTileIndex: new IntervalValue(0, 8),
                renderMode: RenderMode.Beam,
                renderOrder: order + 2,
            });
            system.addBehavior(new FrameOverLife(new ConstantValue(0), {fps: 24, frameCount: 8, random: true}));
            system.beamEnd = to;
            return system;
        });
        ctx.addEffect(from);
        for (const system of systems) system.stop();
        return {from, to, systems};
    });

    const strike = kit.effect('Lightning strike', (layer) => {
        layer('Scorch', {
            texture: kit.texture('scorch'),
            life: 2.2,
            size: 2.4,
            y: 0.02 - 1.1,
            opacity: 0.7,
            blendMode: 2,
            renderMode: RenderMode.HorizontalBillBoard,
        });
        layer('Ground light', {
            texture: kit.base('glow'),
            life: 0.5,
            size: 6,
            y: 0.04 - 1.1,
            color: '#5a48ff',
            opacity: 0.8,
            renderMode: RenderMode.HorizontalBillBoard,
            alpha: flicker,
            renderOrder: 1,
        });
        layer('Ground arcs', {
            texture: kit.kenney('webs'),
            ...kenneySheet('webs'),
            life: [0.08, 0.16],
            size: [2.4, 3.8],
            rate: 16,
            duration: 0.5,
            y: 0.06 - 1.1,
            startTileIndex: new IntervalValue(0, 4),
            color: ['#8f84ff', '#cfd4ff'],
            gain: 1.8,
            opacity: 0.8,
            renderMode: RenderMode.HorizontalBillBoard,
            renderOrder: 2,
        });
        layer('Flash', {
            depthTest: false,
            texture: kit.base('glow'),
            life: 0.14,
            size: 2.4,
            color: '#8f82ff',
            gain: 1.1,
            alpha: [
                [0, 1],
                [1, 0],
            ],
            cameraOffset: 0.6,
            renderOrder: 6,
        });
        layer('Star', {
            texture: kit.kenney('stars'),
            ...kenneySheet('stars'),
            life: 0.12,
            size: [1.3, 1.9],
            count: 1,
            startTileIndex: new IntervalValue(0, 4),
            color: '#e8e4ff',
            gain: 1.3,
            cameraOffset: 0.6,
            renderOrder: 6,
        });
        layer('Webs', {
            texture: kit.kenney('webs'),
            ...kenneySheet('webs'),
            life: [0.06, 0.13],
            size: [1.3, 2.1],
            rate: 15,
            duration: 0.6,
            shape: new SphereEmitter({radius: 0.3}),
            startTileIndex: new IntervalValue(0, 4),
            color: ['#8a7bff', '#cfcaff'],
            gain: 1.3,
            opacity: 0.85,
            cameraOffset: 0.6,
            renderOrder: 5,
        });
        layer('Sparks', {
            texture: kit.base('spark'),
            life: [0.3, 0.8],
            size: [0.05, 0.11],
            count: 26,
            up: true,
            shape: new ConeEmitter({radius: 0.2, angle: 1.3}),
            speed: [3, 9],
            gravity: 15,
            color: ['#ffffff', '#8c7bff'],
            gain: 3.2,
            renderMode: RenderMode.StretchedBillBoard,
            rendererEmitterSettings: {speedFactor: 0.045, lengthFactor: 1.2},
            renderOrder: 5,
        });
        layer('Smoke', {
            texture: kit.texture('smoke'),
            ...spellSheet('smoke'),
            delay: 0.15,
            life: [0.9, 1.5],
            size: [0.9, 1.5],
            count: 3,
            up: true,
            speed: [0.5, 1.2],
            color: '#17161f',
            opacity: 0.4,
            blendMode: 2,
            frames: [2, 24],
            alpha: [
                [0, 0],
                [0.2, 1],
                [1, 0],
            ],
            grow: [
                [0, 0.6],
                [1, 1.5],
            ],
            renderOrder: 3,
        });
    });

    return {
        /** With `aim` it strikes the foe nearest to there first, and goes on to the next nearest. */
        cast(timeline: Timeline, aim?: BVector3) {
            const foes = aim ? chainFrom(aim, arena.foes).slice(0, 5) : arena.foes;
            let from: BVector3 | null = null;
            // Twice through the crowd and back.
            [0, 1, 2, 3, 4, 2, 0, 3, 1, 4].forEach((f, jump) => {
                const foe = foes[f];
                timeline.at(0.35 + jump * JUMP, () => {
                    // The first jump leaves the hand, wherever the cast has it by then.
                    const start = from ?? arena.hand.getAbsolutePosition().clone();
                    const end = foe.chest();
                    from = end;
                    const bolt = bolts[jump % BOLTS];
                    bolt.from.position.copyFrom(start);
                    bolt.to.position.copyFrom(end);
                    for (const system of bolt.systems) {
                        system.restart();
                        system.play();
                    }
                    kit.play(strike, {position: end});
                    foe.hit(start, 0.45);
                    arena.struck.flash(end, '#8a7dff', 3, 0.16);
                    arena.shake(0.035);
                });
            });
        },
        /** Takes away the bolts, which are no play of a shared effect. */
        clear() {
            for (const bolt of bolts) for (const system of bolt.systems) system.stop();
        },
    };
}
