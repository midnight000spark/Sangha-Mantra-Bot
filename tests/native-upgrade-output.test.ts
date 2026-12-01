import { expect, test } from "bun:test";
import { failureCause } from "../scripts/native-upgrade-drill";

const expected = {
  kind: "missing-table" as const,
  migration: "0007_campaign_controls.sql",
  table: "native_drill_injected_failure_0007",
};

test("accepts the observed standalone Wrangler missing-table error", () => {
  const stderr = "\u001b[31m✘ \u001b[41;31m[\u001b[41;97mERROR\u001b[41;31m]\u001b[0m \u001b[1mno such table: native_drill_injected_failure_0007: SQLITE_ERROR\u001b[0m\n";
  expect(failureCause("Resource location: local", stderr, expected)).toBe(true);
});

test("accepts an optional exact migration heading and main-qualified table", () => {
  const stderr = `[ERROR] Migration ${expected.migration} failed with the following errors:\n[ERROR] no such table: main.${expected.table}: SQLITE_ERROR`;
  expect(failureCause("", stderr, expected)).toBe(true);
});

for (const [name, stderr] of [
  ["wrong table", "[ERROR] no such table: another_table: SQLITE_ERROR"],
  ["unrelated error", "[ERROR] database is locked"],
  ["missing error marker", `no such table: ${expected.table}: SQLITE_ERROR`],
  ["extra unrelated error", `[ERROR] no such table: ${expected.table}: SQLITE_ERROR\n[ERROR] authorization failed`],
  ["different migration heading", `[ERROR] Migration 0008_silent_command_order.sql failed with the following errors:\n[ERROR] no such table: ${expected.table}: SQLITE_ERROR`],
  ["empty output", ""],
] as const) {
  test(`rejects ${name} instead of hiding an unexpected failure`, () => {
    expect(failureCause("", stderr, expected)).toBe(false);
  });
}
