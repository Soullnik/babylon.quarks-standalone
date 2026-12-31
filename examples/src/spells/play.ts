import '@babylonjs/core/Culling/ray';
import {Plane} from '@babylonjs/core/Maths/math.plane';
import {Vector3 as BVector3, Matrix} from '@babylonjs/core/Maths/math.vector';
import type {Observer} from '@babylonjs/core/Misc/observable';
import type {Scene} from '@babylonjs/core/scene';
import type {DemoContext} from '../types';
import type {Arena, Figure} from './arena';
import {Timeline} from './kit';
import {type Moves, Puppet} from './puppet';

/** A spell as the one who plays casts it. */
export interface PlayedSpell {
    /** The caster's clip, the second in it that the hands are out, and where in it to start. */
    clip: string;
    peak: number;
    from?: number;
    /** How fast the clip goes. */
    speed: number;
    /** The spell's own second that the hands should be out at. */
    release: number;
    /** Seconds until it can be cast again. */
    cooldown: number;
    /** Whether it goes where it is aimed, so that the caster turns there. */
    aimed: boolean;
    cast(timeline: Timeline, aim: BVector3): void;
}

/** The open ground between the stones: half its size, and where its middle is. */
const FIELD = {x: 6.4, z: 4.9, middle: -0.6};
/** Metres a second the feet go in the clips. */
const JOG = 6.58;
const SHAMBLE = 1.23;
/** Metres a second the mage runs. */
const RUN = 4.7;
/** Foes there are at most while someone plays. */
const CROWD = 8;
/** Room between two foes, in metres. */
const APART = 1.35;
/** How much further off the camera is on a screen taller than wide. */
const TALL = 1.4;
/** Seconds the camera takes to come round behind the game. */
const SETTLE = 0.8;

const RUN_KEYS: Record<string, readonly [number, number]> = {
    KeyW: [0, 1],
    ArrowUp: [0, 1],
    KeyS: [0, -1],
    ArrowDown: [0, -1],
    KeyA: [-1, 0],
    ArrowLeft: [-1, 0],
    KeyD: [1, 0],
    ArrowRight: [1, 0],
};

/** Puts `p` back on the open ground, `slack` times its size. */
function keepInside(p: BVector3, slack = 1): void {
    const x = p.x / (FIELD.x * slack);
    const z = (p.z - FIELD.middle) / (FIELD.z * slack);
    const out = Math.hypot(x, z);
    if (out <= 1) return;
    p.x /= out;
    p.z = FIELD.middle + (p.z - FIELD.middle) / out;
}

const flat = (from: BVector3, to: BVector3) => new BVector3(to.x - from.x, 0, to.z - from.z);

/** Turns `figure` towards `way`, the more of what is left the bigger `rate`. */
function turn(figure: Figure, way: BVector3, rate: number, delta: number): void {
    if (way.lengthSquared() < 1e-6) return;
    const {rotation} = figure.root;
    const off = Math.atan2(way.x, way.z) - rotation.y;
    rotation.y += Math.atan2(Math.sin(off), Math.cos(off)) * (1 - Math.exp(-rate * delta));
}

/** A foe that comes for the mage; whatever hits it, it gets up and comes on. */
class Ghoul {
    readonly puppet: Puppet;
    private readonly push = new BVector3();
    private readonly pace: number;
    /** Seconds until it claws again, and that it is still numb from the cold. */
    private wait: number;
    private numb = 0;

    constructor(
        readonly figure: Figure,
        moves: Moves,
        private readonly index: number
    ) {
        this.puppet = new Puppet(figure.body!.root, moves, 'Zombie_Idle_Loop', index * 0.37);
        this.pace = 1.25 + 0.2 * (index % 4);
        this.wait = 0.4 * index;
        figure.puppet = this.puppet;
        figure.onHit = (from, force) => this.hit(from, force);
    }

    private get down(): boolean {
        return this.puppet.clip === 'Hit_Knockback' || this.puppet.clip === 'LayToIdle';
    }

    /** Whether the blow was all there is to it: one thrown off its feet does not lean as well. */
    private hit(from: BVector3, force: number): boolean {
        const away = flat(from, this.figure.root.position);
        if (away.lengthSquared() < 1e-4) away.set(Math.sin(this.index), 0, Math.cos(this.index));
        away.normalize();
        if (force < 0) {
            this.push.addInPlace(away.scale(force * 5));
            return false;
        }
        if (force <= 0.4) {
            this.numb = 0.35;
            return this.down;
        }
        if (force > 0.6) {
            this.push.addInPlace(away.scale(7 * Math.min(force, 1.3)));
            this.puppet.play('Hit_Knockback', {speed: 1.1, fade: 0.08});
        } else if (!this.down) {
            this.puppet.play(this.index % 2 ? 'Hit_Chest' : 'Hit_Head', {speed: 0.7, fade: 0.05});
        }
        return this.down;
    }

    update(delta: number, hero: BVector3): void {
        const {figure, puppet} = this;
        const {position} = figure.root;
        position.addInPlace(this.push.scale(delta));
        this.push.scaleInPlace(Math.exp(-5 * delta));
        this.numb = Math.max(0, this.numb - delta);
        this.wait -= delta;
        const way = flat(position, hero);
        const far = way.length();
        if (!this.down) turn(figure, way, 5, delta);

        if (puppet.clip.endsWith('_Loop') || puppet.done) {
            if (puppet.clip === 'Hit_Knockback') {
                puppet.play('LayToIdle', {speed: 1.2 + 0.15 * (this.index % 3), fade: 0.15});
                return;
            }
            const near = 1.65 * (figure.height / 1.95);
            const walks = far > (puppet.clip === 'Zombie_Walk_Fwd_Loop' ? near : near + 0.35);
            if (!walks && this.wait < 0) {
                this.wait = 1.6 + (this.index % 4) * 0.4;
                puppet.play('Zombie_Scratch', {speed: 1.25, fade: 0.15});
                return;
            }
            const clip = walks ? 'Zombie_Walk_Fwd_Loop' : 'Zombie_Idle_Loop';
            if (puppet.clip !== clip) {
                puppet.play(clip, {loop: true, fade: 0.3, from: (this.index * 0.41) % puppet.long(clip)});
            }
            puppet.speed = (walks ? this.pace : 1) * (this.numb > 0 ? 0.35 : 1);
            if (walks) {
                // As fast as its feet go: it does not slide.
                const step = (puppet.speed * SHAMBLE * figure.height * delta) / 1.95;
                position.addInPlace(way.scale(Math.min(step, far) / far));
            }
        }
    }
}

/** What turns the show into a game: the mage runs and casts where he is told to, and the foes come for him. */
export class Play {
    private readonly scene: Scene;
    private readonly ghouls: Ghoul[];
    private readonly mage: Puppet;
    private readonly posing: Observer<Scene>;
    private readonly velocity = new BVector3();
    /** Where he runs to, if it was the ground that was clicked. */
    private goal: BVector3 | null = null;
    /** Seconds he still stands for his spell, and the one to cast after it. */
    private busy = 0;
    private next: {index: number; auto: boolean} | null = null;
    private readonly facing = new BVector3(0, 0, 1);
    private turning = false;
    private readonly cooling: number[];
    private readonly casts: Timeline[] = [];
    private settling = 0;
    private readonly view: {alpha: number; beta: number; radius: number};
    private readonly limit: number | null;
    private readonly start: {alpha: number; beta: number; radius: number; target: BVector3};

    constructor(
        ctx: DemoContext,
        private readonly arena: Arena,
        moves: {mage: Moves; ghoul: Moves},
        private readonly spells: readonly PlayedSpell[],
        private readonly input: PlayInput
    ) {
        this.scene = ctx.scene;
        const {hero} = arena;
        this.mage = new Puppet(hero.body!.root, moves.mage, 'Idle_Loop');
        hero.puppet = this.mage;
        this.facing.set(Math.sin(hero.root.rotation.y), 0, Math.cos(hero.root.rotation.y));
        arena.gather(CROWD);
        this.ghouls = arena.foes.map((figure, i) => new Ghoul(figure, moves.ghoul, i));
        this.cooling = spells.map(() => 0);
        this.posing = ctx.scene.onAfterAnimationsObservable.add(() => {
            this.mage.pose();
            for (const {puppet} of this.ghouls) puppet.pose();
        })!;
        const {camera} = arena;
        this.start = {alpha: camera.alpha, beta: camera.beta, radius: camera.radius, target: camera.target.clone()};
        // The short way round, however often the camera has been turned.
        const full = Math.PI * 2;
        const alpha = Math.PI / 2 + full * Math.round((camera.alpha - Math.PI / 2) / full);
        this.view = {alpha, beta: 0.75, radius: 10.8};
        this.limit = camera.upperRadiusLimit;
        camera.upperRadiusLimit = 13 * TALL;
    }

    /** What was still on its way when the game began goes on to its end. */
    adopt(timeline: Timeline): void {
        this.casts.push(timeline);
    }

    /** How much of the wait for a spell is left, from 1 to 0. */
    cooldown(index: number): number {
        return this.cooling[index] / this.spells[index].cooldown;
    }

    zoom(by: number): void {
        this.view.radius = Math.min(13, Math.max(6.5, this.view.radius * by));
    }

    /** Casts a spell, or remembers to once he is through with the last one; `auto` aims it at the nearest foe. */
    cast(index: number, auto: boolean): void {
        if (this.cooling[index] > 0.3) return;
        if (this.busy > 0 || this.cooling[index] > 0) {
            this.next = {index, auto};
            return;
        }
        this.next = null;
        const spell = this.spells[index];
        const hero = this.arena.hero.root.position;
        const aim = (auto ? null : this.input.pointed()) ?? this.nearest(hero) ?? hero.add(this.facing.scale(4));
        keepInside(aim, 1.25);
        if (spell.aimed) {
            const way = flat(hero, aim);
            if (way.lengthSquared() > 0.01) this.facing.copyFrom(way.normalize());
        }
        const from = spell.from ?? 0;
        const lead = Math.max((spell.peak - from) / spell.speed, spell.release);
        this.mage.play(spell.clip, {speed: (spell.peak - from) / lead, from, fade: 0.1});
        const timeline = new Timeline();
        timeline.start(lead - spell.release);
        spell.cast(timeline, aim);
        this.casts.push(timeline);
        this.busy = lead + 0.16;
        this.turning = true;
        this.cooling[index] = spell.cooldown;
    }

    private nearest(to: BVector3): BVector3 | null {
        let best: BVector3 | null = null;
        for (const {root} of this.arena.foes) {
            if (!best || BVector3.Distance(root.position, to) < BVector3.Distance(best, to)) best = root.position;
        }
        return best && best.clone();
    }

    update(delta: number): void {
        this.busy = Math.max(0, this.busy - delta);
        this.cooling.forEach((left, i) => (this.cooling[i] = Math.max(0, left - delta)));
        if (this.next && this.busy === 0 && this.cooling[this.next.index] === 0) {
            this.cast(this.next.index, this.next.auto);
        }
        this.run(delta);
        for (const ghoul of this.ghouls) ghoul.update(delta, this.arena.hero.root.position);
        this.spread();
        for (const timeline of [...this.casts]) {
            timeline.update(delta);
            if (timeline.over) this.casts.splice(this.casts.indexOf(timeline), 1);
        }
        this.follow(delta);
    }

    private run(delta: number): void {
        const {hero} = this.arena;
        const {position} = hero.root;
        const wish = new BVector3();
        const [side, ahead] = this.input.keys();
        if (side || ahead) {
            this.goal = null;
            const forward = flat(this.arena.camera.position, this.arena.camera.target).normalize();
            wish.set(forward.x * ahead - forward.z * side, 0, forward.z * ahead + forward.x * side).normalize();
        } else {
            this.goal = this.input.goal() ?? this.goal;
            if (this.goal) {
                keepInside(this.goal);
                const way = flat(position, this.goal);
                const far = way.length();
                if (far < 0.12) this.goal = null;
                // Slower over the last steps, so that he stops where he was sent.
                else wish.copyFrom(way.scale(Math.min(1, far * 2.2) / far));
            }
        }
        if (this.busy > 0) wish.setAll(0);
        BVector3.LerpToRef(this.velocity, wish.scale(RUN), 1 - Math.exp(-14 * delta), this.velocity);
        const before = position.clone();
        position.addInPlace(this.velocity.scale(delta));
        keepInside(position);
        const speed = delta > 0 ? BVector3.Distance(before, position) / delta : 0;

        if (wish.lengthSquared() > 0) {
            this.facing.copyFrom(wish).normalize();
            this.turning = false;
        }
        turn(hero, this.facing, this.turning ? 22 : 14, delta);

        const runs = speed > 0.7 && this.busy === 0;
        if (runs) {
            if (this.mage.clip !== 'Jog_Fwd_Loop') this.mage.play('Jog_Fwd_Loop', {loop: true, fade: 0.14});
            this.mage.speed = Math.max(0.45, speed / JOG);
        } else if (this.mage.clip === 'Jog_Fwd_Loop' ? this.busy === 0 : this.mage.done) {
            this.mage.play('Idle_Loop', {loop: true, fade: 0.25});
        }
    }

    /** Nobody stands in another, nor in the mage, whom they make room for. */
    private spread(): void {
        const hero = this.arena.hero.root.position;
        const {foes} = this.arena;
        for (const [i, {root}] of foes.entries()) {
            for (let j = i + 1; j < foes.length; j++) {
                const apart = flat(root.position, foes[j].root.position);
                const far = apart.length() || 1e-3;
                if (far >= APART) continue;
                apart.scaleInPlace(((APART - far) / far) * 0.25);
                root.position.subtractInPlace(apart);
                foes[j].root.position.addInPlace(apart);
            }
            const apart = flat(hero, root.position);
            const far = apart.length() || 1e-3;
            if (far < 0.85) root.position.addInPlace(apart.scale((0.85 - far) / far));
            keepInside(root.position, 1.12);
        }
    }

    private follow(delta: number): void {
        const {camera, hero} = this.arena;
        this.settling = Math.min(1, this.settling + delta / SETTLE);
        const s = this.settling * this.settling * (3 - 2 * this.settling);
        const tall = this.scene.getEngine().getAspectRatio(camera) < 1;
        // On a wide screen the place is mostly in view: the camera only leans his way.
        const k = tall ? 1 : 0.62;
        const target = new BVector3(hero.root.position.x * k, 0.5, hero.root.position.z * k);
        const radius = this.view.radius * (tall ? TALL : 1);
        if (s < 1) {
            BVector3.LerpToRef(this.start.target, target, s, camera.target);
            camera.alpha = this.start.alpha + (this.view.alpha - this.start.alpha) * s;
            camera.beta = this.start.beta + (this.view.beta - this.start.beta) * s;
            camera.radius = this.start.radius + (radius - this.start.radius) * s;
            return;
        }
        const ease = 1 - Math.exp(-6 * delta);
        BVector3.LerpToRef(camera.target, target, ease, camera.target);
        camera.radius += (radius - camera.radius) * ease;
    }

    /** Gives the figures and the camera back to the show. */
    dispose(): void {
        this.scene.onAfterAnimationsObservable.remove(this.posing);
        for (const {figure, puppet} of [...this.ghouls, {figure: this.arena.hero, puppet: this.mage}]) {
            puppet.release();
            figure.puppet = null;
            figure.onHit = null;
        }
        this.arena.gather();
        const {camera} = this.arena;
        camera.setTarget(this.start.target);
        camera.alpha = this.start.alpha;
        camera.beta = this.start.beta;
        camera.radius = this.start.radius;
        camera.upperRadiusLimit = this.limit;
    }
}

/** What the one who plays asks for: keys by where they are on the keyboard, so any layout will do, and the pointer. */
export class PlayInput {
    private readonly held = new Set<string>();
    private pointer: {x: number; y: number; mouse: boolean} | null = null;
    /** The pointer that is down, and where and when it came down. */
    private press: {id: number; x: number; y: number; at: number} | null = null;
    private sent: BVector3 | null = null;
    private readonly stop: () => void;

    /**
     * `begin` is called for what starts the game: a running key, or a click that did not turn the
     * camera; `playing` tells whether it has started, `zoom` gets the wheel.
     */
    constructor(
        private readonly scene: Scene,
        playing: () => boolean,
        begin: () => void,
        zoom: (by: number) => void
    ) {
        const canvas = scene.getEngine().getRenderingCanvas()!;
        const ending = new AbortController();
        const {signal} = ending;
        const typing = (event: Event) => (event.target as HTMLElement | null)?.closest?.('input, select, textarea');
        const at = (event: PointerEvent) => {
            const box = canvas.getBoundingClientRect();
            const [x, y] = [event.clientX - box.left, event.clientY - box.top];
            this.pointer = {x, y, mouse: event.pointerType === 'mouse'};
        };
        document.addEventListener(
            'keydown',
            (event) => {
                if (event.ctrlKey || event.metaKey || event.altKey || typing(event) || !RUN_KEYS[event.code]) return;
                if (!playing()) {
                    // The arrows go through the demos until there is someone to steer.
                    // Nor does a key still held from the last game start the next.
                    if (event.repeat || event.code.startsWith('Arrow')) return;
                    begin();
                }
                event.preventDefault();
                this.held.add(event.code);
            },
            {signal}
        );
        document.addEventListener('keyup', (event) => this.held.delete(event.code), {signal});
        window.addEventListener('blur', () => this.release(), {signal});
        canvas.addEventListener(
            'pointerdown',
            (event) => {
                if (event.button !== 0 || this.press) return;
                at(event);
                this.press = {id: event.pointerId, x: event.clientX, y: event.clientY, at: performance.now()};
                if (playing()) canvas.setPointerCapture(event.pointerId);
            },
            {signal}
        );
        canvas.addEventListener(
            'pointermove',
            (event) => {
                if (!this.press || this.press.id === event.pointerId) at(event);
            },
            {signal}
        );
        const up = (event: PointerEvent) => {
            const {press} = this;
            if (press?.id !== event.pointerId) return;
            this.press = null;
            if (event.type === 'pointercancel') return;
            const still = Math.hypot(event.clientX - press.x, event.clientY - press.y) < 8;
            if (!playing() && still && performance.now() - press.at < 400) {
                begin();
                // The viewer may not be showing the demo yet.
                if (playing()) this.sent = this.pointed(true);
            }
        };
        canvas.addEventListener('pointerup', up, {signal});
        canvas.addEventListener('pointercancel', up, {signal});
        canvas.addEventListener(
            'wheel',
            (event) => {
                if (!playing()) return;
                event.preventDefault();
                zoom(Math.exp(event.deltaY * 0.0008));
            },
            {signal, passive: false}
        );
        this.stop = () => ending.abort();
    }

    /** Lets go of everything held. */
    release(): void {
        this.held.clear();
        this.press = null;
        this.sent = null;
    }

    /** To the right and ahead, each -1, 0 or 1. */
    keys(): [number, number] {
        let [x, y] = [0, 0];
        for (const code of this.held) {
            x += RUN_KEYS[code][0];
            y += RUN_KEYS[code][1];
        }
        return [Math.sign(x), Math.sign(y)];
    }

    /** Where on the ground he is sent now, if he is: under the pointer for as long as it is down. */
    goal(): BVector3 | null {
        const {sent} = this;
        this.sent = null;
        return this.press ? this.pointed(true) : sent;
    }

    /** The ground under the mouse; a finger points at nothing once it is up, but `any` takes it too. */
    pointed(any = false): BVector3 | null {
        if (!this.pointer || !(any || this.pointer.mouse)) return null;
        const camera = this.scene.activeCamera;
        const ray = this.scene.createPickingRay(this.pointer.x, this.pointer.y, Matrix.Identity(), camera);
        const far = ray.intersectsPlane(GROUND);
        return far === null ? null : ray.origin.add(ray.direction.scale(far));
    }

    dispose(): void {
        this.stop();
    }
}

const GROUND = new Plane(0, 1, 0, 0);
