import {ParticleStore, Quaternion, SpriteParticle, TrailParticle} from '../src';

const KINDS = [
    ['sprite', (store: ParticleStore, row: number) => new SpriteParticle(store, row)],
    ['trail', (store: ParticleStore, row: number) => new TrailParticle(store, row)],
] as const;

describe.each(KINDS)('the vectors of a %s particle', (_name, make) => {
    it('are its row of the columns, whichever way a value is written', () => {
        const store = new ParticleStore(3);
        const particle = make(store, 1);
        particle.position.set(1, 2, 3);
        store.velocity[4] = 7;
        particle.color.w = 0.5;
        expect([...store.position]).toEqual([0, 0, 0, 1, 2, 3, 0, 0, 0]);
        expect(particle.velocity.y).toBe(7);
        expect(store.color[7]).toBe(0.5);
        expect([...store.size]).toEqual([0, 0, 0, 1, 1, 1, 0, 0, 0]);
        // And those no field holds.
        store.previousPosition[3] = 4;
        store.keepPreviousVelocity();
        store.previousVelocity[5] = 6;
        expect([particle.previousPosition.x, particle.previousVelocity.z]).toEqual([4, 6]);
        expect(particle.previousPosition).toBe(particle.previousPosition);
    });

    it('stay the same objects, and show what the store holds, when it grows or adds a column', () => {
        const store = new ParticleStore(1);
        const particle = make(store, 0);
        const {position, velocity, size, color} = particle;
        position.set(1, 2, 3);
        color.set(1, 2, 3, 4);
        store.ensureCapacity(20);
        store.useSizeSnapshot(true);
        store.useColorSnapshot(true);
        store.keepPreviousVelocity();
        position.x = 5;
        velocity.x = 6;
        size.x = 7;
        color.x = 8;
        expect([store.position[0], store.velocity[0], store.size[0], store.color[0]]).toEqual([5, 6, 7, 8]);
        expect([position.y, color.w]).toEqual([2, 4]);
        expect(particle.position).toBe(position);
    });

    it('follow the particle to another row, and to another store', () => {
        const store = new ParticleStore(2);
        const first = make(store, 0);
        const second = make(store, 1);
        first.position.x = 1;
        second.position.x = 2;
        first.age = 3;
        store.told[0] = 1;
        store.ensureCapacity(3);
        store.swapRows(0, 1);
        first.tradeRows(second);
        expect([first.storeIndex, second.storeIndex]).toEqual([1, 0]);
        expect([first.position.x, second.position.x, first.age]).toEqual([1, 2, 3]);
        expect([...store.told.subarray(0, 2)]).toEqual([0, 1]);
        const other = new ParticleStore(5);
        other.copyRow(store, 1, 4);
        first.moveTo(other, 4);
        first.position.y = 9;
        expect([first.position.x, other.position[13], store.position[4], first.age]).toEqual([1, 9, 0, 3]);
        expect(other.told[4]).toBe(1);
        first.reset();
        expect(other.told[4]).toBe(0);
    });
});

it('a particle turns by an angle or by a quaternion, as it was last given one', () => {
    const store = new ParticleStore(1);
    const particle = new SpriteParticle(store, 0);
    particle.rotation = 2;
    particle.angularVelocity = 3;
    expect([particle.rotation, particle.angularVelocity]).toEqual([2, 3]);
    const turn = new Quaternion(0, 1, 0, 0);
    particle.rotation = turn;
    particle.angularVelocity = turn;
    expect(particle.rotation).not.toBe(turn);
    expect((particle.rotation as unknown as Quaternion).y).toBe(1);
    expect([...store.angularVelocityQuaternion]).toEqual([0, 1, 0, 0]);
    const row = particle.rotation;
    store.ensureCapacity(2);
    expect(particle.rotation).toBe(row);
    expect([...store.rotationQuaternion.subarray(0, 4)]).toEqual([0, 1, 0, 0]);
    particle.rotation = 4;
    (particle as {angularVelocity: unknown}).angularVelocity = undefined;
    expect([particle.rotation, particle.angularVelocity]).toEqual([4, 0]);
});
