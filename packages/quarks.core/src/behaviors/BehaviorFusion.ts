import {
    AxisAngleGenerator,
    ColorRange,
    ConstantValue,
    Gradient,
    IntervalValue,
    PiecewiseBezier,
    Vector3Function,
} from '../functions';
import {isRolled, MIDWAY} from '../functions/rolls';
import {Quaternion, Vector4View} from '../math';
import {Particle} from '../Particle';
import {ParticleStore} from '../ParticleStore';
import {getRandomSource} from '../util/random';
import {Behavior} from './Behavior';
import {runsUpdateAll, stockBehaviorType} from './StockBehavior';

/**
 * Compiles a run of behaviors into a single loop over the particles.
 *
 * Each behavior walking the particle array on its own means the array, and
 * every particle in it, is re-read once per behavior. Merging the ones this
 * module recognises into one pass reads each particle once.
 *
 * The compiled pass works on the {@link ParticleStore} columns directly. Going
 * through the particle objects instead — `particles[i].color.x` — means three
 * dependent loads through objects scattered over the heap for every number
 * touched (the particle, its `Vector4View`, the view's array), and at tens of
 * thousands of particles that pointer chasing, not the arithmetic, is what the
 * step spends its time on: measured at roughly ten times the cost of reading
 * the same numbers out of the columns. The particle object is only reached for
 * when a generator needs the particle's own memory (a per-particle random
 * sample) or holds an object-valued attribute (a quaternion rotation).
 *
 * The pass relies on the system's invariant that `particles[i]` owns row `i`
 * of the store, which the system keeps when it compacts the dead.
 *
 * A behavior that is not recognised keeps its own pass, in its original place
 * in the order, so nothing here depends on the built-in set being complete.
 * Recognition is by implementation, not by name: a custom behavior that shares a built-in's
 * `type`, or a subclass with its own `update`, keeps its own pass.
 */

/**
 * Runs the compiled work for `particles[0..count)`. `store` is the column
 * storage behind the particles; when omitted it is taken from the first
 * particle.
 *
 * @internal How a built-in run is compiled. A behavior implements {@link Behavior}.
 */
export type FusedPass = (
    behaviors: Array<Behavior>,
    particles: Array<Particle>,
    count: number,
    delta: number,
    store?: ParticleStore
) => void;

/**
 * One step of a plan: either a compiled run of behaviors, or a single behavior.
 *
 * @internal How a built-in run is compiled. A behavior implements {@link Behavior}.
 */
export interface FusionStep {
    /** Behaviors this step covers, in order. */
    behaviors: Array<Behavior>;
    /** Compiled pass, or undefined when the behavior runs its own update. */
    run?: FusedPass;
    /**
     * Without {@link run}: whether the behavior's `updateAll` is called rather than its `update`
     * per particle, decided when the plan is built (see `runsUpdateAll`).
     * @internal
     */
    updateAll?: boolean;
}

/** Constructors and helpers the generated code needs. */
const DEPS = {
    PiecewiseBezier,
    Vector3Function,
    Quaternion,
    ConstantValue,
    Gradient,
    Vector4View,
    AxisAngleGenerator,
    IntervalValue,
    ColorRange,
    getRandomSource,
    isRolled,
};

interface Fragment {
    /** Hoisted out of the loop; runs once per pass. */
    setup: string;
    /**
     * Body applied to row `i`, with `drawn` (the age the step ends at, see
     * stepEndAge), `t` (that age over life), `o3` / `o4` (row
     * offsets into the three- and four-component columns), `s` (offset into
     * the scalars) and `p` (the particle object) already bound.
     */
    body: string;
}

/**
 * Setup for a scalar generator read from `expr`, bound to names prefixed `n`.
 *
 * The generator's kind is decided once per pass: a sampled {@link PiecewiseBezier}
 * is interpolated inline, a {@link ConstantValue} is read once, anything else is
 * called. The table is only used when the owning behavior has refreshed it,
 * exactly as the behavior's own update would.
 */
function scalarSetup(n: string, expr: string): string {
    return `const ${n} = ${expr};
        const ${n}_tbl = ${n} instanceof deps.PiecewiseBezier ? ${n}.sampledTable() : null;
        const ${n}_last = ${n}_tbl !== null ? ${n}_tbl.length - 1 : 0;
        const ${n}_const = ${n} instanceof deps.ConstantValue;
        const ${n}_cv = ${n}_const ? ${n}.value : 0;
        const ${n}_iv = ${n} instanceof deps.IntervalValue;
        const ${n}_slot = ${n}_iv ? ${n}.indexCount : -1;
        const ${n}_col = ${n}_slot >= 0 && ${n}_slot < ms;
        const ${n}_a = ${n}_iv ? ${n}.a : 0, ${n}_b = ${n}_iv ? ${n}.b : 0;`;
}

/** Statements declaring `ts`, the row's current speed within behavior `k`'s range; see speedFraction. */
function speedFractionOf(k: number): string {
    return `const vx = vel[o3], vy = vel[o3 + 1], vz = vel[o3 + 2];
        const speed = Math.sqrt(vx * vx + vy * vy + vz * vz) * scalars[s + 2];
        let ts = span${k} === 0 ? (speed >= lo${k} ? 1 : 0) : (speed - lo${k}) / span${k};
        ts = ts < 0 ? 0 : ts > 1 ? 1 : ts;`;
}

/**
 * Statements taking `r`, read from the memory column, from the particle's own memory when the
 * column lacks it, and from neither for a particle that was not rolled for the generator set up as
 * `n`: that one takes `unrolled`, by default the middle, as in the generator's own read.
 */
function rollOr(n: string, unrolled = MIDWAY): string {
    return `if (!(r >= 0 && r <= 1)) {
                r = ${n}_slot >= 0 ? p.memory[${n}_slot] : ${unrolled};
                if (!(r > -Infinity)) r = ${unrolled};
            }`;
}

/** Statements that declare `out` and set it to the generator's value at `t`. */
function scalarValue(n: string, out: string, t: string): string {
    return `let ${out};
        if (${n}_tbl !== null) {
            const tt = ${t};
            if (tt <= 0) ${out} = ${n}_tbl[0];
            else if (tt >= 1) ${out} = ${n}_tbl[${n}_last];
            else {
                const x = tt * ${n}_last;
                const ix = x | 0;
                const v0 = ${n}_tbl[ix];
                ${out} = v0 + (${n}_tbl[ix + 1] - v0) * (x - ix);
            }
        } else if (${n}_const) ${out} = ${n}_cv;
        else if (${n}_iv) {
            // The particle's own sample, from the memory column when it holds it. A roll is in
            // [0, 1), so -1 marks a slot the column lacks, and a NaN in it (a row it never saw)
            // fails the test too. Not NaN as the mark: that boxes every sample read.
            let r = ${n}_col ? mem[row * ms + ${n}_slot] : -1;
            ${rollOr(n)}
            ${out} = (1 - r) * ${n}_a + r * ${n}_b;
        } else ${out} = ${n}.genValue(p.memory, ${t});`;
}

/**
 * Statements rolling the generator set up by {@link scalarSetup} again for particle memory `pm`:
 * a random range inline, into both the particle's memory and the memory column, so the reads
 * after it see the new roll; any other generator through its own `reroll`, if it has one.
 *
 * `k` names the pass's random state (see {@link rollSetup}). A random source set with
 * `setRandomSource` is called for each roll, so a seeded run replays as the behavior's own update
 * does. Without one, the rolls come from mulberry32 seeded by one `Math.random()` per pass:
 * `Math.random()` per roll boxes its result here, a heap number per particle per axis.
 */
function reroll(n: string, k: number): string {
    const store = (roll: string) => `{
                    ${roll}
                    pm[${n}_slot] = r;
                    if (${n}_col) mem[row * ms + ${n}_slot] = r;
                }`;
    return `if (${n}_iv) {
            if (deps.isRolled(pm, ${n}_slot)) {
                if (native${k}) ${store(`seed${k} = (seed${k} + 0x6d2b79f5) | 0;
                    let z = seed${k};
                    z = Math.imul(z ^ (z >>> 15), z | 1);
                    z ^= z + Math.imul(z ^ (z >>> 7), z | 61);
                    const r = ((z ^ (z >>> 14)) >>> 0) / 4294967296;`)}
                else ${store(`const r = src${k}();`)}
            }
        } else if (${n}.reroll !== undefined) ${n}.reroll(pm);`;
}

/** Setup for the random state {@link reroll} reads: the source, and the seed when it is `Math.random`. */
function rollSetup(k: number): string {
    return `const src${k} = deps.getRandomSource();
        const native${k} = src${k} === Math.random;
        let seed${k} = native${k} ? (Math.random() * 4294967296) | 0 : 0;`;
}

/** Setup for a colour generator read from `expr`, bound to names prefixed `n`. */
function colorSetup(n: string, expr: string): string {
    return `const ${n} = ${expr};
        const ${n}_tbl = ${n} instanceof deps.Gradient ? ${n}.sampledTable() : null;
        const ${n}_last = ${n}_tbl !== null ? ${n}_tbl.length / 4 - 1 : 0;
        const ${n}_cr = ${n} instanceof deps.ColorRange;
        const ${n}_slot = ${n}_cr ? ${n}.indexCount : -1;
        const ${n}_col = ${n}_slot >= 0 && ${n}_slot < ms;
        // Rounded to float32 as copying the colour into the particle does.
        const ${n}_ax = ${n}_cr ? Math.fround(${n}.a.x) : 0, ${n}_ay = ${n}_cr ? Math.fround(${n}.a.y) : 0;
        const ${n}_az = ${n}_cr ? Math.fround(${n}.a.z) : 0, ${n}_aw = ${n}_cr ? Math.fround(${n}.a.w) : 0;
        const ${n}_bx = ${n}_cr ? ${n}.b.x : 0, ${n}_by = ${n}_cr ? ${n}.b.y : 0;
        const ${n}_bz = ${n}_cr ? ${n}.b.z : 0, ${n}_bw = ${n}_cr ? ${n}.b.w : 0;`;
}

/**
 * Statements writing the generator's colour at `t`, times the start colour,
 * into row `o4` of the colour column. Each channel is rounded to float32
 * before the multiply, as it is when the generator writes into the particle's
 * colour view first, so both paths produce the same bits. A channel below 0 is
 * 0, see `tintByStartColor`.
 */
function colorWrite(n: string, t: string): string {
    return `if (${n}_tbl !== null) {
            const tt = ${t};
            const tbl = ${n}_tbl;
            let r, g, b, a;
            if (tt <= 0) {
                r = tbl[0]; g = tbl[1]; b = tbl[2]; a = tbl[3];
            } else if (tt >= 1) {
                const o = ${n}_last * 4;
                r = tbl[o]; g = tbl[o + 1]; b = tbl[o + 2]; a = tbl[o + 3];
            } else {
                const x = tt * ${n}_last;
                const ix = x | 0;
                const fr = x - ix;
                const o = ix * 4;
                const nx = o + 4;
                r = tbl[o] + (tbl[nx] - tbl[o]) * fr;
                g = tbl[o + 1] + (tbl[nx + 1] - tbl[o + 1]) * fr;
                b = tbl[o + 2] + (tbl[nx + 2] - tbl[o + 2]) * fr;
                a = tbl[o + 3] + (tbl[nx + 3] - tbl[o + 3]) * fr;
            }
            color[o4] = Math.max(Math.fround(r) * startColor[o4], 0);
            color[o4 + 1] = Math.max(Math.fround(g) * startColor[o4 + 1], 0);
            color[o4 + 2] = Math.max(Math.fround(b) * startColor[o4 + 2], 0);
            color[o4 + 3] = Math.max(Math.fround(a) * startColor[o4 + 3], 0);
        } else if (${n}_cr) {
            let r = ${n}_col ? mem[row * ms + ${n}_slot] : NaN;
            ${rollOr(n)}
            color[o4] = Math.max(Math.fround(${n}_ax + (${n}_bx - ${n}_ax) * r) * startColor[o4], 0);
            color[o4 + 1] = Math.max(Math.fround(${n}_ay + (${n}_by - ${n}_ay) * r) * startColor[o4 + 1], 0);
            color[o4 + 2] = Math.max(Math.fround(${n}_az + (${n}_bz - ${n}_az) * r) * startColor[o4 + 2], 0);
            color[o4 + 3] = Math.max(Math.fround(${n}_aw + (${n}_bw - ${n}_aw) * r) * startColor[o4 + 3], 0);
        } else {
            ${n}.genColor(p.memory, tmpColor, ${t});
            color[o4] = Math.max(tmpColor.x * startColor[o4], 0);
            color[o4 + 1] = Math.max(tmpColor.y * startColor[o4 + 1], 0);
            color[o4 + 2] = Math.max(tmpColor.z * startColor[o4 + 2], 0);
            color[o4 + 3] = Math.max(tmpColor.w * startColor[o4 + 3], 0);
        }`;
}

/** Statements scaling the start size in row `o3` by `x`, `y` and `z`, as `scaleStartSize` does. */
function scaleSize(x: string, y: string, z: string): string {
    return `size[o3] = startSize[o3] * Math.max(${x}, 0);
            size[o3 + 1] = startSize[o3 + 1] * Math.max(${y}, 0);
            size[o3 + 2] = startSize[o3 + 2] * Math.max(${z}, 0);`;
}

/** The same by what the generator `g` gives for each axis at `t`. */
function scaleFrom(g: string, t: string): string {
    return `${g}.genValue(p.memory, p.size, ${t});
            ${scaleSize('size[o3]', 'size[o3 + 1]', 'size[o3 + 2]')}`;
}

/** Statements turning the quaternion components into a rotation applied to `(x, y, z)` in place. */
function rotateInPlace(x: string, y: string, z: string, qx: string, qy: string, qz: string, qw: string): string {
    return `{
            const cx = 2 * (${qy} * ${z} - ${qz} * ${y});
            const cy = 2 * (${qz} * ${x} - ${qx} * ${z});
            const cz = 2 * (${qx} * ${y} - ${qy} * ${x});
            const nx = ${x} + ${qw} * cx + ${qy} * cz - ${qz} * cy;
            const ny = ${y} + ${qw} * cy + ${qz} * cx - ${qx} * cz;
            ${z} = ${z} + ${qw} * cz + ${qx} * cy - ${qy} * cx;
            ${x} = nx;
            ${y} = ny;
        }`;
}

/** Setup reading a quaternion's components once, as `${n}x..${n}w`. */
function quaternionSetup(n: string, expr: string): string {
    return `const ${n}_q = ${expr};
        const ${n}x = ${n}_q.x, ${n}y = ${n}_q.y, ${n}z = ${n}_q.z, ${n}w = ${n}_q.w;`;
}

/** Setup reading a vector's components once, as `${n}x..${n}z`. */
function vectorSetup(n: string, expr: string): string {
    return `const ${n}_v = ${expr};
        const ${n}x = ${n}_v.x, ${n}y = ${n}_v.y, ${n}z = ${n}_v.z;`;
}

/**
 * Statements orbiting the float32-rounded point `(px, py, pz)` by `angle`
 * around the unit axis `(ax, ay, az)`, as `Quaternion.setFromAxisAngle`
 * followed by `Vector3.applyQuaternion` on a stored vector would.
 */
function orbitInPlace(angle: string, ax: string, ay: string, az: string): string {
    return `{
            const half = ${angle} / 2;
            const sn = Math.sin(half);
            const qx = ${ax} * sn, qy = ${ay} * sn, qz = ${az} * sn, qw = Math.cos(half);
            ${rotateInPlace('px', 'py', 'pz', 'qx', 'qy', 'qz', 'qw')}
            px = Math.fround(px); py = Math.fround(py); pz = Math.fround(pz);
        }`;
}

/**
 * Statements orbiting the particle of an OrbitOverLife about the axis and the centre named, whose squared
 * length is `length`; by the turn the setup made once where `fixed`.
 */
function orbitOnce(k: number, axis: string, center: string, length: string, fixed: string): string {
    return `let px = Math.fround(pos[o3] - ${center}x), py = Math.fround(pos[o3 + 1] - ${center}y), pz = Math.fround(pos[o3 + 2] - ${center}z);
            // Divided by the squared length as projectOnVector does, so the bits match.
            const f = (${axis}x * px + ${axis}y * py + ${axis}z * pz) / ${length};
            const tx = ${axis}x * f, ty = ${axis}y * f, tz = ${axis}z * f;
            let qx, qy, qz, qw;
            if (${fixed}) {
                qx = cqx${k}; qy = cqy${k}; qz = cqz${k}; qw = cqw${k};
            } else {
                ${scalarValue(`g${k}`, 'sp', 't')}
                const half = (sp * delta) / 2;
                const sn = Math.sin(half);
                qx = ${axis}x * sn; qy = ${axis}y * sn; qz = ${axis}z * sn; qw = Math.cos(half);
            }
            px = Math.fround(px - tx); py = Math.fround(py - ty); pz = Math.fround(pz - tz);
            ${rotateInPlace('px', 'py', 'pz', 'qx', 'qy', 'qz', 'qw')}
            px = Math.fround(Math.fround(px) + tx); py = Math.fround(Math.fround(py) + ty); pz = Math.fround(Math.fround(pz) + tz);
            px = Math.fround(px + ${center}x); py = Math.fround(py + ${center}y); pz = Math.fround(pz + ${center}z);
            if (keepAv${k}) {
                av${k}[o3] += (px - pos[o3]) / delta;
                av${k}[o3 + 1] += (py - pos[o3 + 1]) / delta;
                av${k}[o3 + 2] += (pz - pos[o3 + 2]) / delta;
            }
            pos[o3] = px; pos[o3 + 1] = py; pos[o3 + 2] = pz;`;
}

/**
 * Statements taking `(fx, fy, fz)`, authored in world space, into the frame of the particle's parent: by
 * way of the behavior's scratch vector, since numbers handed to a call are boxed.
 */
function throughScratch(behavior: string): string {
    return `const v = ${behavior}._temp;
        v.x = fx; v.y = fy; v.z = fz;
        ${behavior}._turnFor(p);
        fx = v.x; fy = v.y; fz = v.z;`;
}

/**
 * CustomData's pass: the generators its frameUpdate read off the streams, each component written
 * to the store's custom data column, a filled stream's missing components as 0.
 */
function customDataFragment(k: number): Fragment {
    const stride = ParticleStore.CUSTOM_DATA_STRIDE;
    let setup = `const b${k} = behaviors[${k}];
        const fills1_${k} = b${k}.fills1, fills2_${k} = b${k}.fills2;
        if ((fills1_${k} || fills2_${k}) && store.customData.length === 0) store.keepCustomData();
        const cd${k} = store.customData;`;
    let body = '';
    for (let stream = 0; stream < 2; stream++) {
        let writes = '';
        for (let c = 0; c < 4; c++) {
            const column = stream * 4 + c;
            const n = `cg${k}_${column}`;
            setup += `${scalarSetup(n, `b${k}.generators${stream + 1}[${c}]`)}
                const ${n}_on = ${n} !== undefined;`;
            writes += `if (${n}_on) {
                    ${scalarValue(n, 'v', 't')}
                    cd${k}[cr + ${column}] = v;
                } else cd${k}[cr + ${column}] = 0;`;
        }
        body += `if (fills${stream + 1}_${k}) {${writes}}`;
    }
    return {setup, body: `{const cr = row * ${stride}; ${body}}`};
}

/**
 * FrameOverLife's pass, the arithmetic of its `frameAt`: the curve, up to where the animation ends,
 * and with it a frame rate or cycles, a start frame and a row. None of it is left to a call of
 * `frameAt`, whose numbers are boxed for every particle once the engine finds it too large to inline.
 */
function frameOverLifeFragment(k: number): Fragment {
    /** Statements declaring `r`, the particle's salt; 0 without one, as in `saltOf`. */
    const salt = `let r = salt${k}_col ? mem[row * ms + salt${k}_slot] : -1;
                        ${rollOr(`salt${k}`, 0)}`;
    /** Statements bringing `frame` among those of the segment, as `FrameOverLife.wrap`. */
    const wrap = (frame: string) => `{
                        ${frame} = Math.max(${frame}, Math.floor(${frame} + 0.001));
                        ${frame} = Math.max(${frame} - Math.floor((${frame} + 0.001) / n${k}) * n${k}, 0);
                    }`;
    /** Statements keeping `f` to the frames the animation begins and ends on. */
    const stay = `if (f > last${k} && t >= lastFrom${k} && t <= lastTo${k}) f = last${k};
                if (f < 0 && t >= firstFrom${k} && t <= firstTo${k}) f = 0;`;
    return {
        setup: `const b${k} = behaviors[${k}];
            ${scalarSetup(`g${k}`, `b${k}.frame`)}
            const plain${k} = b${k}.isPlain();
            const fps${k} = b${k}.fps > 0 ? b${k}.fps : 0;
            const cycles${k} = fps${k} === 0 && b${k}.cycles > 0 ? b${k}.cycles : 1;
            const cycleEnd${k} = b${k}._cycleEnd();
            const starts${k} = b${k}.startFrame !== undefined;
            ${scalarSetup(`st${k}`, `b${k}.startFrame`)}
            const n${k} = b${k}.frameCount > 0 ? b${k}.frameCount : 0;
            const loop${k} = b${k}.loop, ticks${k} = b${k}.random && n${k} > 0;
            const length${k} = b${k}.rowLength > 0 ? b${k}.rowLength : 0;
            const line${k} = b${k}.row, rows${k} = b${k}.rowCount, anyRow${k} = b${k}.randomRow;
            const salt${k}_slot = b${k}.salt.indexCount;
            const salt${k}_col = salt${k}_slot >= 0 && salt${k}_slot < ms;
            const ends${k} = b${k}._ends(), last${k} = ends${k}.last;
            const lastFrom${k} = ends${k}.lastFrom, lastTo${k} = ends${k}.lastTo;
            const firstFrom${k} = ends${k}.firstFrom, firstTo${k} = ends${k}.firstTo;`,
        body: `{
            const at = cycles${k} === 1 ? t : t >= 1 ? cycleEnd${k} : t * cycles${k} - Math.floor(t * cycles${k});
            ${scalarValue(`g${k}`, 'f', 'at')}
            if (plain${k}) {
                ${stay}
            } else {
                let start = 0;
                if (starts${k}) {
                    ${scalarValue(`st${k}`, 'o', '0')}
                    start = o;
                }
                if (fps${k} > 0) {
                    let played = drawn * fps${k} + start;
                    if (ticks${k}) {
                        ${salt}
                        const x = Math.sin(Math.floor(played) * 12.9898 + r * 7833.233) * 43758.5453;
                        played = Math.floor(Math.min(x - Math.floor(x), 0.999999) * n${k});
                    } else if (n${k} > 0) {
                        if (loop${k}) ${wrap('played')}
                        else played = Math.min(played, n${k} - 1);
                    }
                    f += played;
                } else {
                    f += start;
                    ${stay}
                    if (starts${k} && n${k} > 0) ${wrap('f')}
                }
                if (length${k} > 0) {
                    let line = line${k};
                    if (anyRow${k}) {
                        ${salt}
                        line = Math.min(Math.floor(r * rows${k}), rows${k} - 1);
                    }
                    f = line * length${k} + Math.min(Math.max(f, 0), length${k} - 0.001);
                }
            }
            uvTile[row] = f;
        }`,
    };
}

/**
 * Source for one behavior, or null when it is not one this module knows.
 *
 * In a sub emitter whose particles each live in a frame of their own (`_inParents`), what is authored
 * in world space differs from particle to particle: the behavior's `_turnFor` converts it there.
 *
 * Everything is read out of `behaviors[k]` at pass time rather than captured,
 * so swapping a behavior's generator takes effect on the next frame without
 * recompiling.
 */
function fragmentFor(behavior: Behavior, k: number): Fragment | null {
    // Only a behavior that runs a built-in's own update is replaced by that built-in's code; a
    // custom one with the same type string, or a subclass with its own update, keeps its pass.
    switch (stockBehaviorType(behavior)) {
        case 'ColorOverLife':
            return {
                setup: colorSetup(`g${k}`, `behaviors[${k}].color`),
                body: `{${colorWrite(`g${k}`, 't')}}`,
            };
        case 'SizeOverLife':
            return {
                setup: `const g${k} = behaviors[${k}].size;
                    const vec3_${k} = g${k} instanceof deps.Vector3Function;
                    ${scalarSetup(`sg${k}`, `g${k}`)}`,
                body: `if (vec3_${k}) {
                        ${scaleFrom(`g${k}`, 't')}
                    } else {
                        ${scalarValue(`sg${k}`, 'v', 't')}
                        ${scaleSize('v', 'v', 'v')}
                    }`,
            };
        case 'ApplyForce':
            return {
                // The direction is already in the simulation space (the behavior's
                // frameUpdate converts it), and the step carries the system's
                // motionScale. The magnitude is rolled per particle; a constant one
                // is read once.
                setup: `const b${k} = behaviors[${k}], own${k} = b${k}._inParents;
                    const d${k} = b${k}._direction;
                    const dx${k} = d${k}.x, dy${k} = d${k}.y, dz${k} = d${k}.z;
                    const step${k} = b${k}._step(delta);
                    ${scalarSetup(`g${k}`, `b${k}.magnitude`)}`,
                body: `{
                        ${scalarValue(`g${k}`, 'm', 't')}
                        const s = m * step${k};
                        if (own${k}) {
                            b${k}._turnFor(p);
                            vel[o3] += d${k}.x * s; vel[o3 + 1] += d${k}.y * s; vel[o3 + 2] += d${k}.z * s;
                        } else {
                            vel[o3] += dx${k} * s; vel[o3 + 1] += dy${k} * s; vel[o3 + 2] += dz${k} * s;
                        }
                    }`,
            };
        case 'RotationOverLife':
            return {
                // Whether the particles rotate by an angle or by quaternion is a
                // property of the system (billboard or mesh; trails do neither),
                // so it is read off the first particle once rather than per particle.
                setup: `${scalarSetup(`g${k}`, `behaviors[${k}].angularVelocity`)}
                    const rotation_${k} = count > 0 ? particles[0].rotation : undefined;
                    const angle_${k} = typeof rotation_${k} === 'number';
                    const rq${k} = store.rotationQuaternion, aq${k} = store.angularVelocityQuaternion;
                    const quat_${k} = !angle_${k} && rq${k}.length > 0 && rotation_${k} instanceof deps.Quaternion;`,
                // The rate (or the step's turn) is kept for the renderer, which
                // draws between simulation steps. A mesh particle turns about its
                // rotation axis, or its own Z without one, as RotationOverLife.turn does.
                body: `if (angle_${k}) {
                        ${scalarValue(`g${k}`, 'rate', 't')}
                        rot[row] += delta * rate;
                        angVel[row] = rate;
                    } else if (quat_${k}) {
                        ${scalarValue(`g${k}`, 'rate', 't')}
                        const half = (rate * delta) / 2;
                        const s = Math.sin(half), qw = Math.cos(half);
                        const ax = rq${k}[o4], ay = rq${k}[o4 + 1], az = rq${k}[o4 + 2], aw = rq${k}[o4 + 3];
                        const axis = p.rotationAxis;
                        if (axis) {
                            const qx = s * axis.x, qy = s * axis.y, qz = s * axis.z;
                            rq${k}[o4] = aw * qx + ax * qw + ay * qz - az * qy;
                            rq${k}[o4 + 1] = aw * qy - ax * qz + ay * qw + az * qx;
                            rq${k}[o4 + 2] = aw * qz + ax * qy - ay * qx + az * qw;
                            rq${k}[o4 + 3] = aw * qw - ax * qx - ay * qy - az * qz;
                            aq${k}[o4] = qx; aq${k}[o4 + 1] = qy; aq${k}[o4 + 2] = qz; aq${k}[o4 + 3] = qw;
                        } else {
                            rq${k}[o4] = ax * qw + ay * s;
                            rq${k}[o4 + 1] = ay * qw - ax * s;
                            rq${k}[o4 + 2] = az * qw + aw * s;
                            rq${k}[o4 + 3] = aw * qw - az * s;
                            aq${k}[o4] = 0; aq${k}[o4 + 1] = 0; aq${k}[o4 + 2] = s; aq${k}[o4 + 3] = qw;
                        }
                    }`,
            };
        case 'FrameOverLife':
            return frameOverLifeFragment(k);
        case 'SpeedOverLife':
            return {
                setup: scalarSetup(`g${k}`, `behaviors[${k}].speed`),
                body: `{${scalarValue(`g${k}`, 'v', 't')} scalars[s + 2] = v;}`,
            };
        case 'CustomData':
            return customDataFragment(k);
        case 'ForceOverLife':
            return {
                // The force is authored in b.space and converted into the simulation
                // space with the emitter frame b.frameUpdate decomposed, exactly as
                // EmitterFrame.forceToSimulation does; the step carries motionScale.
                setup: `const b${k} = behaviors[${k}], own${k} = b${k}._inParents;
                    ${scalarSetup(`gx${k}`, `b${k}.x`)}
                    ${scalarSetup(`gy${k}`, `b${k}.y`)}
                    ${scalarSetup(`gz${k}`, `b${k}.z`)}
                    const world${k} = b${k}.ps === undefined || b${k}.ps.worldSpace;
                    const scaled${k} = b${k}.scaleWithEmitter !== false;
                    // Turned into the other space's axes; scaled before turning into world
                    // space (a local force that scales), after turning into local space (a
                    // force that keeps its world strength).
                    const turn${k} = world${k} ? b${k}.space === 'local' : b${k}.space === 'world';
                    const scaleFirst${k} = world${k} && b${k}.space === 'local' && scaled${k};
                    const scaleAfter${k} = !world${k} && !scaled${k};
                    const step${k} = b${k}._step(delta);
                    // A randomized force picks new values every step, rolled in the particle's
                    // memory (and the memory column) before they are read.
                    const rand${k} = b${k}.randomized === true;
                    ${rollSetup(k)}
                    const fr${k} = b${k}._frame;
                    ${vectorSetup(`sc${k}`, `world${k} ? fr${k}.scale : fr${k}.scaleInverse`)}
                    ${quaternionSetup(`q${k}`, `world${k} ? fr${k}.quaternion : fr${k}.quaternionInverse`)}`,
                body: `{
                    if (rand${k}) {
                        const pm = p.memory;
                        ${reroll(`gx${k}`, k)}
                        ${reroll(`gy${k}`, k)}
                        ${reroll(`gz${k}`, k)}
                    }
                    ${scalarValue(`gx${k}`, 'fx', 't')}
                    ${scalarValue(`gy${k}`, 'fy', 't')}
                    ${scalarValue(`gz${k}`, 'fz', 't')}
                    if (own${k}) {
                        ${throughScratch(`b${k}`)}
                    } else {
                    if (scaleFirst${k}) {
                        fx *= sc${k}x; fy *= sc${k}y; fz *= sc${k}z;
                    }
                    if (turn${k}) {
                        ${rotateInPlace('fx', 'fy', 'fz', `q${k}x`, `q${k}y`, `q${k}z`, `q${k}w`)}
                    }
                    if (scaleAfter${k}) {
                        fx *= sc${k}x; fy *= sc${k}y; fz *= sc${k}z;
                    }
                    }
                    vel[o3] += fx * step${k}; vel[o3 + 1] += fy * step${k}; vel[o3 + 2] += fz * step${k};}`,
            };
        case 'LimitSpeedOverLife':
            return {
                // Per-axis limits (a Vector3Function) go through the behavior's own per-particle
                // step, which writes the particle's velocity view of the same column.
                setup: `const b${k} = behaviors[${k}];
                    const vec3_${k} = b${k}.speed instanceof deps.Vector3Function;
                    ${scalarSetup(`g${k}`, `b${k}.speed`)}
                    const dampen${k} = b${k}.dampenStep(delta);
                    const conv${k} = vec3_${k} && b${k}._convertsSpace();`,
                body: `if (vec3_${k}) b${k}._limitAxes(p, t, dampen${k}, conv${k});
                    else {const vx = vel[o3], vy = vel[o3 + 1], vz = vel[o3 + 2];
                    const speed = Math.sqrt(vx * vx + vy * vy + vz * vz);
                    ${scalarValue(`g${k}`, 'limit', 't')}
                    if (speed > limit) {
                        const f = 1 - ((speed - limit) / speed) * dampen${k};
                        vel[o3] = vx * f; vel[o3 + 1] = vy * f; vel[o3 + 2] = vz * f;
                    }}`,
            };
        case 'GravityForce':
            return {
                setup: `const b${k} = behaviors[${k}];
                    const cx${k} = b${k}.center.x, cy${k} = b${k}.center.y, cz${k} = b${k}.center.z;
                    const gm${k} = b${k}.magnitude * delta;`,
                body: `{const dx = cx${k} - pos[o3], dy = cy${k} - pos[o3 + 1], dz = cz${k} - pos[o3 + 2];
                    const d2 = dx * dx + dy * dy + dz * dz;
                    if (d2 > 0) {
                        const f = gm${k} / (d2 * Math.sqrt(d2));
                        vel[o3] += dx * f; vel[o3 + 1] += dy * f; vel[o3 + 2] += dz * f;
                    }}`,
            };
        case 'ColorBySpeed':
            return {
                setup: `const b${k} = behaviors[${k}];
                    ${colorSetup(`g${k}`, `b${k}.color`)}
                    const lo${k} = b${k}.speedRange.a;
                    const span${k} = b${k}.speedRange.b - lo${k};`,
                body: `{${speedFractionOf(k)}
                    ${colorWrite(`g${k}`, 'ts')}}`,
            };
        case 'SizeBySpeed':
            return {
                setup: `const b${k} = behaviors[${k}];
                    const g${k} = b${k}.size;
                    const lo${k} = b${k}.speedRange.a;
                    const span${k} = b${k}.speedRange.b - lo${k};
                    const vec3_${k} = g${k} instanceof deps.Vector3Function;
                    ${scalarSetup(`sg${k}`, `g${k}`)}`,
                body: `{${speedFractionOf(k)}
                    if (vec3_${k}) {
                        ${scaleFrom(`g${k}`, 'ts')}
                    } else {
                        ${scalarValue(`sg${k}`, 'v', 'ts')}
                        ${scaleSize('v', 'v', 'v')}
                    }}`,
            };
        case 'RotationBySpeed':
            return {
                setup: `const b${k} = behaviors[${k}];
                    ${scalarSetup(`g${k}`, `b${k}.angularVelocity`)}
                    const lo${k} = b${k}.speedRange.a;
                    const span${k} = b${k}.speedRange.b - lo${k};
                    const angle_${k} = count > 0 && typeof particles[0].rotation === 'number';`,
                body: `if (angle_${k}) {
                        ${speedFractionOf(k)}
                        ${scalarValue(`g${k}`, 'rate', 'ts')}
                        rot[row] += delta * rate;
                        angVel[row] = rate;
                    }`,
            };
        case 'OrbitOverLife':
            return {
                // The unit axis and the pivot in the simulation space come from the
                // behavior's frameUpdate. A constant orbit speed turns every particle
                // by the same quaternion, built once here instead of a sin/cos per
                // particle. A zero axis orbits nothing.
                setup: `const b${k} = behaviors[${k}], own${k} = b${k}._inParents;
                    ${scalarSetup(`g${k}`, `b${k}.orbitSpeed`)}
                    ${vectorSetup(`ax${k}`, `b${k}._axis`)}
                    ${vectorSetup(`c${k}`, `b${k}._center`)}
                    const alen${k} = ax${k}x * ax${k}x + ax${k}y * ax${k}y + ax${k}z * ax${k}z;
                    const orbit${k} = alen${k} !== 0;
                    // The velocity of the turn, for a renderer drawing along it (animatedVelocity).
                    const av${k} = store.animatedVelocity;
                    const keepAv${k} = av${k}.length > 0 && delta > 0;
                    const chalf${k} = (g${k}_cv * delta) / 2;
                    const csn${k} = Math.sin(chalf${k});
                    const cqx${k} = ax${k}x * csn${k}, cqy${k} = ax${k}y * csn${k}, cqz${k} = ax${k}z * csn${k};
                    const cqw${k} = Math.cos(chalf${k});`,
                body: `if (own${k}) {
                        b${k}._turnFor(p);
                        ${vectorSetup('oa', `b${k}._axis`)}
                        const ol = oax * oax + oay * oay + oaz * oaz;
                        if (ol !== 0) {
                            ${vectorSetup('oc', `b${k}._center`)}
                            ${orbitOnce(k, 'oa', 'oc', 'ol', 'false')}
                        }
                    } else if (orbit${k}) {
                        ${orbitOnce(k, `ax${k}`, `c${k}`, `alen${k}`, `g${k}_const`)}
                    }`,
            };
        case 'Rotation3DOverLife':
            return {
                // Whether the particles rotate by quaternion is a property of the
                // system (mesh render mode), read off the first particle once. A
                // fixed axis-angle rate turns every particle by the same step,
                // built once here instead of a sin/cos per particle.
                setup: `const b${k} = behaviors[${k}];
                    const g${k} = b${k}.angularVelocity;
                    const q${k} = b${k}.tempQuat;
                    const rq${k} = store.rotationQuaternion, aq${k} = store.angularVelocityQuaternion;
                    const quat_${k} = rq${k}.length > 0 && count > 0 && particles[0].rotation instanceof deps.Quaternion;
                    const fixed_${k} = g${k} instanceof deps.AxisAngleGenerator && g${k}.angle instanceof deps.ConstantValue;
                    // Euler angles that add up ('angles' integration): the rates are read inline
                    // and added to the angles in the particle's memory, and the behavior rebuilds
                    // the rotation and the turn from them straight into the columns.
                    const angles_${k} = b${k}._integratesAngles();
                    ${scalarSetup(`ex${k}`, `angles_${k} ? g${k}.angleX : null`)}
                    ${scalarSetup(`ey${k}`, `angles_${k} ? g${k}.angleY : null`)}
                    ${scalarSetup(`ez${k}`, `angles_${k} ? g${k}.angleZ : null`)}
                    let cqx${k} = 0, cqy${k} = 0, cqz${k} = 0, cqw${k} = 1;
                    if (fixed_${k}) {
                        g${k}.genValue(undefined, q${k}, delta, 0);
                        cqx${k} = q${k}.x; cqy${k} = q${k}.y; cqz${k} = q${k}.z; cqw${k} = q${k}.w;
                    }`,
                // The step's turn is kept for the renderer, which draws a fraction
                // of it when the frame falls between steps.
                body: `if (quat_${k} && angles_${k}) {
                        const pm = p.memory, as = b${k}._angles.indexCount;
                        if (!deps.isRolled(pm, as, 3)) b${k}._turn(p, t, delta);
                        else {
                            ${scalarValue(`ex${k}`, 'rx', 't')}
                            ${scalarValue(`ey${k}`, 'ry', 't')}
                            ${scalarValue(`ez${k}`, 'rz', 't')}
                            pm[as] += rx * delta; pm[as + 1] += ry * delta; pm[as + 2] += rz * delta;
                            b${k}._applyAngles(pm, rq${k}, o4, aq${k}, o4);
                        }
                    } else if (quat_${k}) {
                        let qx, qy, qz, qw;
                        if (fixed_${k}) {
                            qx = cqx${k}; qy = cqy${k}; qz = cqz${k}; qw = cqw${k};
                        } else {
                            g${k}.genValue(p.memory, q${k}, delta, t);
                            qx = q${k}.x; qy = q${k}.y; qz = q${k}.z; qw = q${k}.w;
                        }
                        const ax = rq${k}[o4], ay = rq${k}[o4 + 1], az = rq${k}[o4 + 2], aw = rq${k}[o4 + 3];
                        rq${k}[o4] = ax * qw + aw * qx + ay * qz - az * qy;
                        rq${k}[o4 + 1] = ay * qw + aw * qy + az * qx - ax * qz;
                        rq${k}[o4 + 2] = az * qw + aw * qz + ax * qy - ay * qx;
                        rq${k}[o4 + 3] = aw * qw - ax * qx - ay * qy - az * qz;
                        aq${k}[o4] = qx; aq${k}[o4 + 1] = qy; aq${k}[o4 + 2] = qz; aq${k}[o4 + 3] = qw;
                    }`,
            };
        case 'VelocityOverLife':
            return {
                setup: `const b${k} = behaviors[${k}], own${k} = b${k}._inParents;
                    ${scalarSetup(`lx${k}`, `b${k}.linearX`)}
                    ${scalarSetup(`ly${k}`, `b${k}.linearY`)}
                    ${scalarSetup(`lz${k}`, `b${k}.linearZ`)}
                    ${scalarSetup(`ox${k}`, `b${k}.orbitalX`)}
                    ${scalarSetup(`oy${k}`, `b${k}.orbitalY`)}
                    ${scalarSetup(`oz${k}`, `b${k}.orbitalZ`)}
                    ${vectorSetup(`aX${k}`, `b${k}._axisX`)}
                    ${vectorSetup(`aY${k}`, `b${k}._axisY`)}
                    ${vectorSetup(`aZ${k}`, `b${k}._axisZ`)}
                    ${scalarSetup(`rd${k}`, `b${k}.radial`)}
                    ${vectorSetup(`ce${k}`, `b${k}._center`)}
                    const world${k} = b${k}.ps !== undefined && b${k}.ps.worldSpace;
                    // The velocity of the move, for a renderer drawing along it (animatedVelocity).
                    const av${k} = store.animatedVelocity;
                    const keepAv${k} = av${k}.length > 0 && delta > 0;
                    const toWorld${k} = world${k} && b${k}.space === 'local';
                    const convert${k} = toWorld${k} || (!world${k} && b${k}.space === 'world');
                    ${vectorSetup(`sc${k}`, `toWorld${k} ? b${k}._tempScale : b${k}._tempScaleInv`)}
                    ${quaternionSetup(`q${k}`, `toWorld${k} ? b${k}._tempQ : b${k}._tempQInv`)}`,
                body: `{
                    ${scalarValue(`lx${k}`, 'fx', 't')}
                    ${scalarValue(`ly${k}`, 'fy', 't')}
                    ${scalarValue(`lz${k}`, 'fz', 't')}
                    if (own${k}) {
                        ${throughScratch(`b${k}`)}
                    } else if (convert${k}) {
                        fx *= sc${k}x; fy *= sc${k}y; fz *= sc${k}z;
                        ${rotateInPlace('fx', 'fy', 'fz', `q${k}x`, `q${k}y`, `q${k}z`, `q${k}w`)}
                    }
                    let px = Math.fround(pos[o3] + fx * delta);
                    let py = Math.fround(pos[o3 + 1] + fy * delta);
                    let pz = Math.fround(pos[o3 + 2] + fz * delta);
                    ${scalarValue(`rd${k}`, 'radial', 't')}
                    if (radial !== 0) {
                        // Away from the centre, along the line through the particle.
                        const dx = px - ce${k}x, dy = py - ce${k}y, dz = pz - ce${k}z;
                        const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
                        if (length > 0) {
                            const f = (radial * delta) / length;
                            px = Math.fround(px + dx * f); py = Math.fround(py + dy * f); pz = Math.fround(pz + dz * f);
                        }
                    }
                    ${scalarValue(`ox${k}`, 'rx', 't')}
                    ${scalarValue(`oy${k}`, 'ry', 't')}
                    ${scalarValue(`oz${k}`, 'rz', 't')}
                    rx *= delta; ry *= delta; rz *= delta;
                    if (rx !== 0 || ry !== 0 || rz !== 0) {
                        px = Math.fround(px - ce${k}x); py = Math.fround(py - ce${k}y); pz = Math.fround(pz - ce${k}z);
                        if (rx !== 0) ${orbitInPlace('rx', `aX${k}x`, `aX${k}y`, `aX${k}z`)}
                        if (ry !== 0) ${orbitInPlace('ry', `aY${k}x`, `aY${k}y`, `aY${k}z`)}
                        if (rz !== 0) ${orbitInPlace('rz', `aZ${k}x`, `aZ${k}y`, `aZ${k}z`)}
                        px = Math.fround(px + ce${k}x); py = Math.fround(py + ce${k}y); pz = Math.fround(pz + ce${k}z);
                    }
                    if (keepAv${k}) {
                        av${k}[o3] += (px - pos[o3]) / delta;
                        av${k}[o3 + 1] += (py - pos[o3 + 1]) / delta;
                        av${k}[o3 + 2] += (pz - pos[o3 + 2]) / delta;
                    }
                    pos[o3] = px; pos[o3 + 1] = py; pos[o3 + 2] = pz;}`,
            };
        case 'InheritVelocity':
            return {
                // The inherited velocity is the emitter's, the same for every
                // particle: converted into the system's space once per pass.
                setup: `const b${k} = behaviors[${k}], own${k} = b${k}._inParents;
                    const ps${k} = b${k}.ps;
                    const ev${k} = b${k}.mode === 'current' && ps${k} !== undefined ? ps${k}.emitterVelocity : undefined;
                    const active${k} = ev${k} !== undefined;
                    let ivx${k} = 0, ivy${k} = 0, ivz${k} = 0;
                    if (active${k}) {
                        ivx${k} = ev${k}.x; ivy${k} = ev${k}.y; ivz${k} = ev${k}.z;
                        if (!own${k} && !ps${k}.worldSpace) {
                            ${vectorSetup(`sc${k}`, `b${k}._tempScaleInv`)}
                            ${quaternionSetup(`q${k}`, `b${k}._tempQInv`)}
                            ivx${k} *= sc${k}x; ivy${k} *= sc${k}y; ivz${k} *= sc${k}z;
                            ${rotateInPlace(`ivx${k}`, `ivy${k}`, `ivz${k}`, `q${k}x`, `q${k}y`, `q${k}z`, `q${k}w`)}
                        }
                    }
                    ${scalarSetup(`gm${k}`, `b${k}.multiplier`)}`,
                body: `if (active${k}) {
                        ${scalarValue(`gm${k}`, 'm', 't')}
                        const f = m * delta;
                        if (own${k}) {
                            b${k}._turnFor(p);
                            const v = b${k}._temp;
                            pos[o3] += v.x * f; pos[o3 + 1] += v.y * f; pos[o3 + 2] += v.z * f;
                        } else {
                            pos[o3] += ivx${k} * f; pos[o3 + 1] += ivy${k} * f; pos[o3 + 2] += ivz${k} * f;
                        }
                    }`,
            };
        default:
            return null;
    }
}

/**
 * Compiled passes shared by every system whose behaviors line up the same way.
 *
 * The generated code depends only on the behavior types and their positions, so
 * a scene full of copies of one effect compiles once rather than once per
 * system. `null` records a shape that could not be compiled, so an environment
 * without code generation does not retry on every system.
 */
const passCache = new Map<string, FusedPass | null>();

/**
 * Compiles the fragments of a run into one pass, reusing an earlier compile of
 * the same shape. Returns undefined when the environment forbids code
 * generation.
 */
function compile(fragments: Array<Fragment>, indices: Array<number>, key: string): FusedPass | undefined {
    const cached = passCache.get(key);
    if (cached !== undefined) {
        return cached ?? undefined;
    }
    const compiled = generate(fragments, indices);
    passCache.set(key, compiled ?? null);
    return compiled;
}

function generate(fragments: Array<Fragment>, indices: Array<number>): FusedPass | undefined {
    const source = `
        if (count === 0) return;
        if (store === undefined) {
            store = particles[0].store;
            if (store === undefined) {
                // Particles of some other implementation, without columns: run the behaviors as they are.
                for (const k of [${indices.join(', ')}]) {
                    const b = behaviors[k];
                    for (let i = 0; i < count; i++) {
                        const p = particles[i];
                        if (p.age < p.life) b.update(p, delta);
                    }
                }
                return;
            }
        }
        const pos = store.position, vel = store.velocity;
        const size = store.size, startSize = store.startSize;
        const color = store.color, startColor = store.startColor;
        const scalars = store.scalars;
        const rot = store.rotation, angVel = store.angularVelocity;
        const uvTile = store.uvTile, startSpeed = store.startSpeed;
        const mem = store.memory, ms = store.memoryStride;
        ${fragments.map((f) => f.setup).join('\n')}
        // The system keeps particles[i] on row i. Anything else (a hand-built
        // list) is caught by its ends and read through each particle's row.
        const mapped = particles[0].storeIndex !== 0 || particles[count - 1].storeIndex !== count - 1;
        for (let i = 0; i < count; i++) {
            const p = particles[i];
            const row = mapped ? p.storeIndex : i;
            const s = row * 3;
            const age = scalars[s], life = scalars[s + 1];
            if (age >= life) continue;
            // Curves are read at the age the step ends at, as stepEndAge does.
            const drawn = age + delta < life ? age + delta : life;
            const t = drawn / life;
            const o3 = row * 3, o4 = row * 4;
            ${fragments.map((f) => f.body).join('\n')}
        }`;
    try {
        const factory = new Function(
            'deps',
            `const tmpColor = new deps.Vector4View(new Float32Array(4), 0);
            return function (behaviors, particles, count, delta, store) {${source}};`
        );
        return factory(DEPS) as FusedPass;
    } catch (error) {
        // A page served under a Content-Security-Policy without 'unsafe-eval'
        // cannot build functions at runtime. Behaviors then keep their own
        // passes, which is only slower, never wrong.
        return undefined;
    }
}

/**
 * Splits `behaviors` into steps, merging consecutive recognised ones.
 *
 * Only consecutive behaviors are merged: a behavior that stays on its own must
 * still see the particles exactly where the original order left them. A lone
 * recognised behavior is compiled too: the gain is not only the merged loop
 * but the column access, which its own `updateAll` does not have.
 *
 * @internal How a built-in run is compiled. A behavior implements {@link Behavior}.
 */
export function planBehaviorFusion(behaviors: Array<Behavior>): Array<FusionStep> {
    const steps: Array<FusionStep> = [];
    let runBehaviors: Array<Behavior> = [];
    let runFragments: Array<Fragment> = [];
    let runIndices: Array<number> = [];
    let runStart = 0;

    const flush = () => {
        if (runFragments.length === 0) {
            return;
        }
        const key = `${runStart}:${runBehaviors.map((b) => b.type).join(',')}`;
        const run = compile(runFragments, runIndices, key);
        if (run !== undefined) {
            steps.push({behaviors: runBehaviors, run});
        } else {
            for (const behavior of runBehaviors) {
                steps.push({behaviors: [behavior], updateAll: runsUpdateAll(behavior)});
            }
        }
        runBehaviors = [];
        runFragments = [];
        runIndices = [];
    };

    for (let i = 0; i < behaviors.length; i++) {
        const behavior = behaviors[i];
        const fragment = fragmentFor(behavior, i);
        if (fragment === null) {
            flush();
            steps.push({behaviors: [behavior], updateAll: runsUpdateAll(behavior)});
            continue;
        }
        if (runFragments.length === 0) {
            runStart = i;
        }
        runBehaviors.push(behavior);
        runFragments.push(fragment);
        runIndices.push(i);
    }
    flush();
    return steps;
}
