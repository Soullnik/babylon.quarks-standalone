import {useRef, useState} from 'react';
import {GradientStop, hexToRgb, rgbToHex, stopsToCssGradient} from '../core/colors.js';
import {NumberField, Row} from './fields.js';
import {takeDeleteKey} from './keyboard.js';
import {buttonStyle, theme} from './theme.js';

const BAR_WIDTH = 218;
/** How near a dragged stop comes to its neighbours; two stops at one place would become one. */
const MIN_GAP = 0.01;

/**
 * Gradient editor: RGBA stops on a bar — click to add, drag to move, edit the selected stop, remove
 * it with the button or with Delete.
 */
export function GradientEditor(props: {stops: GradientStop[]; onChange: (stops: GradientStop[]) => void}) {
    const [selected, setSelected] = useState(0);
    const barRef = useRef<HTMLDivElement>(null);
    const dragging = useRef(false);

    const stops = props.stops;
    const current = stops[Math.min(selected, stops.length - 1)];

    const posFromEvent = (clientX: number) => {
        const rect = barRef.current!.getBoundingClientRect();
        return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    };

    /** Hands the stops over in the order a gradient keeps them, by position, with `stop` selected. */
    const commit = (next: GradientStop[], stop: GradientStop) => {
        next.sort((a, b) => a.pos - b.pos);
        setSelected(next.indexOf(stop));
        props.onChange(next);
    };

    const updateCurrent = (patch: Partial<GradientStop>) => {
        const changed = {...current, ...patch};
        commit(
            stops.map((stop) => (stop === current ? changed : stop)),
            changed
        );
    };

    const dragCurrent = (pos: number) => {
        const index = stops.indexOf(current);
        // Stops that are nearer already, a hard edge, stay where they are.
        const from = index > 0 ? Math.min(current.pos, stops[index - 1].pos + MIN_GAP) : 0;
        const to = index < stops.length - 1 ? Math.max(current.pos, stops[index + 1].pos - MIN_GAP) : 1;
        updateCurrent({pos: Math.max(from, Math.min(to, pos))});
    };

    const removeCurrent = () => {
        dragging.current = false;
        // A gradient is two stops at least.
        if (stops.length > 2) {
            const index = stops.indexOf(current);
            const next = stops.filter((stop) => stop !== current);
            commit(next, next[Math.max(0, index - 1)]);
            // The button is gone once two are left, and the focus with it: the next Delete is for here too.
            barRef.current?.focus({preventScroll: true});
        }
    };

    return (
        <div onKeyDown={(e) => takeDeleteKey(e, removeCurrent)}>
            <div
                ref={barRef}
                className="qe-hover"
                tabIndex={-1}
                style={{
                    position: 'relative',
                    width: BAR_WIDTH,
                    height: 20,
                    borderRadius: 6,
                    border: `1px solid ${theme.border}`,
                    background: `${stopsToCssGradient(stops)}, repeating-conic-gradient(#333 0% 25%, #555 0% 50%) 0 0 / 10px 10px`,
                    cursor: 'copy',
                    outline: 'none',
                }}
                onPointerDown={(e) => {
                    e.currentTarget.focus({preventScroll: true});
                    if (e.target !== barRef.current) {
                        return;
                    }
                    const added = {...(current ?? {r: 1, g: 1, b: 1, a: 1}), pos: posFromEvent(e.clientX)};
                    commit([...stops, added], added);
                }}
                onPointerMove={(e) => {
                    if (dragging.current) {
                        dragCurrent(posFromEvent(e.clientX));
                    }
                }}
                onPointerUp={() => {
                    dragging.current = false;
                }}
            >
                {stops.map((stop, i) => (
                    <div
                        key={i}
                        className="qe-hover"
                        style={{
                            position: 'absolute',
                            left: `calc(${stop.pos * 100}% - 6px)`,
                            top: -4,
                            width: 12,
                            height: 26,
                            borderRadius: 4,
                            background: rgbToHex(stop.r, stop.g, stop.b),
                            border: `2px solid ${stop === current ? theme.accent : '#0a1020'}`,
                            cursor: 'ew-resize',
                            boxSizing: 'border-box',
                        }}
                        onPointerDown={(e) => {
                            setSelected(i);
                            dragging.current = true;
                            (e.currentTarget as Element).setPointerCapture(e.pointerId);
                        }}
                        onPointerUp={(e) => {
                            dragging.current = false;
                            (e.currentTarget as Element).releasePointerCapture(e.pointerId);
                        }}
                    />
                ))}
            </div>
            {current && (
                <>
                    <Row label="Stop color">
                        <input
                            type="color"
                            className="qe-hover"
                            value={rgbToHex(current.r, current.g, current.b)}
                            onChange={(e) => updateCurrent(hexToRgb(e.target.value))}
                            style={{
                                width: 42,
                                height: 24,
                                border: 'none',
                                background: 'transparent',
                                padding: 0,
                                cursor: 'pointer',
                            }}
                        />
                    </Row>
                    <Row label="Stop alpha">
                        <NumberField
                            value={current.a}
                            min={0}
                            step={0.05}
                            onChange={(a) => updateCurrent({a: Math.min(1, a)})}
                        />
                    </Row>
                    <Row label="Stop position">
                        <NumberField
                            value={current.pos}
                            min={0}
                            step={0.05}
                            onChange={(pos) => updateCurrent({pos: Math.min(1, pos)})}
                        />
                    </Row>
                    {stops.length > 2 && (
                        <button
                            className="qe-hover"
                            title="Remove the selected stop (Delete)"
                            style={{...buttonStyle, marginTop: 6}}
                            onClick={removeCurrent}
                        >
                            Remove stop
                        </button>
                    )}
                </>
            )}
        </div>
    );
}
