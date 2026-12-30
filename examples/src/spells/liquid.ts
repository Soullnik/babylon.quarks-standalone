import {DynamicTexture} from '@babylonjs/core/Materials/Textures/dynamicTexture';
import {VertexData} from '@babylonjs/core/Meshes/mesh.vertexData';
import type {Scene} from '@babylonjs/core/scene';
import type {InstancingGeometry} from '../shared/geometry';

/** Numbers from 0 to 1, the same for the same `seed`. */
function dice(seed: number) {
    let state = seed * 7919 + 1;
    return () => {
        state = (state * 16807) % 2147483647;
        return state / 2147483647;
    };
}

/**
 * A closed skin over `rings` of `sides` points each, with smooth normals turned away from
 * `inside(ring)`, a point within the shape at that ring.
 */
function skin(
    rings: number,
    sides: number,
    point: (ring: number, side: number) => readonly [number, number, number],
    inside: (ring: number, side: number) => readonly [number, number, number],
    uv: (ring: number, side: number) => readonly [number, number]
): InstancingGeometry {
    const positions: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];
    const row = sides + 1;
    for (let r = 0; r < rings; r++) {
        for (let s = 0; s <= sides; s++) {
            positions.push(...point(r, s % sides));
            uvs.push(...uv(r, s));
            if (r === rings - 1 || s === sides) continue;
            const a = r * row + s;
            indices.push(a, a + row, a + 1, a + 1, a + row, a + row + 1);
        }
    }
    const normals: number[] = [];
    VertexData.ComputeNormals(positions, indices, normals);
    const add = (a: number, b: number) => {
        for (let k = 0; k < 3; k++) {
            const sum = normals[a * 3 + k] + normals[b * 3 + k];
            normals[a * 3 + k] = sum;
            normals[b * 3 + k] = sum;
        }
    };
    let out = 0;
    for (let r = 0; r < rings; r++) {
        // The seam's two edges are one line of the surface.
        add(r * row, r * row + sides);
        for (let s = 0; s <= sides; s++) {
            const i = (r * row + s) * 3;
            const c = inside(r, s % sides);
            for (let k = 0; k < 3; k++) out += normals[i + k] * (positions[i + k] - c[k]);
        }
    }
    const turn = Math.sign(out) || 1;
    for (let i = 0; i < normals.length; i += 3) {
        const l = (Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1) * turn;
        for (let k = 0; k < 3; k++) normals[i + k] /= l;
    }
    if (turn > 0) for (let i = 0; i < indices.length; i += 3) indices.splice(i, 2, indices[i + 1], indices[i]);
    return {
        instancingGeometry: new Float32Array(positions),
        instancingNormals: new Float32Array(normals),
        instancingUVs: new Float32Array(uvs),
        instancingIndices: new Uint32Array(indices),
    };
}

/** Along z, a rope of liquid: `[z, radius]` from the tail to the head, bent by `bend`, `flat` times as wide as thick. */
function rope(profile: readonly (readonly [number, number])[], sides: number, bend: number, flat: number, seed = 1) {
    const roll = dice(seed);
    const [p, q] = [roll() * 6.3, roll() * 6.3];
    const middle = (r: number) => {
        const z = profile[r][0];
        return [bend * Math.sin(z * 4.2 + p), bend * 0.8 * Math.sin(z * 5.3 + q), z] as const;
    };
    return skin(
        profile.length,
        sides,
        (r, s) => {
            const a = (s / sides) * Math.PI * 2;
            const [x, y, z] = middle(r);
            const radius = profile[r][1];
            return [x + Math.cos(a) * radius * flat, y + Math.sin(a) * radius, z];
        },
        middle,
        (r, s) => [s / sides, r / (profile.length - 1)]
    );
}

/** A drop a unit long flying along +z: a round head and a drawn-out tail. */
export const drop = () =>
    rope(
        [
            [-0.5, 0],
            [-0.3, 0.03],
            [-0.05, 0.085],
            [0.15, 0.15],
            [0.3, 0.17],
            [0.42, 0.125],
            [0.485, 0.055],
            [0.5, 0],
        ],
        8,
        0,
        1
    );

/** A gout a unit long flying along +z: clots of different sizes on one bent cord, about to part. */
export function gout(seed: number, flat = 1): InstancingGeometry {
    const roll = dice(seed);
    const clots = [
        [0.36, 0.1, 0.115],
        [0.02 + roll() * 0.14, 0.075, 0.05 + roll() * 0.035],
        [-0.24 + roll() * 0.12, 0.06, 0.03 + roll() * 0.03],
    ];
    const rings = 22;
    const profile = Array.from({length: rings}, (_, i) => {
        const z = -0.5 + i / (rings - 1);
        const cord = 0.012 + 0.03 * (z + 0.5);
        const thick = clots.reduce((sum, [at, wide, tall]) => sum + tall * Math.exp(-(((z - at) / wide) ** 2)), cord);
        // Rounded off at the head, drawn to a point at the tail.
        const end = Math.sqrt(Math.max(0, 1 - Math.max(0, (z - 0.36) / 0.14) ** 2)) * Math.min(1, (z + 0.5) / 0.12);
        return [z, thick * end] as const;
    });
    return rope(profile, 10, 0.055, flat, seed);
}

/**
 * A crown: the wall of liquid a splash throws up, standing on y = 0 round the y axis, its foot a
 * unit in radius and its tallest finger a unit high. The sheet leans outward and thins to its rim,
 * which is drawn out into fingers that end in beads.
 */
export function crown(fingers: number, seed: number): InstancingGeometry {
    const roll = dice(seed);
    const step = (Math.PI * 2) / fingers;
    const tips = Array.from({length: fingers}, (_, i) => ({
        at: (i + 0.5 + (roll() - 0.5) * 0.55) * step,
        tall: 0.5 + 0.5 * roll(),
        lean: 0.18 + 0.32 * roll(),
    }));
    const sides = fingers * 12;
    const up = 13;
    const rings = up * 2;
    const spot = (r: number, s: number, thickness: number) => {
        const a = (s / sides) * Math.PI * 2;
        const v = Math.sin(((r < up ? r : rings - 1 - r) / (up - 1)) * (Math.PI / 2));
        let near = tips[0];
        let away = Infinity;
        for (const tip of tips) {
            const d = Math.atan2(Math.sin(a - tip.at), Math.cos(a - tip.at));
            if (Math.abs(d) < Math.abs(away)) [near, away] = [tip, d];
        }
        const finger = Math.exp(-((away / (step * 0.24)) ** 2));
        const web = 0.36 + 0.05 * Math.sin(a * 5 + seed) + 0.03 * Math.sin(a * 11);
        const y = v * (web + (near.tall - web) * finger);
        // A finger narrows on its way up, and is round where the sheet is thin.
        const angle = a - away * finger * v * 0.5;
        const bead = finger * Math.exp(-(((v - 0.93) / 0.08) ** 2));
        const thick = (0.1 * (1 - v) + 0.022 + 0.03 * finger * v + 0.035 * bead) * Math.sqrt(Math.max(0, 1 - v ** 10));
        const ripple = 0.035 * Math.sin(a * 9 + y * 7 + seed) * (1 - v * 0.6);
        const radius = 1 + near.lean * y ** 1.7 + ripple + (r < up ? 1 : -1) * thick * thickness;
        return [Math.cos(angle) * radius, y, Math.sin(angle) * radius] as const;
    };
    return skin(
        rings,
        sides,
        (r, s) => spot(r, s, 1),
        (r, s) => spot(r, s, 0),
        (r, s) => [(s / sides) * 5, (r < up ? r : rings - 1 - r) / (up - 1)]
    );
}

/**
 * What a wet surface mirrors, as the atlas mesh particles reflect (3×2: +x +y +z, -x -y -z): night,
 * with a soft light overhead and a few low round it, so highlights slide over a shape as it turns.
 */
export function wetReflection(scene: Scene): DynamicTexture {
    const n = 128;
    const atlas = new DynamicTexture('wet reflection', {width: n * 3, height: n * 2}, scene, false);
    const g = atlas.getContext() as CanvasRenderingContext2D;
    g.fillStyle = '#070102';
    g.fillRect(0, 0, n * 3, n * 2);
    const light = (cell: number, x: number, y: number, w: number, h: number, color: string) => {
        g.save();
        g.beginPath();
        g.rect((cell % 3) * n, Math.floor(cell / 3) * n, n, n);
        g.clip();
        g.translate(((cell % 3) + x) * n, (Math.floor(cell / 3) + y) * n);
        g.scale(w * n, h * n);
        const soft = g.createRadialGradient(0, 0, 0, 0, 0, 1);
        soft.addColorStop(0, color);
        soft.addColorStop(0.45, color);
        soft.addColorStop(1, 'rgba(0,0,0,0)');
        g.fillStyle = soft;
        g.fillRect(-1, -1, 2, 2);
        g.restore();
    };
    light(1, 0.36, 0.4, 0.2, 0.13, '#fff1ec');
    light(1, 0.74, 0.7, 0.1, 0.16, '#d9a49c');
    light(0, 0.4, 0.3, 0.07, 0.2, '#ffd9d0');
    light(2, 0.62, 0.28, 0.1, 0.14, '#ffe6de');
    light(3, 0.55, 0.32, 0.08, 0.18, '#c98a84');
    light(5, 0.35, 0.3, 0.12, 0.1, '#e6b2aa');
    atlas.update(false);
    return atlas;
}
