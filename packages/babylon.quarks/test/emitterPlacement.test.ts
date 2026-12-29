import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Vector3} from '@babylonjs/core/Maths/math.vector';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {Scene} from '@babylonjs/core/scene';
import {ConstantValue, EmitSubParticleSystem, InheritVelocity, PointEmitter, SubParticleEmitMode} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {SharedEffect} from '../src/SharedEffect';

/**
 * An emitter moved while its system's time stands still (paused, disabled, out of view) is placed
 * anew, not in motion: the system lays no particles along the jump, and none inherits its speed.
 */
const STEP = 1 / 60;
/** Units a second the emitter goes, at PER_UNIT particles each. */
const SPEED = 10;
const PER_UNIT = 10;
const JUMP = 100;

let engine: NullEngine;
let scene: Scene;
let renderer: BatchedRenderer;

beforeEach(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
    renderer = new BatchedRenderer('placed', scene);
});

afterEach(() => {
    scene.dispose();
    engine.dispose();
});

function system(parameters: Partial<ParticleSystemParameters> = {}): ParticleSystem {
    return new ParticleSystem({
        scene,
        duration: 1000,
        looping: true,
        worldSpace: true,
        startLife: new ConstantValue(1000),
        startSpeed: new ConstantValue(0),
        startSize: new ConstantValue(0.1),
        emissionOverTime: new ConstantValue(0),
        emissionOverDistance: new ConstantValue(PER_UNIT),
        shape: new PointEmitter(),
        behaviors: [new InheritVelocity()],
        ...parameters,
    });
}

/** A system in local space whose one particle, carried by the emitter, has `smoke` laid along the way. */
function smoking(smoke: ParticleSystem, parameters: Partial<ParticleSystemParameters> = {}): ParticleSystem {
    const body = system({
        worldSpace: false,
        emissionOverDistance: new ConstantValue(0),
        emissionBursts: [{time: 0, count: new ConstantValue(1), cycle: 1, interval: 1, probability: 1}],
        behaviors: [],
        ...parameters,
    });
    body.addBehavior(new EmitSubParticleSystem(body, false, smoke.emitter, SubParticleEmitMode.Birth));
    return body;
}

/** Moves `node` on at `SPEED` for `frames` frames of `seconds` each. */
function go(node: TransformNode, frames: number, seconds = STEP): void {
    for (let i = 0; i < frames; i++) {
        node.position.x += SPEED * seconds;
        node.computeWorldMatrix(true);
        renderer.update(seconds);
    }
}

const fastest = (ps: ParticleSystem, from = 0): number => {
    let speed = 0;
    for (let i = from; i < ps.particleNum; i++) speed = Math.max(speed, ps.particles[i].velocity.length());
    return speed;
};

/** How the time of a system is held up, and set going again. */
const HOLDS: Array<[string, (ps: ParticleSystem) => void, (ps: ParticleSystem) => void]> = [
    ['paused and played', (ps) => ps.pause(), (ps) => ps.play()],
    ['paused and resumed', (ps) => ps.pause(), (ps) => ps.resume()],
    ['disabled and enabled', (ps) => ps.emitter.setEnabled(false), (ps) => ps.emitter.setEnabled(true)],
    ['taken out of the renderer and put back', (ps) => renderer.deleteSystem(ps), (ps) => renderer.addSystem(ps)],
    ['frozen by its playback speed', (ps) => (ps.playbackSpeed = 0), (ps) => (ps.playbackSpeed = 1)],
    ['frozen by a time dilation', (ps) => (ps.timeDilation = 0), (ps) => (ps.timeDilation = 1)],
];

describe('an emitter moved while its system is held up', () => {
    describe.each(HOLDS)('%s', (_name, hold, release) => {
        it.each([0, 5])('for %d frames, lays nothing along the jump', (frames) => {
            const ps = system();
            renderer.addSystem(ps);
            ps.play();
            go(ps.emitter, 13);
            const before = ps.particleNum;
            expect(before).toBeGreaterThan(15);

            hold(ps);
            for (let i = 0; i < frames; i++) renderer.update(STEP);
            ps.emitter.position.x += JUMP;
            release(ps);
            go(ps.emitter, 1);
            expect(ps.particleNum).toBe(before);

            const landed = ps.emitter.position.x;
            go(ps.emitter, 12);
            // Two units more, at ten a unit.
            expect(ps.particleNum).toBeGreaterThanOrEqual(before + 19);
            expect(ps.particleNum).toBeLessThanOrEqual(before + 21);
            for (let i = before; i < ps.particleNum; i++) {
                expect(ps.particles[i].position.x).toBeGreaterThanOrEqual(landed);
            }
            expect(fastest(ps)).toBeCloseTo(SPEED, 3);
        });
    });

    it('goes on at the speed it had when only paused, and from a standstill when it was disabled', () => {
        const speedAfter = (hold: (ps: ParticleSystem) => void, release: (ps: ParticleSystem) => void) => {
            const ps = system({emissionOverTime: new ConstantValue(60), emissionOverDistance: new ConstantValue(0)});
            renderer.addSystem(ps);
            ps.play();
            go(ps.emitter, 5);
            const before = ps.particleNum;
            hold(ps);
            ps.emitter.position.x += JUMP;
            release(ps);
            go(ps.emitter, 1);
            expect(ps.particleNum).toBe(before + 1);
            const speed = ps.particles[before].velocity.length();
            go(ps.emitter, 1);
            expect(ps.particles[before + 1].velocity.length()).toBeCloseTo(SPEED, 3);
            return speed;
        };
        const [paused, , disabled] = HOLDS;
        expect(speedAfter(paused[1], paused[2])).toBeCloseTo(SPEED, 3);
        expect(speedAfter(disabled[1], disabled[2])).toBe(0);
    });

    it('under a parent that was disabled, lays nothing along the jump', () => {
        const parent = new TransformNode('parent', scene);
        const ps = system();
        ps.emitter.parent = parent;
        renderer.addSystem(ps);
        ps.play();
        go(parent, 13);
        const before = ps.particleNum;
        parent.setEnabled(false);
        renderer.update(STEP);
        parent.position.x += JUMP;
        parent.setEnabled(true);
        go(parent, 1);
        expect(ps.particleNum).toBe(before);
    });

    it('is not taken for moved by a play() while it plays', () => {
        const ps = system();
        renderer.addSystem(ps);
        for (let i = 0; i < 60; i++) {
            ps.play();
            go(ps.emitter, 1);
        }
        // All but the first frame's way.
        expect(ps.particleNum).toBeGreaterThan(95);
    });

    it('lays nothing from the particles of a local-space system, which it carries along', () => {
        const smoke = system({behaviors: []});
        const body = smoking(smoke);
        renderer.addSystem(body);
        renderer.addSystem(smoke);
        body.play();
        go(body.emitter, 13);
        const before = smoke.particleNum;
        expect(before).toBeGreaterThan(15);
        body.pause();
        body.emitter.position.x += JUMP;
        body.play();
        go(body.emitter, 1);
        expect(smoke.particleNum).toBeLessThanOrEqual(before + 2);
        go(body.emitter, 12);
        expect(smoke.particleNum).toBeGreaterThanOrEqual(before + 19);
    });
});

describe('an emitter that goes on out of view', () => {
    /**
     * Has `flown` go on out of every camera's view for a second, and one frame more in view;
     * returns how many particles `watched` had when it left.
     */
    function outAndBack(flown: ParticleSystem, watched = flown): number {
        const camera = new FreeCamera('eye', new Vector3(0, 0, -5), scene);
        camera.setTarget(Vector3.Zero());
        scene.activeCamera = camera;
        renderer.catchUpBudgetMs = Infinity;
        for (const each of new Set([flown, watched])) renderer.addSystem(each);
        flown.play();
        go(flown.emitter, 13);
        const before = watched.particleNum;
        camera.position.z = -1000;
        camera.setTarget(new Vector3(0, 0, -2000));
        go(flown.emitter, 60);
        expect([flown.culled, watched.particleNum]).toEqual([true, before]);
        camera.position.z = -100;
        camera.setTarget(new Vector3(5, 0, 0));
        go(flown.emitter, 1);
        return before;
    }

    /** One more particle a frame, whichever way the emitter goes. */
    const steady = {emissionOverTime: new ConstantValue(60)};

    it("lays nothing along the way it missed with 'pause'", () => {
        const ps = system({...steady, cullingMode: 'pause'});
        const before = outAndBack(ps);
        expect(ps.particleNum).toBe(before + 1);
        go(ps.emitter, 6);
        // A unit's ten, and a frame's one.
        expect(ps.particleNum).toBeGreaterThanOrEqual(before + 16);
        expect(fastest(ps)).toBeCloseTo(SPEED, 3);
    });

    it("has the particles of the way with 'pauseAndCatchUp', none of them faster for it", () => {
        const ps = system({...steady, cullingMode: 'pauseAndCatchUp'});
        const before = outAndBack(ps);
        // Sixty for the second, and ten a unit for its ten units.
        expect(ps.particleNum).toBeGreaterThan(before + 155);
        expect(ps.particleNum).toBeLessThan(before + 170);
        go(ps.emitter, 1);
        expect(fastest(ps)).toBeCloseTo(SPEED, 3);
    });

    it.each<['pause' | 'pauseAndCatchUp', number]>([
        ['pause', 0],
        ['pauseAndCatchUp', 10 * PER_UNIT],
    ])("has what its particles lay along the way treated alike with '%s'", (cullingMode, missed) => {
        const smoke = system({behaviors: []});
        const before = outAndBack(smoking(smoke, {cullingMode}), smoke);
        expect(smoke.particleNum - before).toBeGreaterThanOrEqual(missed);
        // And those of the frame it is back in.
        expect(smoke.particleNum - before).toBeLessThanOrEqual(missed + 3);
    });
});

describe('the speed a particle inherits', () => {
    it.each([STEP, 0.05, 0.25, 1, 3])('is that of the emitter after a frame of %d s', (seconds) => {
        const ps = system();
        renderer.addSystem(ps);
        ps.play();
        go(ps.emitter, 3);
        const before = ps.particleNum;
        go(ps.emitter, 1, seconds);
        expect(ps.particleNum).toBeGreaterThan(before);
        expect(fastest(ps, before)).toBeCloseTo(SPEED, 2);
    });

    it.each([0.5, 2])('keeps it up with the emitter at playback speed %d, in a long frame too', (playbackSpeed) => {
        const ps = system({playbackSpeed});
        renderer.addSystem(ps);
        ps.play();
        go(ps.emitter, 30);
        go(ps.emitter, 1, 1);
        expect(fastest(ps) * playbackSpeed).toBeCloseTo(SPEED, 2);
    });
});

describe('the plays of a shared effect', () => {
    function shared(parameters: Partial<ParticleSystemParameters> = {}) {
        const ps = system(parameters);
        renderer.addSystem(ps);
        const effect = new SharedEffect(ps.emitter);
        const plays = [0, 1000].map((y) => effect.play({position: new Vector3(0, y, 0)}));
        const goOn = (frames: number, seconds = STEP): void => {
            for (let i = 0; i < frames; i++) {
                for (const {root} of plays) root.position.x += SPEED * seconds;
                // As a render does between two frames.
                for (const {root} of plays) root.computeWorldMatrix(true);
                renderer.update(seconds);
            }
        };
        return {ps, plays, goOn};
    }

    it('are placed anew too when the system is paused', () => {
        const {ps, plays, goOn} = shared();
        goOn(13);
        const before = ps.particleNum;
        expect(before).toBeGreaterThan(30);
        ps.pause();
        renderer.update(STEP);
        for (const {root} of plays) root.position.x += JUMP;
        ps.play();
        goOn(1);
        expect(ps.particleNum).toBe(before);
        goOn(12);
        expect(ps.particleNum).toBeGreaterThanOrEqual(before + 38);
        expect(fastest(ps)).toBeCloseTo(SPEED, 3);
    });

    it('count the way from where they are asked for, whether that wakes the systems or not', () => {
        const {ps, plays, goOn} = shared();
        // The first frame wakes the systems, 2 units on.
        for (const {root} of plays) root.position.x += 2;
        goOn(1);
        expect(ps.particleNum).toBeGreaterThanOrEqual(40);
    });

    it.each([0.25, 1])('hand on their own speed after a frame of %d s', (seconds) => {
        const {ps, goOn} = shared();
        goOn(3);
        goOn(1, seconds);
        expect(fastest(ps)).toBeCloseTo(SPEED, 2);
    });
});
