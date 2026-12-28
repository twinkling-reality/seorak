/**
 * local-chat-config.ts — loopback-only configuration for optional local/BYOK
 * chat synthesis on the developer's own machine.
 *
 * Stored in `<SEORAK_DIR>/chat-config.json` with mode 0600. Secrets never leave
 * this machine, are never echoed back over HTTP (only `hasApiKey` and a short
 * masked tail `keyHint` are returned), and default to `provider: "deterministic"`
 * so Ask works offline with zero cost out of the box.
 */
import type {
  LocalChatConfigPatch,
  LocalChatConfigView,
  LocalChatProviderKind,
} from "@seorak/types";
import { readStoredFamilies } from "./local-plane/settings.ts";
import { localChatConfigPath } from "./paths.ts";

export interface LocalChatConfigRecord {
  provider: LocalChatProviderKind;
  endpoint: string | null;
  model: string | null;
  apiKey: string | null;
}

/** `apiKeyFor` is the origin that the key was saved for, such as "https://api.openai.com". */
interface StoredChatConfig extends LocalChatConfigRecord {
  apiKeyFor: string | null;
}

export const DEFAULT_LOCAL_CHAT_CONFIG: Readonly<LocalChatConfigRecord> = Object.freeze({
  provider: "deterministic",
  endpoint: null,
  model: null,
  apiKey: null,
});

const PROVIDERS = new Set<LocalChatProviderKind>([
  "deterministic",
  "ollama",
  "openai-compatible",
  "openai",
  "anthropic",
]);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function defaultEndpointForProvider(provider: LocalChatProviderKind): string | null {
  switch (provider) {
    case "ollama":
      return "http://127.0.0.1:11434";
    case "openai-compatible":
      return "http://127.0.0.1:11434/v1";
    case "openai":
      return "https://api.openai.com/v1";
    case "anthropic":
      return "https://api.anthropic.com/v1";
    case "deterministic":
      return null;
  }
}

/** Read 2026-12-25 on developers.openai.com/api/docs/deprecations: gpt-4o-mini ends on
 *  2027-01-14, and this is the replacement that the page names. */
export const DEFAULT_OPENAI_MODEL = "gpt-6-luna";

export function defaultModelForProvider(provider: LocalChatProviderKind): string | null {
  switch (provider) {
    case "ollama":
      return "llama3.2";
    case "openai-compatible":
      return "llama3.2";
    case "openai":
      return DEFAULT_OPENAI_MODEL;
    case "anthropic":
      return "claude-haiku-4-5-20251001";
    case "deterministic":
      return null;
  }
}

export function maskApiKey(apiKey: string | null): string | null {
  if (!apiKey) return null;
  const trimmed = apiKey.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length <= 4) return "...";
  return `...${trimmed.slice(-4)}`;
}

export function toLocalChatConfigView(record: LocalChatConfigRecord): LocalChatConfigView {
  const hasApiKey = typeof record.apiKey === "string" && record.apiKey.trim().length > 0;
  return {
    provider: record.provider,
    endpoint: record.endpoint,
    model: record.model,
    hasApiKey,
    keyHint: hasApiKey ? maskApiKey(record.apiKey) : null,
  };
}

export function validateChatEndpoint(
  provider: LocalChatProviderKind,
  rawEndpoint: string | null,
): string | null {
  if (provider === "deterministic") return null;
  const trimmed = rawEndpoint?.trim() ?? "";
  if (!trimmed) return defaultEndpointForProvider(provider);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Endpoint must be a valid http or https URL.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Endpoint URL must not embed credentials.");
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "169.254.169.254" || host === "metadata.google.internal") {
    throw new Error("Endpoint host is not permitted.");
  }
  if (provider === "ollama") {
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Ollama endpoint must use http or https.");
    }
    if (!LOOPBACK_HOSTS.has(host)) {
      throw new Error("Ollama endpoint must point to localhost or 127.0.0.1.");
    }
  } else if (provider === "openai-compatible") {
    const isLoopback = LOOPBACK_HOSTS.has(host);
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
      throw new Error("OpenAI-compatible endpoints must use https or loopback http.");
    }
  } else {
    if (parsed.protocol !== "https:") {
      throw new Error("Provider endpoint must use https.");
    }
  }
  return parsed.toString().replace(/\/+$/, "");
}

function coerceProvider(value: unknown): LocalChatProviderKind {
  return typeof value === "string" && PROVIDERS.has(value as LocalChatProviderKind)
    ? (value as LocalChatProviderKind)
    : "deterministic";
}

function coerceModel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : null;
}

function coerceApiKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 512 ? trimmed : null;
}

const originOf = (endpoint: string | null): string | null =>
  endpoint === null ? null : new URL(endpoint).origin;

/** What the file holds, the defaults without one. Throws when it is there and does not tell. */
function readStoredChatConfig(directory?: string): StoredChatConfig {
  const stored = readStoredFamilies(localChatConfigPath(directory));
  const provider = coerceProvider(stored.provider);
  let endpoint: string | null = null;
  try {
    endpoint = validateChatEndpoint(
      provider,
      typeof stored.endpoint === "string" ? stored.endpoint : null,
    );
  } catch {
    endpoint = defaultEndpointForProvider(provider);
  }
  const model = coerceModel(stored.model) ?? defaultModelForProvider(provider);
  const apiKey = coerceApiKey(stored.apiKey);
  // A file of an older version does not say it, and its key went to the endpoint beside it.
  const { apiKeyFor: storedFor = originOf(endpoint) } = stored;
  const apiKeyFor = typeof storedFor === "string" ? storedFor : null;
  return { provider, endpoint, model, apiKey, apiKeyFor };
}

/** Holds no key that was saved for another provider or host, because it would be sent there. */
export function readLocalChatConfig(directory?: string): LocalChatConfigRecord {
  try {
    const { apiKeyFor, ...record } = readStoredChatConfig(directory);
    const isForHere = record.provider === "deterministic" || apiKeyFor === originOf(record.endpoint);
    return isForHere ? record : { ...record, apiKey: null };
  } catch {
    return { ...DEFAULT_LOCAL_CHAT_CONFIG };
  }
}

export function readLocalChatConfigView(directory?: string): LocalChatConfigView {
  return toLocalChatConfigView(readLocalChatConfig(directory));
}

/** The stored config with `patch` applied. Throws when the patch is not allowed, and when
 *  the file cannot be read or is damaged: a save would then drop the API key in it. */
export function changedLocalChatConfig(
  patch: LocalChatConfigPatch,
  directory?: string,
): StoredChatConfig {
  const current = readStoredChatConfig(directory);
  const provider =
    patch.provider !== undefined
      ? (() => {
          if (!PROVIDERS.has(patch.provider)) {
            throw new Error(`Unsupported chat provider: ${String(patch.provider)}`);
          }
          return patch.provider;
        })()
      : current.provider;

  const providerChanged = provider !== current.provider;
  const rawEndpoint =
    patch.endpoint !== undefined
      ? patch.endpoint
      : providerChanged
        ? defaultEndpointForProvider(provider)
        : current.endpoint;
  const endpoint = validateChatEndpoint(provider, rawEndpoint);

  let model: string | null;
  if (patch.model !== undefined) {
    if (patch.model === null || patch.model.trim() === "") {
      model = defaultModelForProvider(provider);
    } else {
      const trimmed = patch.model.trim();
      if (trimmed.length > 128) throw new Error("Model name must be 128 characters or fewer.");
      model = trimmed;
    }
  } else if (providerChanged) {
    model = defaultModelForProvider(provider);
  } else {
    model = current.model ?? defaultModelForProvider(provider);
  }

  let { apiKey, apiKeyFor } = current;
  if (patch.apiKey !== undefined) {
    apiKeyFor = originOf(endpoint);
    if (patch.apiKey === null || patch.apiKey.trim() === "") {
      apiKey = null;
    } else {
      const trimmed = patch.apiKey.trim();
      if (trimmed.length > 512) throw new Error("API key is too long.");
      apiKey = trimmed;
    }
  }

  return {
    provider,
    endpoint,
    model: provider === "deterministic" ? null : model,
    apiKey,
    apiKeyFor,
  };
}
