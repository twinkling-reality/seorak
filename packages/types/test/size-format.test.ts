import assert from "node:assert/strict";
import { test } from "node:test";

import { formatBytes, SIZE_UNIT_BYTES } from "@seorak/types";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

// One size formatter for every surface: the web's Footprint section and `seorak reclaim` say a size alike.
test("the units are binary, labelled MB and GB", () => {
  assert.deepEqual(SIZE_UNIT_BYTES, { MB: MIB, GB: GIB });
});

test("a size reads in GB from one GB up, to a tenth, and drops a whole number's tenth", () => {
  assert.equal(formatBytes(GIB), "1 GB");
  assert.equal(formatBytes(2 * GIB), "2 GB");
  assert.equal(formatBytes(1.25 * GIB), "1.3 GB");
  assert.equal(formatBytes(29.8 * GIB), "29.8 GB");
  assert.equal(formatBytes(200_000_000_000), "186.3 GB");
  assert.equal(formatBytes(2_000_000_000_000), "1862.6 GB");
});

test("below a GB it reads in MB, whole from 10 MB and to a tenth below", () => {
  assert.equal(formatBytes(GIB - 1), "1024 MB");
  assert.equal(formatBytes(412 * MIB), "412 MB");
  assert.equal(formatBytes(10 * MIB), "10 MB");
  assert.equal(formatBytes(9.96 * MIB), "10 MB");
  assert.equal(formatBytes(2.5 * MIB), "2.5 MB");
  assert.equal(formatBytes(300 * 1024), "0.3 MB");
});

test("nothing is 0 MB, a little is under a tenth, and a size that is no number is never a number", () => {
  assert.equal(formatBytes(0), "0 MB");
  assert.equal(formatBytes(-5), "0 MB");
  assert.equal(formatBytes(12), "<0.1 MB");
  assert.equal(formatBytes(4_096), "<0.1 MB");
  assert.equal(formatBytes(Number.POSITIVE_INFINITY), "--");
  assert.equal(formatBytes(Number.NEGATIVE_INFINITY), "--");
  assert.equal(formatBytes(Number.NaN), "--");
});
