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

    it('holds the last frame of a sheet played over the life, once its frames blend', () => {
        const system = makeSystem(scene.get(), {uTileCount: 4, vTileCount: 2});
        const binding = new EffectBinding(system);
        const element = () => <TextureSheetModule binding={binding} />;
        mounted = mount(element());
        binding.subscribe(() => mounted!.render(element()));
        const {container} = mounted;
        openModule(container, 'Texture Sheet Animation');
        const toggle = (label: string) => click(controlsOf(rowOf(container, label))[0]);
        const frames = () => findBehavior<FrameOverLife>(system.behaviors, 'FrameOverLife')!;
        /** Height in the graph of the curve's last key, which is on frame 7. */
        const lastKey = () => Number([...container.querySelectorAll('circle')].pop()!.getAttribute('cy'));

        toggle('Animate frames');
        expect(hasRow(container, 'Clamp blending')).toBe(false);
        const top = lastKey();
        toggle('Blend tiles');
        toggle('Clamp blending');
        expect(frames().clampBlending).toBe(true);
        // The graph reaches one frame further, so that a curve can give the last one its time too.
        expect(lastKey()).toBeGreaterThan(top);

        // A frame rate holds it by "Loop".
        pick(controlsOf(rowOf(container, 'Time mode'))[0], 'fps');
        expect(hasRow(container, 'Clamp blending')).toBe(false);
        pick(controlsOf(rowOf(container, 'Time mode'))[0], 'life');
        expect(frames().clampBlending).toBe(true);

        // On, it can always be seen and taken off.
        toggle('Blend tiles');
        expect(system.blendTiles).toBe(false);
        toggle('Clamp blending');
        expect(frames().clampBlending).toBe(false);
        expect(hasRow(container, 'Clamp blending')).toBe(false);
        expect(lastKey()).toBe(top);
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
