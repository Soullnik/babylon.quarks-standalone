import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Vector3} from '@babylonjs/core/Maths/math.vector';
import {Scene} from '@babylonjs/core/scene';
import {
    type Behavior,
    ConeEmitter,
    ConstantColor,
    ConstantValue,
    EulerGenerator,
    type Particle,
    PointEmitter,
    Quaternion,
    type SpriteParticle,
    Vector4,
} from 'quarks.core';
import {ParticleSystem} from '../src/ParticleSystem';
import {RenderMode} from '../src/VFXBatch';

const one = new ConstantValue(1);

let engine: NullEngine;
let scene: Scene;

beforeAll(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
});

afterAll(() => {
    scene.dispose();
    engine.dispose();
});

function distanceSystem(options: {worldSpace?: boolean; perMeter?: number; perSecond?: number} = {}) {
    return new ParticleSystem({
        scene,
        duration: 1,
        looping: true,
        worldSpace: options.worldSpace ?? true,
        startLife: new ConstantValue(5),
        startSpeed: new ConstantValue(0),
        startSize: new ConstantValue(1),
        startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
        emissionOverTime: new ConstantValue(options.perSecond ?? 0),
        emissionOverDistance: new ConstantValue(options.perMeter ?? 10),
        emissionBursts: [],
        shape: new PointEmitter(),
    });
}

/** Emits one particle of `into` as each particle is born. */
class EmitsAtBirth implements Behavior {
    type = 'EmitsAtBirth';
    constructor(private readonly into: ParticleSystem) {}
    initialize(): void {
        this.into.emitParticles(1);
    }
    update(): void {}
    frameUpdate(): void {}
    reset(): void {}
    toJSON() {
        return {type: this.type};
    }
    clone(): Behavior {
        return new EmitsAtBirth(this.into);
    }
}

function moveTo(system: ParticleSystem, x: number): void {
    system.emitter.position.x = x;
    system.emitter.computeWorldMatrix(true);
}

function spawnedX(system: ParticleSystem): number[] {
    return system.particles
        .slice(0, system.particleNum)
        .map((p) => p.position.x)
        .sort((a, b) => a - b);
}

describe('emission over distance', () => {
    it('spreads the particles along the path travelled this step', () => {
        const system = distanceSystem();
        system.play();
        system.update(1 / 60);
        // In one frame the emitter jumps a whole unit: ten particles' worth.
        moveTo(system, 1);
        system.update(1 / 60);
        const xs = spawnedX(system);
        expect(xs).toHaveLength(10);
        expect(Math.min(...xs)).toBeLessThan(0.5);
        xs.forEach((x, i) => expect(x).toBeCloseTo((i + 1) / 10, 5));
    });

    it('keeps the spacing across steps, carrying the distance past the last mark', () => {
        const system = distanceSystem({perMeter: 4});
        system.play();
        system.update(1 / 60);
        // 0.3 per step against marks every 0.25: 0.25, 0.5, 0.75, 1.0, 1.25 …
        for (let i = 1; i <= 5; i++) {
            moveTo(system, 0.3 * i);
            system.update(1 / 60);
        }
        const xs = spawnedX(system);
        expect(xs).toHaveLength(6);
        xs.forEach((x, i) => expect(x).toBeCloseTo((i + 1) * 0.25, 5));
    });

    it('spreads the rate over time along the step too, each particle where the emitter was when it was owed', () => {
        const system = distanceSystem({perMeter: 0, perSecond: 600});
        system.play();
        system.update(1 / 60);
        const first = system.particleNum;
        expect(spawnedX(system).every((x) => x === 0)).toBe(true);
        moveTo(system, 1);
        system.update(1 / 60);
        const xs = spawnedX(system).slice(first);
        expect(xs).toHaveLength(10);
        xs.forEach((x, i) => expect(x).toBeCloseTo((i + 1) / 10, 5));
    });

    it('turns and scales each along the way as the emitter is where it has come to', () => {
        const moved = (jump: boolean): SpriteParticle[] => {
            const system = new ParticleSystem({
                scene,
                duration: 1,
                looping: true,
                worldSpace: true,
                renderMode: RenderMode.Mesh,
                startLife: new ConstantValue(5),
                startSpeed: new ConstantValue(2),
                startSize: new ConstantValue(1),
                startRotation: new EulerGenerator(one, one, one, 'XYZ'),
                emissionOverTime: new ConstantValue(jump ? 600 : 0),
                emissionBursts: jump
                    ? []
                    : [{time: 0, count: new ConstantValue(10), cycle: 1, interval: 0, probability: 1}],
                shape: new ConeEmitter({radius: 0, angle: 0}),
            });
            system.emitter.scaling.set(1, 2, 3);
            system.emitter.rotation.set(0.4, 1.1, 0);
            system.emitter.computeWorldMatrix(true);
            if (jump) {
                // Nothing emitted yet: the way begins where it is first updated.
                system.update(1 / 60);
                system.clear();
                system.emitter.position = new Vector3(1, 2, 3);
                system.emitter.computeWorldMatrix(true);
            }
            system.update(1 / 60);
            return system.particles.slice(0, system.particleNum) as SpriteParticle[];
        };
        const [still] = moved(false);
        const along = moved(true);
        expect(along).toHaveLength(10);
        along.forEach((particle, i) => {
            const f = (i + 1) / 10;
            expect(particle.velocity.distanceTo(still.velocity)).toBeLessThan(1e-5);
            expect(particle.size.distanceTo(still.size)).toBeLessThan(1e-5);
            expect((particle.rotation as Quaternion).angleTo(still.rotation as Quaternion)).toBeLessThan(1e-3);
            const from = particle.position.clone().sub(still.position);
            expect([from.x, from.y, from.z].map((n) => Math.round(n * 1e4) / 1e4)).toEqual(
                [f, 2 * f, 3 * f].map((n) => Math.round(n * 1e4) / 1e4)
            );
        });
    });

    it.each([
        ['a burst', {count: 3, perSecond: 0}],
        ['a rate over time, on the way', {count: 0, perSecond: 180}],
    ])(
        'keeps its own turn and scale for those of %s born after one that emitted elsewhere',
        (_name, {count, perSecond}) => {
            const other = distanceSystem({perMeter: 0});
            other.emitter.scaling.setAll(9);
            other.emitter.rotation.set(1, 2, 0);
            other.emitter.computeWorldMatrix(true);
            const system = distanceSystem({perMeter: 0, perSecond});
            system.startSpeed = one;
            system.emitterShape = new ConeEmitter({radius: 0, angle: 0});
            system.emissionBursts = [{time: 0, count: new ConstantValue(count), cycle: 1, interval: 0, probability: 1}];
            system.emitter.scaling.setAll(2);
            system.addBehavior(new EmitsAtBirth(other));
            moveTo(system, 0);
            system.update(1 / 60);
            moveTo(system, 1);
            system.update(1 / 60);
            const born = system.particles.slice(0, system.particleNum);
            expect(born.length).toBeGreaterThan(2);
            expect(other.particleNum).toBe(born.length);
            const like = ({size, velocity}: Particle): number[] => [...size.toArray(), ...velocity.toArray()];
            for (const particle of born) {
                like(particle).forEach((n, i) => expect(n).toBeCloseTo([2, 2, 2, 0, 0, 2][i], 5));
            }
        }
    );

    it.each([
        ['over distance', {perMeter: 10}],
        ['over time', {perMeter: 0, perSecond: 1200}],
    ])('keeps the newest end of the way in a ring buffer that the rate %s overfills in one step', (_name, rates) => {
        const system = distanceSystem(rates);
        moveTo(system, 0);
        system.update(1 / 60);
        system.clear();
        system.maxParticles = 10;
        system.ringBufferMode = 'pauseUntilReplaced';
        moveTo(system, 2);
        system.update(1 / 60);
        const marks = spawnedX(system).sort((a, b) => a - b);
        expect(marks).toHaveLength(10);
        marks.forEach((x, i) => expect(x).toBeCloseTo(1.1 + i / 10, 5));
    });

    it('spawns the rate over time of a still emitter at the emitter', () => {
        const system = distanceSystem({perMeter: 0, perSecond: 600});
        system.play();
        moveTo(system, 1);
        system.update(1 / 60);
        system.update(1 / 60);
        expect(system.particleNum).toBe(20);
        spawnedX(system).forEach((x) => expect(x).toBeCloseTo(1, 5));
    });

    it('leaves the rate over time of a local-space system at the emitter', () => {
        const system = distanceSystem({worldSpace: false, perMeter: 0, perSecond: 600});
        system.play();
        system.update(1 / 60);
        moveTo(system, 1);
        system.update(1 / 60);
        spawnedX(system).forEach((x) => expect(x).toBeCloseTo(0, 5));
    });

    it('leaves a local-space system spawning at the emitter, which its particles follow', () => {
        const system = distanceSystem({worldSpace: false});
        system.play();
        system.update(1 / 60);
        moveTo(system, 1);
        system.update(1 / 60);
        expect(system.particleNum).toBe(10);
        // Local positions: every particle is born at the emitter's origin.
        spawnedX(system).forEach((x) => expect(x).toBeCloseTo(0, 5));
    });
});
