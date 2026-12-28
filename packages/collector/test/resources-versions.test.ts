import { describe, expect, test } from "vitest";
import { compareVersions } from "../src/resources/versions.ts";

describe("version order", () => {
  test("numeric parts order by value, not as text", () => {
    // As text, "0.0.99" sorts after "0.0.424"; as a version it is older.
    expect("0.0.99" > "0.0.424").toBe(true);
    expect(compareVersions("0.0.99", "0.0.424")).toBe(-1);
    expect(compareVersions("0.0.424", "0.0.99")).toBe(1);
    expect(compareVersions("2.0.9", "2.0.14")).toBe(-1);
    expect(compareVersions("10.0.0", "9.99.99")).toBe(1);
    expect(compareVersions("1.2.3", "1.2.3")).toBe(0);
  });

  test("a part too long for a Number still orders by value", () => {
    expect(compareVersions("1.99999999999999999999", "1.100000000000000000000")).toBe(-1);
    expect(compareVersions("1.123456789012345678901", "1.123456789012345678900")).toBe(1);
    expect(compareVersions("1.0099", "1.99")).toBe(0);
    expect(compareVersions("1.0100", "1.99")).toBe(1);
  });

  test("missing parts are zero, a leading v is allowed, and build metadata is ignored", () => {
    expect(compareVersions("1.2", "1.2.0")).toBe(0);
    expect(compareVersions("1.2", "1.2.1")).toBe(-1);
    expect(compareVersions("v2.0.14", "2.0.14")).toBe(0);
    expect(compareVersions("2.0.14+darwin.arm64", "2.0.14")).toBe(0);
    expect(compareVersions("2.0.14+b", "2.0.15")).toBe(-1);
  });

  test("a pre-release is older than its release and orders as semver orders it", () => {
    expect(compareVersions("2.0.0-beta.1", "2.0.0")).toBe(-1);
    expect(compareVersions("2.0.0", "2.0.0-beta.1")).toBe(1);
    const ordered = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0"];
    for (let index = 1; index < ordered.length; index += 1) {
      expect(compareVersions(ordered[index - 1]!, ordered[index]!), `${ordered[index - 1]} < ${ordered[index]}`).toBe(-1);
      expect(compareVersions(ordered[index]!, ordered[index - 1]!), `${ordered[index]} > ${ordered[index - 1]}`).toBe(1);
    }
    expect(compareVersions("1.0.0-rc.1", "1.0.0-rc.1")).toBe(0);
  });

  test("anything that is not a version has no order", () => {
    for (const bad of ["", "latest", "2.0.x", "1..2", ".1", "1.", "app-0.0.99", "2.0.0-", "2.0.0+", "1.0.0-be ta", "1".repeat(129)]) {
      expect(compareVersions(bad, "1.0.0"), JSON.stringify(bad)).toBeNull();
      expect(compareVersions("1.0.0", bad), JSON.stringify(bad)).toBeNull();
    }
    expect(compareVersions("1".repeat(128), "1")).toBe(1);
  });
});
