import type {Color4Like, ColorGenerator, FunctionColorGenerator} from 'babylon.quarks';
import {ColorRange, ConstantColor, Gradient, RandomColor, RandomColorBetweenGradient} from 'babylon.quarks';
import {DEFAULT_GRADIENT_STOPS, buildGradient, hexToRgb, readGradientStops, rgbToHex} from '../core/colors.js';
import {GradientEditor} from './GradientEditor.js';
import {NumberField, Row, SelectField} from './fields.js';

function ColorInput(props: {value: Color4Like; onChange: (next: Color4Like) => void}) {
    const {value, onChange} = props;
    return (
        <div style={{display: 'flex', gap: 6, alignItems: 'center'}}>
            <input
                type="color"
                className="qe-hover"
                value={rgbToHex(value.r, value.g, value.b)}
                onChange={(e) => {
                    const rgb = hexToRgb(e.target.value);
                    onChange({r: rgb.r, g: rgb.g, b: rgb.b, a: value.a});
                }}
                style={{
                    width: 42,
                    height: 24,
                    border: 'none',
                    background: 'transparent',
                    padding: 0,
                    cursor: 'pointer',
                }}
            />
            <NumberField
                value={value.a}
                min={0}
                step={0.05}
                onChange={(a) => onChange({r: value.r, g: value.g, b: value.b, a: Math.min(1, a)})}
            />
        </div>
    );
}

/** Any colour generator a setting can hold. */
type AnyColorGenerator = ColorGenerator | FunctionColorGenerator;

type ColorMode = 'constant' | 'random' | 'range' | 'gradient' | 'gradient2';

const MODES: ReadonlyArray<{value: ColorMode; label: string}> = [
    {value: 'constant', label: 'Constant'},
    {value: 'random', label: 'Random between two'},
    {value: 'range', label: 'Blend between two'},
    {value: 'gradient', label: 'Gradient'},
    {value: 'gradient2', label: 'Random between gradients'},
];

function modeOf(generator: AnyColorGenerator): ColorMode {
    if (generator instanceof RandomColorBetweenGradient) return 'gradient2';
    if (generator instanceof Gradient) return 'gradient';
    if (generator instanceof RandomColor) return 'random';
    return generator instanceof ColorRange ? 'range' : 'constant';
}

/** A colour generator's mode and the colours or gradients of it, as Unity's Min Max Gradient field. */
export function ColorGeneratorField(props: {
    /** The row's label. */
    label: string;
    /** The generator shown; one of another kind reads as the constant white. */
    generator: AnyColorGenerator;
    /** Leaves out Random between two, for a setting that reads it as Blend between two. */
    noRandom?: boolean;
    /** Receives the edited generator. */
    onChange: (generator: AnyColorGenerator) => void;
}) {
    const {generator, onChange} = props;
    const mode = modeOf(generator);
    const two = generator instanceof RandomColor || generator instanceof ColorRange ? generator : null;
    const colorA: Color4Like = two
        ? two.a
        : generator instanceof ConstantColor
          ? generator.color
          : {r: 1, g: 1, b: 1, a: 1};
    const colorB: Color4Like = two ? two.b : {r: 1, g: 0.5, b: 0.2, a: 1};
    const make = (next: ColorMode, a: Color4Like, b: Color4Like): AnyColorGenerator => {
        switch (next) {
            case 'random':
                return new RandomColor(a, b);
            case 'range':
                return new ColorRange(a, b);
            case 'gradient':
                return buildGradient(DEFAULT_GRADIENT_STOPS);
            case 'gradient2':
                return new RandomColorBetweenGradient(
                    buildGradient(DEFAULT_GRADIENT_STOPS),
                    buildGradient(DEFAULT_GRADIENT_STOPS)
                );
            default:
                return new ConstantColor(a);
        }
    };
    return (
        <>
            <Row label={props.label}>
                <SelectField
                    value={mode}
                    options={MODES.filter(({value}) => value !== 'random' || !props.noRandom)}
                    onChange={(next) => onChange(make(next, colorA, colorB))}
                />
            </Row>
            {(mode === 'constant' || two) && (
                <Row label="">
                    <ColorInput value={colorA} onChange={(next) => onChange(make(mode, next, colorB))} />
                </Row>
            )}
            {two && (
                <Row label="">
                    <ColorInput value={colorB} onChange={(next) => onChange(make(mode, colorA, next))} />
                </Row>
            )}
            {generator instanceof Gradient && (
                <div style={{marginTop: 6}}>
                    <GradientEditor
                        stops={readGradientStops(generator)}
                        onChange={(stops) => onChange(buildGradient(stops))}
                    />
                </div>
            )}
            {generator instanceof RandomColorBetweenGradient && (
                <div style={{marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6}}>
                    <GradientEditor
                        stops={readGradientStops(generator.gradient1)}
                        onChange={(stops) =>
                            onChange(new RandomColorBetweenGradient(buildGradient(stops), generator.gradient2))
                        }
                    />
                    <GradientEditor
                        stops={readGradientStops(generator.gradient2)}
                        onChange={(stops) =>
                            onChange(new RandomColorBetweenGradient(generator.gradient1, buildGradient(stops)))
                        }
                    />
                </div>
            )}
        </>
    );
}
