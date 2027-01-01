import type {SpriteBatch} from '../src/SpriteBatch';

/** What a sprite batch's instances hold, an array per attribute; undefined for one the batch has not. */
export interface DrawnInstances {
    offset: Float32Array;
    size: Float32Array;
    color: Float32Array;
    uvTile: Float32Array;
    rotation: Float32Array;
    velocity?: Float32Array;
    stretch?: Float32Array;
    customData?: Float32Array;
}

/** Takes the interleaved instances of `batch` apart, as the last update left them. */
export function instancesOf(batch: unknown): DrawnInstances {
    const {instances, stride, instanceLayout} = batch as {
        instances: SpriteBatch['instances'];
        stride: SpriteBatch['stride'];
        instanceLayout: SpriteBatch['instanceLayout'];
    };
    const count = instances.length / stride;
    const drawn: Record<string, Float32Array> = {};
    let at = 0;
    for (const [kind, size] of instanceLayout) {
        const values = new Float32Array(count * size);
        for (let i = 0; i < count; i++) {
            for (let c = 0; c < size; c++) {
                values[i * size + c] = instances[i * stride + at + c];
            }
        }
        drawn[kind] = values;
        at += size;
    }
    return drawn as unknown as DrawnInstances;
}
