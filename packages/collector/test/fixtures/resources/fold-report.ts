/**
 * The re-check of 344c033c (B3) asks that Node's fold and the darwin spawn's
 * agree on every code point. This source runs in both engines, Node's and
 * osascript's JavaScriptCore, and reports what a fold does to every code point
 * alone and in nine contexts. A string the fold leaves alone, or folds as the
 * parts around it folded apart, is not listed, so the report is exact and
 * small: `compareFoldReport` rebuilds every string's fold from it.
 */
export const FOLD_REPORT_CONTEXTS: ReadonlyArray<readonly [string | null, string]> = [
  ["", ""],
  ["X", "X"],
  ["x", ""],
  ["", "X"],
  ["/", "/"],
  ["", "́"],
  // The code point twice.
  [null, ""],
  ["ß", ""],
  ["", "ẞ"],
];

/** Defines `foldReport(fold)`, returning its report as JSON: plain ES5 apart from String.fromCodePoint, so JavaScriptCore runs it as written. */
export const FOLD_REPORT_SOURCE = String.raw`
function foldReport(fold) {
  var CONTEXTS = ${JSON.stringify(FOLD_REPORT_CONTEXTS)};
  function units(s) { var out = []; for (var i = 0; i < s.length; i++) out.push(s.charCodeAt(i)); return out; }
  var parts = {};
  var partsOut = [];
  for (var k = 0; k < CONTEXTS.length; k++) {
    for (var side = 0; side < 2; side++) {
      var part = CONTEXTS[k][side];
      if (part === null || Object.prototype.hasOwnProperty.call(parts, part)) continue;
      parts[part] = fold(part);
      partsOut.push([units(part), units(parts[part])]);
    }
  }
  var alone = [];
  var apart = [];
  for (var cp = 0; cp <= 0x10ffff; cp++) {
    var c = String.fromCodePoint(cp);
    var f = fold(c);
    if (f !== c) alone.push([cp, units(f)]);
    for (var j = 0; j < CONTEXTS.length; j++) {
      var twice = CONTEXTS[j][0] === null;
      var pre = twice ? c : CONTEXTS[j][0];
      var post = CONTEXTS[j][1];
      var whole = fold(pre + c + post);
      if (whole !== (twice ? f : parts[pre]) + f + parts[post]) apart.push([j, cp, units(whole)]);
    }
  }
  return JSON.stringify({ parts: partsOut, alone: alone, apart: apart });
}
`;

interface FoldReport {
  parts: Array<[number[], number[]]>;
  alone: Array<[number, number[]]>;
  apart: Array<[number, number, number[]]>;
}

/**
 * Every string the report covers on which `expected` differs from the
 * report's fold, as "U+XXXX in context k" (or a part), after `finish` has
 * been applied to the report's fold: the strings compared, and what differs.
 */
export function compareFoldReport(json: string, expected: (s: string) => string, finish: (s: string) => string): { strings: number; differ: string[] } {
  const report = JSON.parse(json) as FoldReport;
  const text = (units: number[]) => String.fromCharCode(...units);
  const parts = new Map(report.parts.map(([part, folded]) => [text(part), text(folded)]));
  const alone = new Map(report.alone.map(([cp, folded]) => [cp, text(folded)]));
  const apart = new Map(report.apart.map(([context, cp, folded]) => [context * 0x110000 + cp, text(folded)]));
  const differ: string[] = [];
  const hex = (cp: number) => "U+" + cp.toString(16).toUpperCase().padStart(4, "0");
  let strings = 0;
  for (const [part, folded] of parts) {
    strings += 1;
    if (expected(part) !== finish(folded)) differ.push(`part ${JSON.stringify(part)}`);
  }
  for (let cp = 0; cp <= 0x10ffff; cp += 1) {
    const c = String.fromCodePoint(cp);
    const f = alone.get(cp) ?? c;
    strings += 1;
    if (expected(c) !== finish(f)) differ.push(`${hex(cp)} alone`);
    FOLD_REPORT_CONTEXTS.forEach(([pre, post], context) => {
      const before = pre === null ? c : pre;
      const whole = apart.get(context * 0x110000 + cp) ?? (pre === null ? f : parts.get(before)!) + f + parts.get(post)!;
      strings += 1;
      if (expected(before + c + post) !== finish(whole)) differ.push(`${hex(cp)} in context ${context}`);
    });
  }
  return { strings, differ };
}
