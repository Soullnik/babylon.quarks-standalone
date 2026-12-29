import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Vector3} from '@babylonjs/core/Maths/math.vector';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {Scene} from '@babylonjs/core/scene';
import {
    type Behavior,
    ConstantValue,
    EmitSubParticleSystem,
    InheritVelocity,
    type Particle,
    PointEmitter,
    SubParticleEmitMode,
    type TrailParticle,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleEmitter} from '../src/ParticleEmitter';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {QuarksUtil} from '../src/QuarksUtil';
import {SharedEffect} from '../src/SharedEffect';
import {PlayEmission} from '../src/system/PlayEmission';
import {RenderMode} from '../src/VFXBatch';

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

/** Ribbons in world space whose particles the emitter carries along. */
const PINNED: Partial<ParticleSystemParameters> = {
    worldSpace: true,
    renderMode: RenderMode.Trail,
    rendererEmitterSettings: {startLength: new ConstantValue(5), followLocalOrigin: true},
};

/** What lays `smoke` along the way of the particles it carries: the system to hold up, and all to be drawn. */
const CARRIERS: Array<[string, (smoke: ParticleSystem) => ParticleSystem[]]> = [
    ['a system in local space', (smoke) => [smoking(smoke)]],
    ['ribbons in local space', (smoke) => [smoking(smoke, {...PINNED, worldSpace: false})]],
    ['ribbons pinned to the emitter', (smoke) => [smoking(smoke, PINNED)]],
    [
        'a system that emits into one in local space, whose particles do',
        (smoke) => {
            const middle = smoking(smoke, {onlyUsedByOther: true});
            return [smoking(middle), middle];
        },
    ],
    [
        'a system that emits into two that emit into each other',
        (smoke) => {
            const middle = smoking(smoke, {onlyUsedByOther: true});
            const last = smoking(middle, {onlyUsedByOther: true});
            middle.addBehavior(new EmitSubParticleSystem(middle, false, last.emitter, SubParticleEmitMode.Death));
            return [smoking(middle), middle, last];
        },
    ],
];

describe.each(CARRIERS)('what the emitter carries along, %s', (_name, make) => {
    const laying = () => {
        const smoke = system({behaviors: []});
        return {smoke, carriers: make(smoke)};
    };

    it.each(HOLDS)('lays nothing along the jump of one %s', (_hold, hold, release) => {
        const {smoke, carriers} = laying();
        for (const each of [...carriers, smoke]) renderer.addSystem(each);
        const [body] = carriers;
        const rest = carriers.slice(1).map(({emitter}) => emitter);
        const goAll = (frames: number): void => {
            for (let i = 0; i < frames; i++) {
                for (const emitter of rest) emitter.position.x += SPEED * STEP;
                for (const emitter of rest) emitter.computeWorldMatrix(true);
                go(body.emitter, 1);
            }
        };
        body.play();
        goAll(13);
        const before = smoke.particleNum;
        expect(before).toBeGreaterThan(10);

        hold(body);
        for (const emitter of [body.emitter, ...rest]) emitter.position.x += JUMP;
        release(body);
        goAll(1);
        // Of the frame's own way at most.
        expect(smoke.particleNum).toBeLessThanOrEqual(before + 2);
        goAll(12);
        expect(smoke.particleNum).toBeGreaterThanOrEqual(before + 16);
        expect(smoke.particleNum).toBeLessThanOrEqual(before + 23);
    });

    it.each([
        ['first', 0],
        ['second', 1],
    ])(
        'lays nothing along the jump of the %s play as it stands still, and as ever along that of another',
        (_at, at) => {
            /** Where the smoke of two plays lies and how old it is, one of them `held` up as it jumps or not. */
            const laid = (held: boolean): number[][][] => {
                const {smoke, carriers} = laying();
                const root = new TransformNode('effect', scene);
                for (const each of [...carriers, smoke]) each.emitter.parent = root;
                QuarksUtil.addToBatchRenderer(root, renderer);
                const effect = new SharedEffect(root);
                const plays = [0, 1000].map((y) => effect.play({position: new Vector3(0, y, 0)}));
                const goOn = (frames: number): void => {
                    for (let i = 0; i < frames; i++) {
                        for (const each of plays) each.root.position.x += SPEED * STEP;
                        // As a render does; the nodes of the plays read their places again from there.
                        scene.incrementRenderId();
                        renderer.update(STEP);
                    }
                };
                goOn(13);
                plays[at].root.setEnabled(!held);
                goOn(1);
                plays[at].root.position.x += held ? JUMP : 0;
                plays[at].root.setEnabled(true);
                goOn(12);
                const puffs: number[][][] = [[], []];
                for (let i = 0; i < smoke.particleNum; i++) {
                    const {position, age} = smoke.particles[i];
                    puffs[position.y > 500 ? 1 : 0].push([position.x, age]);
                }
                effect.dispose();
                return at === 0 ? puffs : puffs.reverse();
            };
            const [mine, others] = laid(true);
            const [usual, othersAsUsual] = laid(false);
            expect(usual.length).toBeGreaterThan(30);
            // Less by no more than the frame it stood still in, and those it was there and back.
            expect(mine.length).toBeGreaterThanOrEqual(usual.length - 8);
            expect(mine.length).toBeLessThanOrEqual(usual.length);
            expect(mine.filter(([x]) => x > 3 && x < JUMP)).toEqual([]);
            expect(others).toEqual(othersAsUsual);
        }
    );
});

/** Without and with one that has the emitter's speed measured, which here adds none of it. */
const MEASURING: Array<[string, Behavior[]]> = [
    ['no behavior', []],
    ['one that goes by its speed', [new InheritVelocity(new ConstantValue(0))]],
];
const STEPS_A_FRAME = MEASURING.flatMap(([name, behaviors]) =>
    [1, 2, 3].map((steps): [number, string, Behavior[]] => [steps, name, behaviors])
);

describe('a system that has run its course', () => {
    /** One done, with nothing alive, that code or another system gives particles. */
    function done(parameters: Partial<ParticleSystemParameters> = {}): ParticleSystem {
        const ps = system({looping: false, duration: 0.1, emissionOverDistance: new ConstantValue(0), ...parameters});
        renderer.addSystem(ps);
        ps.play();
        for (let i = 0; i < 10; i++) renderer.update(STEP);
        expect(ps.particleNum).toBe(0);
        return ps;
    }

    it('gives what code emits the speed its emitter goes at by then', () => {
        const ps = done();
        go(ps.emitter, 60);
        ps.emitParticles(1);
        go(ps.emitter, 1);
        ps.emitParticles(1);
        expect([0, 1].map((i) => ps.particles[i].velocity.x)).toEqual([
            expect.closeTo(SPEED, 3),
            expect.closeTo(SPEED, 3),
        ]);
    });

    it.each([
        [false, 0],
        [false, 1],
        [false, 2],
        [true, 0],
        [true, 1],
        [true, 2],
    ])('is placed where it is moved to for them, not in motion (looping %s, %d frames before)', (looping, frames) => {
        const ps = done();
        if (looping) {
            ps.looping = true;
            ps.endEmit();
        }
        ps.emitter.position.x += JUMP;
        ps.emitter.computeWorldMatrix(true);
        for (let i = 0; i < frames; i++) renderer.update(STEP);
        ps.emitParticles(1);
        renderer.update(STEP);
        ps.emitParticles(1);
        renderer.update(STEP);
        expect(ps.particleNum).toBe(2);
        expect(fastest(ps)).toBe(0);
    });

    it('has what it was given go with its emitter from the first frame that moves in', () => {
        const ps = done({behaviors: [new InheritVelocity(new ConstantValue(1), 'current')]});
        ps.emitParticles(1);
        for (let i = 0; i < 3; i++) renderer.update(STEP);
        expect(ps.particles[0].position.x).toBe(0);
        go(ps.emitter, 1);
        expect(ps.particles[0].position.x).toBeCloseTo(SPEED * STEP, 5);
    });

    it('starts over elsewhere as something hears of its stop action, not in motion', () => {
        const once: Partial<ParticleSystemParameters> = {
            looping: false,
            duration: 0.1,
            startLife: new ConstantValue(0.1),
            emissionOverDistance: new ConstantValue(0),
            emissionBursts: [{time: 0, count: new ConstantValue(1), cycle: 1, interval: 1, probability: 1}],
        };
        const spark = system({...once, onlyUsedByOther: true, startLife: new ConstantValue(0.5)});
        const shot = system({...once, stopAction: 'disable'});
        shot.addBehavior(new EmitSubParticleSystem(shot, false, spark.emitter, SubParticleEmitMode.Death));
        // Goes on beside it, and has the place of their root read in each frame before that moves.
        const smoke = system({emissionOverDistance: new ConstantValue(0)});
        const root = new TransformNode('effect', scene);
        for (const each of [shot, spark, smoke]) each.emitter.parent = root;
        QuarksUtil.addToBatchRenderer(root, renderer);
        const heard = jest.fn(() => {
            root.position.x += JUMP;
            shot.emitter.setEnabled(true);
            shot.restart();
        });
        shot.emitter.onEnabledStateChangedObservable.add((enabled) => {
            if (!enabled) heard();
        });
        const speeds = new Set<number>();
        for (let i = 0; i < 90; i++) {
            // As a game does that sets it each frame.
            root.position.x += 0;
            scene.incrementRenderId();
            renderer.update(STEP);
            speeds.add(fastest(shot));
        }
        expect(heard).toHaveBeenCalled();
        expect([...speeds]).toEqual([0]);
    });

    it.each<[string, Behavior[], boolean]>([
        ['none', [], false],
        ['one', [new InheritVelocity()], true],
        ['a custom one, which may', [Object.assign(new InheritVelocity(), {type: 'Mine'})], true],
    ])(
        'asks its emitter for its place in a frame only for behaviors that go by its speed: %s',
        (_n, behaviors, asks) => {
            const ps = done({behaviors});
            // Of a play in which something else goes on.
            const spark = system({
                looping: false,
                duration: 0.1,
                emissionOverDistance: new ConstantValue(0),
                behaviors,
            });
            const root = new TransformNode('effect', scene);
            for (const each of [system({behaviors: []}), spark]) each.emitter.parent = root;
            QuarksUtil.addToBatchRenderer(root, renderer);
            new SharedEffect(root).play();
            for (let i = 0; i < 10; i++) renderer.update(STEP);
            const place = jest.spyOn(ParticleEmitter.prototype, 'matrixWorld', 'get');
            const placeOfPlay = jest.spyOn(PlayEmission.prototype, 'rest');
            for (let i = 0; i < 10; i++) renderer.update(STEP);
            const asked = place.mock.contexts.filter((emitter) => emitter === ps.emitter).length;
            const askedOfPlay = placeOfPlay.mock.calls.length;
            place.mockRestore();
            placeOfPlay.mockRestore();
            expect([asked > 0, askedOfPlay > 0]).toEqual([asks, asks]);
        }
    );

    it.each(STEPS_A_FRAME)('has no ribbon begin on the way there, %d steps a frame, %s', (steps, _name, behaviors) => {
        const long = {...PINNED.rendererEmitterSettings, startLength: new ConstantValue(9)};
        const slash = done({...PINNED, rendererEmitterSettings: long, behaviors});
        slash.emitter.position.x = JUMP;
        slash.emitter.computeWorldMatrix(true);
        slash.emitParticles(1);
        for (let i = 0; i < 2; i++) renderer.update(steps * STEP);
        const ribbon = slash.particles[0] as TrailParticle;
        const samples = Array.from(
            {length: ribbon.historyCount},
            (_, i) => ribbon.historyPositions[ribbon.getHistoryIndex(i) * 3]
        );
        expect(samples).toEqual(Array.from({length: 2 * steps}, () => JUMP));
    });

    describe.each([
        ['looping', true, false],
        ['that ends', false, false],
        ['looping, played in many places', true, true],
        ['that ends, played in many places', false, true],
    ])('that the drops of a moving effect splash into (%s)', (_kind, looping, shared) => {
        /** Has a drop die each second for a while, with a splash of `parameters` alive a tenth, looked at each frame. */
        function rain(
            parameters: Partial<ParticleSystemParameters>,
            seconds: number,
            look: (p: Particle) => void,
            way = (_time: number) => SPEED * seconds
        ) {
            const splash = system({
                looping,
                duration: 0.1,
                startLife: new ConstantValue(0.1),
                emissionOverDistance: new ConstantValue(0),
                emissionBursts: [{time: 0, count: new ConstantValue(3), cycle: 1, interval: 1, probability: 1}],
                onlyUsedByOther: true,
                ...parameters,
            });
            const drops = system({
                duration: 1,
                startLife: new ConstantValue(0.3),
                emissionOverDistance: new ConstantValue(0),
                emissionBursts: [{time: 0, count: new ConstantValue(1), cycle: 1, interval: 1, probability: 1}],
                behaviors: [],
            });
            drops.addBehavior(new EmitSubParticleSystem(drops, false, splash.emitter, SubParticleEmitMode.Death));
            const root = new TransformNode('effect', scene);
            for (const each of [drops, splash]) each.emitter.parent = root;
            QuarksUtil.addToBatchRenderer(root, renderer);
            const node = shared ? new SharedEffect(root).play().root : root;
            for (let time = 0; time < 3.5; time += seconds) {
                node.position.x += way(time);
                scene.incrementRenderId();
                renderer.update(seconds);
                for (let i = 0; i < splash.particleNum; i++) look(splash.particles[i]);
            }
        }

        it('hands on the speed of the effect to every splash', () => {
            const speeds = new Set<number>();
            rain({}, STEP, ({velocity}) => speeds.add(Math.round(velocity.length() * 100) / 100));
            expect([...speeds]).toEqual([SPEED]);
        });

        it('hands on none of a jump of the effect before one', () => {
            const speeds = new Set<number>();
            let splashes = 0;
            const look = ({velocity}: Particle) => {
                splashes++;
                speeds.add(velocity.length());
            };
            // A drop dies about 1.3 s.
            for (let jump = 75; jump < 82; jump++) {
                rain({}, STEP, look, (time) => (Math.round(time / STEP) === jump ? JUMP : 0));
            }
            expect(splashes).toBeGreaterThan(0);
            expect([...speeds]).toEqual([0]);
        });

        it.each(STEPS_A_FRAME)(
            'has no ribbon begin where the last ended, %d steps a frame, %s',
            (steps, _n, behaviors) => {
                let longest = 0;
                rain({...PINNED, behaviors}, steps * STEP, (particle) => {
                    const ribbon = particle as TrailParticle;
                    for (let i = 0; i < ribbon.historyCount; i++) {
                        const x = ribbon.historyPositions[ribbon.getHistoryIndex(i) * 3];
                        longest = Math.max(longest, Math.abs(x - ribbon.position.x));
                    }
                });
                // No longer than the way of five steps and those of its first frame.
                expect(longest).toBeGreaterThan(0);
                expect(longest).toBeLessThan(SPEED * (5 + steps) * STEP);
            }
        );
    });
});

describe('an emitter that goes on out of view', () => {
    /** Has `flown` go on out of every camera's view for a second; `before` is how many particles `watched` had when it left. */
    function out(flown: ParticleSystem, watched = flown): {camera: FreeCamera; before: number} {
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
        return {camera, before};
    }

    /** {@link out}, and one frame more in view. */
    function outAndBack(flown: ParticleSystem, watched = flown): number {
        const {camera, before} = out(flown, watched);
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

    it.each(HOLDS.slice(0, 3))(
        'and is then %s lays nothing along a jump as code has it catch up',
        (_n, hold, release) => {
            const smoke = system({behaviors: []});
            const body = smoking(smoke, {cullingMode: 'pauseAndCatchUp'});
            const {before} = out(body, smoke);
            hold(body);
            renderer.update(STEP);
            body.emitter.position.x += JUMP;
            release(body);
            body.emitParticles(1);
            expect(smoke.particleNum).toBeLessThanOrEqual(before + 1);
        }
    );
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
