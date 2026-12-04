// How a surface layer's parameter is tied to a particle's custom data: the names of the
// components, in Unity's custom vertex stream names, and where each lies in the two streams the
// renderer gives the fragment shader (`vCustomData1`, `vCustomData2`).

/** One of a particle's two custom data streams, Unity's `Custom1` and `Custom2`. */
export type CustomDataStreamName = 'custom1' | 'custom2';

/** A component of a custom data stream. */
export type CustomDataAxis = 'x' | 'y' | 'z' | 'w';

/**
 * One component of a particle's custom data, `'custom1.x'` … `'custom2.w'`, which a layer's number
 * reads in place of its constant when bound to it (see the layers' `bind`), as a Shader Graph reads
 * `Custom1.x` from a custom vertex stream and an Unreal material reads a Dynamic Parameter. The
 * `CustomData` behavior of quarks.core fills the streams; a stream nothing fills reads 0.
 */
export type CustomDataComponent = `${CustomDataStreamName}.${CustomDataAxis}`;

/**
 * Two components of one custom data stream, `'custom1.xy'`, `'custom2.zw'` and so on, which a
 * texture's offset reads in place of its constant when bound to it (see {@link TextureUVBindings}).
 */
export type CustomDataPair = `${CustomDataStreamName}.${CustomDataAxis}${CustomDataAxis}`;

const COMPONENT = /^custom([12])\.([xyzw])$/;
const PAIR = /^custom([12])\.([xyzw])([xyzw])$/;
const AXIS: Record<string, number> = {x: 0, y: 1, z: 2, w: 3};

/** `value` when it names a {@link CustomDataComponent}, else undefined. */
export function normalizeCustomDataComponent(value: unknown): CustomDataComponent | undefined {
    return typeof value === 'string' && COMPONENT.test(value) ? (value as CustomDataComponent) : undefined;
}

/** `value` when it names a {@link CustomDataPair}, else undefined. */
export function normalizeCustomDataPair(value: unknown): CustomDataPair | undefined {
    return typeof value === 'string' && PAIR.test(value) ? (value as CustomDataPair) : undefined;
}

/**
 * Where a component lies in the eight numbers of the two streams, 0 (`custom1.x`) to 7
 * (`custom2.w`): what the shader is given to pick it with.
 * @internal
 */
export function customDataIndex(component: CustomDataComponent): number {
    const [, stream, axis] = COMPONENT.exec(component)!;
    return (Number(stream) - 1) * 4 + AXIS[axis];
}

/**
 * Where the two components of a pair lie, as {@link customDataIndex} gives them.
 * @internal
 */
export function customDataPairIndices(pair: CustomDataPair): [number, number] {
    const [, stream, a, b] = PAIR.exec(pair)!;
    const base = (Number(stream) - 1) * 4;
    return [base + AXIS[a], base + AXIS[b]];
}

/**
 * The JSON Schema `$defs` for the component and pair names, as `effect.schema.json` holds them.
 * @internal
 */
export const CUSTOM_DATA_SCHEMA = {
    customDataComponent: {type: 'string', pattern: COMPONENT.source},
    customDataPair: {type: 'string', pattern: PAIR.source},
};
