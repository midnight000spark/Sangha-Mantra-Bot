import type { Config, Env } from "./types";
import { validateTimezone } from "./time";

// Published stand-in for the production identity. The real deployment binds its
// own values privately; this copy only shows the shape the guard compares.
const PRODUCTION_IDENTITY = {
  campaignId: "sangha-production",
  databaseId: "10101010-59f2-476d-83f7-1e2e86c19a3e",
  botId: "1010101010",
  sourceChatIds: "-1001010101010",
  reportChatId: "-1001010101010",
} as const;

export function getConfig(env: Env): Config {
  if (env.DEPLOYMENT_ENV !== "test" && env.DEPLOYMENT_ENV !== "production") throw new Error("Invalid deployment environment");
  if (env.DEPLOYMENT_ENV === "production" && (env.CAMPAIGN_ID !== PRODUCTION_IDENTITY.campaignId
    || env.ALLOWED_CHAT_IDS !== PRODUCTION_IDENTITY.sourceChatIds || env.REPORT_CHAT_ID !== PRODUCTION_IDENTITY.reportChatId
    || env.EXPECTED_D1_ID !== PRODUCTION_IDENTITY.databaseId
    || env.EXPECTED_BOT_ID !== PRODUCTION_IDENTITY.botId)) throw new Error("Invalid production isolation");
  if (env.DEPLOYMENT_ENV === "test" && (env.CAMPAIGN_ID === PRODUCTION_IDENTITY.campaignId
    || env.EXPECTED_D1_ID?.toLowerCase() === PRODUCTION_IDENTITY.databaseId
    || Number(env.EXPECTED_BOT_ID) === Number(PRODUCTION_IDENTITY.botId)
    || env.ALLOWED_CHAT_IDS?.split(",").some(chat => Number(chat.trim()) === Number(PRODUCTION_IDENTITY.sourceChatIds))
    || Number(env.REPORT_CHAT_ID) === Number(PRODUCTION_IDENTITY.reportChatId))) throw new Error("Invalid TEST isolation: production resources forbidden");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(env.EXPECTED_D1_ID ?? "")
    || !/^[1-9][0-9]*$/.test(env.EXPECTED_BOT_ID ?? "")
    || !Number.isSafeInteger(Number(env.EXPECTED_BOT_ID))
    || env.BOT_TOKEN?.split(":")[0] !== env.EXPECTED_BOT_ID) throw new Error("Invalid TEST resource identity");
  const ids = (value: string, positive: boolean) => {
    const parts = value.split(",").map(part => part.trim());
    if (parts.some(part => !/^-?[1-9][0-9]*$/.test(part))) throw new Error("Invalid configured Telegram IDs");
    const values = parts.map(Number);
    if (values.some(id => !Number.isSafeInteger(id) || (positive ? id < 1 : id > -1))) throw new Error("Invalid configured Telegram IDs");
    return values;
  };
  const goal = Number(env.GOAL);
  const maxAmount = Number(env.MAX_AMOUNT);
  if (![goal, maxAmount].every(n => Number.isSafeInteger(n) && n > 0 && n <= 1_000_000_000)) throw new Error("Invalid numeric limits");
  if (!/^[\w-]{1,64}$/.test(env.CAMPAIGN_ID)) throw new Error("Invalid campaign ID");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(env.CAMPAIGN_START) || new Date(`${env.CAMPAIGN_START}T00:00:00Z`).toISOString().slice(0, 10) !== env.CAMPAIGN_START) throw new Error("Invalid campaign start date");
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(env.REPORT_TIME)) throw new Error("Invalid report time");
  validateTimezone(env.TIMEZONE);
  if (!env.BOT_TOKEN || !/^[A-Za-z0-9_-]{16,256}$/.test(env.WEBHOOK_SECRET)) throw new Error("Missing token or invalid webhook secret");
  let testSender: Config["testSender"];
  if (env.TEST_SENDER_BOT_ID !== undefined || env.TEST_SENDER_CHAT_ID !== undefined) {
    if (env.DEPLOYMENT_ENV !== "test") throw new Error("TEST sender forbidden in production");
    const bot = ids(env.TEST_SENDER_BOT_ID ?? "", true);
    const chat = ids(env.TEST_SENDER_CHAT_ID ?? "", false);
    if (bot.length !== 1 || chat.length !== 1 || bot[0] === Number(env.EXPECTED_BOT_ID)
      || !ids(env.ALLOWED_CHAT_IDS, false).includes(chat[0]!)) throw new Error("Invalid TEST sender isolation");
    testSender = { botId: bot[0]!, chatId: chat[0]! };
  }
  const reportChatIds = ids(env.REPORT_CHAT_ID, false);
  if (reportChatIds.length !== 1) throw new Error("Configure exactly one report chat");
  const outboundEvidencePublicKey = env.OUTBOUND_EVIDENCE_PUBLIC_KEY;
  if (outboundEvidencePublicKey !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(outboundEvidencePublicKey)) {
    throw new Error("Invalid outbound evidence public key");
  }
  return {
    testSender,
    deployment: { environment: env.DEPLOYMENT_ENV, databaseId: env.EXPECTED_D1_ID, botId: Number(env.EXPECTED_BOT_ID),
      sourceChatIds: ids(env.ALLOWED_CHAT_IDS, false).sort((a,b) => a-b).join(","), reportChatId: reportChatIds[0]! },
    outboundEvidencePublicKey,
    campaignId: env.CAMPAIGN_ID, timezone: env.TIMEZONE, startDay: env.CAMPAIGN_START,
    reportTime: env.REPORT_TIME, goal, maxAmount,
    allowedChatIds: ids(env.ALLOWED_CHAT_IDS, false), adminIds: ids(env.ADMIN_IDS, true),
    reportChatId: reportChatIds[0]!,
  };
}

export async function validateDeploymentIdentity(db: D1Database, config: Config) {
  if (config.deployment) {
    const environment = config.deployment.environment ?? "test";
    const table = environment === "production" ? "production_deployment_identity" : "deployment_identity";
    const identity = await db.prepare(`SELECT environment,database_id,campaign_id,bot_id,source_chat_ids,report_chat_id
      FROM ${table} WHERE singleton=1`).first<{
        environment:string;database_id:string;campaign_id:string;bot_id:number;source_chat_ids:string;report_chat_id:number;
      }>();
    if (!identity || identity.environment !== environment || identity.database_id !== config.deployment.databaseId
      || identity.campaign_id !== config.campaignId || identity.bot_id !== config.deployment.botId
      || identity.source_chat_ids !== config.deployment.sourceChatIds || identity.report_chat_id !== config.deployment.reportChatId) {
      throw new Error("D1 identity differs from the provisioned TEST resources");
    }
  }
}

export async function initialize(db: D1Database, config: Config) {
  await validateDeploymentIdentity(db, config);
  await db.batch([
    db.prepare("INSERT INTO campaigns(id,timezone,start_day,goal,report_chat_id) VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING")
      .bind(config.campaignId, config.timezone, config.startDay, config.goal, config.reportChatId),
    ...config.allowedChatIds.map(id => db.prepare("INSERT INTO chat_aliases(chat_id,campaign_id) VALUES(?,?) ON CONFLICT(chat_id) DO NOTHING").bind(id, config.campaignId)),
  ]);
  const initialState = config.deployment ? "STOPPED" : "OPEN";
  const initialTransition = `initialize:${config.campaignId}`;
  await db.batch([
    db.prepare(`INSERT INTO campaign_outbound_control(campaign_id,state,generation,last_transition_id,updated_at,updated_by,reason)
      SELECT id,?,0,?,0,NULL,? FROM campaigns WHERE id=? ON CONFLICT(campaign_id) DO NOTHING`)
      .bind(initialState, initialTransition, config.deployment ? "New deployed campaign starts stopped" : "Synthetic local test campaign", config.campaignId),
    db.prepare(`INSERT INTO campaign_outbound_events(event_id,campaign_id,action,generation,actor_id,detail,created_at)
      SELECT ?,campaign_id,?,generation,NULL,?,0 FROM campaign_outbound_control
      WHERE campaign_id=? AND last_transition_id=? ON CONFLICT(event_id) DO NOTHING`)
      .bind(initialTransition, initialState === "STOPPED" ? "INITIAL_STOP" : "INITIAL_OPEN",
        initialState === "STOPPED" ? "New deployed campaign starts stopped" : "Synthetic local test campaign",
        config.campaignId, initialTransition),
  ]);
  const stored = await db.prepare("SELECT timezone,start_day,goal FROM campaigns WHERE id=?").bind(config.campaignId).first<{timezone:string;start_day:string;goal:number}>();
  if (!stored || stored.timezone !== config.timezone || stored.start_day !== config.startDay || stored.goal !== config.goal) {
    throw new Error("Campaign timezone, start day and goal are immutable; use a reviewed migration");
  }
}
