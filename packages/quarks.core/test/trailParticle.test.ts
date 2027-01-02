import {TrailParticle} from '../src';

describe('TrailParticle', () => {
    /** A trail of three samples with room for `capacity`, a part of its oldest segment cut off. */
    function cutTrail(capacity: number): TrailParticle {
        const trail = new TrailParticle();
        trail.ensureHistoryCapacity(capacity);
        for (let i = 0; i < 3; i++) {
            trail.position.set(i, 0, 0);
            trail.record();
        }
        trail._tailCut = 0.5;
        return trail;
    }

    it('keeps the cut at its tail while it records on', () => {
        const trail = cutTrail(4);
        trail.record(true);
        trail.record();
        expect(trail._tailCut).toBe(0.5);
    });

    it.each<[string, (trail: TrailParticle) => void]>([
        ['its oldest sample is dropped', (trail) => trail.dropOldest()],
        ['a full history records over it', (trail) => trail.record()],
        ['its history is emptied', (trail) => trail.resetHistory()],
        ['it is given another capacity', (trail) => trail.ensureHistoryCapacity(8)],
        ['it is born again', (trail) => trail.reset()],
    ])('has a whole segment at its tail again once %s', (_when, act) => {
        const trail = cutTrail(3);
        act(trail);
        expect(trail._tailCut).toBe(0);
    });
});
