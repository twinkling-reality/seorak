import { useCallback, useMemo, useState } from 'react';
import {
  FOOTPRINT_LAYERS,
  RESOURCE_READ_LIMITS,
  type CapacityReading,
  type FootprintReading,
  type LayerTotals,
} from '@seorak/types';

import { formatRelativeTime } from '../../lib/relativeTime.js';
import { navigate, navigateToDetail } from '../../lib/router.js';
import Treemap, { type TreemapItem } from '../../components/viz/compare/Treemap.js';
import { AnimatedNumber } from '../../components/viz/living/AnimatedNumber.js';
import {
  ContextMapGrid,
  type ContextMapTile,
  type ContextTileTone,
} from '../../components/viz/living/ContextMapGrid.js';
import {
  DRAINED_LAYER_WORDS,
  LAYER_WORDS,
  NOT_MEASURED_YET,
  formatBytes,
  layerCell,
  machineKindWords,
  toolWords,
} from './footprintCopy.js';
import styles from './FootprintView.module.css';

/** The most projects one reading holds, largest first. */
const PROJECTS_MAX = RESOURCE_READ_LIMITS.footprintProjectsMax;

interface TreemapTile {
  id: string;
  label: string;
  bytes: number;
  safeBytes: number;
  needsReviewBytes: number;
  kind: 'bedrock' | 'sediment' | 'surface' | 'water' | 'machine' | 'other' | 'free';
}

function capacityVerdictLabel(verdict: CapacityReading['verdict']): string {
  switch (verdict) {
    case 'go':
      return 'Headroom Clear';
    case 'go_reduced':
      return 'Reduced Headroom';
    case 'wait':
      return 'Wait Before Spawning';
    default:
      return 'Headroom Unknown';
  }
}

function capacityReasonLabel(reason: string): string {
  switch (reason) {
    case 'memory_pressure_warn':
      return 'memory pressure elevated';
    case 'memory_pressure_critical':
      return 'memory pressure critical';
    case 'memory_below_reserve':
      return 'available memory below reserve';
    case 'swap_growing':
      return 'swap usage growing';
    case 'swap_high':
      return 'swap usage high';
    case 'load_past_cores':
      return 'CPU load past logical cores';
    case 'sustained_saturation':
      return 'sustained CPU saturation';
    case 'disk_below_floor':
      return 'free disk space below safety floor';
    case 'idle_sessions_holding_memory':
      return 'idle sessions holding memory';
    case 'mcp_servers_per_session':
      return 'multiple MCP servers per session';
    case 'unobserved':
      return 'machine stats not yet observed';
    default:
      return reason.replace(/_/g, ' ');
  }
}

function Cell({ totals }: { totals: LayerTotals }) {
  const cell = layerCell(totals);
  const reviewBytes = totals.needsReviewBytes ?? 0;
  return (
    <>
      <span className={styles.cellValue}>{cell.value}</span>
      {cell.note ? <span className={styles.cellNote}>{cell.note}</span> : null}
      {reviewBytes > 0 ? (
        <span className={styles.cellReviewNote}>{formatBytes(reviewBytes)} needs review</span>
      ) : null}
    </>
  );
}

/** The last day's drains, newest first, named by where they happened. */
function Drained({ footprint }: { footprint: FootprintReading }) {
  const [expanded, setExpanded] = useState(false);
  if (footprint.drained.length === 0) return null;
  const names = new Map(footprint.projects.map((p) => [p.projectRef, p.project]));
  const ordered = [...footprint.drained].sort((a, b) => b.at.localeCompare(a.at));
  const shown = expanded ? ordered : ordered.slice(0, 3);
  const totalFreed = ordered.reduce((acc, d) => acc + d.bytesFreed, 0);

  return (
    <div className={styles.drainedBlock}>
      <div className={styles.drainedHeader}>
        <span className={styles.drainedTitle}>
          Recent Drains ({formatBytes(totalFreed)} freed)
        </span>
        {ordered.length > 3 ? (
          <button
            type="button"
            className={styles.drawerToggle}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? 'Show Fewer' : `Audit Log (${ordered.length})`}
          </button>
        ) : null}
      </div>
      <ul className={styles.drained} data-footprint-drained>
        {shown.map((d) => {
          const where = d.projectRef ? `in ${names.get(d.projectRef) ?? 'a project'}` : 'on this machine';
          const when = formatRelativeTime(d.at);
          return (
            <li key={`${d.at}-${d.projectRef ?? 'machine'}-${d.layer}`}>
              Freed {formatBytes(d.bytesFreed)} of {DRAINED_LAYER_WORDS[d.layer] ?? d.layer} {where}
              {when ? `, ${when}` : ''}.
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function tileToneForKind(kind: TreemapTile['kind']): ContextTileTone {
  switch (kind) {
    case 'bedrock':
      return 'sky';
    case 'sediment':
      return 'lavender';
    case 'surface':
      return 'amber';
    case 'water':
      return 'aqua';
    case 'machine':
      return 'rose';
    case 'other':
      return 'sky';
    case 'free':
      return 'hatched';
  }
}

/**
 * 2D Proportional disk & layer Context Map (`@trymarked` + `@flohoeller`).
 * Supports bidirectional cross-highlighting with the Project layer columns and
 * Machine breakdown cards below, and renders live disk volume headroom from
 * `/capacity` even before `SEORAK_RESOURCES=1` scans private bytes.
 */
function DiskLayerTreemap({
  footprint,
  volume,
  measured,
  hoveredId,
  onHoverChange,
}: {
  footprint: FootprintReading;
  volume: { freeBytes: number; totalBytes: number } | null;
  measured: boolean;
  hoveredId: string | null;
  onHoverChange: (id: string | null) => void;
}) {
  const tiles = useMemo<TreemapTile[]>(() => {
    const out: TreemapTile[] = [];
    if (measured) {
      for (const layer of FOOTPRINT_LAYERS) {
        let bytes = 0;
        let safeBytes = 0;
        let needsReviewBytes = 0;
        for (const p of footprint.projects) {
          const totals = p.layers[layer];
          if (totals.privateBytes !== null) bytes += totals.privateBytes;
          if (totals.safeBytes !== null) safeBytes += totals.safeBytes;
          if (totals.needsReviewBytes !== null) needsReviewBytes += totals.needsReviewBytes;
        }
        if (bytes > 0) {
          out.push({
            id: `layer-${layer}`,
            label: LAYER_WORDS[layer],
            bytes,
            safeBytes,
            needsReviewBytes,
            kind: layer,
          });
        }
      }

      let machineBytes = 0;
      let machineSafe = 0;
      let machineReview = 0;
      for (const l of footprint.machine.layers) {
        if (l.totals.privateBytes !== null) machineBytes += l.totals.privateBytes;
        if (l.totals.safeBytes !== null) machineSafe += l.totals.safeBytes;
        if (l.totals.needsReviewBytes !== null) machineReview += l.totals.needsReviewBytes;
      }
      if (machineBytes > 0) {
        out.push({
          id: 'layer-machine',
          label: 'Machine Caches and Temp',
          bytes: machineBytes,
          safeBytes: machineSafe,
          needsReviewBytes: machineReview,
          kind: 'machine',
        });
      }
    }

    const agentTotal = out.reduce((acc, t) => acc + t.bytes, 0);
    if (volume && volume.totalBytes > 0) {
      const usedTotal = Math.max(0, volume.totalBytes - volume.freeBytes);
      const otherUsed = Math.max(0, usedTotal - agentTotal);
      if (otherUsed > 0) {
        out.push({
          id: 'volume-other',
          label: measured ? 'Other Disk Usage' : 'Used Disk Space',
          bytes: otherUsed,
          safeBytes: 0,
          needsReviewBytes: 0,
          kind: 'other',
        });
      }
      if (volume.freeBytes > 0) {
        out.push({
          id: 'volume-free',
          label: 'Free Headroom',
          bytes: volume.freeBytes,
          safeBytes: 0,
          needsReviewBytes: 0,
          kind: 'free',
        });
      }
    }
    return out;
  }, [footprint, volume, measured]);

  const totalBytes = useMemo(() => tiles.reduce((acc, t) => acc + t.bytes, 0), [tiles]);
  const mapTiles = useMemo<ContextMapTile[]>(
    () =>
      tiles.map((t) => ({
        id: t.id,
        label: t.label,
        value: t.bytes,
        valueText: formatBytes(t.bytes),
        sublabel:
          t.safeBytes > 0
            ? `${formatBytes(t.safeBytes)} reclaimable`
            : t.needsReviewBytes > 0
              ? `${formatBytes(t.needsReviewBytes)} review`
              : undefined,
        tone: tileToneForKind(t.kind),
      })),
    [tiles],
  );

  if (tiles.length === 0 || totalBytes <= 0) return null;

  const activeTile = tiles.find((t) => t.id === hoveredId) ?? tiles[0]!;
  const usedPct =
    volume && volume.totalBytes > 0
      ? Math.round(((volume.totalBytes - volume.freeBytes) / volume.totalBytes) * 100)
      : null;
  const freePct =
    volume && volume.totalBytes > 0
      ? Math.round((volume.freeBytes / volume.totalBytes) * 100)
      : null;

  const restingSummary =
    !measured && usedPct != null && freePct != null
      ? `${usedPct}% used, ${freePct}% free`
      : `${activeTile.label} ${formatBytes(activeTile.bytes)}${
          activeTile.safeBytes > 0 ? ` (${formatBytes(activeTile.safeBytes)} reclaimable)` : ''
        }${
          activeTile.needsReviewBytes > 0
            ? ` (${formatBytes(activeTile.needsReviewBytes)} needs your review)`
            : ''
        }`;

  const restingMeta =
    volume && volume.totalBytes > 0
      ? `${formatBytes(volume.totalBytes)} total volume`
      : `${formatBytes(totalBytes)} tracked space`;

  return (
    <div className={styles.treemapCard} aria-label="Proportional disk and layer breakdown">
      <ContextMapGrid
        tiles={mapTiles}
        height={measured && tiles.length > 2 ? 176 : 136}
        ariaLabel="Proportional disk and layer map"
        header={{
          title: 'Volume Map',
          rightPrimary:
            volume && volume.totalBytes > 0
              ? `${formatBytes(volume.freeBytes)} free`
              : formatBytes(totalBytes),
          rightPill: usedPct != null ? `${usedPct}% used` : undefined,
        }}
        hoveredId={hoveredId}
        onHoverChange={onHoverChange}
        restingSummary={restingSummary}
        restingMeta={restingMeta}
      />
    </div>
  );
}

/**
 * Hardware-grade 20-segment precision telemetry tick meter (zero circular donuts).
 * Each cell illuminates in sequence with semantic pressure thresholds and an
 * optional threshold divider mark (e.g., logical CPU cores).
 */
function TelemetryTickMeter({
  ratio,
  tone,
  thresholdRatio,
  ariaLabel,
}: {
  ratio: number;
  tone: 'normal' | 'caution' | 'danger';
  thresholdRatio?: number;
  ariaLabel: string;
}) {
  const SEGMENTS = 20;
  const clamped = Math.max(0, Math.min(1, ratio));
  const lit = Math.round(clamped * SEGMENTS);
  const thresholdIdx =
    thresholdRatio != null ? Math.round(Math.max(0, Math.min(1, thresholdRatio)) * SEGMENTS) : null;

  return (
    <div className={styles.tickMeter} role="img" aria-label={ariaLabel}>
      {Array.from({ length: SEGMENTS }, (_, idx) => {
        const active = idx < lit;
        const pastThreshold = thresholdIdx != null && idx >= thresholdIdx;
        const segTone =
          !active
            ? undefined
            : pastThreshold || tone === 'danger'
              ? styles.tickDanger
              : tone === 'caution'
                ? styles.tickCaution
                : styles.tickNormal;
        return (
          <span
            key={idx}
            className={`${styles.tickCell} ${active ? styles.tickActive : ''} ${segTone ?? ''} ${
              thresholdIdx != null && idx === thresholdIdx ? styles.tickThreshold : ''
            }`}
            style={{ animationDelay: `${idx * 16}ms` }}
          />
        );
      })}
    </div>
  );
}

/**
 * Capacity & headroom header combining FootprintReading.capacity with full
 * CapacityReading from GET /capacity when loopback serves it.
 */
function CapacityStrip({
  footprintCapacity,
  capacity,
}: {
  footprintCapacity: FootprintReading['capacity'];
  capacity: CapacityReading | null;
}) {
  const verdict = capacity?.verdict ?? footprintCapacity?.verdict ?? null;
  if (!verdict) return null;

  const reasons = capacity?.reasons ?? footprintCapacity?.reasons ?? [];
  const binding = capacity?.binding ?? footprintCapacity?.binding ?? null;

  return (
    <div className={styles.capacityCard} aria-label="Machine capacity and headroom">
      <div className={styles.capacityTop}>
        <div className={styles.capacityVerdictGroup}>
          <span
            className={`${styles.capacityBadge} ${
              verdict === 'go'
                ? styles.capGo
                : verdict === 'wait'
                  ? styles.capWait
                  : verdict === 'go_reduced'
                    ? styles.capReduced
                    : styles.capUnknown
            }`}
          >
            {capacityVerdictLabel(verdict)}
          </span>
          {capacity?.allowedNow != null || binding ? (
            <div className={styles.capacityFacts}>
              {capacity?.allowedNow != null ? (
                <span className={styles.capacityMeta}>
                  Room for {capacity.allowedNow} parallel {capacity.allowedNow === 1 ? 'run' : 'runs'}
                </span>
              ) : null}
              {binding ? (
                <span className={styles.capacityMeta}>Limiting factor: {binding}</span>
              ) : null}
            </div>
          ) : null}
        </div>
        <a
          href="/dashboard?activity=machine"
          className={styles.machineLoadLink}
          onClick={(e) => {
            e.preventDefault();
            navigate('overview');
            navigateToDetail('activity', 'machine');
          }}
        >
          Machine Load
        </a>
      </div>

      {capacity ? (() => {
        const memUsedRatio =
          capacity.memory.totalBytes > 0 && capacity.memory.availableBytes != null
            ? Math.max(
                0,
                Math.min(
                  1,
                  (capacity.memory.totalBytes - capacity.memory.availableBytes) /
                    capacity.memory.totalBytes,
                ),
              )
            : null;
        const swapUsedRatio =
          capacity.swap.usedBytes != null &&
          capacity.swap.totalBytes != null &&
          capacity.swap.totalBytes > 0
            ? Math.max(0, Math.min(1, capacity.swap.usedBytes / capacity.swap.totalBytes))
            : null;
        const cpuMaxScale =
          capacity.cpu.load1m != null && capacity.cpu.logicalCores > 0
            ? Math.max(capacity.cpu.logicalCores * 1.4, capacity.cpu.load1m * 1.05)
            : null;
        const cpuRatio =
          cpuMaxScale != null && capacity.cpu.load1m != null
            ? Math.max(0, Math.min(1, capacity.cpu.load1m / cpuMaxScale))
            : null;
        const cpuCoreThreshold =
          cpuMaxScale != null && capacity.cpu.logicalCores > 0
            ? capacity.cpu.logicalCores / cpuMaxScale
            : undefined;

        return (
          <div className={styles.capacityStats}>
            <div className={styles.capacityStat}>
              <div className={styles.capHead}>
                <span className={styles.capLabel}>Memory Free</span>
                {capacity.memory.pressure ? (
                  <span
                    className={
                      capacity.memory.pressure === 'critical'
                        ? styles.capWait
                        : capacity.memory.pressure === 'warn'
                          ? styles.capReduced
                          : styles.capNote
                    }
                  >
                    {capacity.memory.pressure}
                  </span>
                ) : null}
              </div>
              <span className={styles.capVal}>
                {capacity.memory.availableBytes != null
                  ? formatBytes(capacity.memory.availableBytes)
                  : '--'}
                {capacity.memory.totalBytes > 0 ? (
                  <span className={styles.capSub}> / {formatBytes(capacity.memory.totalBytes)}</span>
                ) : null}
              </span>
              {memUsedRatio != null ? (
                <TelemetryTickMeter
                  ratio={memUsedRatio}
                  tone={
                    capacity.memory.pressure === 'critical'
                      ? 'danger'
                      : capacity.memory.pressure === 'warn'
                        ? 'caution'
                        : 'normal'
                  }
                  ariaLabel={`Memory used ${Math.round(memUsedRatio * 100)}%`}
                />
              ) : null}
              {capacity.memory.compressedBytes != null && capacity.memory.compressedBytes > 0 ? (
                <span className={styles.capSub}>
                  {formatBytes(capacity.memory.compressedBytes)} compressed
                </span>
              ) : null}
            </div>

            <div className={styles.capacityStat}>
              <div className={styles.capHead}>
                <span className={styles.capLabel}>Swap</span>
                {capacity.swap.growthBytesPerMinute != null && capacity.swap.growthBytesPerMinute > 0 ? (
                  <span className={styles.capReduced}>
                    +{formatBytes(capacity.swap.growthBytesPerMinute)}/m
                  </span>
                ) : swapUsedRatio != null ? (
                  <span className={swapUsedRatio >= 0.75 ? styles.capWait : styles.capNote}>
                    {Math.round(swapUsedRatio * 100)}%
                  </span>
                ) : null}
              </div>
              <span className={styles.capVal}>
                {capacity.swap.usedBytes != null ? formatBytes(capacity.swap.usedBytes) : '--'}
                {capacity.swap.totalBytes != null && capacity.swap.totalBytes > 0 ? (
                  <span className={styles.capSub}> / {formatBytes(capacity.swap.totalBytes)}</span>
                ) : null}
              </span>
              {swapUsedRatio != null ? (
                <TelemetryTickMeter
                  ratio={swapUsedRatio}
                  tone={
                    swapUsedRatio >= 0.75 ? 'danger' : swapUsedRatio >= 0.45 ? 'caution' : 'normal'
                  }
                  ariaLabel={`Swap used ${Math.round(swapUsedRatio * 100)}%`}
                />
              ) : null}
            </div>

            <div className={styles.capacityStat}>
              <div className={styles.capHead}>
                <span className={styles.capLabel}>CPU Load</span>
                {capacity.cpu.saturatedSecondsLast15m != null &&
                capacity.cpu.saturatedSecondsLast15m > 0 ? (
                  <span className={styles.capReduced}>
                    {Math.round(capacity.cpu.saturatedSecondsLast15m / 60)}m full
                  </span>
                ) : null}
              </div>
              <span className={styles.capVal}>
                {capacity.cpu.load1m != null
                  ? `${capacity.cpu.load1m.toFixed(1)} / ${capacity.cpu.logicalCores} cores`
                  : '--'}
              </span>
              {cpuRatio != null ? (
                <TelemetryTickMeter
                  ratio={cpuRatio}
                  thresholdRatio={cpuCoreThreshold}
                  tone={
                    capacity.cpu.load1m != null && capacity.cpu.load1m >= capacity.cpu.logicalCores
                      ? 'danger'
                      : cpuRatio >= 0.55
                        ? 'caution'
                        : 'normal'
                  }
                  ariaLabel={`CPU load ${capacity.cpu.load1m?.toFixed(1)} of ${capacity.cpu.logicalCores} cores`}
                />
              ) : null}
            </div>

            <div className={styles.capacityStat}>
              <span className={styles.capLabel}>Live Runs and MCP</span>
              <span className={styles.capVal}>
                {capacity.sessions.live} live, {capacity.sessions.mcpServers} MCP
              </span>
              <span className={styles.capSub}>
                {capacity.sessions.idleHeldMemoryBytes != null &&
                capacity.sessions.idleHeldMemoryBytes > 0
                  ? `${capacity.sessions.idle} idle holding ${formatBytes(capacity.sessions.idleHeldMemoryBytes)}`
                  : capacity.disk.reclaimableSafeBytes != null &&
                      capacity.disk.reclaimableSafeBytes > 0
                    ? `${formatBytes(capacity.disk.reclaimableSafeBytes)} safely reclaimable`
                    : `${capacity.sessions.idle} idle`}
              </span>
            </div>
          </div>
        );
      })() : null}

      {reasons.length > 0 ? (
        <p className={styles.capacityReasons}>
          Notes: {reasons.map(capacityReasonLabel).join(', ')}.
        </p>
      ) : null}
    </div>
  );
}

/**
 * The top of the section: how much the volume has free, capacity headroom,
 * proportional disk/layer treemap, then private bytes per project by layer
 * and for the machine by tool.
 *
 * `observedAt` alone says whether the scan has measured anything. While it is
 * null the summary says so, shows the opt-in SEORAK_RESOURCES=1 setup card,
 * and draws no project, machine, treemap, or drained line.
 */
export default function FootprintSummary({
  footprint,
  capacity,
  selectedProject,
  onSelectProject,
  onRefresh,
}: {
  footprint: FootprintReading;
  capacity?: CapacityReading | null;
  selectedProject?: string | null;
  onSelectProject?: (project: string | null) => void;
  onRefresh?: () => void;
}) {
  const [hoveredTileId, setHoveredTileId] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);
  const copySetupCommand = useCallback((cmd: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(cmd).catch(() => {});
    }
    setCopiedCmd(cmd);
    window.setTimeout(() => {
      setCopiedCmd((cur) => (cur === cmd ? null : cur));
    }, 1800);
  }, []);
  const measured = footprint.observedAt !== null;
  const capacityVolume =
    capacity?.disk.volumeFreeBytes != null &&
    capacity.disk.volumeTotalBytes != null &&
    capacity.disk.volumeTotalBytes > 0
      ? {
          freeBytes: capacity.disk.volumeFreeBytes,
          totalBytes: capacity.disk.volumeTotalBytes,
        }
      : null;
  const effectiveVolume = footprint.volume ?? capacityVolume;
  const projects = measured ? footprint.projects : [];
  const machineLayers = measured ? footprint.machine.layers : [];
  const observed = formatRelativeTime(footprint.observedAt ?? capacity?.observedAt ?? null);
  const empty = projects.length === 0 && machineLayers.length === 0;

  return (
    <section className={styles.summary} data-footprint-summary aria-label="Summary">
      <div className={styles.volume}>
        {effectiveVolume ? (
          <p className={styles.volumeLine}>
            <span className={styles.volumeValue}>
              <AnimatedNumber
                value={effectiveVolume.freeBytes}
                format={(n) => formatBytes(n)}
              />
            </span>
            <span className={styles.volumeRest}> free of {formatBytes(effectiveVolume.totalBytes)}</span>
          </p>
        ) : (
          <p className={styles.volumeRest}>Free space on this volume was not measured.</p>
        )}
        <div className={styles.volumeRight}>
          {observed ? <span className={styles.observed}>Measured {observed}</span> : null}
          {onRefresh ? (
            <button type="button" className={styles.refreshBtn} onClick={onRefresh}>
              Refresh
            </button>
          ) : null}
        </div>
      </div>

      {capacity != null || (measured && footprint.capacity != null) ? (
        <CapacityStrip
          footprintCapacity={measured ? footprint.capacity : null}
          capacity={capacity ?? null}
        />
      ) : null}

      {measured || effectiveVolume ? (
        <DiskLayerTreemap
          footprint={footprint}
          volume={effectiveVolume}
          measured={measured}
          hoveredId={hoveredTileId}
          onHoverChange={setHoveredTileId}
        />
      ) : null}

      {measured && projects.length >= 2 ? (() => {
        const items: TreemapItem[] = projects
          .map((p) => {
            const bytes = FOOTPRINT_LAYERS.reduce(
              (sum, layer) => sum + (p.layers[layer].privateBytes ?? 0),
              0,
            );
            return {
              key: p.projectRef,
              label: p.project,
              value: bytes,
              valueLabel: formatBytes(bytes),
              title: `${p.project}: ${formatBytes(bytes)} private bytes`,
            };
          })
          .filter((it) => it.value > 0);
        if (items.length < 2) return null;
        return (
          <div className={styles.projectTreemapBlock}>
            <div className={styles.drainedHeader}>
              <span className={styles.drainedTitle}>Private bytes by project</span>
              <span className={styles.observed}>area = disk footprint</span>
            </div>
            <Treemap items={items} ariaLabel="Project private bytes treemap" />
          </div>
        );
      })() : null}

      {measured ? <Drained footprint={footprint} /> : null}

      {!measured ? (
        <div className={styles.setupCard} data-footprint-setup>
          <p className={styles.quiet}>
            {NOT_MEASURED_YET} Seorak has not scanned what agent work left on this machine.
          </p>
          <p className={styles.setupHint}>
            The local disk scanner stays off by default. Enable it persistently with setup, or run a
            one-off doctor scan in your terminal:
          </p>
          <div className={styles.setupCommands}>
            {[
              'seorak setup --resources',
              'SEORAK_RESOURCES=1 seorak restart',
              'seorak reclaim doctor',
            ].map((cmd) => (
              <button
                key={cmd}
                type="button"
                className={styles.setupCmdBtn}
                onClick={() => copySetupCommand(cmd)}
                title={`Copy: ${cmd}`}
              >
                <code>{cmd}</code>
                <span className={styles.setupCopyWord}>
                  {copiedCmd === cmd ? 'Copied' : 'Copy'}
                </span>
              </button>
            ))}
            {onRefresh ? (
              <button type="button" className={styles.refreshBtn} onClick={onRefresh}>
                Re-check Now
              </button>
            ) : null}
          </div>
        </div>
      ) : empty ? (
        <p className={styles.quiet}>The last scan found nothing agent work left on this machine.</p>
      ) : null}

      {projects.length > 0 ? (
        <div className={styles.tableWrap}>
          <table className={styles.layerTable}>
            <thead>
              <tr>
                <th scope="col">Project</th>
                {FOOTPRINT_LAYERS.map((layer) => {
                  const tileId = `layer-${layer}`;
                  return (
                    <th
                      scope="col"
                      key={layer}
                      className={hoveredTileId === tileId ? styles.layerColHighlighted : undefined}
                      onMouseEnter={() => setHoveredTileId(tileId)}
                      onMouseLeave={() => setHoveredTileId(null)}
                    >
                      {LAYER_WORDS[layer]}
                    </th>
                  );
                })}
                <th scope="col">Sessions</th>
              </tr>
            </thead>
            <tbody>
              {projects.map((p) => {
                const isSelected = selectedProject === p.project;
                return (
                  <tr
                    key={p.projectRef}
                    data-summary-project={p.project}
                    className={`${styles.projectRow} ${
                      isSelected ? styles.projectRowSelected : ''
                    }`}
                    onClick={() => onSelectProject?.(isSelected ? null : p.project)}
                    title={
                      isSelected
                        ? 'Click to clear project filter'
                        : `Click to filter items to ${p.project}`
                    }
                  >
                    <th scope="row">{p.project}</th>
                    {FOOTPRINT_LAYERS.map((layer) => {
                      const tileId = `layer-${layer}`;
                      return (
                        <td
                          key={layer}
                          data-layer={layer}
                          className={
                            hoveredTileId === tileId ? styles.layerColHighlighted : undefined
                          }
                          onMouseEnter={() => setHoveredTileId(tileId)}
                          onMouseLeave={() => setHoveredTileId(null)}
                        >
                          <Cell totals={p.layers[layer]} />
                        </td>
                      );
                    })}
                    <td>
                      <span className={styles.cellValue}>
                        {p.sessions.live.toLocaleString()} live
                      </span>
                      <span className={styles.cellNote}>
                        {p.sessions.ended.toLocaleString()} ended
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {projects.length >= PROJECTS_MAX ? (
            // The reading carries no "more" flag, so this stays true at exactly the cap,
            // and it names no order: the plane ranks an unmeasured project as 0 bytes.
            <p className={styles.quiet} data-summary-capped>
              Showing {projects.length.toLocaleString()} projects, the most Seorak reads at once.
              Others may not be listed.
            </p>
          ) : null}
        </div>
      ) : null}

      {machineLayers.length > 0 ? (
        <div className={styles.machine}>
          <h3 className={styles.subhead}>Machine</h3>
          <ul className={styles.machineList}>
            {machineLayers.map((l) => (
              <li
                key={`${l.tool}-${l.kind}`}
                data-summary-machine={`${l.tool}-${l.kind}`}
                className={
                  hoveredTileId === 'layer-machine' ? styles.machineCardHighlighted : undefined
                }
                onMouseEnter={() => setHoveredTileId('layer-machine')}
                onMouseLeave={() => setHoveredTileId(null)}
              >
                <span className={styles.machineName}>
                  {toolWords(l.tool)} {machineKindWords(l.kind)}
                </span>
                <span className={styles.machineCell}>
                  <Cell totals={l.totals} />
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
