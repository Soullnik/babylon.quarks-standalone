import {FreeCamera} from '@babylonjs/core/Cameras/freeCamera';
import {Constants} from '@babylonjs/core/Engines/constants';
import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {ShaderMaterial} from '@babylonjs/core/Materials/shaderMaterial';
import {StandardMaterial} from '@babylonjs/core/Materials/standardMaterial';
import {Texture} from '@babylonjs/core/Materials/Textures/texture';
import {Vector3} from '@babylonjs/core/Maths/math.vector';
import {MeshBuilder} from '@babylonjs/core/Meshes/meshBuilder';
import {SubMesh} from '@babylonjs/core/Meshes/subMesh';
import {TransformNode} from '@babylonjs/core/Meshes/transformNode';
import {Scene} from '@babylonjs/core/scene';
import {
    type Behavior,
    Bezier,
    ColorRange,
    ConstantColor,
    ConstantValue,
    CustomData,
    EmitSubParticleSystem,
    Gradient,
    IntervalValue,
    PiecewiseBezier,
    PointEmitter,
    RandomBetweenCurves,
    RandomColor,
    RandomColorBetweenGradient,
    SubParticleEmitMode,
    type TrailParticle,
    Vector4,
} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import type {ParticleEmitter} from '../src/ParticleEmitter';
import {ParticleSystem, type ParticleSystemParameters} from '../src/ParticleSystem';
import {QuarksLoader} from '../src/QuarksLoader';
import {QUARKS_FORMAT_VERSION, serializeEffect} from '../src/QuarksSerializer';
import {SharedEffect} from '../src/SharedEffect';
import {SpriteBatch} from '../src/SpriteBatch';
import type {ParticleRibbons} from '../src/system/ParticleRibbons';
import type {ParticleTrailsParameters} from '../src/system/types';
import {RenderMode} from '../src/VFXBatch';
import {forceSet} from './internals';

const STEP = 1 / 60;
const SPEED = 6;

let engine: NullEngine;
let scene: Scene;
let renderer: BatchedRenderer;

beforeEach(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
    scene.activeCamera = new FreeCamera('eye', new Vector3(0, 0, -40), scene);
    SpriteBatch['whiteTexture'](scene).getInternalTexture()!.isReady = true;
    renderer = new BatchedRenderer('trails', scene);
});

afterEach(() => {
    engine.dispose();
});

/** Sends every particle along X at {@link SPEED}, its own way or the given one. */
class Along implements Behavior {
    type = 'Along';
    constructor(private readonly way: (time: number, index: number) => [number, number] = () => [SPEED, 0]) {}
    private index = 0;
    private readonly indices = new WeakMap<object, number>();
    initialize(particle: object): void {
        this.indices.set(particle, this.index++);
    }
    update(particle: {velocity: {set(x: number, y: number, z: number): void}; age: number}): void {
        const [x, y] = this.way(particle.age, this.indices.get(particle)!);
        particle.velocity.set(x, y, 0);
    }
    frameUpdate(): void {}
    reset(): void {}
    toJSON() {
        return {type: this.type};
    }
    clone(): Behavior {
        return new Along(this.way);
    }
}

function make(trails: ParticleTrailsParameters | undefined, settings: ParticleSystemParameters = {}): ParticleSystem {
    const system = new ParticleSystem({
        scene,
        duration: 1,
        looping: false,
        shape: new PointEmitter(),
        startLife: new ConstantValue(1),
        startSpeed: new ConstantValue(SPEED),
        emissionOverTime: new ConstantValue(0),
        emissionBursts: [burst(1)],
        behaviors: [new Along()],
        trails,
        ...settings,
    });
    renderer.addSystem(system);
    return system;
}

const burst = (count: number, time = 0) => ({
    time,
    count: new ConstantValue(count),
    cycle: 1,
    interval: 0,
    probability: 1,
});

function run(frames: number, seconds = STEP): void {
    for (let i = 0; i < frames; i++) {
        scene.incrementRenderId();
        renderer.update(seconds);
    }
}

const last = <T>(items: readonly T[]): T => items[items.length - 1];
const ribbonsOf = (system: ParticleSystem): ParticleRibbons => system._ribbons!;
const trailBatch = () => renderer.batches.find((batch) => batch.settings.renderMode === RenderMode.Trail)!;

/** The points of a ribbon, from the tail to the head. */
function points(trail: TrailParticle) {
    return Array.from({length: trail.historyCount}, (_, i) => {
        const slot = trail.getHistoryIndex(i);
        return {
            x: trail.historyPositions[slot * 3],
            y: trail.historyPositions[slot * 3 + 1],
            size: trail.historySizes[slot],
            color: Array.from(trail.historyColors.slice(slot * 4, slot * 4 + 4)),
            age: trail._trailAge - trail.historyAges[slot],
        };
    });
}

/** The vertex positions the trail batch draws, by the indices it draws. */
function drawn(): number[][] {
    const batch = trailBatch() as unknown as {positionBuffer: Float32Array; indexBuffer: Uint32Array | Uint16Array};
    const mesh = trailBatch().mesh;
    const count = mesh.subMeshes?.[0]?.indexCount ?? 0;
    const vertices = [...new Set(Array.from(batch.indexBuffer.slice(0, count)))];
    // An empty batch draws a triangle of one vertex.
    return (vertices.length > 1 ? vertices : [])
        .sort((a, b) => a - b)
        .map((i) => Array.from(batch.positionBuffer.slice(i * 3, i * 3 + 3)));
}

describe('trails behind particles', () => {
    test.each([
        ['billboard', RenderMode.BillBoard],
        ['stretched', RenderMode.StretchedBillBoard],
        ['horizontal', RenderMode.HorizontalBillBoard],
        ['vertical', RenderMode.VerticalBillBoard],
        ['mesh', RenderMode.Mesh],
        ['beam', RenderMode.Beam],
    ])('follow the particles of a %s system, which are drawn too', (_name, renderMode) => {
        const system = make({minVertexDistance: 0.3}, {renderMode, emissionBursts: [burst(3)]});
        run(20);
        expect(system.particleNum).toBe(3);
        const ribbons = ribbonsOf(system);
        expect(ribbons.particleNum).toBe(3);
        for (let i = 0; i < 3; i++) {
            const ribbon = points(ribbons.particles[i]);
            expect(ribbon.length).toBeGreaterThan(3);
            expect(last(ribbon).x).toBeCloseTo(system.particles[i].position.x, 4);
            expect(ribbon[0].x).toBeLessThan(0.2);
        }
        expect(renderer.batches.map((batch) => batch.settings.renderMode).sort()).toEqual(
            [renderMode, RenderMode.Trail].sort()
        );
        const xs = drawn().map(([x]) => x);
        expect(Math.max(...xs)).toBeCloseTo(system.particles[0].position.x, 3);
        expect(renderer.liveParticleCount).toBe(3);
    });

    test('cost nothing until they are set', () => {
        const plain = make(undefined);
        run(5);
        expect(plain._ribbons).toBeUndefined();
        expect(renderer.batches).toHaveLength(1);
        plain.trails = undefined;
        expect(plain._ribbons).toBeUndefined();
    });

    test('are read back with every default filled in, and copied', () => {
        const material = {r: 0.5, g: 0.5, b: 0.5, a: 1};
        const system = make({materialColor: material, minVertexDistance: -1, ratio: NaN, textureScale: 0});
        const trails = system.trails!;
        expect(trails).toMatchObject({
            ratio: 1,
            minVertexDistance: 0.2,
            worldSpace: false,
            dieWithParticles: true,
            sizeAffectsWidth: true,
            sizeAffectsLifetime: false,
            inheritParticleColor: true,
            textureMode: 'stretch',
            textureScale: 1,
            tessellation: 0,
            curveTension: 0,
            texture: null,
            blendMode: Constants.ALPHA_ADD,
            transparent: true,
            depthTest: true,
            depthWrite: false,
            alphaTest: 0,
            premultipliedMap: false,
            materialColorScale: 1,
        });
        material.r = 1;
        expect(trails.materialColor.r).toBe(0.5);
        expect(system.trails).toBe(trails);
        // Values the types rule out, as a caller without types could give.
        forceSet(system, 'trails', 3);
        expect(system.trails).toBeUndefined();
        forceSet(system, 'trails', {lifetime: null, ratio: '1', worldSpace: 1});
        expect(system.trails).toMatchObject({ratio: 1, worldSpace: false});
        expect(system.trails!.lifetime.toJSON()).toEqual(new ConstantValue(1).toJSON());
    });

    test('take plain numbers, ranges and colours, and refuse anything else by name', () => {
        const red = {r: 1, g: 0, b: 0, a: 1};
        const blue = {r: 0, g: 0, b: 1, a: 1};
        const system = make({
            lifetime: 0.25,
            widthOverTrail: 2,
            colorOverTrail: red,
            colorOverLifetime: blue,
        });
        const {lifetime, widthOverTrail, colorOverTrail, colorOverLifetime} = system.trails!;
        expect(lifetime).toEqual(new ConstantValue(0.25));
        expect(widthOverTrail).toEqual(new ConstantValue(2));
        expect(colorOverTrail).toEqual(new ConstantColor(red));
        expect(colorOverLifetime).toEqual(new ConstantColor(blue));
        system.trails = {...system.trails, lifetime: [0.25, 0.5]};
        expect(system.trails!.lifetime).toEqual(new IntervalValue(0.25, 0.5));
        system.trails = {...system.trails, lifetime: 0.5};
        expect(system.trails!.widthOverTrail).toBe(widthOverTrail);
        expect(() => forceSet(system, 'trails', {lifetime: 'long'})).toThrow(/^trails\.lifetime: /);
        expect(() => forceSet(system, 'trails', {colorOverTrail: 2})).toThrow(/^trails\.colorOverTrail: /);
        // What was refused changes nothing.
        expect(system.trails!.lifetime).toEqual(new ConstantValue(0.5));
    });

    test('take no pair for what plays along the trail or over the life', () => {
        const red = {r: 1, g: 0, b: 0, a: 1};
        // @ts-expect-error -- it would be one random width, not a taper
        expect(() => make({widthOverTrail: [1, 0]})).toThrow(/^trails\.widthOverTrail: takes no pair/);
        // @ts-expect-error -- as the width
        expect(() => make({colorOverTrail: [red, red]})).toThrow(/^trails\.colorOverTrail: takes no pair/);
        // @ts-expect-error -- as the width
        expect(() => make({colorOverLifetime: [red, red]})).toThrow(/^trails\.colorOverLifetime: takes no pair/);
        // Random ones are had by their generators.
        const {trails} = make({widthOverTrail: new IntervalValue(1, 2), colorOverTrail: new ColorRange(red, red)});
        expect(trails!.widthOverTrail).toBeInstanceOf(IntervalValue);
        expect(trails!.colorOverTrail).toBeInstanceOf(ColorRange);
    });

    test('take their draw settings from a material, and those given win', () => {
        const material = new StandardMaterial('m', scene);
        const texture = new Texture('data:trail', scene);
        material.diffuseTexture = texture;
        material.alphaMode = Constants.ALPHA_COMBINE;
        const system = make({material, depthTest: false});
        expect(system.trails).toMatchObject({texture, blendMode: Constants.ALPHA_COMBINE, depthTest: false});
        expect(system.trails!.transparent).toBe(false);
        expect(system.trails!.depthWrite).toBe(true);
    });

    test('are ignored by the Trail render mode, and come and go with it', () => {
        const system = make({}, {renderMode: RenderMode.Trail, looping: true});
        run(5);
        expect(ribbonsOf(system).particleNum).toBe(0);
        expect(renderer.batches).toHaveLength(1);
        system.renderMode = RenderMode.BillBoard;
        run(5);
        expect(ribbonsOf(system).particleNum).toBe(1);
        expect(ribbonsOf(system).batch).toBe(trailBatch());
        system.renderMode = RenderMode.Trail;
        run(1);
        expect(ribbonsOf(system).particleNum).toBe(0);
        expect(ribbonsOf(system).batch).toBeUndefined();
    });
});

describe('the ratio', () => {
    const share = (ratio: number, seed = 5) => {
        const system = make({ratio}, {seed, emissionBursts: [burst(200)]});
        run(2);
        const {particleNum} = ribbonsOf(system);
        system.dispose();
        return particleNum;
    };

    test('gives that share of the particles a trail, the same for a seed', () => {
        expect(share(0)).toBe(0);
        expect(share(1)).toBe(200);
        const half = share(0.5);
        expect(half).toBeGreaterThan(70);
        expect(half).toBeLessThan(130);
        expect(share(0.5)).toBe(half);
    });

    test('is rolled once in a particle s life', () => {
        const system = make({ratio: 0.5}, {emissionBursts: [burst(100)]});
        run(2);
        const {particleNum} = ribbonsOf(system);
        run(20);
        expect(ribbonsOf(system).particleNum).toBe(particleNum);
    });

    test('leaves the random numbers of the particles alone when every one has a trail', () => {
        const sizes = (trails?: ParticleTrailsParameters) => {
            const system = make(trails, {
                seed: 9,
                startSize: new IntervalValue(1, 5),
                emissionBursts: [burst(3), burst(3, 0.1)],
            });
            run(15);
            const rolled = system.particles.map(({size}) => size.x);
            system.dispose();
            return rolled;
        };
        expect(sizes({})).toEqual(sizes());
    });
});

describe('the lifetime of the points', () => {
    test('is a fraction of the particle s life, cut at the exact age', () => {
        const system = make({lifetime: new ConstantValue(0.25), minVertexDistance: 0.5});
        const lengths: number[] = [];
        run(20);
        for (let i = 0; i < 20; i++) {
            run(1);
            const ribbon = points(ribbonsOf(system).particles[0]);
            expect(ribbon[0].age).toBeCloseTo(0.25, 3);
            lengths.push(last(ribbon).x - ribbon[0].x);
        }
        // The points lie half a unit apart, but the tail does not jump by that.
        for (const length of lengths) {
            expect(length).toBeCloseTo(0.25 * SPEED, 2);
        }
    });

    test('is read at the particle s age, and can take its size', () => {
        const falling = new PiecewiseBezier([[new Bezier(0.4, 0.3, 0.2, 0.1), 0]]);
        const system = make(
            {lifetime: falling, sizeAffectsLifetime: true, minVertexDistance: 0},
            {
                startSize: new ConstantValue(0.5),
            }
        );
        run(45);
        const {age} = system.particles[0];
        expect(points(ribbonsOf(system).particles[0])[0].age).toBeCloseTo((0.4 - 0.3 * age) * 0.5, 2);
    });

    test('of 0 draws nothing and holds nothing up', () => {
        const system = make({lifetime: new ConstantValue(0), dieWithParticles: false});
        run(10);
        expect(drawn()).toEqual([]);
        run(70);
        expect(system.isFinished()).toBe(true);
    });
});

describe('the look along the trail', () => {
    test('width and colour go by the distance from the head, not by the points', () => {
        // Fast at first, then slow: many of the points lie near the head.
        const system = make(
            {
                minVertexDistance: 0,
                widthOverTrail: new PiecewiseBezier([[new Bezier(1, 2 / 3, 1 / 3, 0), 0]]),
                colorOverTrail: new ColorOverDistance(),
            },
            {behaviors: [new Along((time) => [time < 0.1 ? 20 : 1, 0])], startSize: new ConstantValue(2)}
        );
        run(40);
        const ribbon = points(ribbonsOf(system).particles[0]);
        const head = last(ribbon).x;
        const length = head - ribbon[0].x;
        for (const {x, size, color} of ribbon) {
            const along = (head - x) / length;
            expect(size).toBeCloseTo(2 * (1 - along), 3);
            expect(color[0]).toBeCloseTo(along, 3);
        }
    });

    test('between two curves or gradients, each trail keeps its own mix', () => {
        const flat = (value: number) => new PiecewiseBezier([[new Bezier(value, value, value, value), 0]]);
        const grey = (value: number) =>
            new Gradient([
                [{r: value, g: value, b: value}, 0],
                [{r: value, g: value, b: value}, 1],
            ]);
        const system = make(
            {
                widthOverTrail: new RandomBetweenCurves(flat(1), flat(2)),
                colorOverTrail: new RandomColorBetweenGradient(grey(0), grey(1)),
            },
            {emissionBursts: [burst(4)]}
        );
        const look = () =>
            ribbonsOf(system)
                .particles.map(points)
                .map((ribbon) => {
                    const {size, color} = ribbon[0];
                    for (const point of ribbon) {
                        expect(point.size).toBeCloseTo(size, 5);
                        expect(point.color[0]).toBeCloseTo(color[0], 5);
                    }
                    return [size, color[0]];
                });
        run(10);
        const early = look();
        expect(new Set(early.map(([size]) => size)).size).toBe(4);
        expect(new Set(early.map(([, grade]) => grade)).size).toBe(4);
        run(20);
        look().forEach(([size, grade], i) => {
            expect(size).toBeCloseTo(early[i][0], 5);
            expect(grade).toBeCloseTo(early[i][1], 5);
        });
    });

    test('a surface layer reads the custom data of the trail s particle', () => {
        const system = make(
            {erosion: {bind: {level: 'custom1.x'}}},
            {
                behaviors: [
                    new Along(),
                    new CustomData({custom1: {x: new PiecewiseBezier([[new Bezier(0, 1 / 3, 2 / 3, 1), 0]])}}),
                ],
            }
        );
        run(30);
        const {customData} = ribbonsOf(system).store;
        expect(customData[0]).toBeGreaterThan(0.4);
        expect(customData[0]).toBeCloseTo(system.store.customData[0], 5);
    });

    test('width and colour are the particle s, or not', () => {
        const color = new ConstantColor(new Vector4(0.5, 0.25, 1, 0.5));
        const settings: ParticleSystemParameters = {startSize: new ConstantValue(3), startColor: color};
        const colorOverTrail = new ConstantColor(new Vector4(1, 1, 0.5, 1));
        const inherits = make({colorOverTrail}, settings);
        const own = make({colorOverTrail, inheritParticleColor: false, sizeAffectsWidth: false}, settings);
        run(10);
        const [first] = points(ribbonsOf(inherits).particles[0]);
        expect(first.size).toBe(3);
        expect(first.color).toEqual([0.5, 0.25, 0.5, 0.5]);
        const [other] = points(ribbonsOf(own).particles[0]);
        expect(other.size).toBe(1);
        expect(other.color).toEqual([1, 1, 0.5, 1]);
    });

    test('the colour over the life is read at the particle s age', () => {
        const system = make({colorOverLifetime: new ColorOverDistance(), minVertexDistance: 0});
        run(30);
        expect(ribbonsOf(system).particles[0].color.x).toBeCloseTo(system.particles[0].age, 4);
    });

    test.each([0, 2])('a texture per segment is cut with the tail, not squeezed, tessellation %d', (tessellation) => {
        const system = make({
            textureMode: 'repeatPerSegment',
            minVertexDistance: 0.35,
            lifetime: new ConstantValue(0.5),
            tessellation,
            dieWithParticles: false,
        });
        run(35);
        const per = tessellation + 1;
        const cuts: number[] = [];
        // While its particle is alive, and after.
        for (let ribbon = points(ribbonsOf(system).particles[0]); ribbon.length > 2;) {
            const {positionBuffer: at, uvBuffer: uv} = trailBatch() as unknown as Record<string, Float32Array>;
            for (let k = 1; k < ribbon.length; k++) expect(uv[k * per * 4]).toBeCloseTo(ribbon.length - 1 - k, 4);
            const left = uv[0] - uv[per * 4];
            expect(left).toBeGreaterThanOrEqual(0);
            expect(left).toBeLessThanOrEqual(1.0001);
            // Four steps to a segment.
            expect(at[per * 6] - at[0]).toBeCloseTo(left * 4 * SPEED * STEP, 3);
            cuts.push(left);
            run(1);
            ribbon = points(ribbonsOf(system).particles[0]);
        }
        expect(system.particleNum).toBe(0);
        expect(cuts.length).toBeGreaterThan(40);
        expect(Math.min(...cuts)).toBeLessThan(0.3);
    });
});

/** Red as much as it is read at. */
class ColorOverDistance extends ConstantColor {
    constructor() {
        super(new Vector4(1, 1, 1, 1));
    }
    override type = 'function' as 'value';
    override genColor(_memory: unknown, color: Vector4, t = 0): Vector4 {
        return color.set(t, 1, 1, 1);
    }
    override toJSON() {
        return {type: 'ColorOverDistance'} as unknown as ReturnType<ConstantColor['toJSON']>;
    }
    override clone() {
        return new ColorOverDistance();
    }
}

describe('random generators', () => {
    const random = (): ParticleTrailsParameters => ({
        lifetime: new IntervalValue(0.3, 0.9),
        colorOverLifetime: new RandomColor(new Vector4(0, 0, 0, 1), new Vector4(1, 1, 1, 1)),
        colorOverTrail: new ColorRange(new Vector4(0.5, 0, 0, 1), new Vector4(1, 1, 1, 1)),
        widthOverTrail: new IntervalValue(1, 5),
        minVertexDistance: 0,
    });
    const looks = (system: ParticleSystem) =>
        ribbonsOf(system).particles.map((trail) => {
            const ribbon = points(trail);
            return {width: ribbon[0].size, color: ribbon[0].color, tail: ribbon[0].age};
        });

    test('are rolled once for each trail and stay with it', () => {
        const system = make(random(), {emissionBursts: [burst(4), burst(4, 0.1)]});
        run(20);
        const before = looks(system);
        expect(new Set(before.map(({width}) => width)).size).toBe(8);
        for (const {width, color} of before) {
            expect(width).toBeGreaterThanOrEqual(1);
            expect(width).toBeLessThanOrEqual(5);
            expect(color.every((channel) => channel >= 0 && channel <= 1)).toBe(true);
        }
        run(5);
        const later = looks(system);
        expect(later.map(({width}) => width)).toEqual(before.map(({width}) => width));
        expect(later.map(({color}) => color)).toEqual(before.map(({color}) => color));
    });

    test('are rolled again for a trail taken from the pool', () => {
        const system = make(random(), {looping: true, duration: 0.5, startLife: new ConstantValue(0.4)});
        const widths = new Set<number>();
        for (let i = 0; i < 30; i++) {
            run(10);
            looks(system).forEach(({width}) => widths.add(width));
        }
        expect(widths.size).toBeGreaterThan(5);
        expect(ribbonsOf(system)['made'].length).toBeLessThanOrEqual(2);
    });

    test('are rolled anew for the trails there are when others are set', () => {
        const system = make({minVertexDistance: 0}, {emissionBursts: [burst(5)]});
        run(20);
        // Another number of rolls, which would read past the end of what was rolled.
        system.trails = random();
        run(5);
        for (const {width, tail} of looks(system)) {
            expect(width).toBeGreaterThanOrEqual(1);
            expect(width).toBeLessThanOrEqual(5);
            expect(tail).toBeGreaterThan(0.29);
        }
        const widths = looks(system).map(({width}) => width);
        system.trails = {...system.trails, tessellation: 2};
        run(1);
        expect(looks(system).map(({width}) => width)).toEqual(widths);
    });

    test('two gradients are mixed as each trail rolled', () => {
        const ramp = (from: number, to: number) =>
            new Gradient(
                [
                    [{r: from, g: 1, b: 1}, 0],
                    [{r: to, g: 1, b: 1}, 1],
                ],
                [
                    [1, 0],
                    [to, 1],
                ]
            );
        const colorOverTrail = new RandomColorBetweenGradient(ramp(0, 1), ramp(4, 3));
        const colorOverLifetime = new RandomColorBetweenGradient(ramp(1, 2), ramp(5, 6));
        const system = make(
            {minVertexDistance: 0, lifetime: new IntervalValue(0.9, 1), colorOverLifetime, colorOverTrail},
            {emissionBursts: [burst(5)], startColor: new ConstantColor({r: 1, g: 0.5, b: 1, a: 1})}
        );
        run(30);
        const heads = new Set<number>();
        for (const trail of ribbonsOf(system).particles) {
            const ribbon = points(trail);
            const head = last(ribbon);
            const whole = colorOverLifetime.genColor(trail.memory, new Vector4(), trail.age / trail.life);
            whole.y *= 0.5;
            ribbon.forEach(({x, color}) => {
                const t = (head.x - x) / (head.x - ribbon[0].x);
                const wanted = colorOverTrail.genColor(trail.memory, new Vector4(), t).multiply(whole).toArray([]);
                color.forEach((channel, i) => expect(channel).toBeCloseTo(wanted[i], 4));
            });
            expect(trail.color.x).toBe(head.color[0]);
            heads.add(head.color[0]);
        }
        expect(heads.size).toBe(5);
    });

    test('play the same for a seed', () => {
        const play = () => {
            const system = make(random(), {seed: 3, emissionBursts: [burst(6)]});
            run(20);
            const seen = looks(system);
            system.restart();
            run(20);
            expect(looks(system)).toEqual(seen);
            system.dispose();
            return seen;
        };
        expect(play()).toEqual(play());
    });
});

describe('the spaces', () => {
    test('trails of a local system go with its emitter, or stay in the world', () => {
        const settings = {duration: 5, startLife: new ConstantValue(5)};
        const local = make({minVertexDistance: 0}, settings);
        const world = make({minVertexDistance: 0, worldSpace: true}, settings);
        run(10);
        const tail = points(ribbonsOf(world).particles[0])[0].x;
        for (let i = 0; i < 20; i++) {
            local.emitter.position.y = world.emitter.position.y = i + 1;
            run(1);
        }
        expect(Math.max(...points(ribbonsOf(local).particles[0]).map(({y}) => Math.abs(y)))).toBe(0);
        const laid = points(ribbonsOf(world).particles[0]);
        expect(laid[0]).toMatchObject({x: tail, y: 0});
        expect(last(laid).y).toBeCloseTo(20, 4);
        const xy = drawn();
        expect(Math.max(...xy.map(([, y]) => y))).toBeGreaterThan(19);
    });

    test('a trail starts over when its space changes', () => {
        const system = make({minVertexDistance: 0}, {startLife: new ConstantValue(5)});
        system.emitter.position.y = 50;
        run(10);
        system.trails = {...system.trails, worldSpace: true};
        run(2);
        for (const {y} of points(ribbonsOf(system).particles[0])) {
            expect(y).toBeCloseTo(50, 4);
        }
    });

    test('a trail starts over at once when its space changes while the system is paused', () => {
        const system = make({minVertexDistance: 0}, {startLife: new ConstantValue(5)});
        system.emitter.position.y = 50;
        run(10);
        system.pause();
        for (const worldSpace of [true, false]) {
            expect(Math.min(...drawn().map(([, y]) => y))).toBeCloseTo(50, 4);
            // The points there are would be drawn 50 units away in the other space.
            system.trails = {...system.trails, worldSpace};
            run(3);
            expect(drawn()).toEqual([]);
            system.play();
            run(5);
            system.pause();
        }
        expect(Math.min(...drawn().map(([, y]) => y))).toBeCloseTo(50, 4);
    });

    test.each([false, true])('sub emitted particles trail in their parent s frame (world %s)', (worldSpace) => {
        const child = make(
            {minVertexDistance: 0, worldSpace},
            {
                onlyUsedByOther: true,
                looping: true,
                startLife: new ConstantValue(0.5),
                emissionBursts: [],
                emissionOverTime: new ConstantValue(30),
            }
        );
        const parent = make(undefined, {startLife: new ConstantValue(2), behaviors: [new Along(() => [0, 5])]});
        parent.addBehavior(new EmitSubParticleSystem(parent, false, child.emitter, SubParticleEmitMode.Frame));
        run(20);
        expect(ribbonsOf(child).particleNum).toBeGreaterThan(5);
        ribbonsOf(child).particles.forEach((trail, i) => {
            const source = child.particles[i];
            expect(trail.parentMatrix).toBe(source.parentMatrix);
            const head = last(points(trail));
            const at = source.position.clone();
            if (worldSpace) {
                at.applyMatrix4(source.parentMatrix!);
            }
            expect(head.x).toBeCloseTo(at.x, 4);
            expect(head.y).toBeCloseTo(at.y, 4);
        });
    });
});

describe('the end of a particle', () => {
    test('is the end of its trail by default', () => {
        const system = make({});
        run(58);
        expect(ribbonsOf(system).particleNum).toBe(1);
        run(4);
        expect(ribbonsOf(system).particleNum).toBe(0);
        expect(system.isFinished()).toBe(true);
        expect(drawn()).toEqual([]);
    });

    test.each([0, 0.2, 1])('leaves a trail that runs out at its pace (points %d apart)', (minVertexDistance) => {
        const finished = jest.fn();
        const system = make({
            dieWithParticles: false,
            lifetime: new ConstantValue(0.5),
            minVertexDistance,
        });
        system.addEventListener('finished', finished);
        run(62);
        expect(system.particleNum).toBe(0);
        const [trail] = ribbonsOf(system).particles;
        let length = Infinity;
        for (let i = 0; i < 24; i++) {
            const ribbon = points(trail);
            const now = last(ribbon).x - ribbon[0].x;
            if (length !== Infinity) {
                expect(length - now).toBeCloseTo(SPEED * STEP, 2);
            }
            expect(finished).not.toHaveBeenCalled();
            expect(system.isFinished()).toBe(false);
            expect(system.isAlive()).toBe(true);
            length = now;
            run(1);
        }
        run(8);
        expect(ribbonsOf(system).particleNum).toBe(0);
        expect(finished).toHaveBeenCalledTimes(1);
        expect(system.isAlive()).toBe(false);
    });

    test('holds the stop action back until the trails have run out', () => {
        const system = make({dieWithParticles: false, lifetime: new ConstantValue(0.5)}, {stopAction: 'destroy'});
        run(75);
        expect(system.isDisposed).toBe(false);
        run(30);
        expect(system.isDisposed).toBe(true);
    });

    test('keeps the width and colour the particle had', () => {
        const system = make(
            {dieWithParticles: false, lifetime: new ConstantValue(0.5)},
            {
                startSize: new ConstantValue(4),
            }
        );
        run(70);
        expect(points(ribbonsOf(system).particles[0])[0].size).toBe(4);
    });

    test('a particle ended on the way has its trail reach there', () => {
        const wall: Behavior = Object.assign(new Along(), {
            update(particle: {position: {x: number}; age: number; life: number}) {
                if (particle.position.x > 1) {
                    particle.position.x = 1.0625;
                    particle.age = particle.life;
                }
            },
        });
        const system = make({dieWithParticles: false, minVertexDistance: 0}, {behaviors: [new Along(), wall]});
        run(20);
        expect(system.particleNum).toBe(0);
        expect(last(points(ribbonsOf(system).particles[0])).x).toBeCloseTo(1.0625, 3);
    });

    test('a finished target of a sub emitter waits for its trails', () => {
        const child = make(
            {dieWithParticles: false, lifetime: new ConstantValue(1)},
            {
                onlyUsedByOther: true,
                startLife: new ConstantValue(0.3),
                emissionBursts: [burst(3)],
            }
        );
        const parent = make(undefined, {startLife: new ConstantValue(0.2), duration: 0.1});
        parent.addBehavior(new EmitSubParticleSystem(parent, false, child.emitter, SubParticleEmitMode.Death));
        run(20);
        expect(child.particleNum).toBe(3);
        while (child.particleNum > 0) run(1);
        run(3);
        expect(child.isFinished()).toBe(false);
        expect(parent.isAlive()).toBe(true);
        run(30);
        expect(child.isFinished()).toBe(true);
        expect(parent.isAlive()).toBe(false);
    });

    test('a ring buffer lets go of the trails of the particles it replaces', () => {
        const system = make(
            {dieWithParticles: false, lifetime: new ConstantValue(0.2)},
            {
                looping: true,
                duration: 10,
                maxParticles: 4,
                ringBufferMode: 'pauseUntilReplaced',
                emissionBursts: [burst(4), burst(2, 0.5)],
            }
        );
        run(28);
        expect(ribbonsOf(system).particleNum).toBe(4);
        run(5);
        expect(system.particleNum).toBe(4);
        expect(ribbonsOf(system).particleNum).toBe(6);
        run(20);
        expect(ribbonsOf(system).particleNum).toBe(4);
    });
});

describe('clearing and changing', () => {
    test('clear and restart drop them, clearTrails has them start over', () => {
        const system = make({dieWithParticles: false}, {emissionBursts: [burst(2), burst(1, 0.7)], duration: 3});
        run(65);
        expect(system.particleNum).toBe(1);
        expect(ribbonsOf(system).particleNum).toBe(3);
        const x = system.particles[0].position.x;
        system.clearTrails();
        expect(ribbonsOf(system).particleNum).toBe(1);
        run(3);
        expect(points(ribbonsOf(system).particles[0])[0].x).toBeGreaterThan(x);
        system.clear();
        expect(ribbonsOf(system).particleNum).toBe(0);
        run(1);
        system.restart();
        expect(ribbonsOf(system).particleNum).toBe(0);
        run(5);
        expect(ribbonsOf(system).particleNum).toBe(2);
        expect(ribbonsOf(system)['made'].length).toBe(3);
        system.dispose();
        expect(ribbonsOf(system).particleNum).toBe(0);
        expect(ribbonsOf(system).batch).toBeUndefined();
    });

    test('can be set and unset while it plays', () => {
        const system = make(undefined, {emissionBursts: [burst(2)]});
        run(10);
        const x = system.particles[0].position.x;
        system.trails = {};
        run(5);
        expect(points(ribbonsOf(system).particles[0])[0].x).toBeGreaterThan(x);
        expect(renderer.batches).toHaveLength(2);
        system.trails = undefined;
        expect(system.trails).toBeUndefined();
        expect(ribbonsOf(system).particleNum).toBe(0);
        run(200);
        expect(renderer.batches.filter(({settings}) => settings.renderMode === RenderMode.Trail)).toEqual([]);
        expect(system.isFinished()).toBe(true);
    });

    test('stand still with a paused system', () => {
        const system = make({});
        run(10);
        system.pause();
        const before = points(ribbonsOf(system).particles[0]);
        run(20);
        expect(points(ribbonsOf(system).particles[0])).toEqual(before);
    });

    test('go on unseen while the system draws nothing, and finish', () => {
        const system = make({dieWithParticles: false, lifetime: new ConstantValue(0.3)});
        run(10);
        system.rendererEnabled = false;
        run(5);
        expect(ribbonsOf(system).batch).toBeUndefined();
        expect(trailBatch().systems.size).toBe(0);
        run(80);
        expect(system.isFinished()).toBe(true);
        system.restart();
        system.rendererEnabled = true;
        run(5);
        expect(ribbonsOf(system).batch).toBe(trailBatch());
    });

    test('are hidden with a disabled emitter', () => {
        const system = make({});
        run(10);
        expect(drawn().length).toBeGreaterThan(0);
        system.emitter.setEnabled(false);
        run(1);
        expect(drawn()).toEqual([]);
        system.emitter.setEnabled(true);
        run(1);
        expect(drawn().length).toBeGreaterThan(0);
    });

    test('a ribbon takes as many points as it needs, up to a limit', () => {
        const system = make({minVertexDistance: 0}, {startLife: new ConstantValue(1000), duration: 1000});
        run(100);
        const [trail] = ribbonsOf(system).particles;
        expect(trail.historyCount).toBe(100);
        const xs = points(trail).map(({x}) => x);
        expect([...xs].sort((a, b) => a - b)).toEqual(xs);
        for (let i = 0; i < 5000; i++) {
            system.update(STEP);
        }
        expect(trail.historyCount).toBe(4096);
        expect(last(points(trail)).x).toBeCloseTo(system.particles[0].position.x, 2);
    });
});

describe('at any frame rate', () => {
    const rates: Array<[string, number[]]> = [
        ['50 Hz', [1 / 50]],
        ['144 Hz', [1 / 144]],
        ['an uneven 60 Hz', [0.012, 0.021, 0.0165, 0.0171]],
    ];
    test.each(rates)('the head is on the particle at %s', (_name, frames) => {
        for (const minVertexDistance of [0, 0.35]) {
            const system = make({minVertexDistance}, {worldSpace: true, startLife: new ConstantValue(4), duration: 4});
            run(30, frames[0]);
            for (let i = 0; i < 60; i++) {
                run(1, frames[i % frames.length]);
                const particle = system.particles[0];
                const from = particle.previousPosition!.x;
                const shown = particle.position.x + ((particle.position.x - from) * system.simulationResidual) / STEP;
                const head = Math.max(...drawn().map(([x]) => x));
                expect(Math.abs(head - shown)).toBeLessThan(0.002);
            }
            system.dispose();
            run(1);
        }
    });
});

describe('in the renderer', () => {
    test('they draw just before their particles, whatever comes between the systems', () => {
        const systems = [make({}), make({}), make(undefined)];
        const ranks = systems.map((system) => [system._drawRank, system._drawPlace]);
        const [first, second] = systems.map((system) => system._ribbons);
        expect([first!._drawRank, first!._drawPlace]).toEqual([ranks[0][0], ranks[0][1] - 0.5]);
        expect(second!._drawPlace).toBeGreaterThan(systems[0]._drawPlace);
        run(3);
        // One batch of sprites and one of trails, each in as many runs as the order needs.
        expect(renderer.batches).toHaveLength(2);
        expect(renderer.batches[0]['runCount']).toBe(2);
        expect(trailBatch()['runCount']).toBe(2);
        expect([...trailBatch().systems]).toEqual([first, second]);
    });

    test('they have a batch by their own material, and none of the particles layers', () => {
        const ramp = new Texture('data:ramp', scene);
        const system = make(
            {blendMode: Constants.ALPHA_COMBINE},
            {
                gradientMap: {ramp},
                uTileCount: 4,
                blendTiles: true,
                particleColor: false,
                renderOrder: 3,
                layerMask: 2,
                sortMode: 'distance',
            }
        );
        run(1);
        const {settings} = trailBatch();
        expect(settings.gradientMap).toBeUndefined();
        expect(settings).toMatchObject({
            uTileCount: 1,
            blendTiles: false,
            particleColor: true,
            materialBlendMode: Constants.ALPHA_COMBINE,
            renderOrder: 3,
            layerMask: 2,
        });
        const batch = trailBatch();
        // One alone in its batch has it changed in place when the shader stays.
        system.trails = {...system.trails, materialColor: {r: 0.5, g: 1, b: 1, a: 1}};
        run(1);
        expect(trailBatch()).toBe(batch);
        expect(batch.settings.materialColor).toEqual([0.5, 1, 1, 1]);
        system.trails = {...system.trails, mask: {map: ramp}};
        run(1);
        expect(ribbonsOf(system).batch).not.toBe(batch);
        expect(batch.systems.size).toBe(0);
    });

    test('the bounds take them in', () => {
        const system = make(
            {dieWithParticles: false, lifetime: new ConstantValue(1)},
            {startSize: new ConstantValue(0.1)}
        );
        const min = {x: 0, y: 0, z: 0};
        const max = {x: 0, y: 0, z: 0};
        run(40);
        expect(system.getWorldBounds(min, max)).toBe(true);
        expect(min.x).toBeLessThan(0.2);
        expect(max.x).toBeGreaterThan(3.8);
        run(25);
        expect(system.particleNum).toBe(0);
        expect(system.getWorldBounds(min, max)).toBe(true);
        expect(max.x).toBeGreaterThan(5.5);
        run(80);
        expect(system.getWorldBounds(min, max)).toBe(false);
    });

    test('are culled with their system', () => {
        const system = make(
            {},
            {cullingMode: 'pause', worldSpace: true, looping: true, startLife: new ConstantValue(9)}
        );
        system.emitter.position.x = 1000;
        run(5);
        expect(system.culled).toBe(true);
        expect(ribbonsOf(system).culled).toBe(true);
        expect(drawn()).toEqual([]);
    });

    test('a system whose trails have no point is culled by its particles', () => {
        const system = make({}, {cullingMode: 'pause', worldSpace: true, duration: 9, startLife: new ConstantValue(9)});
        const min = {x: 0, y: 0, z: 0};
        const max = {x: 0, y: 0, z: 0};
        run(60);
        expect(system.getWorldBounds(min, max)).toBe(true);
        expect(min.x).toBeLessThan(0);
        // Where the trail was is not where the system is any more.
        system.trails = {...system.trails, lifetime: new ConstantValue(0)};
        run(2);
        expect(ribbonsOf(system).particleNum).toBe(1);
        expect(system.getWorldBounds(min, max)).toBe(true);
        expect(min.x).toBeGreaterThan(3);
        (scene.activeCamera as FreeCamera).setTarget(new Vector3(0, 0, -100));
        run(3);
        expect(system.culled).toBe(true);
    });

    test('follow a system to another renderer', () => {
        const system = make({});
        run(5);
        const other = new BatchedRenderer('other', scene);
        other.addSystem(system);
        expect(trailBatch().systems.size).toBe(0);
        expect(ribbonsOf(system).batch!.systems.size).toBe(1);
        expect(other.batches).toContain(ribbonsOf(system).batch);
        other.dispose();
        expect(ribbonsOf(system).batch).toBeUndefined();
    });

    test('warmUp compiles their shader, with systems or without', async () => {
        const system = make({});
        const asked = jest.spyOn(Object.getPrototypeOf(trailBatch()), 'beginWarmUp');
        const givesUp = async (systems?: ParticleSystem[]) => {
            asked.mockClear();
            const stop = new AbortController();
            setTimeout(() => stop.abort(new Error('enough')), 50);
            await renderer.warmUp(systems, {signal: stop.signal}).catch((error: Error) => {
                expect(error.message).toBe('enough');
            });
            return asked.mock.contexts;
        };
        expect(await givesUp()).toContain(trailBatch());
        expect(await givesUp([system])).toContain(trailBatch());
        asked.mockRestore();
    });
});

describe('in a SharedEffect', () => {
    function effect(trails: ParticleTrailsParameters, settings: ParticleSystemParameters = {}) {
        const root = new TransformNode('effect', scene);
        const system = make(trails, {emissionBursts: [burst(3)], ...settings});
        system.emitter.parent = root;
        return {system, shared: new SharedEffect(root)};
    }

    test('a play waits for its trails, and is over with them', () => {
        const {system, shared} = effect({dieWithParticles: false, lifetime: new ConstantValue(0.5)});
        const first = shared.play({position: new Vector3(0, 0, 0)});
        run(30);
        const second = shared.play({position: new Vector3(0, 5, 0)});
        run(33);
        expect(system.particleNum).toBe(3);
        expect(ribbonsOf(system).particleNum).toBe(6);
        expect(first.isFinished).toBe(false);
        run(35);
        expect(first.isFinished).toBe(true);
        expect(second.isFinished).toBe(false);
        run(70);
        expect(second.isFinished).toBe(true);
        expect(ribbonsOf(system).particleNum).toBe(0);
        shared.dispose();
    });

    test('a play does not wait for trails in a system outside that became a ring buffer', () => {
        const outside = make(
            {dieWithParticles: false},
            {onlyUsedByOther: true, startLife: new ConstantValue(10), maxParticles: 8, emissionBursts: []}
        );
        const {system, shared} = effect({}, {emissionBursts: [burst(1)]});
        const spawn = new EmitSubParticleSystem(system, false, outside.emitter, SubParticleEmitMode.Death, 1);
        outside.emissionBursts = [burst(1)];
        system.addBehavior(spawn);
        const play = shared.play({position: new Vector3()});
        run(90);
        expect(ribbonsOf(outside).particleNum).toBe(1);
        expect(play.isFinished).toBe(false);
        outside.ringBufferMode = 'pauseUntilReplaced';
        run(2);
        expect(play.isFinished).toBe(true);
        expect(ribbonsOf(outside).particleNum).toBe(1);
        shared.dispose();
    });

    test('a play whose drawing is off is over too', () => {
        const {shared} = effect({dieWithParticles: false}, {rendererEnabled: false});
        const play = shared.play({position: new Vector3()});
        run(150);
        expect(play.isFinished).toBe(true);
        shared.dispose();
    });

    test('clearing a play drops its trails alone', () => {
        const {system, shared} = effect({});
        const first = shared.play({position: new Vector3()});
        shared.play({position: new Vector3()});
        run(10);
        expect(ribbonsOf(system).particleNum).toBe(6);
        first.clear();
        expect(ribbonsOf(system).particleNum).toBe(3);
        expect(new Set(ribbonsOf(system).particles)).toEqual(
            new Set(ribbonsOf(system)['live'].map(({trail}) => trail))
        );
        run(5);
        expect(ribbonsOf(system).particleNum).toBe(3);
        shared.dispose();
        expect(ribbonsOf(system).particleNum).toBe(0);
    });

    test('a change reaches the trails of every play, though another prewarms in the same frame', () => {
        const {system, shared} = effect(
            {minVertexDistance: 0},
            {looping: true, prewarm: true, emissionBursts: [], emissionOverTime: new ConstantValue(10)}
        );
        shared.play({position: new Vector3(0, 50, 0)});
        run(5);
        const old = new Set(ribbonsOf(system).particles);
        system.trails = {...system.trails, worldSpace: true, widthOverTrail: new IntervalValue(1, 2)};
        shared.play({position: new Vector3(0, 50, 0)});
        run(3);
        const kept = ribbonsOf(system).particles.filter((trail) => old.has(trail));
        expect(kept.length).toBeGreaterThan(4);
        expect(new Set(kept.map((trail) => points(trail)[0].size)).size).toBe(kept.length);
        for (const trail of ribbonsOf(system).particles) {
            points(trail).forEach(({y}) => expect(y).toBeCloseTo(50, 4));
        }
        shared.dispose();
    });

    test('trails taken away while a play prewarms leave none of the others', () => {
        const {system, shared} = effect({});
        shared.play({position: new Vector3()});
        run(5);
        const ribbons = ribbonsOf(system);
        expect(ribbons.particleNum).toBe(3);
        ribbons.runApart(() => {
            expect(ribbons.particleNum).toBe(0);
            system.trails = undefined;
        });
        expect(ribbons.particleNum).toBe(0);
        expect(ribbons['held'].size).toBe(0);
        shared.dispose();
    });

    test('a play that stands still keeps its trails for when it goes on', () => {
        const {system, shared} = effect({dieWithParticles: false, minVertexDistance: 0});
        const node = new TransformNode('stand', scene);
        const held = shared.play({parent: node});
        const other = shared.play({position: new Vector3()});
        run(10);
        const of = (play: unknown) => ribbonsOf(system).particles.filter((trail) => trail.play === play);
        const before = of(held).map(points);
        expect(before).toHaveLength(3);
        node.setEnabled(false);
        run(20);
        expect(of(held)).toHaveLength(0);
        expect(of(other)).toHaveLength(3);
        node.setEnabled(true);
        run(1);
        const after = of(held).map(points);
        expect(after).toHaveLength(3);
        after.forEach((ribbon, i) => expect(ribbon.slice(0, 10)).toMatchObject(before[i].map(({x, y}) => ({x, y}))));
        // One whose node is disabled again and then cleared leaves nothing.
        node.setEnabled(false);
        run(1);
        held.clear();
        node.setEnabled(true);
        run(5);
        expect(of(held)).toHaveLength(0);
        run(130);
        expect(other.isFinished).toBe(true);
        shared.dispose();
    });

    test('a play disposed with its node counts nothing left behind', () => {
        const {system, shared} = effect({});
        const node = new TransformNode('stand', scene);
        const play = shared.play({parent: node});
        run(10);
        node.setEnabled(false);
        run(1);
        node.dispose();
        run(2);
        expect(play.isFinished).toBe(true);
        expect(ribbonsOf(system)['held'].size).toBe(0);
        shared.dispose();
    });

    test('a prewarmed play brings its trails, and leaves those of the others', () => {
        const {system, shared} = effect(
            {minVertexDistance: 0},
            {
                looping: true,
                prewarm: true,
                emissionBursts: [],
                emissionOverTime: new ConstantValue(10),
            }
        );
        shared.play({position: new Vector3()});
        run(1);
        const {particleNum} = ribbonsOf(system);
        expect(particleNum).toBeGreaterThan(5);
        const kept = [...ribbonsOf(system).particles];
        const lengths = kept.map(({historyCount}) => historyCount);
        shared.play({position: new Vector3()});
        run(1);
        expect(ribbonsOf(system).particleNum).toBeGreaterThan(particleNum + 5);
        expect(ribbonsOf(system).particles.slice(0, 5)).toEqual(kept.slice(0, 5));
        expect(kept[2].historyCount).toBeLessThanOrEqual(lengths[2] + 2);
        system._ribbons!.particles.forEach((trail) => {
            const xs = points(trail).map(({x}) => x);
            expect([...xs].sort((a, b) => a - b)).toEqual(xs);
        });
        shared.dispose();
    });
});

describe('beside a particle held at the end of its life', () => {
    test('a glow that follows itself keeps a trail in every step, one for each particle', () => {
        const system = make(
            {dieWithParticles: true, minVertexDistance: 0},
            {looping: true, startLife: 0.5, emissionBursts: [], emissionOverTime: 2}
        );
        run(40);
        for (let i = 0; i < 120; i++) {
            run(1);
            expect(system.particleNum).toBeGreaterThan(0);
            const {particles} = ribbonsOf(system);
            expect(particles).toHaveLength(system.particleNum);
            particles.forEach((trail, at) =>
                expect(last(points(trail)).x).toBeCloseTo(system.particles[at].position.x, 4)
            );
        }
    });
});

describe('beside a particle held at the end of its life, between steps', () => {
    test.each([
        ['90 Hz', 1 / 90],
        ['144 Hz', 1 / 144],
    ])('the head stays on the particle at %s', (_name, frame) => {
        const system = make(
            {minVertexDistance: 0, lifetime: 0.2},
            {worldSpace: true, looping: true, emissionBursts: [], emissionOverTime: 1}
        );
        let held = 0;
        for (let time = 0; time < 4; time += frame) {
            run(1, frame);
            const particle = system.particles[0];
            // Within 0.0001 of a step nothing is drawn ahead.
            if (
                system.particleNum !== 1 ||
                particle.age < particle.life ||
                Math.abs(system.simulationResidual) < 1e-4
            ) {
                continue;
            }
            held++;
            const from = particle.previousPosition!.x;
            const shown = particle.position.x + ((particle.position.x - from) * system.simulationResidual) / STEP;
            expect(Math.max(...drawn().map(([x]) => x))).toBeCloseTo(shown, 4);
        }
        expect(held).toBeGreaterThan(0);
    });
});

describe('among the scene s glass', () => {
    test('the trails stay on the side of the glass their particles are on, just before them', () => {
        renderer.sortWithSceneMeshes = true;
        const glass = MeshBuilder.CreatePlane('glass', {size: 2}, scene);
        const material = new ShaderMaterial('glass', scene, {vertexSource: ' ', fragmentSource: ' '});
        material.needAlphaBlending = () => true;
        glass.material = material;
        const still = {startLife: 100, startSpeed: 0, behaviors: [], worldSpace: true};
        const [near, far] = [-5, 5].map((z) => {
            const system = make({minVertexDistance: 0}, still);
            system.emitter.position.z = z;
            return system;
        });
        const order: string[] = [];
        const spy = jest.spyOn(SubMesh.prototype, 'render').mockImplementation(function (this: SubMesh) {
            const mesh = this.getMesh();
            if (mesh === glass) {
                order.push('glass');
            } else if (mesh.isVisible && this.indexCount > 0) {
                order.push(mesh === trailBatch().mesh ? 'trails' : 'particles');
            }
            return this;
        });
        scene.onBeforeRenderObservable.add(() => renderer.update(STEP));
        for (let i = 0; i < 4; i++) {
            order.length = 0;
            scene.render();
        }
        spy.mockRestore();
        expect(near.particleNum + far.particleNum).toBe(2);
        expect(order).toEqual(['trails', 'particles', 'glass', 'trails', 'particles']);
    });
});

describe('in a file', () => {
    const load = (trails: unknown, materials: object[] = []) => {
        const warnings: string[] = [];
        const root = new QuarksLoader(scene, {
            onFormatWarning: (message, at) => warnings.push(`${message} @ ${at}`),
        }).parse({
            metadata: {quarksFormat: QUARKS_FORMAT_VERSION},
            textures: [{uuid: 't', image: 'i'}],
            images: [{uuid: 'i', url: 'data:trail'}],
            materials,
            object: {uuid: 'e', type: 'ParticleEmitter', ps: {shape: {type: 'point'}, trails}},
        });
        return {root, system: (root as ParticleEmitter).system as ParticleSystem, warnings};
    };

    test('a system without trails writes nothing of them', () => {
        const saved = JSON.stringify(serializeEffect(make(undefined).emitter));
        expect(saved).not.toContain('trails');
        const once = make({});
        once.trails = undefined;
        expect(JSON.stringify(serializeEffect(once.emitter))).not.toContain('trails');
    });

    test('they have a material entry of their own, saved the same again', () => {
        const texture = new Texture('https://example.com/trail.png', scene);
        const settings = {
            texture,
            blendMode: Constants.ALPHA_COMBINE,
            lifetime: new ConstantValue(0.25),
            materialColor: {r: 2, g: 1, b: 1, a: 1},
            uvDistortion: {map: texture, strength: 0.5},
        };
        const system = make(settings, {behaviors: []});
        const saved = JSON.parse(JSON.stringify(serializeEffect(system.emitter)));
        const {trails} = saved.object.ps;
        expect(trails).toEqual({
            lifetime: {type: 'ConstantValue', value: 0.25},
            materialColor: [2, 1, 1, 1],
            material: expect.any(String),
        });
        expect(trails.material).not.toBe(saved.object.ps.material);
        const entry = saved.materials.find(({uuid}: {uuid: string}) => uuid === trails.material);
        expect(entry).toMatchObject({
            alphaMode: Constants.ALPHA_COMBINE,
            texture: saved.textures[0].uuid,
            uvDistortion: {map: saved.textures[0].uuid, strength: 0.5},
        });
        const root = new QuarksLoader(scene).parse(saved);
        expect((root as ParticleEmitter).system).toMatchObject({trails: {blendMode: Constants.ALPHA_COMBINE}});
        expect(JSON.parse(JSON.stringify(serializeEffect(root)))).toEqual(saved);
    });

    test('a texture only the trails use is freed with the effect', () => {
        const {root, system} = load({material: 'm'}, [{uuid: 'm', type: 'QuarksMaterial', texture: 't'}]);
        const {texture} = system.trails!;
        expect(texture).toBeInstanceOf(Texture);
        const freed = jest.spyOn(texture!, 'dispose');
        QuarksLoader.disposeEffect(root);
        expect(freed).toHaveBeenCalled();
    });

    test('a part that cannot be read warns and takes its default', () => {
        expect(load(undefined)).toMatchObject({warnings: [], system: {trails: undefined}});
        for (const bad of ['yes', 5, [1]]) {
            const {system, warnings} = load(bad);
            expect(system.trails).toBeUndefined();
            expect(warnings).toEqual([expect.stringContaining('trails')]);
        }
        const {system, warnings} = load({
            ratio: 'half',
            lifetime: 0.5,
            widthOverTrail: {type: 'Spline'},
            colorOverTrail: null,
            material: 'missing',
        });
        expect(warnings).toEqual([expect.stringContaining('Spline')]);
        expect(system.trails).toMatchObject({ratio: 1, blendMode: Constants.ALPHA_ADD, texture: null});
        expect(system.trails!.lifetime).toEqual(new ConstantValue(0.5));
    });

    test('a number for a colour warns and is white, as for the start colour', () => {
        const {system, warnings} = load({colorOverTrail: 1, colorOverLifetime: 0.5, widthOverTrail: 2});
        expect(warnings).toEqual([
            expect.stringMatching(/@ object\.ps\.trails\.colorOverLifetime$/),
            expect.stringMatching(/@ object\.ps\.trails\.colorOverTrail$/),
        ]);
        const white = new ConstantColor({r: 1, g: 1, b: 1, a: 1}).toJSON();
        expect(system.trails!.colorOverTrail.toJSON()).toEqual(white);
        expect(system.trails!.colorOverLifetime.toJSON()).toEqual(white);
        expect(system.trails!.widthOverTrail).toEqual(new ConstantValue(2));
    });

    test('a clone has trails of its own, on the same texture', () => {
        const system = make({widthOverTrail: new IntervalValue(1, 2), texture: new Texture('data:trail', scene)});
        const copy = system.clone();
        expect(copy.trails).not.toBe(system.trails);
        expect(copy.trails!.widthOverTrail).not.toBe(system.trails!.widthOverTrail);
        expect(copy.trails!.texture).toBe(system.trails!.texture);
        expect(copy._ribbons).not.toBe(system._ribbons);
        expect(make(undefined).clone()._ribbons).toBeUndefined();
    });
});
