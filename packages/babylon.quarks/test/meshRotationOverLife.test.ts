import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Scene} from '@babylonjs/core/scene';
import {
    ApplyForce,
    AxisAngleGenerator,
    ConstantColor,
    ConstantValue,
    IntervalValue,
    PointEmitter,
    Quaternion,
    Rotation3DOverLife,
    RotationBySpeed,
    RotationOverLife,
    Vector3,
    Vector4,
} from 'quarks.core';
import {ParticleSystem} from '../src/ParticleSystem';
import {RenderMode} from '../src/VFXBatch';

test('RotationOverLife spins mesh particles about their local Z', () => {
    const scene = new Scene(new NullEngine());
    const system = new ParticleSystem({
        scene,
        duration: 1,
        looping: false,
        startLife: new ConstantValue(5),
        startSpeed: new ConstantValue(0),
        startSize: new ConstantValue(1),
        startColor: new ConstantColor(new Vector4(1, 1, 1, 1)),
        startRotation: new ConstantValue(0),
        emissionOverTime: new ConstantValue(0),
        emissionOverDistance: new ConstantValue(0),
        emissionBursts: [{time: 0, count: new ConstantValue(1), probability: 1, interval: 0.01, cycle: 1}],
        shape: new PointEmitter(),
        renderMode: RenderMode.Mesh,
    });
    system.addBehavior(new RotationOverLife(new ConstantValue(Math.PI)));
    system.play();
    // 30 steps at π rad/s: a quarter turn.
    for (let i = 0; i < 30; i++) system.update(1 / 60);
    const rotation = system.particles[0].rotation as Quaternion;
    expect(rotation).toBeInstanceOf(Quaternion);
    const forward = new Vector3(1, 0, 0).applyQuaternion(rotation);
    // Emitted at the start of the first step and turned on each of the 30.
    expect(forward.x).toBeCloseTo(0, 1);
    expect(forward.y).toBeCloseTo(1, 1);
    expect(forward.z).toBeCloseTo(0, 5);
    scene.dispose();
});

describe('the turn of the last step, which the renderer carries a particle on along', () => {
    const force = () => new ApplyForce(new Vector3(0, 1, 0), new ConstantValue(1));
    const spin = () => new RotationOverLife(new ConstantValue(3));
    const one = new ConstantValue(1);
    let scene: Scene;
    beforeAll(() => (scene = new Scene(new NullEngine())));
    afterAll(() => scene.dispose());

    /** A system with one particle, played for 10 steps. */
    function play(renderMode: RenderMode): ParticleSystem {
        const system = new ParticleSystem({
            scene,
            duration: 1,
            looping: false,
            startLife: new ConstantValue(5),
            startSpeed: new ConstantValue(0),
            startRotation: new ConstantValue(0.3),
            emissionOverTime: new ConstantValue(0),
            emissionBursts: [{time: 0, count: new ConstantValue(1), probability: 1, interval: 0.01, cycle: 1}],
            shape: new PointEmitter(),
            renderMode,
            behaviors: [force()],
        });
        run(system);
        return system;
    }
    function run(system: ParticleSystem): void {
        for (let i = 0; i < 10; i++) system.update(1 / 60);
    }
    /** The turn left on the particle: its rate as a billboard, the sine of half the step's as a mesh. */
    const turnOf = ({store, rendererSettings}: ParticleSystem) =>
        rendererSettings.renderMode === RenderMode.Mesh ? store.angularVelocityQuaternion[2] : store.angularVelocity[0];

    it.each([
        ['billboard', RenderMode.BillBoard],
        ['mesh', RenderMode.Mesh],
    ])('is gone once nothing turns the particle any more: %s', (_name, renderMode) => {
        const system = play(renderMode);
        system.behaviors = [spin()];
        run(system);
        expect(turnOf(system)).toBeGreaterThan(0.02);
        system.behaviors = [force()];
        run(system);
        expect(system.particleNum).toBe(1);
        expect(turnOf(system)).toBe(0);
        system.dispose();
    });

    it('is gone though a behavior is left that turns the particles of other render modes', () => {
        for (const [renderMode, left] of [
            [RenderMode.Mesh, new RotationBySpeed(new ConstantValue(3), new IntervalValue(0, 1))],
            [RenderMode.BillBoard, new Rotation3DOverLife(new AxisAngleGenerator(new Vector3(0, 0, 1), one))],
        ] as const) {
            const system = play(renderMode);
            system.behaviors = [spin(), left];
            run(system);
            expect(turnOf(system)).toBeGreaterThan(0.02);
            system.behaviors = [left];
            run(system);
            expect(turnOf(system)).toBe(0);
            system.dispose();
        }
    });

    it('stays while a behavior of the application’s own is left, which may turn them', () => {
        const system = play(RenderMode.BillBoard);
        const own = Object.assign(Object.create(force()), {update: () => {}, type: 'Own'});
        system.behaviors = [spin(), own];
        run(system);
        system.behaviors = [own];
        run(system);
        expect(turnOf(system)).toBeGreaterThan(0.02);
        system.dispose();
    });

    it('is not handed down to the next particle in its place', () => {
        // Added while the particle lives, so the particle was never told that it turns.
        const system = play(RenderMode.Mesh);
        system.addBehavior(spin());
        run(system);
        expect(turnOf(system)).toBeGreaterThan(0.02);
        system.clear();
        // Nor does a behavior set the newborn's.
        system.behaviors = [force()];
        system.emitParticles(1);
        expect(system.particleNum).toBe(1);
        expect(turnOf(system)).toBe(0);
        system.dispose();
    });
});
