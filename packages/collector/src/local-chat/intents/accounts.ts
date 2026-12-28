import type { StatCitation } from "@seorak/types";
import { currentCollectorInvocation } from "../../invocation.ts";
import { cite, fmtWholePct, plural } from "../helpers.ts";
import { detectAgentMentions } from "../names.ts";
import type { GroundedDraft } from "../types.ts";
import type { LocalOpsIntentContext } from "./types.ts";

/** Connected accounts and their quota headroom. */
export async function answerAccounts(ctx: LocalOpsIntentContext): Promise<GroundedDraft | null> {
  const { q, question, loaders } = ctx;
  const { sources } = loaders;
  if (!/\b(account|accounts|quota|headroom|rate limit|(?<!(?:last|past) )5h|weekly limit|usage limit|credit|credits|plan limit)\b/i.test(q)) {
    return null;
  }

  const accounts = await loaders.getAccounts();
  if (!accounts) {
    return {
      content: "Local AI account quota visibility is available on the local loopback plane.",
      citations: [cite("accounts", null, { label: "Accounts", route: "settings", section: "accounts" })],
      suggestedFollowUps: ["What did I spend this week?", "Which agents do I use most?"],
      groundedSources: [...sources],
      facts: { kind: "accounts", available: false },
    };
  }
  const connected = accounts.accounts;
  if (connected.length === 0) {
    return {
      content:
        `No local AI accounts are connected yet. Connect profiles from Settings > Accounts or run \`${currentCollectorInvocation()} accounts connect-all\` to monitor 5h and 7d quota headroom.`,
      citations: [
        cite("accounts", "0 connected", { label: "Accounts", route: "settings", section: "accounts" }),
      ],
      suggestedFollowUps: [
        "What did I spend this week?",
        "Which agents do I use most?",
      ],
      groundedSources: [...sources],
      facts: { kind: "accounts", count: 0 },
    };
  }
  const agents = detectAgentMentions(question, loaders.projectNames);
  const asked = connected.filter(({ agent }) => agents.length === 0 || agents.includes(agent));
  if (asked.length === 0) {
    return {
      content: `None of your ${plural(connected.length, "connected account")} is for ${agents.join(" or ")}.`,
      citations: [
        cite("accounts", `${connected.length} connected`, {
          label: "Accounts",
          route: "settings",
          section: "accounts",
        }),
      ],
      suggestedFollowUps: ["How much quota headroom do my accounts have?", "Which agents do I use most?"],
      groundedSources: [...sources],
      facts: { kind: "accounts", count: 0 },
    };
  }
  const lines: string[] = [];
  const citations: StatCitation[] = [];
  for (const acc of asked.slice(0, 4)) {
    const five = acc.windows.rolling5h;
    const weekly = acc.windows.weekly;
    const tightest =
      five && weekly
        ? five.usedPercent >= weekly.usedPercent
          ? { win: "5h", pct: five.usedPercent, left: five.remainingUpperBoundPercent }
          : { win: "7d", pct: weekly.usedPercent, left: weekly.remainingUpperBoundPercent }
        : five
          ? { win: "5h", pct: five.usedPercent, left: five.remainingUpperBoundPercent }
          : weekly
            ? { win: "7d", pct: weekly.usedPercent, left: weekly.remainingUpperBoundPercent }
            : null;
    if (tightest) {
      lines.push(
        `${acc.label} (${acc.agent}): ${fmtWholePct(tightest.pct)} used on ${tightest.win} (${fmtWholePct(tightest.left)} left)`,
      );
      citations.push(
        cite("accounts", `${fmtWholePct(tightest.pct)} (${tightest.win})`, {
          label: acc.label,
          route: "settings",
          section: "accounts",
        }),
      );
    } else {
      const diag = acc.quotaPollDiagnostic
        ? ` (${acc.quotaPollDiagnostic})`
        : " (no live quota reading yet)";
      lines.push(`${acc.label} (${acc.agent})${diag}`);
      citations.push(
        cite("accounts", null, {
          label: acc.label,
          route: "settings",
          section: "accounts",
        }),
      );
    }
  }
  if (asked.length > 4) lines.push(`and ${asked.length - 4} more`);
  // The most headroom of all accounts says nothing about the ones of one agent, unless those are all.
  if (accounts.mostHeadroom && asked.length === connected.length) {
    lines.push(
      `Most headroom right now: ${accounts.mostHeadroom.label} (${fmtWholePct(accounts.mostHeadroom.remainingUpperBoundPercent)} left)`,
    );
  }
  return {
    content: `${asked.length} connected ${agents.length > 0 ? `${agents.join(" or ")} ` : ""}account${asked.length === 1 ? "" : "s"}: ${lines.join("; ")}.`,
    citations,
    suggestedFollowUps: [
      "What did I spend in the last 7 days?",
      "Which models cost the most?",
      "Did any watch alerts fire recently?",
    ],
    groundedSources: [...sources],
    facts: { kind: "accounts", count: asked.length, summary: lines },
  };
}
