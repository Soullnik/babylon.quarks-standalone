import {ArcRotateCamera} from '@babylonjs/core/Cameras/arcRotateCamera';
import {HemisphericLight} from '@babylonjs/core/Lights/hemisphericLight';
import {Color4} from '@babylonjs/core/Maths/math.color';
import {Vector3 as BVector3} from '@babylonjs/core/Maths/math.vector';
import type {AbstractMesh} from '@babylonjs/core/Meshes/abstractMesh';
import {Scene} from '@babylonjs/core/scene';
import {BatchedRenderer} from 'babylon.quarks';
import {SECTIONS} from './demoManifest';
import {playQuarksJson} from './loadQuarksJson';
import {demos} from './registry';
import {openInEditor} from './shared/editorHandoff';
import {createEngineFromQuery} from './shared/engineFactory';
import {createDemoContext, frameClock, MAX_FRAME, particleCount} from './shared/host';
import type {DemoContext, DemoControls, DemoGame, DemoRun, GameOptions} from './types';

const GITHUB_BASE = 'https://github.com/Soullnik/babylon.quarks-standalone/blob/main/';
const DROPPED_KEY = '__dropped_json__';
const CLEAR_COLOR = new Color4(0.05, 0.05, 0.08, 1);
const SPEEDS = [0.25, 0.5, 1, 2] as const;

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
const canvas = byId<HTMLCanvasElement>('renderer-canvas')!;
const demoSelect = byId<HTMLSelectElement>('demo-select')!;
const jsonFileInput = byId<HTMLInputElement>('json-file-input');
const editorBtn = byId<HTMLButtonElement>('openInEditorBtn');
const dropOverlay = byId('drop-overlay');
const titleEl = byId('demo-name');
const categoryEl = byId('demo-category');
const descriptionEl = byId('demo-description');
const controlsEl = byId('demo-controls');
const topicBarEl = byId('topic-bar');
const topicToast = byId('topic-toast');
const gameBarEl = byId('game-bar');
const pauseBtn = byId<HTMLButtonElement>('pauseBtn');
const speedSelect = byId<HTMLSelectElement>('speed-select');
const sourceLink = byId<HTMLAnchorElement>('source-link');
const particleCountEl = byId('particleCount');
const fpsEl = byId('fps');
const engine = await createEngineFromQuery(canvas);
/** `?pauseAt=S`: the viewer stops each demo at S seconds of its time, the moment a preview shows. */
const pauseAt = Number(new URLSearchParams(window.location.search).get('pauseAt')) || 0;

/** What the viewer is showing: a demo of the gallery, or a JSON file dropped on the page. */
interface Shown {
    key: string;
    name: string;
    category: string;
    description: string;
    sourcePath: string;
    ctx: DemoContext;
    run: DemoRun;
}

let shown: Shown | null = null;
let demoIndex = 0;
let loadToken = 0;
let paused = false;
let speed = 1;
/** Simulated seconds since the shown demo started, what previews and the smoke test wait on. */
let demoTime = 0;
let peakParticles = 0;
/** Programs the shown demo compiled while playing, after its systems were warmed up. */
let compiledInPlay: string[] = [];
let frameCount = 0;
let lastFpsTime = performance.now();
let dragDepth = 0;

/** A demo's topics as the viewer shows them: a tab bar, built before the demo is shown. */
interface TopicBar {
    element: HTMLElement;
    names: readonly string[];
    index: number;
    pick(index: number, announce?: boolean): void;
}

/** A demo's game as the viewer shows it: the button that starts it, and the bar while it is played. */
interface GameBar extends DemoGame {
    startButton: HTMLElement;
    bar: HTMLElement;
    act(index: number): void;
}

/** What a demo asked the viewer to draw for it, before it is shown. */
interface DemoBars {
    topics: TopicBar | null;
    game: GameBar | null;
}

/** The game of the demo shown, if it has one. */
let gameBar: GameBar | null = null;
/** The topics of the demo shown, if it has any. */
let topicBar: TopicBar | null = null;
/** A topic named in the address (`#Key/Topic`) to open the next demo on. */
let topicFromHash: string | null = null;

/**
 * A new scene with the viewer's camera, light and batch renderer, and a set of panel controls,
 * which go into the panel once the demo is shown; `bars` receives the demo's topics and its game.
 */
function createScene(controls: HTMLElement, bars: DemoBars): DemoContext {
    const scene = new Scene(engine);
    scene.useRightHandedSystem = true;
    scene.clearColor = CLEAR_COLOR.clone();
    const camera = new ArcRotateCamera('camera', -Math.PI / 2, Math.PI / 3, 20, BVector3.Zero(), scene);
    camera.attachControl(canvas, true);
    camera.minZ = 0.1;
    new HemisphericLight('light', new BVector3(0, 1, 0), scene);
    return createDemoContext(scene, camera, new BatchedRenderer('batchRenderer', scene), panelControls(controls, bars));
}

/** Flashes `text` large in the middle of the screen for a moment. */
function announce(text: string) {
    if (!topicToast) return;
    topicToast.textContent = text;
    topicToast.classList.remove('is-shown');
    // Restart the fade: a reflow between taking the class off and putting it back.
    void topicToast.offsetWidth;
    topicToast.classList.add('is-shown');
}

/** A bar of numbered tabs, one per topic, with arrows either side; `onChange` gets the name. */
function buildTopicBar(names: readonly string[], value: string, onChange: (name: string) => void): TopicBar {
    const element = document.createElement('div');
    element.className = 'topic-bar-inner';
    const arrow = (text: string, label: string, by: number) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'topic-arrow';
        button.textContent = text;
        button.title = label;
        button.addEventListener('click', () => bar.pick((bar.index + by + names.length) % names.length, true));
        return button;
    };
    const tabs = names.map((name, index) => {
        const tab = document.createElement('button');
        tab.type = 'button';
        tab.className = 'topic-tab';
        const number = document.createElement('span');
        number.className = 'topic-number';
        number.textContent = String(index + 1);
        tab.append(number, name);
        tab.title = `${name} (${index + 1})`;
        tab.addEventListener('click', () => bar.pick(index, true));
        return tab;
    });
    element.append(arrow('‹', 'Previous topic (Up)', -1), ...tabs, arrow('›', 'Next topic (Down)', 1));
    const bar: TopicBar = {
        element,
        names,
        index: Math.max(0, names.indexOf(value)),
        pick(index, show = false) {
            bar.index = index;
            tabs.forEach((tab, i) => {
                tab.classList.toggle('is-active', i === index);
                tab.setAttribute('aria-pressed', String(i === index));
            });
            onChange(names[index]);
            if (show) {
                announce(`${index + 1} / ${names.length} · ${names[index]}`);
                if (shown) history.replaceState(null, '', `#${shown.key}/${encodeURIComponent(names[index])}`);
            }
        },
    };
    tabs.forEach((tab, i) => tab.classList.toggle('is-active', i === bar.index));
    return bar;
}

/** The start button of a demo's game, and its bar: a button for each action and one to leave. */
function buildGameBar({start, hint, actions, onStart, onStop, onAction}: GameOptions): GameBar {
    const button = (className: string, text: string, onPress: () => void) => {
        const element = document.createElement('button');
        element.type = 'button';
        element.className = className;
        element.textContent = text;
        element.addEventListener('click', onPress);
        return element;
    };
    const bar = document.createElement('div');
    bar.className = 'game-bar-inner';
    const help = document.createElement('p');
    help.className = 'game-hint';
    help.textContent = hint;
    const row = document.createElement('div');
    row.className = 'game-actions';
    const buttons = actions.map((name, index) => {
        const element = button('game-action', name, () => {});
        const number = document.createElement('span');
        number.className = 'topic-number';
        number.textContent = String(index + 1);
        element.prepend(number);
        // On the way down, as a game answers, and by the finger that is not on the ground.
        element.addEventListener('pointerdown', (event) => {
            event.preventDefault();
            onAction(index, true);
        });
        return element;
    });
    row.append(
        ...buttons,
        button('game-leave', 'Exit', () => game.stop())
    );
    bar.append(help, row);
    const waits: string[] = [];
    let playing = false;
    const set = (value: boolean) => {
        playing = value;
        document.body.classList.toggle('is-playing', value);
        // A button that is gone must not go on taking the keys.
        (document.activeElement as HTMLElement | null)?.blur?.();
    };
    const game: GameBar = {
        startButton: button('game-start', start, () => game.start()),
        bar,
        get playing() {
            return playing;
        },
        start() {
            if (playing || gameBar !== game) return;
            set(true);
            setPaused(false);
            onStart();
        },
        stop() {
            if (!playing) return;
            set(false);
            onStop();
        },
        act: (index) => onAction(index, false),
        cooldown(index, left) {
            const wait = Math.max(left, 0.001).toFixed(3);
            // Styles are only touched when there is something to show.
            if (waits[index] === wait) return;
            waits[index] = wait;
            buttons[index].style.setProperty('--wait', wait);
        },
    };
    return game;
}

/** Controls drawn into `container`, the panel's part under the description; topics and a game into bars. */
function panelControls(container: HTMLElement, bars: DemoBars): DemoControls {
    const row = (label: string, input: HTMLElement) => {
        const wrap = document.createElement('label');
        wrap.className = 'control';
        const text = document.createElement('span');
        text.textContent = label;
        wrap.append(input, text);
        container.append(wrap);
    };
    return {
        toggle(label, value, onChange) {
            const input = document.createElement('input');
            input.type = 'checkbox';
            input.checked = value;
            input.addEventListener('change', () => onChange(input.checked));
            row(label, input);
        },
        choice(label, options, value, onChange) {
            const select = document.createElement('select');
            select.className = 'ui-select';
            for (const option of options) {
                select.add(new Option(option, option, false, option === value));
            }
            select.addEventListener('change', () => onChange(select.value as typeof value));
            row(label, select);
        },
        topics(names, value, onChange) {
            bars.topics = buildTopicBar(names, value, onChange);
        },
        game(options) {
            return (bars.game = buildGameBar(options));
        },
        button(label, onClick) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'ui-btn';
            button.textContent = label;
            button.addEventListener('click', onClick);
            container.append(button);
        },
    };
}

/** Leaves what is shown: the demo's own clean-up, then its scene. */
function leave() {
    if (!shown) {
        return;
    }
    shown.run.dispose?.();
    shown.ctx.scene.dispose();
    shown = null;
    gameBar = null;
    document.body.classList.remove('is-playing');
}

function describe() {
    if (!shown) {
        return;
    }
    // The picker names the demo; the title line is only for a load error.
    if (titleEl) titleEl.textContent = '';
    document.title = `${shown.name} — Babylon.quarks demos`;
    if (categoryEl) categoryEl.textContent = shown.category;
    if (descriptionEl) descriptionEl.textContent = shown.description;
    if (sourceLink) {
        sourceLink.href = GITHUB_BASE + shown.sourcePath;
        sourceLink.textContent = shown.key === DROPPED_KEY ? 'Loader' : 'Source';
    }
    demoSelect.value = shown.key;
    const option = demoSelect.querySelector<HTMLOptionElement>(`option[value="${DROPPED_KEY}"]`);
    if (option) {
        option.hidden = shown.key !== DROPPED_KEY;
    }
}

function showError(error: unknown, failed = 'Error') {
    console.error(`${failed}:`, error);
    // Some of the browser's own errors, such as QuotaExceededError, have a name and no message.
    const {message, name} = error as Error;
    if (titleEl) titleEl.textContent = `${failed}: ${message || name}`;
}

/** Shows a new scene: the old one keeps rendering until the new one is built. */
async function show(build: (ctx: DemoContext) => Promise<Omit<Shown, 'ctx' | 'run'> & {run: DemoRun}>) {
    const token = ++loadToken;
    const controls = document.createElement('div');
    const bars: DemoBars = {topics: null, game: null};
    const ctx = createScene(controls, bars);
    let run: DemoRun | null = null;
    try {
        const built = await build(ctx);
        run = built.run;
        if (token === loadToken) {
            await ctx.batchRenderer.warmUp();
        }
        if (token !== loadToken) {
            built.run.dispose?.();
            ctx.scene.dispose();
            return;
        }
        leave();
        if (controlsEl) {
            controlsEl.replaceChildren(...Array.from(controls.childNodes));
            controlsEl.hidden = controlsEl.childNodes.length === 0;
        }
        shown = {...built, ctx};
        demoTime = 0;
        peakParticles = 0;
        compiledInPlay = [];
        ctx.batchRenderer.onProgramCompiledObservable.add((info) => {
            if (!info.warmUp) compiledInPlay.push(`${info.systems.join(', ')} (${info.name})`);
        });
        setPaused(false);
        describe();
        topicBar = bars.topics;
        gameBar = bars.game;
        if (topicBarEl) {
            topicBarEl.replaceChildren(
                ...(topicBar ? [topicBar.element] : []),
                ...(gameBar ? [gameBar.startButton] : [])
            );
            topicBarEl.hidden = !topicBar && !gameBar;
        }
        gameBarEl?.replaceChildren(...(gameBar ? [gameBar.bar] : []));
        const wanted = topicBar && topicFromHash ? topicBar.names.indexOf(topicFromHash) : -1;
        topicFromHash = null;
        if (topicBar && wanted > 0) {
            topicBar.pick(wanted, true);
        } else {
            window.location.hash = '#' + shown.key;
        }
    } catch (error) {
        run?.dispose?.();
        ctx.scene.dispose();
        if (token === loadToken) {
            showError(error);
        }
    }
}

function loadDemo(index: number) {
    demoIndex = index;
    const demo = demos[index];
    return show(async (ctx) => {
        const module = await demo.load();
        const run = (await module.init(ctx)) ?? {};
        return {...demo, run};
    });
}

async function loadDroppedJsonFile(file: File) {
    if (!file.name.toLowerCase().endsWith('.json')) {
        throw new Error('Please choose a .json file exported from Quarks.');
    }
    const json = JSON.parse(await file.text());
    let option = demoSelect.querySelector<HTMLOptionElement>(`option[value="${DROPPED_KEY}"]`);
    if (!option) {
        option = new Option('', DROPPED_KEY);
        demoSelect.insertBefore(option, demoSelect.firstChild);
    }
    option.textContent = file.name;
    await show(async (ctx) => {
        ctx.camera.setPosition(new BVector3(0, 8, 18));
        return {
            key: DROPPED_KEY,
            name: file.name,
            category: 'Dropped file',
            description: 'A Quarks JSON file opened from disk; its one-shot systems replay every two seconds.',
            sourcePath: 'packages/babylon.quarks/src/QuarksLoader.ts',
            run: playQuarksJson(ctx, json),
        };
    });
}

function firstJsonFile(list: FileList | null | undefined): File | null {
    for (const file of Array.from(list ?? [])) {
        if (file.name.toLowerCase().endsWith('.json')) {
            return file;
        }
    }
    return null;
}

function openJson(file: File | null) {
    if (file) {
        loadDroppedJsonFile(file).catch(showError);
    }
}

function setupJsonImport() {
    byId('openJsonBtn')?.addEventListener('click', () => jsonFileInput?.click());
    jsonFileInput?.addEventListener('change', () => {
        const file = jsonFileInput.files?.[0] ?? null;
        jsonFileInput.value = '';
        openJson(file);
    });
    const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false;
    window.addEventListener('dragenter', (event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        dragDepth += 1;
        dropOverlay?.classList.add('is-visible');
    });
    window.addEventListener('dragleave', (event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) dropOverlay?.classList.remove('is-visible');
    });
    window.addEventListener('dragover', (event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        event.dataTransfer!.dropEffect = 'copy';
    });
    window.addEventListener('drop', (event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        dragDepth = 0;
        dropOverlay?.classList.remove('is-visible');
        openJson(firstJsonFile(event.dataTransfer?.files));
    });
}

async function editShown() {
    if (!shown || shown.ctx.systems.length === 0 || editorBtn?.disabled) {
        return;
    }
    if (editorBtn) editorBtn.disabled = true;
    try {
        await openInEditor(shown.ctx, shown.name);
    } catch (error) {
        showError(error, 'Could not open the effect in the editor');
    } finally {
        if (editorBtn) editorBtn.disabled = false;
    }
}

function setPaused(value: boolean) {
    paused = value;
    if (pauseBtn) {
        pauseBtn.textContent = paused ? 'Play' : 'Pause';
        pauseBtn.setAttribute('aria-pressed', String(paused));
    }
}

function restart() {
    if (shown?.key === DROPPED_KEY) {
        return;
    }
    void loadDemo(demoIndex);
}

/**
 * The share of the canvas the particles cover, read back from one frame drawn with every other
 * mesh hidden: the smoke test's proof that a demo's particles reach the screen, which a ground,
 * labels or props drawing fine does not give.
 */
function coverage(): Promise<number> {
    return new Promise((resolve, reject) => {
        const ctx = shown?.ctx;
        if (!ctx) {
            resolve(0);
            return;
        }
        const {scene, batchRenderer} = ctx;
        const particles = new Set<AbstractMesh>(batchRenderer.batches.map((batch) => batch.mesh));
        const hidden: AbstractMesh[] = [];
        scene.onBeforeRenderObservable.addOnce(() => {
            for (const mesh of scene.meshes) {
                if (mesh.isVisible && !particles.has(mesh)) {
                    mesh.isVisible = false;
                    hidden.push(mesh);
                }
            }
        });
        scene.onAfterRenderObservable.addOnce(() => {
            const width = engine.getRenderWidth();
            const height = engine.getRenderHeight();
            const clear = [scene.clearColor.r, scene.clearColor.g, scene.clearColor.b].map((c) => c * 255);
            const read = engine.readPixels(0, 0, width, height, true, false);
            for (const mesh of hidden) {
                mesh.isVisible = true;
            }
            read.then((pixels) => {
                const data = pixels as Uint8Array;
                let drawn = 0;
                for (let i = 0; i < data.length; i += 4) {
                    const d =
                        Math.abs(data[i] - clear[0]) +
                        Math.abs(data[i + 1] - clear[1]) +
                        Math.abs(data[i + 2] - clear[2]);
                    if (d > 12) drawn++;
                }
                resolve(drawn / (width * height));
            }).catch(reject);
        });
    });
}

// The hook previews, the smoke test and the console use to reach the running demo.
(window as never as {__quarksViewer: unknown}).__quarksViewer = {
    /** The key of the demo once its `init` has finished, null while it loads. */
    get ready() {
        return shown?.key ?? null;
    },
    get systems() {
        return shown?.ctx.systems ?? [];
    },
    get time() {
        return demoTime;
    },
    get paused() {
        return paused;
    },
    /** The most particles alive at once since the demo started. */
    get peakParticles() {
        return peakParticles;
    },
    get compiledInPlay() {
        return compiledInPlay;
    },
    coverage,
};

function fillPicker() {
    for (const section of SECTIONS) {
        for (const category of section.categories) {
            const group = document.createElement('optgroup');
            group.label = `${section.title} · ${category}`;
            for (const demo of demos) {
                if (demo.section === section.id && demo.category === category) {
                    group.append(new Option(demo.name, demo.key));
                }
            }
            if (group.children.length > 0) {
                demoSelect.append(group);
            }
        }
    }
    for (const value of SPEEDS) {
        speedSelect?.add(new Option(`${value}×`, String(value), false, value === 1));
    }
}

/** Prev and Next follow the picker's order, by section and category. */
function step(direction: 1 | -1) {
    const keys = Array.from(
        demoSelect.querySelectorAll<HTMLOptionElement>('optgroup option'),
        (option) => option.value
    );
    const current = keys.indexOf(demos[demoIndex].key);
    const next = keys[(current + direction + keys.length) % keys.length];
    void loadDemo(demos.findIndex((demo) => demo.key === next));
}

/** The demo the address names (`#Key`, or `#Key/Topic` to open it on a topic). */
function indexOfHash(): number {
    const [key, topic] = window.location.hash.substring(1).split('/');
    topicFromHash = topic ? decodeURIComponent(topic) : null;
    return demos.findIndex((demo) => demo.key === key);
}

// The topic bar sits under the HUD, which wraps to more rows on a narrow window.
const hud = document.querySelector<HTMLElement>('.hud');
if (hud && topicBarEl) {
    const place = () => {
        topicBarEl.style.top = `${Math.round(hud.getBoundingClientRect().bottom + 10)}px`;
    };
    new ResizeObserver(place).observe(hud);
    window.addEventListener('resize', place);
    place();
}

fillPicker();
setupJsonImport();
editorBtn?.addEventListener('click', () => void editShown());
byId('nextBtn')?.addEventListener('click', () => step(1));
byId('previousBtn')?.addEventListener('click', () => step(-1));
byId('restartBtn')?.addEventListener('click', restart);
pauseBtn?.addEventListener('click', () => setPaused(!paused));
byId('panelToggle')?.addEventListener('click', (event) => {
    const toggle = event.currentTarget as HTMLButtonElement;
    const collapsed = byId('demo-panel')?.classList.toggle('is-collapsed') ?? false;
    toggle.textContent = collapsed ? 'Show' : 'Hide';
    toggle.setAttribute('aria-expanded', String(!collapsed));
});
speedSelect?.addEventListener('change', () => {
    speed = Number(speedSelect.value) || 1;
    speedSelect.blur();
});
demoSelect.addEventListener('change', () => {
    // The keys are the demo's again, not the list's.
    demoSelect.blur();
    const index = demos.findIndex((demo) => demo.key === demoSelect.value);
    if (index >= 0) {
        void loadDemo(index);
    }
});
document.addEventListener('keydown', (event) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest('input, select, textarea')) {
        return;
    }
    // Space on a button presses it.
    if (event.key === ' ' && !target?.closest('button')) {
        event.preventDefault();
        setPaused(!paused);
    }
    // While a demo is played its keys go by where they are, and R by its place is none of them.
    if (gameBar?.playing ? event.code === 'KeyR' : event.key.toLowerCase() === 'r') restart();
    if (gameBar?.playing) {
        // The arrows are the demo's to steer by, the digits its actions.
        const action = /^(?:Digit|Numpad)([1-9])$/.exec(event.code);
        if (action && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey) {
            const index = Number(action[1]) - 1;
            if (index < gameBar.bar.querySelectorAll('.game-action').length) gameBar.act(index);
        }
        if (event.key === 'Escape') gameBar.stop();
        return;
    }
    // An arrow still held from a game that was just left.
    if (event.repeat && event.key.startsWith('Arrow')) return;
    if (event.key === 'ArrowRight') step(1);
    if (event.key === 'ArrowLeft') step(-1);
    if (topicBar) {
        const bar = topicBar;
        const digit = Number(event.key);
        if (Number.isInteger(digit) && digit >= 1 && digit <= bar.names.length) bar.pick(digit - 1, true);
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const by = event.key === 'ArrowDown' ? 1 : -1;
            bar.pick((bar.index + by + bar.names.length) % bar.names.length, true);
        }
    }
});
window.addEventListener('hashchange', () => {
    const index = indexOfHash();
    if (index >= 0 && demos[index].key !== shown?.key) {
        void loadDemo(index);
    }
});

void loadDemo(Math.max(0, indexOfHash()));

const sinceLastFrame = frameClock();
engine.runRenderLoop(() => {
    const passed = sinceLastFrame();
    if (!shown) {
        return;
    }
    try {
        let delta = paused ? 0 : Math.min(passed, MAX_FRAME) * speed;
        if (pauseAt > 0 && demoTime + delta >= pauseAt) {
            delta = Math.max(pauseAt - demoTime, 0);
            setPaused(true);
        }
        demoTime += delta;
        shown.run.update?.(delta);
        shown.ctx.batchRenderer.update(delta);

        const particles = particleCount(shown.ctx);
        peakParticles = Math.max(peakParticles, particles);
        if (particleCountEl) particleCountEl.textContent = particles.toString();
        frameCount++;
        const now = performance.now();
        if (now - lastFpsTime >= 1000) {
            if (fpsEl) fpsEl.textContent = frameCount.toString();
            frameCount = 0;
            lastFpsTime = now;
        }
        shown.ctx.scene.render();
    } catch (e) {
        console.error('Render error:', e);
    }
});

window.addEventListener('resize', () => engine.resize());
