/**
 * dashboard.ts: PURE helpers resolving where the primary web dashboard lives.
 * Loopback installs serve the primary dashboard directly from the collector
 * daemon on http://127.0.0.1:<port>/dashboard (default 4317); a deployed
 * remote worker serves the web build as its own static assets at the same
 * origin.
 */

export const DEFAULT_DASHBOARD_PORT = 4317;

/** Resolve the origin that serves the dashboard. */
export function dashboardUrl(
  workerUrl: string,
  localPort: number = DEFAULT_DASHBOARD_PORT,
): string {
  const trimmed = workerUrl.trim().replace(/\/$/, "");
  if (
    !trimmed ||
    trimmed.includes("localhost") ||
    trimmed.includes("127.0.0.1")
  ) {
    return `http://127.0.0.1:${localPort}`;
  }
  return trimmed;
}

/**
 * Deep link to the dashboard SPA (<origin>/dashboard), optionally carrying a
 * one-click sign-in #token fragment when printing a remote worker link once.
 */
export function dashboardDeepLink(
  workerUrl: string,
  token?: string,
  localPort: number = DEFAULT_DASHBOARD_PORT,
): string {
  const base = `${dashboardUrl(workerUrl, localPort)}/dashboard`;
  return token ? `${base}#token=${encodeURIComponent(token)}` : base;
}
