/**
 * Opens every demo of the examples app in headless Chromium and fails when one does not work:
 * a page error, a console error or warning, a demo whose `init` never finishes, one that never
 * has a particle alive, one that leaves the canvas empty, one without its gallery preview, or
 * one that compiles a shader program after the viewer warmed it up (`BatchedRenderer.warmUp`).
 * This is the guard for "a demo stopped rendering" that unit tests on a NullEngine cannot see,
 * and, with `--webgpu`, the one check of the warm-up on WGSL.
 * The first shard also opens the landing page and waits for its live stage to start, and presses
 * "Open in editor" there and in the viewer: the editor's page has to come up with every system.
 *
 * Serve the examples first (`npm run dev -w examples`, or `npm run preview -w examples` after
 * `npm run build:examples`), then `npm run check:demos`. CI opens the built site, and so should a check
 * before a release: which modules share a file, and run with one another, is up to the bundler.
 *
 *   EXAMPLES_PORT   port the examples are served on (default 3010)
 *   CHROMIUM_PATH   a Chromium to use instead of Playwright's own, or `CHROMIUM_CHANNEL`
 *                   (`msedge`, `chrome`) for an installed one
 *   --webgpu        open the demos with `?engine=webgpu` as well, in a browser of its own on the
 *                   machine's GPU; fails without one, so it is off by default (software adapters
 *                   crash on texture uploads and take a minute for a frame of the GPU simulation).
 *                   Playwright's own Chromium has no WebGPU on Windows: name an installed browser
 *   --seconds=S     seconds of the demo's own time to run each demo for (default 2.5, and at
 *                   least until the moment its preview is taken)
 *   --shard=I/N     open only every Nth demo, starting at the Ith (1-based), so CI can split the
 *                   demos over N machines. Demos are opened one at a time: software WebGL is
 *                   CPU-bound, so pages opened side by side each render fewer frames instead of
 *                   finishing sooner
 */
import {existsSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium, type Browser, type Page} from 'playwright';
import {demoManifest, previewFile} from '../examples/src/demoManifest.ts';
import {examplesBase} from './examplesBase.mjs';

interface ViewerHook {
    ready: string | null;
    systems: unknown[];
    time: number;
    peakParticles: number;
    compiledInPlay: string[];
    coverage(): Promise<number>;
}
/** What the check reads of a `GPUAdapter`. */
interface GpuAdapter {
    info: {vendor: string; architecture: string};
}
declare global {
    interface Window {
        __quarksViewer?: ViewerHook;
        __quarksLanding?: {ready: boolean; stage: string};
        /** Reading `binding` throws while the editor has no effect. */
        __quarksEditor?: {binding: {system: unknown; subSystems: unknown[]}};
    }
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const port = process.env.EXAMPLES_PORT ?? '3010';
const base = await examplesBase(port);
const exe = process.env.CHROMIUM_PATH;
const webgpu = process.argv.includes('--webgpu');
const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const seconds = Number(arg('seconds') ?? 2.5);
const [shard, shards] = (arg('shard') ?? '1/1').split('/').map(Number);
if (!(shards >= 1 && shard >= 1 && shard <= shards)) {
    console.error(`--shard must be I/N with 1 <= I <= N, got ${arg('shard')}`);
    process.exit(1);
}
/** The least share of the canvas a demo must draw over the clear colour. */
const MIN_COVERAGE = 0.001;
/**
 * How long a demo may take to play up to a moment of its own, in milliseconds. Software GL draws the
 * heaviest demo at about a frame a second, and slower still on a busy CI machine; a demo that stands
 * still is a failure all the same, only a later one.
 */
const PLAY_TIMEOUT = 300000;
/** Small, as software GL pays for every pixel; what is checked does not depend on the size. */
const DEMO_VIEWPORT = {width: 400, height: 300};
/** The demo handed over to the editor: tens of megabytes with its meshes, and ramps drawn in code. */
const HANDED_OVER = 'BlackHoleDemo';

const demos = demoManifest.filter((_, i) => i % shards === shard - 1);

// The gallery shows `previews/<file>.png` for every demo, captured by `npm run capture:previews`;
// a demo without one is a broken image on the front page.
const missingPreviews = demoManifest.filter(
    (demo) => !existsSync(join(root, 'examples/public/previews', previewFile(demo.key)))
);
if (missingPreviews.length > 0) {
    console.error(
        `demos without a gallery preview (run \`npm run capture:previews\`): ${missingPreviews.map((d) => d.key).join(', ')}`
    );
    process.exit(1);
}

// Errors and warnings any headless run produces that say nothing about the demos. "No
// available adapters" is Chromium's answer to the landing page asking for WebGPU on a machine
// without it, after which the page falls back to WebGL as designed.
const NOISE = /favicon|net::ERR_|404 \(|GL Driver Message|GPU stall due to ReadPixels|No available adapters/;

/** Software GL, so the check runs on a machine without a GPU, as CI does. */
const SOFTWARE = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
/** The machine's own GPU: with the flags above WebGPU gets a software adapter on any machine. */
const HARDWARE = ['--ignore-gpu-blocklist', '--enable-unsafe-webgpu'];

const launch = (args: string[]) =>
    chromium.launch({
        args,
        ...(process.env.CHROMIUM_CHANNEL ? {channel: process.env.CHROMIUM_CHANNEL} : {}),
        ...(exe ? {executablePath: exe} : {}),
    });

/** The engines to open the pages with, each in a browser of its own. */
const passes = [{engine: '', label: '', browser: await launch(SOFTWARE)}];
if (webgpu) {
    const browser = await launch(HARDWARE);
    const adapter = await hardwareAdapter(browser);
    if (adapter === null) {
        console.error(
            `no hardware WebGPU adapter in Chromium ${browser.version()}: --webgpu needs a machine with a GPU, and a ` +
                'browser with WebGPU, which CHROMIUM_CHANNEL (msedge, chrome) or CHROMIUM_PATH can name'
        );
        process.exit(1);
    }
    console.log(`webgpu: ${adapter}`);
    passes.push({engine: '?engine=webgpu', label: ' (webgpu)', browser});
}

/** What a page of `browser` gets for a WebGPU adapter, or null when it is a software one or none. */
async function hardwareAdapter(browser: Browser): Promise<string | null> {
    const page = await browser.newPage();
    // Asked on a page of the same origin with no engine on it: WebGPU needs a secure context, which
    // about:blank is not.
    await page.goto(`${base}robots.txt`);
    const adapter = await page.evaluate(async () => {
        const gpu = (navigator as never as {gpu?: {requestAdapter(): Promise<GpuAdapter | null>}}).gpu;
        const found = await gpu?.requestAdapter();
        return found ? `${found.info.vendor} ${found.info.architecture}` : null;
    });
    await page.close();
    return adapter === null || adapter.includes('swiftshader') ? null : adapter;
}

function listen(page: Page): string[] {
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push('pageerror: ' + e.message.slice(0, 300)));
    page.on('console', (m) => {
        if (m.type() === 'error' || m.type() === 'warning') {
            problems.push(`console ${m.type()}: ` + m.text().slice(0, 300));
        }
    });
    return problems;
}

function report(label: string, problems: string[]): boolean {
    const real = problems.filter((p) => !NOISE.test(p));
    console.log(
        `${real.length === 0 ? 'ok  ' : 'FAIL'} ${label}${real.length ? '\n    ' + real.slice(0, 4).join('\n    ') : ''}`
    );
    return real.length === 0;
}

let failures = 0;
for (const {engine, label, browser} of passes) {
    for (const demo of demos) {
        const page = await browser.newPage({viewport: DEMO_VIEWPORT});
        const problems = listen(page);
        try {
            await page.goto(`${base}babylonDemo.html${engine}#${demo.key}`, {waitUntil: 'load', timeout: 60000});
            // `ready` names the demo once its `init` has finished: a 404 page, a demo that threw
            // or one that never finished building is a failure, not a quiet pass.
            await page.waitForFunction((key) => window.__quarksViewer?.ready === key, demo.key, {timeout: 60000});
            // The canvas is read at the moment the demo names as its best, when a one-shot effect
            // is surely on screen; then the demo runs on to `seconds`.
            const waitFor = (t: number) =>
                page.waitForFunction((at) => (window.__quarksViewer?.time ?? 0) >= at, t, {
                    timeout: PLAY_TIMEOUT,
                    polling: 100,
                });
            await waitFor(demo.captureAt);
            const coverage = await page.evaluate(() => window.__quarksViewer!.coverage());
            if (coverage < MIN_COVERAGE) {
                problems.push(`the canvas is empty at ${demo.captureAt} s: ${(coverage * 100).toFixed(3)}% drawn`);
            }
            const until = Math.max(seconds, demo.captureAt);
            await waitFor(until);
            const peak = await page.evaluate(() => window.__quarksViewer!.peakParticles);
            if (peak === 0) {
                problems.push(`no particle was alive in ${until} s`);
            }
            const late = await page.evaluate(() => window.__quarksViewer!.compiledInPlay);
            if (late.length > 0) {
                problems.push(`compiled after the warm-up: ${late.slice(0, 3).join('; ')}`);
            }
        } catch (e) {
            problems.push('navigation: ' + String(e).slice(0, 300));
        }
        if (!report(`${demo.key}${label}`, problems)) failures++;
        await page.close();
    }
}

/** Presses `button` and waits for the editor's page to show the effect, `least` or more systems of it. */
async function openInEditor(page: Page, button: string, least: number): Promise<void> {
    await page.click(button);
    await page.waitForURL(/editor\.html\?effect=/, {timeout: 120000});
    await page.waitForFunction(() => window.__quarksEditor !== undefined, undefined, {timeout: 120000});
    const opened = await page.evaluate(() => 1 + window.__quarksEditor!.binding.subSystems.length);
    if (opened < least) throw new Error(`the editor opened ${opened} systems of ${least}`);
}

// The landing page: its gallery and live stage must come up without errors or warnings.
let otherPages = 0;
if (shard === 1) {
    otherPages++;
    const viewer = await passes[0].browser.newPage({viewport: {width: 800, height: 600}});
    const viewerProblems = listen(viewer);
    try {
        await viewer.goto(`${base}babylonDemo.html#${HANDED_OVER}`, {waitUntil: 'load', timeout: 60000});
        await viewer.waitForFunction((key) => window.__quarksViewer?.ready === key, HANDED_OVER, {timeout: 60000});
        const systems = await viewer.evaluate(() => window.__quarksViewer!.systems.length);
        await openInEditor(viewer, '#openInEditorBtn', systems);
    } catch (e) {
        viewerProblems.push('open in editor: ' + String(e).slice(0, 300));
    }
    if (!report(`${HANDED_OVER} opened in the editor`, viewerProblems)) failures++;
    await viewer.close();

    for (const {engine, label, browser} of passes) {
        otherPages++;
        const page = await browser.newPage({viewport: {width: 1280, height: 800}});
        const problems = listen(page);
        try {
            await page.goto(`${base}${engine}`, {waitUntil: 'load', timeout: 60000});
            await page.waitForFunction(() => window.__quarksLanding?.ready === true, undefined, {timeout: 60000});
            const stage = await page.evaluate(() => window.__quarksLanding!.stage);
            if (stage !== 'live') problems.push(`stage: expected 'live', got '${stage}'`);
            // The gallery opens on the showcase and a few feature demos; the button shows the rest.
            const showAll = page.locator('#demos-grid [data-show-all]');
            if (await showAll.count()) await showAll.click();
            const cards = await page.locator('#demos-grid .demo').count();
            if (cards !== demoManifest.length)
                problems.push(`gallery: ${cards} cards for ${demoManifest.length} demos`);
            await page.waitForTimeout(3000);
            // Every effect of the stage has several systems; an editor given none starts with one.
            await openInEditor(page, '[data-stage-editor]', 2);
        } catch (e) {
            problems.push('navigation: ' + String(e).slice(0, 300));
        }
        if (!report(`landing page${label}`, problems)) failures++;
        await page.close();
    }
}
await Promise.all(passes.map(({browser}) => browser.close()));
console.log(
    `${demos.length * passes.length + otherPages} pages${shards > 1 ? ` (shard ${shard}/${shards})` : ''}, ${failures} with errors`
);
process.exit(failures === 0 ? 0 : 1);
