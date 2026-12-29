import {NullEngine} from '@babylonjs/core/Engines/nullEngine';
import {Scene} from '@babylonjs/core/scene';
import {currentFormatPath, QuarksFormatError, readFormat, readFormatPart, warnFormat} from 'quarks.core';
import {BatchedRenderer} from '../src/BatchedRenderer';
import {ParticleEmitter} from '../src/ParticleEmitter';
import type {ParticleSystem} from '../src/ParticleSystem';
import {QuarksLoader} from '../src/QuarksLoader';
import {RenderMode} from '../src/VFXBatch';

/** An effect with a group holding a good emitter and one whose second behavior is unknown. */
const effect = () => ({
    object: {
        uuid: 'root',
        type: 'Group',
        children: [
            {uuid: 'a', type: 'ParticleEmitter', ps: {shape: {type: 'point'}}},
            {
                uuid: 'b',
                type: 'ParticleEmitter',
                ps: {
                    shape: {type: 'point'},
                    behaviors: [{type: 'SizeOverLife', size: {type: 'ConstantValue', value: 1}}, {type: 'Bogus'}],
                },
            },
        ],
    },
});

describe('format warnings', () => {
    let engine: NullEngine;
    let scene: Scene;
    let warn: jest.SpyInstance;

    beforeEach(() => {
        engine = new NullEngine();
        scene = new Scene(engine);
        warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        warn.mockRestore();
        scene.dispose();
        engine.dispose();
    });

    it('name the JSON path of the part they are about', () => {
        new QuarksLoader(scene).parse(effect());
        expect(warn).toHaveBeenCalledWith(
            '[quarks] Unknown behavior "Bogus"; it is skipped. (at object.children[1].ps.behaviors[1])'
        );
    });

    it('name the setting of a system and the shape', () => {
        const json = effect();
        json.object.children[0].ps = {shape: {type: 'nope'}, startLife: {type: 'Wobbly'}} as never;
        new QuarksLoader(scene).parse(json);
        const messages = warn.mock.calls.map(([message]) => message as string);
        expect(messages).toContainEqual(expect.stringContaining('(at object.children[0].ps.shape)'));
        expect(messages).toContainEqual(expect.stringContaining('(at object.children[0].ps.startLife)'));
    });

    it('go to onFormatWarning with the path instead of the console', () => {
        const seen: Array<[string, string]> = [];
        new QuarksLoader(scene, {onFormatWarning: (message, path) => seen.push([message, path])}).parse(effect());
        expect(seen).toEqual([['Unknown behavior "Bogus"; it is skipped.', 'object.children[1].ps.behaviors[1]']]);
        expect(warn).not.toHaveBeenCalled();
    });

    it('make a strict load throw, and leave nothing of the effect in the scene', () => {
        const before = {nodes: scene.transformNodes.length, meshes: scene.meshes.length};
        expect(() => new QuarksLoader(scene, {strict: true}).parse(effect())).toThrow(
            new QuarksFormatError('Unknown behavior "Bogus"; it is skipped. (at object.children[1].ps.behaviors[1])')
        );
        expect({nodes: scene.transformNodes.length, meshes: scene.meshes.length}).toEqual(before);
        expect(warn).not.toHaveBeenCalled();
    });

    it('let a strict load of a clean effect through', () => {
        const json = effect();
        json.object.children[1].ps.behaviors!.pop();
        expect(new QuarksLoader(scene, {strict: true}).parse(json).getChildren()).toHaveLength(2);
    });

    it('skip a document list or entry of the wrong kind instead of throwing', () => {
        const seen: Array<[string, string]> = [];
        const root = new QuarksLoader(scene, {onFormatWarning: (message, path) => seen.push([message, path])}).parse({
            images: {},
            materials: [7],
            object: {uuid: 'root', type: 'Group', children: [null, {uuid: 'a', type: 'Group', children: {}}]},
        });
        expect(root.getChildren()).toHaveLength(1);
        expect(seen).toEqual([
            ['This part is not a list; it is skipped.', 'images'],
            ['This entry is not an object; it is skipped.', 'materials[0]'],
            ['A child is not an object; it is skipped.', 'object.children[0]'],
            ['"children" is not a list; the node loads without them.', 'object.children[1].children'],
        ]);
    });

    it('name the system a link it cannot make belongs to', () => {
        const json = effect();
        json.object.children[1].ps.behaviors = [{type: 'EmitSubParticleSystem', subParticleSystem: 'gone'}] as never;
        const seen: string[] = [];
        new QuarksLoader(scene, {onFormatWarning: (_message, path) => seen.push(path)}).parse(json);
        expect(seen).toEqual(['object.children[1].ps']);
    });

    it('list every failure of a strict load on the error', () => {
        const json = effect();
        json.object.children[0].ps = {shape: {type: 'nope'}} as never;
        try {
            new QuarksLoader(scene, {strict: true}).parse(json);
            throw new Error('did not throw');
        } catch (error) {
            expect((error as QuarksFormatError).problems).toEqual([
                expect.stringContaining('(at object.children[0].ps.shape)'),
                expect.stringContaining('(at object.children[1].ps.behaviors[1])'),
            ]);
        }
    });

    it('count the other failures in a strict load', () => {
        const json = effect();
        json.object.children[0].ps = {shape: {type: 'nope'}} as never;
        expect(() => new QuarksLoader(scene, {strict: true}).parse(json)).toThrow('(and 1 more)');
    });

    it('report the links a sub emitter or the format version leaves unread', () => {
        const json = {
            metadata: {quarksFormat: 99},
            object: {
                uuid: 'e',
                type: 'ParticleEmitter',
                ps: {shape: {type: 'point'}, behaviors: [{type: 'EmitSubParticleSystem', subParticleSystem: 'gone'}]},
            },
        };
        const seen: string[] = [];
        new QuarksLoader(scene, {onFormatWarning: (message) => seen.push(message)}).parse(json);
        expect(seen).toEqual([expect.stringContaining('format 99'), expect.stringContaining('targeting "gone"')]);
    });
});

describe('a missing number or part in an effect file', () => {
    const bezier = {p0: 1, p1: 1, p2: 1, p3: 1};
    const curve = {type: 'PiecewiseBezier', functions: [{function: bezier, start: 0}]};
    /** `curve` with its point p1 gone. */
    const broken = {type: 'PiecewiseBezier', functions: [{function: {p0: 1, p2: 1, p3: 1}, start: 0}]};
    const constant = {type: 'ConstantValue', value: 1};
    const document = (ps: object) => ({
        object: {uuid: 'root', type: 'Group', children: [{uuid: 'a', type: 'ParticleEmitter', ps}]},
    });

    let engine: NullEngine;
    let scene: Scene;

    beforeEach(() => {
        engine = new NullEngine();
        scene = new Scene(engine);
    });

    afterEach(() => {
        scene.dispose();
        engine.dispose();
    });

    /** The path below `ps` and message of each warning loading a system with `ps` gives. */
    const warnings = (ps: object): Array<[string, string]> => {
        const seen: Array<[string, string]> = [];
        new QuarksLoader(scene, {
            onFormatWarning: (message, path) => seen.push([path.replace('object.children[0].ps.', ''), message]),
        }).parse(document(ps));
        return seen;
    };

    it.each([
        ['a setting', {startSpeed: {type: 'ConstantValue'}}, 'startSpeed.value'],
        ['a curve of a setting', {startSize: broken}, 'startSize.functions[0].function.p1'],
        [
            'a burst',
            {
                emissionBursts: [
                    {time: 0, count: constant},
                    {time: 1, count: {type: 'IntervalValue', a: 1}},
                ],
            },
            'emissionBursts[1].count.b',
        ],
        [
            'a burst without its count',
            {emissionBursts: [{time: 0, count: 5}, {time: 1}]},
            'emissionBursts[1].count',
            'Missing value generator; using 0.',
        ],
        [
            'a size per axis',
            {startSize: {type: 'Vector3Function', y: constant, z: constant}},
            'startSize.x',
            'Missing value generator; using 0.',
        ],
        ["a shape's speed", {shape: {type: 'circle', speed: {type: 'ConstantValue'}}}, 'shape.speed.value'],
        [
            'a behavior',
            {behaviors: [{type: 'SizeOverLife', size: broken}]},
            'behaviors[0].size.functions[0].function.p1',
        ],
        [
            'a curve within a behavior',
            {
                behaviors: [
                    {type: 'SpeedOverLife', speed: curve},
                    {
                        type: 'ForceOverLife',
                        x: constant,
                        y: curve,
                        z: {type: 'RandomBetweenCurves', curve1: curve, curve2: broken},
                    },
                ],
            },
            'behaviors[1].z.curve2.functions[0].function.p1',
        ],
        [
            "a trail's length",
            {renderMode: RenderMode.Trail, rendererEmitterSettings: {startLength: {type: 'ConstantValue'}}},
            'rendererEmitterSettings.startLength.value',
        ],
        [
            'an alpha key',
            {
                startColor: {
                    type: 'Gradient',
                    color: {type: 'CLinearFunction', subType: 'Color', keys: [{value: {r: 1, g: 1, b: 1}, pos: 0}]},
                    alpha: {type: 'CLinearFunction', subType: 'Number', keys: [{value: 1, pos: 0}, {pos: 1}]},
                },
            },
            'startColor.alpha.keys[1].value',
        ],
    ])('in %s is named by its own path', (_name, ps, path, message = 'Missing number; using 0.') => {
        expect(warnings({shape: {type: 'point'}, ...ps})).toEqual([[path, message]]);
    });

    it('costs only the part it is in', () => {
        const color = {r: 0, g: 0, b: 0, a: 1};
        expect(
            warnings({
                shape: {type: 'point'},
                startSize: {type: 'PiecewiseBezier'},
                startColor: {type: 'RandomColor', a: color},
                emissionBursts: [null, {time: 1, count: constant}],
                behaviors: [{type: 'Rotation3DOverLife', angularVelocity: {type: 'AxisAngle', angle: constant}}],
            })
        ).toEqual([
            ['startSize.functions', 'Missing list of curve pieces; using 0.'],
            ['startColor.b', 'Missing colour; using white.'],
            ['emissionBursts[0]', 'This burst is not an object; it is skipped.'],
            ['behaviors[0].angularVelocity.axis', 'Missing vector; using 0.'],
        ]);
        const system = (scene.transformNodes.find((node) => node instanceof ParticleEmitter) as ParticleEmitter).system;
        expect((system as ParticleSystem).emissionBursts.map((burst) => burst.time)).toEqual([1]);
    });

    it('are all on the error of a strict load', () => {
        const ps = {
            shape: {type: 'point'},
            startLife: {type: 'ConstantValue', value: null},
            behaviors: [{type: 'SizeOverLife', size: broken}],
        };
        try {
            new QuarksLoader(scene, {strict: true}).parse(document(ps));
            throw new Error('did not throw');
        } catch (error) {
            expect((error as QuarksFormatError).problems).toEqual([
                'null is not a number; using 0. (at object.children[0].ps.startLife.value)',
                'Missing number; using 0. (at object.children[0].ps.behaviors[0].size.functions[0].function.p1)',
            ]);
        }
    });

    it('leave particles that can be updated and drawn', () => {
        const root = new QuarksLoader(scene, {onFormatWarning: () => {}}).parse(
            document({
                shape: {type: 'point'},
                startRotation: {type: 'ConstantValue'},
                startSpeed: {type: 'IntervalValue', a: 1},
                emissionOverTime: {type: 'ConstantValue', value: 60},
                behaviors: [{type: 'SizeOverLife', size: broken}],
            })
        );
        const renderer = new BatchedRenderer('renderer', scene);
        const system = (root.getChildren()[0] as ParticleEmitter).system as ParticleSystem;
        renderer.addSystem(system);
        for (let i = 0; i < 10; i++) renderer.update(1 / 60);
        expect(system.particleNum).toBeGreaterThan(0);
        for (const {position, size, rotation} of system.particles.slice(0, system.particleNum)) {
            expect([position.x, position.y, position.z, size.x, rotation].every(Number.isFinite)).toBe(true);
        }
        renderer.dispose();
    });
});

describe('readFormat', () => {
    it('restores the options and path of the read around it', () => {
        const outer: string[] = [];
        const inner: string[] = [];
        readFormat({onWarning: (_m, path) => outer.push(path)}, () =>
            readFormatPart('a', () => {
                readFormat({onWarning: (_m, path) => inner.push(path)}, () =>
                    readFormatPart('[0]', () => warnFormat('x'))
                );
                expect(currentFormatPath()).toBe('a');
                warnFormat('y');
            })
        );
        expect(inner).toEqual(['[0]']);
        expect(outer).toEqual(['a']);
        expect(currentFormatPath()).toBe('');
    });

    it('throws in a strict read, with the path', () => {
        expect(() => readFormat({strict: true}, () => readFormatPart('ps', () => warnFormat('bad')))).toThrow(
            new QuarksFormatError('bad (at ps)')
        );
    });
});
