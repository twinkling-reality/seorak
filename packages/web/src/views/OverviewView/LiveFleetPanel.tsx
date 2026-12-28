import type {
  ActiveFileCollision,
  ConcurrentRepoActivity,
  IntegrityReadingSnapshot,
  SubagentTreeSummary,
} from '@seorak/types';

import {
  FocusedDetailView,
  Metric,
  listQuestion,
  type FocusedQuestion,
} from '../../components/DetailView/index.js';
import {
  DetailTable,
  EntityTable,
  type DetailColumn,
  type EntityColumn,
} from '../../components/viz/index.js';
import FileTypeMark from '../../components/FileTypeMark/FileTypeMark.js';
import {
  ProjectIdentity,
  projectSquircleKey,
} from '../../components/ProjectSquircle/ProjectSquircle.js';
import { formatAgentLabel } from '../../lib/agentLabels.js';
import { setQueryParam, useQueryParam } from '../../lib/router.js';
import {
  count,
  countMetric,
  fmtCount,
  fmtPct,
  formatCost,
  plural,
} from '../../lib/voice/index.js';
import { AgentMonogramLabel } from '../../widgets/bodies/IntegrityWidgets.js';

import styles from './LiveNowView.module.css';

export interface LiveFleetPanelProps {
  contention: IntegrityReadingSnapshot['contention'];
  onOpenReplay: (sessionId: string, repoId: string) => void;
}

export function LiveFleetPanel({ contention, onOpenReplay }: LiveFleetPanelProps) {
  const activeId = useQueryParam('q');
  const { activeFileCollisions, concurrentRepos, subagentTrees } = contention;

  if (
    activeFileCollisions.length === 0 &&
    subagentTrees.length === 0 &&
    concurrentRepos.length === 0
  ) {
    return (
      <span className={styles.empty}>
        No active file collisions, multi-session repo overlaps, or subagent trees right now.
      </span>
    );
  }

  const collisionColumns: DetailColumn<ActiveFileCollision>[] = [
    {
      key: 'project',
      header: 'Repo',
      width: 'minmax(120px, 0.9fr)',
      render: (c) => (
        <ProjectIdentity
          projectKey={projectSquircleKey(c.repoId, c.project)}
          label={c.project || '--'}
          title={c.project}
        />
      ),
    },
    {
      key: 'file',
      header: 'File handle',
      width: 'minmax(150px, 1.2fr)',
      render: (c) => {
        const handle = c.label ?? `${c.fileId.slice(0, 10)}…`;
        return (
          <span className={styles.filesFile} title={handle}>
            <FileTypeMark label={c.label} category={c.category} />
            <span className={styles.filesName}>{handle}</span>
          </span>
        );
      },
    },
    {
      key: 'agents',
      header: 'Colliding agents',
      width: 'minmax(160px, 1.2fr)',
      render: (c) => (
        <span className={styles.fleetAgents}>
          {c.agents.map((a) => formatAgentLabel(a)).join(', ')} ({count(c.sessionIds.length, 'session')})
        </span>
      ),
    },
    {
      key: 'kind',
      header: 'Contention kind',
      width: 'minmax(170px, 1.1fr)',
      render: (c) => (
        <span
          className={
            c.sameRootTree ? styles.collisionBadgeTree : styles.collisionBadgeIndependent
          }
        >
          {c.sameRootTree ? 'Subagent tree overlap' : 'Independent session collision'}
        </span>
      ),
    },
  ];

  const treeColumns: EntityColumn<SubagentTreeSummary>[] = [
    {
      key: 'project',
      header: 'Repo',
      width: 'minmax(120px, 0.9fr)',
      render: (t) => (
        <ProjectIdentity
          projectKey={projectSquircleKey(t.repoId, t.project)}
          label={t.project || '--'}
          title={t.project}
        />
      ),
    },
    {
      key: 'root',
      header: 'Root orchestrator',
      width: 'minmax(140px, 1fr)',
      render: (t) => <AgentMonogramLabel agentId={t.rootAgent} />,
    },
    {
      key: 'sessions',
      header: 'Sessions',
      align: 'end',
      width: 'minmax(110px, 0.8fr)',
      render: (t) => `${fmtCount(t.activeNodes)} active / ${fmtCount(t.totalNodes)} total`,
    },
    {
      key: 'depth',
      header: 'Shape',
      align: 'end',
      width: 'minmax(115px, 0.75fr)',
      render: (t) => `depth ${fmtCount(t.maxDepth)}, fan-out ${fmtCount(t.fanOut)}`,
    },
    {
      key: 'collision',
      header: 'Sibling overlap',
      align: 'end',
      width: 'minmax(95px, 0.65fr)',
      render: (t) => (t.siblingCollisionRate !== null ? fmtPct(t.siblingCollisionRate) : '--'),
    },
    {
      key: 'cost',
      header: 'Tree cost',
      align: 'end',
      width: 'minmax(88px, 0.6fr)',
      render: (t) => (t.totalCostUsd !== null ? formatCost(t.totalCostUsd) : '--'),
    },
    {
      key: 'yield',
      header: 'Yield',
      align: 'end',
      width: 'minmax(130px, 0.85fr)',
      render: (t) => {
        const parts: string[] = [];
        if (t.cleanRate !== null) parts.push(`${fmtPct(t.cleanRate)} clean`);
        if (t.shipRate !== null) parts.push(`${fmtPct(t.shipRate)} shipped`);
        return parts.length > 0 ? parts.join(', ') : '--';
      },
    },
    {
      key: 'agents',
      header: 'Participating agents',
      width: 'minmax(140px, 1fr)',
      render: (t) => (
        <span className={styles.fleetAgents}>
          {t.agents.map((a) => formatAgentLabel(a)).join(', ')}
        </span>
      ),
    },
  ];

  const repoColumns: DetailColumn<ConcurrentRepoActivity>[] = [
    {
      key: 'project',
      header: 'Repo',
      width: 'minmax(140px, 1fr)',
      render: (r) => (
        <ProjectIdentity
          projectKey={projectSquircleKey(r.repoId, r.project)}
          label={r.project || '--'}
          title={r.project}
        />
      ),
    },
    {
      key: 'sessions',
      header: 'Active sessions',
      align: 'end',
      width: 'minmax(110px, 0.7fr)',
      render: (r) => fmtCount(r.activeSessions),
    },
    {
      key: 'files',
      header: 'Overlapping files',
      align: 'end',
      width: 'minmax(120px, 0.8fr)',
      render: (r) => fmtCount(r.overlappingFiles),
    },
    {
      key: 'agents',
      header: 'Agents in flight',
      width: 'minmax(180px, 1.3fr)',
      render: (r) => (
        <span className={styles.fleetAgents}>
          {r.agents.map((a) => formatAgentLabel(a)).join(', ')}
        </span>
      ),
    },
  ];

  const independentCount = activeFileCollisions.filter((c) => !c.sameRootTree).length;
  const sameTreeCount = activeFileCollisions.length - independentCount;

  const questions: FocusedQuestion[] = [
    listQuestion({
      id: 'collisions',
      question: 'Are active sessions editing the same files?',
      answer:
        activeFileCollisions.length > 0 ? (
          <>
            {countMetric(activeFileCollisions.length, 'file')}{' '}
            {plural(activeFileCollisions.length, 'has', 'have')} concurrent active edits:{' '}
            <Metric>{fmtCount(independentCount)}</Metric> independent session{' '}
            {plural(independentCount, 'collision')} and <Metric>{fmtCount(sameTreeCount)}</Metric>{' '}
            subagent tree {plural(sameTreeCount, 'overlap')}.
          </>
        ) : (
          <>No active file collisions across running sessions right now.</>
        ),
      note: 'Salted file handles only unless file labels are enabled locally.',
      children:
        activeFileCollisions.length > 0 ? (
          <DetailTable
            columns={collisionColumns}
            rows={activeFileCollisions}
            rowKey={(c) => `${c.repoId}:${c.fileId}`}
            ariaLabel="Active file collisions"
          />
        ) : (
          <span className={styles.empty}>No active file collisions right now.</span>
        ),
    }),
    listQuestion({
      id: 'subagent-trees',
      question: 'Which subagent execution trees are in flight?',
      answer:
        subagentTrees.length > 0 ? (
          <>
            {countMetric(subagentTrees.length, 'subagent tree')}{' '}
            {plural(subagentTrees.length, 'is', 'are')} tracked across{' '}
            {countMetric(
              subagentTrees.reduce((sum, t) => sum + t.totalNodes, 0),
              'session',
            )}
            , reaching depth{' '}
            <Metric>{fmtCount(Math.max(...subagentTrees.map((t) => t.maxDepth)))}</Metric>.
          </>
        ) : (
          <>No parent-to-subagent execution trees right now.</>
        ),
      children:
        subagentTrees.length > 0 ? (
          <EntityTable
            columns={treeColumns}
            rows={subagentTrees}
            rowKey={(t) => t.rootSessionId}
            onRowClick={(t) => onOpenReplay(t.rootSessionId, t.repoId)}
            rowLabel={(t) =>
              `Open replay for root session in ${t.project || 'repo'} (${formatAgentLabel(t.rootAgent)})`
            }
            actionLabel="Replay"
            ariaLabel="Subagent execution trees"
          />
        ) : (
          <span className={styles.empty}>No subagent trees right now.</span>
        ),
    }),
  ];

  if (concurrentRepos.length > 0) {
    questions.push(
      listQuestion({
        id: 'concurrent-repos',
        question: 'Which repos have multiple sessions running at once?',
        answer: (
          <>
            {countMetric(concurrentRepos.length, 'repo')}{' '}
            {plural(concurrentRepos.length, 'has', 'have')} two or more active sessions in flight.
          </>
        ),
        children: (
          <DetailTable
            columns={repoColumns}
            rows={concurrentRepos}
            rowKey={(r) => r.repoId}
            ariaLabel="Repositories with concurrent active sessions"
          />
        ),
      }),
    );
  }

  return (
    <FocusedDetailView
      questions={questions}
      activeId={activeId}
      onSelect={(id) => setQueryParam('q', id)}
    />
  );
}
