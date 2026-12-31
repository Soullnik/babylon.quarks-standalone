import {mkdir} from 'node:fs/promises';
import path from 'node:path';
import {chromium} from 'playwright';
import {demoManifest, previewFile} from '../examples/src/demoManifest.ts';

/**
 * Screenshots every demo into `examples/public/previews/<key>.png`, what the gallery shows
 * and what `check:demos` requires, plus the landing page's still images in
 * `examples/public/landing/` (the stage poster and the editor shot). Serve the examples first
 * (`npm run dev`).
 *
 *   EXAMPLES_BASE_URL  where the examples are served (default http://localhost:3010)
 *   CHROMIUM_PATH      a Chromium to use instead of Playwright's own
 *   --only=A,B         capture only these demo keys (default every demo in the manifest)
 *   --landing          capture only the landing page's images
 *
 * Each demo is shot at its manifest's `captureAt`, in seconds of the demo's own time, so the
 * preview shows the moment chosen for it however fast the machine renders. A demo whose manifest
 * names WebGPU is shot there, on a machine with a GPU; without one its preview stays as it is.
 */
const VIEWPORT = {width: 1280, height: 720};
const BASE_URL = process.env.EXAMPLES_BASE_URL ?? 'http://localhost:3010';
const OUTPUT_DIR = path.resolve('examples/public/previews');
const LANDING_DIR = path.resolve('examples/public/landing');
const landingOnly = process.argv.includes('--landing');
// The viewer's toolbar, hint and drop overlay are UI, not the effect; previews show the effect only.
const HIDE_VIEWER_UI = '.hud, .panel, .drop-overlay, .topic-bar, .topic-toast, .game-bar { display: none !important; }';
// Software GL, so the capture works on a machine without a GPU, as `demo-smoke.mts` does.
const SOFTWARE = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
/** The machine's own GPU, for the demos about WebGPU: its software adapter takes a minute a frame. */
const HARDWARE = ['--ignore-gpu-blocklist', '--enable-unsafe-webgpu'];
const only = process.argv
    .find((a) => a.startsWith('--only='))
    ?.slice('--only='.length)
    .split(',')
    .filter(Boolean);

/**
 * Captures one screenshot for a specific demo page hash.
 */
async function captureDemoPreview(page: import('playwright').Page, demo: (typeof demoManifest)[number]) {
    const previewFilename = previewFile(demo.key);
    const previewPath = path.join(OUTPUT_DIR, previewFilename);
    // The viewer stops the demo at `pauseAt` seconds of its own time and keeps drawing that frame.
    const engine = demo.engine ? `&engine=${demo.engine}` : '';
    const demoUrl = `${BASE_URL}/babylonDemo.html?pauseAt=${demo.captureAt}${engine}#${demo.key}`;

    await page.goto(demoUrl, {waitUntil: 'networkidle'});
    await page.addStyleTag({content: HIDE_VIEWER_UI});
    await page.waitForFunction(
        (key) => {
            const viewer = (window as never as {__quarksViewer?: {ready: string | null; paused: boolean}})
                .__quarksViewer;
            return viewer?.ready === key && viewer.paused;
        },
        demo.key,
        {timeout: 120000, polling: 100}
    );
    await page.screenshot({path: previewPath});

    return previewFilename;
}

/**
 * Captures the landing page's stage poster (the vortex, shown until the live stage starts and
 * to visitors who prefer reduced motion) and the editor screenshot.
 */
async function captureLanding(browser: import('playwright').Browser) {
    await mkdir(LANDING_DIR, {recursive: true});

    const stagePage = await browser.newPage({viewport: {width: 1440, height: 900}, deviceScaleFactor: 2});
    await stagePage.goto(`${BASE_URL}/?engine=webgl`, {waitUntil: 'networkidle'});
    await stagePage.waitForFunction(() => document.querySelector('[data-stage]')?.getAttribute('data-live') === 'true');
    await stagePage.waitForTimeout(6000);
    // The poster stands in for the canvas alone; the orbit rings drawn over the window stay live.
    await stagePage.addStyleTag({content: '.orbit { display: none !important; }'});
    await stagePage
        .locator('.stage-view canvas')
        .screenshot({path: path.join(LANDING_DIR, 'stage-poster.jpg'), quality: 82});
    console.log('Captured landing/stage-poster.jpg');

    // The editor shot opens the same vortex through the stage's "Open in editor", so it shows a
    // real effect in the hierarchy and inspector rather than the empty project list.
    await stagePage.click('[data-stage-editor]');
    await stagePage.waitForURL(/editor\.html/, {waitUntil: 'networkidle'});
    await stagePage.waitForTimeout(6000);
    await stagePage.screenshot({path: path.join(LANDING_DIR, 'editor.jpg'), quality: 80, scale: 'css'});
    await stagePage.close();
    console.log('Captured landing/editor.jpg');
}

/** Runs `use` with a browser started with `args`. */
async function withBrowser(args: string[], use: (browser: import('playwright').Browser) => Promise<void>) {
    const browser = await chromium.launch({
        headless: true,
        args,
        ...(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {}),
    });
    try {
        await use(browser);
    } finally {
        await browser.close();
    }
}

async function captureDemos(browser: import('playwright').Browser, demos: typeof demoManifest) {
    const page = await browser.newPage({viewport: VIEWPORT});
    for (const demo of demos) {
        if (demo.engine === 'webgpu') {
            // The adapter is offered to a page that has been opened.
            await page.goto(BASE_URL);
            const hasGpu = await page.evaluate(async () => {
                const gpu = (navigator as never as {gpu?: {requestAdapter(): Promise<GpuAdapter | null>}}).gpu;
                const adapter = await gpu?.requestAdapter();
                return !!adapter && adapter.info?.architecture !== 'swiftshader';
            });
            if (!hasGpu) {
                console.warn(`Kept previews/${previewFile(demo.key)}: ${demo.key} is shot on WebGPU, on a GPU`);
                continue;
            }
        }
        const previewFilename = await captureDemoPreview(page, demo);
        console.log(`Captured ${demo.key} -> previews/${previewFilename}`);
    }
}

/** What the capture reads of a `GPUAdapter`. */
interface GpuAdapter {
    info?: {architecture?: string};
}

/**
 * Captures preview images for all demos in the manifest.
 */
async function main() {
    await mkdir(OUTPUT_DIR, {recursive: true});

    if (landingOnly) {
        await withBrowser(SOFTWARE, captureLanding);
        return;
    }
    const demos = only ? demoManifest.filter((demo) => only.includes(demo.key)) : demoManifest;
    if (only && demos.length !== only.length) {
        throw new Error(
            `unknown demo key in --only: ${only.filter((k) => !demos.some((d) => d.key === k)).join(', ')}`
        );
    }
    for (const [engine, args] of [
        [undefined, SOFTWARE],
        ['webgpu', HARDWARE],
    ] as const) {
        const shot = demos.filter((demo) => demo.engine === engine);
        if (shot.length > 0) {
            await withBrowser(args, (browser) => captureDemos(browser, shot));
        }
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
