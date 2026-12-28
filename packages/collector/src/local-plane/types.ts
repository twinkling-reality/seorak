import type { Server } from "node:http";
import type { Server as SecureServer } from "node:https";
import type { MachinePosture } from "../capacity-sampling.ts";
import type { DaemonCapacityReader } from "../local-resource-queries.ts";

export type DashboardBundle =
  | { readonly state: "ready"; readonly root: string }
  | { readonly state: "absent" }
  | {
      readonly state: "protocol-mismatch";
      readonly root: string;
      /** What the bundle declared, or null when it declared nothing readable. */
      readonly declared: number | null;
    };

export interface LocalPlaneOptions {
  /** Collector state directory override; defaults to `SEORAK_DIR`. */
  directory?: string;
  /** Process environment override for action queueing (`SEORAK_ACTIONS`); defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Built dashboard directory. `null` disables asset serving entirely. */
  assetsDirectory?: string | null;
  /** Injectable integration authority/query clock for deterministic gates. */
  integrationNow?: () => Date;
  /**
   * Injectable capacity reading for tests and gates, so the `capacity_check`
   * read never samples the machine they run on. Default: observe this machine,
   * with tools that end when the plane closes.
   */
  readCapacity?: DaemonCapacityReader;
  /** The same for a preflight with no recent stored reading. */
  readMachinePosture?: () => Promise<MachinePosture>;
}

/** The options as a request is served with them. */
export type ServedPlaneOptions = LocalPlaneOptions &
  Required<Pick<LocalPlaneOptions, "readCapacity" | "readMachinePosture">> & {
    /** Aborted when the plane closes: what a request still waits for ends then. */
    closing: AbortSignal;
  };

export interface StartedLocalPlane {
  server: Server | SecureServer;
  /** Base URL of the route contract. */
  url: string;
  /** Where the primary dashboard opens, or null when no bundle is installed. */
  dashboardUrl: string | null;
  /**
   * Why there is no dashboard URL, when the reason is a bundle this plane
   * REFUSED rather than one it never found. Null in both healthy cases.
   */
  dashboardRefusal: string | null;
  /** Shut the plane down and resolve once its sockets close. The last open plane
   *  in the process also ends the projection thread they share. */
  close(): Promise<void>;
}
