/** @jest-environment jsdom */
import {
    ColorRange,
    ConstantColor,
    ConstantValue,
    Gradient,
    IntervalValue,
    ParticleSystem,
    PiecewiseBezier,
    QuarksLoader,
    RandomColor,
    RandomColorBetweenGradient,
} from 'babylon.quarks';
import {EffectBinding} from '../../src/core/binding';
import {EffectHistory} from '../../src/core/history';
import {MainModule} from '../../src/react/modules';
import {TrailsModule} from '../../src/react/TrailsModule';
import {makeSystem, useScene} from '../helpers';
import {click, controlsOf, hasRow, moduleToggle, mount, Mounted, openModule, pick, rowOf, type} from './dom';

describe('Trails module', () => {
    const scene = useScene();
    let mounted: Mounted | null = null;
    afterEach(() => {
        mounted?.unmount();
        mounted = null;
    });

    const open = (system: ParticleSystem, binding = new EffectBinding(system)) => {
        const fakeTexture = (url: string) => ({url, dispose: () => {}}) as never;
        const element = () => (
            <TrailsModule
                binding={binding}
                textureOptions={[{label: 'Streak', url: 'streak.png'}]}
                resolveTexture={fakeTexture}
            />
        );
        mounted = mount(element());
        binding.subscribe(() => mounted!.render(element()));
        const {container} = mounted;
        const section = openModule(container, 'Trails');
        return {container, section, control: (label: string, i = 0) => controlsOf(rowOf(container, label))[i]};
    };

    it('switches the trails on with their defaults, and off again', () => {
        const system = makeSystem(scene.get());
        const {container, section} = open(system);
        expect(system.trails).toBeUndefined();
        expect(hasRow(container, 'Ratio')).toBe(false);
        click(moduleToggle(section));
        expect(system.trails).toEqual(makeSystem(scene.get(), {trails: {}}).trails);
        expect(hasRow(container, 'Ratio')).toBe(true);
        click(moduleToggle(section));
        expect(system.trails).toBeUndefined();
        expect(hasRow(container, 'Ratio')).toBe(false);
    });

    it('edits each setting and leaves the others', () => {
        const width = new IntervalValue(1, 2);
        const system = makeSystem(scene.get(), {trails: {widthOverTrail: width, alphaTest: 0.25}});
        const {control} = open(system);
        type(control('Ratio'), '0.5');
        type(control('Min vertex distance'), '0.05');
        type(control('Texture scale'), '2');
        type(control('Tessellation'), '3');
        pick(control('Texture mode'), 'tile');
        pick(control('Blend mode'), '2');
        pick(control('Texture'), 'streak.png');
        for (const label of [
            'World space',
            'Die with particles',
            'Size affects width',
            'Size affects lifetime',
            'Inherit particle color',
            'Depth write',
        ]) {
            click(control(label));
        }
        expect(system.trails).toMatchObject({
            ratio: 0.5,
            minVertexDistance: 0.05,
            textureScale: 2,
            tessellation: 3,
            textureMode: 'tile',
            blendMode: 2,
            texture: {url: 'streak.png'},
            worldSpace: true,
            dieWithParticles: false,
            sizeAffectsWidth: false,
            sizeAffectsLifetime: true,
            inheritParticleColor: false,
            depthWrite: true,
            alphaTest: 0.25,
        });
        expect(system.trails!.widthOverTrail).toBe(width);
        // Back to none, which is the default.
        type(control('Tessellation'), '0');
        expect(system.trails!.tessellation).toBe(0);
    });

    it('edits its curves and colours', () => {
        const system = makeSystem(scene.get(), {trails: {}});
        const {container, control} = open(system);
        // The number is in the row below, which has no label.
        type(controlsOf(rowOf(container, 'Lifetime').nextElementSibling as HTMLElement)[0], '0.25');
        expect(system.trails!.lifetime).toEqual(new ConstantValue(0.25));
        pick(control('Width over trail'), 'curve');
        expect(system.trails!.widthOverTrail).toBeInstanceOf(PiecewiseBezier);
        pick(control('Color over trail'), 'gradient');
        expect(system.trails!.colorOverTrail).toBeInstanceOf(Gradient);
        pick(control('Color over trail'), 'gradient2');
        expect(system.trails!.colorOverTrail).toBeInstanceOf(RandomColorBetweenGradient);
        pick(control('Color over lifetime'), 'range');
        expect(system.trails!.colorOverLifetime).toBeInstanceOf(ColorRange);
        expect(container.querySelectorAll('input[type=color]').length).toBeGreaterThanOrEqual(2);
        // Trails read Random between two as a blend, so it is not offered.
        const options = Array.from((control('Color over lifetime') as HTMLSelectElement).options);
        expect(options.map((option) => option.value)).toEqual(['constant', 'range', 'gradient', 'gradient2']);
    });

    it('is undone and redone', () => {
        const system = makeSystem(scene.get());
        const binding = new EffectBinding(system);
        const history = new EffectHistory();
        history.attach(binding);
        const {section} = open(system, binding);
        const trailsOf = (json: unknown) => {
            const root = new QuarksLoader(scene.get()).parse(json);
            const node = [root, ...root.getDescendants()].find((n) => 'system' in n);
            return (node as unknown as {system: ParticleSystem}).system.trails;
        };
        click(moduleToggle(section));
        expect(trailsOf(history.undo())).toBeUndefined();
        expect(trailsOf(history.redo())).toMatchObject({ratio: 1, minVertexDistance: 0.2});
    });
});

describe('the start colour of the Main module', () => {
    const scene = useScene();

    it('goes through every kind of colour, keeping the colours', () => {
        const system = makeSystem(scene.get(), {startColor: new ConstantColor({r: 1, g: 0, b: 0, a: 1})});
        const binding = new EffectBinding(system);
        const element = () => <MainModule binding={binding} />;
        const {container, render, unmount} = mount(element());
        binding.subscribe(() => render(element()));
        const mode = () => controlsOf(rowOf(container, 'Start color'))[0];
        pick(mode(), 'random');
        expect(system.startColor).toBeInstanceOf(RandomColor);
        expect((system.startColor as RandomColor).a).toMatchObject({x: 1, y: 0, z: 0, w: 1});
        pick(mode(), 'range');
        expect(system.startColor).toBeInstanceOf(ColorRange);
        pick(mode(), 'gradient');
        expect(system.startColor).toBeInstanceOf(Gradient);
        pick(mode(), 'gradient2');
        expect(system.startColor).toBeInstanceOf(RandomColorBetweenGradient);
        pick(mode(), 'constant');
        expect(system.startColor).toBeInstanceOf(ConstantColor);
        unmount();
    });
});
