declare module "*bench-local-history-scale.mjs" {
  import type { DatabaseSync, SQLInputValue } from "node:sqlite";

  export interface SeedSyntheticOptions {
    sessions?: number;
    eventsPerSession?: number;
    seed?: number;
    nowMs?: number;
    /** How many times each hour's `machine.load` row is sent. Default 1. */
    loadSnapshotsPerHour?: number;
    verifySample?: boolean;
  }

  export interface SeededScaleHistory {
    seed: number;
    nowMs: number;
    sessions: number;
    displayableSessions: number;
    events: number;
    kindCounts: Record<string, number>;
    repos: unknown[];
    samples: Record<string, unknown>;
  }

  export interface ScaleQueryBenchmark {
    name: string;
    source: string;
    sql: string;
    params: readonly SQLInputValue[];
  }

  export function seedSyntheticLocalHistory(
    database: DatabaseSync,
    options?: SeedSyntheticOptions,
  ): SeededScaleHistory;

  export function buildQueryBenchmarks(
    database: DatabaseSync,
    directory: string,
    seeded: SeededScaleHistory,
  ): ScaleQueryBenchmark[];

  export function explainQueryPlan(
    database: DatabaseSync,
    sql: string,
    params?: readonly SQLInputValue[],
  ): string[];
}
