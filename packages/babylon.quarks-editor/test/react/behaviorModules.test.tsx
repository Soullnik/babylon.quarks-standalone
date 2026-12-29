/** @jest-environment jsdom */
import {
    Bezier,
    ChangeEmitDirection,
    ConstantValue,
    FrameOverLife,
    GravityForce,
    IntervalValue,
    LimitSpeedOverLife,
    PiecewiseBezier,
    RandomBetweenCurves,
    SizeBySpeed,
    SpeedOverLife,
    Vector3Function,
} from 'babylon.quarks';
import {EffectBinding} from '../../src/core/binding';
import {findBehavior} from '../../src/core/colors';
import {EffectHistory} from '../../src/core/history';
import {parseEffectFromJson} from '../../src/core/loadEffect';
import {
    AttractorModule,
    EmitDirectionModule,
    LimitSpeedOverLifeModule,
    SizeBySpeedModule,
    SpeedOverLifeModule,
    TextureSheetModule,
} from '../../src/react/behaviorModules';
import {makeSystem, useScene} from '../helpers';
import {click, controlsOf, hasRow, moduleToggle, mount, Mounted, openModule, pick, rowOf, type} from './dom';

describe('Texture Sheet Animation module', () => {
    const scene = useScene();
    let mounted: Mounted | null = null;
    afterEach(() => {
        mounted?.unmount();
        mounted = null;
    });

    it('plays the sheet by life or by frame rate, over a segment, from a random start frame', () => {
        const system = makeSystem(scene.get(), {uTileCount: 4, vTileCount: 2});
        const binding = new EffectBinding(system);
        const element = () => <TextureSheetModule binding={binding} />;
        mounted = mount(element());
        binding.subscribe(() => mounted!.render(element()));
        const {container} = mounted;
        openModule(container, 'Texture Sheet Animation');
        const frames = () => findBehavior<FrameOverLife>(system.behaviors, 'FrameOverLife')!;

        expect(hasRow(container, 'Time mode')).toBe(false);
        click(controlsOf(rowOf(container, 'Animate frames'))[0]);
        expect(frames().isPlain()).toBe(true);
        expect(hasRow(container, 'FPS')).toBe(false);

        type(controlsOf(rowOf(container, 'Cycles'))[0], '3');
        expect(frames().cycles).toBe(3);

        // FPS mode starts with the whole sheet as the segment.
        pick(controlsOf(rowOf(container, 'Time mode'))[0], 'fps');
        expect(frames().fps).toBe(12);
        expect(frames().frameCount).toBe(8);
        expect(hasRow(container, 'Cycles')).toBe(false);
        type(controlsOf(rowOf(container, 'FPS'))[0], '24');
        type(controlsOf(rowOf(container, 'Frame count'))[0], '5');
        click(controlsOf(rowOf(container, 'Loop'))[0]);
        click(controlsOf(rowOf(container, 'Random frame'))[0]);
        expect(frames()).toMatchObject({fps: 24, frameCount: 5, loop: false, random: true});

        click(controlsOf(rowOf(container, 'Start frame'))[0]);
        expect(frames().startFrame).toEqual(new IntervalValue(0, 8));
        type(controlsOf(rowOf(container, 'Start frame'))[1], '3');
        expect(frames().startFrame).toEqual(new IntervalValue(0, 3));
        click(controlsOf(rowOf(container, 'Start frame'))[0]);
        expect(frames().startFrame).toBeUndefined();

        pick(controlsOf(rowOf(container, 'Time mode'))[0], 'life');
        expect(frames().fps).toBe(0);
        expect(frames().frameCount).toBe(5);

        // A start frame needs a segment to wrap into: enabling it on a plain sheet sets one.
        type(controlsOf(rowOf(container, 'Frame count'))[0], '0');
        click(controlsOf(rowOf(container, 'Start frame'))[0]);
        expect(frames().frameCount).toBe(8);
        // A loaded constant start frame shows as its count and is replaced by a range on edit.
        frames().startFrame = new ConstantValue(4);
        binding.markChanged();
        expect((controlsOf(rowOf(container, 'Start frame'))[1] as HTMLInputElement).value).toBe('4');
        type(controlsOf(rowOf(container, 'Start frame'))[1], '2');
        expect(frames().startFrame).toEqual(new IntervalValue(0, 2));
    });

    it('leaves no frame count of the whole sheet behind in the lifetime mode', () => {
        const system = makeSystem(scene.get(), {uTileCount: 4, vTileCount: 2});
        const binding = new EffectBinding(system);
        const element = () => <TextureSheetModule binding={binding} />;
        mounted = mount(element());
        binding.subscribe(() => mounted!.render(element()));
        const {container} = mounted;
        openModule(container, 'Texture Sheet Animation');
        const control = (label: string) => controlsOf(rowOf(container, label))[0];
        const count = () => findBehavior<FrameOverLife>(system.behaviors, 'FrameOverLife')!.frameCount;

        click(control('Animate frames'));
        pick(control('Time mode'), 'fps');
        expect(count()).toBe(8);
        pick(control('Time mode'), 'life');
        expect(count()).toBe(0);
        click(control('Start frame'));
        expect(count()).toBe(8);
        click(control('Start frame'));
        expect(count()).toBe(0);

        // It stays for as long as one of the two needs it.
        click(control('Start frame'));
        pick(control('Time mode'), 'fps');
        click(control('Start frame'));
        expect(count()).toBe(8);
        click(control('Start frame'));
        pick(control('Time mode'), 'life');
        expect(count()).toBe(8);
        click(control('Start frame'));
        expect(count()).toBe(0);

        // The sheet cut anew, it counts that one's frames, and goes as well.
        pick(control('Time mode'), 'fps');
        type(control('Tiles V'), '4');
        expect(count()).toBe(16);
        type(control('Tiles U'), '2');
        expect(count()).toBe(8);
        pick(control('Time mode'), 'life');
        expect(count()).toBe(0);
        type(control('Tiles U'), '4');
        expect(count()).toBe(0);

        // Fewer frames than the sheet has are the user's own, and stay when it comes to have as many
        // on the way, here with the first digit typed.
        type(control('Frame count'), '4');
        pick(control('Time mode'), 'fps');
        type(control('Tiles U'), '1');
        type(control('Tiles U'), '12');
        expect(count()).toBe(4);
        pick(control('Time mode'), 'life');
        expect(count()).toBe(4);
    });

    it('plays every tile of the sheet over the life, in a loop if the last is to fade into the first', () => {
        const system = makeSystem(scene.get(), {uTileCount: 4, vTileCount: 2});
        const binding = new EffectBinding(system);
        const element = () => <TextureSheetModule binding={binding} />;
        mounted = mount(element());
        binding.subscribe(() => mounted!.render(element()));
        const {container} = mounted;
        openModule(container, 'Texture Sheet Animation');
        const control = (label: string) => controlsOf(rowOf(container, label))[0];
        const frames = () => findBehavior<FrameOverLife>(system.behaviors, 'FrameOverLife')!;
        /** Height in the graph of the curve's keys. */
        const keys = () => [...container.querySelectorAll('circle')].map((key) => Number(key.getAttribute('cy')));

        // From the first tile up to the end of the last, which the graph reaches.
        click(control('Animate frames'));
        const curve = frames().frame as PiecewiseBezier;
        expect([0, 0.25, 0.5, 0.75, 1].map((t) => curve.genValue([], t))).toEqual([0, 2, 4, 6, 8]);
        const [first, last] = [keys()[0], keys().pop()!];
        expect(last).toBeLessThan(first);
        type(control('Tiles V'), '4');
        expect(keys().pop()!).toBeCloseTo((first + last) / 2, 5);

        // What it loops by shows only on tiles that blend.
        expect(hasRow(container, 'Loop')).toBe(false);
        click(control('Blend tiles'));
        expect((control('Loop') as HTMLInputElement).checked).toBe(false);
        click(control('Loop'));
        expect(frames().loop).toBe(true);
        // Set, it can always be seen and taken off.
        click(control('Blend tiles'));
        expect(system.blendTiles).toBe(false);
        click(control('Loop'));
        expect(frames().loop).toBe(false);
        expect(hasRow(container, 'Loop')).toBe(false);
    });

    it('loops at a frame rate until it is told not to, whatever it does over the life', () => {
        const system = makeSystem(scene.get(), {uTileCount: 4, vTileCount: 2, blendTiles: true});
        const binding = new EffectBinding(system);
        const element = () => <TextureSheetModule binding={binding} />;
        mounted = mount(element());
        binding.subscribe(() => mounted!.render(element()));
        const {container} = mounted;
        openModule(container, 'Texture Sheet Animation');
        const control = (label: string) => controlsOf(rowOf(container, label))[0] as HTMLInputElement;

        click(control('Animate frames'));
        expect(control('Loop').checked).toBe(false);
        pick(control('Time mode'), 'fps');
        expect(control('Loop').checked).toBe(true);
        pick(control('Time mode'), 'life');
        expect(control('Loop').checked).toBe(false);
        const frames = findBehavior<FrameOverLife>(system.behaviors, 'FrameOverLife')!;
        // What goes by the mode is nothing to write to a file.
        expect(frames.toJSON()).not.toHaveProperty('loop');
        pick(control('Time mode'), 'fps');
        click(control('Loop'));
        expect(frames.loop).toBe(false);
        pick(control('Time mode'), 'fps');
        expect(frames.loop).toBe(false);

        // Set in one mode, it does not count in the other.
        click(control('Loop'));
        pick(control('Time mode'), 'life');
        expect(control('Loop').checked).toBe(false);
        click(control('Loop'));
        pick(control('Time mode'), 'fps');
        click(control('Loop'));
        pick(control('Time mode'), 'life');
        pick(control('Time mode'), 'fps');
        expect(control('Loop').checked).toBe(true);
    });

    it('starts from the first frame at a frame rate, and has its curve again over the life', () => {
        const system = makeSystem(scene.get(), {uTileCount: 4, vTileCount: 2});
        const binding = new EffectBinding(system);
        const element = () => <TextureSheetModule binding={binding} />;
        mounted = mount(element());
        binding.subscribe(() => mounted!.render(element()));
        const {container} = mounted;
        openModule(container, 'Texture Sheet Animation');
        const control = (label: string) => controlsOf(rowOf(container, label))[0];
        const frames = () => findBehavior<FrameOverLife>(system.behaviors, 'FrameOverLife')!;

        click(control('Animate frames'));
        const {frame} = frames();
        pick(control('Time mode'), 'fps');
        expect(frames().frame).toEqual(new ConstantValue(0));
        pick(control('Time mode'), 'fps');
        pick(control('Time mode'), 'life');
        expect(frames().frame).toBe(frame);

        // A curve from another frame on, and one drawn at the frame rate.
        const later = new PiecewiseBezier([[new Bezier(3, 4, 5, 6), 0]]);
        frames().frame = later;
        pick(control('Time mode'), 'fps');
        expect(frames().frame).toEqual(new ConstantValue(3));
        const drawn = new PiecewiseBezier([[new Bezier(2, 2, 2, 2), 0]]);
        frames().frame = drawn;
        pick(control('Time mode'), 'life');
        expect(frames().frame).toBe(drawn);
    });

    it('has its curve again over the life after an undo has built the effect anew', () => {
        const curve = new PiecewiseBezier([[new Bezier(4, 5, 7, 8), 0]]);
        const behaviors = [new FrameOverLife(curve)];
        let binding = new EffectBinding(makeSystem(scene.get(), {uTileCount: 4, vTileCount: 2, behaviors}));
        const history = new EffectHistory();
        history.attach(binding);
        const element = () => <TextureSheetModule binding={binding} />;
        mounted = mount(element());
        const {container} = mounted;
        const mode = (value: string) => {
            openModule(container, 'Texture Sheet Animation');
            pick(controlsOf(rowOf(container, 'Time mode'))[0], value);
            mounted!.render(element());
        };
        const frames = () => findBehavior<FrameOverLife>(binding.system.behaviors, 'FrameOverLife')!;
        /** Loads a snapshot of the history, as its host does. */
        const load = (json: unknown) => {
            const {systems} = parseEffectFromJson(scene.get(), null, json, {registerRenderer: false});
            binding = new EffectBinding(systems[0]);
            history.attach(binding);
            mounted!.render(element());
        };

        mode('fps');
        const before = frames();
        load(history.undo());
        expect(frames().frame.type).toBe('function');
        load(history.redo());
        expect(frames()).not.toBe(before);
        expect(frames().frame).toEqual(new ConstantValue(4));
        mode('life');
        expect(frames().frame).toEqual(curve);
    });

    it('plays over the life what an effect loaded at a frame rate played there', () => {
        const system = makeSystem(scene.get(), {uTileCount: 4, vTileCount: 2, blendTiles: true});
        const binding = new EffectBinding(system);
        const element = () => <TextureSheetModule binding={binding} />;
        mounted = mount(element());
        binding.subscribe(() => mounted!.render(element()));
        const {container} = mounted;
        openModule(container, 'Texture Sheet Animation');
        const control = (label: string) => controlsOf(rowOf(container, label))[0];
        /** Where the curve begins and ends that `loaded` gets for the life. */
        const ends = (loaded: FrameOverLife) => {
            binding.apply(() => (system.behaviors = [loaded]));
            pick(control('Time mode'), 'life');
            expect(loaded).toMatchObject({fps: 0, loop: false});
            const curve = loaded.frame as PiecewiseBezier;
            return [curve.genValue([], 0), curve.genValue([], 1)];
        };
        const still = (frame: number) => new ConstantValue(frame);

        expect(ends(new FrameOverLife(still(0), {fps: 10, frameCount: 8}))).toEqual([0, 8]);
        expect(ends(new FrameOverLife(new IntervalValue(0, 8), {fps: 10, frameCount: 8}))).toEqual([0, 8]);
        // A part from the first tile on ends where its frames do, one from a later tile on its last.
        expect(ends(new FrameOverLife(still(0), {fps: 10, frameCount: 3}))).toEqual([0, 3]);
        expect(ends(new FrameOverLife(still(2), {fps: 10, frameCount: 4}))).toEqual([2, 5]);
        expect(ends(new FrameOverLife(still(4), {fps: 10, frameCount: 4}))).toEqual([4, 8]);
        // In a row the frames count from its first.
        const row = {fps: 10, rowLength: 4, rowCount: 2, row: 1};
        expect(ends(new FrameOverLife(still(0), {...row, frameCount: 4}))).toEqual([0, 4]);
        expect(ends(new FrameOverLife(still(1), {...row, frameCount: 2}))).toEqual([1, 2]);
        expect(ends(new FrameOverLife(still(6), row))).toEqual([3, 4]);
        // From a start frame it goes round from the first tile on.
        const startFrame = new IntervalValue(0, 4);
        expect(ends(new FrameOverLife(still(4), {fps: 10, frameCount: 4, startFrame}))).toEqual([0, 4]);
        // Without a blend the last tile of a part can have its whole share, and shows none after it.
        system.blendTiles = false;
        expect(ends(new FrameOverLife(still(2), {fps: 10, frameCount: 4}))).toEqual([2, 6]);
    });
});

describe('Attractor module', () => {
    const scene = useScene();
    let mounted: Mounted | null = null;
    afterEach(() => {
        mounted?.unmount();
        mounted = null;
    });

    it('adds a point gravity with its centre and strength', () => {
        const system = makeSystem(scene.get());
        const binding = new EffectBinding(system);
        const element = () => <AttractorModule binding={binding} />;
        mounted = mount(element());
        binding.subscribe(() => mounted!.render(element()));
        const {container} = mounted;
        const section = openModule(container, 'Attractor');
        click(moduleToggle(section));
        const attractor = () => findBehavior<GravityForce>(system.behaviors, 'GravityForce')!;
        expect(attractor().magnitude).toBe(1);
        type(controlsOf(rowOf(container, 'Center'))[1], '2');
        type(controlsOf(rowOf(container, 'Strength'))[0], '5');
        expect([attractor().center.x, attractor().center.y, attractor().center.z]).toEqual([0, 2, 0]);
        expect(attractor().magnitude).toBe(5);
        click(moduleToggle(section));
        expect(findBehavior(system.behaviors, 'GravityForce')).toBeUndefined();
    });
});

describe('Randomize Direction module', () => {
    const scene = useScene();
    let mounted: Mounted | null = null;
    afterEach(() => {
        mounted?.unmount();
        mounted = null;
    });

    it('offers no curve for the angle, which is sampled once per particle', () => {
        const system = makeSystem(scene.get());
        const binding = new EffectBinding(system);
        const element = () => <EmitDirectionModule binding={binding} />;
        mounted = mount(element());
        binding.subscribe(() => mounted!.render(element()));
        const section = openModule(mounted.container, 'Randomize Direction');
        click(moduleToggle(section));
        const direction = () => findBehavior<ChangeEmitDirection>(system.behaviors, 'ChangeEmitDirection')!;
        expect(direction()).toBeDefined();
        const mode = controlsOf(rowOf(mounted.container, 'Angle (rad)'))[0] as HTMLSelectElement;
        expect(Array.from(mode.options).map((o) => o.value)).toEqual(['constant', 'random']);
        pick(mode, 'constant');
        expect(direction().angle).toBeInstanceOf(ConstantValue);
    });
});

describe('Speed over Lifetime module', () => {
    const scene = useScene();
    let mounted: Mounted | null = null;
    afterEach(() => {
        mounted?.unmount();
        mounted = null;
    });

    it('shows both curves of an imported Random Between Two Curves and keeps them through a switch', () => {
        const system = makeSystem(scene.get());
        const flat = (v: number) => new PiecewiseBezier([[new Bezier(v, v, v, v), 0]]);
        system.addBehavior(new SpeedOverLife(new RandomBetweenCurves(flat(0.5), flat(2))));
        const binding = new EffectBinding(system);
        const element = () => <SpeedOverLifeModule binding={binding} />;
        mounted = mount(element());
        binding.subscribe(() => mounted!.render(element()));
        const section = openModule(mounted.container, 'Speed over Lifetime');
        expect(section.querySelectorAll('svg[width]')).toHaveLength(2);
        const speed = () => findBehavior<SpeedOverLife>(system.behaviors, 'SpeedOverLife')!.speed;
        click(controlsOf(rowOf(section, 'Two curves'))[0]);
        expect(speed()).toBeInstanceOf(PiecewiseBezier);
        click(controlsOf(rowOf(section, 'Two curves'))[0]);
        expect(speed()).toBeInstanceOf(RandomBetweenCurves);
    });
});

describe('Separate Axes', () => {
    const scene = useScene();
    let mounted: Mounted | null = null;
    afterEach(() => {
        mounted?.unmount();
        mounted = null;
    });

    it('gives Limit Speed over Lifetime a limit per axis and a space', () => {
        const system = makeSystem(scene.get());
        system.addBehavior(new LimitSpeedOverLife(new PiecewiseBezier([[new Bezier(2, 2, 2, 2), 0]]), 0.5));
        const binding = new EffectBinding(system);
        const element = () => <LimitSpeedOverLifeModule binding={binding} />;
        mounted = mount(element());
        binding.subscribe(() => mounted!.render(element()));
        const section = openModule(mounted.container, 'Limit Speed over Lifetime');
        const limit = () => findBehavior<LimitSpeedOverLife>(system.behaviors, 'LimitSpeedOverLife')!;
        expect(hasRow(section, 'Space')).toBe(false);

        click(controlsOf(rowOf(section, 'Separate axes'))[0]);
        const speed = limit().speed as Vector3Function;
        expect(speed).toBeInstanceOf(Vector3Function);
        expect((speed.y as PiecewiseBezier).toJSON()).toEqual(
            new PiecewiseBezier([[new Bezier(2, 2, 2, 2), 0]]).toJSON()
        );
        expect(section.querySelectorAll('svg[width]')).toHaveLength(3);
        pick(controlsOf(rowOf(section, 'Space'))[0], 'world');
        expect(limit().space).toBe('world');

        click(controlsOf(rowOf(section, 'Separate axes'))[0]);
        expect(limit().speed).toBeInstanceOf(PiecewiseBezier);
        expect(hasRow(section, 'Space')).toBe(false);
    });

    it('gives Size by Speed a curve per axis', () => {
        const system = makeSystem(scene.get());
        system.addBehavior(
            new SizeBySpeed(new PiecewiseBezier([[new Bezier(1, 1, 1, 1), 0]]), new IntervalValue(0, 5))
        );
        const binding = new EffectBinding(system);
        const element = () => <SizeBySpeedModule binding={binding} />;
        mounted = mount(element());
        binding.subscribe(() => mounted!.render(element()));
        const section = openModule(mounted.container, 'Size by Speed');
        click(controlsOf(rowOf(section, 'Separate axes'))[0]);
        expect(findBehavior<SizeBySpeed>(system.behaviors, 'SizeBySpeed')!.size).toBeInstanceOf(Vector3Function);
    });
});

describe('curve modules with a constant or a range', () => {
    const scene = useScene();
    let mounted: Mounted | null = null;
    afterEach(() => {
        mounted?.unmount();
        mounted = null;
    });

    it('keeps exported constant limits per axis, and a range as two flat curves', () => {
        const system = makeSystem(scene.get());
        system.addBehavior(
            new LimitSpeedOverLife(
                new Vector3Function(new ConstantValue(2), new IntervalValue(0.5, 1), new ConstantValue(3)),
                1
            )
        );
        const binding = new EffectBinding(system);
        const element = () => <LimitSpeedOverLifeModule binding={binding} />;
        mounted = mount(element());
        binding.subscribe(() => mounted!.render(element()));
        const section = openModule(mounted.container, 'Limit Speed over Lifetime');
        const limit = () => findBehavior<LimitSpeedOverLife>(system.behaviors, 'LimitSpeedOverLife')!;

        // Off: the X limit, a constant 2, becomes a flat curve at 2.
        click(controlsOf(rowOf(section, 'Separate axes'))[0]);
        const one = limit().speed as PiecewiseBezier;
        expect(one).toBeInstanceOf(PiecewiseBezier);
        expect(one.genValue([], 0.5)).toBeCloseTo(2);

        // On again from a range: every axis gets the two flat curves at its ends.
        binding.apply(() => (limit().speed = new IntervalValue(0.5, 1)));
        click(controlsOf(rowOf(section, 'Separate axes'))[0]);
        const y = (limit().speed as Vector3Function).y as RandomBetweenCurves;
        expect(y).toBeInstanceOf(RandomBetweenCurves);
        expect(y.curve1.genValue([], 0.5)).toBeCloseTo(0.5);
        expect(y.curve2.genValue([], 0.5)).toBeCloseTo(1);
    });
});
