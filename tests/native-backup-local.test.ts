import { describe, expect, test } from "bun:test";
import { expectedError } from "../scripts/native-backup-local";

describe("native backup expected error matching", () => {
  const message = "Outbound STOP or stale invocation";

  test("accepts the exact native trigger constraint suffix, including ANSI output", () => {
    expect(expectedError("", `\u001b[31m[ERROR]\u001b[0m ${message}: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)`, message)).toBe(true);
    expect(expectedError("", `[ERROR] ${message}: SQLITE_CONSTRAINT`, message)).toBe(true);
  });

  test("does not accept unrelated constraints, extra text, or additional errors", () => {
    for (const error of [
      `${message}: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_CHECK)`,
      `${message}: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER) unexpected`,
      "different trigger: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)",
      `${message}: SQLITE_CONSTRAINT\n[ERROR] unrelated failure`,
    ]) expect(expectedError("", `[ERROR] ${error}`, message)).toBe(false);
    expect(expectedError("", message, message)).toBe(false);
  });

  test("only accepts the named injected missing table", () => {
    const missing = "no such table: native_backup_injected_failure_0010";
    expect(expectedError("", `[ERROR] ${missing}: SQLITE_ERROR`, missing)).toBe(true);
    expect(expectedError("", "[ERROR] no such table: main.native_backup_injected_failure_0010: SQLITE_ERROR", missing)).toBe(true);
    expect(expectedError("", "[ERROR] no such table: another_table: SQLITE_ERROR", missing)).toBe(false);
    expect(expectedError("no such table: another_table", `[ERROR] ${missing}: SQLITE_ERROR`, missing)).toBe(false);
  });
});
