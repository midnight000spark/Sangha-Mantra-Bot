import { readFile } from "node:fs/promises";

const [payloadPath, receiptPath] = process.argv.slice(2);
const encodedPrivateKey = process.env.OUTBOUND_EVIDENCE_PRIVATE_KEY;

function fail(message: string): never {
  throw new Error(message);
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) fail("Invalid private key encoding");
  const padded = value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - value.length % 4) % 4);
  return new Uint8Array(Array.from(atob(padded), character => character.charCodeAt(0))) as Uint8Array<ArrayBuffer>;
}

function encodeBase64Url(value: Uint8Array): string {
  return btoa(Array.from(value, byte => String.fromCharCode(byte)).join(""))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function sortedKeys(value: Record<string, unknown>): string {
  return Object.keys(value).sort().join("\0");
}

function requireString(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || value.length === 0) fail(`Invalid ${label}`);
}

try {
  if (!payloadPath || !receiptPath || !encodedPrivateKey) {
    fail("Usage: OUTBOUND_EVIDENCE_PRIVATE_KEY=<PKCS8-base64url> bun scripts/sign-outbound-evidence.ts <fields.json> <verified-receipt-file>");
  }
  const input: unknown = JSON.parse(await readFile(payloadPath, "utf8"));
  if (typeof input !== "object" || input === null || Array.isArray(input)) fail("Evidence fields must be a JSON object");
  const fields = input as Record<string, unknown>;
  const kind = fields.kind;
  const domainKeys: Record<string, string[]> = {
    DRAIN_REOPEN: ["kind", "version", "campaignId", "databaseId", "botId", "stopEventId", "generation", "telegramPendingCount"],
    ATTEMPT_RESOLUTION: ["kind", "version", "campaignId", "databaseId", "botId", "attemptId", "operation", "invocationId",
      "claimToken", "generation", "state", "messageId", "invocationTerminal"],
    INVOCATION_COMPLETION: ["kind", "version", "campaignId", "databaseId", "botId", "invocationId", "generation"],
  };
  if (typeof kind !== "string" || !domainKeys[kind] || sortedKeys(fields) !== [...domainKeys[kind]!].sort().join("\0")) {
    fail("Evidence kind or exact field set is invalid");
  }
  if (fields.version !== 1) fail("Unsupported evidence version");
  requireString(fields.campaignId, "campaignId");
  requireString(fields.databaseId, "databaseId");
  if (!Number.isSafeInteger(fields.botId) || (fields.botId as number) <= 0
    || !Number.isSafeInteger(fields.generation) || (fields.generation as number) < 0) fail("Invalid bot or generation");
  if (kind === "DRAIN_REOPEN") {
    requireString(fields.stopEventId, "stopEventId");
    if (fields.telegramPendingCount !== 0) fail("Telegram pending count must be exactly zero");
  }
  if (kind === "ATTEMPT_RESOLUTION") {
    requireString(fields.attemptId, "attemptId");
    requireString(fields.invocationId, "invocationId");
    if (!["NOTICE", "REPORT", "CALLBACK_ACK", "CHAT_LOOKUP"].includes(String(fields.operation))) fail("Invalid operation");
    if (fields.claimToken !== null && typeof fields.claimToken !== "string") fail("Invalid claimToken");
    if (fields.invocationTerminal !== true) fail("Invocation completion must be verified first");
    if ((fields.operation === "NOTICE" || fields.operation === "REPORT") ? typeof fields.claimToken !== "string" : fields.claimToken !== null) {
      fail("Claim token does not match operation");
    }
    if ((fields.operation === "NOTICE" || fields.operation === "REPORT")
      ? !["SENT", "FAILED_KNOWN"].includes(String(fields.state))
      : !["ACKED", "FAILED_KNOWN"].includes(String(fields.state))) fail("Resolution state does not match operation");
    if (fields.state === "SENT" ? !Number.isSafeInteger(fields.messageId) || (fields.messageId as number) <= 0
      : fields.messageId !== null) fail("Invalid Telegram message ID");
  }
  if (kind === "INVOCATION_COMPLETION") requireString(fields.invocationId, "invocationId");

  const receipt = await readFile(receiptPath);
  if (receipt.byteLength === 0 || receipt.byteLength > 20 * 1024 * 1024) fail("Receipt is empty or exceeds 20 MiB");
  const receiptDigest = await crypto.subtle.digest("SHA-256", receipt);
  const issuedAt = Date.now();
  const payload = { ...fields, evidenceSha256: Array.from(new Uint8Array(receiptDigest), byte => byte.toString(16).padStart(2, "0")).join(""),
    nonce: crypto.randomUUID(), issuedAt, expiresAt: issuedAt + 3_600_000 };
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  const privateKey = await crypto.subtle.importKey("pkcs8", decodeBase64Url(encodedPrivateKey), "Ed25519" as AlgorithmIdentifier, false, ["sign"]);
  const signature = await crypto.subtle.sign("Ed25519" as AlgorithmIdentifier, privateKey, payloadBytes);
  process.stdout.write(`${encodeBase64Url(payloadBytes)}.${encodeBase64Url(new Uint8Array(signature))}\n`);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : "Could not sign evidence"}\n`);
  process.exitCode = 1;
}
