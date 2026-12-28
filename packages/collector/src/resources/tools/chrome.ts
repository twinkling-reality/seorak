/**
 * The Chrome tool adapter (ADR 011 decision 5). Its caches are catalog rule
 * S2; this adapter names the app's processes, so the classifier can hold a
 * cache while Chrome (or a headless Chrome a test harness started) runs.
 */
import type { ToolFinder } from "./types.ts";

/** The command descriptor a headless Chrome carries (`--headless` in its arguments). */
export const HEADLESS_CHROME_PROCESS = "chrome:headless";

export const CHROME: ToolFinder = {
  tool: "chrome",
  appProcesses: ["chrome", HEADLESS_CHROME_PROCESS],
};
