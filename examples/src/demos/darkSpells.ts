import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {Arena} from '../spells/arena';
import {createBloodSurge} from '../spells/bloodSurge';
import {createChainLightning} from '../spells/chainLightning';
import {createFrozenOrb} from '../spells/frozenOrb';
import {SpellKit, Timeline} from '../spells/kit';
import {createMeteor} from '../spells/meteor';
import {Play, type PlayedSpell, PlayInput} from '../spells/play';
import {loadMoves} from '../spells/puppet';
import type {DemoContext, DemoRun} from '../types';

interface Spell {
    /** Seconds from one cast to the next. */
    period: number;
    hero: readonly [number, number];
    foes: readonly (readonly [number, number])[];
    /** Seconds after the first of it that the caster's arms fly open. */
    release: number;
    /** At `aim`, or where it goes in the show. */
    cast(timeline: Timeline, aim?: BVector3): void;
}

/** Seconds the caster winds up before a spell starts. */
const LEAD = 0.45;

const CROWD = [
    [2.2, -1.3],
    [3.4, 0.9],
    [0.8, 0.5],
    [4.4, -0.7],
    [1.7, 2.1],
] as const;

/**
 * How each is cast by the one who plays, in the order of the keys. The clips are of the Universal
 * Animation Library of Quaternius (CC0), but for the mage's own `cast_a_spell`.
 */
const PLAYED: Record<string, Omit<PlayedSpell, 'cast' | 'release'>> = {
    Meteor: {clip: 'OverhandThrow', peak: 0.46, speed: 1.25, cooldown: 2.4, aimed: true},
    'Frozen Orb': {clip: 'Melee_Hook', peak: 0.3, speed: 0.75, cooldown: 2, aimed: true},
    'Blood Surge': {clip: 'cast_a_spell', peak: 2.46, from: 0.7, speed: 1.5, cooldown: 3, aimed: false},
    'Chain Lightning': {clip: 'Idle_Shield_Break', peak: 0.16, speed: 0.7, cooldown: 1.6, aimed: true},
};

/**
 * Four spells of a dark action RPG, seen from above as such a game shows them: a shower of meteors,
 * a frozen orb, a surge of blood and chain lightning, one after another or each on its own. What
 * each is made of is in `src/spells/`: every texture is drawn by a script, and what plays in many
 * places at once (meteors, wounds, strikes) is a `SharedEffect`.
 *
 * Whoever watches can take the mage over (`src/spells/play.ts`): run, and cast the spells at the foes,
 * who then come for him and get up from every blow.
 */
export async function init(ctx: DemoContext): Promise<DemoRun> {
    const {scene, camera, batchRenderer, controls} = ctx;
    camera.setTarget(new BVector3(0.4, 0.5, 0));
    camera.setPosition(new BVector3(0.4, 8.3, 7.2));
    // The place is built to be seen from about here: no further out than its edge, nor into a figure.
    camera.lowerRadiusLimit = 4;
    camera.upperRadiusLimit = 13;
    camera.upperBetaLimit = 1.25;
    const arena = new Arena(scene, camera, batchRenderer);
    const [mage, ghoul] = await Promise.all([
        loadMoves('models/spells/mage-moves.json'),
        loadMoves('models/spells/ghoul-moves.json'),
        arena.populate(),
    ]);
    const kit = new SpellKit(ctx);
    const lightning = createChainLightning(kit, arena, ctx);
    const spells: Record<string, Spell> = {
        Meteor: {
            period: 5.6,
            hero: [-4.6, 1.2],
            foes: CROWD,
            release: 0.25,
            ...createMeteor(kit, arena),
        },
        'Frozen Orb': {
            period: 5,
            hero: [-4.6, 0.6],
            foes: CROWD,
            release: 0.3,
            ...createFrozenOrb(kit, arena),
        },
        'Blood Surge': {
            period: 4.4,
            hero: [0.3, 0],
            foes: [
                [3.5, -1],
                [2.2, 2.3],
                [-2.3, 1.9],
                [-3, -1.2],
                [0.7, -3],
            ],
            release: 1.15,
            ...createBloodSurge(kit, arena),
        },
        'Chain Lightning': {
            period: 3.6,
            hero: [-4.6, 1.2],
            foes: [
                [-1, -1.2],
                [1.4, 1.6],
                [2.6, -2],
                [4.6, 0.6],
                [0.4, -3.4],
            ],
            release: 0.35,
            cast: lightning.cast,
        },
    };

    const names = Object.keys(spells);
    let timeline = new Timeline();
    let playing = names;
    let next = 0;
    let left = 0;

    const cast = () => {
        const spell = spells[playing[next]];
        next = (next + 1) % playing.length;
        left = spell.period + LEAD;
        timeline.start(LEAD);
        arena.place(spell.hero, spell.foes);
        arena.hero.cast(LEAD + spell.release);
        spell.cast(timeline);
    };
    controls.topics(['All', ...names], 'All', (name) => {
        playing = name === 'All' ? names : [name];
        next = 0;
        lightning.clear();
        kit.clear();
        cast();
    });
    cast();

    let play: Play | null = null;
    const touch = window.matchMedia('(pointer: coarse)').matches;
    const game = controls.game({
        start: touch ? '▶ Play the mage: tap the ground' : '▶ Play the mage: WASD or click the ground',
        hint: touch
            ? 'Hold a finger on the ground to run · spells find the nearest foe'
            : 'WASD or hold the mouse to run · 1–4 cast at the cursor · Esc to leave',
        actions: names,
        onStart() {
            const played = names.map((name) => ({...PLAYED[name], ...spells[name]}));
            play = new Play(ctx, arena, {mage, ghoul}, played, input);
            camera.detachControl();
            // The spell of the show that is under way goes on to its end.
            play.adopt(timeline);
            timeline = new Timeline();
        },
        onStop() {
            play?.dispose();
            play = null;
            input.release();
            camera.attachControl(true);
            lightning.clear();
            kit.clear();
            next = 0;
            cast();
        },
        onAction: (index, byButton) => play?.cast(index, byButton),
    });
    const input = new PlayInput(
        scene,
        () => game.playing,
        () => game.start(),
        (by) => play?.zoom(by)
    );

    return {
        update(delta) {
            if (play) {
                play.update(delta);
                names.forEach((_, i) => game.cooldown(i, play!.cooldown(i)));
                arena.update(delta);
                return;
            }
            left -= delta;
            if (left <= 0) cast();
            timeline.update(delta);
            arena.update(delta);
        },
        dispose() {
            input.dispose();
            play?.dispose();
            kit.dispose();
        },
    };
}
