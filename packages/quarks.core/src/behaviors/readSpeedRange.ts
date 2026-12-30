import {IntervalValue} from '../functions';
import type {IntervalValueJSON} from '../functions/FunctionJSON';
import {readObject} from '../util/JSONUtil';

/** The `speedRange` of a behavior's JSON: 0 to 1 when it is left out, or, with a warning, is no range. */
export function readSpeedRange(json: {speedRange?: IntervalValueJSON}): IntervalValue {
    const range = json.speedRange
        ? readObject(json, 'speedRange', 'speed range', '0 to 1', IntervalValue.fromJSON)
        : undefined;
    return range ?? new IntervalValue(0, 1);
}
