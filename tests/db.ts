import { initialize } from "../src/config";
import { Database } from "bun:sqlite";
import { Glob } from "bun";
import type { Config } from "../src/types";
import { setSilence } from "../src/controls";

const rawStatementKey = Symbol.for("sangha-mantra-bot.test.raw-d1-statement");
const trackedStatementSql = new WeakMap<object, string>();

/** Gate one D1 statement or the batch which contains it, with a deterministic barrier. */
export function gateD1At(db: D1Database, pattern: string, afterExecution: boolean, action: () => Promise<unknown>): D1Database {
  let used = false;
  const wrap = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(statement, { get(target, property) {
      if (property === "bind") return (...values: unknown[]) => wrap(target.bind(...values as never[]), sql);
      if (property === "first" || property === "all" || property === "run") return async (...args: unknown[]) => {
        const execute = Reflect.get(target, property) as (...values: unknown[]) => Promise<unknown>;
        if (used || !sql.includes(pattern)) return execute.apply(target, args);
        used = true;
        if (!afterExecution) { await action(); return execute.apply(target, args); }
        const result = await execute.apply(target, args);
        await action();
        return result;
      };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    trackedStatementSql.set(proxy, sql);
    return proxy;
  };
  return new Proxy(db, { get(target, property) {
    if (property === "prepare") return (sql: string) => wrap(target.prepare(sql), sql);
    if (property === "batch") return async (statements: D1PreparedStatement[]) => {
      const hit = !used && statements.some(statement => trackedStatementSql.get(statement)?.includes(pattern));
      if (!hit) return target.batch(statements);
      used = true;
      if (!afterExecution) await action();
      const result = await target.batch(statements);
      if (afterExecution) await action();
      return result;
    };
    const value = Reflect.get(target, property);
    return typeof value === "function" ? value.bind(target) : value;
  } });
}

/** Synthetic command source for older fixtures that use millisecond clocks. */
export function setTestSilence(db: D1Database, config: Config, on: boolean, actor: number, key: string, now: number) {
  return setSilence(db, config, on, actor, key, now, { sentAt: now, chatId: actor, messageId: 1 });
}

export const testConfig: Config = {
  campaignId: "test", timezone: "Europe/Moscow", startDay: "2026-11-01", reportTime: "00:05",
  goal: 1_000_000, maxAmount: 1_000_000, allowedChatIds: [-1001,-1002], adminIds: [42], reportChatId: -1001,
};

/** Small SQLite adapter for fast SQL invariants. Actual Worker/D1 is checked with Miniflare separately. */
export async function createTestDb(throughMigration?: string, includeOutboundFence = true): Promise<D1Database> {
  const sqlite = new Database(":memory:");
  sqlite.exec("PRAGMA foreign_keys=ON");
  const files = Array.from(new Glob("*.sql").scanSync("migrations")).sort();
  for (const file of files) {
    if (!throughMigration || file <= throughMigration || (includeOutboundFence && file === "0010_outbound_stop_fence.sql")) {
      sqlite.exec(await Bun.file(`migrations/${file}`).text());
    }
  }
  const executions = new WeakMap<D1PreparedStatement, () => unknown>();
  const prepare = (sql: string, values: unknown[] = []): D1PreparedStatement => {
    const execute = () => ({success:true,results:sqlite.query(sql).all(...values as never[]),meta:{changes:(sqlite.query("SELECT changes() n").get() as {n:number}).n}});
    const statement = {
    bind: (...args: unknown[]) => prepare(sql,args),
    first: async (column?: string) => {
      const row = sqlite.query(sql).get(...values as never[]) as Record<string,unknown> | null;
      return column ? row?.[column] ?? null : row;
    },
    all: async () => execute(),
    run: async () => {
      const result = sqlite.query(sql).run(...values as never[]);
      return {success:true,results:[],meta:{changes:result.changes,last_row_id:Number(result.lastInsertRowid)}};
    },
    raw: async () => sqlite.query(sql).values(...values as never[]),
    } as unknown as D1PreparedStatement;
    Object.defineProperty(statement, rawStatementKey, { value: statement });
    executions.set(statement, execute);
    return statement;
  };
  return {
    prepare,
    batch: async (statements: D1PreparedStatement[]) => {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = [];
        for (const statement of statements) {
          let raw: object = statement;
          for (let depth = 0; depth < 8 && !executions.has(raw as D1PreparedStatement); depth++) {
            const inner = Reflect.get(raw, rawStatementKey) as object | undefined;
            if (!inner || inner === raw) break;
            raw = inner;
          }
          const execute = executions.get(raw as D1PreparedStatement);
          if (!execute) throw new Error("Synthetic D1 batch received an unknown statement");
          results.push(execute());
        }
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
    exec: async (sql: string) => { sqlite.exec(sql); return {count:1,duration:0}; },
  } as unknown as D1Database;
}

/** Synthetic identities only; remote enrollment is a separate operator-reviewed operation. */
export async function seedIdentity(db: D1Database) {
  await db.prepare(`INSERT INTO deployment_identity VALUES(1,'test',?,'test',123456,'-1002,-1001',-1001)`)
    .bind("11111111-1111-1111-1111-111111111111").run();
}

/** Explicit synthetic enrollment, never used by production initialization. */
export async function initializeTestDb(db: D1Database, config: Config) {
  await initialize(db,config);
  for(const chat of config.allowedChatIds) await db.prepare(`INSERT INTO automatic_intake_boundaries
    (campaign_id,chat_id,first_message_id,reason,approved_by,created_at) VALUES(?,?,1,'Synthetic fixture boundary',42,1)
    ON CONFLICT(campaign_id,chat_id) DO NOTHING`).bind(config.campaignId,chat).run();
}
