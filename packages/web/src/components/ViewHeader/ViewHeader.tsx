import type { ReactNode } from 'react';
import styles from './ViewHeader.module.css';

interface Props {
  /** Deprecated: kept for caller compatibility; H1 eyebrows are omitted per DESIGN_LANGUAGE.md. */
  eyebrow?: string;
  title: ReactNode;
  /** Render a persistent "Demo data" pill beside the H1 so a screenshot of a
   *  demo view can never be mistaken for live data. */
  demo?: boolean;
}

export default function ViewHeader({ title, demo = false }: Props) {
  return (
    <header className={styles.header}>
      <div className={styles.copy}>
        <div className={styles.titleRow}>
          <h1 className={styles.title}>{title}</h1>
          {demo ? <span className={styles.demoPill}>Demo Data</span> : null}
        </div>
      </div>
    </header>
  );
}
