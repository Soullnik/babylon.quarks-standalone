import type {TransformNode} from '@babylonjs/core/Meshes/transformNode.js';
import type {Scene} from '@babylonjs/core/scene.js';
import {ArrowPathIcon, ForwardIcon, PauseIcon, PlayIcon, RectangleGroupIcon} from '@heroicons/react/24/solid';
import type {BatchedRenderer, ParticleSystem} from 'babylon.quarks';
import React, {useMemo, useRef, useState} from 'react';
import type {EffectBinding} from '../core/binding.js';
import {groupNodes} from '../core/groups.js';
import {
    clearFocusFinished,
    getFocusElapsed,
    isFocusFinished,
    markFocusFinished,
    setFocusElapsed,
    type PlaybackState,
} from '../core/playback.js';
import {pauseFocus, playFocus, scrubFocusTo, scrubFocusToSettled} from '../core/scrub.js';
import {computeTimelineRows, computeTimelineSpan} from '../core/timeline.js';
import {PLAYBACK_SPEEDS, restartFocusPlayback, toggleStagePlayback} from '../core/transport.js';
import {TimelineTrackRow} from './TimelineTrackRow.js';
import {iconStyle} from './icons.js';
import {buttonStyle, theme} from './theme.js';

export type {PlaybackState} from '../core/playback.js';

/** Props of {@link TimelinePanel}. */
export interface TimelinePanelProps {
    /** The focused effect, whose systems are the tracks. */
    binding: EffectBinding;
    /** The node shown in the inspector; its track is highlighted. */
    selectedNode: TransformNode | null;
    /** Selects a track's or group's node. */
    onSelectNode: (node: TransformNode | null) => void;
    /** The preview scene, redrawn after a scrub. */
    scene: Scene;
    /** The renderer the effect draws through, refreshed after a scrub. */
    renderer: BatchedRenderer;
    /** Playback state shared with the host's render loop. */
    playbackRef: React.MutableRefObject<PlaybackState>;
    /** The playhead line, moved every frame without a re-render. */
    playheadRef: React.RefObject<HTMLDivElement | null>;
    /** The time and particle counter in the header, written by the host's render loop. */
    counterRef: React.RefObject<HTMLSpanElement | null>;
    /** The stage is playing. */
    stagePlaying: boolean;
    /** Plays or pauses the stage. */
    setStagePlaying: (playing: boolean) => void;
    /** Playback speed, 1 for real time. */
    speed: number;
    /** Sets the playback speed. */
    setSpeed: (speed: number) => void;
    /** False when the focused effect is hidden — it has nothing to play. */
    playbackEnabled?: boolean;
    /** Fills its parent (e.g. a bottom dock) instead of drawing its own fixed-height bar. */
    docked?: boolean;
    /**
     * Play/step/restart/speed buttons and the counter in the timeline header (default true).
     * Hosts that show a TransportBar in the viewport turn this off.
     */
    showTransport?: boolean;
}

const LABEL_WIDTH = 200;
const RULER_HEIGHT = 22;
const PANEL_HEIGHT = 220;
/** Small gap between the label column and the first pixel of the time axis. */
export const TIMELINE_INSET = 10;
/** Gap reserved at the right edge so the full-duration mark doesn't sit flush against the panel edge. */
const RIGHT_PADDING = 16;

/** The systems that the eye hid: their own emitter is switched off, not one above it. */
function hiddenIn(binding: EffectBinding): Set<ParticleSystem> {
    return new Set([binding.system, ...binding.subSystems].filter((system) => !system.emitter.isEnabled(false)));
}

function pickTickInterval(pxPerSecond: number): number {
    if (pxPerSecond >= 60) return 1;
    if (pxPerSecond >= 24) return 2;
    if (pxPerSecond >= 10) return 5;
    return 10;
}

/**
 * Bottom-docked timeline: stage Play/Pause drives all preview effects; playhead/scrub/restart
 * apply only to the focused effect without stopping other previews.
 */
export function TimelinePanel(props: TimelinePanelProps): React.ReactElement {
    const {
        binding,
        selectedNode,
        onSelectNode,
        scene,
        renderer,
        playbackRef,
        playheadRef,
        counterRef,
        stagePlaying,
        setStagePlaying,
        speed,
        setSpeed,
        playbackEnabled = true,
        docked = false,
        showTransport = true,
    } = props;

    const [bodyWidthPx, setBodyWidthPx] = useState(600);
    const [collapsedGroups, setCollapsedGroups] = useState<Set<TransformNode>>(() => new Set());
    const [hiddenSystems, setHiddenSystems] = useState(() => hiddenIn(binding));
    const [groupSelection, setGroupSelection] = useState<Set<TransformNode>>(() => new Set());
    const bodyRef = useRef<HTMLDivElement>(null);
    const dragRef = useRef<{raf: number | null; pendingTime: number | null}>({raf: null, pendingTime: null});

    const focusRootId = binding.root.uniqueId;

    // Another effect, or the same one after an undo, starts with nothing selected.
    const [shownBinding, setShownBinding] = useState(binding);
    if (binding !== shownBinding) {
        setShownBinding(binding);
        setHiddenSystems(hiddenIn(binding));
        setGroupSelection(new Set());
    }

    /** The ticked rows that are still there. */
    const ticked = [...groupSelection].filter((node) => !node.isDisposed());

    const toggleGroupSelect = (node: TransformNode) => {
        setGroupSelection((prev) => {
            const next = new Set(prev);
            if (next.has(node)) {
                next.delete(node);
            } else {
                next.add(node);
            }
            return next;
        });
    };

    const groupSelectedNodes = () => {
        if (ticked.length < 2) {
            return;
        }
        binding.apply(() => {
            groupNodes(ticked, `Group ${rows.filter((r) => r.kind === 'group').length + 1}`);
        });
        setGroupSelection(new Set());
    };

    const toggleVisible = (system: ParticleSystem) => {
        setHiddenSystems((prev) => {
            const next = new Set(prev);
            if (next.has(system)) {
                next.delete(system);
                system.emitter.visible = true;
            } else {
                next.add(system);
                system.emitter.visible = false;
            }
            return next;
        });
    };

    React.useLayoutEffect(() => {
        const el = bodyRef.current;
        if (!el) return;
        const observer = new ResizeObserver((entries) => {
            const width = entries[0]?.contentRect.width;
            if (width) setBodyWidthPx(Math.max(1, width - LABEL_WIDTH));
        });
        observer.observe(el);
        return () => observer.disconnect();
    }, []);

    const revision = binding.getRevision();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the binding changes in place; its revision says when to recompute
    const rows = useMemo(() => computeTimelineRows(binding), [binding, revision]);
    const timelineSpan = useMemo(() => computeTimelineSpan(rows), [rows]);
    const pxPerSecond = Math.max(1, bodyWidthPx - TIMELINE_INSET - RIGHT_PADDING) / timelineSpan;
    const anyLooping = useMemo(() => rows.some((r) => r.kind === 'track' && r.looping), [rows]);
    const prevElapsedRef = useRef(0);

    React.useEffect(() => {
        if (!playbackEnabled) {
            return;
        }
        let raf: number;
        const tick = () => {
            const state = playbackRef.current;
            const elapsed = getFocusElapsed(state, focusRootId);
            let shown = elapsed;
            if (anyLooping) {
                shown = timelineSpan > 0 ? elapsed % timelineSpan : 0;
            } else if (isFocusFinished(state, focusRootId)) {
                // Park at real simulation time — core may finish before the ruler's worst-case span.
                shown = elapsed;
            } else if (elapsed >= timelineSpan) {
                shown = timelineSpan;
                const justFinishedPlaying =
                    !state.scrubbing && state.stagePlaying && prevElapsedRef.current < timelineSpan;
                if (justFinishedPlaying) {
                    scrubFocusToSettled(binding, renderer, timelineSpan);
                    markFocusFinished(state, focusRootId);
                    setFocusElapsed(state, focusRootId, timelineSpan);
                    pauseFocus(binding);
                    scene.render();
                }
            }
            prevElapsedRef.current = elapsed;
            if (playheadRef.current) {
                playheadRef.current.style.left = `${LABEL_WIDTH + TIMELINE_INSET + shown * pxPerSecond}px`;
            }
            raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(raf);
    }, [
        pxPerSecond,
        timelineSpan,
        anyLooping,
        playbackRef,
        playheadRef,
        focusRootId,
        playbackEnabled,
        binding,
        scene,
        renderer,
    ]);

    const visibleRows = useMemo(() => {
        const visible: typeof rows = [];
        let hideUntilDepth: number | null = null;
        for (const row of rows) {
            if (hideUntilDepth !== null) {
                if (row.depth > hideUntilDepth) continue;
                hideUntilDepth = null;
            }
            if (row.kind === 'group' && collapsedGroups.has(row.node)) {
                hideUntilDepth = row.depth;
            }
            visible.push(row);
        }
        return visible;
    }, [rows, collapsedGroups]);

    const toggleCollapse = (node: TransformNode) => {
        setCollapsedGroups((prev) => {
            const next = new Set(prev);
            if (next.has(node)) {
                next.delete(node);
            } else {
                next.add(node);
            }
            return next;
        });
    };

    const pixelToTime = (clientX: number): number => {
        const rect = bodyRef.current!.getBoundingClientRect();
        const x = clientX - rect.left - LABEL_WIDTH - TIMELINE_INSET;
        return Math.min(timelineSpan, Math.max(0, x / pxPerSecond));
    };

    const applyScrub = (time: number) => {
        const state = playbackRef.current;
        const atEnd = !anyLooping && time >= timelineSpan;
        const shown = atEnd ? timelineSpan : time;
        if (atEnd) {
            scrubFocusToSettled(binding, renderer, timelineSpan);
            markFocusFinished(state, focusRootId);
            pauseFocus(binding);
        } else {
            scrubFocusTo(binding, renderer, time);
            clearFocusFinished(state, focusRootId);
            if (stagePlaying) {
                playFocus(binding);
            }
        }
        setFocusElapsed(state, focusRootId, shown);
        if (playheadRef.current) {
            playheadRef.current.style.left = `${LABEL_WIDTH + TIMELINE_INSET + shown * pxPerSecond}px`;
        }
        scene.render();
    };

    const queueScrub = (clientX: number) => {
        dragRef.current.pendingTime = pixelToTime(clientX);
        if (dragRef.current.raf == null) {
            dragRef.current.raf = requestAnimationFrame(() => {
                dragRef.current.raf = null;
                const t = dragRef.current.pendingTime;
                if (t != null) applyScrub(t);
            });
        }
    };

    const restartFocus = () => {
        restartFocusPlayback(binding, renderer, scene, playbackRef.current);
        if (playheadRef.current) {
            playheadRef.current.style.left = `${LABEL_WIDTH + TIMELINE_INSET}px`;
        }
    };

    const handleStagePlayPause = () =>
        toggleStagePlayback(binding, scene, playbackRef.current, stagePlaying, setStagePlaying);

    const ticks: number[] = [];
    for (let t = 0; t <= timelineSpan; t += pickTickInterval(pxPerSecond)) {
        ticks.push(t);
    }

    const overlayButton: React.CSSProperties = {
        ...buttonStyle,
        padding: '5px 9px',
        minWidth: 32,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
    };

    return (
        <div
            style={{
                ...(docked
                    ? {flex: 1, minHeight: 0}
                    : {flexShrink: 0, height: PANEL_HEIGHT, borderTop: `1px solid ${theme.border}`}),
                background: theme.panelBg,
                display: 'flex',
                flexDirection: 'column',
                fontFamily: theme.font,
                color: theme.text,
            }}
        >
            {(showTransport || ticked.length >= 2) && (
                <div
                    style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        padding: '6px 10px',
                        borderBottom: `1px solid ${theme.border}`,
                    }}
                >
                    {showTransport && (
                        <>
                            <button
                                className="qe-hover"
                                style={{...overlayButton, opacity: playbackEnabled ? 1 : 0.45}}
                                title={stagePlaying ? 'Pause stage preview' : 'Play stage preview'}
                                disabled={!playbackEnabled}
                                onClick={handleStagePlayPause}
                            >
                                {stagePlaying ? (
                                    <PauseIcon style={iconStyle(14)} />
                                ) : (
                                    <PlayIcon style={iconStyle(14)} />
                                )}
                            </button>
                            <button
                                className="qe-hover"
                                style={{...overlayButton, opacity: playbackEnabled ? 1 : 0.45}}
                                title="Step one frame (stage)"
                                disabled={!playbackEnabled || stagePlaying}
                                onClick={() => (playbackRef.current.stepQueued = true)}
                            >
                                <ForwardIcon style={iconStyle(14)} />
                            </button>
                            <button
                                className="qe-hover"
                                style={{...overlayButton, opacity: playbackEnabled ? 1 : 0.45}}
                                title="Restart focused effect only"
                                disabled={!playbackEnabled}
                                onClick={restartFocus}
                            >
                                <ArrowPathIcon style={iconStyle(14)} />
                            </button>
                            <select
                                className="qe-hover"
                                style={{...overlayButton, padding: '5px 4px', opacity: playbackEnabled ? 1 : 0.45}}
                                title="Playback speed"
                                value={speed}
                                disabled={!playbackEnabled}
                                onChange={(e) => {
                                    const next = Number(e.target.value);
                                    playbackRef.current.speed = next;
                                    setSpeed(next);
                                }}
                            >
                                {PLAYBACK_SPEEDS.map((s) => (
                                    <option key={s} value={s}>
                                        ×{s}
                                    </option>
                                ))}
                            </select>
                            <span
                                ref={counterRef}
                                style={{
                                    fontSize: 12,
                                    color: theme.textDim,
                                    fontVariantNumeric: 'tabular-nums',
                                    paddingLeft: 4,
                                    minWidth: 120,
                                }}
                            />
                        </>
                    )}
                    {ticked.length >= 2 && (
                        <button
                            className="qe-hover"
                            style={overlayButton}
                            title="Group the checked rows"
                            onClick={groupSelectedNodes}
                        >
                            <RectangleGroupIcon style={iconStyle(14)} />
                            Group ({ticked.length})
                        </button>
                    )}
                </div>
            )}
            <div ref={bodyRef} style={{position: 'relative', flex: 1, minHeight: 0}}>
                {!playbackEnabled ? (
                    <div
                        style={{
                            position: 'absolute',
                            inset: 0,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            padding: '0 24px',
                            textAlign: 'center',
                            fontSize: 13,
                            color: theme.textDim,
                            lineHeight: 1.5,
                        }}
                    >
                        The focused effect is hidden. Show it in the Scene list to preview playback.
                    </div>
                ) : (
                    <>
                        <div
                            style={{
                                position: 'absolute',
                                top: 0,
                                left: 0,
                                right: 0,
                                height: RULER_HEIGHT,
                                display: 'grid',
                                gridTemplateColumns: `${LABEL_WIDTH}px 1fr`,
                                background: theme.panelBg,
                                zIndex: 2,
                            }}
                        >
                            <div style={{height: RULER_HEIGHT}} />
                            <div
                                className="qe-hover-bg"
                                style={{
                                    position: 'relative',
                                    height: RULER_HEIGHT,
                                    cursor: 'ew-resize',
                                    overflow: 'hidden',
                                }}
                                onPointerDown={(e) => {
                                    playbackRef.current.scrubbing = true;
                                    (e.target as Element).setPointerCapture(e.pointerId);
                                    queueScrub(e.clientX);
                                }}
                                onPointerMove={(e) => {
                                    if (playbackRef.current.scrubbing) queueScrub(e.clientX);
                                }}
                                onPointerUp={(e) => {
                                    playbackRef.current.scrubbing = false;
                                    (e.target as Element).releasePointerCapture?.(e.pointerId);
                                }}
                            >
                                {ticks.map((t) => (
                                    <div
                                        key={t}
                                        style={{
                                            position: 'absolute',
                                            left: TIMELINE_INSET + t * pxPerSecond,
                                            top: 0,
                                            bottom: 0,
                                            borderLeft: `1px solid ${theme.border}`,
                                            fontSize: 10,
                                            color: theme.textDim,
                                            paddingLeft: 3,
                                        }}
                                    >
                                        {t}s
                                    </div>
                                ))}
                            </div>
                        </div>
                        <div
                            style={{
                                position: 'absolute',
                                top: RULER_HEIGHT,
                                left: 0,
                                right: 0,
                                bottom: 0,
                                overflowY: 'auto',
                                overflowX: 'hidden',
                            }}
                        >
                            <div
                                style={{
                                    display: 'grid',
                                    gridTemplateColumns: `${LABEL_WIDTH}px 1fr`,
                                    gridAutoRows: 'min-content',
                                }}
                            >
                                {visibleRows.map((row) => (
                                    <TimelineTrackRow
                                        key={row.node.uniqueId}
                                        row={row}
                                        binding={binding}
                                        selected={row.node === selectedNode}
                                        onSelectNode={onSelectNode}
                                        pxPerSecond={pxPerSecond}
                                        offsetPx={TIMELINE_INSET}
                                        collapsed={row.kind === 'group' && collapsedGroups.has(row.node)}
                                        onToggleCollapse={
                                            row.kind === 'group' ? () => toggleCollapse(row.node) : undefined
                                        }
                                        hidden={row.kind === 'track' && hiddenSystems.has(row.system)}
                                        onToggleVisible={
                                            row.kind === 'track' ? () => toggleVisible(row.system) : undefined
                                        }
                                        groupSelected={groupSelection.has(row.node)}
                                        onToggleGroupSelect={() => toggleGroupSelect(row.node)}
                                    />
                                ))}
                            </div>
                        </div>
                        <div
                            style={{
                                position: 'absolute',
                                top: 0,
                                bottom: 0,
                                left: LABEL_WIDTH,
                                width: 1,
                                background: theme.border,
                                pointerEvents: 'none',
                                zIndex: 3,
                            }}
                        />
                        <div
                            ref={playheadRef}
                            style={{
                                position: 'absolute',
                                top: 0,
                                bottom: 0,
                                left: LABEL_WIDTH + TIMELINE_INSET,
                                width: 1,
                                background: theme.accent,
                                pointerEvents: 'none',
                                zIndex: 3,
                            }}
                        />
                    </>
                )}
            </div>
        </div>
    );
}
