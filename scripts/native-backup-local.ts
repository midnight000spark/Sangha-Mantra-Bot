import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "bun:sqlite";
import { canonical } from "./native-backup-fixture";
import type { Row, Snapshot } from "./native-upgrade-fixture";

// Backup-specific native command boundary and capture only. The already approved
// upgrade runner is neither imported nor changed by this implementation.
export const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const hash = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
export const digest = (data: unknown): string => hash(JSON.stringify(data));
export const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const NAMES = ["0001_core.sql", "0002_operations.sql", "0003_reports.sql", "0004_deployment_identity.sql",
  "0005_admin_dialog.sql", "0006_production_identity.sql", "0007_campaign_controls.sql", "0008_silent_command_order.sql",
  "0009_notice_source_revision.sql", "0010_outbound_stop_fence.sql"];

const NETWORK_GUARD = `
const net = require('node:net');
const dns = require('node:dns');
const allowed = host => host === undefined || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
const check = host => { if (!allowed(host)) throw new Error('Native backup blocked non-loopback network target'); };
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function(...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof first === 'object' && first !== null) { if (!first.path) check(first.host); }
  else if (typeof first === 'number') check(typeof args[1] === 'string' ? args[1] : undefined);
  else if (typeof first !== 'string') throw new Error('Native backup blocked unknown socket target');
  return connect.apply(this, args);
};
const lookup = dns.lookup;
dns.lookup = function(host, ...args) { check(host); return lookup.call(this, host, ...args); };
const lookupPromise = dns.promises.lookup;
dns.promises.lookup = function(host, ...args) { check(host); return lookupPromise.call(this, host, ...args); };
for (const name of ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse']) {
  if (dns[name]) dns[name] = () => { throw new Error('Native backup blocked DNS resolution'); };
  if (dns.promises[name]) dns.promises[name] = () => { throw new Error('Native backup blocked DNS resolution'); };
}
`;

export interface Context {
  scratch: string; evidence: string; bin: string; preload: string; env: Record<string, string>;
  migrations: { name: string; sql: string; sha256: string }[];
  commands: Record<string, unknown>[];
}
export interface Target { name: string; dir: string; config: string; persist: string }
type Operation = { kind: "migrate" } | { kind: "file"; path: string } | { kind: "query"; sql: string }
  | { kind: "export"; path: string };
export interface Capture { schema: Row[]; xinfo: Record<string, Row[]>; data: Snapshot; physical: Record<string, Row[]> }

export async function json(path: string, data: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

export async function context(): Promise<Context> {
  const parent = join(PROJECT, "test-results/safe-production-upgrade/06-backup-restore");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const evidence = await mkdtemp(join(parent, "run-"));
  await chmod(evidence, 0o700);
  try {
    const scratch = await mkdtemp("/tmp/opencode/native-backup-");
    await chmod(scratch, 0o700);
    return { scratch, evidence, bin: join(PROJECT, "node_modules/wrangler/bin/wrangler.js"),
      preload: join(scratch, "loopback-only.cjs"), env: {}, migrations: [], commands: [] };
  } catch (error) {
    await json(join(evidence, "failure.json"), { result: "FAIL", stage: "scratch-allocation", unexpectedFailureRetried: false });
    throw error;
  }
}

export async function initialize(ctx: Context): Promise<void> {
  ctx.env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(ctx.scratch, "home"), TMPDIR: join(ctx.scratch, "tmp"),
    XDG_CONFIG_HOME: join(ctx.scratch, "config"), XDG_CACHE_HOME: join(ctx.scratch, "cache"), XDG_DATA_HOME: join(ctx.scratch, "data"),
    CI: "true", WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true", NO_COLOR: "1", CLOUDFLARE_API_BASE_URL: "http://127.0.0.1:1" };
  for (const key of ["HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"]) {
    await mkdir(ctx.env[key]!, { recursive: true, mode: 0o700 });
  }
  await writeFile(ctx.preload, NETWORK_GUARD, { flag: "wx", mode: 0o600 });
  const pkg = JSON.parse(await readFile(join(PROJECT, "node_modules/wrangler/package.json"), "utf8")) as { version?: unknown };
  assert.equal(pkg.version, "4.160.0", "Pinned installed Wrangler required");
  assert.deepEqual((await readdir(join(PROJECT, "migrations"))).filter(name => name.endsWith(".sql")).sort(), NAMES);
  for (const name of NAMES) {
    const sql = await readFile(join(PROJECT, "migrations", name), "utf8");
    ctx.migrations.push({ name, sql, sha256: hash(sql) });
  }
  const identityFiles = [ctx.bin, process.execPath, join(PROJECT, "node_modules/wrangler/wrangler-dist/cli.js"),
    join(PROJECT, "node_modules/wrangler/node_modules/miniflare/package.json"),
    join(PROJECT, "node_modules/wrangler/node_modules/miniflare/dist/src/workers/d1/database.worker.js"),
    ...["native-backup-drill.ts", "native-backup-fixture.ts", "native-backup-local.ts", "native-upgrade-fixture.ts", "backup.ts", "restore.ts", "restore-sql.ts"]
      .map(name => join(PROJECT, "scripts", name))];
  await json(join(ctx.evidence, "identity.json"), { project: PROJECT, scratch: ctx.scratch, evidence: ctx.evidence,
    runtime: process.versions, wranglerVersion: pkg.version, env: ctx.env,
    files: await Promise.all(identityFiles.map(async path => ({ path, sha256: hash(await readFile(path)) }))),
    migrations: ctx.migrations.map(({ name, sha256 }) => ({ name, sha256 })),
    scope: "LOCAL_SYNTHETIC_NATIVE_BACKUP", externalNetwork: "JS loopback guard; parent must supply kernel network isolation",
    credentialsInherited: false, retainedPrivateScratch: true });
}

export async function target(ctx: Context, name: string): Promise<Target> {
  assert.match(name, /^[a-z0-9_-]+$/);
  const dir = join(ctx.scratch, name);
  const persist = join(dir, ".wrangler/state");
  await mkdir(join(dir, "migrations"), { recursive: true, mode: 0o700 });
  await mkdir(persist, { recursive: true, mode: 0o700 });
  const config = join(dir, "wrangler.json");
  await json(config, { name: `native-backup-${name.replaceAll("_", "-")}`, compatibility_date: "2026-07-01", send_metrics: false,
    d1_databases: [{ binding: "DB", database_name: `native-backup-${name}`,
      database_id: "00000000-0000-4000-8000-000000000006", migrations_dir: join(dir, "migrations") }] });
  return { name, dir, config, persist };
}

function inside(ctx: Context, path: string): void {
  assert.ok(isAbsolute(path) && resolve(path) === path && path.startsWith(ctx.scratch + "/"), "Path outside private scratch");
}

export function expectedError(stdout: string, stderr: string, message: string): boolean {
  const output = `${stdout}\n${stderr}`.replace(/\x1b\[[0-9;]*m/g, "");
  const errors = output.split("\n").filter(line => line.includes("[ERROR]"))
    .map(line => line.slice(line.indexOf("[ERROR]") + 7).trim());
  const allowed = new Set([message, `${message}: SQLITE_ERROR`, `${message}: SQLITE_CONSTRAINT`,
    `${message}: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)`,
    ...(message.startsWith("no such table: ") ? [message.replace("no such table: ", "no such table: main."),
      message.replace("no such table: ", "no such table: main.") + ": SQLITE_ERROR"] : [])]);
  return errors.length > 0 && errors.every(error => allowed.has(error))
    && (output.match(/no such table:\s*(?:main\.)?[A-Za-z0-9_]+/g) ?? []).every(cause => allowed.has(cause));
}

export async function command(ctx: Context, db: Target, operation: Operation, expected?: string) {
  for (const path of [db.dir, db.config, db.persist, ctx.preload]) inside(ctx, path);
  assert.equal(db.persist, join(dirname(db.config), ".wrangler/state"), "Export ignores --persist-to; use its default everywhere");
  if (operation.kind === "file" || operation.kind === "export") inside(ctx, operation.path);
  if (expected) {
    assert.equal(operation.kind, "file", "Expected failures require a predeclared private SQL file");
    assert.ok(/^no such table: native_backup_injected_failure_(0006|0010)$/.test(expected)
      || ["Outbound STOP or stale invocation", "Outbound attempt transition is invalid or unaudited",
        "Invocation completion is immutable or unaudited", "Manual outbound decisions are append-only",
        "Outbound control events are append-only", "Report snapshots are immutable"].includes(expected));
  }
  const args = operation.kind === "migrate" ? ["migrations", "apply", "DB"]
    : operation.kind === "file" ? ["execute", "DB", "--file", operation.path]
      : operation.kind === "query" ? ["execute", "DB", "--command", operation.sql, "--json"]
        : ["export", "DB", "--output", operation.path];
  // Typed closed operations above: arbitrary flags/remote commands cannot enter.
  const argv = [process.execPath, "--require", ctx.preload, ctx.bin, "d1", ...args,
    "--local", "--config", db.config, "--cwd", db.dir,
    ...(operation.kind === "export" ? [] : ["--persist-to", db.persist])];
  const prefix = `${String(ctx.commands.length + 1).padStart(3, "0")}-${db.name}-${operation.kind}`;
  const startedAt = new Date().toISOString();
  await appendFile(join(ctx.evidence, "command-attempts.jsonl"), JSON.stringify({ argv, cwd: db.dir, startedAt, expected }) + "\n", { mode: 0o600 });
  const child = Bun.spawn(argv, { cwd: db.dir, env: { ...ctx.env, WRANGLER_LOG_PATH: join(ctx.evidence, `${prefix}-wrangler.log`) },
    stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const completedAt = new Date().toISOString();
  await writeFile(join(ctx.evidence, `${prefix}-stdout.log`), stdout, { flag: "wx", mode: 0o600 });
  await writeFile(join(ctx.evidence, `${prefix}-stderr.log`), stderr, { flag: "wx", mode: 0o600 });
  const matched = expected ? exitCode > 0 && !child.signalCode && expectedError(stdout, stderr, expected) : exitCode === 0 && !child.signalCode;
  const record = { argv, cwd: db.dir, startedAt, completedAt, exitCode, signal: child.signalCode, expected, matched,
    stdoutFile: `${prefix}-stdout.log`, stdoutSha256: hash(stdout), stderrFile: `${prefix}-stderr.log`, stderrSha256: hash(stderr) };
  ctx.commands.push(record);
  await appendFile(join(ctx.evidence, "commands.jsonl"), JSON.stringify(record) + "\n", { mode: 0o600 });
  assert.ok(matched, `Unexpected native command exit/cause at ${prefix}; no retry; private logs retained`);
  return { stdout, startedAt, completedAt };
}

function rows(value: unknown): Row[] {
  assert.ok(Array.isArray(value));
  for (const row of value) {
    assert.ok(row !== null && typeof row === "object" && !Array.isArray(row));
    for (const cell of Object.values(row)) {
      assert.ok(cell === null || typeof cell === "string" || typeof cell === "number", "Unexpected fixture cell type");
      if (typeof cell === "number") assert.ok(Number.isFinite(cell) && (!Number.isInteger(cell) || Number.isSafeInteger(cell)), "Lossy integer capture");
    }
  }
  return value as Row[];
}

export async function queries(ctx: Context, db: Target, sql: string): Promise<Row[][]> {
  const parsed: unknown = JSON.parse((await command(ctx, db, { kind: "query", sql })).stdout);
  assert.ok(Array.isArray(parsed));
  return parsed.map((item: unknown) => {
    assert.ok(item !== null && typeof item === "object" && "success" in item && item.success === true && "results" in item);
    return rows(item.results);
  });
}

const SCHEMA_SQL = "SELECT type,name,tbl_name,rootpage,sql FROM sqlite_schema WHERE substr(name,1,4)<>'_cf_' ORDER BY type,name,tbl_name";
function tableSql(schema: Row[], name: string): string {
  return String(schema.find(row => row.type === "table" && row.name === name)!.sql);
}
function select(name: string, columns: string[], schema: Row[]): string {
  const withoutRowid = /\bWITHOUT\s+ROWID\b/i.test(tableSql(schema, name));
  assert.ok(!columns.includes("__native_rowid"), "Reserved evidence column");
  return `SELECT ${withoutRowid ? "" : '_rowid_ AS "__native_rowid",'}${columns.map(quote).join(",")} FROM ${quote(name)} ORDER BY ${withoutRowid ? columns.map(quote).join(",") : "_rowid_"}`;
}

export async function capture(ctx: Context, db: Target): Promise<Capture> {
  const schema = (await queries(ctx, db, SCHEMA_SQL))[0]!;
  const names = schema.filter(row => row.type === "table").map(row => String(row.name));
  const metadata = names.length ? await queries(ctx, db, names.map(name => `PRAGMA table_xinfo(${quote(name)});`).join("\n")) : [];
  assert.equal(metadata.length, names.length);
  const physical = names.length ? await queries(ctx, db, names.map((name, i) => select(name, metadata[i]!.map(row => String(row.name)), schema) + ";").join("\n")) : [];
  assert.equal(physical.length, names.length);
  const result: Capture = { schema, xinfo: {}, data: {}, physical: {} };
  names.forEach((name, i) => {
    result.xinfo[name] = metadata[i]!;
    result.physical[name] = physical[i]!;
    const columns = metadata[i]!.map(row => String(row.name));
    result.data[name] = { columns, rows: physical[i]!.map(row => Object.fromEntries(columns.map(column => [column, row[column]!])) ) };
  });
  return result;
}

export function captureSqlite(database: Database): Capture {
  const schema = rows(database.query(SCHEMA_SQL).all());
  const result: Capture = { schema, xinfo: {}, data: {}, physical: {} };
  for (const table of schema.filter(row => row.type === "table")) {
    const name = String(table.name);
    const metadata = rows(database.query(`PRAGMA table_xinfo(${quote(name)})`).all());
    const columns = metadata.map(row => String(row.name));
    const physical = rows(database.query(select(name, columns, schema)).all());
    result.xinfo[name] = metadata;
    result.physical[name] = physical;
    result.data[name] = { columns, rows: physical.map(row => Object.fromEntries(columns.map(column => [column, row[column]!])) ) };
  }
  return result;
}

export function logical(state: Capture) {
  return { schema: state.schema.map(({ rootpage: _rootpage, ...row }) => ({ ...row,
    // Export may add this clause to quoted CREATE TABLE only. No other SQL text
    // is normalized: indexes, triggers, constraints and autoindex NULLs survive.
    sql: typeof row.sql === "string" ? row.sql.replace(/^CREATE TABLE IF NOT EXISTS /i, "CREATE TABLE ") : row.sql })),
  xinfo: state.xinfo, data: canonical(state.data) };
}

export function equal(actual: Capture, expected: Capture, label: string): void {
  // Avoid AssertionError embedding complete SQL/rows in public stderr.
  assert.ok(digest(logical(actual)) === digest(logical(expected)), `${label}: full logical schema/xinfo/rows mismatch; inspect private snapshots`);
}

export async function save(ctx: Context, label: string, state: Capture): Promise<string> {
  const path = join(ctx.scratch, `${label}.json`);
  await json(path, state);
  return path;
}

export async function file(ctx: Context, db: Target, name: string, sql: string, expected?: string): Promise<void> {
  assert.match(name, /^[a-z0-9-]+$/);
  const path = join(db.dir, `${name}.sql`);
  await writeFile(path, sql, { flag: "wx", mode: 0o600 });
  await command(ctx, db, { kind: "file", path }, expected);
}

export async function healthy(ctx: Context, db: Target): Promise<void> {
  const checks = await queries(ctx, db, "PRAGMA quick_check; PRAGMA foreign_key_check;");
  assert.deepEqual(checks, [[{ quick_check: "ok" }], []]);
}
