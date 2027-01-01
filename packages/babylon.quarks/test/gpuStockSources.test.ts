import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Scene} from '@babylonjs/core/scene';
import {createHash} from 'node:crypto';
import {ParticleSystem, ParticleSystemParameters} from '../src/ParticleSystem';
import {programOf} from './gpuTestUtils';

// The cases import the library by its name, which is the last build of it.
jest.mock('babylon.quarks', () => jest.requireActual<object>('../src/index'));

/** As in examples/src/gpuParityCases.ts, which the types of this package do not reach. */
interface ParityCase {
    name: string;
    parameters(scene: Scene): Partial<ParticleSystemParameters>;
}

const {PARITY_CASES} = jest.requireActual<{PARITY_CASES: ParityCase[]}>('../../../examples/src/gpuParityCases');

/**
 * Kernels without custom code pay nothing for it: their sources stay what they are, byte for byte.
 * A change that is meant to alter them is accepted with `npx jest test/gpuStockSources.test.ts -u`,
 * whose diff then says which of them it did alter.
 */
it('keeps the kernels of every parity case without custom code', () => {
    const scene = new Scene(new NullEngine());
    const hashes: Record<string, string> = {};
    for (const {name, parameters} of PARITY_CASES) {
        const system = new ParticleSystem({scene, texture: null, ...parameters(scene)} as ParticleSystemParameters);
        const {builder, emitSource, updateSource} = programOf(system);
        expect({name, unsupported: builder.unsupported}).toEqual({name, unsupported: []});
        const source = emitSource + updateSource;
        // What every custom code in a kernel begins with.
        if (!/\balias c0Text\b/.test(source)) {
            expect(hashes).not.toHaveProperty([name]);
            hashes[name] = createHash('sha256').update(source).digest('hex').slice(0, 16);
        }
        system.dispose();
    }
    expect(Object.keys(hashes).length).toBeGreaterThan(300);
    expect(hashes).toMatchSnapshot();
});
