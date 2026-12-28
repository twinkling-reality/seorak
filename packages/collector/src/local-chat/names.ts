/** The projects, agents and models that a question names, points at or leaves out. */
import {
  type ChatRequest,
  NON_REPO_PROJECT_LABEL,
  type OverviewRangeDays,
  type OverviewSnapshot,
  type ProjectRollup,
} from "@seorak/types";
import { windowLabel } from "./periods.ts";
import type { ProjectName } from "./project-names.ts";

export const KNOWN_AGENTS: Array<{ id: string; aliases: RegExp }> = [
  { id: "claude-code", aliases: /\b(claude[- ]?code|claude)\b/i },
  { id: "codex", aliases: /\b(codex|openai codex)\b/i },
  { id: "cursor", aliases: /\bcursor\b/i },
  { id: "gemini-cli", aliases: /\b(gemini[- ]?cli|gemini)\b/i },
  { id: "opencode", aliases: /\bopencode\b/i },
  { id: "antigravity", aliases: /\bantigravity\b/i },
  { id: "copilot-cli", aliases: /\b(copilot|github copilot)\b/i },
];

/** The model names that people use without the word "model". */
export const MODEL_FAMILY = /\b(?:opus|sonnet|haiku|fable|gpt(?:-[\w.]+)?)\b/i;

/** Seorak as the one that answers, not as a project of that name. */
const THE_PRODUCT =
  /\b(?:does|did|has|can|will) seorak (?=see|send|sent|watch|track|count|know|measure|record|say|show|notify|warn|alert|tell|ping)/gi;

/** "Next" as what comes after, which is no project of that name. */
const WHAT_COMES_NEXT =
  /\bwhat(?:'s| is) next(?: right now| today)?(?=\W*$| (?:on|for) (?:my|me)\b)|\bshould i [a-z]+(?: on)? next(?=\W*$| right now)|\bnext (?=(?:week|month|step|run|session|time)\b)/gi;

const isAgentName = (name: string) =>
  KNOWN_AGENTS.some(({ aliases }) => name.replace(aliases, "") === "");

/** Words of any question that are names of projects as often: things, and what one does. */
const COMMON_NOUN =
  /^(?:api|apps?|admin|auth|backend|bot|cli|client|cloud|core|dashboard|data|dev|docs|frontend|game|home|infra|landing|lib|mobile|monorepo|notes|plugin|prod|sandbox|scripts|sdk|server|service|shop|site|staging|ui|web|website|worker)$/;
const COMMON_VERB = /^(?:builds?|demo|design|search|store|test)$/;
/** The stats and the states that a question asks for, of the words with these endings. */
const STAT_WORD = /^(?:spending|running|shipping|waiting|looping|spinning|verification|performance|permission)$/;
const isCommonWord = (name: string) => COMMON_NOUN.test(name) || COMMON_VERB.test(name);

/** What a question asks of a project, as in "web spend" and "web's sessions". */
const STAT = "(?:costs?|spend|spent|ship rate|sessions|tokens|usage|line survival)\\b";

/** "The api" and "my last test" are no names, "in the api" and "the api project" are. */
const AS_A_THING = "(?<!\\b(?:my|the|an?|any|each|every|last|latest|this|that|these|those|no) )";

/** What makes "web" in "for web search" a kind of thing, and no project. */
const OF_A_KIND =
  "(?! (?:apps?|calls?|cases?|coverage|data|errors?|fail|failed|fails|failures?|files?|keys?|pages?|pass|passed|passes|requests?|results?|runs?|search|searches|servers?|suites?|tools?)\\b)";

/** Times that are names of projects as often. The hosted chat has the same ones. */
const MONTH_NAME = "(?:jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec|q[1-4])";
const IS_MONTH_NAME = new RegExp(`^${MONTH_NAME}$`);
const IS_TIME_NAME = new RegExp(`^(?:noon|midnight|overnight|${MONTH_NAME})$`);

/** Such a name, but not where it is a time after all, as in "since noon", "4 aug" and "spend overnight". */
function mentionOfTimeName(name: string, whole: string): string {
  const notAfter = "\\b(?:since|until|till|before|after|at|around) ";
  if (name === "overnight") {
    return `(?<!${notAfter}|\\b(?:spend|spent|costs?|used?|do|done|did i|ran|ship|shipped|happened) )${whole}`;
  }
  if (!IS_MONTH_NAME.test(name)) return `(?<!${notAfter}|\\b12 )${whole}`;
  // "4 aug" is a day, and "my last 4 aug runs" are runs.
  return `(?<!${notAfter}|\\d(?:st|nd|rd|th)?(?: of)? )${whole}(?! \\d)|(?<=\\d )${whole}(?= (?:runs?|sessions?)\\b)`;
}

const MONTH_ALONE = `(?<![\\w.-])${MONTH_NAME}(?!\\w|[.-]\\w)`;
/** A month or a quarter where only a time stands, as in "in aug", "in q3" and "aug 4". */
const MONTH_IN_TEXT = new RegExp(
  `(?<=\\b(?:in|since|during)(?: the)? )${MONTH_ALONE}(?! (?:project|repo)\\b)|(?<=\\b(?:for|of|over)(?: the)? )(?=q)${MONTH_ALONE}(?! (?:project|repo)\\b)` +
    `|(?<=\\d(?:st|nd|rd|th)?(?: of)? )${MONTH_ALONE}|${MONTH_ALONE}(?= \\d)`,
  "gi",
);
const TWO_MONTHS = new RegExp(`${MONTH_ALONE} (?:vs\\.?|versus|and|to|with) ${MONTH_ALONE}`, "gi");

/** The text with a digit for each month that is said as a time, because no name begins with one.
 *  In "jan vs feb" both are times, unless one of them is a project. */
function withoutMonths(text: string, known: Iterable<string>): string {
  const isProject = [...known].some((name) => IS_MONTH_NAME.test(name));
  return (isProject ? text : text.replace(TWO_MONTHS, "0")).replace(MONTH_IN_TEXT, "0");
}

/**
 * How a text names a project. One called "cost" is only named where a name
 * stands, as in "in cost", and one called "codex" only as "the codex project",
 * because the word alone is the stat or the agent.
 */
function mentionOf(name: string): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const whole = `(?<![a-z0-9_-])${escaped}(?![a-z0-9_-]|\\.[a-z0-9])`;
  const asProject = `(?<=\\b(?:(?:the|in|on|for) (?:project|repo)|called|named) )${whole}|${whole}(?= (?:project|repo)\\b)`;
  const whereNamesStand =
    `(?<=\\b(?:in|on|for|vs\\.?|versus|did|compare(?: [\\w.\0-]+ (?:and|with|to))?|how is) )${whole}${OF_A_KIND}` +
    `|${whole}(?= (?:vs|versus)\\b)`;
  if (isAgentName(name)) return new RegExp(asProject, "gi");
  if (IS_TIME_NAME.test(name)) return new RegExp(mentionOfTimeName(name, whole), "gi");
  if (NO_NAME.has(name) || STAT_WORD.test(name)) return new RegExp(`${asProject}|${whereNamesStand}`, "gi");
  if (!isCommonWord(name)) return new RegExp(whole, "gi");
  const spots = [
    asProject,
    whereNamesStand,
    `(?<=\\b(?:in|on|for|how is) the )${whole}${OF_A_KIND}`,
    `${AS_A_THING}${whole}(?=(?:'s)? ${STAT})`,
    `(?<=\\b(?:does|has) )${whole}(?= (?:have|had|use|used|costs?)\\b)`,
  ];
  if (COMMON_NOUN.test(name)) {
    spots.push(`${AS_A_THING}${whole}${OF_A_KIND}`, `(?<=\\b(?:last|latest|newest|most recent) )${whole}(?= (?:run|session)\\b)`);
  }
  return new RegExp(spots.join("|"), "gi");
}

/**
 * The projects the text names, in the order it names them, from any rows that
 * carry a project. Longer names are found first and taken out of the text, so
 * "next.js" is not also a mention of "next".
 */
export function matchProjectsInText<Row extends { project: string; repoId: string }>(
  text: string,
  projects: readonly Row[],
): Row[] {
  return findProjects(text, projects).rows;
}

/** The text with "x" for each project it names, so that "disk-tools" asks for no tools. */
export function withoutProjectNames(text: string, projects: readonly ProjectName[]): string {
  return findProjects(text, projects).rest.replace(/\0+/g, "x");
}

function findProjects<Row extends { project: string; repoId: string }>(
  text: string,
  projects: readonly Row[],
): { rows: Row[]; rest: string } {
  const rowsByName = new Map<string, Row[]>();
  for (const project of projects) {
    const name = project.project.trim().toLowerCase();
    if (name.length < 2) continue;
    rowsByName.set(name, [...(rowsByName.get(name) ?? []), project]);
  }
  const blank = (found: string) => "\0".repeat(found.length);
  let rest = text;
  // Where a name must not be found, but which stays in the text.
  let searched = text
    .replace(THE_PRODUCT, (found) => " ".repeat(found.length))
    .replace(WHAT_COMES_NEXT, (found) => " ".repeat(found.length));
  const matches: Array<{ rows: Row[]; index: number }> = [];
  for (const [name, rows] of [...rowsByName].sort(([a], [b]) => b.length - a.length)) {
    const mention = mentionOf(name);
    const index = text.trim().toLowerCase() === name ? 0 : searched.search(mention);
    if (index < 0) continue;
    matches.push({ rows, index });
    for (const { index: at, 0: found } of searched.matchAll(mention)) {
      rest = rest.slice(0, at) + blank(found) + rest.slice(at + found.length);
    }
    searched = searched.replace(mention, blank);
  }
  return { rows: matches.sort((a, b) => a.index - b.index).flatMap(({ rows }) => rows), rest };
}

/** Every agent the text names, in the order it names them. One in the name of a project is no mention. */
export function detectAgentMentions(text: string, projects: readonly ProjectName[] = []): string[] {
  const rest = withoutProjectNames(text, projects);
  return KNOWN_AGENTS.map(({ id, aliases }) => ({ id, index: rest.search(aliases) }))
    .filter(({ index }) => index >= 0)
    .sort((a, b) => a.index - b.index)
    .map(({ id }) => id);
}

const LEFT_OUT =
  /\b(?:besides|other than|except(?: for)?|outside(?: of)?|apart from|excluding|not counting|without|but not|(?:everything|anything|all|(?:all|every|any) (?:projects?|repos?)) but|not (?:from|in|on|by))((?: (?:on|in|for|from|the|my))* [\w.-]+(?:(?:, | and | or )[\w.-]+)*)/i;

/**
 * No answer here leaves out an agent, a project or a model. A question that asks
 * for that is answered without those words, and the note says what is still in it.
 */
export function withoutExclusion(
  question: string,
  projects: readonly ProjectName[],
): { question: string; note: string } {
  const found = LEFT_OUT.exec(question);
  const names = found?.[1] ?? "";
  const isOfRecord =
    detectAgentMentions(names).length > 0 ||
    matchProjectsInText(names, projects).length > 0 ||
    MODEL_FAMILY.test(names);
  return found !== null && isOfRecord
    ? {
        question: question.replace(found[0], "").trim(),
        note: ` This does not leave out ${names.replace(/^(?: (?:on|in|for|from|the|my))* /i, "")}.`,
      }
    : { question, note: "" };
}

/** Words that stand where a name can, and are none. */
const NO_NAME = new Set(
  (
    "a an the my me it its he she they them us anyone anybody everyone everybody someone somebody nobody none some half others stuff changes change prs ci bash hooks features bugfixes mornings then verify check show run stop compare help list find this that these those here there all any each every both average total most more less " +
    "last past prior previous now today yesterday tonight monday tuesday wednesday thursday friday saturday sunday " +
    "week weeks weekly month months monthly quarter year years day days daily morning afternoon evening night weekend fortnight " +
    "january february march april may june july august september october november december " +
    "agent agents model models tool tools project projects repo repos repositories session sessions run runs subagent subagents " +
    "minutes minute hours hour seconds second cents euros gb mb ram swap storage detail details full short total everything anything something " +
    "approval approvals permissions parallel progress failure error end start replay review merge handoff production typescript battery docker branch main loop loops speed background gigabytes megabytes usage " +
    "performance activity output input alert alerts stat stats survival rescue rescues footprint quota live general numbers order words " +
    "work time machine disk memory cache token tokens cost costs spend money dollars usd rate average " +
    "code lines files edits commits tests ai llm llms period one two time sometime what which who how i you we"
  ).split(" "),
);

/** Such as "shipping", "verification" and "performance". */
const NOUN_ENDING = /(?:ing|[ts]ion|ment|ness|ance|ence|ity)$/;

export function isPlainWord(name: string): boolean {
  return NO_NAME.has(name) || NOUN_ENDING.test(name);
}

const NAME_SPOTS = [
  /\bhow (?:is|did|was|does) ([\w.-]+) (?:do|doing|going)\b/gi,
  /\b(?:in|on|for|of) (?:the )?([\w.-]+)(?= (?:project|repo)\b|\W*$| (?:this|last|past|today|yesterday|in the|over)\b)/gi,
  /\b(?:project|repo) (?:called|named) ([\w.-]+)/gi,
  /\bcompare ([\w.-]+) (?:vs\.?|versus|and|with|to) [\w.-]+/gi,
  /\bcompare [\w.-]+ (?:vs\.?|versus|and|with|to) ([\w.-]+)/gi,
  /\bdid ([\w.-]+) (?:costs?|ship|spend|use|commit|burn)\b/gi,
  /(?<![\p{L}\p{N}_.-])([\p{L}\p{N}_][\p{L}\p{N}_.-]*)'s (?:costs?|spend|ship rate|sessions|runs|line survival|tokens)\b/giu,
];

/** The names a question seems to hold that no agent and none of the known names is. */
function unknownNames(question: string, knownNames: readonly string[]): string[] {
  // "c++" is asked for as "c++", and a name is read from a question without its last signs.
  const known = knownNames.flatMap((name) =>
    [name, ...name.split(" ")].map((word) => word.toLowerCase().replace(/[^\p{L}\p{N}_]+$/u, "")),
  );
  const unquoted = withoutMonths(question.replace(/["`\u201c\u201d]/g, ""), known);
  const found = NAME_SPOTS.flatMap((spot) => [...unquoted.matchAll(spot)].map((match) => match[1]!))
    .map((name) => name.replace(/[.-]+$/, ""))
    .filter(
      (name) =>
        /[a-z]/i.test(name) &&
        !/^\d/.test(name) &&
        name.toLowerCase() !== "seorak" &&
        !isPlainWord(name.toLowerCase()) &&
        !MODEL_FAMILY.test(name) &&
        detectAgentMentions(name).length === 0 &&
        !known.includes(name.toLowerCase()),
    );
  return [...new Set(found)];
}

/** Names the project whose name the question can have used as a plain word. */
export function plainWordNote(question: string, projects: readonly ProjectName[]): string {
  const found = matchProjectsInText(question, projects);
  const rest = withoutProjectNames(question, projects);
  const word = projects.find((p) => {
    const name = p.project.toLowerCase();
    return (
      isCommonWord(name) &&
      !found.some(({ project }) => project === p.project) &&
      new RegExp(`(?<![\\w.-])${name}(?![\\w.-])`, "i").test(rest)
    );
  });
  return word === undefined ? "" : ` If you mean the project "${word.project}", ask about "the ${word.project} project".`;
}

/** Says that an answer covers more than the name in the question, which nothing has. */
export function unknownNameNote(
  question: string,
  overview: OverviewSnapshot,
  days: OverviewRangeDays,
  projects: readonly ProjectName[],
): string {
  const names = unknownNames(question, [
    ...projects.map(({ project }) => project),
    ...overview.tools.byModel.map(({ model }) => model),
    ...overview.tools.byTool.map(({ tool }) => tool),
  ]).map((name) => `"${name}"`);
  return names.length > 0
    ? ` No project, agent or model in ${windowLabel(days)} is called ${names.join(" or ")}.`
    : "";
}

/**
 * The rows of the project a question names or points at, and that name, or a note
 * on a name that no project has. The names come from the whole record, so that a
 * question on a project without rows is told so.
 */
export function rowsOfNamedProject<Row extends { repoId: string }>(
  { question, request }: { question: string; request: ChatRequest },
  rows: readonly Row[],
  projects: readonly ProjectName[],
): { rows: readonly Row[]; project: string | null; repoIds: string[]; note: string } {
  const named = projectsMeant(question, request, projects);
  if (named.length > 0) {
    return {
      rows: rows.filter(({ repoId }) => named.some((p) => p.repoId === repoId)),
      project: [...new Set(named.map((p) => p.project))].join(" or "),
      repoIds: named.map((p) => p.repoId),
      note: "",
    };
  }
  return { rows, project: null, repoIds: [], note: unknownProjectNote(question, projects) };
}

/** Says that no project of the record has the name in the question. */
export function unknownProjectNote(question: string, projects: readonly ProjectName[]): string {
  const unknown = unknownNames(question, projects.map(({ project }) => project));
  return unknown.length > 0
    ? ` No project in your record is called ${unknown.map((name) => `"${name}"`).join(" or ")}.`
    : "";
}

/** "This project" on its page, and what "it" or "there" is, but not "is there" or "is it true". */
export const THIS_PROJECT = /\bthis (?:project|repo(?:sitory)?|codebase)\b/i;

const IN_TALK =
  /\b(?:its|that (?:project|repo(?:sitory)?)|(?<!\b(?:is|are|was|were) )there(?! (?:is|are|was|were)\b)|it(?! (?:true|up|down|a|an|ok|safe|worth|normal|time)\b))\b/i;

/** "What does it cost to run codex" is about no project. */
const IS_IMPERSONAL = /\bmy\b|\bit (?:costs?|takes?)(?: me)? to\b|\bis it \w+ to\b/i;

/** Whether "it" is what the same question says before, as in "what did I spend, and is it more than last week". */
function isWholeWithoutTalk(question: string): boolean {
  const [first = "", ...rest] = question.split(/,|[?.] |\band\b/i);
  return (
    rest.length > 0 &&
    !IN_TALK.test(first) &&
    (/\bwhich (?:project|repo)\b/i.test(first) ||
      (/^\W*(?:what|how|show|give)\b.*\b(?:I (?:spend|spent|ship|shipped|use|used|run)|total)\b/i.test(first) &&
        !/\bdid it (?!go\b|change\b|rise\b|drop\b|grow\b)/i.test(rest.join(" "))))
  );
}

const isNonRepoRow = (p: ProjectName, repoId: string | undefined) =>
  p.countedIn === repoId && p.project === NON_REPO_PROJECT_LABEL;

/**
 * The projects that a question is about: the ones it names, the one of the page
 * when it says "this project", or the one the last question that named any was
 * about. More than one of those last ones leaves "it" open.
 */
export function projectsMeant(
  question: string,
  { context, history }: Pick<ChatRequest, "context" | "history">,
  projects: readonly ProjectName[],
): ProjectName[] {
  const named = matchProjectsInText(question, projects);
  const ofPage = THIS_PROJECT.test(question)
    ? projects.filter(
        (p) =>
          (p.repoId === context?.repoId || isNonRepoRow(p, context?.repoId)) && !named.includes(p),
      )
    : [];
  // "Is it cheaper than atlas" is about both, "how is atlas, is it stuck" about one.
  const isCompared = /\bit\b.* (?:than|to|with) /i.test(question);
  if (ofPage.length > 0 || (named.length > 0 && !isCompared)) return [...ofPage, ...named];
  const asksInTalk = IN_TALK.test(question) || THIS_PROJECT.test(question);
  if (!asksInTalk || IS_IMPERSONAL.test(question) || isWholeWithoutTalk(question)) return named;
  // After "what did I spend this week?", "is it more than last week?" is about that spend.
  const before = (history ?? []).filter(({ role }) => role === "user").at(-1)?.content ?? "";
  const isOfAll =
    /\b(?:I (?:spend|spent|use|used)|total)\b/i.test(before) &&
    matchProjectsInText(before, projects).length === 0 &&
    !IN_TALK.test(before);
  if (isOfAll && /\b(?:more|less|compare|which|how much (?:is|was))\b/i.test(question)) return named;
  const inTalk =
    (history ?? [])
      .filter(({ role }) => role === "user")
      .slice(-4)
      .map(({ content }) => matchProjectsInText(content, projects))
      .filter((matched) => matched.length > 0)
      .at(-1) ?? [];
  const isOne = new Set(inTalk.map(({ project }) => project)).size === 1;
  return [...(isOne ? inTalk.filter((p) => !named.includes(p)) : []), ...named];
}

/** Kinds that have nothing of a project to give. */
const NOT_BY_PROJECT = new Set(["help", "observe_only", "accounts", "footprint", "machine", "unrouted"]);
/** Kinds that are about one thing, so that they cover no project beside it. */
const OF_ONE = new Set(["session", "preflight"]);
/** Kinds that read the project of the page by its id, which they have without a name. */
const BY_PAGE_ID = new Set([...OF_ONE, "developer_model"]);

/** Says that nothing tells which project "this project" is, in the words of the hosted chat. */
export function unknownPageNote(
  question: string,
  request: Pick<ChatRequest, "context" | "history">,
  projects: readonly ProjectName[],
  { kind, namedRun }: Record<string, unknown>,
): string {
  if (NOT_BY_PROJECT.has(String(kind)) || namedRun === true || !THIS_PROJECT.test(question)) return "";
  if (BY_PAGE_ID.has(String(kind)) && request.context?.repoId) return "";
  if (projectsMeant(question, request, projects).length > 0) return "";
  return ` Which project this page is about is not known here.${OF_ONE.has(String(kind)) ? "" : " This covers every project."}`;
}

/**
 * Says that "it" is every agent, or every model, where the question before was about one
 * of them, in the words of the hosted chat.
 */
export function wholeTalkNote(
  question: string,
  before: ReadonlyArray<{ content: string }>,
  projects: readonly ProjectName[],
  { kind, namedRun }: Record<string, unknown>,
): string {
  const pointsAtTalk = (text: string) =>
    IN_TALK.test(text) && !IS_IMPERSONAL.test(text) && !isWholeWithoutTalk(text);
  const kindsIn = (text: string) =>
    [
      detectAgentMentions(text, projects).length > 0 ? "agent" : "",
      MODEL_FAMILY.test(withoutProjectNames(text, projects)) ? "model" : "",
    ].filter(Boolean);
  if (NOT_BY_PROJECT.has(String(kind)) || OF_ONE.has(String(kind)) || kind === "agents" || namedRun === true) return "";
  const untilIt = /^(.*?)\bits?\b/i.exec(question)?.[1];
  if (untilIt === undefined || !pointsAtTalk(question) || kindsIn(question).length > 0) return "";
  // In "did atlas ship, and what did it cost" it is atlas.
  const isSaidBefore = /\bwhich\b.*(?:[,.?]|\band\b)/i.test(untilIt) || THIS_PROJECT.test(untilIt);
  if (isSaidBefore || matchProjectsInText(untilIt, projects).length > 0) return "";
  const last = before
    .filter(
      ({ content }) =>
        !pointsAtTalk(content) || kindsIn(content).length + matchProjectsInText(content, projects).length > 0,
    )
    .at(-1);
  const kinds = kindsIn(last?.content ?? "");
  return kinds.length > 0 ? ` This covers every ${kinds.join(" and every ")}.` : "";
}

/** The project's name, and which one it is when several asked for share the name. */
export function nameAmong(asked: readonly ProjectRollup[], p: ProjectRollup): string {
  const namesakes = asked.filter((other) => other.project === p.project);
  return namesakes.length > 1
    ? `${p.project} (${namesakes.indexOf(p) + 1} of ${namesakes.length} repos with that name)`
    : p.project;
}
