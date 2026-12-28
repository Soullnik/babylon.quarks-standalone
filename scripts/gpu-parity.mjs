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
 *                 change with the browser, so a few cases may be a little further off there without
 *                 failing the run; the kernels' numbers are held to the CPU's by the Jest tests, which
 *                 run them in JavaScript
 *
 * An error on the page, one that WebGPU reports, or a warning of the library's fails the run too,
 * whatever the effects look like.
 */
import {chromium} from 'playwright';
import {examplesBase} from './examplesBase.mjs';

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const all = process.argv.includes('--all');
const software = process.argv.includes('--software');
/**
 * Has Chromium leave the GPU alone, as `validate-shaders.mjs` does. On Linux it also needs Vulkan on
 * SwiftShader: without it nothing there can back the canvas of a WebGPU engine, and the first frame
 * loses the device.
 */
const SOFTWARE = [
    '--use-gl=angle',
    '--use-angle=swiftshader',
    ...(process.platform === 'linux' ? ['--enable-features=Vulkan', '--use-vulkan=swiftshader'] : []),
];
/** The share of the cases whose numbers may be a little further off than allowed on SwiftShader. */
const SOFTWARE_SLACK = 0.05;
/** Longest a single case may take before the run is given up on. */
const STALL = 90 * 1000;
/** Warnings that count: Babylon's of an error on the GPU, and the library's. Browsers have others of their own. */
const COUNTS = /uncaptured error|\[babylon\.quarks\]/;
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
const problems = new Set();
/** The case the page said it was at last, which may be stuck in it. */
let running = 'none of them';
const note = (problem) => problems.add(problem.slice(0, 2000));
page.on('pageerror', (e) => note(`pageerror: ${e.message}`));
page.on('console', (m) => {
    if (m.type() === 'error' || (m.type() === 'warning' && COUNTS.test(m.text()))) {
        note(`${m.type()}: ${m.text()}`);
    } else if (m.text().startsWith('case: ')) {
        running = m.text().slice('case: '.length);
    }
});
// A dev server that has just bundled a new dependency reloads the page, which then starts over.
page.on('framenavigated', () => problems.clear());
await page.goto(`${base}gpu-parity.html?only=${encodeURIComponent(arg('only') ?? '')}${software ? '&software' : ''}`, {
    waitUntil: 'commit',
});

let printed = 0;
let last = Date.now();
let state;
for (;;) {
    // A page that is stuck in a loop does not answer.
    const answer = await Promise.race([
        page.evaluate(() => window.__parity).catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, STALL, 'no answer')),
    ]);
    if (answer === 'no answer') {
        break;
    }
    // None from a page that is just loading, or that has crashed: what it said last stays.
    state = answer ?? state;
    if (state?.cases.length < printed) {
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
const found = [...problems].slice(0, 20);
for (const problem of found) console.log(problem);
// A page that is stuck does not close either.
await Promise.race([browser.close(), new Promise((resolve) => setTimeout(resolve, 10 * 1000))]);
if (!state?.done) {
    found.push(`the page stopped after ${printed} of ${state?.total ?? '?'} cases, at: ${running}`);
    console.log(found.at(-1));
}
const failed = state?.cases.filter((c) => !c.ok) ?? [];
const total = state?.total ?? 0;
const passed = (state?.cases.length ?? 0) - failed.length;
console.log(`gpu parity: ${passed}/${total} effects look the same on the CPU and the GPU`);
if (state?.skipped > 0) {
    console.log(`${state.skipped} that need a finer sine than a software adapter has were left out`);
}
console.log(`done in ${Date.now() - started}ms`);
const allowed = software ? Math.floor(total * SOFTWARE_SLACK) : 0;
const forgiven = failed.length <= allowed && failed.every((c) => c.close);
if (state?.done && failed.length > 0 && forgiven) {
    console.log(`${failed.length} that do not are close, and within the ${allowed} allowed on a software adapter`);
}
if (problems.size > 0) {
    console.log(`the page logged ${problems.size} errors or warnings, see above`);
}
const ok = state?.done && total > 0 && forgiven && problems.size === 0;
if (!ok && process.env.GITHUB_ACTIONS === 'true') {
    // Shown on the pull request, where the log is for those who are signed in only.
    const said = [...found, ...failed.map((c) => `${c.name}: ${c.error}`)].join('\n').slice(0, 4000);
    const escaped = said.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
    console.log(`::error title=GPU parity in Chromium ${browser.version()}, ${adapter}::${escaped}`);
}
process.exit(ok ? 0 : 1);
