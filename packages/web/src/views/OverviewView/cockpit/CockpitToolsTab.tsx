import { useMemo, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import type { OverviewSnapshot } from '../../../lib/apiSchemas.js';
import { fmtPct } from '../../../lib/voice/index.js';
import { fmtCount, formatCost, formatTokens } from '../../../widgets/utils.js';
import { AnnotatedRing, type AnnotatedRingArc } from '../../../widgets/bodies/atoms/AnnotatedRing.js';
import { STRIP_TAIL_FILL, vizSeqColor } from '../../../widgets/bodies/atoms/shareStripRamp.js';
import type { RangeDays } from '../overview-utils.js';
import styles from '../CockpitView.module.css';

interface CockpitToolsTabProps {
  tools: OverviewSnapshot['tools'];
  rangeDays: RangeDays;
}

export default function CockpitToolsTab({
  tools,
  rangeDays,
}: CockpitToolsTabProps): ReactNode {
  const [hoveredToolKey, setHoveredToolKey] = useState<string | null>(null);

  const totalToolCalls = useMemo(
    () => tools.byTool.reduce((s, t) => s + t.calls, 0),
    [tools.byTool],
  );

  const toolRingArcs = useMemo<AnnotatedRingArc[]>(() => {
    const list = tools.byTool;
    if (list.length === 0) return [];
    const head = list.slice(0, 5);
    const tail = list.slice(5);
    const arcs: AnnotatedRingArc[] = head.map((t, idx) => ({
      key: t.tool,
      label: t.tool,
      value: t.calls,
      color: vizSeqColor(idx),
    }));
    if (tail.length > 0) {
      arcs.push({
        key: '__other_ring__',
        label: 'Other',
        value: tail.reduce((s, t) => s + t.calls, 0),
        color: STRIP_TAIL_FILL,
        muted: true,
      });
    }
    return arcs;
  }, [tools.byTool]);

  return (
    <div className={styles.drillBody}>
      <div className={styles.twoColGrid}>
        <div>
          <div className={styles.subHeaderRow}>
            <span className={styles.subHeader}>Top Tools</span>
            {tools.callStats.errorRate != null ? (
              <span className={styles.subMeta}>
                Error rate {fmtPct(tools.callStats.errorRate)}
              </span>
            ) : null}
          </div>
          {tools.byTool.length === 0 ? (
            <p className={styles.quietRow}>No tool calls recorded in the last {rangeDays} days.</p>
          ) : (
            <div className={styles.ringSplit}>
              <AnnotatedRing
                arcs={toolRingArcs}
                centerValue={fmtCount(totalToolCalls)}
                centerEyebrow="calls"
                showLeaderLabels={false}
                hoveredKey={hoveredToolKey}
                onHover={setHoveredToolKey}
                className={styles.ringSvg}
                ariaLabel="Tool call share ring"
              />
              <div className={styles.barList}>
                {tools.byTool.slice(0, 8).map((tool) => {
                  const maxCalls = Math.max(tools.byTool[0]?.calls ?? 1, 1);
                  const dimmed = hoveredToolKey != null && hoveredToolKey !== tool.tool;
                  return (
                    <div
                      key={tool.tool}
                      className={clsx(styles.barRow, dimmed && styles.barRowDimmed)}
                      onMouseEnter={() => setHoveredToolKey(tool.tool)}
                      onMouseLeave={() => setHoveredToolKey(null)}
                    >
                      <span className={styles.barName}>{tool.tool}</span>
                      <span className={styles.barTrack} aria-hidden="true">
                        <span
                          className={styles.barFill}
                          style={{ width: `${Math.max(4, (tool.calls / maxCalls) * 100)}%` }}
                        />
                      </span>
                      <span className={styles.barNum}>{fmtCount(tool.calls)}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <div>
          <div className={styles.subHeaderRow}>
            <span className={styles.subHeader}>Models</span>
          </div>
          {tools.byModel.length === 0 ? (
            <p className={styles.quietRow}>No model usage recorded in the last {rangeDays} days.</p>
          ) : (
            (() => {
              const anyCost = tools.byModel.some(
                (m) => m.costUsd != null && m.costUsd > 0,
              );
              const sortedModels = [...tools.byModel]
                .sort((a, b) =>
                  anyCost
                    ? (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.tokensTotal - a.tokensTotal
                    : b.tokensTotal - a.tokensTotal,
                )
                .slice(0, 8);
              const maxValue = Math.max(
                ...sortedModels.map((m) => (anyCost ? (m.costUsd ?? 0) : m.tokensTotal)),
                1,
              );
              return (
                <div className={styles.barList}>
                  {sortedModels.map((model) => {
                    const metricValue = anyCost
                      ? (model.costUsd ?? 0)
                      : model.tokensTotal;
                    const pct =
                      metricValue > 0 ? Math.max(4, (metricValue / maxValue) * 100) : 0;
                    return (
                      <div key={model.model} className={styles.barRow}>
                        <span className={styles.barName} title={model.model}>
                          {model.model}
                        </span>
                        <span className={styles.barTrack} aria-hidden="true">
                          <span
                            className={styles.barFill}
                            style={{ width: `${pct}%` }}
                          />
                        </span>
                        <span className={styles.barNum}>
                          {model.costUsd != null
                            ? formatCost(model.costUsd)
                            : `${formatTokens(model.tokensTotal)} tok`}
                        </span>
                      </div>
                    );
                  })}
                </div>
              );
            })()
          )}
        </div>
      </div>
    </div>
  );
}
