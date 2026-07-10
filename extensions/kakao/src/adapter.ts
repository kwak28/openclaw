import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  KAKAO_ADAPTER_ID,
  type KakaoAccessDecision,
  type KakaoConfig,
  type KakaoInvocation,
  type KakaoNormalizedEvent,
  type KakaoRawRef,
  type KakaoSkillPayload,
  type KakaoSkillQuickReply,
  type KakaoSkillResponse,
} from "./types.js";

const DEFAULT_MENTION_ALIASES = ["@dc-chat", "클로야", "/ask", "/질문", "/분석", "/요약"];
const DEFAULT_ID_HASH_SECRET = "openclaw-kakao-dev-id-hash-secret";
const DEFAULT_TEST_ID_HASH_SECRET = "openclaw-kakao-test-id-hash-secret";
const DEFAULT_CONTINUATION_TTL_MS = 10 * 60_000;
const KAKAO_PAIRING_LAST_SEEN_FLUSH_INTERVAL_MS = 5 * 60_000;
const SECRET_KEY_RE =
  /(?:secret|token|cookie|session|authorization|credential|callbackurl|callback_url|webhookurl|webhook_url)/iu;
const CALLBACK_KEY_RE = /(?:callbackurl|callback_url)/iu;
const ID_LIKE_KEY_RE =
  /(?:user.*id|appuserid|plusfriend|botuserkey|chat.*id|room.*id|group.*id|conversation.*id)/iu;
const USER_ID_PATHS = new Set([
  "userRequest.user.id",
  "userRequest.user.properties.plusfriendUserKey",
  "userRequest.user.properties.appUserId",
  "userRequest.user.properties.botUserKey",
]);
const GROUP_ID_PATHS = new Set([
  "userRequest.chat.id",
  "userRequest.chatroom.id",
  "userRequest.room.id",
  "userRequest.group.id",
  "chat.id",
  "chatroom.id",
  "room.id",
  "group.id",
  "conversation.id",
]);
export const KAKAO_GROUP_ID_CANDIDATE_PATHS = [...GROUP_ID_PATHS];
const CONTINUATION_MESSAGES = new Set(["계속", "continue", "/continue", "/계속"]);

const DANGEROUS_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\bsudo\s+rm\b/iu, label: "sudo rm" },
  { pattern: /\brm\s+-[^\n]*r[^\n]*f\b/iu, label: "rm -rf" },
  { pattern: /\bgit\s+reset\s+--hard\b/iu, label: "git reset --hard" },
  { pattern: /\bgit\s+clean\s+-fdx\b/iu, label: "git clean -fdx" },
  { pattern: /\bgit\s+push\b[^\n]*--force\b/iu, label: "git push --force" },
  { pattern: /\bchmod\s+-R\b/iu, label: "chmod -R" },
  { pattern: /\bchown\s+-R\b/iu, label: "chown -R" },
  { pattern: /\bdd\b[^\n]*\bif=/iu, label: "dd if=" },
  { pattern: /\bmkfs(?:\.[a-z0-9_-]+)?\b/iu, label: "mkfs" },
  { pattern: /\bcurl\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash)\b/iu, label: "curl | sh" },
  { pattern: /\bwget\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash)\b/iu, label: "wget | sh" },
  { pattern: /\bfind\b[^\n]*\s-delete\b/iu, label: "find -delete" },
  {
    pattern:
      /\b(?:python3?|perl|ruby)\b\s+-(?:c|e)\s+["'][^"']*(?:unlink|rmtree|remove|delete|rm\s+-rf)/iu,
    label: "destructive one-liner",
  },
  { pattern: /\b0\.0\.0\.0\b/iu, label: "public bind 0.0.0.0" },
  { pattern: /\bngrok\b/iu, label: "ngrok tunnel" },
  { pattern: /\bcloudflared\s+tunnel\b/iu, label: "cloudflare tunnel" },
];

export type KakaoPairingRecord = {
  userHash: string;
  createdAt: string;
  lastSeenAt: string;
  source: "kakao";
};

export type KakaoPairingStore = {
  has: (userHash: string) => boolean;
  add: (userHash: string, nowMs?: number) => void;
};

export function createMemoryKakaoPairingStore(): KakaoPairingStore {
  const paired = new Set<string>();
  return {
    has: (userHash) => paired.has(userHash),
    add: (userHash) => {
      paired.add(userHash);
    },
  };
}

function defaultKakaoStateDir(): string {
  return path.join(os.homedir(), ".openclaw", "state");
}

export function defaultKakaoPairingStorePath(): string {
  return path.join(defaultKakaoStateDir(), "kakao-pairing.json");
}

function readPairingRecords(storePath: string): Map<string, KakaoPairingRecord> {
  try {
    const raw = fs.readFileSync(storePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (
      !isRecord(parsed) ||
      (parsed.version !== undefined && parsed.version !== 1) ||
      !Array.isArray(parsed.paired)
    ) {
      throw new Error("Kakao pairing store has an invalid schema");
    }
    const records = new Map<string, KakaoPairingRecord>();
    for (const entry of parsed.paired) {
      if (
        !isRecord(entry) ||
        typeof entry.userHash !== "string" ||
        !entry.userHash ||
        typeof entry.createdAt !== "string" ||
        typeof entry.lastSeenAt !== "string" ||
        entry.source !== "kakao"
      ) {
        throw new Error("Kakao pairing store contains an invalid record");
      }
      records.set(entry.userHash, {
        userHash: entry.userHash,
        createdAt: entry.createdAt,
        lastSeenAt: entry.lastSeenAt,
        source: "kakao",
      });
    }
    return records;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return new Map();
    }
    throw error;
  }
}

function writePairingRecords(storePath: string, records: Map<string, KakaoPairingRecord>): void {
  fs.mkdirSync(path.dirname(storePath), { recursive: true, mode: 0o700 });
  const body = {
    version: 1,
    paired: [...records.values()].toSorted((left, right) =>
      left.userHash.localeCompare(right.userHash),
    ),
  };
  const tmpPath = `${storePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(body, null, 2)}\n`, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, storePath);
  } catch (error) {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup; preserve the original persistence error.
    }
    throw error;
  }
}

export function createLocalKakaoPairingStore(
  storePath = defaultKakaoPairingStorePath(),
  options: {
    nowMs?: () => number;
    lastSeenFlushIntervalMs?: number;
    scheduleFlush?: (flush: () => void, delayMs: number) => void;
    onFlushError?: (error: unknown) => void;
  } = {},
): KakaoPairingStore {
  let records = readPairingRecords(storePath);
  const nowMs = options.nowMs ?? Date.now;
  const flushIntervalMs =
    options.lastSeenFlushIntervalMs ?? KAKAO_PAIRING_LAST_SEEN_FLUSH_INTERVAL_MS;
  let lastFlushMs = nowMs();
  let lastSeenDirty = false;
  let flushScheduled = false;

  const scheduleLastSeenFlush = (currentMs: number): void => {
    lastSeenDirty = true;
    if (flushScheduled) {
      return;
    }
    flushScheduled = true;
    const flush = () => {
      flushScheduled = false;
      if (!lastSeenDirty) {
        return;
      }
      const flushNow = nowMs();
      const remainingMs = lastFlushMs + flushIntervalMs - flushNow;
      if (remainingMs > 0) {
        scheduleLastSeenFlush(flushNow);
        return;
      }
      try {
        writePairingRecords(storePath, records);
        lastSeenDirty = false;
        lastFlushMs = flushNow;
      } catch (error) {
        lastSeenDirty = true;
        lastFlushMs = flushNow;
        try {
          options.onFlushError?.(error);
        } catch {
          // Error reporting must never crash the gateway timer callback.
        }
        scheduleLastSeenFlush(flushNow);
      }
    };
    const delayMs = Math.max(0, lastFlushMs + flushIntervalMs - currentMs);
    if (options.scheduleFlush) {
      options.scheduleFlush(flush, delayMs);
      return;
    }
    const timer = setTimeout(flush, delayMs);
    timer.unref?.();
  };

  return {
    has: (userHash) => {
      const record = records.get(userHash);
      if (!record) {
        return false;
      }
      const now = nowMs();
      records.set(userHash, {
        ...record,
        lastSeenAt: new Date(now).toISOString(),
      });
      scheduleLastSeenFlush(now);
      return true;
    },
    add: (userHash, nowMs = Date.now()) => {
      const now = new Date(nowMs).toISOString();
      const existing = records.get(userHash);
      const nextRecords = new Map(records);
      nextRecords.set(userHash, {
        userHash,
        createdAt: existing?.createdAt ?? now,
        lastSeenAt: now,
        source: "kakao",
      });
      writePairingRecords(storePath, nextRecords);
      records = nextRecords;
      lastSeenDirty = false;
      lastFlushMs = nowMs;
    },
  };
}

export type KakaoContinuationEntry = {
  sessionKey: string;
  remainingChunks: string[];
  createdAt: number;
  expiresAt: number;
};

export type KakaoContinuationStore = {
  get: (sessionKey: string, nowMs?: number) => KakaoContinuationEntry | undefined;
  set: (entry: KakaoContinuationEntry) => void;
  delete: (sessionKey: string) => void;
};

export function createMemoryKakaoContinuationStore(): KakaoContinuationStore {
  const entries = new Map<string, KakaoContinuationEntry>();
  return {
    get: (sessionKey, nowMs = Date.now()) => {
      const entry = entries.get(sessionKey);
      if (!entry) {
        return undefined;
      }
      if (entry.expiresAt <= nowMs) {
        entries.delete(sessionKey);
        return undefined;
      }
      return entry;
    },
    set: (entry) => {
      entries.set(entry.sessionKey, {
        ...entry,
        remainingChunks: [...entry.remainingChunks],
      });
    },
    delete: (sessionKey) => {
      entries.delete(sessionKey);
    },
  };
}

export function isKakaoProductionMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.KAKAO_PRODUCTION === "1" || env.KAKAO_ENV === "production" || env.NODE_ENV === "production"
  );
}

export function resolveKakaoIdHashSecret(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.KAKAO_ID_HASH_SECRET?.trim();
  if (explicit) {
    return explicit;
  }
  if (isKakaoProductionMode(env)) {
    throw new Error("KAKAO_ID_HASH_SECRET is required in production mode");
  }
  return env.VITEST || env.NODE_ENV === "test"
    ? DEFAULT_TEST_ID_HASH_SECRET
    : DEFAULT_ID_HASH_SECRET;
}

export function hashOpaqueId(value: string, secret = resolveKakaoIdHashSecret()): string {
  return crypto.createHmac("sha256", secret).update(value).digest("hex").slice(0, 32);
}

export function hashExternalId(value: string): string {
  return `hmac-sha256:${hashOpaqueId(value)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readPath(root: unknown, path: string): unknown {
  let current = root;
  for (const segment of path.split(".")) {
    if (!isRecord(current)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function readString(root: unknown, path: string): string | undefined {
  const value = readPath(root, path);
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return undefined;
}

function readBoolean(root: unknown, path: string): boolean | undefined {
  const value = readPath(root, path);
  return typeof value === "boolean" ? value : undefined;
}

function getMentionAliases(config: KakaoConfig): string[] {
  const aliases = [
    ...DEFAULT_MENTION_ALIASES,
    ...Object.values(config.groups ?? {}).flatMap((entry) => entry?.mentionAliases ?? []),
  ];
  return [...new Set(aliases.map((entry) => entry.trim()).filter(Boolean))].toSorted(
    (left, right) => right.length - left.length,
  );
}

function resolveRequireMention(config: KakaoConfig): boolean {
  const wildcard = config.groups?.["*"];
  return wildcard?.requireMention ?? true;
}

function stripInvocationPrefix(text: string, aliases: readonly string[]) {
  const trimmed = text.trim();
  for (const alias of aliases) {
    if (trimmed === alias) {
      return {
        mentioned: true,
        command: alias.startsWith("/") ? alias.slice(1) : undefined,
        text: "",
      };
    }
    if (trimmed.startsWith(`${alias} `)) {
      return {
        mentioned: true,
        command: alias.startsWith("/") ? alias.slice(1) : undefined,
        text: trimmed.slice(alias.length).trimStart(),
      };
    }
  }
  return { mentioned: false, text: trimmed };
}

function extractGroupId(payload: KakaoSkillPayload): {
  value?: string;
  kind?: NonNullable<KakaoNormalizedEvent["room"]>["kind"];
} {
  for (const path of GROUP_ID_PATHS) {
    const value = readString(payload, path);
    if (!value) {
      continue;
    }
    if (path.includes("chatroom")) {
      return { value, kind: "chatroom" };
    }
    if (path.includes("room")) {
      return { value, kind: "room" };
    }
    if (path.includes("conversation")) {
      return { value, kind: "conversation" };
    }
    return { value, kind: "group" };
  }
  return {};
}

function sanitizeSessionSegment(value: string | undefined, fallback: string): string {
  const cleaned = value
    ?.trim()
    .replace(/[^a-zA-Z0-9_.:-]/gu, "_")
    .slice(0, 80);
  return cleaned || fallback;
}

function digestPayloadReference(redactedPayload: unknown): string {
  return hashOpaqueId(JSON.stringify(redactedPayload));
}

function collectGroupIdCandidates(payload: KakaoSkillPayload) {
  return KAKAO_GROUP_ID_CANDIDATE_PATHS.map((candidatePath) => ({
    path: candidatePath,
    present: readPath(payload, candidatePath) != null,
  }));
}

function redactValueAtPath(value: unknown, path: string): unknown {
  const key = path.split(".").at(-1) ?? "";
  if (CALLBACK_KEY_RE.test(key)) {
    return "[REDACTED_CALLBACK_URL]";
  }
  if (SECRET_KEY_RE.test(key)) {
    return "[REDACTED_SECRET]";
  }
  if (
    (USER_ID_PATHS.has(path) || GROUP_ID_PATHS.has(path) || ID_LIKE_KEY_RE.test(key)) &&
    value != null
  ) {
    const serialized = typeof value === "string" ? value : JSON.stringify(value);
    return hashExternalId(serialized ?? "");
  }
  return undefined;
}

export function redactKakaoPayload(
  value: unknown,
  path = "",
  redactedKeys: string[] = [],
): unknown {
  const direct = redactValueAtPath(value, path);
  if (direct !== undefined) {
    redactedKeys.push(path);
    return direct;
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) =>
      redactKakaoPayload(entry, path ? `${path}.${index}` : String(index), redactedKeys),
    );
  }
  if (!isRecord(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const childPath = path ? `${path}.${key}` : key;
    out[key] = redactKakaoPayload(entry, childPath, redactedKeys);
  }
  return out;
}

export function buildKakaoRawRef(payload: KakaoSkillPayload): KakaoRawRef {
  const redactedKeys: string[] = [];
  const redactedPayload = redactKakaoPayload(payload, "", redactedKeys);
  const group = extractGroupId(payload);
  const groupIdCandidates = collectGroupIdCandidates(payload);
  return {
    payloadDigest: digestPayloadReference(redactedPayload),
    groupIdPresent: Boolean(group.value),
    callbackUrlPresent: Boolean(readString(payload, "userRequest.callbackUrl")),
    redactedKeys: [...new Set(redactedKeys)].toSorted(),
    groupIdCandidates,
  };
}

function defaultKakaoDebugCapturePath(): string {
  return path.join(defaultKakaoStateDir(), "kakao-redacted-payload-sample.json");
}

function collectDebugGroupIdCandidates(payload: KakaoSkillPayload) {
  return KAKAO_GROUP_ID_CANDIDATE_PATHS.map((candidatePath) => {
    const value = readString(payload, candidatePath);
    return {
      path: candidatePath,
      present: Boolean(value),
      ...(value ? { idHash: hashExternalId(value) } : {}),
    };
  });
}

export function buildRedactedKakaoPayloadCapture(params: {
  payload: KakaoSkillPayload;
  nowMs?: number;
}) {
  const redactedKeys: string[] = [];
  const redactedPayload = redactKakaoPayload(params.payload, "", redactedKeys);
  return {
    version: 1,
    source: "kakao",
    capturedAt: new Date(params.nowMs ?? Date.now()).toISOString(),
    payloadDigest: digestPayloadReference(redactedPayload),
    callbackUrlPresent: Boolean(readString(params.payload, "userRequest.callbackUrl")),
    groupIdCandidates: collectDebugGroupIdCandidates(params.payload),
    redactedKeys: [...new Set(redactedKeys)].toSorted(),
    payload: redactedPayload,
  };
}

export function maybeCaptureRedactedKakaoPayloadSample(params: {
  payload: KakaoSkillPayload;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
  capturePath?: string;
}): boolean {
  const env = params.env ?? process.env;
  if (env.KAKAO_DEBUG_CAPTURE_REDACTED_PAYLOAD !== "1") {
    return false;
  }
  const capturePath = params.capturePath ?? defaultKakaoDebugCapturePath();
  if (fs.existsSync(capturePath)) {
    return false;
  }
  const capture = buildRedactedKakaoPayloadCapture({
    payload: params.payload,
    nowMs: params.nowMs,
  });
  fs.mkdirSync(path.dirname(capturePath), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(capturePath, `${JSON.stringify(capture, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
      return false;
    }
    throw error;
  }
}

export function buildKakaoSessionKey(params: {
  userIdHash: string;
  groupIdHash?: string;
  botIdRaw?: string;
}): string {
  if (params.groupIdHash) {
    return `kakao:group:${params.groupIdHash}:user:${params.userIdHash}`;
  }
  const botId = sanitizeSessionSegment(params.botIdRaw, "unknown-bot");
  return `kakao:invocation:${botId}:user:${params.userIdHash}`;
}

export function isKakaoContinuationRequest(text: string): boolean {
  return CONTINUATION_MESSAGES.has(text.trim().toLowerCase());
}

export function consumeKakaoContinuation(params: {
  store: KakaoContinuationStore;
  sessionKey: string;
  nowMs?: number;
  maxChunks?: number;
}): { chunks: string[]; hasMore: boolean } | null {
  const nowMs = params.nowMs ?? Date.now();
  const entry = params.store.get(params.sessionKey, nowMs);
  if (!entry || entry.remainingChunks.length === 0) {
    params.store.delete(params.sessionKey);
    return null;
  }
  const maxChunks = Math.max(1, Math.min(params.maxChunks ?? 3, 3));
  const chunks = entry.remainingChunks.slice(0, maxChunks);
  const remainingChunks = entry.remainingChunks.slice(maxChunks);
  if (remainingChunks.length === 0) {
    params.store.delete(params.sessionKey);
  } else {
    params.store.set({
      ...entry,
      remainingChunks,
    });
  }
  return {
    chunks,
    hasMore: remainingChunks.length > 0,
  };
}

export function extractKakaoInvocation(
  payload: KakaoSkillPayload,
  config: KakaoConfig,
  nowMs = Date.now(),
): KakaoInvocation {
  const utterance = readString(payload, "userRequest.utterance") ?? "";
  const timezone = readString(payload, "userRequest.timezone");
  const userIdRaw = readString(payload, "userRequest.user.id");
  const appUserIdRaw = readString(payload, "userRequest.user.properties.appUserId");
  const plusfriendUserKeyRaw = readString(payload, "userRequest.user.properties.plusfriendUserKey");
  const userType = readString(payload, "userRequest.user.type");
  const isFriend = readBoolean(payload, "userRequest.user.properties.isFriend");
  const botIdRaw = readString(payload, "bot.id");
  const botName = readString(payload, "bot.name");
  const actionName = readString(payload, "action.name");
  const flowTriggerType = readString(payload, "flow.trigger.type");
  const callbackUrl = readString(payload, "userRequest.callbackUrl");
  const group = extractGroupId(payload);
  const aliases = getMentionAliases(config);
  const stripped = stripInvocationPrefix(utterance, aliases);
  const command =
    stripped.command ??
    (stripped.text.startsWith("/") ? stripped.text.slice(1).split(/\s+/u)[0] : undefined);
  const flowTriggerLower = flowTriggerType?.toLowerCase();
  const explicitInvocation =
    stripped.mentioned ||
    Boolean(command) ||
    flowTriggerLower === "mention" ||
    flowTriggerLower === "botmention" ||
    flowTriggerLower === "bot_mention" ||
    flowTriggerLower === "command";
  const externalUserId =
    appUserIdRaw ?? userIdRaw ?? plusfriendUserKeyRaw ?? `${botIdRaw ?? "unknown"}:anonymous`;
  const userIdHash = hashOpaqueId(externalUserId);
  const groupIdHash = group.value ? hashOpaqueId(group.value) : undefined;
  const requireMention = resolveRequireMention(config);
  const text = stripped.text || utterance.trim();
  const rawRef = buildKakaoRawRef(payload);
  const event: KakaoNormalizedEvent = {
    platform: "kakao",
    channel: KAKAO_ADAPTER_ID,
    source: "kakao",
    text,
    sender: {
      idHash: userIdHash,
      ...(userType ? { type: userType } : {}),
      ...(typeof isFriend === "boolean" ? { isFriend } : {}),
    },
    ...(groupIdHash && group.kind
      ? {
          room: {
            idHash: groupIdHash,
            kind: group.kind,
          },
        }
      : {}),
    mentioned: explicitInvocation,
    ...(command ? { command } : {}),
    timestamp: nowMs,
    rawRef,
  };

  return {
    payload,
    event,
    utterance,
    text,
    ...(command ? { command } : {}),
    mentioned: explicitInvocation,
    explicitInvocation,
    requireMention,
    sessionKey: buildKakaoSessionKey({ userIdHash, groupIdHash, botIdRaw }),
    ...(userIdRaw ? { userIdRaw } : {}),
    userIdHash,
    ...(appUserIdRaw ? { appUserIdRaw } : {}),
    ...(plusfriendUserKeyRaw ? { plusfriendUserKeyRaw } : {}),
    ...(group.value ? { groupIdRaw: group.value } : {}),
    ...(groupIdHash ? { groupIdHash } : {}),
    ...(botIdRaw ? { botIdRaw } : {}),
    ...(botName ? { botName } : {}),
    ...(callbackUrl ? { callbackUrl } : {}),
    ...(actionName ? { actionName } : {}),
    ...(flowTriggerType ? { flowTriggerType } : {}),
    ...(timezone ? { timezone } : {}),
  };
}

function parseAllowlist(value: string | undefined): string[] {
  return (value ?? "")
    .split(/[,\s]+/u)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function matchesAllowEntry(params: {
  entry: string | number;
  rawValues: readonly (string | undefined)[];
  hash: string;
  allowRawValues: boolean;
  allowWildcard: boolean;
}) {
  const normalized = String(params.entry).trim();
  if (!normalized) {
    return false;
  }
  if (normalized === "*") {
    return params.allowWildcard;
  }
  if (
    normalized === params.hash ||
    normalized === `hmac-sha256:${params.hash}` ||
    normalized === `sha256:${params.hash}`
  ) {
    return true;
  }
  return params.allowRawValues && params.rawValues.some((raw) => raw != null && normalized === raw);
}

function isAllowedByEntries(
  entries: readonly (string | number)[] | undefined,
  rawValues: readonly (string | undefined)[],
  hash: string,
  options: {
    allowRawValues: boolean;
    allowWildcard: boolean;
  },
): boolean {
  return (entries ?? []).some((entry) =>
    matchesAllowEntry({
      entry,
      rawValues,
      hash,
      ...options,
    }),
  );
}

function isPairCommand(invocation: KakaoInvocation): string | null {
  const text = invocation.text.trim();
  const match = /^\/?pair\s+([^\s]+)$/iu.exec(text);
  return match?.[1] ?? null;
}

export function assessKakaoAccess(params: {
  config: KakaoConfig;
  invocation: KakaoInvocation;
  env?: NodeJS.ProcessEnv;
  pairingStore?: KakaoPairingStore;
}): KakaoAccessDecision {
  const envAllowlist = parseAllowlist(params.env?.KAKAO_BOT_ADMIN_ALLOWLIST);
  const invocation = params.invocation;
  const production = isKakaoProductionMode(params.env);
  const allowOptions = {
    allowRawValues: !production,
    allowWildcard: !production || params.config.allowWildcardAllowlistInProduction === true,
  };
  const userRawValues = [
    invocation.userIdRaw,
    invocation.appUserIdRaw,
    invocation.plusfriendUserKeyRaw,
  ];
  if (envAllowlist.length > 0) {
    return isAllowedByEntries(envAllowlist, userRawValues, invocation.userIdHash, allowOptions)
      ? { ok: true, via: "allowlist" }
      : { ok: false, reason: "allowlist" };
  }

  if (invocation.groupIdHash) {
    if (params.config.groupPolicy === "disabled") {
      return { ok: false, reason: "disabled" };
    }
    if (
      params.config.groupPolicy === "allowlist" &&
      !isAllowedByEntries(
        params.config.groupAllowFrom,
        [invocation.groupIdRaw],
        invocation.groupIdHash,
        allowOptions,
      )
    ) {
      return { ok: false, reason: "group-allowlist" };
    }
    return { ok: true, via: params.config.groupPolicy === "allowlist" ? "group" : "open" };
  }

  if (params.config.groupPolicy === "allowlist" && params.config.groupAllowFromRequired === true) {
    return { ok: false, reason: "group-unverified" };
  }

  if (params.config.dmPolicy === "disabled") {
    return { ok: false, reason: "disabled" };
  }
  if (params.config.dmPolicy === "open") {
    return { ok: true, via: "open" };
  }
  if (params.config.dmPolicy === "allowlist") {
    return isAllowedByEntries(
      params.config.allowFrom,
      userRawValues,
      invocation.userIdHash,
      allowOptions,
    )
      ? { ok: true, via: "allowlist" }
      : { ok: false, reason: "allowlist" };
  }

  const store = params.pairingStore;
  if (store?.has(invocation.userIdHash)) {
    return { ok: true, via: "pairing" };
  }
  const pairCode = isPairCommand(invocation);
  if (pairCode) {
    const validCodes = new Set((params.config.pairingCodes ?? []).map((entry) => entry.trim()));
    if (validCodes.size === 0) {
      return { ok: false, reason: "pairing-unavailable" };
    }
    if (!validCodes.has(pairCode.trim())) {
      return { ok: false, reason: "pairing-invalid" };
    }
    store?.add(invocation.userIdHash);
    return { ok: true, via: "pairing", paired: true };
  }
  return { ok: false, reason: "pairing-required" };
}

export function reportKakaoGroupAllowlistStatus(params: {
  config: KakaoConfig;
  invocation: KakaoInvocation;
}): { status: "not-required" | "candidate-present" | "unverified"; message: string } {
  if (params.config.groupPolicy !== "allowlist") {
    return {
      status: "not-required",
      message: "group allowlist 정책이 아님.",
    };
  }
  if (params.invocation.groupIdHash) {
    return {
      status: "candidate-present",
      message: "payload에 group/chatroom id 후보가 있어서 group allowlist 적용 가능.",
    };
  }
  return {
    status: "unverified",
    message:
      "payload에 group/chatroom id 후보가 없어서 group allowlist는 미검증 상태임. user allowlist/pairing만 적용 가능.",
  };
}

export function findDangerousCommand(text: string): string | null {
  for (const entry of DANGEROUS_PATTERNS) {
    if (entry.pattern.test(text)) {
      return entry.label;
    }
  }
  return null;
}

export function chunkKakaoText(text: string, limit = 1000): string[] {
  const safeLimit = Math.max(1, Math.min(limit, 1000));
  const source = text.trim() || "응답 없음.";
  const chunks: string[] = [];
  let remaining = source;
  while (remaining.length > safeLimit) {
    let sliceAt = remaining.lastIndexOf("\n", safeLimit);
    if (sliceAt < Math.floor(safeLimit * 0.6)) {
      sliceAt = remaining.lastIndexOf(" ", safeLimit);
    }
    if (sliceAt < Math.floor(safeLimit * 0.6)) {
      sliceAt = safeLimit;
    }
    chunks.push(remaining.slice(0, sliceAt).trimEnd());
    remaining = remaining.slice(sliceAt).trimStart();
  }
  chunks.push(remaining);
  return chunks;
}

export function buildKakaoSkillResponse(params: {
  text: string;
  textChunkLimit?: number;
  quickReplies?: KakaoSkillQuickReply[];
  continuation?: {
    store: KakaoContinuationStore;
    sessionKey: string;
    blockId?: string;
    nowMs?: number;
    ttlMs?: number;
  };
}): KakaoSkillResponse {
  const limit = Math.min(params.textChunkLimit ?? 1000, 1000);
  const chunks = chunkKakaoText(params.text, limit);
  const remainingChunks = chunks.slice(3);
  const hasContinuation = remainingChunks.length > 0 && Boolean(params.continuation);
  const outputs = chunks.slice(0, 3).map((text) => ({
    simpleText: {
      text: text.slice(0, limit),
    },
  }));

  if (params.continuation) {
    if (remainingChunks.length > 0) {
      const nowMs = params.continuation.nowMs ?? Date.now();
      params.continuation.store.set({
        sessionKey: params.continuation.sessionKey,
        remainingChunks,
        createdAt: nowMs,
        expiresAt: nowMs + (params.continuation.ttlMs ?? DEFAULT_CONTINUATION_TTL_MS),
      });
    } else {
      params.continuation.store.delete(params.continuation.sessionKey);
    }
  }

  const quickReplies =
    params.quickReplies ??
    (hasContinuation
      ? params.continuation?.blockId
        ? [
            {
              label: "계속",
              action: "block" as const,
              blockId: params.continuation.blockId,
            },
          ]
        : [
            {
              label: "계속",
              action: "message" as const,
              messageText: "계속",
            },
          ]
      : undefined);

  return {
    version: "2.0",
    template: {
      outputs,
      ...(quickReplies && quickReplies.length > 0
        ? {
            quickReplies,
          }
        : {}),
    },
  };
}

export function buildKakaoContinuationResponse(params: {
  chunks: string[];
  hasMore: boolean;
  textChunkLimit?: number;
  continuationBlockId?: string;
}): KakaoSkillResponse {
  return buildKakaoSkillResponse({
    text: params.chunks.join("\n\n"),
    textChunkLimit: params.textChunkLimit,
    quickReplies: params.hasMore
      ? params.continuationBlockId
        ? [
            {
              label: "계속",
              action: "block",
              blockId: params.continuationBlockId,
            },
          ]
        : [
            {
              label: "계속",
              action: "message",
              messageText: "계속",
            },
          ]
      : undefined,
  });
}

export function buildKakaoCallbackHandshake(): KakaoSkillResponse {
  return {
    version: "2.0",
    useCallback: true,
  };
}

export function buildKakaoRejectionText(decision: KakaoAccessDecision): string {
  if (decision.ok) {
    return "허용됨.";
  }
  switch (decision.reason) {
    case "allowlist":
      return "허용된 사용자만 쓸 수 있음. 관리자 allowlist 확인 필요.";
    case "disabled":
      return "이 Kakao 입구는 지금 비활성화돼 있음.";
    case "group-allowlist":
      return "이 방은 아직 허용된 Kakao group/chatroom으로 확인 안 됨. 개발 채널 payload에서 room/group id부터 검증해야 함.";
    case "group-unverified":
      return "Kakao payload에 group/chatroom id가 확인되지 않아서 group allowlist는 아직 미검증 상태임. 개발 채널 redacted payload 확인 필요.";
    case "pairing-invalid":
      return "pair 코드가 안 맞음. 다시 확인해줘.";
    case "pairing-unavailable":
      return "pair 코드 검증 설정이 아직 없음. 관리자 설정 필요.";
    case "pairing-required":
      return "처음 쓰는 사용자라 pairing 필요함. /pair <code> 형식으로 먼저 연결해줘.";
  }
  return "Kakao 접근 정책에 따라 요청이 거부됨.";
}

export function buildApprovalRequiredText(label: string): string {
  return `이 요청은 위험 작업(${label}) 가능성이 있어서 바로 실행 안 함. OpenClaw approval로 명시 승인 먼저 필요함.`;
}
