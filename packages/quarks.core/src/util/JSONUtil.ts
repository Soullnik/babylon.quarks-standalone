import type {
    ColorJSON,
    ContinuousLinearSubType,
    ContinuousLinearValueJSON,
    Vector3JSON,
} from '../functions/FunctionJSON';
import {Vector3, Vector4} from '../math';

/** A colour as JSON. */
export const ColorToJSON = (color: Vector4): ColorJSON => {
    return {r: color.x, g: color.y, b: color.z, a: color.w};
};

/** A {@link ContinuousLinearFunction} key's value as JSON, in the form `type` names. */
export function ValueToJSON(
    value: number | Vector3 | Vector4,
    type: ContinuousLinearSubType
): ContinuousLinearValueJSON {
    if (typeof value === 'number') return value;
    switch (type) {
        case 'Color':
            return {r: value.x, g: value.y, b: value.z};
        case 'Vector4':
            return value instanceof Vector4 ? {x: value.x, y: value.y, z: value.z, w: value.w} : {...xyz(value), w: 0};
        default:
            return xyz(value);
    }
}

const xyz = (value: Vector3 | Vector4): Vector3JSON => ({x: value.x, y: value.y, z: value.z});

/**
 * Thrown for an effect document that cannot be read at all, such as one with no `object`, and, in
 * a {@link FormatReadOptions.strict} read, for the first part that cannot be read as written.
 */
export class QuarksFormatError extends Error {
    /** Every part that could not be read as written, each with its JSON path; the message names the first. */
    readonly problems: string[];

    /**
     * @param message - What could not be read.
     * @param problems - Every such part, when there are several; `[message]` by default.
     */
    constructor(message: string, problems: string[] = [message]) {
        super(message);
        this.name = 'QuarksFormatError';
        this.problems = problems;
    }
}

/** How a read of an effect file reports the parts it cannot read as written. */
export interface FormatReadOptions {
    /**
     * Called for each part that cannot be read as written (an unknown behavior, shape or curve
     * type, a value or curve point without its number, a link to a node the effect does not have),
     * with what was used instead, and the JSON path of the part, such as
     * `object.children[2].ps.behaviors[3]` (empty when no path is known).
     * Default: a console warning that names the path.
     */
    onWarning?: (message: string, path: string) => void;
    /**
     * Throws a {@link QuarksFormatError} for the first such part, from inside the read, instead of
     * reading on; whatever the read had built is left to the caller. Default false: the part takes
     * its default and the rest of the effect loads. The loader's own `strict` option reads the whole
     * effect first and frees it before it throws.
     */
    strict?: boolean;
}

let readOptions: FormatReadOptions = {};
const readPath: string[] = [];

/**
 * Runs `read` with `options` deciding how {@link warnFormat} reports, and a JSON path that starts
 * empty; the options and path before are restored afterwards.
 * @returns What `read` returns.
 */
export function readFormat<T>(options: FormatReadOptions, read: () => T): T {
    const outerOptions = readOptions;
    const outerPath = readPath.splice(0);
    readOptions = options;
    try {
        return read();
    } finally {
        readOptions = outerOptions;
        readPath.splice(0, readPath.length, ...outerPath);
    }
}

/**
 * Runs `read` with `segment` (a key such as `ps`, or an element such as `behaviors[3]`) added to the
 * JSON path {@link warnFormat} reports.
 * @returns What `read` returns.
 */
export function readFormatPart<T>(segment: string, read: () => T): T {
    readPath.push(segment);
    try {
        return read();
    } finally {
        readPath.pop();
    }
}

/** The JSON path of the part being read, such as `object.children[2].ps`; empty outside one. */
export function currentFormatPath(): string {
    return readPath.reduce(
        (path, segment) => (path && !segment.startsWith('[') ? `${path}.${segment}` : path + segment),
        ''
    );
}

/**
 * Reports a part of an effect file that could not be read as written, and what was used instead,
 * as the current {@link readFormat} options say: a console warning naming its JSON path by default,
 * or a {@link QuarksFormatError} in a strict read. Loading goes on otherwise: one unknown behavior
 * or curve type should not cost the whole effect.
 */
export const warnFormat = (message: string): void => {
    const path = currentFormatPath();
    if (readOptions.strict) {
        throw new QuarksFormatError(path ? `${message} (at ${path})` : message);
    }
    if (readOptions.onWarning) {
        readOptions.onWarning(message, path);
    } else {
        console.warn(`[quarks] ${message}${path ? ` (at ${path})` : ''}`);
    }
};

/** The JSON {@link readWithin} is reading, in which {@link warnPart} looks a part up to name its path. */
let readRoot: unknown;

/**
 * Runs `read` for `json`, the behavior, shape or setting at the current path, so that a warning
 * about a part anywhere inside it can name the part's own path.
 * @returns What `read` returns.
 * @internal
 */
export function readWithin<T>(json: unknown, read: () => T): T {
    const outer = readRoot;
    readRoot = json;
    try {
        return read();
    } finally {
        readRoot = outer;
    }
}

const joinPath = (path: string, key: string | number): string =>
    typeof key === 'number' ? `${path}[${key}]` : path ? `${path}.${key}` : key;

/** The path from `from` to the object `part` inside it, or undefined when it is not in there. */
function pathTo(part: object, from: unknown, path = ''): string | undefined {
    if (typeof from !== 'object' || from === null) return undefined;
    if (from === part) return path;
    for (const [key, value] of Object.entries(from)) {
        const found = pathTo(part, value, joinPath(path, Array.isArray(from) ? Number(key) : key));
        if (found !== undefined) return found;
    }
    return undefined;
}

/**
 * {@link warnFormat} about `json[key]`. Its path is worked out here, when something is wrong, so a
 * file without mistakes pays nothing for it.
 */
export function warnPart(json: object, key: string | number, message: string): void {
    readFormatPart(joinPath(pathTo(json, readRoot) ?? '', key), () => warnFormat(message));
}

/** Warns that `json[key]` is missing, or not a `kind`, and that `used` takes its place. */
function warnNotA(kind: string, json: object, key: string, used: string | number): void {
    const value = (json as Record<string, unknown>)[key];
    const problem =
        value === undefined
            ? `Missing ${kind}`
            : // JSON has no NaN and would call it null.
              `${typeof value === 'number' ? value : JSON.stringify(value)} is not a ${kind}`;
    warnPart(json, key, `${problem}; using ${used}.`);
}

/**
 * The number `json[key]`; a string that holds one reads as it. A missing one (or NaN), and anything
 * else, warns and reads as `fallback`; `null`, which is how JSON writes NaN, warns and reads as 0. An
 * `optional` one may be missing without a warning.
 */
export function readNumber(json: object, key: string, fallback = 0, optional = false): number {
    const value = (json as Record<string, unknown>)[key];
    if (typeof value === 'number' && !Number.isNaN(value)) return value;
    if (value === undefined && optional) return fallback;
    const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
    if (!Number.isNaN(parsed)) return parsed;
    const used = value === null ? 0 : fallback;
    warnNotA('number', json, key, used);
    return used;
}

/**
 * The part `json[key]`, an object. A missing one, and anything else, warns, naming the `kind` of
 * part it should be and what is `used` in its place, and gives undefined.
 */
export function readObject<T extends object>(json: object, key: string, kind: string, used: string): T | undefined {
    const value = (json as Record<string, unknown>)[key];
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as T;
    warnNotA(kind, json, key, used);
    return undefined;
}

/**
 * The objects in the list `json[key]`; an entry that is no object warns and is left out. A missing
 * list, and anything else, warns as {@link readObject} does and gives undefined.
 */
export function readList<T extends object>(json: object, key: string, kind: string, used: string): T[] | undefined {
    const list = (json as Record<string, unknown>)[key];
    if (!Array.isArray(list)) {
        warnNotA(kind, json, key, used);
        return undefined;
    }
    return list.filter((entry: unknown, index) => {
        const isObject = typeof entry === 'object' && entry !== null;
        if (!isObject) warnPart(list, index, 'This entry is not an object; it is skipped.');
        return isObject;
    }) as T[];
}

/** The colour `json[key]`; its parts may be left out (0, and alpha 1), a missing colour warns and reads as white. */
export function readColor(json: object, key: string): Vector4 {
    const color = readObject<ColorJSON>(json, key, 'colour', 'white');
    if (!color) return new Vector4(1, 1, 1, 1);
    return new Vector4(
        readNumber(color, 'r', 0, true),
        readNumber(color, 'g', 0, true),
        readNumber(color, 'b', 0, true),
        readNumber(color, 'a', 1, true)
    );
}

/**
 * The vector `{x, y, z}` or colour `{r, g, b}` in `json[key]`; parts left out are 0. A missing one
 * warns, naming its `kind`, and reads as zero.
 */
export function readXYZ(json: object, key: string, kind = 'vector'): Vector3 {
    const value = readObject(json, key, kind, '0');
    if (!value) return new Vector3();
    const [x, y, z] = 'r' in value || 'g' in value || 'b' in value ? 'rgb' : 'xyz';
    return new Vector3(readNumber(value, x, 0, true), readNumber(value, y, 0, true), readNumber(value, z, 0, true));
}

/** The vector `{x, y, z, w}` in `json[key]`; parts left out are 0. A missing one warns and reads as zero. */
export function readXYZW(json: object, key: string): Vector4 {
    const {x, y, z} = readXYZ(json, key);
    const value = (json as Record<string, unknown>)[key];
    return new Vector4(x, y, z, typeof value === 'object' && value !== null ? readNumber(value, 'w', 0, true) : 0);
}

/** `[x, y, z]` from JSON as a Vector3, or `fallback` when the field is missing or not an array. */
export const readVector3 = (json: unknown, fallback: Vector3): Vector3 =>
    Array.isArray(json) ? new Vector3(json[0] ?? fallback.x, json[1] ?? fallback.y, json[2] ?? fallback.z) : fallback;

/** What is wrong with a JSON part, for a message: `Unknown behavior "Foo"`, or `Missing behavior`. */
export const describePart = (kind: string, json: unknown): string => {
    const type = (json as {type?: unknown} | null | undefined)?.type;
    return json === undefined || json === null
        ? `Missing ${kind}`
        : type === undefined
          ? `${kind[0].toUpperCase()}${kind.slice(1)} without a type`
          : `Unknown ${kind} ${JSON.stringify(type)}`;
};

/** Whether two JSON values are equal: deeply, in any key order, with an `undefined` field as none. */
export function jsonEqual(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
        return typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b);
    }
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) {
        if (!jsonEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) return false;
    }
    return true;
}

/**
 * `full`, a part's JSON with a `type`, without the fields equal to the ones its type reads a
 * missing field as. `readBack` reads a JSON of the type and writes it again. A field is left out
 * only when the smaller JSON reads back, without a warning, to the same JSON as `full`; otherwise
 * `full` is returned as it is, so a reader that needs a field, or a plugin that cannot read its
 * type alone, gets every field.
 */
export function withoutDefaults<J extends {type?: unknown}>(full: J, readBack: (json: J) => unknown): J {
    if (full === null || typeof full !== 'object' || typeof full.type !== 'string') return full;
    const read = (json: J): {out: unknown; warned: boolean} => {
        let warned = false;
        try {
            const out = readFormat({onWarning: () => (warned = true)}, () => readBack(json));
            return {out, warned};
        } catch {
            return {out: undefined, warned: true};
        }
    };
    // Read from the type alone, a part with a field it needs warns and takes a fallback; that field
    // differs from the fallback in `full` almost always, and stays.
    const defaults = read({type: full.type} as J).out as Record<string, unknown> | undefined;
    if (defaults === undefined || defaults === null || typeof defaults !== 'object') return full;
    const minimal: Record<string, unknown> = {type: full.type};
    for (const [key, value] of Object.entries(full)) {
        if (key !== 'type' && value !== undefined && !jsonEqual(value, defaults[key])) minimal[key] = value;
    }
    if (Object.keys(minimal).length === Object.keys(full).length) return full;
    const back = read(minimal as J);
    return !back.warned && jsonEqual(back.out, full) ? (minimal as J) : full;
}
