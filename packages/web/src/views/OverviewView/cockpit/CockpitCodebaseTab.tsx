import { useMemo, type ReactNode } from 'react';
import clsx from 'clsx';
import type { OverviewSnapshot } from '../../../lib/apiSchemas.js';
import { fmtCount } from '../../../widgets/utils.js';
import ChurnBar from '../../../components/viz/compare/ChurnBar.js';
import Treemap, { type TreemapItem } from '../../../components/viz/compare/Treemap.js';
import type { RangeDays } from '../overview-utils.js';
import { cleanLabel } from './cockpitHelpers.js';
import styles from '../CockpitView.module.css';

interface CockpitCodebaseTabProps {
  codebase: OverviewSnapshot['codebase'];
  usageLines: OverviewSnapshot['usage']['lines'];
  rangeDays: RangeDays;
}

export default function CockpitCodebaseTab({
  codebase,
  usageLines,
  rangeDays,
}: CockpitCodebaseTabProps): ReactNode {
  const codebaseTreemapItems = useMemo<TreemapItem[]>(() => {
    const dirs = codebase.directories;
    if (dirs.length >= 2) {
      return dirs.slice(0, 14).map((d) => ({
        key: d.dirId,
        label: cleanLabel(d.label ?? d.dirId.slice(0, 8)),
        value: d.edits,
        valueLabel: `${d.edits} edits`,
        title: `${cleanLabel(d.label ?? d.dirId)}: ${d.edits} edits (${Math.round(d.share * 100)}%)`,
      }));
    }
    return codebase.files.slice(0, 14).map((f) => ({
      key: f.fileId,
      label: cleanLabel(f.label ?? f.fileId.slice(0, 8)),
      value: f.edits,
      valueLabel: `${f.edits} edits`,
      title: `${cleanLabel(f.label ?? f.fileId)}: ${f.edits} edits across ${f.sessions} runs`,
    }));
  }, [codebase.directories, codebase.files]);

  return (
    <div className={styles.drillBody}>
      {codebase.commitStats || usageLines ? (
        <div className={styles.codebaseTopGrid}>
          <div className={styles.vizBlock}>
            <div className={styles.subHeaderRow}>
              <span className={styles.subHeader}>Line Churn Balance</span>
              {codebase.commitStats ? (
                <span className={styles.subMeta}>
                  {fmtCount(codebase.commitStats.commits)} commits,{' '}
                  {fmtCount(codebase.commitStats.filesTouched)} files
                </span>
              ) : null}
            </div>
            <ChurnBar
              added={codebase.commitStats?.linesAdded ?? usageLines?.added ?? 0}
              removed={codebase.commitStats?.linesDeleted ?? usageLines?.removed ?? 0}
              format={fmtCount}
            />
          </div>

          {codebaseTreemapItems.length >= 2 ? (
            <div className={styles.vizBlock}>
              <div className={styles.subHeaderRow}>
                <span className={styles.subHeader}>
                  {codebase.directories.length >= 2
                    ? 'Directory Edit Concentration'
                    : 'File Edit Concentration'}
                </span>
                <span className={styles.subMeta}>area = edits</span>
              </div>
              <Treemap
                items={codebaseTreemapItems}
                ariaLabel="Codebase edit concentration treemap"
              />
            </div>
          ) : null}
        </div>
      ) : codebaseTreemapItems.length >= 2 ? (
        <div className={styles.vizBlock}>
          <div className={styles.subHeaderRow}>
            <span className={styles.subHeader}>Edit Concentration</span>
            <span className={styles.subMeta}>area = edits</span>
          </div>
          <Treemap
            items={codebaseTreemapItems}
            ariaLabel="Codebase edit concentration treemap"
          />
        </div>
      ) : null}

      <div className={styles.twoColGrid}>
        <div>
          <div className={styles.subHeaderRow}>
            <span className={styles.subHeader}>Most Edited Files</span>
          </div>
          {codebase.files.length === 0 ? (
            <p className={styles.quietRow}>No file edits recorded in the last {rangeDays} days.</p>
          ) : (
            <div className={styles.barList}>
              {codebase.files.slice(0, 8).map((file) => {
                const maxEdits = Math.max(codebase.files[0]?.edits ?? 1, 1);
                return (
                  <div key={file.fileId} className={styles.barRow}>
                    <span className={styles.barName} title={cleanLabel(file.label)}>
                      {cleanLabel(file.label)}
                    </span>
                    <span className={styles.barTrack} aria-hidden="true">
                      <span
                        className={styles.barFill}
                        style={{ width: `${Math.max(4, (file.edits / maxEdits) * 100)}%` }}
                      />
                    </span>
                    <span className={styles.barNum}>{file.edits} edits</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div>
          <div className={styles.subHeaderRow}>
            <span className={styles.subHeader}>Rework Hotspots</span>
          </div>
          {codebase.rework.length === 0 ? (
            <p className={styles.quietRow}>No repeated multi-session rework detected.</p>
          ) : (
            <div className={styles.barList}>
              {codebase.rework.slice(0, 8).map((item) => {
                const maxEdits = Math.max(codebase.rework[0]?.edits ?? 1, 1);
                return (
                  <div key={item.fileId} className={styles.barRow}>
                    <span className={styles.barName} title={cleanLabel(item.label)}>
                      {cleanLabel(item.label)}
                    </span>
                    <span className={styles.barTrack} aria-hidden="true">
                      <span
                        className={clsx(styles.barFill, styles.barFillWarn)}
                        style={{ width: `${Math.max(4, (item.edits / maxEdits) * 100)}%` }}
                      />
                    </span>
                    <span className={styles.barNum}>
                      {item.sessions} runs, {item.edits} edits
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
