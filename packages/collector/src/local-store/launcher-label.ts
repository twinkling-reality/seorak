/**
 * The launcher label rule on its own, so that `../hook-capture.ts`, which only reads
 * the environment, loads no store.
 */

/**
 * The shape a launcher label must have, after `hookLauncherLabel` lowercases it. The
 * same rule is the `local_session_launcher` CHECK, so the table cannot hold a label
 * this code would have refused.
 */
export const LAUNCHER_LABEL_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
