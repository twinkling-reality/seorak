/**
 * pricing.ts — the SINGLE source of truth for model token prices (option C of the
 * pricing-scaling plan). Lives in `@seorak/types` so both the collector (for the
 * live/per-session cost it computes) and the worker (for the headline + byModel +
 * period-over-period cost it RE-PRICES from the event log) read ONE table.
 *
 * Why this matters for scaling: the worker re-prices the aggregate/headline cost
 * from the per-model TOKENS it receives (it no longer trusts a per-event cost the
 * collector baked in), so correcting a price is a `pricing.ts` edit + a WORKER
 * deploy — no fan-out to every installed collector for those surfaces.
 *
 * Matching is by FAMILY PREFIX, taking the LONGEST registered key that the model id
 * starts with, so any 4.x minor (`claude-opus-4-8`, `claude-sonnet-4-6`) resolves
 * with no per-version entry, and a specific family (`gpt-5.4-mini`) wins over a
 * shorter stem (`gpt-5.4`) regardless of declaration order. A model that matches NO
 * prefix, OR whose matched family is registered null (known, unpriced), is
 * `priced: false` — the caller surfaces that as an honest null (ModelRollup.costUsd =
 * null, the "partial — excludes unpriced models" marker), NEVER a silent $0. Anthropic
 * cache multipliers are cacheWrite = 1.25× input for five minutes and 2× input for one hour
 * (`CLAUDE_HOUR_WRITE_MULTIPLIER`), and cacheRead = 0.1× input, or less where a row of the
 * table says so (0.05×, 0.025×);
 * OpenAI discounts cached input (0.1× input, 0.05× from GPT-6.1 on, none for the pro models)
 * and, since GPT-5.6, bills a cache write at 1.25× input. Codex tells no writes: they stand
 * in the input and are priced so, which is up to a quarter of the input rate too low for
 * them. OpenCode and the SDKs can tell them. No event says that a write was kept for 12
 * hours, which costs 2.5× input.
 *
 * The Claude 5 generation broke the "a minor never changes the price" assumption:
 * Fable 5.1 cut the cache-read rate to a quarter of Fable 5's, and Opus 5.5 cut every
 * rate below Opus 5's. So a Claude row covers the minors under it ONLY when it is one
 * of `CLAUDE_WHOLE_FAMILY_KEYS` (the Claude 4 families, whose minors really did share
 * one list price). Every other Claude row names ONE version: it matches that id and
 * its snapshot or context suffixes (`-20260401`, `@20260401`, `[1m]`), never a newer
 * minor, so a version without a row is `unknown-model` rather than silently
 * inheriting a sibling's rate.
 *
 * KEEP CURRENT: Claude rows verified 2026-12-24 against Anthropic's model pricing
 * table (platform.claude.com/docs/en/about-claude/pricing). OpenAI rows: GPT-6, GPT-5.6, the pro
 * rows and gpt-5.4-nano 2026-12-25, the others 2026-07-10 (see the notes in the table).
 */

export interface PricePerMTok {
  /** USD per million input tokens. */
  in: number;
  /** USD per million output tokens. */
  out: number;
  /** USD per million cache-READ input tokens. */
  cacheRead: number;
  /** USD per million cache-WRITE (creation) input tokens, for Claude those kept for five
   *  minutes. */
  cacheWrite: number;
}

/** What a write that Claude keeps for one hour costs, as a multiple of the input price. The
 *  published table has it for every Claude model, so the rows below do not repeat it. */
const CLAUDE_HOUR_WRITE_MULTIPLIER = 2;

// A `null` VALUE is a KNOWN model family with NO published list price: it prices as
// honest-null (never a guessed number), distinct from an unrecognised model. It also
// guards the longest-prefix matcher (see below).
export const MODEL_PRICES: Record<string, PricePerMTok | null> = {
  "claude-opus-4": { in: 5, out: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  // Opus 4 and 4.1 predate the 4.5 price cut and are still $15/$75 (retired on the
  // Claude API, still served on Bedrock and Google Cloud). Without these rows the
  // `claude-opus-4` family priced them at a third of their list rate. Opus 4's only id
  // is its dated snapshot.
  "claude-opus-4-20250514": { in: 15, out: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  "claude-opus-4-1": { in: 15, out: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  "claude-sonnet-4": { in: 3, out: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-haiku-4": { in: 1, out: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  // Claude 5 generation, one row per version (see the header). Verified 2026-12-24.
  // cacheWrite is the 5-minute rate (1.25x input) for every row, the one-hour rate is twice
  // the input for every Claude row (compared 2026-12-25); cacheRead is 0.1x
  // input except where Anthropic publishes a deeper multiplier: 0.05x on Opus and
  // Sonnet 5.5 and 5.6, 0.025x on Fable and Mythos 5.1 and 5.2. Sonnet 5's $2/$10 was
  // introductory pricing at launch and was made the standard price; the announced move
  // to $3/$15 did not happen.
  //
  // `claude-haiku-5-5` has no row on purpose. A request with more than 100,000 prompt
  // tokens costs five times as much, and a call here can hold several requests, so its
  // tokens do not say which price applies. It is reported as unpriced.
  "claude-opus-5": { in: 5, out: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-5-5": { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-opus-5-6": { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-sonnet-5": { in: 2, out: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  "claude-sonnet-5-5": { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-sonnet-5-6": { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-fable-5-1": { in: 10, out: 50, cacheRead: 0.25, cacheWrite: 12.5 },
  "claude-fable-5-2": { in: 8, out: 40, cacheRead: 0.2, cacheWrite: 10 },
  "claude-mythos-5": { in: 10, out: 50, cacheRead: 1, cacheWrite: 12.5 },
  "claude-mythos-5-1": { in: 10, out: 50, cacheRead: 0.25, cacheWrite: 12.5 },
  "claude-mythos-5-2": { in: 8, out: 40, cacheRead: 0.2, cacheWrite: 10 },
  // Claude Fable 5. Verified 2026-07-12: $10 in / $50 out per Mtok, with the standard
  // Anthropic cache multipliers (cacheRead 0.1x input, cacheWrite 5-min TTL 1.25x input),
  // the same arithmetic every row above uses.
  //
  // A missing family row prices as `priced: false`, never an invented zero.
  // `unpricedModels` on the overview makes that omission visible until the table is
  // updated from a published price.
  "claude-fable-5": { in: 10, out: 50, cacheRead: 1, cacheWrite: 12.5 },
  // OpenAI (Codex). USD/Mtok, sourced 2026-07-10 from developers.openai.com and
  // devtk.ai (which agree on the gpt-5.x rows) plus web search for the codex in/out.
  // cacheRead is OpenAI's cached-input rate, = 10% of input, verified exactly on
  // gpt-5.5 / gpt-5.4 / gpt-5.4-mini. OpenAI bills no cache write before GPT-5.6, so
  // cacheWrite is 0 up to there.
  // Keys are the exact ids seen in real rollouts (turn_context.model). Cost from these
  // is an API-EQUIVALENT ESTIMATE (a ChatGPT-plan seat is billed in credits, not USD),
  // never a bill. NEVER rename an existing key.
  "gpt-5.1-codex": { in: 1.25, out: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5-codex": { in: 1.25, out: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5.5": { in: 5, out: 30, cacheRead: 0.5, cacheWrite: 0 },
  "gpt-5.4-mini": { in: 0.75, out: 4.5, cacheRead: 0.075, cacheWrite: 0 },
  "gpt-5.4": { in: 2.5, out: 15, cacheRead: 0.25, cacheWrite: 0 },
  // Relatives with a price of their own, which the two rows above would catch. The pro models
  // have no discount for cached input. Looked up 2026-12-25, as the rows below.
  "gpt-5.5-pro": { in: 30, out: 180, cacheRead: 30, cacheWrite: 0 },
  "gpt-5.4-pro": { in: 30, out: 180, cacheRead: 30, cacheWrite: 0 },
  "gpt-5.4-nano": { in: 0.2, out: 1.25, cacheRead: 0.02, cacheWrite: 0 },
  // gpt-5.6 "Sol", GA 2026-07-09. Verified 2026-07-12 against OpenAI's canonical
  // pricing page (developers.openai.com/api/docs/pricing, which platform.openai.com
  // now redirects to) and the model's own page. Observed verbatim in real 0.144.1
  // rollouts as turn_context.model = "gpt-5.6-sol".
  //
  // DO NOT "FIX" THIS ROW: these figures are IDENTICAL to gpt-5.5's. That is a real
  // coincidence of OpenAI's pricing, independently published under gpt-5.6-sol, not a
  // sibling's price pasted in by mistake. It looks exactly like the error it is not.
  //
  // KNOWN IMPRECISION, bounded and monitored: OpenAI bills a request whose INPUT
  // exceeds 272K tokens at 2x input and 1.5x output for the whole request, which this
  // flat row does not model. Cost is disclosed as an estimate regardless
  // (`COST_ESTIMATE_NOTE`); requests above that threshold require a tier-aware
  // calculation before this family can claim exact pricing.
  //
  // Compared again 2026-12-25. OpenAI announced $4 in and $20 out for it "at least through
  // November 21, 2026", and its model page names these rates. The table has no dates, so usage
  // at the lower price reads too high.
  "gpt-5.6-sol": { in: 5, out: 30, cacheRead: 0.5, cacheWrite: 6.25 },
  // The rest of GPT-5.6, and GPT-6. Looked up 2026-12-25 on the page of each model
  // (developers.openai.com/api/docs/models/<id>) and in the pricing table there. All are flat rows
  // with the error named above: beyond 272K input tokens a request costs twice for input and
  // cache and 1.5 times for output. The fast and batch tiers are not modelled either, as no
  // event names them. Each row covers one model (`ONE_OPENAI_MODEL`). GPT-6 Luna is also what the
  // two chats ask when somebody has an OpenAI key and names no model.
  "gpt-5.6-terra": { in: 2, out: 12, cacheRead: 0.2, cacheWrite: 2.5 },
  "gpt-5.6-luna": { in: 0.2, out: 1.2, cacheRead: 0.02, cacheWrite: 0.25 },
  "gpt-6.3-astra": { in: 8, out: 40, cacheRead: 0.4, cacheWrite: 10 },
  "gpt-6.2-astra": { in: 8, out: 40, cacheRead: 0.4, cacheWrite: 10 },
  "gpt-6-astra": { in: 10, out: 50, cacheRead: 1, cacheWrite: 12.5 },
  "gpt-6.2-sol": { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "gpt-6.1-sol": { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "gpt-6-sol": { in: 2, out: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  "gpt-6.1-terra": { in: 1, out: 5, cacheRead: 0.05, cacheWrite: 1.25 },
  "gpt-6-luna": { in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  // Known model, NO public list price (research preview). null renders honest-null
  // cost, never a guessed number. The explicit entry ALSO guards the matcher: without
  // it, a future "gpt-5.3-codex" row would capture "gpt-5.3-codex-spark" by prefix and
  // misprice it at the codex rate. Do not substitute a sibling's price.
  "gpt-5.3-codex-spark": null,
  // Google Gemini (Gemini CLI, Antigravity, Cursor). USD/Mtok, verified 2026-12-01
  // against ai.google.dev/gemini-api/docs/pricing. Output includes thinking tokens;
  // cacheRead reflects published implicit/context-cache read rates; cacheWrite is 0
  // because implicit context caching carries no write premium and explicit cache
  // storage is billed hourly rather than per token. Prefix matching covers variant
  // suffixes observed in Antigravity and Cursor transcripts (for example
  // "gemini-4-carbon-high", "gemini-4-argon-high", "gemini-4-hydrogen-tiered-xhigh",
  // "gemini-3.1-pro-preview"), and "gemini-2.5-flash-lite" wins over "gemini-2.5-flash"
  // by longest-prefix match.
  "gemini-4-argon": { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 0 },
  "gemini-4-carbon": { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 0 },
  "gemini-4-neon": { in: 3, out: 15, cacheRead: 0.15, cacheWrite: 0 },
  "gemini-4-hydrogen": { in: 1.5, out: 7.5, cacheRead: 0.075, cacheWrite: 0 },
  "gemini-3.8-flash": { in: 0.75, out: 3.75, cacheRead: 0.075, cacheWrite: 0 },
  "gemini-3.1-pro": { in: 2, out: 12, cacheRead: 0.2, cacheWrite: 0 },
  "gemini-2.5-pro": { in: 1.25, out: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gemini-2.5-flash-lite": { in: 0.1, out: 0.4, cacheRead: 0.01, cacheWrite: 0 },
  "gemini-2.5-flash": { in: 0.3, out: 2.5, cacheRead: 0.03, cacheWrite: 0 },
  // Known preview, internal placeholder, or local-weights identifiers observed in
  // Antigravity, Cursor, and OpenCode sessions with NO published USD token list price.
  // Registered null so they report `no-published-price` (honest-null) rather than
  // `unknown-model`, and never coin a guessed rate.
  "MODEL_PLACEHOLDER_M": null,
  "space-bunny-free": null,
  "qwen3.6": null,
  "composer-2.5": null,
};

/**
 * The Claude rows that deliberately cover every minor under them. Only the Claude 4
 * families qualify: each of their minors shared one list price. Do not add a Claude 5
 * row here; that generation has already changed price within a family twice.
 */
export const CLAUDE_WHOLE_FAMILY_KEYS: ReadonlySet<string> = new Set([
  "claude-opus-4",
  "claude-sonnet-4",
  "claude-haiku-4",
]);

// What may follow a single-version Claude key and still name that same version: a
// dated snapshot (`-20260401`, or Vertex's `@20260401`) or a context-window marker
// (`[1m]`). A further `-<digits>` is a different minor and must not match.
const SAME_VERSION_SUFFIX = /^(?:-\d{8}(?!\d)|@|\[)/;

/** The OpenAI rows that cover one model and no relative of it: GPT-6, and Terra and Luna of 5.6. */
const ONE_OPENAI_MODEL = /^gpt-(?:6|5\.6-(?:terra|luna)$)/;

// What may follow such a key: a dated snapshot, or the effort, which some agents write behind
// the name and which has no price of its own.
const SAME_OPENAI_SUFFIX = /^(?:-\d{4}-\d{2}-\d{2})?(?:-(?:none|minimal|low|medium|high|xhigh))?$/;

/**
 * Whether the price row `key` applies to `model`. The Claude 4 families and the rows of other
 * vendors match by plain prefix, as they always have. Every other Claude row and the rows of
 * `ONE_OPENAI_MODEL` match their own version only (see the file header).
 */
function priceKeyCovers(key: string, model: string): boolean {
  if (!model.startsWith(key)) return false;
  if (ONE_OPENAI_MODEL.test(key)) return SAME_OPENAI_SUFFIX.test(model.slice(key.length));
  if (!key.startsWith("claude-") || CLAUDE_WHOLE_FAMILY_KEYS.has(key)) return true;
  const rest = model.slice(key.length);
  return rest === "" || SAME_VERSION_SUFFIX.test(rest);
}

/** Per-model token usage in the canonical (camelCase, event-shaped) form. */
export interface ModelTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** The part of `cacheWriteTokens` that is kept for one hour. Absent beside writes, nobody
   *  said how long they are kept, and they are priced as five minutes. */
  cacheWrite1hTokens?: number;
}

/**
 * WHY a model did not price. These are NOT the same fact, and conflating them is what
 * let $5,225 of real spend read as $0.00 for weeks (see the claude-fable-5 row above).
 *
 *   - `unknown-model`      — the id matched NO registered family. It means THE TABLE IS
 *                            STALE and a row is owed. This is an ACTION, and the surface
 *                            must name the model so the action is obvious.
 *   - `no-published-price` — the id matched a family registered `null`: a model we know
 *                            about and deliberately cannot price (a research preview with
 *                            no list rate). Nothing to do. Permanently honest-empty.
 *
 * A boolean `priced: false` collapsed both into a shrug. The surface could say "partial"
 * but never "you are missing a price for claude-fable-5", so nobody knew to act.
 */
export type UnpricedReason = "unknown-model" | "no-published-price";

export interface PricedUsage {
  costUsd: number;
  priced: boolean;
  /** Present only when `priced` is false. Absent on a priced model. */
  unpriced?: UnpricedReason;
}

/**
 * Price one model's token usage. `priced` is false when the model id matches no
 * family prefix, OR the matched family is registered with a null price (known model,
 * no published rate) — and `unpriced` says WHICH, because only one of them is a bug.
 * The caller must then treat the cost as honest-null (never coin a $0). Absent token
 * fields are treated as 0 so a partial usage row still prices.
 */
export function priceModelUsage(
  model: string,
  usage: Partial<ModelTokenUsage>,
): PricedUsage {
  // LONGEST matching prefix, not the first. `find` returned whichever key was
  // declared first, so once two families share a stem (`gpt-5.3-codex` beside
  // `gpt-5.3-codex-spark`, or `gpt-5.4` beside `gpt-5.4-mini`) the price depended on
  // declaration order and could swing several-fold silently. The most specific
  // registered family is always the right one.
  //
  // For the Claude 4 families a prefix covers every minor under it, so
  // `claude-opus-4-8`, `-4-7` and `-4-6` all resolve off ONE row. Claude 5 rows are
  // version-bounded instead (`priceKeyCovers`), so a new Claude 5 minor needs its own
  // row, and until it has one it reports `unknown-model`, which names the owed row.
  let key: string | undefined;
  for (const k of Object.keys(MODEL_PRICES)) {
    if (priceKeyCovers(k, model) && (key === undefined || k.length > key.length)) key = k;
  }
  if (key === undefined) return { costUsd: 0, priced: false, unpriced: "unknown-model" };
  const p = MODEL_PRICES[key];
  // `== null` catches a registered null (a known family we deliberately cannot
  // price) AND the never-in-practice undefined (key came from Object.keys). Either
  // way: honest-null, never a fabricated $0, never an accidental sibling-prefix match.
  if (p == null) return { costUsd: 0, priced: false, unpriced: "no-published-price" };
  // What a write for one hour costs above the `cacheWrite` of its row. No other vendor's business.
  const hourSurcharge = key.startsWith("claude-") ? p.in * CLAUDE_HOUR_WRITE_MULTIPLIER - p.cacheWrite : 0;
  const total =
    (usage.inputTokens ?? 0) * p.in +
    (usage.outputTokens ?? 0) * p.out +
    (usage.cacheReadTokens ?? 0) * p.cacheRead +
    (usage.cacheWriteTokens ?? 0) * p.cacheWrite +
    (usage.cacheWrite1hTokens ?? 0) * hourSurcharge;
  return { costUsd: total / 1_000_000, priced: true };
}

/** What is known of how long the cache writes behind a cost are kept. */
export interface CacheWriteTimes {
  /** The agents that wrote some for one hour. Those are priced so. */
  oneHour: Set<string>;
  /** The agents that wrote some without a word on it. Those are priced as five minutes. */
  unsaid: Set<string>;
}

export function noCacheWriteTimes(): CacheWriteTimes {
  return { oneHour: new Set(), unsaid: new Set() };
}

/** Notes what the writes of one entry say. Where an hour costs no more, they say nothing. */
export function noteCacheWriteTimes(
  times: CacheWriteTimes,
  agent: string,
  { hourCostsMore, oneHour, unsaid }: { hourCostsMore: boolean; oneHour: number; unsaid: number },
): void {
  if (!hourCostsMore) return;
  if (oneHour > 0) times.oneHour.add(agent);
  if (unsaid > 0) times.unsaid.add(agent);
}

/**
 * Whether the costs of two periods can stand beside each other. The same hour of cache costs
 * more once an agent names it, so where one agent names an hour and is silent elsewhere, a part
 * of the change is only that. An agent that never names one has the price it always had.
 */
export function cacheWritesCompare(a: CacheWriteTimes, b: CacheWriteTimes): boolean {
  const unsaid = [...a.unsaid, ...b.unsaid];
  return !unsaid.some((agent) => a.oneHour.has(agent) || b.oneHour.has(agent));
}

/**
 * Sum the priced cost across a tool.call's per-model breakdown. `priced` is true
 * when AT LEAST ONE model priced (so a row mixing priced + unpriced models still
 * reports the priced portion); the caller decides how to surface a fully-unpriced
 * total (null). Unpriced models contribute 0 — never a fabricated cost.
 */
export function priceModels(
  models: ReadonlyArray<{ model: string } & Partial<ModelTokenUsage>>,
): { costUsd: number; priced: boolean } {
  let costUsd = 0;
  let priced = false;
  for (const m of models) {
    const r = priceModelUsage(m.model, m);
    if (r.priced) {
      costUsd += r.costUsd;
      priced = true;
    }
  }
  return { costUsd, priced };
}

/**
 * COST IS DERIVED, THEREFORE IT IS AN ESTIMATE — for every tool, every user.
 *
 * No agent we support reports a dollar figure. We compute `tokens × MODEL_PRICES`,
 * and MODEL_PRICES is the vendor's LIST price. Nothing in the capture path can tell
 * a subscription seat from an API key: the Claude Code transcript carries only
 * `{type, uuid, message:{usage, model}}`, the collector never reads
 * `~/.claude/.credentials.json`, and Codex's rollout file has no cost field at all.
 * So there is no conditional to write. The hedge is UNCONDITIONAL.
 *
 * Colocated with the derivation on purpose: the place that invents the number owns
 * the sentence that qualifies it. Every surface reads THESE strings so the product
 * cannot end up hedging in four different spellings (docs/specs/multi-tool.md
 * §honesty rules).
 *
 * NOTE: `SessionCapabilities.cost` is an ENUM, and no tool we ship reports `billed`.
 * `estimated` means "tokens and a priced model are present to derive from". It has
 * never meant "this is a bill". Do not gate this note on it.
 */

/** The full disclosure. Detail-view caveat slots, settings, the coverage page. */
export const COST_ESTIMATE_NOTE =
  "Estimated from token counts at list prices. Not a bill.";
