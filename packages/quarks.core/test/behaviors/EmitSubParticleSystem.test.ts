import {
    EmitSubParticleSystem,
    IEmitter,
    IParticleSystem,
    Matrix4,
    SpriteParticle,
    SubParticleEmitMode,
} from '../../src';

function setup(mode: SubParticleEmitMode, disposed = false) {
    const translations: number[][] = [];
    const target = {
        duration: 10,
        isDisposed: disposed,
        emit: (_delta: number, _state: unknown, matrix: Matrix4): void => {
            translations.push([matrix.elements[12], matrix.elements[13], matrix.elements[14]]);
        },
    };
    const ps = {worldSpace: true, emitter: {matrixWorld: new Matrix4()}} as unknown as IParticleSystem;
    const behavior = new EmitSubParticleSystem(ps, false, {system: target} as unknown as IEmitter, mode);
    const particle = new SpriteParticle();
    particle.life = 1;
    particle.age = 0;
    particle.serial = 1;
    particle.position.set(5, 0, 0);
    return {behavior, particle, target, translations};
}

describe('EmitSubParticleSystem', () => {
    test('follows its parent while it lives', () => {
        const {behavior, particle, translations} = setup(SubParticleEmitMode.Birth);
        behavior.update(particle, 1 / 60);
        particle.position.set(6, 0, 0);
        particle.age = 0.1;
        behavior.frameUpdate(1 / 60);
        expect(translations[translations.length - 1]).toEqual([6, 0, 0]);
    });

    test('stops following when the parent object is reused for a newborn', () => {
        const {behavior, particle, translations} = setup(SubParticleEmitMode.Frame);
        behavior.update(particle, 1 / 60);
        // The parent died; the system reused its object for a new particle at the origin.
        particle.serial = 2;
        particle.age = 0;
        particle.position.set(0, 0, 0);
        behavior.frameUpdate(1 / 60);
        expect(translations[translations.length - 1]).toEqual([5, 0, 0]);
    });

    test('a Birth emission ends when the parent object is reused for a newborn', () => {
        const {behavior, particle, translations} = setup(SubParticleEmitMode.Birth);
        behavior.update(particle, 1 / 60);
        particle.serial = 2;
        particle.age = 0;
        particle.position.set(0, 0, 0);
        behavior.frameUpdate(1 / 60);
        expect(translations).toEqual([]);
        expect(behavior.hasPendingEmission()).toBe(false);
    });

    test('a Death emission stays where the parent died', () => {
        const {behavior, particle, translations} = setup(SubParticleEmitMode.Death);
        behavior.particleDied(particle);
        particle.serial = 2;
        particle.age = 0;
        particle.position.set(0, 0, 0);
        behavior.frameUpdate(1 / 60);
        behavior.frameUpdate(1 / 60);
        expect(translations).toEqual([
            [5, 0, 0],
            [5, 0, 0],
        ]);
    });

    test('emits for each death it is told of, anew for the object of the parent, and for none it is not', () => {
        const {behavior, particle, translations} = setup(SubParticleEmitMode.Death);
        for (const x of [1, 2, 3]) {
            particle.position.set(x, 0, 0);
            // The last step of its life, unless a behavior after this one has it live on.
            particle.age = 0.99;
            behavior.update(particle, 1 / 60);
            if (x !== 2) behavior.particleDied(particle);
        }
        behavior.frameUpdate(1 / 60);
        expect(translations.map(([x]) => x)).toEqual([1, 3]);
    });

    test('ends what a parent carries as it is told of its death', () => {
        const {behavior, particle, target} = setup(SubParticleEmitMode.Birth);
        behavior.update(particle, 1 / 60);
        const carried = new SpriteParticle();
        carried.life = 5;
        carried.parentMatrix = behavior['subEmissions'][0].matrix;
        Object.assign(target, {particleNum: 1, particles: [carried], ringBufferActive: false});
        behavior.particleDied(particle);
        expect([carried.life, behavior['subEmissions'].length]).toEqual([5, 1]);
        behavior.dieWithParent = true;
        behavior.particleDied(particle);
        expect(carried.life).toBeLessThan(1e-5);
        expect(behavior['subEmissions']).toHaveLength(0);
    });

    test.each([SubParticleEmitMode.Birth, SubParticleEmitMode.Frame])('in mode %s has no use for a death', (mode) => {
        const {behavior, particle} = setup(mode);
        behavior.particleDied(particle);
        expect(behavior.hasPendingEmission()).toBe(false);
        behavior.frameUpdate(1 / 60);
        expect(behavior['subEmissions']).toHaveLength(0);
    });

    test('emits nothing into a disposed target', () => {
        const {behavior, particle, translations} = setup(SubParticleEmitMode.Frame, true);
        behavior.update(particle, 1 / 60);
        behavior.frameUpdate(1 / 60);
        expect(translations).toEqual([]);
    });

    test('ends an emission into a target that counts particles it does not hold', () => {
        const {behavior, particle, target, translations} = setup(SubParticleEmitMode.Birth);
        // As a system simulated on the GPU.
        Object.assign(target, {particleNum: 5, particles: [], ringBufferActive: false});
        behavior.dieWithParent = true;
        behavior.update(particle, 1 / 60);
        behavior.frameUpdate(1 / 60);
        expect(translations).toHaveLength(1);
        particle.age = particle.life;
        behavior.frameUpdate(1 / 60);
        expect(translations).toHaveLength(1);
        expect(behavior.hasPendingEmission()).toBe(false);
    });

    test('ends only the particles in the frame of the parent that died, of those the target holds', () => {
        const {behavior, particle, target} = setup(SubParticleEmitMode.Birth);
        const carried = new SpriteParticle();
        const other = new SpriteParticle();
        const spare = new SpriteParticle();
        for (const p of [carried, other, spare]) {
            p.life = 5;
            p.age = 1;
        }
        target.emit = (_delta, _state, matrix) => {
            carried.parentMatrix = spare.parentMatrix = matrix;
        };
        Object.assign(target, {particleNum: 2, particles: [carried, other, spare], ringBufferActive: false});
        behavior.dieWithParent = true;
        behavior.update(particle, 1 / 60);
        behavior.frameUpdate(1 / 60);
        particle.age = particle.life;
        behavior.frameUpdate(1 / 60);
        expect(carried.life).toBeLessThan(1.001);
        expect(carried.life).toBeGreaterThan(1);
        expect(other.life).toBe(5);
        // Past the live ones.
        expect(spare.life).toBe(5);
    });
});
