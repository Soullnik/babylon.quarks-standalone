import type {Particle} from '../Particle';

/**
 * Sets a particle's size to its start size times `x`, `y` and `z`, read off a size curve. Where the
 * curve is below 0 the particle has no size, rather than one that turns it inside out; a start size
 * below 0 is one mirrored on purpose, and stays so.
 * @internal
 */
export function scaleStartSize({size, startSize}: Particle, x: number, y: number, z: number): void {
    size.x = startSize.x * Math.max(x, 0);
    size.y = startSize.y * Math.max(y, 0);
    size.z = startSize.z * Math.max(z, 0);
}

/**
 * Multiplies a particle's colour, read off a gradient, by its start colour. A channel below 0 is 0:
 * there is no such light, and it would darken what is behind the particle on an HDR target.
 * @internal
 */
export function tintByStartColor({color, startColor}: Particle): void {
    color.x = Math.max(color.x * startColor.x, 0);
    color.y = Math.max(color.y * startColor.y, 0);
    color.z = Math.max(color.z * startColor.z, 0);
    color.w = Math.max(color.w * startColor.w, 0);
}
