// Lightweight demo scenario identifiers with zero fixture imports so
// demoMode.ts never drags synthetic demo payloads into the eager entry chunk.
export const DEMO_SCENARIO_IDS = [
  'healthy',
  'empty',
  'solo-cc',
  'no-live-sessions',
  'high-cost',
  'overnight-machine',
  'no-machine-readings',
  'machine-unsampled',
] as const;

export type DemoScenarioId = (typeof DEMO_SCENARIO_IDS)[number];

export const DEFAULT_SCENARIO: DemoScenarioId = 'healthy';

const SCENARIO_SET: ReadonlySet<string> = new Set(DEMO_SCENARIO_IDS);

export function isDemoScenarioId(value: string | null | undefined): value is DemoScenarioId {
  return typeof value === 'string' && SCENARIO_SET.has(value);
}
