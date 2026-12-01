import { expect, spyOn, test } from "bun:test";
import { getConfig, initialize } from "../src/config";
import { localDay } from "../src/time";
import type { Env } from "../src/types";
import { createTestDb, testConfig } from "./db";

// Public dummy local identity only; no real TEST secrets/configuration.
const env = {
  DEPLOYMENT_ENV:"test", EXPECTED_D1_ID:"11111111-1111-1111-1111-111111111111", EXPECTED_BOT_ID:"123456",
  BOT_TOKEN:"123456:local-token", WEBHOOK_SECRET:"local-secret-123456", ADMIN_IDS:"42", CAMPAIGN_ID:"local",
  TIMEZONE:"Pacific/Chatham", CAMPAIGN_START:"2026-11-12", REPORT_TIME:"00:05", GOAL:"1000000", MAX_AMOUNT:"1000000",
  ALLOWED_CHAT_IDS:"-1001", REPORT_CHAT_ID:"-1001",
} as Env;

// Verified public metadata with a fake local token; never contact Telegram.
const productionEnv: Env = {
  ...env, DEPLOYMENT_ENV: "production", CAMPAIGN_ID: "sangha-production",
  EXPECTED_D1_ID: "10101010-59f2-476d-83f7-1e2e86c19a3e", EXPECTED_BOT_ID: "1010101010",
  BOT_TOKEN: "1010101010:local-token", ALLOWED_CHAT_IDS: "-1001010101010", REPORT_CHAT_ID: "-1001010101010",
};

const productionMarker = {
  databaseId: productionEnv.EXPECTED_D1_ID, campaignId: productionEnv.CAMPAIGN_ID,
  botId: Number(productionEnv.EXPECTED_BOT_ID), sourceChatIds: productionEnv.ALLOWED_CHAT_IDS,
  reportChatId: Number(productionEnv.REPORT_CHAT_ID),
};

async function seedProductionMarker(db: D1Database, overrides: Partial<typeof productionMarker> = {}) {
  const marker = { ...productionMarker, ...overrides };
  await db.prepare(`INSERT INTO production_deployment_identity
    (singleton,environment,database_id,campaign_id,bot_id,source_chat_ids,report_chat_id)
    VALUES(1,'production',?,?,?,?,?)`)
    .bind(marker.databaseId, marker.campaignId, marker.botId, marker.sourceChatIds, marker.reportChatId).run();
}

async function bootstrapSnapshot(db: D1Database) {
  return {
    campaigns: (await db.prepare("SELECT * FROM campaigns ORDER BY id").all()).results,
    aliases: (await db.prepare("SELECT * FROM chat_aliases ORDER BY chat_id").all()).results,
    controls: (await db.prepare("SELECT * FROM campaign_outbound_control ORDER BY campaign_id").all()).results,
    events: (await db.prepare("SELECT * FROM campaign_outbound_events ORDER BY event_id").all()).results,
    marker: (await db.prepare("SELECT * FROM production_deployment_identity").all()).results,
    changes: await db.prepare("SELECT total_changes() AS count").first<{ count: number }>(),
  };
}

async function expectIsolationRejection(candidate: Env, error: string) {
  const db = await createTestDb();
  await initialize(db, testConfig);
  const before = await bootstrapSnapshot(db);
  const bootstrap = async () => initialize(db, getConfig(candidate));
  await expect(bootstrap()).rejects.toThrow(error);
  expect(await bootstrapSnapshot(db)).toEqual(before);
}

test("repeated config and calendar calls allocate one shared formatter per timezone", () => {
  const formatter = spyOn(Intl,"DateTimeFormat");
  try {
    expect(getConfig(env).timezone).toBe("Pacific/Chatham");
    expect(getConfig({...env,GOAL:"2000"}).goal).toBe(2000);
    expect(localDay(Date.parse("2026-11-11T11:00:00Z")/1000,env.TIMEZONE)).toBe("2026-11-12");
    expect(formatter).toHaveBeenCalledTimes(1);
    expect(getConfig({...env,TIMEZONE:"UTC"}).timezone).toBe("UTC");
    expect(localDay(Date.parse("2026-11-11T11:00:00Z")/1000,"UTC")).toBe("2026-11-11");
    // A warmed valid timezone must never bypass validation of a changed config.
    expect(() => getConfig({...env,TIMEZONE:"Invalid/Timezone"})).toThrow();
    expect(() => getConfig({...env,TIMEZONE:"Invalid/Timezone"})).toThrow();
    expect(() => getConfig({...env,DEPLOYMENT_ENV:"production"})).toThrow("production isolation");
    expect(() => getConfig({...env,BOT_TOKEN:"654321:wrong-bot"})).toThrow("TEST resource identity");
    expect(() => getConfig({...env,WEBHOOK_SECRET:"short"})).toThrow("webhook secret");
  } finally { formatter.mockRestore(); }
});

test("production requires its own explicitly provisioned database marker", async () => {
  const db = await createTestDb();
  await initialize(db, testConfig);
  // Even a matching tuple in the TEST table cannot authorize production bootstrap.
  await db.prepare("INSERT INTO deployment_identity VALUES(1,'test',?,?,?,?,?)")
    .bind(productionMarker.databaseId, productionMarker.campaignId, productionMarker.botId,
      productionMarker.sourceChatIds, productionMarker.reportChatId).run();
  const production = getConfig(productionEnv);
  expect(production.campaignId).toBe("sangha-production");
  expect(production.deployment).toEqual({
    environment: "production", databaseId: productionMarker.databaseId, botId: productionMarker.botId,
    sourceChatIds: productionMarker.sourceChatIds, reportChatId: productionMarker.reportChatId,
  });
  const before = await bootstrapSnapshot(db);
  await expect(initialize(db, production)).rejects.toThrow("identity");
  expect(await bootstrapSnapshot(db)).toEqual(before);
  await seedProductionMarker(db);
  await initialize(db, production);
  expect(await db.prepare("SELECT id,report_chat_id FROM campaigns WHERE id=?")
    .bind(production.campaignId).first()).toEqual({ id: "sangha-production", report_chat_id: -1001010101010 });
  expect(await db.prepare("SELECT campaign_id FROM chat_aliases WHERE chat_id=?")
    .bind(production.reportChatId).first()).toEqual({ campaign_id: "sangha-production" });
  expect(await db.prepare("SELECT state FROM campaign_outbound_control WHERE campaign_id=?")
    .bind(production.campaignId).first()).toEqual({ state: "STOPPED" });
});

const invalidProfiles: { name: string; overrides: Partial<Env> }[] = [
  { name: "TEST campaign", overrides: { CAMPAIGN_ID: "sangha-test" } },
  { name: "TEST D1", overrides: { EXPECTED_D1_ID: "aa977d91-e5d0-40b5-8c11-0000000000ae" } },
  { name: "arbitrary D1", overrides: { EXPECTED_D1_ID: "22222222-2222-2222-2222-222222222222" } },
  { name: "placeholder TEST D1", overrides: { EXPECTED_D1_ID: "11111111-2222-4333-8444-555555555555" } },
  { name: "placeholder local D1", overrides: { EXPECTED_D1_ID: "00000000-0000-0000-0000-000000000002" } },
  { name: "wrong bot with matching token", overrides: { EXPECTED_BOT_ID: "123456", BOT_TOKEN: "123456:local-token" } },
  { name: "TEST source chat", overrides: { ALLOWED_CHAT_IDS: "-1004282347000" } },
  { name: "TEST report chat", overrides: { REPORT_CHAT_ID: "-1004282347000" } },
  { name: "extra source chat", overrides: { ALLOWED_CHAT_IDS: "-1001010101010,-1001" } },
  { name: "template source chat", overrides: { ALLOWED_CHAT_IDS: "-1001234567891" } },
  { name: "template report chat", overrides: { REPORT_CHAT_ID: "-1001234567891" } },
  { name: "checked-in production template", overrides: {
    EXPECTED_D1_ID: "66666666-7777-4888-8999-aaaaaaaaaaaa", EXPECTED_BOT_ID: "999000111",
    BOT_TOKEN: "999000111:local-token", ALLOWED_CHAT_IDS: "-1001234567891", REPORT_CHAT_ID: "-1001234567891",
  } },
];

for (const { name, overrides } of invalidProfiles) {
  test(`production rejects ${name} before bootstrap writes`, async () => {
    await expectIsolationRejection({ ...productionEnv, ...overrides }, "production isolation");
  });
}

test("production still requires the configured bot token prefix before bootstrap writes", async () => {
  await expectIsolationRejection({ ...productionEnv, BOT_TOKEN: "123456:local-token" }, "resource identity");
});

const productionResourcesInTest: { name: string; overrides: Partial<Env> }[] = [
  { name: "campaign", overrides: { CAMPAIGN_ID: productionEnv.CAMPAIGN_ID } },
  { name: "D1", overrides: { EXPECTED_D1_ID: productionEnv.EXPECTED_D1_ID } },
  { name: "uppercase D1", overrides: { EXPECTED_D1_ID: productionEnv.EXPECTED_D1_ID.toUpperCase() } },
  { name: "bot", overrides: { EXPECTED_BOT_ID: productionEnv.EXPECTED_BOT_ID, BOT_TOKEN: productionEnv.BOT_TOKEN } },
  { name: "source chat", overrides: { ALLOWED_CHAT_IDS: productionEnv.ALLOWED_CHAT_IDS } },
  { name: "source chat in a list", overrides: { ALLOWED_CHAT_IDS: `-1001, ${productionEnv.ALLOWED_CHAT_IDS} ` } },
  { name: "report chat", overrides: { REPORT_CHAT_ID: productionEnv.REPORT_CHAT_ID } },
  { name: "padded report chat", overrides: { REPORT_CHAT_ID: ` ${productionEnv.REPORT_CHAT_ID} ` } },
  { name: "entire profile", overrides: { ...productionEnv, DEPLOYMENT_ENV: "test" } },
];

for (const { name, overrides } of productionResourcesInTest) {
  test(`TEST rejects production ${name} before bootstrap writes`, async () => {
    await expectIsolationRejection({ ...env, ...overrides }, "TEST isolation");
  });
}

test("TEST isolation still accepts synthetic local and template TEST identities", () => {
  expect(getConfig(env).campaignId).toBe("local");
  expect(getConfig({ ...env, CAMPAIGN_ID: "sangha-test",
    EXPECTED_D1_ID: "11111111-2222-4333-8444-555555555555", EXPECTED_BOT_ID: "999000111",
    BOT_TOKEN: "999000111:local-token", ALLOWED_CHAT_IDS: "-1001234567890", REPORT_CHAT_ID: "-1001234567890",
  }).campaignId).toBe("sangha-test");
});

const testSenderSettings: { name: string; overrides: Partial<Env> }[] = [
  { name: "bot only", overrides: { TEST_SENDER_BOT_ID: "123456" } },
  { name: "chat only", overrides: { TEST_SENDER_CHAT_ID: "-1001010101010" } },
  { name: "bot and chat", overrides: { TEST_SENDER_BOT_ID: "123456", TEST_SENDER_CHAT_ID: "-1001010101010" } },
];

for (const { name, overrides } of testSenderSettings) {
  test(`production forbids TEST sender settings before bootstrap writes: ${name}`, async () => {
    await expectIsolationRejection({ ...productionEnv, ...overrides }, "TEST sender forbidden");
  });
}

const mismatchedMarkers: { name: string; overrides: Partial<typeof productionMarker> }[] = [
  { name: "campaign", overrides: { campaignId: "sangha-test" } },
  { name: "database", overrides: { databaseId: "22222222-2222-2222-2222-222222222222" } },
  { name: "bot", overrides: { botId: 123456 } },
  { name: "source chat", overrides: { sourceChatIds: "-1001" } },
  { name: "report chat", overrides: { reportChatId: -1001 } },
];

for (const { name, overrides } of mismatchedMarkers) {
  test(`production rejects mismatched ${name} marker before bootstrap writes`, async () => {
    const db = await createTestDb();
    await initialize(db, testConfig);
    await seedProductionMarker(db, overrides);
    const before = await bootstrapSnapshot(db);
    await expect(initialize(db, getConfig(productionEnv))).rejects.toThrow("identity");
    expect(await bootstrapSnapshot(db)).toEqual(before);
  });
}
