import {Vector3 as BVector3, Quaternion} from '@babylonjs/core/Maths/math.vector';
import type {TransformNode} from '@babylonjs/core/Meshes/transformNode';

/** Frames a second the clips are laid out at. */
const FPS = 30;

/**
 * Clips laid out for one skeleton: at every frame where the hip is, then the turn of every joint, as
 * whole numbers of 1/32767, the hip's of `reach`.
 */
export interface Moves {
    joints: string[];
    clips: Record<string, {at: number; frames: number}>;
    /** Where the topmost joint stands, whatever the clip. */
    root: number[];
    reach: number;
    /** Numbers in a frame. */
    stride: number;
    values: Int16Array;
}

export async function loadMoves(file: string): Promise<Moves> {
    const response = await fetch(file);
    if (!response.ok) throw new Error(`${file}: ${response.status}`);
    const {data, ...moves} = await response.json();
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    return {...moves, values: new Int16Array(bytes.buffer)};
}

export interface PlayOptions {
    loop?: boolean;
    speed?: number;
    /** Seconds it takes to become the whole pose. */
    fade?: number;
    /** Seconds into the clip it starts at. */
    from?: number;
}

/** A figure's joints, played clip after clip, one melting into the next. */
export class Puppet {
    clip: string;
    speed = 1;
    private time: number;
    private loop = true;
    private readonly joints: TransformNode[];
    private readonly hip: number;
    /** How the joints were before the puppet took them. */
    private readonly rest: {position: BVector3; turn: Quaternion}[];
    /** The pose the present clip began from, the one it has now, and how far it has got away from it. */
    private readonly before: Quaternion[];
    private readonly now: Quaternion[];
    private readonly lowBefore = new BVector3();
    private readonly low = new BVector3();
    private share = 1;
    private fade = 0;
    private readonly a = new Quaternion();
    private readonly b = new Quaternion();

    /** `body` is the node over the skeleton; `phase` is where in the clip `first` it starts, in seconds. */
    constructor(
        private readonly body: TransformNode,
        private readonly moves: Moves,
        first: string,
        phase = 0
    ) {
        const nodes = body.getDescendants(false) as TransformNode[];
        this.joints = moves.joints.map((name) => nodes.find((node) => node.name.endsWith(`:${name}`))!);
        this.hip = moves.joints.indexOf('Hip');
        this.now = moves.joints.map(() => new Quaternion());
        this.before = moves.joints.map(() => new Quaternion());
        this.rest = this.joints.map((joint) => {
            joint.rotationQuaternion ??= Quaternion.FromEulerVector(joint.rotation);
            return {position: joint.position.clone(), turn: joint.rotationQuaternion.clone()};
        });
        this.clip = first;
        this.time = phase % this.long(first);
        this.sample();
    }

    /** Seconds `clip` lasts. */
    long(clip: string): number {
        return (this.moves.clips[clip].frames - 1) / FPS;
    }

    /** Whether the clip has come to its end; one that loops never does. */
    get done(): boolean {
        return !this.loop && this.time >= this.long(this.clip);
    }

    play(clip: string, {loop = false, speed = 1, fade = 0.2, from = 0}: PlayOptions = {}): void {
        this.now.forEach((turn, i) => this.before[i].copyFrom(turn));
        this.lowBefore.copyFrom(this.low);
        this.share = fade ? 0 : 1;
        this.fade = fade;
        this.clip = clip;
        this.loop = loop;
        this.speed = speed;
        this.time = from;
        this.sample();
    }

    update(delta: number): void {
        const long = this.long(this.clip);
        this.time += delta * this.speed;
        this.time = this.loop ? this.time % long : Math.min(this.time, long);
        if (this.share < 1) this.share = Math.min(1, this.share + delta / this.fade);
        this.sample();
    }

    private sample(): void {
        const {values, stride, clips, reach} = this.moves;
        const {at, frames} = clips[this.clip];
        const frame = Math.max(0, Math.min(this.time * FPS, frames - 1));
        const first = Math.min(Math.floor(frame), frames - 2);
        const k = frame - first;
        const p = at + first * stride;
        const s = this.share * this.share * (3 - 2 * this.share);
        const mix = (c: number) => ((values[p + c] + (values[p + stride + c] - values[p + c]) * k) / 32767) * reach;
        this.low.set(mix(0), mix(1), mix(2));
        if (s < 1) BVector3.LerpToRef(this.lowBefore, this.low, s, this.low);
        for (let j = 0; j < this.now.length; j++) {
            const o = p + 3 + j * 4;
            this.a.set(values[o], values[o + 1], values[o + 2], values[o + 3]);
            this.b.set(values[o + stride], values[o + stride + 1], values[o + stride + 2], values[o + stride + 3]);
            Quaternion.SlerpToRef(this.a.normalize(), this.b.normalize(), k, this.a);
            if (s < 1) Quaternion.SlerpToRef(this.before[j], this.a, s, this.now[j]);
            else this.now[j].copyFrom(this.a);
        }
    }

    /** Puts the joints where they are now, over whatever the figure's own clips have made of them. */
    pose(): void {
        this.body.rotation.y = 0;
        this.joints.forEach((joint, j) => joint.rotationQuaternion!.copyFrom(this.now[j]));
        this.joints[0].position.fromArray(this.moves.root);
        this.joints[this.hip].position.copyFrom(this.low);
    }

    /** Gives the joints back as they were. */
    release(): void {
        this.joints.forEach((joint, j) => {
            joint.position.copyFrom(this.rest[j].position);
            joint.rotationQuaternion!.copyFrom(this.rest[j].turn);
        });
    }
}
