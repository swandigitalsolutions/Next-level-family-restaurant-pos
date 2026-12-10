import assert from "node:assert/strict";
import { test } from "node:test";
import { envNumber, envFlag, escalateMin } from "../src/lib/config";

/* #54: a mistyped setting must not switch a safeguard off or take a screen
   down. A bad value is logged loudly and the default is used. */
const pct = (raw: string | undefined) => envNumber("X", raw, 20, (n) => n >= 0 && n <= 100);
const hour = (raw: string | undefined) => envNumber("X", raw, 4, (n) => Number.isInteger(n) && n >= 0 && n <= 23);

test("the discount cap: a finite 0-100, else the default", () => {
  assert.deepEqual([pct("15"), pct("0"), pct("100"), pct("12.5")], [15, 0, 100, 12.5]);
  for (const bad of ["2O", "", " ", "-1", "101", "Infinity", "NaN"]) assert.equal(pct(bad), 20, JSON.stringify(bad));
  assert.equal(pct(undefined), 20);
});

test("the day-close hour: an integer 0-23, else the default", () => {
  assert.deepEqual([hour("0"), hour("4"), hour("23")], [0, 4, 23]);
  for (const bad of ["", "24", "-1", "4.5", "four"]) assert.equal(hour(bad), 4, JSON.stringify(bad));
});

test("a flag: true or false, else the default", () => {
  assert.deepEqual([envFlag("X", "true", false), envFlag("X", "FALSE", true), envFlag("X", undefined, true)], [true, false, true]);
  for (const bad of ["yes", "1", ""]) assert.equal(envFlag("X", bad, true), true, JSON.stringify(bad));
});

test("#75-a the escalation delay: whole minutes 1-120, else 5", () => {
  assert.deepEqual([escalateMin("1"), escalateMin("10"), escalateMin("120"), escalateMin(undefined)], [1, 10, 120, 5]);
  for (const bad of ["Infinity", "-1", "0", "2.5", "121", "", "five"]) assert.equal(escalateMin(bad), 5, JSON.stringify(bad));
});
