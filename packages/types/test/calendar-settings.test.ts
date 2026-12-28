import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_QUIET_HOURS, alertTimeZone, coerceCalendarSettings } from "../src/index.ts";

test("the calendar keeps the name of a zone, and anything else follows the device", () => {
  for (const timeZone of ["Asia/Seoul", "UTC", "Etc/GMT+5", "America/Argentina/Buenos_Aires", "America/Port-au-Prince"]) {
    assert.deepEqual(coerceCalendarSettings({ timeZone, other: 1 }), { timeZone });
  }
  for (const raw of [undefined, null, 7, [], {}, { timeZone: "" }, { timeZone: "+05:30" }, { timeZone: ["UTC"] }, { timeZone: "Asia/Seoul\n" }, { timeZone: "a".repeat(65) }]) {
    assert.deepEqual(coerceCalendarSettings(raw), { timeZone: null });
  }
});

test("alerts take the chosen zone, then that of quiet hours that are on, then the one given", () => {
  const on = { ...DEFAULT_QUIET_HOURS, enabled: true, tz: "Asia/Seoul" };
  assert.equal(alertTimeZone("Europe/Berlin", on, "UTC"), "Europe/Berlin");
  assert.equal(alertTimeZone(null, on, "UTC"), "Asia/Seoul");
  assert.equal(alertTimeZone(null, { ...on, enabled: false }, "UTC"), "UTC");
  assert.equal(alertTimeZone(null, { ...on, enabled: false }, "Asia/Tokyo"), "Asia/Tokyo");
});
