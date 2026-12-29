/** @jest-environment jsdom */
import {act, useState} from 'react';
import type {GradientStop} from '../../src/core/colors';
import {buildGradient, readGradientStops} from '../../src/core/colors';
import {buildCurve, readPieces, type CurvePiece} from '../../src/core/values';
import {AssetsPanel} from '../../src/react/AssetsPanel';
import {CurveEditor} from '../../src/react/CurveEditor';
import {GradientEditor} from '../../src/react/GradientEditor';
import {click, mount, rowOf, type, type Mounted} from './dom';

// jsdom has no pointer capture and lays nothing out.
Element.prototype.setPointerCapture = () => {};
Element.prototype.releasePointerCapture = () => {};
const WIDTH = 200;

/** What a dispatched event left behind, for the listener the editor has on the window. */
function press(target: Element, init: KeyboardEventInit = {}): boolean {
    const event = new KeyboardEvent('keydown', {key: 'Delete', bubbles: true, cancelable: true, ...init});
    act(() => {
        target.dispatchEvent(event);
    });
    return event.defaultPrevented;
}

function pointer(name: 'pointerdown' | 'pointermove' | 'pointerup', target: Element, x = 0, y = 0): void {
    act(() => {
        target.dispatchEvent(new MouseEvent(name, {bubbles: true, clientX: x, clientY: y}));
    });
}

describe('Delete in a widget with a selection of its own', () => {
    let mounted: Mounted | null = null;
    beforeEach(() => {
        jest.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
            left: 0,
            top: 0,
            width: WIDTH,
        } as DOMRect);
    });
    afterEach(() => {
        mounted?.unmount();
        mounted = null;
        jest.restoreAllMocks();
    });

    describe('gradient', () => {
        let stops: GradientStop[];
        const at = (...positions: number[]): GradientStop[] =>
            positions.map((pos) => ({pos, r: pos, g: 0, b: 0, a: 1}));
        /** The editor over a gradient, as the inspector has it: each edit is read back from the gradient. */
        function Gradient(props: {start: GradientStop[]}) {
            const [gradient, setGradient] = useState(() => buildGradient(props.start));
            stops = readGradientStops(gradient);
            return <GradientEditor stops={stops} onChange={(next) => setGradient(buildGradient(next))} />;
        }
        const bar = () => mounted!.container.querySelector<HTMLElement>('[tabindex="-1"]')!;
        const positions = () => stops.map((stop) => stop.pos);
        const position = () => Number(rowOf(mounted!.container, 'Stop position').querySelector('input')!.value);

        it('removes the selected stop, then its neighbour, and keeps the last two', () => {
            mounted = mount(<Gradient start={at(0, 0.3, 0.6, 1)} />);
            pointer('pointerdown', bar().children[2]);
            expect(document.activeElement).toBe(bar());
            expect(position()).toBe(0.6);
            expect(press(bar())).toBe(true);
            expect(positions()).toEqual([0, 0.3, 1]);
            expect(position()).toBe(0.3);
            // Held down, the key is taken but deletes nothing more.
            expect(press(bar(), {repeat: true})).toBe(true);
            expect(positions()).toEqual([0, 0.3, 1]);
            expect(press(bar())).toBe(true);
            expect(positions()).toEqual([0, 1]);
            expect(press(bar())).toBe(true);
            expect(positions()).toEqual([0, 1]);
        });

        it('selects a stop added between two others, so Delete takes that one', () => {
            mounted = mount(<Gradient start={at(0, 0.8, 1)} />);
            pointer('pointerdown', bar(), WIDTH * 0.25);
            expect(positions()).toEqual([0, 0.25, 0.8, 1]);
            expect(position()).toBe(0.25);
            press(bar());
            expect(positions()).toEqual([0, 0.8, 1]);
        });

        it('leaves Delete to a field being typed in, and takes it from the button', () => {
            mounted = mount(<Gradient start={at(0, 0.5, 1)} />);
            pointer('pointerdown', bar().children[1]);
            const field = rowOf(mounted.container, 'Stop position').querySelector('input')!;
            expect(press(field)).toBe(false);
            expect(press(bar(), {key: 'a'})).toBe(false);
            expect(positions()).toEqual([0, 0.5, 1]);
            const button = mounted.container.querySelector('button')!;
            expect(press(button)).toBe(true);
            expect(positions()).toEqual([0, 1]);
            expect(mounted.container.querySelector('button')).toBeNull();
        });

        it('removes with the button what Delete would', () => {
            mounted = mount(<Gradient start={at(0, 0.5, 1)} />);
            pointer('pointerdown', bar().children[2]);
            click(mounted.container.querySelector('button')!);
            expect(positions()).toEqual([0, 0.5]);
            expect(position()).toBe(0.5);
        });

        it('keeps hold of a stop dragged against its neighbours, or typed past them', () => {
            mounted = mount(<Gradient start={at(0, 0.4, 0.6, 1)} />);
            pointer('pointerdown', bar().children[2]);
            pointer('pointermove', bar().children[2], WIDTH * 0.5);
            expect(positions()).toEqual([0, 0.4, 0.5, 1]);
            for (const x of [0.4, 0.1]) {
                pointer('pointermove', bar().children[2], WIDTH * x);
                expect(positions()).toEqual([0, 0.4, 0.41, 1]);
            }
            pointer('pointermove', bar().children[2], WIDTH);
            expect(positions()).toEqual([0, 0.4, 0.99, 1]);
            pointer('pointerup', bar().children[2]);
            pointer('pointermove', bar().children[2], 0);
            expect(positions()).toEqual([0, 0.4, 0.99, 1]);

            // The ends go no farther than their neighbours.
            pointer('pointerdown', bar().children[0]);
            pointer('pointermove', bar().children[0], WIDTH * 0.2);
            pointer('pointermove', bar().children[0], -50);
            expect(positions()).toEqual([0, 0.4, 0.99, 1]);
            pointer('pointerup', bar().children[0]);

            type(rowOf(mounted.container, 'Stop position').querySelector('input')!, '0.7');
            expect(positions()).toEqual([0.4, 0.7, 0.99, 1]);
            type(rowOf(mounted.container, 'Stop alpha').querySelector('input')!, '0.5');
            expect(stops.map((stop) => stop.a)).toEqual([1, 0.5, 1, 1]);
            type(mounted.container.querySelector('input[type=color]')!, '#00ff00');
            expect(stops[1]).toMatchObject({r: 0, g: 1, b: 0, a: 0.5});
        });
    });

    describe('gradient with a hard edge', () => {
        let stops: GradientStop[] = [];
        const drag = (index: number, x: number) => {
            const bar = mounted!.container.querySelector<HTMLElement>('[tabindex="-1"]')!;
            pointer('pointerdown', bar.children[index]);
            pointer('pointermove', bar.children[index], WIDTH * x);
            pointer('pointerup', bar.children[index]);
        };
        function Gradient(props: {positions: number[]}) {
            const [gradient, setGradient] = useState(() =>
                buildGradient(props.positions.map((pos) => ({pos, r: pos, g: 0, b: 0, a: 1})))
            );
            stops = readGradientStops(gradient);
            return <GradientEditor stops={stops} onChange={(next) => setGradient(buildGradient(next))} />;
        }

        it('keeps stops that are close together, and lets them be dragged apart', () => {
            mounted = mount(<Gradient positions={[0, 0.495, 0.5, 0.505, 1]} />);
            for (const x of [0.51, 0.49, 0.1]) drag(2, x);
            expect(stops.map((stop) => stop.pos)).toEqual([0, 0.495, 0.5, 0.505, 1]);
            drag(3, 0.8);
            drag(2, 0.6);
            expect(stops.map((stop) => stop.pos)).toEqual([0, 0.495, 0.6, 0.8, 1]);
        });

        it('keeps the last stop on the bar', () => {
            mounted = mount(<Gradient positions={[0, 0.995, 1]} />);
            drag(2, 0.5);
            expect(stops.map((stop) => stop.pos)).toEqual([0, 0.995, 1]);
        });
    });

    it('lets go of a stop or a key that is deleted while the pointer holds it', () => {
        const onChange = jest.fn();
        const at = [0, 0.2, 0.6, 1].map((pos) => ({pos, r: pos, g: 0, b: 0, a: 1}));
        mounted = mount(<GradientEditor stops={at} onChange={onChange} />);
        const bar = mounted.container.querySelector<HTMLElement>('[tabindex="-1"]')!;
        pointer('pointerdown', bar.children[2]);
        press(bar);
        expect(onChange).toHaveBeenCalledTimes(1);
        pointer('pointermove', bar, WIDTH * 0.9);
        expect(onChange).toHaveBeenCalledTimes(1);
        mounted.unmount();

        onChange.mockClear();
        const pieces: CurvePiece[] = [
            {start: 0, p: [0, 0.1, 0.2, 0.3]},
            {start: 0.5, p: [0.3, 0.4, 0.5, 0.6]},
        ];
        mounted = mount(<CurveEditor pieces={pieces} onChange={onChange} />);
        const svg = mounted.container.querySelector('svg')!;
        pointer('pointerdown', svg.querySelectorAll('circle')[3]);
        press(svg);
        expect(onChange).toHaveBeenCalledTimes(1);
        pointer('pointermove', svg, WIDTH * 0.9);
        expect(onChange).toHaveBeenCalledTimes(1);
    });

    it('keeps the focus when the last button that removes a stop goes', () => {
        function Gradient() {
            const [stops, setStops] = useState([0, 0.5, 1].map((pos) => ({pos, r: pos, g: 0, b: 0, a: 1})));
            return <GradientEditor stops={stops} onChange={setStops} />;
        }
        mounted = mount(<Gradient />);
        const button = mounted.container.querySelector('button')!;
        button.focus();
        click(button);
        expect(mounted.container.querySelector('button')).toBeNull();
        expect(document.activeElement).toBe(mounted.container.querySelector('[tabindex="-1"]'));
    });

    it('takes Backspace for Delete on a Mac, whose key marked so sends it', () => {
        const onChange = jest.fn();
        const stops = [0, 0.5, 1].map((pos) => ({pos, r: pos, g: 0, b: 0, a: 1}));
        mounted = mount(<GradientEditor stops={stops} onChange={onChange} />);
        const bar = mounted.container.querySelector('[tabindex="-1"]')!;
        expect(press(bar, {key: 'Backspace'})).toBe(false);
        const platform = jest.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
        expect(press(bar, {key: 'Backspace'})).toBe(true);
        expect(press(mounted.container.querySelector('input')!, {key: 'Backspace'})).toBe(false);
        platform.mockRestore();
        expect(onChange).toHaveBeenCalledTimes(1);
    });

    describe('curve', () => {
        let pieces: CurvePiece[];
        function Curve(props: {start: CurvePiece[]}) {
            const [curve, setCurve] = useState(() => buildCurve(props.start));
            pieces = readPieces(curve);
            return <CurveEditor pieces={pieces} onChange={(next) => setCurve(buildCurve(next))} />;
        }
        const svg = () => mounted!.container.querySelector('svg')!;
        const points = () => Array.from(svg().querySelectorAll('circle'));
        const starts = () => pieces.map((piece) => piece.start);
        const three: CurvePiece[] = [
            {start: 0, p: [0, 0.1, 0.2, 0.3]},
            {start: 0.3, p: [0.3, 0.4, 0.5, 0.6]},
            {start: 0.7, p: [0.6, 0.5, 0.4, 0]},
        ];

        it('removes the selected inner key, once', () => {
            mounted = mount(<Curve start={three} />);
            // Every piece is its key and two handles; the last one has the end key too.
            expect(points()).toHaveLength(10);
            pointer('pointerdown', points()[3]);
            expect(document.activeElement).toBe(svg());
            expect(mounted.container.textContent).toContain('t=0.3 · Delete: remove');
            expect(press(svg())).toBe(true);
            expect(starts()).toEqual([0, 0.7]);
            // Nothing is selected now, and the key still is not the scene's.
            expect(press(svg())).toBe(true);
            expect(starts()).toEqual([0, 0.7]);
        });

        it('keeps the ends and the handles, and removes a key double-clicked', () => {
            mounted = mount(<Curve start={three} />);
            for (const index of [0, 1, 5, 9]) {
                pointer('pointerdown', points()[index]);
                expect(mounted.container.textContent).not.toContain('Delete: remove');
                expect(press(svg())).toBe(true);
                act(() => {
                    points()[index].dispatchEvent(new MouseEvent('dblclick', {bubbles: true}));
                });
                expect(starts()).toEqual([0, 0.3, 0.7]);
            }
            act(() => {
                points()[6].dispatchEvent(new MouseEvent('dblclick', {bubbles: true}));
            });
            expect(starts()).toEqual([0, 0.3]);
        });

        it('leaves Delete to the value field', () => {
            mounted = mount(<Curve start={three} />);
            pointer('pointerdown', points()[3]);
            expect(press(mounted.container.querySelector('input')!)).toBe(false);
            expect(starts()).toEqual([0, 0.3, 0.7]);
        });
    });

    it('takes the key in Assets, where nothing is deleted without its menu', () => {
        const onDelete = jest.fn();
        const noop = () => {};
        const asset = {id: 1, name: 'Fire', path: 'Fire.json', json: {}, missingFiles: []};
        mounted = mount(
            <AssetsPanel
                assets={[asset]}
                instanceCounts={new Map()}
                loading={null}
                folderInputRef={{current: null}}
                onImportFiles={noop}
                onImportFolder={noop}
                onAddToScene={noop}
                onDelete={onDelete}
            />
        );
        const tile = mounted.container.querySelector('button[title^="Fire.json"]')!;
        click(tile);
        expect(press(tile)).toBe(true);
        // A click beside the tiles, on a folder say, puts the focus on the panel.
        expect(press(tile.closest('[tabindex="-1"]')!)).toBe(true);
        expect(onDelete).not.toHaveBeenCalled();
        expect(press(mounted.container.querySelector('input[placeholder^="Search"]')!)).toBe(false);
    });
});
