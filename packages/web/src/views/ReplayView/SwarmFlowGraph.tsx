import { useId, useMemo, useState, type CSSProperties } from 'react';
import clsx from 'clsx';
import type { WaterfallModel, WaterfallTrack } from './runsWaterfallModel.js';
import styles from './SwarmFlowGraph.module.css';

interface SwarmFlowGraphProps {
  model: WaterfallModel;
  focusedSessionId: string | null;
  hoveredTrackId: string | null;
  onHoverTrack: (sessionId: string | null) => void;
  onFocusSession: (sessionId: string) => void;
  globalPctForMs: (ms: number) => number;
}

const MAX_NODES = 6;
const VIEW_W = 840;
const PAD_L = 32;
const PAD_R = 18;
const PAD_TOP = 12;
const ROW_H = 46;
const NODE_H = 34;
const MIN_NODE_W = 148;

type BranchTone = 'sky' | 'lavender' | 'emerald' | 'amber' | 'aqua';
const BRANCH_TONES: ReadonlyArray<BranchTone> = ['sky', 'lavender', 'emerald', 'amber', 'aqua'];

function fmtDurShort(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const sec = ms / 1_000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const min = Math.floor(sec / 60);
  if (min >= 60) {
    const hrs = Math.floor(min / 60);
    const rem = min % 60;
    return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
  }
  const rem = Math.round(sec % 60);
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

function trackMixProportions(track: WaterfallTrack): {
  edit: number;
  verify: number;
  tool: number;
  error: number;
} {
  let edit = 0;
  let verify = 0;
  let tool = 0;
  let error = 0;
  for (const sp of track.spans) {
    if (sp.source === 'gap') continue;
    if (sp.errored) error += 1;
    else if (sp.kind === 'edit') edit += 1;
    else if (sp.kind === 'verify') verify += 1;
    else tool += 1;
  }
  const sum = Math.max(1, edit + verify + tool + error);
  return {
    edit: edit / sum,
    verify: verify / sum,
    tool: tool / sum,
    error: error / sum,
  };
}

/**
 * Interactive Branching Swarm Flow Canvas inspired by Flo Hoeller's Agent
 * Investigation run diagram:
 * - Subtle architectural dot-grid canvas with time flowing left to right.
 * - Root orchestrator capsule forking via smooth curved subway-map Bezier
 *   elbows into pastel-tinted subagent branch capsules positioned at their
 *   real start-to-end execution spans.
 * - Animated luminous flow pulses along active/focused fork connectors.
 * - Bidirectional hover and click focus synchronized with the waterfall below.
 */
export function SwarmFlowGraph({
  model,
  focusedSessionId,
  hoveredTrackId,
  onHoverTrack,
  onFocusSession,
  globalPctForMs,
}: SwarmFlowGraphProps) {
  const uid = useId().replace(/:/g, '');
  const [localHover, setLocalHover] = useState<string | null>(null);

  const activeHover = hoveredTrackId ?? localHover;

  const { nodes, edges, viewH, hiddenCount, liveCount, errorSum } = useMemo(() => {
    const root = model.tracks[0];
    if (!root) {
      return { nodes: [], edges: [], viewH: 100, hiddenCount: 0, liveCount: 0, errorSum: 0 };
    }
    const children = model.tracks.slice(1);
    const rankedChildren = [...children].sort((a, b) => {
      const aFoc = a.sessionId === focusedSessionId ? 1 : 0;
      const bFoc = b.sessionId === focusedSessionId ? 1 : 0;
      if (aFoc !== bFoc) return bFoc - aFoc;
      if (a.errorCount !== b.errorCount) return b.errorCount - a.errorCount;
      return b.toolCallCount - a.toolCallCount || b.durationMs - a.durationMs;
    });
    const keepIds = new Set(rankedChildren.slice(0, MAX_NODES - 1).map((t) => t.sessionId));
    const shown = [root, ...children.filter((t) => keepIds.has(t.sessionId))];
    const hidden = Math.max(0, model.tracks.length - shown.length);

    const plotW = VIEW_W - PAD_L - PAD_R;
    const byId = new Map<string, number>();
    shown.forEach((t, idx) => byId.set(t.sessionId, idx));

    const builtNodes = shown.map((track, idx) => {
      const p0 = Math.max(0, Math.min(92, globalPctForMs(track.startMs)));
      const p1 = Math.max(p0 + 4, Math.min(100, globalPctForMs(track.endMs)));
      const rawX = PAD_L + (p0 / 100) * plotW;
      const rawW = ((p1 - p0) / 100) * plotW;
      const w = Math.min(plotW, Math.max(MIN_NODE_W, rawW));
      const x = Math.max(PAD_L, Math.min(VIEW_W - PAD_R - w, rawX));
      const y = PAD_TOP + idx * ROW_H;
      const isLive = track.status === 'active' || track.status === 'waiting';
      const tone: BranchTone = BRANCH_TONES[idx % BRANCH_TONES.length]!;
      const mix = trackMixProportions(track);
      return {
        track,
        idx,
        x,
        y,
        w,
        cy: y + NODE_H / 2,
        isRoot: idx === 0,
        isLive,
        tone,
        mix,
      };
    });

    const builtEdges = builtNodes
      .slice(1)
      .map((child) => {
        const parentIdx =
          child.track.parentSessionId && byId.has(child.track.parentSessionId)
            ? byId.get(child.track.parentSessionId)!
            : 0;
        const parent = builtNodes[parentIdx]!;
        const forkPct = Math.max(0, Math.min(98, globalPctForMs(child.track.startMs)));
        const rawForkX = PAD_L + (forkPct / 100) * plotW;
        const forkX = Math.max(parent.x + 12, Math.min(parent.x + parent.w - 10, rawForkX));
        const startY = parent.y + NODE_H;
        const endX = child.x;
        const endY = child.cy;
        // When a child spawns right at parent t=0, route via a crisp left-rail subway elbow
        // so the connector never grazes the left edge of the branch capsule.
        let path: string;
        let anchorStartX = forkX;
        let anchorStartY = startY;
        if (Math.abs(forkX - endX) < 18) {
          const railX = Math.max(10, endX - 16);
          anchorStartX = parent.x;
          anchorStartY = parent.cy + 6;
          path = `M ${anchorStartX.toFixed(1)} ${anchorStartY.toFixed(1)} C ${railX.toFixed(1)} ${anchorStartY.toFixed(1)}, ${railX.toFixed(1)} ${endY.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`;
        } else {
          const elbowX = Math.max(PAD_L + 6, Math.min(forkX, endX - 18));
          path =
            endX - elbowX >= 14
              ? `M ${forkX.toFixed(1)} ${startY.toFixed(1)} C ${forkX.toFixed(1)} ${(endY - 4).toFixed(1)}, ${elbowX.toFixed(1)} ${endY.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`
              : `M ${forkX.toFixed(1)} ${startY.toFixed(1)} C ${forkX.toFixed(1)} ${((startY + endY) / 2).toFixed(1)}, ${(endX - 14).toFixed(1)} ${endY.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`;
        }
        return {
          id: `${parent.track.sessionId}-${child.track.sessionId}`,
          parentId: parent.track.sessionId,
          childId: child.track.sessionId,
          forkX: anchorStartX,
          startY: anchorStartY,
          endX,
          endY,
          path,
          isLive: child.isLive,
          hasError: child.track.errorCount > 0,
        };
      });

    const h = PAD_TOP + builtNodes.length * ROW_H + 8;
    const live = model.tracks.filter(
      (t) => t.status === 'active' || t.status === 'waiting',
    ).length;
    const errs = model.tracks.reduce((s, t) => s + t.errorCount, 0);

    return {
      nodes: builtNodes,
      edges: builtEdges,
      viewH: h,
      hiddenCount: hidden,
      liveCount: live,
      errorSum: errs,
    };
  }, [model.tracks, focusedSessionId, globalPctForMs]);

  if (nodes.length <= 1) return null;

  return (
    <div className={styles.frame} aria-label="Swarm execution branch flow">
      <div className={styles.header}>
        <div className={styles.headerLeft}>
          <span className={styles.flowIcon} aria-hidden="true">
            <svg width="13" height="13" viewBox="0 0 14 14" fill="none">
              <circle cx="3" cy="3" r="2" fill="var(--viz-series)" />
              <circle cx="11" cy="5" r="2" fill="var(--viz-cat-data)" />
              <circle cx="11" cy="11" r="2" fill="var(--viz-cat-test)" />
              <path
                d="M5 3H7.5C8.5 3 9 3.6 9 4.5V9.5C9 10.4 9.5 11 10.5 11H9M5 3V5H9"
                stroke="var(--border-strong)"
                strokeWidth="1.2"
                strokeLinecap="round"
              />
            </svg>
          </span>
          <span className={styles.title}>Swarm Branch Flow</span>
          <span className={styles.metaPill}>{model.tracks.length} tracks</span>
          {liveCount > 0 ? (
            <span className={clsx(styles.metaPill, styles.metaLive)}>
              {liveCount} live
            </span>
          ) : null}
          {errorSum > 0 ? (
            <span className={clsx(styles.metaPill, styles.metaErr)}>
              {errorSum} {errorSum === 1 ? 'error' : 'errors'}
            </span>
          ) : null}
        </div>
        <span className={styles.hint}>
          {hiddenCount > 0 ? `+${hiddenCount} more in waterfall` : 'Click a branch to focus'}
        </span>
      </div>

      <div
        className={styles.canvas}
        onMouseLeave={() => {
          setLocalHover(null);
          onHoverTrack(null);
        }}
      >
        <svg
          className={styles.svg}
          viewBox={`0 0 ${VIEW_W} ${viewH}`}
          role="img"
          aria-label={`Swarm tree with ${model.tracks.length} tracks`}
        >
          <defs>
            <filter id={`${uid}-pulse`} x="-30%" y="-30%" width="160%" height="160%">
              <feGaussianBlur stdDeviation="2.2" />
            </filter>
          </defs>

          {/* Curved subway-map parent-to-branch fork connectors */}
          {edges.map((edge, idx) => {
            const isHighlighted =
              activeHover === edge.childId ||
              activeHover === edge.parentId ||
              focusedSessionId === edge.childId;
            const dimmed = activeHover != null && !isHighlighted;
            return (
              <g
                key={edge.id}
                className={clsx(styles.edgeGroup, dimmed && styles.dimmed)}
              >
                <path
                  d={edge.path}
                  fill="none"
                  className={clsx(
                    styles.edgePath,
                    isHighlighted && styles.edgePathActive,
                    edge.hasError && !isHighlighted && styles.edgePathErr,
                  )}
                  style={{ '--edge-delay': `${idx * 70}ms` } as CSSProperties}
                />
                {edge.isLive || isHighlighted ? (
                  <path
                    d={edge.path}
                    fill="none"
                    className={styles.edgeFlowPulse}
                    filter={`url(#${uid}-pulse)`}
                  />
                ) : null}
                <circle
                  cx={edge.forkX}
                  cy={edge.startY}
                  r={isHighlighted ? 3.4 : 2.6}
                  className={clsx(styles.junctionDot, isHighlighted && styles.junctionDotActive)}
                />
                <circle
                  cx={edge.endX}
                  cy={edge.endY}
                  r={isHighlighted ? 3.4 : 2.6}
                  className={clsx(styles.junctionDot, isHighlighted && styles.junctionDotActive)}
                />
              </g>
            );
          })}

          {/* Pastel-tinted branch execution capsules */}
          {nodes.map((node, idx) => {
            const isFocused = focusedSessionId === node.track.sessionId;
            const isHovered = activeHover === node.track.sessionId;
            const dimmed = activeHover != null && !isHovered;
            const hasErr = node.track.errorCount > 0;
            const stripeY = node.y + NODE_H - 4;
            const innerW = Math.max(20, node.w - 16);
            const editW = innerW * node.mix.edit;
            const verifyW = innerW * node.mix.verify;
            const toolW = innerW * node.mix.tool;
            const errW = innerW * node.mix.error;
            const roleTag = node.isRoot ? 'Root' : 'Branch';
            const metaText = `${fmtDurShort(node.track.durationMs)}  ${node.track.toolCallCount} tools`;
            const errText = hasErr ? `${node.track.errorCount} err` : null;

            return (
              <g
                key={node.track.sessionId}
                role="button"
                tabIndex={0}
                className={clsx(
                  styles.nodeGroup,
                  styles[`tone_${node.tone}`],
                  hasErr && styles.nodeHasErr,
                  isFocused && styles.nodeFocused,
                  isHovered && styles.nodeHovered,
                  dimmed && styles.dimmed,
                )}
                style={{ '--node-delay': `${idx * 55}ms` } as CSSProperties}
                onMouseEnter={() => {
                  setLocalHover(node.track.sessionId);
                  onHoverTrack(node.track.sessionId);
                }}
                onClick={() => onFocusSession(node.track.sessionId)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onFocusSession(node.track.sessionId);
                  }
                }}
                aria-label={`${node.track.agentLabel} ${roleTag}: ${fmtDurShort(node.track.durationMs)}, ${node.track.toolCallCount} tools`}
              >
                <rect
                  x={node.x}
                  y={node.y}
                  width={node.w}
                  height={NODE_H}
                  rx={10}
                  className={styles.nodeRect}
                />

                {/* Top row: agent name + role + live/error metadata (zero decorative colored dots) */}
                <text
                  x={node.x + 12}
                  y={node.y + 14.5}
                  className={styles.nodeName}
                >
                  {node.w >= 210
                    ? `${node.track.agentLabel} (${roleTag})`
                    : node.track.agentLabel}
                </text>

                {errText && node.w >= 156 ? (
                  <text
                    x={node.x + node.w - 10}
                    y={node.y + 14.5}
                    textAnchor="end"
                    className={styles.nodeErrText}
                  >
                    {errText}
                  </text>
                ) : node.isLive && node.w >= 156 ? (
                  <text
                    x={node.x + node.w - 10}
                    y={node.y + 14.5}
                    textAnchor="end"
                    className={styles.nodeLiveText}
                  >
                    live
                  </text>
                ) : null}

                {/* Second row: concise timing + tool count */}
                <text
                  x={node.x + 12}
                  y={node.y + 26}
                  className={styles.nodeMeta}
                >
                  {metaText}
                </text>

                {/* Embedded bottom micro-ribbon encoding Edit / Tool / Verify / Error mix */}
                <g opacity={0.85} aria-hidden="true">
                  <rect
                    x={node.x + 8}
                    y={stripeY}
                    width={Math.max(0, editW)}
                    height={2.5}
                    rx={1.2}
                    fill="var(--viz-cat-data)"
                  />
                  <rect
                    x={node.x + 8 + editW}
                    y={stripeY}
                    width={Math.max(0, toolW)}
                    height={2.5}
                    rx={1.2}
                    fill="var(--viz-cat-source)"
                  />
                  <rect
                    x={node.x + 8 + editW + toolW}
                    y={stripeY}
                    width={Math.max(0, verifyW)}
                    height={2.5}
                    rx={1.2}
                    fill="var(--status-clean)"
                  />
                  <rect
                    x={node.x + 8 + editW + toolW + verifyW}
                    y={stripeY}
                    width={Math.max(0, errW)}
                    height={2.5}
                    rx={1.2}
                    fill="var(--status-blocked)"
                  />
                </g>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

export default SwarmFlowGraph;
