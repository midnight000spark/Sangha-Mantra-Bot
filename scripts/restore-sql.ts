import { Database } from "bun:sqlite";

interface SchemaObject { type: string; name: string; tbl_name: string; sql: string | null }
interface Column { name: string; hidden: number }

function identifier(value: string): string {
  if (value.includes("\0")) throw new Error("Unsupported NUL in schema identifier");
  return `"${value.replaceAll('"', '""')}"`;
}

function schema(database: Database): SchemaObject[] {
  const objects = database.query("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all() as SchemaObject[];
  for (const object of objects) {
    if (object.name === "sqlite_sequence" || (object.type === "index" && object.sql === null)) continue;
    if (!object.sql || !["table", "index", "view", "trigger"].includes(object.type)
      || object.name.startsWith("sqlite_") || object.name.startsWith("_cf_")
      || /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(object.sql)) {
      throw new Error("Unsupported schema object in recovered SQL export");
    }
  }
  return objects;
}

// Encode inside SQLite: no INTEGER passes through a lossy JavaScript number.
// Hex also preserves NUL/invalid UTF-8 TEXT bytes, which quote()/JS strings can lose.
function literal(column: string): string {
  const value = identifier(column);
  return `CASE typeof(${value})
    WHEN 'null' THEN 'NULL'
    WHEN 'integer' THEN CAST(${value} AS TEXT)
    WHEN 'real' THEN printf('%!.26g',${value})
    WHEN 'blob' THEN 'X''' || hex(${value}) || ''''
    WHEN 'text' THEN 'CAST(X''' || hex(CAST(${value} AS BLOB)) || ''' AS TEXT)'
    END`;
}

function inserts(database: Database, table: SchemaObject): string[] {
  const columns = database.query(`PRAGMA table_xinfo(${identifier(table.name)})`).all() as Column[];
  if (columns.some(column => column.hidden === 1)) throw new Error("Unsupported hidden table columns");
  const names = columns.filter(column => column.hidden === 0).map(column => column.name);
  // Preserve implicit rowids too, including holes. WITHOUT ROWID tables have only their declared key.
  if (!/\bWITHOUT\s+ROWID\s*(?:,\s*STRICT\s*)?\s*$/i.test(table.sql ?? "")) {
    const rowid = ["rowid", "_rowid_", "oid"].find(name => !columns.some(column => column.name.toLowerCase() === name));
    if (!rowid) throw new Error("Unsupported table with all implicit rowid names shadowed");
    names.unshift(rowid);
  }
  const projection = names.map((name, index) => `${literal(name)} AS c${index}`).join(",");
  const rows = database.query(`SELECT ${projection} FROM ${identifier(table.name)}`).all() as Record<string, string>[];
  return rows.map(row => {
    const values = names.map((_, index) => row[`c${index}`]);
    if (values.some(value => typeof value !== "string" || /^(?:Inf|-Inf|NaN)$/i.test(value))) {
      throw new Error("Unsupported value in recovered SQL export");
    }
    return `INSERT INTO ${identifier(table.name)}(${names.map(identifier).join(",")}) VALUES(${values.join(",")});`;
  });
}

function orderedTables(database: Database, tables: SchemaObject[]): { tables: SchemaObject[]; deferred: boolean } {
  const dependencies = new Map(tables.map(table => [table.name,
    (database.query(`PRAGMA foreign_key_list(${identifier(table.name)})`).all() as { table: string }[]).map(key => key.table),
  ]));
  const ordered: SchemaObject[] = [];
  const remaining = [...tables];
  while (remaining.length) {
    const index = remaining.findIndex(table => dependencies.get(table.name)!.every(parent => ordered.some(done => done.name === parent)));
    if (index === -1) return { tables: [...ordered, ...remaining], deferred: true };
    ordered.push(...remaining.splice(index, 1));
  }
  return { tables: ordered, deferred: false };
}

function snapshot(database: Database): string {
  const objects = schema(database);
  const rows = objects.filter(object => object.type === "table").map(table => ({
    name: table.name, rows: inserts(database, table).sort(),
  }));
  return JSON.stringify({ objects, rows });
}

/** Final quarantined state, not original SQL followed by recovery DML. */
export function serializeRestore(database: Database): string {
  const objects = schema(database);
  const tables = objects.filter(object => object.type === "table" && object.name !== "sqlite_sequence");
  const ordered = orderedTables(database, tables);
  const sequence = objects.find(object => object.name === "sqlite_sequence");
  const definition = (object: SchemaObject) => `${object.sql};`;
  const sql = [
    "-- FINAL QUARANTINED SNAPSHOT: fresh destination only; never merge into a live database.",
    "-- Import ALL statements in ONE D1 batch or Wrangler local execute --file invocation.",
    "-- A loop of separate run() calls is NOT atomic. Trigger BEGIN/END are not transactions.",
    ...(ordered.deferred ? ["PRAGMA defer_foreign_keys=ON;"] : []),
    ...ordered.tables.map(definition),
    // Unique parent indexes must exist before foreign-key checked child inserts.
    ...objects.filter(object => object.type === "index" && object.sql !== null).map(definition),
    ...ordered.tables.flatMap(table => inserts(database, table)),
    ...(sequence ? ["DELETE FROM sqlite_sequence;", ...inserts(database, sequence)] : []),
    ...objects.filter(object => object.type === "view").map(definition),
    // Historical inserts must not execute current audit/admission guards.
    ...objects.filter(object => object.type === "trigger").map(definition),
    "",
  ].join("\n");

  const check = new Database(":memory:");
  try {
    check.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;");
    check.exec(sql);
    if (check.query("PRAGMA foreign_key_check").all().length) throw new Error("Recovered SQL foreign key check failed");
    check.exec("COMMIT;");
    const integrity = check.query("PRAGMA integrity_check").all() as { integrity_check: string }[];
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok" || snapshot(check) !== snapshot(database)) {
      throw new Error("Recovered SQL schema/data roundtrip mismatch");
    }
  } finally {
    if (check.inTransaction) check.exec("ROLLBACK;");
    check.close();
  }
  return sql;
}
