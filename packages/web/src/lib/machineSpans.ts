// Day-and-night spans for one computer's machine reading.
//
// A span runs from local noon to the next local noon, so an unattended night
// sits whole inside one span instead of being cut at midnight. A span is
// listed when it holds a sampled hour, a past-cores episode, or a heavy
// command. A span with none of those is unknown, not calm, so it is never
// offered as an empty day; inside a listed span, an hour the observer did not
// sample is drawn as not sampled rather than as low load.
import {
  MACHINE_OVERVIEW_LIMITS,
  type HeavyCommandRun,
  type MachineLoadHour,
  type MachineSaturationEpisode,
} from '@seorak/types';
import { formatMonthDay } from './machineFormat.js';

export const SPAN_ANCHOR_HOUR = 12;

const HOUR_MS = 3_600_000;

/** An hour sampled for less than this share of its elapsed time is drawn as
 *  partly sampled: its peak is real, but the rest of the hour went unwatched. */
export const PARTLY_SAMPLED_SHARE = 0.75;

export interface MachineSpan {
  /** Local date of the span's opening noon, "YYYY-MM-DD"; the `span` query value. */
  key: string;
  startMs: number;
  endMs: number;
  /** "Nov 23 to 24" or "Nov 30 to Dec 1". */
  label: string;
  windows: MachineSaturationEpisode[];
  commands: HeavyCommandRun[];
  /** Hourly rows overlapping the span, oldest first. */
  hours: MachineLoadHour[];
  /** Seconds the observer sampled across those hours. */
  sampledSeconds: number;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Local noon at or before `ms`. */
export function spanStartFor(ms: number): number {
  const d = new Date(ms);
  const anchor = new Date(d.getFullYear(), d.getMonth(), d.getDate(), SPAN_ANCHOR_HOUR);
  if (anchor.getTime() > ms) anchor.setDate(anchor.getDate() - 1);
  return anchor.getTime();
}

/** The following local noon; a calendar step, so DST days stay 23 or 25 hours. */
export function spanEndFor(startMs: number): number {
  const d = new Date(startMs);
  d.setDate(d.getDate() + 1);
  return d.getTime();
}

function spanKey(startMs: number): string {
  const d = new Date(startMs);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function spanLabel(startMs: number, endMs: number): string {
  const start = new Date(startMs);
  const end = new Date(endMs);
  if (start.getMonth() === end.getMonth()) {
    return `${formatMonthDay(startMs)} to ${end.getDate()}`;
  }
  return `${formatMonthDay(startMs)} to ${formatMonthDay(endMs)}`;
}

function overlaps(startMs: number, endMs: number, spanStart: number, spanEnd: number): boolean {
  return startMs < spanEnd && endMs > spanStart;
}

function itemRange(startedAt: string, endedAt: string | null, nowMs: number): [number, number] | null {
  const s = Date.parse(startedAt);
  if (!Number.isFinite(s)) return null;
  const e = endedAt ? Date.parse(endedAt) : nowMs;
  return [s, Number.isFinite(e) && e > s ? e : s + 1];
}

function hourRange(h: MachineLoadHour): [number, number] | null {
  const s = Date.parse(h.hour);
  return Number.isFinite(s) ? [s, s + HOUR_MS] : null;
}

/** Spans holding any sampled hour, episode, or heavy command, newest first. */
export function buildMachineSpans(
  windows: readonly MachineSaturationEpisode[],
  commands: readonly HeavyCommandRun[],
  nowMs: number,
  hours: readonly MachineLoadHour[] = [],
): MachineSpan[] {
  const ranges: Array<[number, number]> = [];
  for (const w of windows) {
    const r = itemRange(w.startedAt, w.endedAt, nowMs);
    if (r) ranges.push(r);
  }
  for (const c of commands) {
    const r = itemRange(c.startedAt, c.endedAt, nowMs);
    if (r) ranges.push(r);
  }
  for (const h of hours) {
    if (!(h.observedSeconds > 0)) continue;
    const r = hourRange(h);
    if (r) ranges.push(r);
  }

  const starts = new Set<number>();
  for (const [s, e] of ranges) {
    for (let cursor = spanStartFor(s); cursor < e; cursor = spanEndFor(cursor)) {
      starts.add(cursor);
    }
  }

  return [...starts]
    .sort((a, b) => b - a)
    .map((startMs) => {
      const endMs = spanEndFor(startMs);
      const spanHours = hours
        .filter((h) => {
          const r = hourRange(h);
          return r !== null && overlaps(r[0], r[1], startMs, endMs);
        })
        .sort((a, b) => Date.parse(a.hour) - Date.parse(b.hour));
      return {
        key: spanKey(startMs),
        startMs,
        endMs,
        label: spanLabel(startMs, endMs),
        windows: windows
          .filter((w) => {
            const r = itemRange(w.startedAt, w.endedAt, nowMs);
            return r !== null && overlaps(r[0], r[1], startMs, endMs);
          })
          .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt)),
        commands: commands
          .filter((c) => {
            const r = itemRange(c.startedAt, c.endedAt, nowMs);
            return r !== null && overlaps(r[0], r[1], startMs, endMs);
          })
          .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt)),
        hours: spanHours,
        sampledSeconds: spanHours.reduce((s, h) => s + Math.max(0, h.observedSeconds), 0),
      };
    });
}

/** The requested span, else the newest span with a past-cores episode, else the newest. */
export function pickMachineSpan(spans: readonly MachineSpan[], key: string | null): MachineSpan | null {
  if (spans.length === 0) return null;
  if (key) {
    const match = spans.find((s) => s.key === key);
    if (match) return match;
  }
  return spans.find((s) => s.windows.length > 0) ?? spans[0]!;
}

/**
 * Where the hourly record begins when the projection dropped older hours to
 * stay under its cap, else null. Hours before it were not kept, which is not
 * the same as not sampled.
 */
export function hourlyRecordStart(hours: readonly MachineLoadHour[]): number | null {
  if (hours.length < MACHINE_OVERVIEW_LIMITS.hours) return null;
  const first = Date.parse(hours[0]!.hour);
  return Number.isFinite(first) ? first : null;
}

export type HourSlotState = 'sampled' | 'partly-sampled' | 'not-sampled' | 'not-kept' | 'future';

export interface HourSlot {
  startMs: number;
  endMs: number;
  state: HourSlotState;
  /** The hour's row, when the computer sent one. */
  hour: MachineLoadHour | null;
}

/**
 * Every UTC hour touching [startMs, endMs), clipped to the span, with what the
 * record says about it. An hour with no row, or with nothing sampled, is
 * `not-sampled`: a gap in the record, never a quiet hour.
 */
export function buildHourSlots(
  startMs: number,
  endMs: number,
  nowMs: number,
  hours: readonly MachineLoadHour[],
  recordStartMs: number | null = null,
): HourSlot[] {
  const byStart = new Map<number, MachineLoadHour>();
  for (const h of hours) {
    const s = Date.parse(h.hour);
    if (Number.isFinite(s)) byStart.set(s, h);
  }
  const slots: HourSlot[] = [];
  for (let hourStart = Math.floor(startMs / HOUR_MS) * HOUR_MS; hourStart < endMs; hourStart += HOUR_MS) {
    const s = Math.max(hourStart, startMs);
    const e = Math.min(hourStart + HOUR_MS, endMs);
    const hour = byStart.get(hourStart) ?? null;
    let state: HourSlotState;
    if (hourStart >= nowMs) {
      state = 'future';
    } else if (hour && hour.observedSeconds > 0 && hour.peakLoad1m != null) {
      const elapsedSeconds = (Math.min(hourStart + HOUR_MS, nowMs) - hourStart) / 1000;
      state = hour.observedSeconds < elapsedSeconds * PARTLY_SAMPLED_SHARE ? 'partly-sampled' : 'sampled';
    } else if (recordStartMs !== null && hourStart < recordStartMs) {
      state = 'not-kept';
    } else {
      state = 'not-sampled';
    }
    slots.push({ startMs: s, endMs: e, state, hour });
  }
  return slots;
}

/** Contiguous runs of slots in the same unsampled state, for one label per run. */
export function gapRuns(
  slots: readonly HourSlot[],
): Array<{ startMs: number; endMs: number; state: 'not-sampled' | 'not-kept' }> {
  const runs: Array<{ startMs: number; endMs: number; state: 'not-sampled' | 'not-kept' }> = [];
  for (const slot of slots) {
    if (slot.state !== 'not-sampled' && slot.state !== 'not-kept') continue;
    const last = runs[runs.length - 1];
    if (last && last.state === slot.state && last.endMs === slot.startMs) last.endMs = slot.endMs;
    else runs.push({ startMs: slot.startMs, endMs: slot.endMs, state: slot.state });
  }
  return runs;
}
