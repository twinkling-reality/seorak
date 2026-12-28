// Per-computer hardware, hourly load, saturation episodes, per-project / per-agent
// CPU attribution, and episodic heavy-command schemas on OverviewSnapshot.machine.
import { z } from 'zod';
import type {
  HeavyCommandRun,
  MachineAgentUsage,
  MachineDeviceReading,
  MachineHardwareSummary,
  MachineLiveSample,
  MachineLoadHour,
  MachineProjectUsage,
  MachineReadingSnapshot,
  MachineSaturationEpisode,
  MachineSaturationSummary,
} from '@seorak/types';

export const machineHardwareSummarySchema: z.ZodType<MachineHardwareSummary> = z.object({
  chip: z.string().nullable(),
  physicalCores: z.number().nullable(),
  cpuCores: z.number(),
  memoryBytes: z.number(),
});

export const machineLiveSampleSchema: z.ZodType<MachineLiveSample> = z.object({
  observedAt: z.string(),
  load1m: z.number(),
  swapUsedBytes: z.number().nullable(),
  saturated: z.boolean(),
});

export const machineSaturationSummarySchema: z.ZodType<MachineSaturationSummary> = z.object({
  observedSeconds: z.number(),
  saturatedSeconds: z.number(),
  peakLoad1m: z.number().nullable(),
  peakAt: z.string().nullable(),
  peakSwapBytes: z.number().nullable(),
});

export const machineSaturationEpisodeSchema: z.ZodType<MachineSaturationEpisode> = z.object({
  startedAt: z.string(),
  endedAt: z.string(),
  durationSeconds: z.number(),
  peakLoad1m: z.number(),
  avgLoad1m: z.number(),
  peakSwapBytes: z.number().nullable(),
  repoIds: z.array(z.string()),
  agents: z.array(z.string()),
  cpuCores: z.number(),
});

export const machineLoadHourSchema: z.ZodType<MachineLoadHour> = z.object({
  hour: z.string(),
  cpuCores: z.number(),
  observedSeconds: z.number(),
  saturatedSeconds: z.number(),
  peakLoad1m: z.number().nullable(),
  peakSwapBytes: z.number().nullable(),
});

export const machineDeviceReadingSchema: z.ZodType<MachineDeviceReading> = z.object({
  deviceKey: z.string(),
  hardware: machineHardwareSummarySchema,
  live: machineLiveSampleSchema.nullable(),
  saturation: machineSaturationSummarySchema,
  windows: z.array(machineSaturationEpisodeSchema),
  hours: z.array(machineLoadHourSchema),
});

export const machineProjectUsageSchema: z.ZodType<MachineProjectUsage> = z.object({
  repoId: z.string(),
  project: z.string(),
  loggedCoreSeconds: z.number(),
  unloggedCoreSeconds: z.number(),
  peakCores: z.number(),
  peakMemoryBytes: z.number().nullable(),
  saturatedSeconds: z.number(),
  heavyCommandCount: z.number(),
});

export const machineAgentUsageSchema: z.ZodType<MachineAgentUsage> = z.object({
  agent: z.string(),
  coreSeconds: z.number(),
  peakCores: z.number(),
  heavyCommandCount: z.number(),
  startedIntoFullMachineCount: z.number(),
});

export const heavyCommandRunSchema: z.ZodType<HeavyCommandRun> = z.object({
  commandRunId: z.string(),
  deviceKey: z.string(),
  command: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  durationSeconds: z.number(),
  avgCores: z.number(),
  peakCores: z.number(),
  peakMemoryBytes: z.number().nullable(),
  cpuCores: z.number(),
  load1mAtStart: z.number().nullable(),
  startedIntoFullMachine: z.boolean(),
  ranDuringSaturation: z.boolean(),
  repoId: z.string().nullable(),
  project: z.string().nullable(),
  sessionId: z.string().nullable(),
  agent: z.string().nullable(),
});

export const machineReadingSnapshotSchema: z.ZodType<MachineReadingSnapshot> = z.object({
  machines: z.array(machineDeviceReadingSchema),
  byProject: z.array(machineProjectUsageSchema),
  byAgent: z.array(machineAgentUsageSchema),
  unattributedCoreSeconds: z.number().nullable(),
  heavyCommands: z.array(heavyCommandRunSchema),
});
