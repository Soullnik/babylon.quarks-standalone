import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {Mesh} from '@babylonjs/core/Meshes/mesh';
import {VertexData} from '@babylonjs/core/Meshes/mesh.vertexData';
import type {Scene} from '@babylonjs/core/scene';

/** Sides of a limb, by how many forks it is from the trunk. */
const SIDES = [14, 10, 6, 4];

/**
 * Rings of the skin from one bend to the next, by how many forks the limb is from the trunk. Most of
 * a tree's limbs are its thinnest twigs, a pixel or two wide, whose bends nobody sees.
 */
const SMOOTH = [4, 3, 2, 1];

/**
 * A dead tree about `height` tall, all crooked bare branches, grown from `random`: the trunk wanders
 * up and forks, each fork thinner, shorter and more bent than what it left. One mesh, bark along V.
 */
export function deadTree(scene: Scene, name: string, random: () => number, height = 4): Mesh {
    const positions: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];
    const within = (from: number, to: number) => from + (to - from) * random();

    const limb = (from: BVector3, heading: BVector3, length: number, radius: number, depth: number): void => {
        const sides = SIDES[depth];
        const steps = depth === 0 ? 9 : 6;
        const at = from.clone();
        const way = heading.normalizeToNew();
        const across = BVector3.Cross(way, Math.abs(way.y) < 0.9 ? BVector3.Up() : BVector3.Right()).normalize();
        // Where it bends, and which way it goes on from there.
        const bends: {at: BVector3; way: BVector3}[] = [];
        const thickness = (t: number) => {
            // Wide at the root, a point at the tip.
            const root = depth === 0 ? 1 + 1.1 * Math.max(0, 1 - t * 5) ** 2 : 1;
            return radius * root * (1 - t * (depth === 0 ? 0.62 : 0.93));
        };
        for (let i = 0; i <= steps; i++) {
            const t = i / steps;
            bends.push({at: at.clone(), way: way.clone()});
            if (i === steps) break;
            if (depth < 3 && t > (depth === 0 ? 0.35 : 0.2)) {
                const out = BVector3.Cross(across, way).normalize();
                const forks = depth === 0 ? 2 : random() < 0.75 ? 1 : 0;
                for (let f = 0; f < forks; f++) {
                    const round = within(0, Math.PI * 2);
                    const aside = across.scale(Math.cos(round)).add(out.scale(Math.sin(round)));
                    const lift = new BVector3(0, within(0.05, 0.5), 0);
                    const next = way.scale(0.55).add(aside).add(lift);
                    limb(at, next, length * within(0.38, 0.62), thickness(t) * 0.62, depth + 1);
                }
            }
            const bend = depth === 0 ? 0.24 : 0.42;
            way.addInPlaceFromFloats(within(-bend, bend), within(-bend, bend) * 0.6 + 0.05, within(-bend, bend));
            way.normalize();
            across.subtractInPlace(way.scale(BVector3.Dot(across, way))).normalize();
            at.addInPlace(way.scale(length / steps));
        }

        // The skin, round a curve through the bends.
        const first = positions.length / 3;
        const smooth = SMOOTH[depth];
        const rings = steps * smooth;
        const start = bends[0].way;
        const side = BVector3.Cross(start, Math.abs(start.y) < 0.9 ? BVector3.Up() : BVector3.Right()).normalize();
        for (let i = 0; i <= rings; i++) {
            const t = i / rings;
            const k = Math.min(steps - 1, Math.floor(i / smooth));
            const [a, b] = [bends[k], bends[k + 1]];
            const s = i / smooth - k;
            const reach = length / steps;
            const p0 = BVector3.Hermite(a.at, a.way.scale(reach), b.at, b.way.scale(reach), s);
            const along = BVector3.Lerp(a.way, b.way, s).normalize();
            side.subtractInPlace(along.scale(BVector3.Dot(side, along))).normalize();
            const out = BVector3.Cross(side, along).normalize();
            const thick = thickness(t);
            for (let e = 0; e <= sides; e++) {
                const angle = (e / sides) * Math.PI * 2;
                const knot = e === sides ? 1 : 1 + 0.12 * Math.sin(angle * 3 + (i / smooth) * 1.7);
                const p = p0
                    .add(side.scale(Math.cos(angle) * thick * knot))
                    .addInPlace(out.scale(Math.sin(angle) * thick * knot));
                positions.push(p.x, p.y, p.z);
                uvs.push(e / sides, (t * length) / 1.4);
            }
        }
        for (let i = 0; i < rings; i++) {
            for (let e = 0; e < sides; e++) {
                const a = first + i * (sides + 1) + e;
                const b = a + sides + 1;
                indices.push(a, a + 1, b, a + 1, b + 1, b);
            }
        }
    };
    limb(new BVector3(0, -0.1, 0), new BVector3(within(-0.2, 0.2), 1, within(-0.2, 0.2)), height, height * 0.05, 0);

    const data = new VertexData();
    data.positions = positions;
    data.uvs = uvs;
    data.indices = indices;
    const normals: number[] = [];
    VertexData.ComputeNormals(positions, indices, normals);
    data.normals = normals;
    const mesh = new Mesh(name, scene);
    data.applyToMesh(mesh);
    return mesh;
}
