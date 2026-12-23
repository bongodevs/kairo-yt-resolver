import { errMsg, log } from "../log.ts";
import { ResolverError } from "../types.ts";

// Public YouTube TV OAuth client used by TVHTML5 device-code & refresh flows (overrideable via env).
const DEFAULT_TV_CLIENT_ID =
  "861556708454-d6dlm3lh05idd8npek18k6be8ba3oc68.apps.googleusercontent.com";
const DEFAULT_TV_CLIENT_SECRET = "SboVhoG9s0rNafixCSGGKXAT";
const DEVICE_CODE_URL = "https://www.youtube.com/o/oauth2/device/code";
const OAUTH_TOKEN_URL = "https://www.youtube.com/o/oauth2/token";
const OAUTH_SCOPE = "http://gdata.youtube.com https://www.googleapis.com/auth/youtube-paid-content";
const EXPIRY_BUFFER_MS = 5 * 60 * 1000;
const COOKIE_LEASE_TTL_MS = 25 * 60 * 1000;

export interface YoutubeAuthLease {
  source: "keys-api" | "refresh-token" | "cookie";
  keyId?: string;
  keyName?: string;
  authorization?: string;
  cookie?: string;
  visitorData?: string;
  poToken?: string;
  expiresAt: number;
}

interface KeysApiTakeResponse {
  provider?: string;
  id: string;
  name: string;
  use_count?: number;
  secrets: Record<string, string | undefined>;
}

interface OAuthTokenReply {
  access_token?: string;
  expires_in?: number;
  token_type?: string;
  refresh_token?: string;
  error?: string;
  error_description?: string;
}

let activeLease: YoutubeAuthLease | null = null;
let leasePool: YoutubeAuthLease[] = [];
let poolCursor = 0;
let poolDiscoveredAt = 0;
let poolFullyDiscovered = false;
let inFlightLease: Promise<YoutubeAuthLease | null> | null = null;
let runtimeRefreshToken = process.env.YT_REFRESH_TOKEN?.trim() || "";
const MAX_POOL_KEYS = 16;
const POOL_REDISCOVER_MS = 5 * 60 * 1000;

function oauthClientId(): string {
  return process.env.YT_OAUTH_CLIENT_ID?.trim() || DEFAULT_TV_CLIENT_ID;
}

function oauthClientSecret(): string {
  return process.env.YT_OAUTH_CLIENT_SECRET?.trim() || DEFAULT_TV_CLIENT_SECRET;
}

function keysApiConfig(): { url: string; token: string; provider: string } | null {
  const url = process.env.KEYS_API_URL?.trim().replace(/\/+$/, "");
  const token = process.env.KEYS_API_TOKEN?.trim();
  if (!url || !token) return null;
  const provider = process.env.KEYS_API_PROVIDER?.trim() || "youtube";
  return { url, token, provider };
}

export function hasAuthConfigured(): boolean {
  return Boolean(
    keysApiConfig() ||
      runtimeRefreshToken ||
      process.env.YT_COOKIE?.trim(),
  );
}

export function getAuthStatus() {
  const keys = keysApiConfig();
  const mode = keys
    ? "keys-api"
    : runtimeRefreshToken
      ? "refresh-token"
      : process.env.YT_COOKIE?.trim()
        ? "cookie"
        : "none";
  const active = prunePool();
  const sample = active[0] ?? activeLease;
  return {
    configured: mode !== "none",
    mode,
    keysApiProvider: keys?.provider ?? null,
    hasRefreshToken: Boolean(runtimeRefreshToken),
    poolSize: active.length,
    poolKeys: active.map((l) => l.keyName ?? l.keyId ?? l.source),
    activeLease: sample
      ? {
          source: sample.source,
          keyId: sample.keyId ?? null,
          keyName: sample.keyName ?? null,
          hasBearer: Boolean(sample.authorization),
          hasCookie: Boolean(sample.cookie),
          expiresAt: sample.expiresAt,
        }
      : null,
  };
}

function prunePool(): YoutubeAuthLease[] {
  const cutoff = Date.now() + 60_000;
  leasePool = leasePool.filter((l) => l.expiresAt > cutoff);
  if (leasePool.length === 0) {
    poolFullyDiscovered = false;
    poolCursor = 0;
  } else if (poolCursor >= leasePool.length) {
    poolCursor = 0;
  }
  return leasePool;
}

function upsertLease(lease: YoutubeAuthLease): { added: boolean } {
  prunePool();
  if (lease.keyId) {
    const idx = leasePool.findIndex((l) => l.keyId === lease.keyId);
    if (idx !== -1) {
      leasePool[idx] = lease;
      return { added: false };
    }
  }
  if (leasePool.length < MAX_POOL_KEYS) {
    leasePool.push(lease);
    return { added: true };
  }
  return { added: false };
}

function nextFromPool(): YoutubeAuthLease | null {
  const pool = prunePool();
  if (pool.length === 0) return null;
  const idx = poolCursor % pool.length;
  poolCursor = (idx + 1) % pool.length;
  const picked = pool[idx];
  activeLease = picked;
  return picked;
}

export async function warmAuthPool(): Promise<YoutubeAuthLease | null> {
  const keys = keysApiConfig();
  if (!keys) return getYoutubeAuth();

  let first: YoutubeAuthLease | null = null;
  for (let i = 0; i < MAX_POOL_KEYS; i += 1) {
    const lease = await acquireAuthLease();
    if (!lease) break;
    first ??= lease;
    const { added } = upsertLease(lease);
    if (!added || !lease.keyId) {
      poolFullyDiscovered = true;
      poolDiscoveredAt = Date.now();
      break;
    }
  }
  if (leasePool.length > 0) {
    poolFullyDiscovered = true;
    poolDiscoveredAt = Date.now();
    log.info("auth", "round-robin key pool ready", {
      count: leasePool.length,
      keys: leasePool.map((l) => l.keyName ?? l.keyId).join(","),
    });
  }
  return first;
}

export async function getYoutubeAuth(forceRefresh = false): Promise<YoutubeAuthLease | null> {
  const now = Date.now();
  const keys = keysApiConfig();
  if (!keys) {
    if (!forceRefresh && activeLease && now < activeLease.expiresAt - 60_000) {
      return activeLease;
    }
  } else {
    if (now - poolDiscoveredAt > POOL_REDISCOVER_MS) {
      poolFullyDiscovered = false;
    }
    if (!forceRefresh && poolFullyDiscovered && prunePool().length > 0) {
      return nextFromPool();
    }
    if (!forceRefresh && prunePool().length > 0 && inFlightLease) {
      return nextFromPool();
    }
  }

  if (!forceRefresh && inFlightLease) {
    return inFlightLease;
  }

  const task = acquireAuthLease()
    .then((lease) => {
      if (!lease) return nextFromPool();
      activeLease = lease;
      if (keys) {
        const { added } = upsertLease(lease);
        if (!added) {
          poolFullyDiscovered = true;
          poolDiscoveredAt = Date.now();
        }
        return lease;
      }
      return lease;
    })
    .finally(() => {
      if (inFlightLease === task) {
        inFlightLease = null;
      }
    });

  inFlightLease = task;
  return task;
}

export type AuthFailureKind = "COOKIE_DEAD" | "TOKEN_DEAD";

const reportedLeases = new WeakSet<YoutubeAuthLease>();

export async function reportAuthFailure(
  lease: YoutubeAuthLease | null,
  kind: AuthFailureKind,
  reason: string,
): Promise<void> {
  if (!lease) return;
  if (reportedLeases.has(lease)) return;
  reportedLeases.add(lease);

  if (activeLease && activeLease === lease) {
    activeLease = null;
  } else if (lease.keyId && activeLease?.keyId === lease.keyId) {
    activeLease = null;
  }
  leasePool = leasePool.filter((l) => l !== lease && (!lease.keyId || l.keyId !== lease.keyId));
  poolFullyDiscovered = false;

  const taggedReason = `[${kind}] ${reason}`.slice(0, 240);
  log.warn("auth", "credential rejected", {
    kind,
    source: lease.source,
    key: lease.keyName ?? lease.keyId,
    id: lease.keyId,
    reason: taggedReason,
  });

  const keys = keysApiConfig();
  if (lease.source === "keys-api" && lease.keyId && keys) {
    try {
      const res = await fetch(
        `${keys.url}/api/${encodeURIComponent(keys.provider)}/${encodeURIComponent(lease.keyId)}`,
        {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${keys.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            status: "flagged",
            reason: taggedReason,
          }),
          signal: AbortSignal.timeout(8_000),
        },
      );
      await res.body?.cancel().catch(() => {});
      if (!res.ok) {
        log.warn("auth", "keys-api flag request failed", {
          status: res.status,
          id: lease.keyId,
          kind,
        });
      }
    } catch (err) {
      log.warn("auth", "keys-api flag request error", {
        id: lease.keyId,
        kind,
        error: errMsg(err),
      });
    }
  }
}

export async function startDeviceOAuth(): Promise<{
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresIn: number;
  interval: number;
}> {
  const res = await fetch(DEVICE_CODE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: oauthClientId(),
      scope: OAUTH_SCOPE,
      device_id: crypto.randomUUID().replaceAll("-", ""),
      device_model: "ytlr::",
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json()) as {
    device_code?: string;
    user_code?: string;
    verification_url?: string;
    expires_in?: number;
    interval?: number;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !data.device_code || !data.user_code || !data.verification_url) {
    throw new ResolverError(
      data.error_description || data.error || `YouTube OAuth device/code HTTP ${res.status}`,
      502,
      "suspicious",
    );
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUrl: data.verification_url,
    expiresIn: data.expires_in ?? 1800,
    interval: data.interval ?? 5,
  };
}

export async function exchangeOrSetOAuthToken(opts: {
  deviceCode?: string;
  refreshToken?: string;
}): Promise<{
  refreshToken: string;
  expiresAt: number;
  tokenType: string;
}> {
  const body = opts.deviceCode
    ? {
        client_id: oauthClientId(),
        client_secret: oauthClientSecret(),
        code: opts.deviceCode,
        grant_type: "http://oauth.net/grant_type/device/1.0",
      }
    : opts.refreshToken
      ? {
          client_id: oauthClientId(),
          client_secret: oauthClientSecret(),
          refresh_token: opts.refreshToken,
          grant_type: "refresh_token",
        }
      : null;

  if (!body) {
    throw new ResolverError("provide device_code or refresh_token", 400, "common");
  }

  const res = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const reply = (await res.json().catch(() => ({}))) as OAuthTokenReply;
  if (!reply.access_token) {
    throw new ResolverError(
      reply.error_description || reply.error || `YouTube OAuth token HTTP ${res.status}`,
      reply.error === "authorization_pending" ? 428 : 400,
      "common",
    );
  }

  const finalRefresh = reply.refresh_token || opts.refreshToken;
  if (!finalRefresh) {
    throw new ResolverError("YouTube OAuth did not return a refresh_token", 502, "suspicious");
  }

  runtimeRefreshToken = finalRefresh;
  const tokenType = reply.token_type || "Bearer";
  const expiresAt = Date.now() + (reply.expires_in ?? 3600) * 1000;
  activeLease = {
    source: "refresh-token",
    authorization: `${tokenType} ${reply.access_token}`,
    expiresAt,
  };

  return { refreshToken: finalRefresh, expiresAt, tokenType };
}

async function acquireAuthLease(): Promise<YoutubeAuthLease | null> {
  const keys = keysApiConfig();
  if (keys) {
    try {
      const lease = await leaseFromKeysApi(keys);
      if (lease) {
        log.info("auth", "lease acquired", { source: "keys-api", key: lease.keyName ?? lease.keyId });
        return lease;
      }
    } catch (err) {
      log.warn("auth", "keys-api fetch failed", { error: errMsg(err) });
    }
  }

  if (runtimeRefreshToken) {
    try {
      const lease = await refreshFromToken(runtimeRefreshToken);
      log.info("auth", "token refreshed", { source: "refresh-token" });
      return lease;
    } catch (err) {
      log.warn("auth", "refresh_token failed", { error: errMsg(err) });
    }
  }

  const envCookie = process.env.YT_COOKIE?.trim();
  if (envCookie) {
    return {
      source: "cookie",
      cookie: envCookie,
      expiresAt: Date.now() + COOKIE_LEASE_TTL_MS,
    };
  }

  return null;
}

async function leaseFromKeysApi(keys: {
  url: string;
  token: string;
  provider: string;
}): Promise<YoutubeAuthLease | null> {
  const res = await fetch(`${keys.url}/api/${encodeURIComponent(keys.provider)}`, {
    headers: { Authorization: `Bearer ${keys.token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}${detail ? `: ${detail.slice(0, 120)}` : ""}`);
  }

  const row = (await res.json()) as KeysApiTakeResponse;
  const s = row.secrets ?? {};
  const cookie = s.cookie || s.cookies || undefined;
  const visitorData = s.visitor_data || s.visitorData || undefined;
  const poToken = s.po_token || s.poToken || undefined;

  let accessToken = s.access_token;
  let tokenType = s.token_type || "Bearer";
  const parsedExp = Date.parse(s.access_token_expires_at ?? "");
  let expiresAt = Number.isFinite(parsedExp) ? parsedExp : Date.now() + 30 * 60 * 1000;

  if ((!accessToken || expiresAt <= Date.now() + EXPIRY_BUFFER_MS) && s.refresh_token) {
    try {
      const refreshed = await refreshFromToken(s.refresh_token);
      accessToken = refreshed.authorization?.split(" ", 2)[1];
      tokenType = refreshed.authorization?.split(" ", 2)[0] || "Bearer";
      expiresAt = refreshed.expiresAt;
    } catch (err) {
      await reportAuthFailure(
        { source: "keys-api", keyId: row.id, keyName: row.name, expiresAt: 0 },
        "TOKEN_DEAD",
        `OAuth refresh failed: ${errMsg(err)}`,
      );
      throw err;
    }
  }

  if (!accessToken && !cookie) {
    await reportAuthFailure(
      { source: "keys-api", keyId: row.id, keyName: row.name, expiresAt: 0 },
      "TOKEN_DEAD",
      "key missing access_token and cookie",
    );
    return null;
  }

  return {
    source: "keys-api",
    keyId: row.id,
    keyName: row.name,
    authorization: accessToken ? `${tokenType} ${accessToken}` : undefined,
    cookie,
    visitorData,
    poToken,
    expiresAt: accessToken ? expiresAt : Date.now() + COOKIE_LEASE_TTL_MS,
  };
}

async function refreshFromToken(refreshToken: string): Promise<YoutubeAuthLease> {
  const res = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: oauthClientId(),
      client_secret: oauthClientSecret(),
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const reply = (await res.json().catch(() => ({}))) as OAuthTokenReply;
  if (!reply.access_token) {
    throw new Error(`OAuth refresh rejected: ${reply.error ?? `HTTP ${res.status}`}`);
  }
  if (reply.refresh_token && refreshToken === runtimeRefreshToken) {
    runtimeRefreshToken = reply.refresh_token;
  }
  const tokenType = reply.token_type || "Bearer";
  const expiresAt = Date.now() + (reply.expires_in ?? 3600) * 1000;
  return {
    source: "refresh-token",
    authorization: `${tokenType} ${reply.access_token}`,
    expiresAt,
  };
}
