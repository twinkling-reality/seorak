// Branching Swarm DAG and Trace Waterfall Stage (Runs Investigator).
// Features a brushable monochrome activity minimap (arbitrary zoom/pan),
// piecewise-linear active-time idle compression (Active | Wall toggle),
// collapsible compact swimlanes with sticky axis ruler and hover-only DAG
// elbow, content-free Span Inspector Popover (ADR 010), and Tool/File mix strip.

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import type { AnchorRectLike } from '../../components/Tooltip/AnchoredPopover.js';
import SegmentedControl from '../../components/SegmentedControl/SegmentedControl.js';
import { formatElapsedClock } from '../../components/viz/time/timeWindow.js';
import { SwarmFlowGraph } from './SwarmFlowGraph.js';
import type { WaterfallModel, WaterfallSpan } from './runsWaterfallModel.js';
import {
  buildStripSegments,
  computeMinimapGeometry,
  computeRulerTicks,
  computeVisibleIdleCuts,
  formatMsShort,
  MIN_WINDOW_PCT,
  resolveHighlightedEdge,
  selectVisibleTracks,
  TRACK_HEIGHT,
  type ScaleMode,
} from './waterfall/waterfallHelpers.js';
import { WaterfallMinimap } from './waterfall/WaterfallMinimap.js';
import { TrackLabelRow, WaterfallTrackLane } from './waterfall/WaterfallTrackLane.js';
import { WaterfallFooter } from './waterfall/WaterfallFooter.js';
import { WaterfallInspector } from './waterfall/WaterfallInspector.js';
import styles from './ReplayView.module.css';

interface RunsWaterfallProps {
  model: WaterfallModel;
  focusedSessionId: string | null;
  playheadMs: number;
  onPlayheadChange: (ms: number) => void;
  onFocusSession: (sessionId: string) => void;
  externalSelectedSpanId: string | null;
  onClearExternalSpan: () => void;
}

export default function RunsWaterfall({
  model,
  focusedSessionId,
  playheadMs,
  onPlayheadChange,
  onFocusSession,
  externalSelectedSpanId,
  onClearExternalSpan,
}: RunsWaterfallProps) {
  const uid = useId().replace(/:/g, '');
  const rootSessionId = model.tracks[0]?.sessionId ?? null;
  const [scaleMode, setScaleMode] = useState<ScaleMode>(
    model.compressed.hasSignificantIdle ? 'active' : 'wall',
  );
  const [winStartPct, setWinStartPct] = useState(0);
  const [winEndPct, setWinEndPct] = useState(100);
  const [showAllTracks, setShowAllTracks] = useState(false);
  const [hoveredTrackId, setHoveredTrackId] = useState<string | null>(null);
  const [inspected, setInspected] = useState<{
    span: WaterfallSpan;
    rect: AnchorRectLike;
  } | null>(null);

  const canvasRef = useRef<HTMLDivElement>(null);
  const rulerRef = useRef<HTMLDivElement>(null);
  const [rulerWidth, setRulerWidth] = useState(560);

  useEffect(() => {
    const el = rulerRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.getBoundingClientRect().width;
      if (w > 0) setRulerWidth(w);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    setWinStartPct(0);
    setWinEndPct(100);
    setShowAllTracks(false);
    setInspected(null);
    setScaleMode(model.compressed.hasSignificantIdle ? 'active' : 'wall');
  }, [rootSessionId, model.compressed.hasSignificantIdle]);

  const effectiveMode: ScaleMode =
    scaleMode === 'active' && model.compressed.hasSignificantIdle ? 'active' : 'wall';

  const totalSpanMs = model.totalSpanMs;
  const winSpanPct = Math.max(MIN_WINDOW_PCT, winEndPct - winStartPct);
  const isZoomed = winStartPct > 0.15 || winEndPct < 99.85;
  const zoomFactor = 100 / winSpanPct;

  const globalPctForMs = useCallback(
    (ms: number) => {
      if (effectiveMode === 'active') return model.compressed.msToPct(ms);
      return totalSpanMs <= 0 ? 0 : (ms / totalSpanMs) * 100;
    },
    [effectiveMode, model.compressed, totalSpanMs],
  );

  const msForGlobalPct = useCallback(
    (pct: number) => {
      if (effectiveMode === 'active') return model.compressed.pctToMs(pct);
      return (pct / 100) * totalSpanMs;
    },
    [effectiveMode, model.compressed, totalSpanMs],
  );

  const fracForMs = useCallback(
    (ms: number) => {
      const gPct = globalPctForMs(ms);
      return ((gPct - winStartPct) / winSpanPct) * 100;
    },
    [globalPctForMs, winStartPct, winSpanPct],
  );

  const viewPctForGlobal = useCallback(
    (gPct: number) => ((gPct - winStartPct) / winSpanPct) * 100,
    [winStartPct, winSpanPct],
  );

  const msForViewRatio = useCallback(
    (ratio: number) => {
      const clamped = Math.max(0, Math.min(1, ratio));
      const gPct = winStartPct + clamped * winSpanPct;
      return Math.round(msForGlobalPct(gPct));
    },
    [winStartPct, winSpanPct, msForGlobalPct],
  );

  useEffect(() => {
    if (!externalSelectedSpanId) return;
    let found: WaterfallSpan | null = null;
    for (const track of model.tracks) {
      const hit = track.spans.find((s) => s.id === externalSelectedSpanId);
      if (hit) {
        found = hit;
        break;
      }
    }
    if (found) {
      const btn = canvasRef.current?.querySelector<HTMLElement>(
        `[data-span-id="${CSS.escape(found.id)}"]`,
      );
      const rect = (btn ?? canvasRef.current)?.getBoundingClientRect();
      if (rect) {
        setInspected({
          span: found,
          rect: {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
          },
        });
      }
    }
    onClearExternalSpan();
  }, [externalSelectedSpanId, model.tracks, onClearExternalSpan]);

  const { visibleTracks, hiddenTrackCount } = useMemo(
    () => selectVisibleTracks(model.tracks, showAllTracks, focusedSessionId),
    [model.tracks, showAllTracks, focusedSessionId],
  );

  const visibleIndexById = useMemo(() => {
    const map = new Map<string, number>();
    visibleTracks.forEach((t, idx) => map.set(t.sessionId, idx));
    return map;
  }, [visibleTracks]);

  const visibleIdleCuts = useMemo(
    () =>
      computeVisibleIdleCuts(
        effectiveMode,
        model.compressed.gaps,
        viewPctForGlobal,
        rulerWidth,
      ),
    [effectiveMode, model.compressed.gaps, viewPctForGlobal, rulerWidth],
  );

  const rulerTicks = useMemo(
    () =>
      computeRulerTicks({
        effectiveMode,
        winStartPct,
        winEndPct,
        winSpanPct,
        msForGlobalPct,
        fracForMs,
        timeline: model.timeline,
        gaps: model.compressed.gaps,
        visibleIdleCuts,
        rulerWidth,
      }),
    [
      effectiveMode,
      winStartPct,
      winEndPct,
      winSpanPct,
      msForGlobalPct,
      fracForMs,
      model.timeline,
      model.compressed.gaps,
      visibleIdleCuts,
      rulerWidth,
    ],
  );

  const minimapGeometry = useMemo(
    () => computeMinimapGeometry(model.minimapBuckets, globalPctForMs),
    [model.minimapBuckets, globalPctForMs],
  );

  const handleWindowChange = useCallback((startPct: number, endPct: number) => {
    setWinStartPct(startPct);
    setWinEndPct(endPct);
  }, []);

  const zoomBy = (factor: number) => {
    const center = (winStartPct + winEndPct) / 2;
    const nextSpan = Math.max(MIN_WINDOW_PCT, Math.min(100, winSpanPct / factor));
    if (nextSpan >= 99.5) {
      setWinStartPct(0);
      setWinEndPct(100);
      return;
    }
    const nextStart = Math.max(0, Math.min(100 - nextSpan, center - nextSpan / 2));
    setWinStartPct(nextStart);
    setWinEndPct(nextStart + nextSpan);
  };

  const handleRulerClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = (event.clientX - rect.left) / rect.width;
    onPlayheadChange(msForViewRatio(ratio));
  };

  const handleSpanClick = useCallback(
    (span: WaterfallSpan, event: ReactMouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      const rect = event.currentTarget.getBoundingClientRect();
      onPlayheadChange(span.startMs);
      onFocusSession(span.sessionId);
      setInspected({
        span,
        rect: {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        },
      });
    },
    [onPlayheadChange, onFocusSession],
  );

  const playheadPct = fracForMs(playheadMs);
  const playheadVisible = playheadPct >= 0 && playheadPct <= 100;
  const minimapPlayheadPct = globalPctForMs(playheadMs);
  const totalCanvasHeight = Math.max(TRACK_HEIGHT, visibleTracks.length * TRACK_HEIGHT);

  const activeAtPlayhead = useMemo(
    () =>
      model.tracks.filter((t) => playheadMs >= t.startMs && playheadMs <= t.endMs).length,
    [model.tracks, playheadMs],
  );

  const highlightedEdge = useMemo(
    () =>
      resolveHighlightedEdge(
        hoveredTrackId,
        focusedSessionId,
        visibleIndexById,
        model.edges,
        model.tracks,
      ),
    [hoveredTrackId, focusedSessionId, visibleIndexById, model.edges, model.tracks],
  );

  const toolSegments = useMemo(() => buildStripSegments(model.toolBreakdown, 4), [model.toolBreakdown]);
  const fileSegments = useMemo(() => buildStripSegments(model.fileBreakdown, 4), [model.fileBreakdown]);
  const totalToolCalls = useMemo(
    () => model.toolBreakdown.reduce((sum, b) => sum + b.count, 0),
    [model.toolBreakdown],
  );
  const totalFileTouches = useMemo(
    () => model.fileBreakdown.reduce((sum, b) => sum + b.count, 0),
    [model.fileBreakdown],
  );

  return (
    <section className={styles.waterfallCard} aria-label="Trace waterfall and swarm timeline">
      <div className={styles.waterfallToolbar}>
        <div className={styles.playheadSummary}>
          <span className={styles.playheadClock}>
            {formatElapsedClock(playheadMs, totalSpanMs)}
          </span>
          <span className={styles.playheadTotal}>
            / {formatElapsedClock(totalSpanMs, totalSpanMs)}
          </span>
          {effectiveMode === 'active' ? (
            <>
              <span className={styles.toolbarSep} aria-hidden="true">|</span>
              <span className={styles.mutedMeta}>
                {formatMsShort(model.compressed.activeDurationMs)} active
              </span>
            </>
          ) : null}
          <span className={styles.toolbarSep} aria-hidden="true">|</span>
          <span className={styles.mutedMeta}>{activeAtPlayhead} running</span>
          {model.edges.length > 0 ? (
            <>
              <span className={styles.toolbarSep} aria-hidden="true">|</span>
              <span className={styles.mutedMeta}>
                {model.edges.length} {model.edges.length === 1 ? 'branch' : 'branches'}
              </span>
            </>
          ) : null}
        </div>

        <div className={styles.waterfallControls}>
          {model.compressed.hasSignificantIdle ? (
            <SegmentedControl<'active' | 'wall'>
              value={effectiveMode}
              onChange={(next) => {
                setScaleMode(next);
                setWinStartPct(0);
                setWinEndPct(100);
              }}
              size="sm"
              ariaLabel="Time axis mode"
              options={[
                {
                  value: 'active',
                  label: 'Active',
                  title: 'Compress long idle stretches into cut bands',
                },
                {
                  value: 'wall',
                  label: 'Wall',
                  title: 'Show proportional wall-clock time',
                },
              ]}
            />
          ) : null}

          <div className={styles.zoomGroup} role="group" aria-label="Timeline zoom">
            <button
              type="button"
              className={`${styles.zoomBtn} ${!isZoomed ? styles.zoomBtnActive : ''}`}
              onClick={() => {
                setWinStartPct(0);
                setWinEndPct(100);
              }}
              aria-label="Reset timeline zoom"
            >
              {isZoomed ? `${zoomFactor >= 10 ? Math.round(zoomFactor) : zoomFactor.toFixed(1)}x Reset` : 'Fit'}
            </button>
            <button
              type="button"
              className={styles.zoomBtn}
              disabled={!isZoomed}
              onClick={() => zoomBy(0.5)}
              aria-label="Zoom out"
            >
              -
            </button>
            <button
              type="button"
              className={styles.zoomBtn}
              disabled={winSpanPct <= MIN_WINDOW_PCT * 1.05}
              onClick={() => zoomBy(2)}
              aria-label="Zoom in"
            >
              +
            </button>
          </div>
        </div>
      </div>

      {model.tracks.length > 1 ? (
        <SwarmFlowGraph
          model={model}
          focusedSessionId={focusedSessionId}
          hoveredTrackId={hoveredTrackId}
          onHoverTrack={setHoveredTrackId}
          onFocusSession={onFocusSession}
          globalPctForMs={globalPctForMs}
        />
      ) : null}

      <WaterfallMinimap
        uid={uid}
        effectiveMode={effectiveMode}
        gaps={model.compressed.gaps}
        minimapGeometry={minimapGeometry}
        winStartPct={winStartPct}
        winEndPct={winEndPct}
        winSpanPct={winSpanPct}
        isZoomed={isZoomed}
        minimapPlayheadPct={minimapPlayheadPct}
        msForGlobalPct={msForGlobalPct}
        onWindowChange={handleWindowChange}
        onPlayheadChange={onPlayheadChange}
      />

      <div className={styles.waterfallViewport}>
        <div className={styles.rulerRow}>
          <div className={styles.trackHeaderCell}>
            Track ({model.tracks.length})
          </div>
          <div
            ref={rulerRef}
            className={styles.rulerTrack}
            onClick={handleRulerClick}
            role="slider"
            tabIndex={0}
            aria-label="Scrub timeline playhead"
            aria-valuemin={0}
            aria-valuemax={Math.round(totalSpanMs)}
            aria-valuenow={Math.round(playheadMs)}
            onKeyDown={(e) => {
              const step = Math.max(1_000, Math.round((totalSpanMs * (winSpanPct / 100)) * 0.05));
              if (e.key === 'ArrowRight') {
                e.preventDefault();
                onPlayheadChange(Math.min(totalSpanMs, playheadMs + step));
              } else if (e.key === 'ArrowLeft') {
                e.preventDefault();
                onPlayheadChange(Math.max(0, playheadMs - step));
              }
            }}
          >
            {rulerTicks.map((tick) => {
              if (tick.leftPct < -1 || tick.leftPct > 101) return null;
              const alignStyle =
                tick.leftPct <= 5
                  ? { left: `${Math.max(0, tick.leftPct)}%`, transform: 'translateX(0)', paddingLeft: '4px' }
                  : tick.leftPct >= 92
                    ? { left: `${Math.min(100, tick.leftPct)}%`, transform: 'translateX(-100%)', paddingRight: '4px' }
                    : { left: `${tick.leftPct}%` };
              return (
                <span key={tick.key} className={styles.rulerTick} style={alignStyle}>
                  {tick.label}
                </span>
              );
            })}

            {visibleIdleCuts.map(({ gap, midView }) => (
              <button
                key={`cut-lbl-${gap.id}`}
                type="button"
                className={styles.idleCutPill}
                style={{ left: `${midView}%` }}
                title={`${formatMsShort(gap.durationMs)} idle compressed. Click to switch to Wall clock.`}
                onClick={(e) => {
                  e.stopPropagation();
                  setScaleMode('wall');
                  setWinStartPct(0);
                  setWinEndPct(100);
                }}
              >
                {formatMsShort(gap.durationMs)}
              </button>
            ))}

            {playheadVisible ? (
              <span
                className={styles.playheadKnob}
                style={{ left: `${playheadPct}%` }}
                aria-hidden="true"
              />
            ) : null}
          </div>
        </div>

        <div
          className={styles.tracksWrapper}
          ref={canvasRef}
          onMouseLeave={() => setHoveredTrackId(null)}
        >
          <div className={styles.tracksColumn}>
            {visibleTracks.map((track) => (
              <TrackLabelRow
                key={track.sessionId}
                track={track}
                focused={track.sessionId === focusedSessionId}
                hovered={track.sessionId === hoveredTrackId}
                onHover={() => setHoveredTrackId(track.sessionId)}
                onSelect={() => onFocusSession(track.sessionId)}
              />
            ))}
          </div>

          <div
            className={styles.timelineCanvas}
            style={{ minHeight: `${totalCanvasHeight}px` }}
            onClick={handleRulerClick}
          >
            {rulerTicks.map((tick) => {
              if (tick.leftPct < 0 || tick.leftPct > 100) return null;
              return (
                <span
                  key={`g-${tick.key}`}
                  className={styles.gridHairline}
                  style={{ left: `${tick.leftPct}%` }}
                  aria-hidden="true"
                />
              );
            })}

            {effectiveMode === 'active'
              ? model.compressed.gaps.map((gap) => {
                  const left = viewPctForGlobal(gap.xStartPct);
                  const right = viewPctForGlobal(gap.xEndPct);
                  if (right < 0 || left > 100) return null;
                  const cLeft = Math.max(0, left);
                  const cWidth = Math.max(0.6, Math.min(100, right) - cLeft);
                  return (
                    <span
                      key={gap.id}
                      className={styles.idleCutBand}
                      style={{ left: `${cLeft}%`, width: `${cWidth}%` }}
                      title={`${formatMsShort(gap.durationMs)} idle compressed`}
                      aria-hidden="true"
                    />
                  );
                })
              : null}

            {highlightedEdge ? (
              <svg
                className={styles.dagOverlay}
                viewBox={`0 0 1000 ${totalCanvasHeight}`}
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                {(() => {
                  const pct = fracForMs(highlightedEdge.atMs);
                  if (pct < -5 || pct > 105) return null;
                  const x = Math.max(0, Math.min(1000, pct * 10));
                  const parentY = highlightedEdge.fromIdx * TRACK_HEIGHT + TRACK_HEIGHT / 2;
                  const childY = highlightedEdge.toIdx * TRACK_HEIGHT + TRACK_HEIGHT / 2;
                  return (
                    <g>
                      <path
                        d={`M ${x} ${parentY} L ${x} ${childY} L ${Math.min(1000, x + 14)} ${childY}`}
                        fill="none"
                        stroke="var(--accent)"
                        strokeWidth={1.5}
                        vectorEffect="non-scaling-stroke"
                      />
                      <circle cx={x} cy={parentY} r={2.5} fill="var(--accent)" />
                    </g>
                  );
                })()}
              </svg>
            ) : null}

            {visibleTracks.map((track) => (
              <WaterfallTrackLane
                key={`lane-${track.sessionId}`}
                track={track}
                focused={track.sessionId === focusedSessionId}
                effectiveMode={effectiveMode}
                compressedGaps={model.compressed.gaps}
                selectedSpanId={inspected?.span.id ?? null}
                fracForMs={fracForMs}
                onHoverTrack={setHoveredTrackId}
                onSpanClick={handleSpanClick}
                onPlayheadChange={onPlayheadChange}
                onFocusSession={onFocusSession}
              />
            ))}

            {playheadVisible ? (
              <span
                className={styles.playheadLine}
                style={{ left: `${playheadPct}%` }}
                aria-hidden="true"
              />
            ) : null}
          </div>
        </div>
      </div>

      <WaterfallFooter
        totalTracks={model.tracks.length}
        visibleTrackCount={visibleTracks.length}
        hiddenTrackCount={hiddenTrackCount}
        showAllTracks={showAllTracks}
        onToggleShowAllTracks={() => setShowAllTracks((v) => !v)}
        concurrencyPathD={minimapGeometry.concD}
        toolSegments={toolSegments}
        fileSegments={fileSegments}
        totalToolCalls={totalToolCalls}
        totalFileTouches={totalFileTouches}
      />

      <WaterfallInspector
        inspected={inspected}
        totalSpanMs={totalSpanMs}
        onClose={() => setInspected(null)}
      />
    </section>
  );
}
