import { existsSync, lstatSync, readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { extname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { DATA_PLANE_PROTOCOL_VERSION } from "@seorak/types/data-plane";
import { collectorPackageRoot } from "../package-layout.ts";
import type { PlaneBinding } from "../plane-binding.ts";
import { DASHBOARD_CSP, headersFor } from "./http.ts";
import type { DashboardBundle } from "./types.ts";

export const DASHBOARD_PACKAGE = "@seorak/dashboard";
const DASHBOARD_PROTOCOL_MANIFEST = "data-plane-protocol.json";

const ASSET_CONTENT_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function declaredProtocolVersion(root: string): number | null {
  try {
    const declared = (
      JSON.parse(
        readFileSync(join(root, DASHBOARD_PROTOCOL_MANIFEST), "utf8"),
      ) as { dataPlaneProtocolVersion?: unknown }
    ).dataPlaneProtocolVersion;
    return typeof declared === "number" ? declared : null;
  } catch {
    return null;
  }
}

export function resolveDashboardBundleWith(
  packagedAssets: () => string | null,
  explicit?: string | null,
): DashboardBundle {
  if (explicit === null) return { state: "absent" };
  const candidates: string[] = [];
  if (explicit !== undefined) candidates.push(explicit);
  const configured = process.env.SEORAK_WEB_DIST;
  if (configured !== undefined && configured !== "" && isAbsolute(configured)) {
    candidates.push(configured);
  }
  const packaged = packagedAssets();
  if (packaged !== null) candidates.push(packaged);
  try {
    candidates.push(join(collectorPackageRoot(), "..", "web", "dist-dashboard"));
  } catch {
    // No package root means no checkout sibling to look beside.
  }
  for (const candidate of candidates) {
    const root = normalize(resolve(candidate));
    if (!existsSync(join(root, "index.html"))) continue;
    const declared = declaredProtocolVersion(root);
    if (declared !== DATA_PLANE_PROTOCOL_VERSION) {
      return { state: "protocol-mismatch", root, declared };
    }
    return { state: "ready", root };
  }
  return { state: "absent" };
}

export function dashboardBundleRefusal(bundle: DashboardBundle): string | null {
  if (bundle.state !== "protocol-mismatch") return null;
  const declared =
    bundle.declared === null
      ? "declares no data-plane protocol version"
      : `declares data-plane protocol ${bundle.declared}`;
  return (
    `dashboard bundle refused: ${bundle.root} ${declared}, and this collector speaks ` +
    `${DATA_PLANE_PROTOCOL_VERSION}. Serving it would show a sign-in screen instead of this ` +
    `machine's history, because the dashboard cannot read a descriptor from a protocol it was ` +
    `not built against. The route contract is unaffected. Install a matching ${DASHBOARD_PACKAGE}, ` +
    `or point SEORAK_WEB_DIST at a bundle built from this collector's version.`
  );
}

interface ResolvedAsset {
  path: string;
  contentType: string;
  html: boolean;
}

function resolveAsset(root: string, pathname: string): ResolvedAsset | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const target = normalize(resolve(root, `.${decoded}`));
  if (target !== root && !target.startsWith(root + sep)) return null;
  const extension = extname(target).toLowerCase();
  const contentType = ASSET_CONTENT_TYPES[extension];
  if (contentType === undefined) return null;
  if (!existsSync(target)) return null;
  const stat = lstatSync(target);
  if (!stat.isFile()) return null;
  return { path: target, contentType, html: extension === ".html" };
}

export function isDashboardAppPath(path: string): boolean {
  const normalized = path.replace(/\/+$/, "") || "/";
  if (normalized === "/dashboard" || normalized === "/dashboard.html") return true;
  return (
    normalized.startsWith("/dashboard/") || normalized.startsWith("/dashboard.html/")
  );
}

export function serveAsset(
  binding: PlaneBinding,
  res: ServerResponse,
  root: string,
  path: string,
): boolean {
  const direct = path === "/" ? null : resolveAsset(root, path);
  const asset =
    direct ??
    (extname(path) === "" && isDashboardAppPath(path)
      ? resolveAsset(root, "/index.html")
      : null);
  if (asset === null) return false;
  res.writeHead(200, {
    ...headersFor(binding),
    "content-type": asset.contentType,
    ...(asset.html ? { "content-security-policy": DASHBOARD_CSP } : {}),
  });
  res.end(readFileSync(asset.path));
  return true;
}
