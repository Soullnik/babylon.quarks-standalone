/**
 * Compiles every shader variant the library can emit (`shaderVariants()`), in
 * GLSL and in WGSL, through Babylon's own shader processing and a real browser
 * shader compiler, and the compute kernels that simulate particles on the GPU.
 *
 * Serve the examples first (`npm run dev -w examples`, or a preview of the
 * built examples, which is what CI does), then `node scripts/validate-shaders.mjs`.
 * Needs a Chromium: Playwright's own, the headless shell included, or one
 * named in `CHROMIUM_CHANNEL` (`msedge`, `chrome`) or `CHROMIUM_PATH`. No GPU
 * is needed; Chromium's SwiftShader compiles GLSL (through ANGLE) and WGSL like
 * any other adapter, which is how this runs in CI. Playwright's own Chromium has
 * no WebGPU adapter on Windows, where wgsl and compute need `msedge`.
 *
 *   --lang=glsl,wgsl,compute   the languages to compile (default all three)
 *
 * GLSL compiles and links on the WebGL2 engine in the page itself, so a
 * mismatch between a vertex and a fragment shader is caught there. WGSL takes
 * two pages on purpose: creating a WebGPUEngine can take the WebGPU instance
 * down with it on software adapters, so the page that produces Babylon's
 * processed WGSL is not the page that compiles it.
 *
 * A compute kernel is also made into a pipeline, on a device with the limits
 * every WebGPU device has, and is given the buffers it declares. That is where
 * a workgroup too large shows, and a buffer the kernel does not use, which
 * the layout made from its source then has no place for.
 */
import {chromium} from 'playwright';
import {examplesBase} from './examplesBase.mjs';
const EXE = process.env.CHROMIUM_PATH;
const PORT = process.env.EXAMPLES_PORT ?? '3010';
const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const LANGUAGES = (arg('lang') ?? 'glsl,wgsl,compute')
    .split(',')
    .filter((l) => l === 'glsl' || l === 'wgsl' || l === 'compute');
/** Variants compiled at once. Each compile is a round trip to the GPU process; one at a time takes ten minutes. */
const CHUNK = 64;
/** A page normally finishes in a minute or two; a wedged GPU process would otherwise hold the run for ever. */
const PAGE_TIMEOUT = 8 * 60 * 1000;
const started = Date.now();
const base = await examplesBase(PORT);
const browser = await chromium.launch({
    args: [
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
        '--ignore-gpu-blocklist',
        '--enable-unsafe-webgpu',
    ],
    ...(process.env.CHROMIUM_CHANNEL ? {channel: process.env.CHROMIUM_CHANNEL} : {}),
    ...(EXE ? {executablePath: EXE} : {}),
});

/** Phase 1: the page builds every program in `language`; GLSL is compiled there and then. */
async function produce(language) {
    const page = await browser.newPage();
    const logs = [];
    page.on('pageerror', (e) => logs.push('pageerror: ' + e.message.slice(0, 300)));
    // 'commit' rather than 'load': the page's module awaits its work, which can hold the load event.
    await page.goto(`${base}shader-validate.html?lang=${language}`, {waitUntil: 'commit', timeout: 60000});
    try {
        await page.waitForFunction(() => window.__shaderSources !== undefined, undefined, {timeout: PAGE_TIMEOUT});
    } catch (e) {
        console.log(
            `${language}: the page produced nothing (${String(e.message ?? e).split('\n')[0]}):\n` +
                logs.slice(0, 5).join('\n')
        );
        await browser.close();
        process.exit(1);
    }
    const sources = await page.evaluate(() => window.__shaderSources);
    await page.close();
    console.log(`${language}: ${sources.cases.length} cases produced in ${Date.now() - started}ms`);
    return sources.cases;
}

/** Phase 2 (WGSL and compute): a page with no engine in it, so the WGSL compiler is alive. */
async function compileWGSL(language, cases) {
    const compiler = await browser.newPage();
    // Any secure-context page will do; WebGPU needs one, about:blank does not count.
    await compiler.goto(`${base}robots.txt`);
    const compiled = await Promise.race([
        compiler.evaluate(
            async ({cases, chunk}) => {
                const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
                if (!adapter) {
                    return null;
                }
                const device = await adapter.requestDevice();
                // A lost device compiles nothing and reports no errors, which would read as a pass.
                let lost = null;
                device.lost.then((info) => {
                    lost = info.message || info.reason || 'device lost';
                });
                /** Whatever a kernel binds; larger than any of the structures it declares. */
                const buffer = device.createBuffer({size: 65536, usage: GPUBufferUsage.STORAGE});
                const compileKernel = async ({name, compute: code}) => {
                    // The scopes are a stack every compile shares: nothing is awaited while they are open.
                    device.pushErrorScope('internal');
                    device.pushErrorScope('validation');
                    const module = device.createShaderModule({code});
                    const pipeline = device.createComputePipeline({
                        layout: 'auto',
                        compute: {module, entryPoint: 'main'},
                    });
                    const bindings = Array.from(code.matchAll(/@binding\((\d+)\)/g), (match) => Number(match[1]));
                    if (bindings.length > 0) {
                        device.createBindGroup({
                            layout: pipeline.getBindGroupLayout(0),
                            entries: bindings.map((binding) => ({binding, resource: {buffer}})),
                        });
                    }
                    const scopes = [device.popErrorScope(), device.popErrorScope()];
                    const {messages} = await module.getCompilationInfo();
                    const [invalid, internal] = await Promise.all(scopes);
                    // An error of the source fails all that follows it too, and says the most.
                    const source = messages.find((m) => m.type === 'error');
                    const error = source
                        ? `line ${source.lineNum}: ${source.message.trim()}`
                        : (invalid ?? internal)?.message;
                    return {name, ok: error === undefined, error};
                };
                const compile = async (c) => {
                    if (c.error) {
                        return {name: c.name, ok: false, error: c.error};
                    }
                    if (c.compute !== undefined) {
                        return compileKernel(c).catch((e) => ({name: c.name, ok: false, error: String(e)}));
                    }
                    const stages = [
                        ['vertex', c.vertex],
                        ['fragment', c.fragment],
                    ];
                    try {
                        const infos = await Promise.all(
                            stages.map(async ([stage, code]) => [
                                stage,
                                await device.createShaderModule({code}).getCompilationInfo(),
                            ])
                        );
                        for (const [stage, info] of infos) {
                            const errs = info.messages.filter((m) => m.type === 'error');
                            if (errs.length) {
                                return {
                                    name: c.name,
                                    ok: false,
                                    error: `${stage} line ${errs[0].lineNum}: ${errs[0].message.trim()}`,
                                };
                            }
                        }
                    } catch (e) {
                        return {name: c.name, ok: false, error: String(e)};
                    }
                    return {name: c.name, ok: true};
                };
                const out = [];
                for (let i = 0; i < cases.length; i += chunk) {
                    out.push(...(await Promise.all(cases.slice(i, i + chunk).map(compile))));
                }
                await new Promise((resolve) => setTimeout(resolve, 0)); // let a pending `lost` settle
                return {out, lost, adapter: `${adapter.info.vendor} ${adapter.info.architecture}`};
            },
            {cases, chunk: CHUNK}
        ),
        new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`${language}: compilation took over ${PAGE_TIMEOUT}ms`)), PAGE_TIMEOUT)
        ),
    ]).catch(async (e) => {
        console.log(String(e.message ?? e));
        await browser.close();
        process.exit(1);
    });
    await compiler.close();
    if (compiled === null) {
        console.log(
            `${language}: no WebGPU adapter: the browser was started without WebGPU, or its software adapter is missing` +
                (process.platform === 'win32'
                    ? " (as in Playwright's own on Windows: use CHROMIUM_CHANNEL=msedge)"
                    : '')
        );
        await browser.close();
        process.exit(1);
    }
    if (compiled.lost !== null) {
        console.log(`WebGPU device lost during compilation, so the results mean nothing: ${compiled.lost}`);
        await browser.close();
        process.exit(1);
    }
    console.log(`${language}: compiled on the adapter "${compiled.adapter.trim()}"`);
    return compiled.out;
}

/**
 * Checks one language's results: every self-test must have failed, something real must have
 * compiled, and nothing real may have failed. Returns whether the language passed.
 */
function report(language, results) {
    // A self-test is invalid on purpose: if it ever compiles, the harness is not checking
    // what it is there for and no other result means a thing.
    const selfTests = results.filter((r) => r.name.startsWith('SELF-TEST'));
    const passed = selfTests.filter((r) => r.ok);
    const real = results.filter((r) => !selfTests.includes(r));
    const bad = real.filter((r) => !r.ok);
    const harnessOk = selfTests.length > 0 && passed.length === 0 && real.length > 0;
    const programs = language === 'compute' ? 'compute kernels' : 'shader variants';
    console.log(
        selfTests.length === 0
            ? `${language}: HARNESS BROKEN: no self-test result`
            : passed.length > 0
              ? `${language}: HARNESS BROKEN: compiled ${passed.map((r) => r.name).join(', ')}`
              : `${language}: ${selfTests.length} harness self-test(s) failed to compile, as they must`
    );
    if (real.length === 0) {
        console.log(`${language}: HARNESS BROKEN: no ${programs} to compile`);
    }
    console.log(`${language}: ${real.length - bad.length}/${real.length} ${programs} compiled`);
    for (const r of bad) console.log(`FAIL ${language} ${r.name}\n     ${String(r.error).slice(0, 400)}`);
    return bad.length === 0 && harnessOk;
}

let ok = LANGUAGES.length > 0;
if (!ok) {
    console.log('--lang names no language: use glsl, wgsl, compute or several of them with commas');
}
for (const language of LANGUAGES) {
    const cases = await produce(language);
    const results =
        language === 'glsl'
            ? cases.map((c) => ({name: c.name, ok: !c.error, error: c.error}))
            : await compileWGSL(language, cases);
    ok = report(language, results) && ok;
}
await browser.close();
console.log(`done in ${Date.now() - started}ms`);
process.exit(ok ? 0 : 1);
