import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import {Mesh} from '@babylonjs/core/Meshes/mesh';
import {VertexData} from '@babylonjs/core/Meshes/mesh.vertexData';
import type {Scene} from '@babylonjs/core/scene';

/** Sides of the trunk; a branch has fewer the thinner it is. */
const SIDES = 9;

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
        const sides = Math.max(4, SIDES - depth * 2);
        const steps = depth === 0 ? 9 : 6;
        const at = from.clone();
        const way = heading.normalizeToNew();
        const across = BVector3.Cross(way, Math.abs(way.y) < 0.9 ? BVector3.Up() : BVector3.Right()).normalize();
        const first = positions.length / 3;
        for (let i = 0; i <= steps; i++) {
            const t = i / steps;
            // Wide at the root, a point at the tip.
            const root = depth === 0 ? 1 + 1.1 * Math.max(0, 1 - t * 5) ** 2 : 1;
            const thick = radius * root * (1 - t * (depth === 0 ? 0.62 : 0.93));
            const out = BVector3.Cross(across, way).normalize();
            for (let s = 0; s <= sides; s++) {
                const angle = (s / sides) * Math.PI * 2;
                const knot = s === sides ? 1 : 1 + 0.16 * Math.sin(angle * 3 + i * 1.7);
                const p = at
                    .add(across.scale(Math.cos(angle) * thick * knot))
                    .addInPlace(out.scale(Math.sin(angle) * thick * knot));
                positions.push(p.x, p.y, p.z);
                uvs.push(s / sides, (t * length) / 1.4);
            }
            if (i === steps) break;
            if (depth < 3 && t > (depth === 0 ? 0.35 : 0.2)) {
                const forks = depth === 0 ? 2 : random() < 0.75 ? 1 : 0;
                for (let f = 0; f < forks; f++) {
                    const round = within(0, Math.PI * 2);
                    const aside = across.scale(Math.cos(round)).add(out.scale(Math.sin(round)));
                    const lift = new BVector3(0, within(0.05, 0.5), 0);
                    limb(
                        at,
                        way.scale(0.55).add(aside).add(lift),
                        length * within(0.38, 0.62),
                        thick * 0.62,
                        depth + 1
                    );
                }
            }
            const bend = depth === 0 ? 0.24 : 0.42;
            way.addInPlaceFromFloats(within(-bend, bend), within(-bend, bend) * 0.6 + 0.05, within(-bend, bend));
            way.normalize();
            across.subtractInPlace(way.scale(BVector3.Dot(across, way))).normalize();
            at.addInPlace(way.scale(length / steps));
        }
        for (let i = 0; i < steps; i++) {
            for (let s = 0; s < sides; s++) {
                const a = first + i * (sides + 1) + s;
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
