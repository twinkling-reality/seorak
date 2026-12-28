/**
 * Structural TOML parser, renderer, merger, stripper, and inspector for Codex
 * `[mcp_servers.seorak]` configuration blocks.
 */


interface TomlHeaderMatch {
  lineIndex: number;
  segments: string[];
}

function escapeTomlBasicString(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t");
}

/**
 * Strip a trailing `# ...` comment from a single-line TOML construct while
 * respecting single-quoted and double-quoted string literals.
 */
function stripTomlLineComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlKeySegments(rawBody: string): string[] | null {
  const segments: string[] = [];
  let cursor = 0;
  const text = rawBody.trim();
  if (text.length === 0) return null;

  while (cursor < text.length) {
    while (cursor < text.length && /\s/.test(text[cursor]!)) cursor += 1;
    if (cursor >= text.length) break;
    const ch = text[cursor]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      cursor += 1;
      let segment = "";
      let closed = false;
      while (cursor < text.length) {
        const cur = text[cursor]!;
        if (quote === '"' && cur === "\\" && cursor + 1 < text.length) {
          segment += text[cursor + 1]!;
          cursor += 2;
          continue;
        }
        if (cur === quote) {
          closed = true;
          cursor += 1;
          break;
        }
        segment += cur;
        cursor += 1;
      }
      if (!closed) return null;
      segments.push(segment);
    } else {
      const start = cursor;
      while (cursor < text.length && /[A-Za-z0-9_-]/.test(text[cursor]!)) {
        cursor += 1;
      }
      if (cursor === start) return null;
      segments.push(text.slice(start, cursor));
    }
    while (cursor < text.length && /\s/.test(text[cursor]!)) cursor += 1;
    if (cursor < text.length) {
      if (text[cursor] !== ".") return null;
      cursor += 1;
      if (cursor >= text.length) return null;
    }
  }

  return segments.length > 0 ? segments : null;
}

function scanTomlStructure(source: string): {
  ok: true;
  lines: string[];
  headers: TomlHeaderMatch[];
} | {
  ok: false;
  error: string;
} {
  const normalized = source.replace(/\r\n/g, "\n");
  const lines = normalized === "" ? [] : normalized.split("\n");
  const headers: TomlHeaderMatch[] = [];

  let multilineQuote: '"""' | "'''" | null = null;
  let inlineDepth = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;

    if (multilineQuote !== null) {
      const closePos = line.indexOf(multilineQuote);
      if (closePos !== -1) {
        multilineQuote = null;
      }
      continue;
    }

    const trimmed = line.trim();
    if (inlineDepth === 0 && trimmed.startsWith("[")) {
      const withoutComment = stripTomlLineComment(trimmed).trim();
      const arrayMatch = /^\[\[\s*([\s\S]+?)\s*\]\]$/.exec(withoutComment);
      const tableMatch =
        arrayMatch === null ? /^\[\s*([\s\S]+?)\s*\]$/.exec(withoutComment) : null;
      const inner = arrayMatch?.[1] ?? tableMatch?.[1];
      if (inner === undefined) {
        return {
          ok: false,
          error: `malformed TOML table header on line ${idx + 1}`,
        };
      }
      const segments = parseTomlKeySegments(inner);
      if (segments === null) {
        return {
          ok: false,
          error: `invalid TOML table key on line ${idx + 1}`,
        };
      }
      headers.push({ lineIndex: idx, segments });
      continue;
    }

    // Track multiline triple-quoted strings and inline bracket/brace depth on
    // key-value lines so array elements starting with `[` are never misread as
    // table headers.
    let i = 0;
    let singleQuote: '"' | "'" | null = null;
    while (i < line.length) {
      const ch = line[i]!;
      if (singleQuote !== null) {
        if (singleQuote === '"' && ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === singleQuote) {
          singleQuote = null;
        }
        i += 1;
        continue;
      }
      if (ch === "#") break;
      if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
        const delim = line.slice(i, i + 3) as '"""' | "'''";
        const rest = line.indexOf(delim, i + 3);
        if (rest === -1) {
          multilineQuote = delim;
          break;
        }
        i = rest + 3;
        continue;
      }
      if (ch === '"' || ch === "'") {
        singleQuote = ch;
        i += 1;
        continue;
      }
      if (ch === "[" || ch === "{") inlineDepth += 1;
      else if (ch === "]" || ch === "}") inlineDepth = Math.max(0, inlineDepth - 1);
      i += 1;
    }
    if (singleQuote !== null) {
      return {
        ok: false,
        error: `unterminated string literal on line ${idx + 1}`,
      };
    }
  }

  if (multilineQuote !== null) {
    return { ok: false, error: "unterminated multiline string in TOML config" };
  }
  if (inlineDepth !== 0) {
    return { ok: false, error: "unclosed inline array or table in TOML config" };
  }

  return { ok: true, lines, headers };
}

function isSeorakCodexTable(segments: readonly string[]): boolean {
  return (
    segments.length >= 2 &&
    segments[0] === "mcp_servers" &&
    segments[1] === "seorak"
  );
}

function computeSectionEndExclusive(
  lines: readonly string[],
  startLine: number,
  rawLimitExclusive: number,
): number {
  if (rawLimitExclusive >= lines.length) {
    return lines.length;
  }
  // Preserve contiguous `# ...` comment lines immediately preceding the next
  // table header when separated from our section's key-value lines.
  let cursor = rawLimitExclusive - 1;
  let commentBlockStart = rawLimitExclusive;
  while (cursor > startLine && lines[cursor]!.trim().startsWith("#")) {
    commentBlockStart = cursor;
    cursor -= 1;
  }
  return commentBlockStart;
}

export function renderCodexSeorakSection(
  mcpUrl: string,
  auth: { mode: "bearer"; token: string } | { mode: "env-var"; envVar: string },
): string {
  const escapedUrl = escapeTomlBasicString(mcpUrl);
  if (auth.mode === "env-var") {
    return [
      "[mcp_servers.seorak]",
      `url = "${escapedUrl}"`,
      `bearer_token_env_var = "${escapeTomlBasicString(auth.envVar)}"`,
    ].join("\n");
  }
  const escapedBearer = escapeTomlBasicString(`Bearer ${auth.token}`);
  return [
    "[mcp_servers.seorak]",
    `url = "${escapedUrl}"`,
    `http_headers = { Authorization = "${escapedBearer}" }`,
  ].join("\n");
}

export function mergeCodexTomlSection(
  existingSource: string,
  sectionText: string,
): { ok: true; content: string } | { ok: false; error: string } {
  const scanned = scanTomlStructure(existingSource);
  if (!scanned.ok) return scanned;

  if (existingSource.trim().length === 0) {
    return { ok: true, content: `${sectionText}\n` };
  }

  const { lines, headers } = scanned;
  const seorakRanges: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < headers.length; i += 1) {
    const header = headers[i]!;
    if (!isSeorakCodexTable(header.segments)) continue;
    const rawLimit = i + 1 < headers.length ? headers[i + 1]!.lineIndex : lines.length;
    const end = computeSectionEndExclusive(lines, header.lineIndex, rawLimit);
    seorakRanges.push({ start: header.lineIndex, end });
  }

  if (seorakRanges.length === 0) {
    const trimmedRight = existingSource.replace(/\r\n/g, "\n").replace(/\n+$/, "");
    return { ok: true, content: `${trimmedRight}\n\n${sectionText}\n` };
  }

  const out: string[] = [];
  const sectionLines = sectionText.split("\n");
  let replacedFirst = false;
  let lineIdx = 0;

  for (const range of seorakRanges) {
    while (lineIdx < range.start) {
      out.push(lines[lineIdx]!);
      lineIdx += 1;
    }
    if (!replacedFirst) {
      out.push(...sectionLines);
      if (range.end < lines.length) {
        out.push("");
      }
      replacedFirst = true;
    }
    lineIdx = range.end;
  }
  while (lineIdx < lines.length) {
    out.push(lines[lineIdx]!);
    lineIdx += 1;
  }

  // Ensure a single trailing newline while keeping every non-Seorak line intact.
  const joined = out.join("\n").replace(/\n*$/, "\n");
  return { ok: true, content: joined };
}

export function stripCodexTomlSection(existingSource: string): {
  ok: true;
  content: string;
  removed: boolean;
} | {
  ok: false;
  error: string;
} {
  const scanned = scanTomlStructure(existingSource);
  if (!scanned.ok) return scanned;

  const { lines, headers } = scanned;
  const seorakRanges: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < headers.length; i += 1) {
    const header = headers[i]!;
    if (!isSeorakCodexTable(header.segments)) continue;
    const rawLimit = i + 1 < headers.length ? headers[i + 1]!.lineIndex : lines.length;
    const end = computeSectionEndExclusive(lines, header.lineIndex, rawLimit);
    seorakRanges.push({ start: header.lineIndex, end });
  }

  if (seorakRanges.length === 0) {
    return { ok: true, content: existingSource, removed: false };
  }

  const keep: string[] = [];
  let lineIdx = 0;
  for (const range of seorakRanges) {
    let beforeEnd = range.start;
    // Drop a single blank separator line we inserted immediately before a
    // trailing `[mcp_servers.seorak]` section so setup -> remove round-trips cleanly.
    if (
      beforeEnd > lineIdx &&
      lines[beforeEnd - 1]!.trim() === "" &&
      (range.end >= lines.length || lines[range.end]?.trim() === "")
    ) {
      beforeEnd -= 1;
    }
    while (lineIdx < beforeEnd) {
      keep.push(lines[lineIdx]!);
      lineIdx += 1;
    }
    lineIdx = range.end;
  }
  while (lineIdx < lines.length) {
    keep.push(lines[lineIdx]!);
    lineIdx += 1;
  }

  if (keep.every((line) => line.trim() === "")) {
    return { ok: true, content: "", removed: true };
  }
  return {
    ok: true,
    content: keep.join("\n").replace(/\n*$/, "\n"),
    removed: true,
  };
}

function unquoteTomlString(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replaceAll('\\"', '"')
      .replaceAll("\\\\", "\\");
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return null;
}

export function inspectCodexTomlSection(existingSource: string): {
  ok: true;
  configured: boolean;
  url: string | null;
  bearerToken: string | null;
  envVar: string | null;
} | {
  ok: false;
  error: string;
} {
  const scanned = scanTomlStructure(existingSource);
  if (!scanned.ok) return scanned;

  const { lines, headers } = scanned;
  let configured = false;
  let url: string | null = null;
  let bearerToken: string | null = null;
  let envVar: string | null = null;

  for (let i = 0; i < headers.length; i += 1) {
    const header = headers[i]!;
    if (!isSeorakCodexTable(header.segments)) continue;
    configured = true;
    const rawLimit = i + 1 < headers.length ? headers[i + 1]!.lineIndex : lines.length;
    const isHeadersSubtable =
      header.segments.length === 3 && header.segments[2] === "http_headers";
    for (let lineNo = header.lineIndex + 1; lineNo < rawLimit; lineNo += 1) {
      const clean = stripTomlLineComment(lines[lineNo]!).trim();
      if (clean.length === 0) continue;
      const eq = clean.indexOf("=");
      if (eq === -1) continue;
      const key = clean.slice(0, eq).trim().replace(/^["']|["']$/g, "");
      const rhs = clean.slice(eq + 1).trim();
      if (!isHeadersSubtable && key === "url") {
        url = unquoteTomlString(rhs);
      } else if (!isHeadersSubtable && key === "bearer_token_env_var") {
        envVar = unquoteTomlString(rhs);
      } else if (!isHeadersSubtable && key === "http_headers" && rhs.startsWith("{") && rhs.endsWith("}")) {
        const inner = rhs.slice(1, -1);
        const authMatch = /\bAuthorization\s*=\s*("(?:\\.|[^"\\])*"|'[^']*')/i.exec(inner);
        if (authMatch?.[1]) {
          const authHeader = unquoteTomlString(authMatch[1]);
          if (authHeader) {
            const bearer = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
            if (bearer?.[1]) bearerToken = bearer[1];
          }
        }
      } else if (isHeadersSubtable && key.toLowerCase() === "authorization") {
        const authHeader = unquoteTomlString(rhs);
        if (authHeader) {
          const bearer = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
          if (bearer?.[1]) bearerToken = bearer[1];
        }
      }
    }
  }

  return { ok: true, configured, url, bearerToken, envVar };
}

// ---------------------------------------------------------------------------
// Per-agent JSON config builders, mergers, removers, and inspectors
// ---------------------------------------------------------------------------

