"""Draws the textures of the Dark Spells demo (examples/public/textures/spells).

Everything is computed here, nothing is taken from a picture: the explosion and the
smoke are volumes of 3D noise, lit and glowing, marched through into flipbooks; the fire, decals,
ice and bolts are drawn from noise and distance fields. The ground is not from here: see License.txt next
to the textures. Needs numpy, scipy and Pillow.

    python tools/spell-textures/make.py [name ...]
"""

import os
import sys

import numpy as np
from PIL import Image
from scipy import ndimage as ni

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "../../examples/public/textures/spells")


# --- noise -----------------------------------------------------------------------------------


def value_noise(n, cells, rng):
    """Smooth noise in 0..1 on an n by n tile, `cells` lattice cells across, seamless."""
    g = rng.random((cells, cells))
    c = np.arange(n) * cells / n
    y, x = np.meshgrid(c, c, indexing="ij")
    return ni.map_coordinates(g, [y, x], order=3, mode="grid-wrap")


def fbm(n, cells, octaves, seed, gain=0.5):
    rng = np.random.default_rng(seed)
    total, amp, norm = np.zeros((n, n)), 1.0, 0.0
    for _ in range(octaves):
        total += amp * value_noise(n, min(cells, n), rng)
        norm += amp
        cells *= 2
        amp *= gain
    total /= norm
    return (total - total.min()) / (total.max() - total.min())


def worley(n, points, seed, k=2):
    """The k nearest-point distances of a seamless cell pattern, in cells."""
    from scipy.spatial import cKDTree

    rng = np.random.default_rng(seed)
    p = rng.random((points, 2))
    tree = cKDTree(p, boxsize=1)
    c = (np.arange(n) + 0.5) / n
    y, x = np.meshgrid(c, c, indexing="ij")
    d, _ = tree.query(np.stack([y, x], -1).reshape(-1, 2), k=k)
    return (d * np.sqrt(points)).reshape(n, n, k)


def smooth(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def warp(img, amount, seed, cells=4, mode="grid-wrap"):
    n = img.shape[0]
    y, x = np.mgrid[0:n, 0:n].astype(float)
    dy = (fbm(n, cells, 4, seed) - 0.5) * amount * n
    dx = (fbm(n, cells, 4, seed + 1) - 0.5) * amount * n
    return ni.map_coordinates(img, [y + dy, x + dx], order=1, mode=mode)


def polar(n):
    c = (np.arange(n) + 0.5) / n * 2 - 1
    y, x = np.meshgrid(c, c, indexing="ij")
    return np.hypot(x, y), np.arctan2(y, x)


def ramp(t, stops):
    t = np.clip(t, 0, 1)
    xs = [s[0] for s in stops]
    return np.stack([np.interp(t, xs, [s[1][i] for s in stops]) for i in range(3)], -1)


def save(name, rgb, alpha=None):
    if rgb.ndim == 2:
        rgb = np.repeat(rgb[..., None], 3, -1)
    data = rgb if alpha is None else np.concatenate([rgb, alpha[..., None]], -1)
    img = Image.fromarray((np.clip(data, 0, 1) * 255 + 0.5).astype(np.uint8))
    path = os.path.join(OUT, name + ".webp")
    img.save(path, quality=88, method=6, exact=True)
    print(f"{name}: {img.size[0]}x{img.size[1]}, {os.path.getsize(path) // 1024} kB")


def sheet(frames, cols):
    rows = len(frames) // cols
    return np.concatenate([np.concatenate(frames[r * cols : (r + 1) * cols], 1) for r in range(rows)], 0)


def frame_window(n, start=0.8):
    r, _ = polar(n)
    return 1 - smooth(start, 0.99, r)


def shrink(a, size):
    k = a.shape[0] // size
    return a.reshape(size, k, size, k, *a.shape[2:]).mean((1, 3))


# --- fire and smoke --------------------------------------------------------------------------


def volume_noise(n, cells, octaves, seed, billow=False):
    """Seamless 3D noise in 0..1; `billow` folds each octave, which gives round lumps and creases."""
    rng = np.random.default_rng(seed)
    total, amp, norm = np.zeros((n, n, n), np.float32), 1.0, 0.0
    c = np.arange(n, dtype=np.float32) / n
    for _ in range(octaves):
        g = ni.spline_filter(rng.random((cells,) * 3).astype(np.float32), order=3, mode="grid-wrap")
        at = np.meshgrid(c * cells, c * cells, c * cells, indexing="ij")
        v = ni.map_coordinates(g, at, order=3, mode="grid-wrap", prefilter=False)
        if billow:
            v = np.abs(v * 2 - 1)
        total += amp * v
        norm += amp
        cells *= 2
        amp *= 0.5
    low, high = np.percentile(total, [0.5, 99.5])
    return np.clip((total - low) / (high - low), 0, 1).astype(np.float32)


class Volume:
    """A box looked at along its depth: y down the picture, x across, z away from the eye."""

    def __init__(self, size, depth):
        self.size = size
        c = ((np.arange(size) + 0.5) / size * 2 - 1).astype(np.float32)
        d = ((np.arange(depth) + 0.5) / depth * 2 - 1).astype(np.float32)
        self.y, self.x, self.z = np.meshgrid(c, c, d, indexing="ij")
        self.dz = 2 / depth

    def noise(self, tile, scale, offset, y=None, x=None, z=None):
        n = tile.shape[0]
        at = [
            ((self.y if y is None else y) * scale + offset[0]) * n,
            ((self.x if x is None else x) * scale + offset[1]) * n,
            ((self.z if z is None else z) * scale + offset[2]) * n,
        ]
        return ni.map_coordinates(tile, at, order=1, mode="grid-wrap")

    def render(self, density, thick, heat, albedo, ambient=0.16, shadow=5.0):
        """Colour (straight, not premultiplied) and alpha of a lit, glowing volume."""
        step = 2 / self.size
        above = np.cumsum(density, 0) * step
        left = np.cumsum(density, 1) * step
        front = np.cumsum(density, 2) * self.dz
        light = np.exp(-shadow * (above * 0.6 + left * 0.25 + front * 0.3))
        through = np.exp(-thick * (np.cumsum(density, 2) - density) * self.dz)
        here = through * (1 - np.exp(-thick * density * self.dz))
        alpha = here.sum(2)
        rgb = ((ambient + (1 - ambient) * light) * here).sum(2)[..., None] * np.asarray(albedo)
        if heat is not None:
            glow = smooth(0.06, 0.4, heat)
            rgb = ((ambient + (1 - ambient) * light) * (1 - glow) * here).sum(2)[..., None] * np.asarray(albedo)
            rgb = rgb + (ramp(heat, FIRE) * (glow * here)[..., None]).sum(2)
        return np.clip(rgb / np.maximum(alpha, 1e-3)[..., None], 0, 1), alpha


FIRE = [
    (0.0, (0.02, 0.006, 0.004)),
    (0.16, (0.22, 0.02, 0.004)),
    (0.34, (0.78, 0.13, 0.01)),
    (0.55, (1.0, 0.42, 0.05)),
    (0.78, (1.0, 0.78, 0.28)),
    (1.0, (1.0, 0.97, 0.82)),
]


def explosion():
    """A fireball bursting, curling over and burning out into soot, 36 frames."""
    size, cols, count = 170, 6, 36
    v = Volume(size, 84)
    lumps = volume_noise(96, 4, 4, 11, billow=True)
    fine = volume_noise(96, 5, 4, 12)
    frames = []
    for i in range(count):
        t = i / (count - 1)
        grow = 1 - np.exp(-6.5 * t)
        y = v.y + 0.13 * t
        r = np.sqrt(y**2 * (1 + 0.2 * t) + v.x**2 + v.z**2)
        # The noise is carried out with the gas, so lumps swell as the ball does.
        s = 0.62 / (0.34 + 0.72 * grow)
        a = v.noise(lumps, s * 0.62, (0.2 + 0.1 * t, 0.7, 0.1 + 0.16 * t), y=y)
        b = v.noise(fine, s * 1.1, (0.4 + 0.22 * t, 0.1, 0.5 - 0.12 * t), y=y)
        reach = 0.2 + 0.52 * grow
        surface = reach + (0.62 - a) * 0.42 * (0.35 + 0.75 * grow) + (b - 0.5) * 0.2 - r
        eaten = smooth(0.3, 1.0, t) * 0.95
        density = smooth(0.0, 0.1, surface) * smooth(eaten - 0.24, eaten + 0.14, b * 0.65 + (1 - a) * 0.35 + 0.16 * (1 - t))
        heat = 1.42 - 2.3 * t**0.62 + (0.5 - a) * (0.35 + 1.25 * t) + 0.42 * smooth(0, 0.42, surface) + (b - 0.5) * 0.45
        rgb, alpha = v.render(density, 17 - 9 * t, np.clip(heat, 0, 1), (0.3, 0.26, 0.24), ambient=0.12)
        alpha = alpha * frame_window(size, 0.86) * (1 - smooth(0.7, 1.0, t))
        frames.append(np.concatenate([rgb, alpha[..., None]], -1))
    s = sheet(frames, cols)
    save("explosion", s[..., :3], s[..., 3])


def stretched(w, h, cells_x, cells_y, octaves, seed, gain=0.55):
    """Seamless noise in 0..1, w by h, its cells of any shape: tall ones make strands."""
    rng = np.random.default_rng(seed)
    total, amp = np.zeros((h, w)), 1.0
    for o in range(octaves):
        g = rng.random((cells_y << o, cells_x << o))
        y, x = np.meshgrid(np.arange(h) * g.shape[0] / h, np.arange(w) * g.shape[1] / w, indexing="ij")
        total += amp * ni.map_coordinates(g, [y, x], order=3, mode="grid-wrap")
        amp *= gain
    return (total - total.min()) / (total.max() - total.min())


def fire():
    """A sheet of fire without an end, seamless both ways, to be run upwards through a still shape."""
    n = 512
    body = stretched(n, n, 5, 3, 4, 71, 0.42)
    # Folded noise: bright ridges that fork and join, as sheets of flame seen edge on.
    folds = 1 - np.abs(stretched(n, n, 6, 3, 3, 72, 0.4) * 2 - 1)
    y, x = np.mgrid[0:n, 0:n].astype(float)
    push = (stretched(n, n, 4, 4, 3, 73) - 0.5) * 70
    v = ni.map_coordinates(0.8 * body + 0.35 * folds**2, [y, x + push], order=1, mode="grid-wrap")
    # Soft all over: fire is lit gas, it has no edges.
    v = ni.gaussian_filter(v, 2.5, mode="wrap")
    lo, hi = np.percentile(v, [2, 99])
    save("fire", np.ones((n, n)), 0.22 + 0.78 * np.clip((v - lo) / (hi - lo), 0, 1))


def hearth():
    """Where a sheet of fire burns: a clump of tongues, whole low down, torn into points at the top."""
    w, h = 512, 512
    u = (np.arange(w) + 0.5) / w
    up = 1 - (np.arange(h)[:, None] + 0.5) / h
    rng = np.random.default_rng(77)
    v = np.zeros((h, w))
    for k in range(6):
        middle = 0.5 + 0.3 * (k / 2.5 - 1) + rng.uniform(-0.03, 0.03)
        tall = (0.94 - 1.5 * abs(middle - 0.5)) * rng.uniform(0.72, 1)
        wide = rng.uniform(0.15, 0.22)
        t = np.clip(up / tall, 0, 1)
        lean = middle + rng.uniform(-0.07, 0.07) * t**1.6
        # A flame's outline: rounded low, drawn out to a point.
        half = wide * np.sqrt(np.clip(t / 0.16, 0, 1)) * (1 - t) ** 0.6 + 1e-4
        side = np.clip(1 - np.abs(u - lean) / half, 0, 1)
        v = np.maximum(v, smooth(0, 1, side) * (1 - 0.55 * t))
    v = ni.gaussian_filter(v, (11, 7)) * smooth(0, 0.26, up) * smooth(0, 0.1, u) * smooth(0, 0.1, 1 - u)
    save("hearth", v / v.max())


def embers():
    """Where the ground itself burns: a ragged patch, hottest in the middle."""
    n = 512
    r, _ = polar(n)
    edge = 0.72 + 0.5 * (fbm(n, 5, 5, 78) - 0.5)
    save("embers", (1 - smooth(edge - 0.42, edge, r)) * smooth(1, 0.9, r) * 0.95)


def smoke():
    """A billow that rolls open and wears away, lit from above, greyscale, 25 frames."""
    size, cols, count = 160, 5, 25
    v = Volume(size, 72)
    lumps = volume_noise(96, 3, 5, 31, billow=True)
    fine = volume_noise(96, 4, 4, 32)
    frames = []
    for i in range(count):
        t = i / (count - 1)
        r = np.sqrt((v.y * 1.08) ** 2 + v.x**2 + v.z**2)
        a = v.noise(lumps, 0.42 - 0.08 * t, (0.3 + 0.16 * t, 0.4, 0.2 + 0.2 * t))
        b = v.noise(fine, 0.6 - 0.1 * t, (0.1 + 0.2 * t, 0.9, 0.3))
        surface = 0.5 + 0.14 * t + (0.6 - a) * 0.5 + (b - 0.5) * 0.3 - r
        eaten = 0.75 * t - 0.12
        density = smooth(0.0, 0.3, surface) * smooth(eaten - 0.2, eaten + 0.3, b * 0.6 + (1 - a) * 0.4)
        rgb, alpha = v.render(density, 6.5 - 3 * t, None, (1, 1, 1), ambient=0.3, shadow=3.2)
        frames.append(np.concatenate([rgb, (alpha * frame_window(size, 0.8))[..., None]], -1))
    s = sheet(frames, cols)
    save("smoke", s[..., :3], s[..., 3])


# --- ground ----------------------------------------------------------------------------------


def slope(height, strength):
    gy = (np.roll(height, -1, 0) - np.roll(height, 1, 0)) * strength
    gx = (np.roll(height, -1, 1) - np.roll(height, 1, 1)) * strength
    length = np.sqrt(gx * gx + gy * gy + 1)
    return -gx / length, -gy / length, 1 / length


def spread():
    """What an erosion opens from the middle out, ragged: white in the middle, black at the rim."""
    n = 512
    r, a = polar(n)
    ragged = (fbm(n, 6, 6, 21) - 0.5) * 0.34 + (warp(fbm(n, 14, 4, 22), 0.1, 23) - 0.5) * 0.16
    save("spread", np.clip(1 - (r + ragged * smooth(0.05, 0.4, r)), 0.0, 1))


def branches(n, seed, arms, reach, width, wander, split, start=0.0):
    """Roots or cracks growing out from the middle: how near each pixel is to one, 0..1, and its age."""
    rng = np.random.default_rng(seed)
    near = np.zeros((n, n))
    age = np.zeros((n, n))
    todo = []
    for i in range(arms):
        a = (i + rng.uniform(-0.3, 0.3)) / arms * 2 * np.pi
        todo.append((np.cos(a) * start, np.sin(a) * start, a, width * rng.uniform(0.75, 1.2), reach * rng.uniform(0.72, 1.05)))
    step = 1.6 / n
    while todo:
        x, y, a, w, left = todo.pop()
        whole = left
        home = a
        while left > 0 and w > 0.0016:
            a += rng.normal(0, wander) + (home - a) * 0.03
            x += np.cos(a) * step
            y += np.sin(a) * step
            left -= step
            thin = w * (0.25 + 0.75 * left / whole)
            px, py = (x * 0.5 + 0.5) * n, (y * 0.5 + 0.5) * n
            k = int(thin * n * 0.5 * 3) + 2
            x0, x1, y0, y1 = int(px) - k, int(px) + k + 1, int(py) - k, int(py) + k + 1
            if x0 < 0 or y0 < 0 or x1 >= n or y1 >= n:
                break
            gy, gx = np.mgrid[y0:y1, x0:x1]
            d = np.hypot(gx - px, gy - py) / (thin * n * 0.5)
            v = np.clip(1.5 - d, 0, 1.0)
            near[y0:y1, x0:x1] = np.maximum(near[y0:y1, x0:x1], v)
            age[y0:y1, x0:x1] = np.maximum(age[y0:y1, x0:x1], np.exp(-d * d * 0.35) * thin / width)
            if rng.random() < split * step:
                side = rng.choice([-1, 1])
                todo.append((x, y, a + side * rng.uniform(0.45, 1.0), thin * rng.uniform(0.5, 0.75), left * rng.uniform(0.45, 0.8)))
    return near, age


def lava():
    """The cracks a meteor leaves: heat in red (for a ramp), coverage in alpha."""
    n = 1024
    near, wide = branches(n, 5, 11, 0.86, 0.034, 0.16, 7.5)
    r, _ = polar(n)
    w = worley(n, 130, 41)
    web = 1 - smooth(0.0, 0.13, warp(w[..., 1] - w[..., 0], 0.05, 42, 7))
    web *= 1 - smooth(0.16, 0.6, r + (fbm(n, 5, 4, 43) - 0.5) * 0.4)
    near = np.maximum(warp(near, 0.02, 44, 12), web)
    halo = ni.gaussian_filter(near, 13)
    core = 1 - smooth(0.0, 0.34, r + (fbm(n, 7, 5, 45) - 0.5) * 0.2)
    grain = 0.72 + 0.5 * (fbm(n, 24, 4, 46) - 0.3)
    heat = np.clip(near * (0.86 - 0.42 * r) * grain + halo * 0.3 + core * 0.16 * grain, 0, 1)
    fade = 1 - smooth(0.78, 0.97, r)
    save("lava", np.clip(heat, 0, 1), np.clip(near * 1.0 + halo * 1.1 + core * 0.6, 0, 1) * fade)


def scorch():
    """Burnt, broken ground: dark, lit a little at the edges of its plates."""
    n = 512
    r, a = polar(n)
    rays = fbm(n, 5, 6, 71)
    edge = r + (rays - 0.5) * 0.55
    alpha = (1 - smooth(0.42, 0.9, edge)) * (1 - smooth(0.85, 0.98, r))
    w = worley(n, 60, 72)
    plates = warp(w[..., 1] - w[..., 0], 0.06, 73, 6)
    tone = 0.05 + 0.1 * smooth(0.02, 0.2, plates) * fbm(n, 9, 5, 74)
    save("scorch", np.stack([tone * 1.12, tone, tone * 0.92], -1), alpha * 0.94)


def rock():
    """A meteor's skin, seamless: heat in red, glowing between plates of crust."""
    n = 512
    w = worley(n, 34, 91)
    plates = warp(w[..., 1] - w[..., 0], 0.09, 92, 5)
    seam = 1 - smooth(0.02, 0.24, plates)
    small = worley(n, 210, 93)
    seam = np.maximum(seam, 0.62 * (1 - smooth(0.0, 0.16, warp(small[..., 1] - small[..., 0], 0.05, 94, 8))))
    crust = 0.1 + 0.2 * fbm(n, 12, 5, 95)
    save("rock", np.clip(np.maximum(seam * (0.75 + 0.5 * fbm(n, 5, 4, 96)), crust) + ni.gaussian_filter(seam, 9, mode="wrap") * 0.25, 0, 1))


# --- ice -------------------------------------------------------------------------------------


def frost():
    """Frost on the ground: feathers growing out over a pale, broken rime."""
    n = 1024
    rng = np.random.default_rng(8)
    img = np.zeros((n, n))
    for i in range(30):
        a = (i + rng.uniform(-0.35, 0.35)) / 30 * 2 * np.pi
        length = rng.uniform(0.5, 0.95)
        t = np.arange(0.06, length, 0.8 / n)
        bend = rng.normal(0, 0.25)
        for sx, sy, aa, ln, w0 in [(0, 0, a, length, 0.008)]:
            for s in t:
                ang = aa + bend * s
                px, py = np.cos(ang) * s, np.sin(ang) * s
                w = w0 * (1.1 - s / ln)
                stamp(img, px, py, w)
                if rng.random() < 0.055:
                    for side in (-1, 1):
                        b = ang + side * 0.95
                        for q in np.arange(0, (0.03 + 0.2 * s) * (1 - s / ln) * rng.uniform(0.6, 1.4), 0.9 / n):
                            stamp(img, px + np.cos(b) * q, py + np.sin(b) * q, w * 0.55)
    r, _ = polar(n)
    rime = np.maximum(smooth(0.35, 0.8, fbm(n, 6, 7, 101)), 1 - smooth(0.05, 0.4, r)) * (1 - smooth(0.25, 0.85, r + (fbm(n, 4, 5, 102) - 0.5) * 0.4))
    w = worley(n, 320, 103)
    plates = 1 - smooth(0.0, 0.1, w[..., 1] - w[..., 0])
    alpha = np.clip(img * 0.85 + rime * 0.42 + plates * rime * 0.4, 0, 1) * (1 - smooth(0.86, 0.98, r))
    value = np.clip(0.62 + img * 0.38 + plates * 0.2 - 0.12 * (1 - rime), 0, 1)
    save("frost", np.stack([value * 0.84, value * 0.95, value], -1), alpha)


def stamp(img, x, y, w):
    n = img.shape[0]
    px, py, k = (x * 0.5 + 0.5) * n, (y * 0.5 + 0.5) * n, int(w * n) + 2
    x0, y0 = int(px) - k, int(py) - k
    if x0 < 0 or y0 < 0 or x0 + 2 * k + 1 >= n or y0 + 2 * k + 1 >= n:
        return
    gy, gx = np.mgrid[y0 : y0 + 2 * k + 1, x0 : x0 + 2 * k + 1]
    v = np.clip(1.4 - np.hypot(gx - px, gy - py) / max(w * n * 0.5, 0.7), 0, 1)
    part = img[y0 : y0 + 2 * k + 1, x0 : x0 + 2 * k + 1]
    np.maximum(part, v, out=part)


def ice():
    """The inside of ice, seamless: cracks and planes catching light, for blades and the dome."""
    n = 512
    a = worley(n, 40, 111)
    b = worley(n, 170, 112)
    planes = warp(a[..., 0], 0.03, 113) * 0.5
    lines = 1 - smooth(0.0, 0.07, a[..., 1] - a[..., 0])
    hair = 1 - smooth(0.0, 0.06, warp(b[..., 1] - b[..., 0], 0.03, 114, 8))
    cloud = fbm(n, 5, 6, 115)
    v = np.clip(0.3 + planes * 0.35 + lines * 0.55 + hair * 0.25 * cloud + (cloud - 0.5) * 0.5, 0, 1)
    save("ice", v, np.clip(0.25 + v * 0.8, 0, 1))


# --- blood -----------------------------------------------------------------------------------


def blood():
    """A pool with roots of clotted blood standing in it, wet: shading in RGB, coverage in alpha."""
    n = 1024
    r, a = polar(n)
    rim = r + (fbm(n, 6, 6, 121) - 0.5) * 0.24 + (fbm(n, 20, 4, 122) - 0.5) * 0.07
    pool = 1 - smooth(0.74, 0.79, rim)
    roots, thick = branches(n, 19, 13, 0.82, 0.05, 0.13, 6.0, 0.03)
    roots = warp(roots, 0.012, 123, 14)
    height = ni.gaussian_filter(roots, 2.2) * 0.85 + ni.gaussian_filter(roots, 7) * 0.7
    height += fbm(n, 9, 6, 124) * 0.32 + smooth(0.62, 0.77, rim) * 0.34 * pool
    nx, ny, nz = slope(height, 17)
    light = np.array([-0.45, -0.62, 0.64])
    diffuse = np.clip(nx * light[0] + ny * light[1] + nz * light[2], 0, 1)
    half = np.array([-0.26, -0.36, 0.9])
    gloss = np.clip(nx * half[0] + ny * half[1] + nz * half[2], 0, 1) ** 42
    edge = smooth(0.55, 0.77, rim) * pool
    body = 0.16 + 0.42 * diffuse + 0.55 * edge - 0.3 * np.clip(ni.gaussian_filter(roots, 1.5), 0, 1)
    body = np.clip(body, 0.02, 1)
    rgb = body[..., None] * np.array([0.82, 0.035, 0.03]) + (gloss * (0.25 + 0.5 * edge))[..., None] * np.array([1, 0.62, 0.55])
    drops = np.zeros((n, n))
    rng = np.random.default_rng(125)
    for _ in range(150):
        ang, rad, s = rng.random() * 6.283, rng.uniform(0.76, 0.95), rng.uniform(0.003, 0.011)
        stamp(drops, np.cos(ang) * rad, np.sin(ang) * rad, s * 2)
    alpha = np.maximum(pool * 0.97, drops * 0.9) * (1 - smooth(0.93, 0.99, r))
    rgb = rgb + (drops * (1 - pool))[..., None] * np.array([0.4, 0.015, 0.012])
    save("blood", rgb, alpha)


def splash():
    """Four splashes thrown up from the bottom edge: jets that thin out, neck and break into drops."""
    size, big = 256, 512
    frames = []
    for take in range(4):
        rng = np.random.default_rng(140 + take)
        field = np.zeros((big, big))

        def blob(x, y, r):
            k = int(r * big * 1.6) + 2
            px, py = int((x * 0.5 + 0.5) * big), int((1 - y) * big)
            x0, x1, y0, y1 = max(px - k, 0), min(px + k, big), max(py - k, 0), min(py + k, big)
            if x0 >= x1 or y0 >= y1:
                return
            gy, gx = np.mgrid[y0:y1, x0:x1]
            d = np.hypot(gx - px, gy - py) / (r * big)
            field[y0:y1, x0:x1] += np.clip(1 - (d / 1.6) ** 2, 0, 1) ** 2

        for _ in range(26):
            lean = rng.normal(0, 0.42)
            high = rng.uniform(0.35, 0.92) * (1 - 0.35 * min(abs(lean), 1))
            root, width = rng.normal(0, 0.09), rng.uniform(0.009, 0.021)
            breaks, beads = rng.uniform(0.4, 0.75), rng.uniform(14, 30)
            for t in np.linspace(0, 1, 150):
                x = root + lean * t * 0.95
                y = 0.05 + high * (1.75 * t - 0.8 * t * t)
                neck = 1 + smooth(breaks - 0.25, 1, t) * 0.95 * np.sin(t * beads + take)
                if t > breaks and neck < 0.75:
                    continue
                blob(x, y, width * (1.5 - 1.0 * t) * max(neck, 0.3) * 0.62)
        for _ in range(60):
            a, far = rng.normal(0, 0.62), rng.uniform(0.3, 0.92)
            blob(np.sin(a) * far, 0.05 + np.cos(a) * far * 0.95, rng.uniform(0.002, 0.009) * (1.3 - far * 0.6))
        for _ in range(30):
            blob(rng.normal(0, 0.16), rng.uniform(0.02, 0.12), rng.uniform(0.012, 0.03))
        body = np.clip(field, 0, 2.2)
        alpha = smooth(0.28, 0.5, body)
        nx, ny, nz = slope(ni.gaussian_filter(np.sqrt(np.clip(body, 0, 1.6)), 1.4), 7)
        diffuse = np.clip(-0.45 * nx - 0.62 * ny + 0.64 * nz, 0, 1)
        gloss = np.clip(-0.26 * nx - 0.4 * ny + 0.88 * nz, 0, 1) ** 30
        rgb = (0.12 + 0.5 * diffuse)[..., None] * np.array([0.78, 0.03, 0.03])
        rgb += (gloss * 0.4)[..., None] * np.array([1, 0.5, 0.45])
        window = frame_window(big, 0.86)
        window[big // 2 :] = window[big // 2, None]
        alpha = alpha * window * smooth(0, 0.05, np.linspace(1, 0, big))[:, None]
        img = np.concatenate([np.clip(rgb, 0, 1), alpha[..., None]], -1)
        frames.append(img.reshape(size, 2, size, 2, 4).mean((1, 3)))
    s = sheet(frames, 2)
    save("splash", s[..., :3], s[..., 3])


# --- lightning -------------------------------------------------------------------------------


def jag(rng, levels, rough):
    p = np.zeros(2)
    amp = 1.0
    for _ in range(levels):
        mid = (p[1:] + p[:-1]) / 2 + rng.normal(0, amp, len(p) - 1)
        q = np.empty(len(p) * 2 - 1)
        q[::2], q[1::2] = p, mid
        p = q
        amp *= rough
    return p


def bolts():
    """Eight bolts along U, one per row, pinned at both ends: a hot thread, its forks and its glow."""
    w, h, k = 1024, 128, 8
    rows = []
    for take in range(k):
        rng = np.random.default_rng(300 + take)
        hot = np.zeros((h, w))

        def draw(xs, ys, thick, power):
            fine = np.linspace(xs[0], xs[-1], int((xs[-1] - xs[0]) * 3) + 2)
            for px, py in zip(fine, np.interp(fine, xs, ys)):
                y0, y1, x0, x1 = int(py) - 5, int(py) + 6, int(px) - 5, int(px) + 6
                if y0 < 0 or y1 > h or x0 < 0 or x1 > w:
                    continue
                gy, gx = np.mgrid[y0:y1, x0:x1]
                v = power * np.clip(1.5 - np.hypot(gy - py, gx - px) / thick, 0, 1)
                hot[y0:y1, x0:x1] = np.maximum(hot[y0:y1, x0:x1], v)

        line = jag(rng, 7, 0.56)
        xs = np.linspace(0, w, len(line))
        ys = h / 2 + np.clip(line / max(np.abs(line).max(), 1e-3), -1, 1) * h * 0.26
        draw(xs, ys, 1.9, 1)
        for _ in range(7):
            i = rng.integers(8, len(xs) - 30)
            j = min(i + rng.integers(10, 26), len(xs) - 1)
            fork = jag(rng, 4, 0.6) * h * 0.05
            fx = np.linspace(xs[i], xs[j], len(fork))
            fy = ys[i] + np.linspace(0, rng.choice([-1, 1]) * h * rng.uniform(0.12, 0.3), len(fork)) + fork
            draw(fx, np.clip(fy, 6, h - 7), 1.05, 0.62)
        glow = ni.gaussian_filter(hot, 3) * 1.5 + ni.gaussian_filter(hot, 11) * 1.5
        edge = np.sin(np.linspace(0, np.pi, h)) ** 0.6
        rows.append(np.clip(hot + glow, 0, 1) * edge[:, None])
    v = np.concatenate(rows, 0)
    save("bolts", np.ones_like(v), v)


ALL = [explosion, fire, hearth, embers, smoke, spread, lava, scorch, rock, frost, ice, blood, splash, bolts]

if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    names = sys.argv[1:]
    for make in ALL:
        if not names or make.__name__ in names:
            make()
