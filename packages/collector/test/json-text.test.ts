import { describe, expect, it } from "vitest";
import { applyJsonEdits, editJsonText, parseJsonText, type JsonEdit } from "../src/json-text.ts";

const edit = (text: string, ...edits: JsonEdit[]) => editJsonText(text, edits, { comments: true });

describe("editJsonText", () => {
  it("keeps the bytes that no edit names", () => {
    const text = '{\r\n\t"b" : 1.0,\r\n\t"a":[1,2 , 3],\r\n\t"list": [\r\n\t\t"x"\r\n\t]\r\n}';
    expect(edit(text, { op: "append", path: ["list"], value: { y: 1 } })).toBe(
      '{\r\n\t"b" : 1.0,\r\n\t"a":[1,2 , 3],\r\n\t"list": [\r\n\t\t"x",\r\n\t\t{\r\n\t\t\t"y": 1\r\n\t\t}\r\n\t]\r\n}',
    );
    expect(edit(text, { op: "remove", path: ["a", 1] })).toBe(text.replace("2 ,", ""));
    expect(edit(text, { op: "set", path: ["list", 0], value: "y" })).toBe(text.replace('"x"', '"y"'));
  });

  it("writes a file on one line on one line, and an empty document over lines", () => {
    expect(edit('{"a":1}', { op: "set", path: ["b"], value: [{ c: 2 }] })).toBe('{"a":1,"b":[{"c":2}]}');
    expect(edit("{}\n", { op: "set", path: ["b"], value: [1] })).toBe('{\n  "b": [\n    1\n  ]\n}\n');
  });

  it("keeps comments, wherever they stand", () => {
    const text = '{\n  // one\n  "a": 1, // two\n  /* three */ "b": 2 // four\n  // five\n}\n';
    expect(edit(text, { op: "set", path: ["c"], value: 3 })).toBe(
      '{\n  // one\n  "a": 1, // two\n  /* three */ "b": 2, // four\n  // five\n  "c": 3\n}\n',
    );
    for (const path of [["a"], ["b"]]) {
      const next = edit(text, { op: "remove", path });
      for (const word of ["one", "two", "three", "four", "five"]) expect(next).toContain(word);
    }
    expect(edit("[1, // x\n 2]", { op: "remove", path: [1] })).toBe("[1 // x\n ]");
    expect(edit("[1 // x\n]", { op: "append", path: [], value: 2 })).toBe("[1, // x\n2\n]");
  });

  it("reads comments only when it is told to, and never inside a string", () => {
    expect(() => parseJsonText('{"a": 1} // x')).toThrow();
    expect(parseJsonText('\uFEFF{"a": "// \\" /* x */"} // x', { comments: true })).toEqual({ a: '// " /* x */' });
    expect(() => parseJsonText("{} /* x", { comments: true })).toThrow();
  });

  it("refuses a file whose change it cannot say exactly", () => {
    expect(() => edit('{"a":1,"a":2}', { op: "remove", path: ["a"] })).toThrow(/could not be changed/);
    expect(() => edit('{"a":1}', { op: "append", path: ["a"], value: 1 })).toThrow(/not a list/);
  });

  it("says what the edits say, and takes an addition back to the same bytes", () => {
    let state = 7;
    const roll = (below: number) => (state = (state * 48271) % 2147483647) % below;
    const space = (line: boolean) =>
      ["", " ", "\n  ", "\r\n\t", " /* c */ ", "\n// c, ]\n"][roll(line ? 6 : 5)]!;
    const make = (depth: number): string => {
      const kind = depth === 0 ? 2 : roll(3);
      if (kind === 2) return ["1.50", '"s,]//"', "null", "-2e3"][roll(4)]!;
      const parts = Array.from({ length: roll(4) }, (_, index) =>
        space(true) + (kind === 0 ? `"k${index}"${space(true)}:${space(true)}` : "") + make(depth - 1) + space(true),
      );
      const inside = parts.length === 0 ? space(true) : parts.join(",");
      return kind === 0 ? `{${inside}}` : `[${inside}]`;
    };
    const places = (value: unknown, path: (string | number)[] = []): (string | number)[][] =>
      typeof value !== "object" || value === null
        ? [path]
        : [path, ...Object.entries(value).flatMap(([key, item]) => places(item, [...path, Array.isArray(value) ? Number(key) : key]))];
    let returned = 0;
    for (let round = 0; round < 4000; round += 1) {
      const text = `${space(true)}{"r":${make(3)}${space(true)}}\n`;
      const value = parseJsonText(text, { comments: true });
      const all = places(value).slice(1);
      const path = all[roll(all.length)]!;
      const comments = (from: string) => from.match(/\/\* c \*\/|\/\/ c, \]/g)?.length ?? 0;
      const target = path.reduce<unknown>((at, step) => (at as Record<string, unknown>)[step], value);
      const adding: JsonEdit = Array.isArray(target)
        ? { op: "append", path, value: { n: [1] } }
        : { op: "set", path: typeof target === "object" && target !== null ? [...path, "new"] : ["new"], value: { n: [1] } };
      // editJsonText itself throws when the text and the edits disagree.
      const added = edit(text, adding);
      expect(comments(added)).toBe(comments(text));
      const last = Array.isArray(target) ? [...path, target.length] : adding.path;
      const back = edit(added, { op: "remove", path: last });
      expect(parseJsonText(back, { comments: true })).toEqual(value);
      expect(comments(back)).toBe(comments(text));
      if (back === text) returned += 1;
      edit(text, { op: "remove", path });
      expect(applyJsonEdits(value, [adding])).not.toEqual(value);
    }
    // The rest differ in white space inside a container that was empty, or around a comment.
    expect(returned).toBeGreaterThan(2500);
  });
});
