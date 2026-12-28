/**
 * Splits a shell command line into the simple commands it runs and the operators
 * between them. A reader for the lines agents write, not a shell: what it does not
 * know throws `UnreadableLine`, and the caller then says nothing about the line.
 *
 * The line is CONTENT. It is read in memory and nothing here keeps or returns it to
 * anything but the classifier in this folder.
 */

export class UnreadableLine extends Error {}

/** One word of a command, with its quotes taken off. */
export interface Word {
  text: string;
  /** False when a part of the word is only known to the shell (`$x`, `$(..)`, `{a,b}`). */
  literal: boolean;
  quoted: boolean;
  /** An unquoted glob or a leading `=`: zsh can refuse the command before it starts. */
  zshMayRefuse: boolean;
  /** The parameter, when the word is nothing but that (`$?`, `"$code"`, `${code}`). */
  parameter?: string;
  /** Holds `$(..)` or backticks, whose exit code an assignment takes over. */
  substitution: boolean;
  /** The commands inside `$(..)`, `<(..)` and backticks. */
  inside?: Node[];
}

export type Node =
  | { type: "command"; words: Word[]; assignments: Assignment[]; mayNotStart: boolean }
  | { type: "pipeline"; stages: Node[]; negated: boolean }
  | { type: "and" | "or"; left: Node; right: Node }
  | { type: "list"; items: { node: Node; background: boolean }[] }
  | { type: "group"; body: Node; subshell: boolean; mayNotStart: boolean };

export interface Assignment {
  name: string;
  value: Word;
}

const MAX_LINE_LENGTH = 64 * 1024;
/** Whether a file of this name could not be written because its folder is not there. */
export const folderMayBeMissing = ({ text, literal }: Word): boolean =>
  !literal || (text.includes("/") && !/^\/tmp\/[^/]+$|^\/dev\//.test(text));

const MAX_CHAIN = 500;
const MAX_DEPTH = 40;

/** Words that begin or belong to a construct whose runs cannot be counted from the text. */
const UNREAD_WORDS: ReadonlySet<string> = new Set([
  "if", "then", "elif", "else", "fi", "for", "while", "until", "do", "done",
  "case", "esac", "select", "function", "coproc", "repeat", "foreach", "[[",
]);

const ASSIGNMENT = /([A-Za-z_][A-Za-z0-9_]*)\+?=/y;
const PARAMETER = /^(?:[A-Za-z_][A-Za-z0-9_]*|[?#@*!$0-9-])/;

/** The whole line as one list, or `UnreadableLine`. */
export function parseCommandLine(line: string): Node {
  if (line.length > MAX_LINE_LENGTH || line.includes("\0")) throw new UnreadableLine();
  const reader = new Reader(line);
  const list = reader.list(null);
  if (!reader.atEnd()) throw new UnreadableLine();
  return list;
}

class Reader {
  private at = 0;
  private heredocs: { end: string; tabs: boolean; quoted: boolean }[] = [];

  private readonly src: string;
  private depth = 0;

  constructor(src: string) {
    this.src = src;
  }

  atEnd(): boolean {
    return this.at >= this.src.length;
  }

  private starts(text: string): boolean {
    return this.src.startsWith(text, this.at);
  }

  private take(text: string): boolean {
    if (!this.starts(text)) return false;
    this.at += text.length;
    return true;
  }

  /** Blanks, joined lines and comments. A newline ends a command, so it stays. */
  private blanks(): void {
    for (;;) {
      const c = this.src[this.at];
      if (c === " " || c === "\t" || c === "\r") this.at += 1;
      else if (this.starts("\\\n")) this.at += 2;
      else if (this.starts("\\\r\n")) this.at += 3;
      else if (c === "#") {
        while (!this.atEnd() && this.src[this.at] !== "\n") this.at += 1;
      } else return;
    }
  }

  private newline(): boolean {
    if (this.src[this.at] !== "\n") return false;
    this.at += 1;
    for (const { end, tabs, quoted } of this.heredocs.splice(0)) {
      for (;;) {
        if (this.atEnd()) break;
        let stop = this.src.indexOf("\n", this.at);
        // A backslash joins the next line, which then does not end the text.
        while (!quoted && stop !== -1 && this.escaped(stop)) stop = this.src.indexOf("\n", stop + 1);
        const raw = this.src.slice(this.at, stop === -1 ? undefined : stop);
        this.at = stop === -1 ? this.src.length : stop + 1;
        const body = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        if ((tabs ? body.replace(/^\t+/, "") : body) === end) break;
      }
    }
    return true;
  }

  /** Whether an odd number of backslashes stands in front of this place. */
  private escaped(at: number): boolean {
    let first = at;
    while (first > this.at && this.src[first - 1] === "\\") first -= 1;
    return (at - first) % 2 === 1;
  }

  private newlines(): void {
    do this.blanks();
    while (this.newline());
  }

  /** Commands up to `end` (left unread), or to the end of the text. */
  list(end: ")" | "}" | null): Node {
    if (++this.depth > MAX_DEPTH) throw new UnreadableLine();
    const items: { node: Node; background: boolean }[] = [];
    for (;;) {
      this.newlines();
      if (this.atEnd() || (end !== null && this.src[this.at] === end)) break;
      const node = this.andOr();
      this.blanks();
      const background = !this.starts("&&") && this.take("&");
      items.push({ node, background });
      if (background) continue;
      if (this.starts(";;")) throw new UnreadableLine();
      if (this.take(";") || this.src[this.at] === "\n") continue;
      break;
    }
    this.blanks();
    this.depth -= 1;
    return { type: "list", items };
  }

  private andOr(): Node {
    let left = this.pipeline();
    for (let length = 1; ; length += 1) {
      // Every link is one level deeper for whoever walks the tree.
      if (length > MAX_CHAIN) throw new UnreadableLine();
      this.blanks();
      const type = this.take("&&") ? "and" : this.take("||") ? "or" : null;
      if (type === null) return left;
      this.newlines();
      left = { type, left, right: this.pipeline() };
    }
  }

  private pipeline(): Node {
    let negated = false;
    for (;;) {
      this.blanks();
      if (/^time[ \t]+-p[ \t]/.test(this.src.slice(this.at, this.at + 12))) {
        this.at = this.src.indexOf("-p", this.at) + 2;
      } else if (/^time[ \t]/.test(this.src.slice(this.at, this.at + 5))) this.at += 4;
      else if (/^![ \t]/.test(this.src.slice(this.at, this.at + 2))) {
        this.at += 1;
        negated = !negated;
      } else break;
    }
    const stages = [this.command()];
    for (;;) {
      this.blanks();
      if (this.starts("||")) break;
      if (!this.take("|&") && !this.take("|")) break;
      this.newlines();
      stages.push(this.command());
    }
    return stages.length === 1 && !negated ? stages[0]! : { type: "pipeline", stages, negated };
  }

  private command(): Node {
    this.blanks();
    if (this.starts("((")) throw new UnreadableLine();
    const open = this.src[this.at];
    if (open === "(" || (open === "{" && /[\s]/.test(this.src[this.at + 1] ?? ""))) {
      this.at += 1;
      const close = open === "(" ? ")" : "}";
      const body = this.list(close);
      if (!this.take(close)) throw new UnreadableLine();
      let mayNotStart = false;
      for (;;) {
        this.blanks();
        const redirect = this.redirect();
        if (redirect === null) break;
        mayNotStart ||= redirect.mayFail;
      }
      return { type: "group", body, subshell: open === "(", mayNotStart };
    }

    const words: Word[] = [];
    const assignments: Assignment[] = [];
    let mayNotStart = false;
    let redirected = false;
    for (;;) {
      this.blanks();
      const redirect = this.redirect();
      if (redirect !== null) {
        redirected = true;
        mayNotStart ||= redirect.mayFail;
        continue;
      }
      if (words.length === 0) {
        ASSIGNMENT.lastIndex = this.at;
        const name = ASSIGNMENT.exec(this.src);
        if (name !== null) {
          this.at += name[0].length;
          const value = this.word() ?? emptyWord();
          // `rc+=$?` puts the code behind what is there.
          if (name[0].endsWith("+=")) delete value.parameter;
          assignments.push({ name: name[1]!, value });
          continue;
        }
      }
      const word = this.word();
      if (word === null) break;
      if (words.length === 0) {
        if (!word.quoted && (UNREAD_WORDS.has(word.text) || word.text === "}")) {
          throw new UnreadableLine();
        }
      }
      words.push(word);
    }
    // `f() {`, `a=(..)`: an open bracket where no command can begin.
    if (this.src[this.at] === "(") throw new UnreadableLine();
    if (words.length === 0 && assignments.length === 0 && !redirected) throw new UnreadableLine();
    return { type: "command", words, assignments, mayNotStart };
  }

  /** Reads one redirection. `mayFail`: the shell could refuse it and never start the command. */
  private redirect(): { mayFail: boolean } | null {
    const operator = /^(?:\d*(?:<<<|<<-|<<|<>|<&|<(?!\()|>>|>\||>&|>(?!\())|&>>|&>)/.exec(
      this.src.slice(this.at, this.at + 8),
    )?.[0];
    if (operator === undefined) return null;
    this.at += operator.length;
    this.blanks();
    const target = this.word();
    if (target === null) throw new UnreadableLine();
    const kind = operator.replace(/^\d+/, "");
    if (kind === "<<" || kind === "<<-") {
      this.heredocs.push({ end: target.text, tabs: kind === "<<-", quoted: target.quoted });
      return { mayFail: false };
    }
    if (kind === "<<<" || /^(?:\d+-?|-)$/.test(target.text)) return { mayFail: false };
    if (/^\/dev\/(?:null|stdout|stderr|stdin|tty|fd\/\d+)$/.test(target.text)) {
      return { mayFail: false };
    }
    if (kind.startsWith("<")) return { mayFail: true };
    return { mayFail: folderMayBeMissing(target) };
  }

  /** The next word, or null where an operator, a newline or the end stands. */
  private word(): Word | null {
    const start = this.at;
    const word = emptyWord();
    let text = "";
    for (;;) {
      const c = this.src[this.at];
      if (c === undefined) break;
      if (c === "<" || c === ">") {
        if (this.src[this.at + 1] !== "(") break;
        this.at += 2;
        this.substitution(word, false);
        continue;
      }
      if (/[\s;&|()]/.test(c)) break;
      if (c === "'") {
        const end = this.src.indexOf("'", this.at + 1);
        if (end === -1) throw new UnreadableLine();
        text += this.src.slice(this.at + 1, end);
        this.at = end + 1;
        word.quoted = true;
      } else if (c === '"') {
        this.at += 1;
        word.quoted = true;
        text += this.doubleQuoted(word);
      } else if (c === "\\") {
        const next = this.src[this.at + 1];
        if (next === undefined) throw new UnreadableLine();
        this.at += 2;
        if (next !== "\n") {
          text += next;
          word.quoted = true;
        }
      } else if (c === "$" || c === "`") {
        text += this.expansion(word, false);
      } else {
        if (c === "*" || c === "?" || c === "[") word.zshMayRefuse = true;
        if (c === "=" && this.at === start) word.zshMayRefuse = true;
        if (c === "{" && /^\{[^\s{}]*(?:,|\.\.)/.test(this.src.slice(this.at, this.at + 200))) {
          word.literal = false;
        }
        text += c;
        this.at += 1;
      }
    }
    if (this.at === start) return null;
    word.text = text;
    // `[`, `[ -f x ]` and a bare `=` in a test are words of their own, not patterns.
    if (text === "[" || text === "=" || text === "==") word.zshMayRefuse = text === "==";
    if (!this.isWholeParameter(start)) delete word.parameter;
    return word;
  }

  private isWholeParameter(start: number): boolean {
    return /^"?\$(?:\{[A-Za-z_?][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*|\?)"?$/.test(
      this.src.slice(start, this.at),
    );
  }

  private doubleQuoted(word: Word): string {
    let text = "";
    for (;;) {
      const c = this.src[this.at];
      if (c === undefined) throw new UnreadableLine();
      if (c === '"') {
        this.at += 1;
        return text;
      }
      if (c === "\\") {
        const next = this.src[this.at + 1];
        if (next === undefined) throw new UnreadableLine();
        this.at += 2;
        if (next === "\n") continue;
        text += '"\\$`'.includes(next) ? next : c + next;
      } else if (c === "$" || c === "`") {
        text += this.expansion(word, true);
      } else {
        text += c;
        this.at += 1;
      }
    }
  }

  /** `$x`, `${..}`, `$(..)`, `$((..))`, `$'..'` and backticks. Returns what it stands for, if known. */
  private expansion(word: Word, inQuotes: boolean): string {
    if (this.take("`")) {
      // PowerShell joins lines with it. Nobody opens a substitution like that.
      if (/^\r?\n/.test(this.src.slice(this.at, this.at + 2))) throw new UnreadableLine();
      const start = this.at;
      for (;;) {
        const c = this.src[this.at];
        if (c === undefined) throw new UnreadableLine();
        this.at += c === "\\" ? 2 : 1;
        if (c === "`") break;
      }
      const inner = this.src.slice(start, this.at - 1).replaceAll(/\\([\\`$])/g, "$1");
      (word.inside ??= []).push(parseCommandLine(inner));
      word.literal = false;
      word.substitution = true;
      return "";
    }
    if (!inQuotes && this.take("$'")) {
      word.quoted = true;
      let text = "";
      for (;;) {
        const c = this.src[this.at];
        if (c === undefined) throw new UnreadableLine();
        this.at += 1;
        if (c === "'") return text;
        if (c === "\\") {
          text += this.src[this.at] === "n" ? "\n" : (this.src[this.at] ?? "");
          this.at += 1;
        } else text += c;
      }
    }
    if (this.take("$((")) {
      for (let open = 2; open > 0; this.at += 1) {
        const c = this.src[this.at];
        if (c === undefined) throw new UnreadableLine();
        if (c === "(") open += 1;
        if (c === ")") open -= 1;
      }
      word.literal = false;
      return "";
    }
    if (this.take("$(")) {
      this.substitution(word, true);
      return "";
    }
    if (this.take("${")) {
      const start = this.at;
      for (let open = 1; open > 0; this.at += 1) {
        const c = this.src[this.at];
        if (c === undefined || c === "'" || c === '"' || c === "`" || c === "(") {
          throw new UnreadableLine();
        }
        if (c === "\\") this.at += 1;
        if (c === "{") open += 1;
        if (c === "}") open -= 1;
      }
      word.literal = false;
      word.parameter = this.src.slice(start, this.at - 1);
      return "";
    }
    this.at += 1;
    const name = PARAMETER.exec(this.src.slice(this.at, this.at + 128))?.[0];
    if (name === undefined) return "$";
    this.at += name.length;
    word.literal = false;
    word.parameter = name;
    return "";
  }

  /** Steps over the commands inside `$(..)` or `<(..)`, whose opening is already read. */
  private substitution(word: Word, setsExitCode: boolean): void {
    (word.inside ??= []).push(this.list(")"));
    if (!this.take(")")) throw new UnreadableLine();
    word.literal = false;
    if (setsExitCode) word.substitution = true;
  }
}

function emptyWord(): Word {
  return { text: "", literal: true, quoted: false, zshMayRefuse: false, substitution: false };
}
