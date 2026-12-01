import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertFixture, expected, fixture, totals, type Row, type Snapshot } from "./native-upgrade-fixture";

// Deliberately standalone: importing the legacy drill would run restore/fault work.
const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DUMMY_ID = "00000000-0000-4000-8000-000000000003";
const EXPECTED_MIGRATIONS = ["0001_core.sql", "0002_operations.sql", "0003_reports.sql", "0004_deployment_identity.sql",
  "0005_admin_dialog.sql", "0006_production_identity.sql", "0007_campaign_controls.sql", "0008_silent_command_order.sql",
  "0009_notice_source_revision.sql", "0010_outbound_stop_fence.sql"];
const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const hash = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
const digest = (data: unknown): string => hash(JSON.stringify(data));

interface Target { name: string; dir: string; config: string; persist: string }
interface Migration { name: string; sha256: string; sql: string }
interface ExpectedFailure { kind: "missing-table"; migration: string; table: string }
interface Context {
  scratch: string; evidence: string; bin: string; preload: string;
  env: Record<string, string>; migrations: Migration[];
  tools: { name: string; version: string; entry: string; packagePath: string; packageSha256: string }[];
  commands: Record<string, unknown>[];
}

// This is defense in depth for the JS CLI and inherited CLI subprocesses, not a
// kernel network sandbox for workerd. No config exposes remote bindings.
const NETWORK_GUARD = `
const net = require('node:net');
const dns = require('node:dns');
const allowed = host => host === undefined || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
const check = host => { if (!allowed(host)) throw new Error('Native drill blocked non-loopback network target'); };
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function(...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof first === 'object' && first !== null) { if (!first.path) check(first.host); }
  else if (typeof first === 'number') check(typeof args[1] === 'string' ? args[1] : undefined);
  else if (typeof first !== 'string') throw new Error('Native drill blocked unknown socket target');
  return connect.apply(this, args);
};
const lookup = dns.lookup;
dns.lookup = function(host, ...args) { check(host); return lookup.call(this, host, ...args); };
const lookupPromise = dns.promises.lookup;
dns.promises.lookup = function(host, ...args) { check(host); return lookupPromise.call(this, host, ...args); };
for (const name of ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse']) {
  if (dns[name]) dns[name] = () => { throw new Error('Native drill blocked DNS resolution'); };
  if (dns.promises[name]) dns.promises[name] = () => { throw new Error('Native drill blocked DNS resolution'); };
}
`;

async function json(path: string, data: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
}

async function packageIdentity(name: string, from: string) {
  const entry = createRequire(from).resolve(name);
  let directory = dirname(entry);
  while (directory !== dirname(directory)) {
    const packagePath = join(directory, "package.json");
    if (await Bun.file(packagePath).exists()) {
      const content = await readFile(packagePath, "utf8");
      const pkg: unknown = JSON.parse(content);
      if (typeof pkg === "object" && pkg !== null && "name" in pkg && pkg.name === name) {
        assert.ok("version" in pkg && typeof pkg.version === "string");
        return { name, version: pkg.version, entry, packagePath, packageSha256: hash(content) };
      }
    }
    directory = dirname(directory);
  }
  throw new Error(`Could not identify installed ${name}`);
}

async function context(replayFault: boolean): Promise<Context> {
  const scratch = await mkdtemp("/tmp/opencode/native-upgrade-");
  await chmod(scratch, 0o700);
  const parent = join(PROJECT, "test-results/safe-production-upgrade", replayFault ? "04-replay-fault" : "03-migrations");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const evidence = await mkdtemp(join(parent, "run-"));
  await chmod(evidence, 0o700);
  process.stdout.write(`Native local drill scratch: ${scratch}\nEvidence: ${evidence}\n`);
  // Only PATH is inherited. HOME/config/cache/temp are private; no token, proxy,
  // NODE_OPTIONS, Telegram or Cloudflare variables can enter child processes.
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(scratch, "home"),
    TMPDIR: join(scratch, "tmp"), XDG_CACHE_HOME: join(scratch, "cache"), XDG_CONFIG_HOME: join(scratch, "config"),
    XDG_DATA_HOME: join(scratch, "data"), CI: "true", WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true",
    CLOUDFLARE_API_BASE_URL: "http://127.0.0.1:1", NO_COLOR: "1" };
  for (const key of ["HOME", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]) {
    await mkdir(env[key]!, { recursive: true, mode: 0o700 });
  }
  const preload = join(scratch, "loopback-only.cjs");
  await writeFile(preload, NETWORK_GUARD, { flag: "wx", mode: 0o600 });
  const bin = join(PROJECT, "node_modules/wrangler/bin/wrangler.js");
  assert.ok(isAbsolute(bin));
  await readFile(bin);
  const pkg: unknown = JSON.parse(await readFile(join(PROJECT, "node_modules/wrangler/package.json"), "utf8"));
  assert.ok(typeof pkg === "object" && pkg !== null && "version" in pkg && pkg.version === "4.160.0", "Pinned installed Wrangler required");
  const files = (await readdir(join(PROJECT, "migrations"))).filter(name => name.endsWith(".sql")).sort();
  assert.deepEqual(files, EXPECTED_MIGRATIONS, "Unexpected migration set; review before running");
  const migrations = await Promise.all(files.map(async name => {
    const sql = await readFile(join(PROJECT, "migrations", name), "utf8");
    return { name, sql, sha256: hash(sql) };
  }));
  const miniflare = await packageIdentity("miniflare", bin);
  const workerd = await packageIdentity("workerd", miniflare.entry);
  const testMiniflare = await packageIdentity("miniflare", join(PROJECT, "package.json"));
  const tools = [miniflare, workerd];
  const ctx: Context = { scratch, evidence, env, bin, preload, migrations, tools, commands: [] };
  await json(join(evidence, "identity.json"), { scope: "LOCAL_SYNTHETIC_NATIVE_WRANGLER", scratch, evidence, project: PROJECT,
    executable: process.execPath, executableSha256: hash(await readFile(process.execPath)), runtime: process.versions,
    wranglerVersion: pkg.version, bin, binSha256: hash(await readFile(bin)), tools,
    runtimeTestsOnlyMiniflare: testMiniflare,
    wranglerCliSha256: hash(await readFile(join(PROJECT, "node_modules/wrangler/wrangler-dist/cli.js"))),
    scriptSha256: hash(await readFile(fileURLToPath(import.meta.url))),
    fixtureHelperSha256: hash(await readFile(join(PROJECT, "scripts/native-upgrade-fixture.ts"))),
    guardSha256: hash(NETWORK_GUARD), environment: env, migrations: migrations.map(({ name, sha256 }) => ({ name, sha256 })),
    externalNetwork: "No external operations requested; JS socket/DNS guard; workerd is not kernel-sandboxed",
    mode: replayFault ? "03-04" : "03", replay: replayFault ? "PLANNED" : "NOT_RUN",
    faultInjection: replayFault ? "PLANNED" : "NOT_RUN", restore: "NOT_RUN", productionAccess: false });
  return ctx;
}

async function target(ctx: Context, name: string): Promise<Target> {
  const dir = join(ctx.scratch, name);
  await mkdir(join(dir, "migrations"), { recursive: true, mode: 0o700 });
  const config = join(dir, "wrangler.json");
  const persist = join(dir, "state");
  await mkdir(persist, { mode: 0o700 });
  const contents = { name: `native-${name}`, compatibility_date: "2026-07-01", send_metrics: false,
    d1_databases: [{ binding: "DB", database_name: `native-${name}`, database_id: DUMMY_ID, migrations_dir: join(dir, "migrations") }] };
  await json(config, contents);
  await json(join(ctx.evidence, `${name}-config.json`), contents);
  return { name, dir, config, persist };
}

export function failureCause(stdout: string, stderr: string, expected: ExpectedFailure): boolean {
  const output = `${stdout}\n${stderr}`.replace(/\x1b\[[0-9;]*m/g, "");
  const heading = `Migration ${expected.migration} failed with the following errors:`;
  const causes = [...output.matchAll(/no such table:\s*((?:main\.)?[A-Za-z0-9_]+)/g)].map(match => match[1]);
  const errors = output.split("\n").filter(line => line.includes("[ERROR]"))
    .map(line => line.slice(line.indexOf("[ERROR]") + "[ERROR]".length).trim());
  const allowed = new Set([heading, `no such table: ${expected.table}`, `no such table: ${expected.table}: SQLITE_ERROR`,
    `no such table: main.${expected.table}`, `no such table: main.${expected.table}: SQLITE_ERROR`]);
  return causes.length > 0 && causes.every(cause => cause === expected.table || cause === `main.${expected.table}`)
    && errors.some(error => error.startsWith("no such table:"))
    && errors.every(error => allowed.has(error));
}

async function command(ctx: Context, target: Target, args: string[], expectedFailure?: ExpectedFailure): Promise<string> {
  assert.ok(["execute", "migrations"].includes(args[0] ?? ""));
  assert.ok(!args.some(arg => ["--remote", "--env", "export", "deploy"].includes(arg)));
  if (expectedFailure) {
    assert.deepEqual(args, ["migrations", "apply", "DB"]);
    const index = ctx.migrations.findIndex(migration => migration.name === expectedFailure.migration);
    assert.ok(index >= 6 && index <= 9, "Only predeclared migration faults are allowed");
    assert.ok(expectedFailure.table === `native_drill_injected_failure_${String(index + 1).padStart(4, "0")}`
      || (index === 7 && expectedFailure.table === "campaign_controls"), "Unapproved expected failure");
  }
  for (const path of [target.dir, target.config, target.persist]) assert.ok(isAbsolute(path) && path.startsWith(ctx.scratch + "/"));
  const argv = [process.execPath, "--require", ctx.preload, ctx.bin, "d1", ...args,
    "--local", "--config", target.config, "--cwd", target.dir, "--persist-to", target.persist];
  const index = String(ctx.commands.length + 1).padStart(3, "0");
  const prefix = `${index}-${target.name}-${args[0]}`;
  const startedAt = new Date().toISOString();
  // Preserve the attempted command even if spawning fails before an exit exists.
  await appendFile(join(ctx.evidence, "command-attempts.jsonl"), JSON.stringify({ argv, cwd: target.dir, startedAt,
    expectedFailure: expectedFailure ?? false }) + "\n", { mode: 0o600 });
  const child = Bun.spawn(argv, { cwd: target.dir, env: { ...ctx.env, WRANGLER_LOG_PATH: join(ctx.evidence, `${prefix}-wrangler.log`) },
    stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([child.exited,
    new Response(child.stdout).text(), new Response(child.stderr).text()]);
  await writeFile(join(ctx.evidence, `${prefix}-stdout.log`), stdout, { flag: "wx", mode: 0o600 });
  await writeFile(join(ctx.evidence, `${prefix}-stderr.log`), stderr, { flag: "wx", mode: 0o600 });
  const matched = expectedFailure ? exitCode > 0 && !child.signalCode && failureCause(stdout, stderr, expectedFailure) : exitCode === 0;
  const record = { argv, cwd: target.dir, startedAt, completedAt: new Date().toISOString(), exitCode,
    expectedFailure: expectedFailure ?? false, expectedFailureMatched: expectedFailure ? matched : null,
    signal: child.signalCode, localOnly: true, stdoutFile: `${prefix}-stdout.log`, stdoutSha256: hash(stdout),
    stderrFile: `${prefix}-stderr.log`, stderrSha256: hash(stderr) };
  ctx.commands.push(record);
  await appendFile(join(ctx.evidence, "commands.jsonl"), JSON.stringify(record) + "\n", { mode: 0o600 });
  assert.ok(matched, `Unexpected Wrangler exit/cause; stopped without retry. Inspect ${ctx.evidence}/${prefix}-stderr.log`);
  return stdout;
}

function rows(value: unknown): Row[] {
  assert.ok(Array.isArray(value), "Expected D1 rows");
  for (const row of value) {
    assert.ok(typeof row === "object" && row !== null && !Array.isArray(row), "Expected D1 row object");
    for (const cell of Object.values(row)) assert.ok(cell === null || typeof cell === "string" || typeof cell === "number", "Unexpected D1 cell");
  }
  return value as Row[];
}

async function queries(ctx: Context, target: Target, sql: string): Promise<Row[][]> {
  const parsed: unknown = JSON.parse(await command(ctx, target, ["execute", "DB", "--command", sql, "--json"]));
  assert.ok(Array.isArray(parsed), "Expected Wrangler JSON result array");
  return parsed.map((result: unknown) => {
    assert.ok(typeof result === "object" && result !== null && "results" in result);
    assert.ok("success" in result && result.success === true, "D1 query reported failure");
    return rows(result.results);
  });
}

async function query(ctx: Context, target: Target, sql: string): Promise<Row[]> {
  const result = await queries(ctx, target, sql);
  assert.equal(result.length, 1);
  return result[0]!;
}

async function install(ctx: Context, target: Target, count: number): Promise<void> {
  for (const migration of ctx.migrations.slice(0, count)) {
    const path = join(target.dir, "migrations", migration.name);
    if (await Bun.file(path).exists()) {
      assert.equal(hash(await readFile(path)), migration.sha256);
      continue;
    }
    await writeFile(path, migration.sql, { flag: "wx", mode: 0o600 });
  }
}

async function ledger(ctx: Context, target: Target, count: number, previous: Row[] = []) {
  const observed = await query(ctx, target, `SELECT * FROM ${quote("d1_migrations")} ORDER BY ${quote("id")}`);
  assert.deepEqual(observed.map(row => row.name), ctx.migrations.slice(0, count).map(migration => migration.name));
  assert.deepEqual(observed.slice(0, previous.length), previous, "Existing native migration history changed");
  assert.ok(observed.every((row, index) => row.id === index + 1 && typeof row.applied_at === "string"));
  const applied = [];
  for (const row of observed) {
    const migration = ctx.migrations.find(item => item.name === row.name)!;
    const installedSha256 = hash(await readFile(join(target.dir, "migrations", migration.name)));
    const sourceSha256 = hash(await readFile(join(PROJECT, "migrations", migration.name)));
    assert.equal(installedSha256, migration.sha256);
    assert.equal(sourceSha256, migration.sha256);
    applied.push({ name: row.name, sourceSha256, installedSha256 });
  }
  // Wrangler 4.160.0 stores id/name/applied_at, NOT SQL hashes. These hashes are
  // measured from the installed files joined to observed names, never invented
  // native ledger fields or filename-only claims of successful application.
  return { rows: observed, sha256: digest(observed), nativeLedgerStoresHashes: false, applied };
}

async function capture(ctx: Context, target: Target, includeInternal = false): Promise<Snapshot> {
  const tables = await query(ctx, target, "SELECT name,sql FROM sqlite_schema WHERE type='table' AND name<>'d1_migrations'"
    + (includeInternal ? "" : " AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'") + " ORDER BY name");
  const names = tables.map(row => String(row.name));
  const schemas = await queries(ctx, target, names.map(name => `PRAGMA table_xinfo(${quote(name)});`).join("\n"));
  assert.equal(schemas.length, names.length);
  const columns = schemas.map(schema => schema.map(row => String(row.name)));
  // Keep business rowid order for legacy report UPDATE/audit-trigger projections;
  // internal WITHOUT ROWID tables, if exposed, use their complete column order.
  const values = await queries(ctx, target, names.map((name, i) =>
    `SELECT ${columns[i]!.map(quote).join(",")} FROM ${quote(name)} ORDER BY ${
      /\bWITHOUT\s+ROWID\b/i.test(String(tables[i]!.sql)) ? columns[i]!.map(quote).join(",") : quote("_rowid_")};`).join("\n"));
  assert.equal(values.length, names.length);
  return Object.fromEntries(names.map((name, i) => [name, { columns: columns[i]!, rows: values[i]! }]));
}

function ordered(snapshot: Snapshot): Snapshot {
  return Object.fromEntries(Object.entries(snapshot).sort(([a], [b]) => a.localeCompare(b)));
}

function compare(before: Snapshot, after: Snapshot, migration: number) {
  const projected = ordered(expected(before, migration));
  assert.deepEqual(ordered(after), projected, `Exact expected full-row projection failed at ${migration}`);
  assert.equal(digest(ordered(after)), digest(projected), "Full-row hash comparison failed");
  const oldColumns = Object.fromEntries(Object.entries(before).map(([name, saved]) => [name, {
    columns: saved.columns,
    rows: after[name]!.rows.map(row => Object.fromEntries(saved.columns.map(column => [column, row[column]!]))),
  }]));
  const expectedOld = Object.fromEntries(Object.entries(before).map(([name, saved]) => [name, {
    columns: saved.columns,
    rows: projected[name]!.rows.map(row => Object.fromEntries(saved.columns.map(column => [column, row[column]!]))),
  }]));
  assert.deepEqual(oldColumns, expectedOld, "Old-column projection mismatch");
  assert.equal(digest(oldColumns), digest(expectedOld), "Old-column hash comparison failed");
  return { beforeSha256: digest(ordered(before)), afterSha256: digest(ordered(after)), expectedSha256: digest(projected),
    actualOldColumnProjectionSha256: digest(oldColumns), expectedOldColumnProjectionSha256: digest(expectedOld),
    tables: Object.fromEntries(Object.entries(after).map(([name, table]) => [name, { count: table.rows.length, sha256: digest(table) }])) };
}

async function amounts(ctx: Context, target: Target, snapshot: Snapshot): Promise<Row[]> {
  const observed = await query(ctx, target, "SELECT campaign_id,CAST(COALESCE(SUM(effective_amount),0) AS TEXT) AS total FROM contributions GROUP BY campaign_id ORDER BY campaign_id");
  assert.deepEqual(observed, totals(snapshot));
  return observed;
}

async function defaults(ctx: Context, target: Target, count: number): Promise<void> {
  if (count < 7) return;
  for (const name of ["notices", "daily_reports"]) {
    const schema = await query(ctx, target, `PRAGMA table_xinfo(${quote(name)})`);
    const hold = schema.find(row => row.name === "publication_hold");
    assert.ok(hold && hold.notnull === 1 && String(hold.dflt_value) === "0", "publication_hold default");
    if (count >= 9 && name === "notices") {
      const source = schema.find(row => row.name === "source_event_key");
      assert.ok(source && source.notnull === 0 && source.dflt_value === null, "source_event_key nullable default");
    }
  }
}

async function health(ctx: Context, target: Target) {
  const quickCheck = await query(ctx, target, "PRAGMA quick_check");
  const foreignKeyCheck = await query(ctx, target, "PRAGMA foreign_key_check");
  assert.deepEqual(quickCheck, [{ quick_check: "ok" }]);
  assert.deepEqual(foreignKeyCheck, []);
  return { quickCheck, foreignKeyCheck };
}

async function fresh(ctx: Context) {
  const db = await target(ctx, "fresh");
  await install(ctx, db, 10);
  await command(ctx, db, ["migrations", "apply", "DB"]);
  const history = await ledger(ctx, db, 10);
  const snapshot = await capture(ctx, db);
  assert.ok(snapshot.campaign_outbound_control && snapshot.automatic_intake_boundaries);
  for (const [name, table] of Object.entries(snapshot)) assert.deepEqual(table.rows, [], `Fresh ${name} is not empty`);
  await defaults(ctx, db, 10);
  await json(join(ctx.evidence, "fresh-snapshot.json"), snapshot);
  return { ledger: history, snapshotSha256: digest(ordered(snapshot)), schema: Object.fromEntries(Object.entries(snapshot).map(([name, table]) => [name, table.columns])),
    ...await health(ctx, db) };
}

async function seeded(ctx: Context, name: string) {
  const db = await target(ctx, name);
  await install(ctx, db, 6);
  await command(ctx, db, ["migrations", "apply", "DB"]);
  const history = await ledger(ctx, db, 6);
  const sql = fixture();
  const path = join(db.dir, "synthetic-fixture.sql");
  await writeFile(path, sql, { flag: "wx", mode: 0o600 });
  await command(ctx, db, ["execute", "DB", "--file", path]);
  const snapshot = await capture(ctx, db);
  assertFixture(snapshot);
  return { db, history, snapshot, fixtureSha256: hash(sql) };
}

async function schema(ctx: Context, db: Target): Promise<Row[]> {
  // Include autoindexes, triggers, views and internal objects, including NULL SQL.
  return query(ctx, db, "SELECT type,name,tbl_name,rootpage,sql FROM sqlite_schema ORDER BY type,name,tbl_name");
}

async function populated(ctx: Context, schemas?: Map<number, Row[]>) {
  const seededTarget = await seeded(ctx, "populated");
  const { db } = seededTarget;
  let { history, snapshot } = seededTarget;
  if (schemas) schemas.set(6, await schema(ctx, db));
  await json(join(ctx.evidence, "populated-0006-snapshot.json"), snapshot);
  const original = snapshot;
  const initial = { ledger: history, snapshotSha256: digest(ordered(snapshot)), totals: await amounts(ctx, db, snapshot), fixtureSha256: seededTarget.fixtureSha256 };
  const transitions = [];
  for (const migration of [7, 8, 9, 10]) {
    await install(ctx, db, migration);
    await command(ctx, db, ["migrations", "apply", "DB"]);
    history = await ledger(ctx, db, migration, history.rows);
    if (schemas) schemas.set(migration, await schema(ctx, db));
    const after = await capture(ctx, db);
    const comparison = compare(snapshot, after, migration);
    assertFixture(after);
    await defaults(ctx, db, migration);
    assert.deepEqual(after.automatic_intake_boundaries!.rows, []);
    const sums = await amounts(ctx, db, after);
    await json(join(ctx.evidence, `populated-${String(migration).padStart(4, "0")}-snapshot.json`), after);
    const transition = { migration: ctx.migrations[migration - 1]!.name, ledger: history, ...comparison, totals: sums };
    await json(join(ctx.evidence, `transition-${migration}.json`), transition);
    transitions.push(transition);
    snapshot = after;
  }
  preserved(original, snapshot);
  return { initial, transitions, finalSchema: Object.fromEntries(Object.entries(snapshot).map(([name, table]) => [name, table.columns])),
    ...await health(ctx, db) };
}

function preserved(original: Snapshot, snapshot: Snapshot): void {
  for (const name of ["campaigns", "chat_aliases", "contributions", "event_log", "admin_adjustments"]) {
    assert.deepEqual(snapshot[name], original[name], `Immutable ${name} changed`);
  }
  for (const [name, state] of [["daily_reports", "status"], ["notices", "state"]]) {
    const saved = original[name!]!;
    const columns = saved.columns;
    assert.deepEqual(snapshot[name!]!.rows.filter(row => row[state!] === "SENT").map(row => Object.fromEntries(columns.map(column => [column, row[column]!]))),
      saved.rows.filter(row => row[state!] === "SENT"), `Historical SENT ${name} changed`);
  }
}

const business = (data: Snapshot): Snapshot => Object.fromEntries(Object.entries(data)
  .filter(([name]) => !name.startsWith("sqlite_") && !name.startsWith("_cf_")));
// Physical root pages must be exact within one target's rollback/replay, but are
// not a schema-definition contract between independently created databases.
const schemaDefinition = (rows: Row[]): Row[] => rows.map(({ rootpage: _rootpage, ...definition }) => definition);

async function phase(ctx: Context, db: Target, label: string, count: number, previous: Row[] = []) {
  const history = await ledger(ctx, db, count, previous);
  const data = ordered(await capture(ctx, db, true));
  const completeSchema = await schema(ctx, db);
  const files = await Promise.all((await readdir(join(db.dir, "migrations"))).sort().map(async name => {
    const source = ctx.migrations.find(migration => migration.name === name);
    assert.ok(source, `Unknown temporary migration ${name}`);
    const sourceSha256 = hash(await readFile(join(PROJECT, "migrations", name)));
    assert.equal(sourceSha256, source.sha256, "Canonical migration changed");
    return { name, sourceSha256, installedSha256: hash(await readFile(join(db.dir, "migrations", name))) };
  }));
  const state = { schema: completeSchema, data, ledger: history.rows };
  const hashes = { schemaSha256: digest(completeSchema), dataSha256: digest(data), ledgerSha256: history.sha256,
    stateSha256: digest(state), filesSha256: digest(files) };
  const artifact = `${db.name}-${label}.json`;
  await json(join(ctx.evidence, artifact), { ...state, files, hashes, commandsThrough: ctx.commands.length });
  return { ...state, files, hashes, artifact };
}

type Phase = Awaited<ReturnType<typeof phase>>;

function unchanged(before: Phase, after: Phase): void {
  assert.deepEqual(after.schema, before.schema, "Full sqlite_schema changed on rollback/replay");
  assert.deepEqual(after.data, before.data, "Table data (including internal sequences) changed on rollback/replay");
  assert.deepEqual(after.ledger, before.ledger, "Native migration ledger changed on rollback/replay");
  assert.equal(after.hashes.stateSha256, before.hashes.stateSha256);
}

async function injected(ctx: Context, db: Target, number: number) {
  const migration = ctx.migrations[number - 1]!;
  const table = `native_drill_injected_failure_${String(number).padStart(4, "0")}`;
  const sql = `${migration.sql}\nSELECT * FROM ${table};\n`;
  const path = join(db.dir, "migrations", migration.name);
  assert.ok(!(await Bun.file(path).exists()), "Fault must be installed only as a new pending temporary file");
  await writeFile(path, sql, { flag: "wx", mode: 0o600 });
  const faultSha256 = hash(await readFile(path));
  assert.equal(faultSha256, hash(sql));
  const plan = { number, path, pristineSha256: migration.sha256, faultSha256,
    expectedFailure: { kind: "missing-table", migration: migration.name, table } satisfies ExpectedFailure,
    plannedRecovery: "After exact cause and rollback assertions pass, replace only this temporary file with pristine SQL and apply" };
  await json(join(ctx.evidence, `${db.name}-fault-${number}-plan.json`), plan);
  await writeFile(join(ctx.evidence, `${db.name}-fault-${number}.sql`), sql, { flag: "wx", mode: 0o600 });
  return plan;
}

async function pristine(ctx: Context, plan: Awaited<ReturnType<typeof injected>>): Promise<void> {
  assert.ok(plan.path.startsWith(ctx.scratch + "/"), "Never replace canonical SQL");
  assert.equal(hash(await readFile(plan.path)), plan.faultSha256, "Temporary fault file changed unexpectedly");
  const migration = ctx.migrations[plan.number - 1]!;
  assert.equal(hash(await readFile(join(PROJECT, "migrations", migration.name))), plan.pristineSha256);
  await writeFile(plan.path, migration.sql, { flag: "w", mode: 0o600 });
  assert.equal(hash(await readFile(plan.path)), plan.pristineSha256);
}

async function verified(ctx: Context, db: Target, before: Phase, after: Phase, number: number, schemas: Map<number, Row[]>) {
  const comparison = compare(business(before.data), business(after.data), number);
  assert.ok(schemas.has(number), "Missing successful03 schema reference");
  assert.deepEqual(schemaDefinition(after.schema), schemaDefinition(schemas.get(number)!), "Schema differs from successful03");
  assertFixture(business(after.data));
  await defaults(ctx, db, number);
  return { ...comparison, totals: await amounts(ctx, db, business(after.data)) };
}

async function replay(ctx: Context, db: Target, previous: Row[]) {
  const before = await phase(ctx, db, "replay-before", 10, previous);
  await command(ctx, db, ["migrations", "apply", "DB"]);
  const after = await phase(ctx, db, "replay-after", 10, before.ledger);
  unchanged(before, after);
  assert.deepEqual(after.files, before.files, "Replay changed migration files");
  return { result: "PASS", before: before.artifact, after: after.artifact, hashes: after.hashes };
}

async function faults(ctx: Context, schemas: Map<number, Row[]>) {
  const { db, history, snapshot: original } = await seeded(ctx, "faults");
  let before = await phase(ctx, db, "initial-0006", 6, history.rows);
  const transitions = [];
  const stages = new Map<number, Phase>([[6, before]]);
  for (const number of [7, 8, 9, 10]) {
    const plan = await injected(ctx, db, number);
    const preFault = await phase(ctx, db, `before-fault-${number}`, number - 1, before.ledger);
    unchanged(before, preFault);
    await command(ctx, db, ["migrations", "apply", "DB"], plan.expectedFailure);
    const failed = await phase(ctx, db, `fault-${number}`, number - 1, before.ledger);
    unchanged(preFault, failed);
    // This replacement is a predeclared negative-test phase, never error recovery.
    await pristine(ctx, plan);
    const retryBefore = await phase(ctx, db, `pristine-before-${number}`, number - 1, failed.ledger);
    unchanged(failed, retryBefore);
    await command(ctx, db, ["migrations", "apply", "DB"]);
    const after = await phase(ctx, db, `after-${number}`, number, before.ledger);
    const comparison = await verified(ctx, db, before, after, number, schemas);
    transitions.push({ plan, before: preFault.artifact, fault: failed.artifact, pristineBefore: retryBefore.artifact,
      after: after.artifact, rollback: "PASS", ...comparison });
    stages.set(number, after);
    before = after;
  }
  preserved(original, business(before.data));
  const repeated = await replay(ctx, db, before.ledger);
  return { result: "PASS", transitions, replay: repeated, stages, ...await health(ctx, db) };
}

async function batch(ctx: Context, stages: Map<number, Phase>, schemas: Map<number, Row[]>) {
  const { db, history } = await seeded(ctx, "batch");
  const before = await phase(ctx, db, "before-0006", 6, history.rows);
  await install(ctx, db, 7);
  const plan = await injected(ctx, db, 8);
  const preFault = await phase(ctx, db, "before-fault-0008", 6, before.ledger);
  unchanged(before, preFault);
  await command(ctx, db, ["migrations", "apply", "DB"], plan.expectedFailure);
  const failed = await phase(ctx, db, "fault-0008-prior-0007-committed", 7, before.ledger);
  const reference = stages.get(7)!;
  assert.deepEqual(schemaDefinition(failed.schema), schemaDefinition(reference.schema));
  assert.deepEqual(failed.data, reference.data, "Batch must retain exactly successful0007 data, not partial0008");
  const comparison = await verified(ctx, db, before, failed, 7, schemas);
  assert.equal(failed.ledger.length, 7);
  await pristine(ctx, plan);
  const retryBefore = await phase(ctx, db, "pristine-before-0008", 7, failed.ledger);
  unchanged(failed, retryBefore);
  await command(ctx, db, ["migrations", "apply", "DB"]);
  const after = await phase(ctx, db, "after-0008", 8, failed.ledger);
  const recovery = await verified(ctx, db, failed, after, 8, schemas);
  return { result: "PASS", priorSuccessfulMigrationRemains: true, wholeBatchAtomic: false, plan,
    before: before.artifact, preFault: preFault.artifact, fault: failed.artifact, pristineBefore: retryBefore.artifact, after: after.artifact,
    comparison, recovery, ...await health(ctx, db) };
}

async function outOfOrder(ctx: Context) {
  const { db, history } = await seeded(ctx, "out-of-order");
  const before = await phase(ctx, db, "before-0006", 6, history.rows);
  const migration = ctx.migrations[7]!;
  await writeFile(join(db.dir, "migrations", migration.name), migration.sql, { flag: "wx", mode: 0o600 });
  assert.ok(!(await Bun.file(join(db.dir, "migrations", ctx.migrations[6]!.name)).exists()));
  const expectedFailure: ExpectedFailure = { kind: "missing-table", migration: migration.name, table: "campaign_controls" };
  await json(join(ctx.evidence, "out-of-order-plan.json"), { expectedFailure, pending: [migration.name], recovery: "NONE" });
  const preFault = await phase(ctx, db, "before-fault-0008", 6, before.ledger);
  unchanged(before, preFault);
  await command(ctx, db, ["migrations", "apply", "DB"], expectedFailure);
  const failed = await phase(ctx, db, "fault-0008", 6, before.ledger);
  unchanged(preFault, failed);
  return { result: "PASS", expectedFailure, before: preFault.artifact, fault: failed.artifact, ...await health(ctx, db) };
}

async function artifacts(ctx: Context) {
  const names = (await readdir(ctx.evidence)).sort();
  return Promise.all(names.map(async name => ({ name, sha256: hash(await readFile(join(ctx.evidence, name))) })));
}

export async function run(): Promise<void> {
  let ctx: Context | undefined;
  try {
    const args = process.argv.slice(2);
    const replayFault = args.length === 1 && args[0] === "--replay-fault";
    assert.ok(args.length === 0 || replayFault, "Usage: bun scripts/native-upgrade-drill.ts [--replay-fault]");
    ctx = await context(replayFault);
    const freshResult = await fresh(ctx);
    const schemas = replayFault ? new Map<number, Row[]>() : undefined;
    const populatedResult = await populated(ctx, schemas);
    assert.deepEqual(freshResult.schema, populatedResult.finalSchema, "Fresh and upgraded final schemas differ");
    let replayFaultResult: Record<string, unknown> | undefined;
    if (schemas) {
      const { stages, ...faultResult } = await faults(ctx, schemas);
      const batchResult = await batch(ctx, stages, schemas);
      const outOfOrderResult = await outOfOrder(ctx);
      replayFaultResult = { faults: faultResult, batch: batchResult, outOfOrder: outOfOrderResult };
    }
    for (const migration of ctx.migrations) assert.equal(hash(await readFile(join(PROJECT, "migrations", migration.name))), migration.sha256);
    await json(join(ctx.evidence, "receipt.json"), { result: "PASS", scope: "LOCAL_SYNTHETIC_NATIVE_WRANGLER", localOnly: true,
      scratch: ctx.scratch, evidence: ctx.evidence, wranglerVersion: "4.160.0", tools: ctx.tools,
      mode: replayFault ? "03-04" : "03", fresh: freshResult, populated: populatedResult, replayFault: replayFaultResult,
      commandsSha256: hash(await readFile(join(ctx.evidence, "commands.jsonl"))), commands: ctx.commands,
      artifactHashes: await artifacts(ctx), nativeLedgerStoresHashes: false,
      restore: "NOT_RUN", replay: replayFault ? "PASS" : "NOT_RUN", faultInjection: replayFault ? "PASS" : "NOT_RUN", productionAccess: false,
      networkIsolation: "JS loopback guard and explicit local config; not a kernel sandbox", completedAt: new Date().toISOString() });
    process.stdout.write(`PASS: native 0001–0010 and populated 0006→0007→0008→0009→0010${replayFault ? "; replay/fault04 PASS" : ""}; receipt: ${ctx.evidence}/receipt.json\n`);
  } catch (error) {
    if (ctx) {
      await json(join(ctx.evidence, "failure.json"), { result: "FAIL", error: error instanceof Error ? error.message : String(error),
        scratch: ctx.scratch, evidence: ctx.evidence, commands: ctx.commands, unexpectedFailureRetried: false });
    }
    process.stderr.write(`Native local drill stopped without retry: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

if (import.meta.main) await run();
