/**
 * Plays the effects of `examples/src/gpuParityCases.ts` on the CPU and on the GPU in a browser and
 * reports where the two draw something else.
 *
 * Serve the examples first (`npm run dev -w examples`, or a preview of the built examples), then
 * `npm run validate:gpu`. Needs a browser with a WebGPU adapter: Playwright's own Chromium, which
 * has none on Windows, or the one named in `CHROMIUM_CHANNEL` (`msedge`, `chrome`) or in
 * `CHROMIUM_PATH`.
 *
 *   --only=text   the cases whose name has the text in it
 *   --all         prints the cases that pass too
 *   --software    runs on Chromium's SwiftShader, which needs no GPU, as CI does; without it, on the
 *                 adapter the browser picks. SwiftShader's sin and cos are good to some 5e-4 only and
 *                 change with the browser, so a few cases may fail there without failing the run; the
 *                 kernels' numbers are held to the CPU's by the Jest tests, which run them in JavaScript
 */
import {chromium} from 'playwright';
import {examplesBase} from './examplesBase.mjs';

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const all = process.argv.includes('--all');
const software = process.argv.includes('--software');
/** Has Chromium leave the GPU alone, as `validate-shaders.mjs` does. */
const SOFTWARE = ['--use-gl=angle', '--use-angle=swiftshader'];
/** The share of the cases that may fail on SwiftShader. */
const SOFTWARE_SLACK = 0.05;
/** Longest a single case may take before the run is given up on. */
const STALL = 90 * 1000;
const started = Date.now();
const base = await examplesBase(process.env.EXAMPLES_PORT ?? '3010');
const browser = await chromium.launch({
    args: [
        ...(software ? SOFTWARE : []),
        '--enable-unsafe-swiftshader',
        '--ignore-gpu-blocklist',
        '--enable-unsafe-webgpu',
    ],
    ...(process.env.CHROMIUM_CHANNEL ? {channel: process.env.CHROMIUM_CHANNEL} : {}),
    ...(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {}),
});
const page = await browser.newPage();
// Asked on a page of the same origin with no engine on it: WebGPU needs a secure context, which about:blank is not.
await page.goto(`${base}robots.txt`);
const adapter = await page.evaluate(async () => {
    const info = (await navigator.gpu?.requestAdapter())?.info;
    return info ? `${info.vendor} ${info.architecture}`.trim() : null;
});
if (adapter === null) {
    console.log(
        `no WebGPU adapter in Chromium ${browser.version()}, so nothing was compared: name a browser that has one in ` +
            'CHROMIUM_CHANNEL (msedge, chrome) or CHROMIUM_PATH'
    );
    await browser.close();
    process.exit(1);
}
console.log(`adapter: ${adapter}`);
const problems = [];
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message.slice(0, 2000)}`));
page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') problems.push(`${m.type()}: ${m.text().slice(0, 2000)}`);
});
await page.goto(`${base}gpu-parity.html?only=${encodeURIComponent(arg('only') ?? '')}${software ? '&software' : ''}`, {
    waitUntil: 'commit',
});

let printed = 0;
let last = Date.now();
let state;
for (;;) {
    // A dev server that has just bundled a new dependency reloads the page, which then starts over.
    state = await page.evaluate(() => window.__parity).catch(() => undefined);
    if ((state?.cases.length ?? 0) < printed) {
        printed = 0;
        console.log('the page was loaded again, and starts over');
    }
    for (const c of state?.cases.slice(printed) ?? []) {
        printed++;
        last = Date.now();
        if (!c.ok) {
            console.log(`FAIL ${c.name}\n     ${c.error}`);
        } else if (all) {
            console.log(`ok   ${c.name} (${c.particles} particles, worst ${c.worst}, bounds x${c.bounds.toFixed(2)})`);
        }
    }
    if (state?.done || Date.now() - last > STALL) {
        break;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
}
for (const problem of new Set(problems.slice(0, 20))) console.log(problem);
await browser.close();
if (!state?.done) {
    console.log(`the page stopped after ${printed} of ${state?.total ?? '?'} cases`);
}
const passed = state?.cases.filter((c) => c.ok).length ?? 0;
const total = state?.total ?? 0;
console.log(`gpu parity: ${passed}/${total} effects look the same on the CPU and the GPU`);
if (state?.skipped > 0) {
    console.log(`${state.skipped} that need a finer sine than a software adapter has were left out`);
}
console.log(`done in ${Date.now() - started}ms`);
const allowed = software ? Math.floor(total * SOFTWARE_SLACK) : 0;
if (state?.done && passed < total && total - passed <= allowed) {
    console.log(`${total - passed} that do not are within the ${allowed} allowed on a software adapter`);
}
process.exit(state?.done && total > 0 && total - passed <= allowed ? 0 : 1);
