import { useMemo, type ReactNode } from 'react';
import type {
  HeavyCommandRun,
  Intervention,
  MachineAgentUsage,
  MachineProjectUsage,
  MachineSaturationEpisode,
} from '@seorak/types';

import {
  FocusedDetailView,
  Metric,
  listQuestion,
  type FocusedQuestion,
} from '../../../../components/DetailView/index.js';
import SegmentedControl from '../../../../components/SegmentedControl/SegmentedControl.js';
import {
  DetailTable,
  type DetailColumn,
  EntityTable,
  type EntityColumn,
  MachineTimeline,
} from '../../../../components/viz/index.js';
import type { OverviewSnapshot } from '../../../../lib/apiSchemas.js';
import {
  CORE_TIME_FLOOR_NOTE,
  commandCoreSeconds,
  commandsOnDevice,
  computeMachineAttributionTotals,
  coreDenominator,
  formatCommandAttribution,
  formatCores,
  formatCoreTime,
  formatDeviceName,
  formatEpisodeRange,
  formatGigabytes,
  formatHardwareLabel,
  formatLocalClock,
  formatMonthDay,
  formatPeakThreadsPhrase,
  formatThreads,
  formatWallSeconds,
  formatWallSecondsLong,
  hasLoadSamples,
  hasMachineData,
  machineDeviceLabels,
  pickMachineDevice,
  projectCoreSeconds,
} from '../../../../lib/machineFormat.js';
import {
  buildMachineSpans,
  hourlyRecordStart,
  pickMachineSpan,
} from '../../../../lib/machineSpans.js';
import { formatRelativeTime } from '../../../../lib/relativeTime.js';
import {
  navigate,
  navigateToReplay,
  setQueryParam,
  useQueryParam,
  useRoute,
} from '../../../../lib/router.js';
import type { DataStatus } from '../../../../lib/stores/pollingTypes.js';
import { getToolMeta } from '../../../../lib/toolMeta.js';
import { count, countMetric, windowPhrase } from '../../../../lib/voice/index.js';

import styles from '../ActivityDetailView.module.css';

interface Props {
  overview: OverviewSnapshot;
  fired?: Intervention[];
  firedStatus?: DataStatus;
}

const SPAN_PILLS = 6;

/**
 * ActivityDetailView -> MachinePanel — the machine reading for the window.
 *
 *   saturation - when each computer was past one full set of its own cores,
 *                drawn across a noon-to-noon day or night against its cores.
 *   by-project - which projects and logged agents spent the machine, with
 *                work no logged session owned kept separate and unguessed.
 *   commands   - which heavy commands ran while the machine was full.
 *   nudge      - which commands started into a full machine, and the nudges
 *                fired in the selected noon-to-noon span.
 *
 * A reading, not a control panel (ADR 008): nothing here pauses, stops, or
 * reprioritises a process. Each computer in `machines` is read against its own
 * core count and never added to another computer's load (ADR 009).
 */
export function MachinePanel({ overview, fired = [], firedStatus = 'loading' }: Props) {
  const activeId = useQueryParam('q');
  const spanKey = useQueryParam('span');
  const deviceParam = useQueryParam('device');
  const route = useRoute();
  const machine = overview.machine;
  const nowMs = useMemo(() => Date.now(), [overview.generatedAt]);

  const device = useMemo(
    () => pickMachineDevice(machine, deviceParam),
    [machine, deviceParam],
  );
  const deviceLabels = useMemo(
    () => machineDeviceLabels(machine.machines),
    [machine.machines],
  );
  const deviceCommands = useMemo(
    () => (device ? commandsOnDevice(machine.heavyCommands, device.deviceKey) : machine.heavyCommands),
    [device, machine.heavyCommands],
  );

  const spans = useMemo(
    () =>
      buildMachineSpans(
        device?.windows ?? [],
        deviceCommands,
        nowMs,
        device?.hours ?? [],
      ),
    [device, deviceCommands, nowMs],
  );
  const span = pickMachineSpan(spans, spanKey);
  const recordStartMs = useMemo(
    () => (device ? hourlyRecordStart(device.hours) : null),
    [device],
  );

  const projectById = useMemo(
    () => new Map(machine.byProject.map((p) => [p.repoId, p.project])),
    [machine.byProject],
  );
  const sortedProjects = useMemo(
    () => [...machine.byProject].sort((a, b) => projectCoreSeconds(b) - projectCoreSeconds(a)),
    [machine.byProject],
  );
  const sortedAgents = useMemo(
    () => [...machine.byAgent].sort((a, b) => b.coreSeconds - a.coreSeconds),
    [machine.byAgent],
  );
  const commandsWhileFull = useMemo(
    () =>
      machine.heavyCommands
        .filter((c) => c.ranDuringSaturation)
        .sort((a, b) => commandCoreSeconds(b) - commandCoreSeconds(a)),
    [machine.heavyCommands],
  );
  const otherCommands = useMemo(
    () =>
      machine.heavyCommands
        .filter((c) => !c.ranDuringSaturation)
        .sort((a, b) => commandCoreSeconds(b) - commandCoreSeconds(a)),
    [machine.heavyCommands],
  );

  if (!hasMachineData(machine)) {
    return (
      <span className={styles.empty}>
        No machine readings in {windowPhrase(overview.rangeDays)} yet. Load, the projects that
        spent it, and heavy commands show up here once the Seorak daemon on this computer starts
        sampling it.
      </span>
    );
  }

  const multiDevice = machine.machines.length > 1;
  const hw = device?.hardware ?? null;
  const cores = coreDenominator(device);
  const sampled = hasLoadSamples(device);
  const sat = device?.saturation ?? null;
  const windowText = windowPhrase(overview.rangeDays);
  const coresPhrase = cores ? `${cores} cores` : 'its core count';
  const allCommandsCoresPhrase = multiDevice ? 'their computer\u2019s cores' : coresPhrase;
  const scopedRepoId = route.view === 'project' ? route.projectId : null;
  const scopedProject = scopedRepoId
    ? (machine.byProject.find((p) => p.repoId === scopedRepoId) ?? null)
    : null;

  const formatCommandWhere = (c: HeavyCommandRun): string => {
    const base = formatCommandAttribution(c);
    if (!multiDevice) return base;
    const hostLabel = deviceLabels.get(c.deviceKey) ?? `${c.cpuCores}-core computer`;
    return `${base}, ${hostLabel}`;
  };

  const deviceOptions = multiDevice
    ? machine.machines.map((m) => ({
        value: m.deviceKey,
        label: deviceLabels.get(m.deviceKey) ?? formatDeviceName(m.hardware),
      }))
    : [];

  const profileNote: ReactNode = !hw ? (
    <p className={styles.sectionNote}>
      Seorak could not read this machine&rsquo;s core count, so load is not stated in cores here.
      Each heavy command still carries the core count of the machine it ran on.
    </p>
  ) : multiDevice ? (
    <p className={styles.sectionNote}>
      Readings came from {count(machine.machines.length, 'computer')}, each read against its own
      core count and never added together.
    </p>
  ) : null;

  // ── 1. When was the machine past one full set of cores? ────────────────
  const saturated = sat?.saturatedSeconds ?? 0;
  const peakPhrase = formatPeakThreadsPhrase(sat?.peakLoad1m, hw);

  let saturationAnswer: ReactNode;
  if (!sampled) {
    saturationAnswer = (
      <>
        Seorak has no load samples for {windowText}, so it cannot say when the machine was full.
        {machine.heavyCommands.length > 0 ? ' The heavy commands it saw are still listed below.' : ''}
      </>
    );
  } else if (scopedProject) {
    const scopedPhrase = multiDevice ? 'one full set of cores' : coresPhrase;
    saturationAnswer =
      scopedProject.saturatedSeconds > 0 ? (
        <>
          The machine was past {scopedPhrase} for{' '}
          <Metric>{formatWallSecondsLong(scopedProject.saturatedSeconds)}</Metric> while{' '}
          <Metric>{scopedProject.project}</Metric> was using CPU, in {windowText}.
        </>
      ) : (
        <>
          The machine was never past {scopedPhrase} while <Metric>{scopedProject.project}</Metric>{' '}
          was using CPU, in {windowText}.
        </>
      );
  } else if (saturated > 0) {
    saturationAnswer = (
      <>
        {multiDevice && device ? (
          <>
            <Metric>{deviceLabels.get(device.deviceKey) ?? formatDeviceName(device.hardware)}</Metric>{' '}
            ran past {coresPhrase}
          </>
        ) : (
          <>The machine ran past {coresPhrase}</>
        )}{' '}
        for <Metric>{formatWallSecondsLong(saturated)}</Metric> of the{' '}
        <Metric>{formatWallSecondsLong(sat!.observedSeconds)}</Metric> Seorak sampled in{' '}
        {windowText}
        {peakPhrase ? (
          <>
            , peaking at <Metric>{peakPhrase}</Metric>
          </>
        ) : null}
        {sat!.peakSwapBytes != null && sat!.peakSwapBytes > 0 ? (
          <>
            , and swap reached <Metric>{formatGigabytes(sat!.peakSwapBytes)}</Metric>
          </>
        ) : null}
        .
      </>
    );
  } else {
    saturationAnswer = (
      <>
        {multiDevice && device ? (
          <>
            <Metric>{deviceLabels.get(device.deviceKey) ?? formatDeviceName(device.hardware)}</Metric>{' '}
            stayed at or under {coresPhrase}
          </>
        ) : (
          <>The machine stayed at or under {coresPhrase}</>
        )}{' '}
        for all <Metric>{formatWallSecondsLong(sat!.observedSeconds)}</Metric> Seorak sampled in{' '}
        {windowText}.
      </>
    );
  }

  const windowColumns: DetailColumn<MachineSaturationEpisode>[] = [
    {
      key: 'episode',
      header: 'Episode',
      width: 'minmax(150px, 1.3fr)',
      render: (w) => <span className={styles.mono}>{formatEpisodeRange(w.startedAt, w.endedAt)}</span>,
    },
    {
      key: 'duration',
      header: 'Past cores for',
      align: 'end',
      width: 'minmax(84px, 0.6fr)',
      render: (w) => <span className={styles.mono}>{formatWallSeconds(w.durationSeconds)}</span>,
    },
    {
      key: 'load',
      header: cores ? `Threads on ${cores} cores` : 'Threads on cores',
      align: 'end',
      width: 'minmax(140px, 0.95fr)',
      render: (w) => (
        <span className={styles.mono}>
          {Math.round(w.avgLoad1m)} avg, {Math.round(w.peakLoad1m)} peak
          {cores !== w.cpuCores ? ` (${w.cpuCores}c)` : ''}
        </span>
      ),
    },
    {
      key: 'swap',
      header: 'Peak swap',
      align: 'end',
      width: 'minmax(84px, 0.6fr)',
      render: (w) => <span className={styles.mono}>{formatGigabytes(w.peakSwapBytes)}</span>,
    },
    {
      key: 'who',
      header: 'Projects and logged agents using CPU',
      width: 'minmax(170px, 1.5fr)',
      wrap: true,
      render: (w) => {
        const repos = w.repoIds.map((id) => projectById.get(id) ?? 'a tracked repo');
        const agents = w.agents.map((a) => getToolMeta(a).label);
        const parts = [...repos, ...agents];
        return (
          <span className={styles.subtle}>
            {parts.length > 0 ? parts.join(', ') : 'No tracked repo or logged session'}
          </span>
        );
      },
    },
  ];

  const spanOptions = spans.slice(0, SPAN_PILLS).map((s) => ({ value: s.key, label: s.label }));
  const earlierSpans = spans.slice(SPAN_PILLS);

  const hardwareStrip = (
    <dl className={styles.hardwareBar}>
      <div className={styles.hardwareCell}>
        <dt className={styles.hardwareKey}>Machine</dt>
        <dd className={styles.hardwareVal}>{formatHardwareLabel(hw)}</dd>
      </div>
      {hw && hw.physicalCores != null && hw.physicalCores !== hw.cpuCores && (
        <div className={styles.hardwareCell}>
          <dt className={styles.hardwareKey}>Cores</dt>
          <dd className={styles.hardwareVal}>
            {hw.cpuCores} logical, {hw.physicalCores} physical
          </dd>
        </div>
      )}
      <div className={styles.hardwareCell}>
        <dt className={styles.hardwareKey}>Sampled</dt>
        <dd className={styles.hardwareVal}>
          {sampled ? formatWallSeconds(sat!.observedSeconds) : 'not sampled'}
        </dd>
      </div>
      <div className={styles.hardwareCell}>
        <dt className={styles.hardwareKey}>Peak swap</dt>
        <dd className={styles.hardwareVal}>{formatGigabytes(sat?.peakSwapBytes)}</dd>
      </div>
      {device?.live && (
        <div className={styles.hardwareCell}>
          <dt className={styles.hardwareKey}>Now</dt>
          <dd className={styles.hardwareVal}>
            {formatThreads(device.live.load1m)}
            {cores ? (device.live.saturated ? `, past ${cores} cores` : ` on ${cores} cores`) : ''}
          </dd>
        </div>
      )}
    </dl>
  );

  const saturationQuestion = listQuestion({
    id: 'saturation',
    question: 'When was the machine past one full set of cores?',
    answer: saturationAnswer,
    note:
      span && (span.hours.length > 0 || span.windows.length > 0)
        ? `Hourly bars show peak threads running or waiting against ${coresPhrase}; unsampled hours stay marked as gaps rather than calm time.`
        : undefined,
    children: (
      <div className={styles.machineStack}>
        {multiDevice && device && (
          <div className={styles.spanBar}>
            <SegmentedControl
              value={device.deviceKey}
              onChange={(key) => setQueryParam('device', key)}
              options={deviceOptions}
              ariaLabel="Computers"
            />
          </div>
        )}
        {hardwareStrip}
        {profileNote}
        {span ? (
          <>
            <div className={styles.spanBar}>
              <SegmentedControl
                value={span.key}
                onChange={(key) => setQueryParam('span', key)}
                options={
                  spanOptions.some((o) => o.value === span.key)
                    ? spanOptions
                    : [...spanOptions, { value: span.key, label: span.label }]
                }
                ariaLabel="Day and night spans, noon to noon"
              />
              {earlierSpans.length > 0 && (
                <label className={styles.spanEarlier}>
                  <span>Earlier</span>
                  <select
                    value={earlierSpans.some((s) => s.key === span.key) ? span.key : ''}
                    onChange={(e) => e.target.value && setQueryParam('span', e.target.value)}
                  >
                    <option value="">{count(earlierSpans.length, 'span')}</option>
                    {earlierSpans.map((s) => (
                      <option key={s.key} value={s.key}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            <p className={styles.spanHeading}>
              {span.label}, noon to noon.{' '}
              {span.windows.length > 0
                ? `${count(span.windows.length, 'episode')} past ${coresPhrase}, ${count(
                    span.commands.length,
                    'heavy command',
                  )}.`
                : `No episode past ${coresPhrase}, ${count(span.commands.length, 'heavy command')}.`}
            </p>
            <MachineTimeline
              startMs={span.startMs}
              endMs={span.endMs}
              nowMs={nowMs}
              cpuCores={cores}
              windows={span.windows}
              hours={span.hours}
              recordStartMs={recordStartMs}
              commands={span.commands}
              emptyLoadLabel={
                sampled ? `No episode past ${coresPhrase} in this span` : 'No load samples to draw'
              }
            />
            {span.windows.length > 0 && (
              <DetailTable
                columns={windowColumns}
                rows={span.windows}
                rowKey={(w) => `${w.startedAt}-${w.endedAt}`}
                ariaLabel={`Episodes past ${coresPhrase} in this span`}
              />
            )}
          </>
        ) : (
          <p className={styles.sectionNote}>
            No episode past {coresPhrase} and no heavy command in {windowText}. Spans show up here once
            either is recorded.
          </p>
        )}
      </div>
    ),
  });

  // ── 2. Which projects and agents spent the machine? ────────────────────
  const attribution = computeMachineAttributionTotals(machine);
  const topProject = sortedProjects[0] ?? null;

  const projectColumns: EntityColumn<MachineProjectUsage>[] = [
    { key: 'project', header: 'Project', width: 'minmax(130px, 1.2fr)', render: (p) => p.project },
    {
      key: 'logged',
      header: 'Logged sessions',
      align: 'end',
      width: 'minmax(100px, 0.85fr)',
      sortValue: (p) => p.loggedCoreSeconds,
      render: (p) => <span className={styles.mono}>{formatCoreTime(p.loggedCoreSeconds)}</span>,
    },
    {
      key: 'unlogged',
      header: 'No logged session',
      align: 'end',
      width: 'minmax(110px, 0.9fr)',
      sortValue: (p) => p.unloggedCoreSeconds,
      render: (p) => <span className={styles.mono}>{formatCoreTime(p.unloggedCoreSeconds)}</span>,
    },
    {
      key: 'peakCores',
      header: 'Peak',
      align: 'end',
      width: 'minmax(76px, 0.6fr)',
      sortValue: (p) => p.peakCores,
      render: (p) => <span className={styles.mono}>{formatCores(p.peakCores)}</span>,
    },
    {
      key: 'memory',
      header: 'Peak memory',
      align: 'end',
      width: 'minmax(92px, 0.7fr)',
      sortValue: (p) => p.peakMemoryBytes,
      render: (p) => <span className={styles.mono}>{formatGigabytes(p.peakMemoryBytes)}</span>,
    },
    {
      key: 'saturated',
      header: 'While full',
      align: 'end',
      width: 'minmax(76px, 0.6fr)',
      sortValue: (p) => p.saturatedSeconds,
      render: (p) => <span className={styles.mono}>{formatWallSeconds(p.saturatedSeconds)}</span>,
    },
  ];

  const agentColumns: DetailColumn<MachineAgentUsage>[] = [
    { key: 'agent', header: 'Logged agent', width: 'minmax(130px, 1.2fr)', render: (a) => getToolMeta(a.agent).label },
    {
      key: 'cpu',
      header: 'Core time',
      align: 'end',
      width: 'minmax(96px, 0.8fr)',
      render: (a) => <span className={styles.mono}>{formatCoreTime(a.coreSeconds)}</span>,
    },
    {
      key: 'peak',
      header: 'Peak',
      align: 'end',
      width: 'minmax(76px, 0.6fr)',
      render: (a) => <span className={styles.mono}>{formatCores(a.peakCores)}</span>,
    },
    {
      key: 'commands',
      header: 'Heavy commands',
      align: 'end',
      width: 'minmax(100px, 0.8fr)',
      render: (a) => <span className={styles.mono}>{a.heavyCommandCount}</span>,
    },
    {
      key: 'startedFull',
      header: 'Started into a full machine',
      align: 'end',
      width: 'minmax(150px, 1fr)',
      render: (a) => <span className={styles.mono}>{a.startedIntoFullMachineCount}</span>,
    },
  ];

  const unloggedLine: string[] = [];
  if (attribution.repoUnloggedCoreSeconds > 0) {
    unloggedLine.push(`${formatCoreTime(attribution.repoUnloggedCoreSeconds)} in tracked repos`);
  }
  if (attribution.outsideRepoCoreSeconds != null && attribution.outsideRepoCoreSeconds > 0) {
    unloggedLine.push(`${formatCoreTime(attribution.outsideRepoCoreSeconds)} outside any tracked repo`);
  }

  const byProjectAnswer: ReactNode = topProject ? (
    <>
      <Metric>{topProject.project}</Metric> spent the most,{' '}
      <Metric>{formatCoreTime(projectCoreSeconds(topProject))}</Metric>:{' '}
      {formatCoreTime(topProject.loggedCoreSeconds)} in logged agent sessions and{' '}
      {formatCoreTime(topProject.unloggedCoreSeconds)} with no logged session.
    </>
  ) : attribution.outsideRepoCoreSeconds != null && attribution.outsideRepoCoreSeconds > 0 ? (
    <>
      No tracked repo used measurable CPU in {windowText}. Work outside any tracked repo used{' '}
      <Metric>{formatCoreTime(attribution.outsideRepoCoreSeconds)}</Metric>.
    </>
  ) : (
    <>No project core time was recorded in {windowText}.</>
  );

  const byProjectQuestion = listQuestion({
    id: 'by-project',
    question: 'Which projects and agents spent the machine?',
    answer: byProjectAnswer,
    note: `Core time is CPU cores held over time: one core busy for an hour is 1 core-hr. It is never added to tokens or cost. ${CORE_TIME_FLOOR_NOTE}`,
    children: (
      <div className={styles.machineStack}>
        {sortedProjects.length > 0 && (
          <EntityTable
            columns={projectColumns}
            rows={sortedProjects}
            rowKey={(p) => p.repoId}
            onRowClick={(p) => navigate('project', p.repoId)}
            rowLabel={(p) => `Open the ${p.project} project`}
            actionLabel="Project"
            ariaLabel="Projects by core time"
          />
        )}
        {sortedAgents.length > 0 ? (
          <>
            <h4 className={styles.subhead}>Logged agents</h4>
            <DetailTable
              columns={agentColumns}
              rows={sortedAgents}
              rowKey={(a) => a.agent}
              ariaLabel="Core time joined to logged agent sessions"
            />
          </>
        ) : scopedRepoId ? (
          <p className={styles.sectionNote}>
            Agent core time is recorded for the whole machine, not split by project. The full
            split is on the Overview machine reading.
          </p>
        ) : (
          <p className={styles.sectionNote}>
            No core time was joined to a logged agent session in {windowText}.
          </p>
        )}
        {unloggedLine.length > 0 && (
          <p className={styles.sectionNote}>
            No logged session: {unloggedLine.join(', and ')}. Seorak counts this load but does not
            guess which agent, if any, started it.
          </p>
        )}
      </div>
    ),
  });

  // ── 3. Which commands were running when the machine was full? ──────────
  const commandColumns: DetailColumn<HeavyCommandRun>[] = [
    {
      key: 'command',
      header: 'Command',
      width: 'minmax(120px, 1fr)',
      render: (c) => <span className={styles.mono}>{c.command}</span>,
    },
    {
      key: 'where',
      header: 'Where and whose',
      width: 'minmax(160px, 1.3fr)',
      wrap: true,
      render: (c) => <span className={styles.subtle}>{formatCommandWhere(c)}</span>,
    },
    {
      key: 'when',
      header: 'When',
      width: 'minmax(150px, 1.1fr)',
      render: (c) => <span className={styles.mono}>{formatEpisodeRange(c.startedAt, c.endedAt)}</span>,
    },
    {
      key: 'cores',
      header: 'Cores, avg and peak',
      align: 'end',
      width: 'minmax(120px, 0.9fr)',
      render: (c) => (
        <span className={styles.mono}>
          {c.avgCores.toFixed(1)}, {c.peakCores.toFixed(1)}
        </span>
      ),
    },
    {
      key: 'memory',
      header: 'Peak memory',
      align: 'end',
      width: 'minmax(88px, 0.7fr)',
      render: (c) => <span className={styles.mono}>{formatGigabytes(c.peakMemoryBytes)}</span>,
    },
    {
      key: 'replay',
      header: 'Session',
      align: 'end',
      width: 'minmax(84px, 0.6fr)',
      render: (c) =>
        c.sessionId ? (
          <button
            type="button"
            className={styles.inlineAction}
            onClick={() =>
              navigateToReplay(
                c.sessionId,
                c.repoId,
                overview.rangeDays === 30 || overview.rangeDays === 90 ? overview.rangeDays : 7,
              )
            }
            aria-label={`Replay the session that ran ${c.command}`}
          >
            Replay
          </button>
        ) : (
          <span className={styles.subtle}>none</span>
        ),
    },
  ];

  const topWhileFull = commandsWhileFull[0] ?? null;
  const commandsAnswer: ReactNode =
    commandsWhileFull.length > 0 ? (
      <>
        {countMetric(commandsWhileFull.length, 'heavy command')} ran while the machine was past{' '}
        {allCommandsCoresPhrase}.{' '}
        <Metric>{topWhileFull!.command}</Metric>
        {topWhileFull!.project ? ` in ${topWhileFull!.project}` : ''} held the most,{' '}
        <Metric>{formatCoreTime(commandCoreSeconds(topWhileFull!))}</Metric>.
      </>
    ) : machine.heavyCommands.length > 0 ? (
      <>
        None of the {count(machine.heavyCommands.length, 'heavy command')} in {windowText} ran while the
        machine was past {allCommandsCoresPhrase}.
      </>
    ) : (
      <>No heavy command was recorded in {windowText}.</>
    );

  const commandsQuestion = listQuestion({
    id: 'commands',
    question: 'Which commands were running when the machine was full?',
    answer: commandsAnswer,
    note:
      machine.heavyCommands.length > 0
        ? 'Commands are named by program and kind only. Arguments, paths, and prompts never leave the computer.'
        : undefined,
    children: (
      <div className={styles.machineStack}>
        {commandsWhileFull.length > 0 && (
          <DetailTable
            columns={commandColumns}
            rows={commandsWhileFull}
            rowKey={(c) => `${c.deviceKey}:${c.commandRunId}`}
            ariaLabel={`Heavy commands that ran while the machine was past ${allCommandsCoresPhrase}`}
          />
        )}
        {otherCommands.length > 0 && (
          <>
            <h4 className={styles.subhead}>Other heavy commands</h4>
            <DetailTable
              columns={commandColumns}
              rows={otherCommands}
              rowKey={(c) => `${c.deviceKey}:${c.commandRunId}`}
              ariaLabel="Heavy commands that ran while the machine had room"
            />
          </>
        )}
        {machine.heavyCommands.length === 0 && (
          <p className={styles.sectionNote}>
            A command shows up here when it holds several cores or several gigabytes for a sustained
            stretch.
          </p>
        )}
      </div>
    ),
  });

  // ── 4. Did a heavy command start into a full machine? ──────────────────
  const startedFull = machine.heavyCommands
    .filter((c) => c.startedIntoFullMachine)
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  const multiplier = overview.thresholds.fullMachineLoadMultiplier;
  const minCores = overview.thresholds.heavyCommandMinCores;
  const fullAt =
    multiplier === 1
      ? 'one full set of cores'
      : `${multiplier} times ${ !multiDevice && cores ? `its ${cores} cores` : 'its cores'}`;
  const machineNudges = fired
    .filter((e) => e.kind === 'full_machine')
    .filter((e) => !scopedRepoId || e.repoId === scopedRepoId)
    .filter((e) => {
      if (!span) return true;
      const t = Date.parse(e.triggeredAt);
      return Number.isFinite(t) && t >= span.startMs && t < span.endMs;
    })
    .sort((a, b) => Date.parse(b.triggeredAt) - Date.parse(a.triggeredAt));

  const startedColumns: DetailColumn<HeavyCommandRun>[] = [
    {
      key: 'command',
      header: 'Command',
      width: 'minmax(120px, 1fr)',
      render: (c) => <span className={styles.mono}>{c.command}</span>,
    },
    {
      key: 'where',
      header: 'Where and whose',
      width: 'minmax(160px, 1.3fr)',
      wrap: true,
      render: (c) => <span className={styles.subtle}>{formatCommandWhere(c)}</span>,
    },
    {
      key: 'at',
      header: 'Started',
      width: 'minmax(110px, 0.8fr)',
      render: (c) => (
        <span className={styles.mono}>
          {`${formatMonthDay(Date.parse(c.startedAt))}, ${formatLocalClock(c.startedAt)}`}
        </span>
      ),
    },
    {
      key: 'load',
      header: 'Load at start',
      align: 'end',
      width: 'minmax(150px, 1fr)',
      render: (c) => (
        <span className={styles.mono}>
          {c.load1mAtStart != null
            ? `${formatThreads(c.load1mAtStart)} on ${c.cpuCores} cores`
            : 'not sampled'}
        </span>
      ),
    },
  ];

  const nudgeColumns: DetailColumn<Intervention>[] = [
    {
      key: 'when',
      header: 'Fired',
      width: 'minmax(96px, 0.7fr)',
      render: (e) => (
        <span className={styles.mono} title={e.triggeredAt}>
          {formatRelativeTime(e.triggeredAt)}
        </span>
      ),
    },
    { key: 'project', header: 'Title', width: 'minmax(110px, 0.8fr)', render: (e) => e.project },
    {
      key: 'body',
      header: 'What it said',
      width: 'minmax(220px, 2fr)',
      wrap: true,
      render: (e) => <span className={styles.subtle}>{e.body}</span>,
    },
  ];

  const nudgeAnswer: ReactNode =
    startedFull.length > 0 ? (
      <>
        {countMetric(startedFull.length, 'heavy command')} started while the machine was already
        past {allCommandsCoresPhrase}
        {startedFull[0] ? (
          <>
            , most recently <Metric>{startedFull[0].command}</Metric> at{' '}
            {formatLocalClock(startedFull[0].startedAt)}
          </>
        ) : null}
        .
      </>
    ) : (
      <>No heavy command started into a full machine in {windowText}.</>
    );

  const nudgeQuestion = listQuestion({
    id: 'nudge',
    question: 'Did a heavy command start into a full machine?',
    answer: nudgeAnswer,
    note: 'Seorak tells you and stops there. Pausing or stopping a command happens in the app or terminal that runs it.',
    children: (
      <div className={styles.machineStack}>
        <p className={styles.sectionNote}>
          The machine-full nudge fires when a command holding at least {count(minCores, 'core')}{' '}
          starts while load is at or past {fullAt}. Both limits are yours to change in Settings,
          under Alerts.
        </p>
        {startedFull.length > 0 && (
          <DetailTable
            columns={startedColumns}
            rows={startedFull}
            rowKey={(c) => `${c.deviceKey}:${c.commandRunId}`}
            ariaLabel="Heavy commands that started into a full machine"
          />
        )}
        <h4 className={styles.subhead}>
          {span ? `Machine-full nudges fired (${span.label}, noon to noon)` : 'Machine-full nudges fired'}
        </h4>
        {firedStatus !== 'ready' && firedStatus !== 'stale' ? (
          <p className={styles.sectionNote}>Fired nudges are still loading.</p>
        ) : machineNudges.length > 0 ? (
          <DetailTable
            columns={nudgeColumns}
            rows={machineNudges}
            rowKey={(e) => `${e.triggeredAt}-${e.body}`}
            ariaLabel="Machine-full nudges that fired"
          />
        ) : (
          <p className={styles.sectionNote}>
            None in {span ? 'this noon-to-noon span' : 'the fired list'}. When one fires, its text
            shows up here as it was sent.
          </p>
        )}
      </div>
    ),
  });

  const questions: FocusedQuestion[] = [
    saturationQuestion,
    byProjectQuestion,
    commandsQuestion,
    nudgeQuestion,
  ];

  return (
    <FocusedDetailView
      questions={questions}
      activeId={activeId}
      onSelect={(id) => setQueryParam('q', id)}
    />
  );
}
