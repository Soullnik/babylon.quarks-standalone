/**
 * The WGSL functions the simulation kernels are put together from; a kernel gets only those it
 * calls. Their comments stay out here, as the sources ship in the bundle as they are.
 *
 * Babylon's shader preprocessor splits a line at a `;` even inside a comment and reads `#if` and
 * `#else` anywhere, and before 9.32 it drops the empty clauses of a `for`; the sources here have
 * neither.
 */
const LIBRARY = {
    // Mixes two integers into one; `gpuHash` in gpuRandom.ts is the same on the CPU.
    hashPair: `fn hashPair(a: u32, b: u32) -> u32 {
    var h = a ^ (b * 0x9e3779b9u);
    h = (h ^ (h >> 16u)) * 0x85ebca6bu;
    h = (h ^ (h >> 13u)) * 0xc2b2ae35u;
    return h ^ (h >> 16u);
}`,
    // Roll number `roll` of a particle's seed, in [0, 1); `gpuRoll` is the same on the CPU.
    rand: `fn rand(seed: u32, roll: u32) -> f32 {
    var t = seed + (roll + 1u) * 0x6d2b79f5u;
    t = (t ^ (t >> 15u)) * (t | 1u);
    t = t ^ (t + (t ^ (t >> 7u)) * (t | 61u));
    return f32((t ^ (t >> 14u)) >> 8u) * 5.9604644775390625e-8;
}`,
    // The next number in [0, 1) of the function that set the seed, for custom code: `rand` of its
    // seed, by the rolls from 0 on.
    random: `var<private> randomSeed: u32;
fn random() -> f32 {
    let roll = rand(randomSeed, 0u);
    randomSeed += 0x6d2b79f5u;
    return roll;
}`,
    // A baked curve of 257 samples over [0, 1], read as PiecewiseBezier reads its table.
    curve: `fn curve(table: u32, t: f32) -> f32 {
    let x = clamp(t, 0.0, 1.0) * 256.0;
    let i = min(u32(x), 255u);
    let a = bitcast<f32>(tables[table + i]);
    return a + (bitcast<f32>(tables[table + i + 1u]) - a) * (x - f32(i));
}`,
    // A baked gradient of 257 colours over [0, 1].
    gradient: `fn gradient(table: u32, t: f32) -> vec4f {
    let x = clamp(t, 0.0, 1.0) * 256.0;
    let i = min(u32(x), 255u);
    let at = table + i * 4u;
    let a = bitcast<vec4f>(vec4u(tables[at], tables[at + 1u], tables[at + 2u], tables[at + 3u]));
    let b = bitcast<vec4f>(vec4u(tables[at + 4u], tables[at + 5u], tables[at + 6u], tables[at + 7u]));
    return a + (b - a) * (x - f32(i));
}`,
    // Quaternion product, `b` applied first.
    qmul: `fn qmul(a: vec4f, b: vec4f) -> vec4f {
    return vec4f(a.w * b.xyz + b.w * a.xyz + cross(a.xyz, b.xyz), a.w * b.w - dot(a.xyz, b.xyz));
}`,
    rotate: `fn rotate(v: vec3f, q: vec4f) -> vec3f {
    let t = 2.0 * cross(q.xyz, v);
    return v + q.w * t + cross(q.xyz, t);
}`,
    // `point`, `distance` nearer to the camera, which is as `LineOfSight.write` has it.
    pull: `fn pull(point: vec3f, camera: vec4f, distance: f32) -> vec3f {
    let way = camera.xyz - point * camera.w;
    return point + way * (distance / max(length(way), 1e-30));
}`,
    axisAngle: `fn axisAngle(axis: vec3f, angle: f32) -> vec4f {
    return vec4f(axis * sin(angle * 0.5), cos(angle * 0.5));
}`,
    // `atan2`, but for a `y` of -0, which WGSL leaves open: SwiftShader has it point the other way.
    angleOf: `fn angleOf(y: f32, x: f32) -> f32 {
    return select(atan2(y, x), select(0.0, 3.14159265359, x < 0.0), y == 0.0);
}`,
    // The turn of three Euler angles; `signs` is what the rotation order makes of the cross terms.
    eulerTurn: `fn eulerTurn(angles: vec3f, signs: vec4f) -> vec4f {
    let c = cos(angles * 0.5);
    let s = sin(angles * 0.5);
    return vec4f(
        s.x * c.y * c.z + signs.x * c.x * s.y * s.z,
        c.x * s.y * c.z + signs.y * s.x * c.y * s.z,
        c.x * c.y * s.z + signs.z * s.x * s.y * c.z,
        c.x * c.y * c.z + signs.w * s.x * s.y * s.z);
}`,
    // A uniformly random turn from three rolls.
    randomTurn: `fn randomTurn(rolls: vec3f) -> vec4f {
    let a = 6.28318530718 * rolls.y;
    let b = 6.28318530718 * rolls.z;
    return vec4f(sqrt(1.0 - rolls.x) * vec2f(sin(a), cos(a)), sqrt(rolls.x) * vec2f(sin(b), cos(b)));
}`,
    // The shortest turn from +Z to the unit vector `to`, as Quaternion.setFromUnitVectors gives it.
    turnFromZ: `fn turnFromZ(to: vec3f) -> vec4f {
    let r = to.z + 1.0;
    if (r < 0.0000001) {
        return vec4f(0.0, -1.0, 0.0, 0.0);
    }
    return normalize(vec4f(-to.y, to.x, 0.0, r));
}`,
    // `v` turned by a scale, its length kept; unchanged where the scale takes it to nothing.
    scaleDirection: `fn scaleDirection(v: vec3f, scale: vec3f) -> vec3f {
    let scaled = v * scale;
    let size = length(scaled);
    if (size > 0.0) {
        return scaled * (length(v) / size);
    }
    return v;
}`,
    // Where `t` lies in [a, b], 0 to 1; a range of no length is a threshold.
    rangeFraction: `fn rangeFraction(value: f32, range: vec2f) -> f32 {
    let span = range.y - range.x;
    if (span == 0.0) {
        return select(0.0, 1.0, value >= range.x);
    }
    return clamp((value - range.x) / span, 0.0, 1.0);
}`,
    // `frame` brought among the `count` frames from 0 on, as `FrameOverLife.wrap`: a GPU may divide a
    // little off, too.
    wrapFrame: `fn wrapFrame(frame: f32, count: f32) -> f32 {
    let played = max(frame, floor(frame + 0.001));
    return max(played - floor((played + 0.001) / count) * count, 0.0);
}`,
    // A frame and the step from its cell to the one it fades into, as `FrameOverLife._writeTileSteps`
    // has them: `frames` how many come round from `start` on, and whether the last stays, `row` the
    // length of the row they are counted in, or 0.
    stepTile: `fn stepTile(tile: f32, start: f32, frames: vec2f, row: f32) -> vec2f {
    let inRow = row > 0.0;
    let past = inRow && start + frames.x > row;
    let held = past || frames.y > 0.0;
    let first = select(start, max(start, 0.0), inRow);
    let end = select(start + frames.x, row, past);
    var frame = tile;
    if (!held && floor(tile) == end) {
        frame = tile - end + first;
    } else if (!held && tile < first && tile >= first - 1.001) {
        frame = min(tile - first + end, end - 0.001);
    }
    let isLast = floor(frame) == end - 1.0;
    return vec2f(frame, select(1.0, select(first - end + 1.0, 0.0, held), isLast));
}`,
    // One of a permutation table's 256 bytes, packed four to a word.
    permute: `fn permute(table: u32, k: i32) -> i32 {
    let i = u32(k & 255);
    return i32((tables[table + (i >> 2u)] >> ((i & 3u) * 8u)) & 255u);
}`,
    // SimplexNoise.noise2D.
    noise2: `fn noiseGradient2(h: i32) -> vec2f {
    let g = h % 12;
    let s = select(1.0, -1.0, (g & 1) != 0);
    if (g < 4) {
        return vec2f(s, select(1.0, -1.0, (g & 2) != 0));
    }
    return select(vec2f(0.0, s), vec2f(s, 0.0), g < 8);
}
fn noiseCorner2(d: vec2f, h: i32) -> f32 {
    let t = max(0.5 - dot(d, d), 0.0);
    return t * t * t * t * dot(noiseGradient2(h), d);
}
fn noise2(table: u32, x: f32, y: f32) -> f32 {
    let s = (x + y) * 0.3660254037844386;
    let i = floor(x + s);
    let j = floor(y + s);
    let t = (i + j) * 0.21132486540518713;
    let d = vec2f(x - (i - t), y - (j - t));
    let o = select(vec2f(0.0, 1.0), vec2f(1.0, 0.0), d.x > d.y);
    let ii = i32(i);
    let jj = i32(j);
    let oo = vec2i(o);
    return 70.0 * (noiseCorner2(d, permute(table, ii + permute(table, jj)))
        + noiseCorner2(d - o + 0.21132486540518713, permute(table, ii + oo.x + permute(table, jj + oo.y)))
        + noiseCorner2(d - 1.0 + 0.42264973081037427, permute(table, ii + 1 + permute(table, jj + 1))));
}`,
    // SimplexNoise.noise4D.
    noise4: `fn noiseGradient4(h: i32, d: vec4f) -> f32 {
    let s = vec3f(select(1.0, -1.0, (h & 4) != 0), select(1.0, -1.0, (h & 2) != 0), select(1.0, -1.0, (h & 1) != 0));
    switch (h >> 3u) {
        case 0: { return dot(s, d.yzw); }
        case 1: { return dot(s, d.xzw); }
        case 2: { return dot(s, d.xyw); }
        default: { return dot(s, d.xyz); }
    }
}
fn noiseCorner4(table: u32, d: vec4f, c: vec4i) -> f32 {
    let t = max(0.6 - dot(d, d), 0.0);
    let h = permute(table, c.x + permute(table, c.y + permute(table, c.z + permute(table, c.w)))) & 31;
    return t * t * t * t * noiseGradient4(h, d);
}
fn noise4(table: u32, v: vec4f) -> f32 {
    let c = floor(v + (v.x + v.y + v.z + v.w) * 0.30901699437494745);
    let d = v - (c - (c.x + c.y + c.z + c.w) * 0.1381966011250105);
    let a = vec3i(d.xxx > d.yzw);
    let b = vec2i(d.yy > d.zw);
    let e = i32(d.z > d.w);
    let rank = vec4i(a.x + a.y + a.z, 1 - a.x + b.x + b.y, 2 - a.y - b.x + e, 3 - a.z - b.y - e);
    let cell = vec4i(c);
    var n = noiseCorner4(table, d, cell);
    for (var k = 1; k <= 4; k++) {
        let o = vec4i(rank >= vec4i(4 - k));
        n += noiseCorner4(table, d - vec4f(o) + f32(k) * 0.1381966011250105, cell + o);
    }
    return 27.0 * n;
}`,
} as const;

/** What a kernel declares beside the functions of the library. */
const DECLARED = ['Particle', 'particles', 'frame', 'instances', 'tables', 'pairs', 'DT', 'main', 'randomSeed'];
const kernelNames = new Set(DECLARED);
for (const source of Object.values(LIBRARY)) {
    for (const [, name] of source.matchAll(/\bfn (\w+)/g)) {
        kernelNames.add(name);
    }
}
// This one is for custom code to call.
kernelNames.delete('random');

/**
 * Whether a kernel has `name` for something of its own, which custom code is not to reach or take.
 * @internal
 */
export function isKernelName(name: string): boolean {
    return kernelNames.has(name);
}

/**
 * The source of the functions `code` calls, of the library and of the `customs`, and of those they
 * call, each once, callees first. A kernel has nothing else: what it declares and does not reach
 * could read a buffer that its layout then has no place for.
 * @internal
 */
export function wgslFunctions(
    code: string,
    customs: Iterable<{readonly entry: string; readonly source: string}> = []
): string {
    const sources = [...Object.entries(LIBRARY), ...Array.from(customs, ({entry, source}) => [entry, source] as const)];
    const written = new Set<string>();
    const parts: string[] = [];
    const writeCalled = (text: string) => {
        for (const [name, source] of sources) {
            if (!written.has(name) && new RegExp(`\\b${name}\\(`).test(text)) {
                written.add(name);
                writeCalled(source);
                parts.push(source);
            }
        }
    };
    writeCalled(code);
    return parts.join('\n');
}
