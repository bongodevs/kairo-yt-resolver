import { randomUUID } from "node:crypto";
import type { ClientProfile, OauthClientType } from "../innertube/clients/types.ts";
import { errMsg, log } from "../log.ts";
import { ResolverError } from "../types.ts";

export type AuthTarget = OauthClientType | "COOKIE";
export type AuthAvailability = Record<AuthTarget, boolean> & { configured: boolean };

let authDelegate: {
  availability: () => AuthAvailability;
  acquire: (target: AuthTarget, forceRefresh: boolean) => Promise<YoutubeAuthLease | null>;
  report: (lease: YoutubeAuthLease, kind: AuthFailureKind, reason: string) => Promise<void>;
} | undefined;

export function setAuthDelegate(delegate: NonNullable<typeof authDelegate>) {
  authDelegate = delegate;
}

const DEDICATED_PROVIDERS: Record<AuthTarget, string> = {
  TV: "youtube/tv",
  VR: "youtube/vr",
  COOKIE: "youtube/cookie",
};

function providerPath(provider: string): string {
  return provider.split("/").map(encodeURIComponent).join("/");
}

// Public YouTube TV and Android VR OAuth clients (overrideable via env).
const DEFAULT_TV_CLIENT_ID =
  "861556708454-d6dlm3lh05idd8npek18k6be8ba3oc68.apps.googleusercontent.com";
const DEFAULT_TV_CLIENT_SECRET = "SboVhoG9s0rNafixCSGGKXAT";
const DEFAULT_TV_SCOPE =
  "http://gdata.youtube.com https://www.googleapis.com/auth/youtube-paid-content";
const DEFAULT_TV_DEVICE_MODEL = "ytlr::";

const DEFAULT_VR_CLIENT_ID =
  "652469312169-4lvs9bnhr9lpns9v451j5oivd81vjvu1.apps.googleusercontent.com";
const DEFAULT_VR_CLIENT_SECRET = "3fTWrBJI5Uojm1TK7_iJCW5Z";
const DEFAULT_VR_SCOPE = "https://www.googleapis.com/auth/youtube";
const DEFAULT_VR_DEVICE_MODEL = "PICO4";

const DEVICE_CODE_URL = "https://www.youtube.com/o/oauth2/device/code";
const OAUTH_TOKEN_URL = "https://www.youtube.com/o/oauth2/token";
const EXPIRY_BUFFER_MS = 5 * 60 * 1000;
const COOKIE_LEASE_TTL_MS = 25 * 60 * 1000;
const MAX_POOL_KEYS = 16;
const POOL_REDISCOVER_MS = 5 * 60 * 1000;

export interface YoutubeAuthLease {
  source: "keys-api" | "refresh-token" | "cookie";
  oauthClient?: OauthClientType;
  authTarget?: AuthTarget;
  keysApiProvider?: string;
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
  cookie_expired?: boolean;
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

interface AuthTargetState {
  activeLease: YoutubeAuthLease | null;
  leasePool: YoutubeAuthLease[];
  poolCursor: number;
  poolDiscoveredAt: number;
  poolFullyDiscovered: boolean;
  inFlightLease: Promise<YoutubeAuthLease | null> | null;
  runtimeRefreshTokenOverride?: string;
  dedicatedCheckedAt: number;
  dedicatedFound: boolean;
  sharedCheckedAt: number;
  sharedFound: boolean;
}

function createTargetState(): AuthTargetState {
  return {
    activeLease: null,
    leasePool: [],
    poolCursor: 0,
    poolDiscoveredAt: 0,
    poolFullyDiscovered: false,
    inFlightLease: null,
    dedicatedCheckedAt: 0,
    dedicatedFound: false,
    sharedCheckedAt: 0,
    sharedFound: false,
  };
}

const targetStates: Record<AuthTarget, AuthTargetState> = {
  TV: createTargetState(),
  VR: createTargetState(),
  COOKIE: createTargetState(),
};

export function normalizeOauthClient(raw?: string | null): OauthClientType {
  const normalized = raw?.trim().toUpperCase();
  if (!normalized || normalized === "TV" || normalized === "TVHTML5") {
    return "TV";
  }
  if (normalized === "VR" || normalized === "ANDROID_VR") {
    return "VR";
  }
  throw new ResolverError(`Unknown OAuth client: ${raw}`, 400, "common");
}

function oauthClientConfig(client: OauthClientType) {
  if (client === "VR") {
    return {
      clientId: DEFAULT_VR_CLIENT_ID,
      clientSecret: DEFAULT_VR_CLIENT_SECRET,
      scope: DEFAULT_VR_SCOPE,
      deviceModel: DEFAULT_VR_DEVICE_MODEL,
    };
  }
  return {
    clientId: process.env.YT_OAUTH_CLIENT_ID?.trim() || DEFAULT_TV_CLIENT_ID,
    clientSecret: process.env.YT_OAUTH_CLIENT_SECRET?.trim() || DEFAULT_TV_CLIENT_SECRET,
    scope: DEFAULT_TV_SCOPE,
    deviceModel: DEFAULT_TV_DEVICE_MODEL,
  };
}

function getRefreshToken(client: OauthClientType): string {
  const state = targetStates[client];
  if (state.runtimeRefreshTokenOverride !== undefined) {
    return state.runtimeRefreshTokenOverride;
  }
  return client === "VR"
    ? process.env.YT_VR_REFRESH_TOKEN?.trim() || ""
    : process.env.YT_REFRESH_TOKEN?.trim() || "";
}

function keysApiBase(): { url: string; token: string; sharedProvider: string } | null {
  const url = process.env.KEYS_API_URL?.trim().replace(/\/+$/, "");
  const token = process.env.KEYS_API_TOKEN?.trim();
  if (!url || !token) return null;
  const sharedProvider = process.env.KEYS_API_PROVIDER?.trim() || "youtube";
  return { url, token, sharedProvider };
}

function probedEmpty(checkedAt: number, found: boolean): boolean {
  if (found) return false;
  return checkedAt > 0 && Date.now() - checkedAt < POOL_REDISCOVER_MS;
}

function dedicatedProbedEmpty(target: AuthTarget): boolean {
  const s = targetStates[target];
  return probedEmpty(s.dedicatedCheckedAt, s.dedicatedFound);
}

function sharedProbedEmpty(target: AuthTarget): boolean {
  const s = targetStates[target];
  return probedEmpty(s.sharedCheckedAt, s.sharedFound);
}

export function hasAuthConfigured(): boolean {
  if (authDelegate) return authDelegate.availability().configured;
  return Boolean(
    keysApiBase() ||
      getRefreshToken("TV") ||
      getRefreshToken("VR") ||
      process.env.YT_COOKIE?.trim(),
  );
}

export function hasAuthConfiguredFor(
  profile: Pick<ClientProfile, "supportsOAuth" | "oauthClient" | "supportsCookie">,
  mode?: "oauth" | "cookie",
): boolean {
  if (authDelegate) {
    const availability = authDelegate.availability();
    return Boolean(
      (mode !== "cookie" && profile.supportsOAuth && availability[profile.oauthClient ?? "TV"]) ||
      (mode !== "oauth" && profile.supportsCookie && availability.COOKIE),
    );
  }
  const keys = keysApiBase();
  if (mode !== "cookie" && profile.supportsOAuth) {
    const oauthClient = profile.oauthClient ?? "TV";
    if (
      getRefreshToken(oauthClient) ||
      prunePool(oauthClient).length > 0 ||
      Boolean(targetStates[oauthClient].activeLease)
    ) {
      return true;
    }
    if (keys && (!dedicatedProbedEmpty(oauthClient) || !sharedProbedEmpty(oauthClient))) {
      return true;
    }
  }
  if (mode !== "oauth" && profile.supportsCookie) {
    if (
      process.env.YT_COOKIE?.trim() ||
      prunePool("COOKIE").length > 0 ||
      Boolean(targetStates.COOKIE.activeLease)
    ) {
      return true;
    }
    if (keys && (!dedicatedProbedEmpty("COOKIE") || !sharedProbedEmpty("COOKIE"))) {
      return true;
    }
  }
  return false;
}

export function getAuthAvailability(): AuthAvailability {
  return {
    configured: hasAuthConfigured(),
    TV: hasAuthConfiguredFor({ supportsOAuth: true, oauthClient: "TV" }),
    VR: hasAuthConfiguredFor({ supportsOAuth: true, oauthClient: "VR" }),
    COOKIE: hasAuthConfiguredFor({ supportsCookie: true }),
  };
}

export function getTargetAuthStatus(target: AuthTarget) {
  const state = targetStates[target];
  const keys = keysApiBase();
  const refresh = target === "COOKIE" ? "" : getRefreshToken(target);
  const hasCookie = target === "COOKIE" && Boolean(process.env.YT_COOKIE?.trim());
  const active = prunePool(target);
  const now = Date.now();
  const sample =
    active[0] ??
    (state.activeLease && state.activeLease.expiresAt > now + 60_000 ? state.activeLease : null);

  const keysAvailable =
    Boolean(keys) && (!dedicatedProbedEmpty(target) || !sharedProbedEmpty(target));
  const mode: string = sample?.source
    ? sample.source
    : refresh
      ? "refresh-token"
      : hasCookie
        ? "cookie"
        : keysAvailable
          ? "keys-api"
          : "none";

  return {
    configured: mode !== "none",
    mode,
    keysApiProvider:
      sample?.keysApiProvider ??
      (state.dedicatedFound ? DEDICATED_PROVIDERS[target] : keys ? keys.sharedProvider : null),
    hasRefreshToken: Boolean(refresh),
    poolSize: active.length,
    poolKeys: active.map((l) => l.keyName ?? l.keyId ?? l.source),
    activeLease: sample
      ? {
          source: sample.source,
          oauthClient: sample.oauthClient ?? (target === "COOKIE" ? undefined : target),
          keyId: sample.keyId ?? null,
          keyName: sample.keyName ?? null,
          hasBearer: Boolean(sample.authorization),
          hasCookie: Boolean(sample.cookie),
          expiresAt: sample.expiresAt,
        }
      : null,
  };
}

export function getAuthStatus() {
  const tv = getTargetAuthStatus("TV");
  const vr = getTargetAuthStatus("VR");
  const cookie = getTargetAuthStatus("COOKIE");
  const primary = tv.configured ? tv : vr.configured ? vr : cookie;
  return {
    configured: tv.configured || vr.configured || cookie.configured,
    mode: primary.mode,
    keysApiProvider: primary.keysApiProvider,
    hasRefreshToken: tv.hasRefreshToken,
    hasVrRefreshToken: vr.hasRefreshToken,
    poolSize: tv.poolSize + vr.poolSize + cookie.poolSize,
    poolKeys: [...tv.poolKeys, ...vr.poolKeys, ...cookie.poolKeys],
    activeLease: primary.activeLease,
    clients: { TV: tv, VR: vr, COOKIE: cookie },
  };
}

function prunePool(target: AuthTarget): YoutubeAuthLease[] {
  const state = targetStates[target];
  const cutoff = Date.now() + 60_000;
  state.leasePool = state.leasePool.filter((l) => l.expiresAt > cutoff);
  if (state.leasePool.length === 0) {
    state.poolFullyDiscovered = false;
    state.poolCursor = 0;
  } else if (state.poolCursor >= state.leasePool.length) {
    state.poolCursor = 0;
  }
  return state.leasePool;
}

function upsertLease(target: AuthTarget, lease: YoutubeAuthLease): { added: boolean } {
  const state = targetStates[target];
  prunePool(target);
  if (lease.keyId) {
    const idx = state.leasePool.findIndex((l) => l.keyId === lease.keyId);
    if (idx !== -1) {
      state.leasePool[idx] = lease;
      return { added: false };
    }
  }
  if (state.leasePool.length < MAX_POOL_KEYS) {
    state.leasePool.push(lease);
    return { added: true };
  }
  return { added: false };
}

function nextFromPool(target: AuthTarget): YoutubeAuthLease | null {
  const state = targetStates[target];
  const pool = prunePool(target);
  if (pool.length === 0) return null;
  const idx = state.poolCursor % pool.length;
  state.poolCursor = (idx + 1) % pool.length;
  const picked = pool[idx];
  state.activeLease = picked;
  return picked;
}

async function warmTargetPool(target: AuthTarget): Promise<YoutubeAuthLease | null> {
  const keys = keysApiBase();
  if (!keys) {
    if (target === "VR" && !getRefreshToken("VR")) return null;
    if (target === "COOKIE" && !process.env.YT_COOKIE?.trim()) return null;
    return getYoutubeAuth(target);
  }

  const state = targetStates[target];
  let first: YoutubeAuthLease | null = null;
  for (let i = 0; i < MAX_POOL_KEYS; i += 1) {
    const lease = await acquireAuthLease(target);
    if (!lease) break;
    first ??= lease;
    const { added } = upsertLease(target, lease);
    if (!added || !lease.keyId) {
      state.poolFullyDiscovered = true;
      state.poolDiscoveredAt = Date.now();
      break;
    }
  }
  if (state.leasePool.length > 0) {
    state.poolFullyDiscovered = true;
    state.poolDiscoveredAt = Date.now();
    log.info("auth", "round-robin key pool ready", {
      target,
      count: state.leasePool.length,
      keys: state.leasePool.map((l) => l.keyName ?? l.keyId).join(","),
    });
  }
  return first;
}

export async function warmAuthPool(): Promise<YoutubeAuthLease | null> {
  const results = await Promise.allSettled([
    warmTargetPool("TV"),
    warmTargetPool("VR"),
    warmTargetPool("COOKIE"),
  ]);
  for (const res of results) {
    if (res.status === "fulfilled" && res.value) {
      return res.value;
    }
  }
  return null;
}

export async function getYoutubeAuth(
  targetOrForce: AuthTarget | boolean = "TV",
  forceRefreshArg = false,
): Promise<YoutubeAuthLease | null> {
  const target: AuthTarget = typeof targetOrForce === "boolean" ? "TV" : targetOrForce;
  const forceRefresh = typeof targetOrForce === "boolean" ? targetOrForce : forceRefreshArg;
  if (authDelegate) return authDelegate.acquire(target, forceRefresh);
  const state = targetStates[target];
  const now = Date.now();

  const keys = keysApiBase();
  const keysActive =
    Boolean(keys) && (!dedicatedProbedEmpty(target) || !sharedProbedEmpty(target));
  const usesKeysPool = Boolean(keysActive || prunePool(target).length > 0);

  if (!usesKeysPool) {
    if (!forceRefresh && state.activeLease && now < state.activeLease.expiresAt - 60_000) {
      return state.activeLease;
    }
  } else {
    if (now - state.poolDiscoveredAt > POOL_REDISCOVER_MS) {
      state.poolFullyDiscovered = false;
    }
    if (!forceRefresh && state.poolFullyDiscovered && prunePool(target).length > 0) {
      return nextFromPool(target);
    }
    if (!forceRefresh && prunePool(target).length > 0 && state.inFlightLease) {
      return nextFromPool(target);
    }
  }

  if (!forceRefresh && state.inFlightLease) {
    return state.inFlightLease;
  }

  const task = acquireAuthLease(target)
    .then((lease) => {
      if (!lease) return nextFromPool(target);
      state.activeLease = lease;
      if (lease.source === "keys-api") {
        const { added } = upsertLease(target, lease);
        if (!added) {
          state.poolFullyDiscovered = true;
          state.poolDiscoveredAt = Date.now();
        }
      }
      return lease;
    })
    .finally(() => {
      if (state.inFlightLease === task) {
        state.inFlightLease = null;
      }
    });

  state.inFlightLease = task;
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
  if (authDelegate) return authDelegate.report(lease, kind, reason);
  if (reportedLeases.has(lease)) return;
  reportedLeases.add(lease);

  const targetsToClean: AuthTarget[] =
    kind === "COOKIE_DEAD"
      ? ["COOKIE"]
      : lease.authTarget
        ? [lease.authTarget]
        : lease.oauthClient
          ? [lease.oauthClient]
          : ["TV", "VR", "COOKIE"];

  for (const target of targetsToClean) {
    const state = targetStates[target];
    if (state.activeLease === lease || (lease.keyId && state.activeLease?.keyId === lease.keyId)) {
      state.activeLease = null;
    }
    state.leasePool = state.leasePool.filter(
      (l) => l !== lease && (!lease.keyId || l.keyId !== lease.keyId),
    );
    state.poolFullyDiscovered = false;
  }

  if (kind === "COOKIE_DEAD" && lease.keyId) {
    for (const target of ["TV", "VR"] as const) {
      const state = targetStates[target];
      if (state.activeLease?.keyId === lease.keyId) state.activeLease.cookie = undefined;
      for (const l of state.leasePool) {
        if (l.keyId === lease.keyId) l.cookie = undefined;
      }
    }
  }

  const taggedReason = `[${kind}] ${reason}`.slice(0, 240);
  log.warn("auth", "credential rejected", {
    kind,
    target: lease.authTarget ?? lease.oauthClient,
    source: lease.source,
    key: lease.keyName ?? lease.keyId,
    id: lease.keyId,
    reason: taggedReason,
  });

  const keys = keysApiBase();
  const provider = lease.keysApiProvider ?? keys?.sharedProvider;
  if (lease.source === "keys-api" && lease.keyId && keys && provider) {
    try {
      const res = await fetch(
        `${keys.url}/api/${providerPath(provider)}/${encodeURIComponent(lease.keyId)}`,
        {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${keys.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(
            kind === "COOKIE_DEAD"
              ? { cookie_expired: true, reason: taggedReason }
              : { status: "flagged", reason: taggedReason },
          ),
          signal: AbortSignal.timeout(8_000),
        },
      );
      await res.body?.cancel().catch(() => {});
      if (!res.ok) {
        log.warn("auth", "keys-api flag request failed", {
          status: res.status,
          id: lease.keyId,
          provider,
          kind,
        });
      }
    } catch (err) {
      log.warn("auth", "keys-api flag request error", {
        id: lease.keyId,
        provider,
        kind,
        error: errMsg(err),
      });
    }
  }
}

export async function startDeviceOAuth(client: OauthClientType = "TV"): Promise<{
  client: OauthClientType;
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresIn: number;
  interval: number;
}> {
  const cfg = oauthClientConfig(client);
  const res = await fetch(DEVICE_CODE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: cfg.clientId,
      scope: cfg.scope,
      device_id: randomUUID().replace(/-/g, ""),
      device_model: cfg.deviceModel,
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
    client,
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUrl: data.verification_url,
    expiresIn: data.expires_in ?? 1800,
    interval: data.interval ?? 5,
  };
}

export async function exchangeOrSetOAuthToken(opts: {
  client?: OauthClientType;
  deviceCode?: string;
  refreshToken?: string;
}): Promise<{
  client: OauthClientType;
  refreshToken: string;
  expiresAt: number;
  tokenType: string;
}> {
  const client = opts.client ?? "TV";
  const cfg = oauthClientConfig(client);
  const body = opts.deviceCode
    ? {
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        code: opts.deviceCode,
        grant_type: "http://oauth.net/grant_type/device/1.0",
      }
    : opts.refreshToken
      ? {
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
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

  const state = targetStates[client];
  state.runtimeRefreshTokenOverride = finalRefresh;
  const tokenType = reply.token_type || "Bearer";
  const expiresAt = Date.now() + (reply.expires_in ?? 3600) * 1000;
  state.activeLease = {
    source: "refresh-token",
    oauthClient: client,
    authTarget: client,
    authorization: `${tokenType} ${reply.access_token}`,
    expiresAt,
  };

  return { client, refreshToken: finalRefresh, expiresAt, tokenType };
}

async function acquireAuthLease(target: AuthTarget): Promise<YoutubeAuthLease | null> {
  const keys = keysApiBase();
  if (keys) {
    const dedicatedProvider = DEDICATED_PROVIDERS[target];
    if (!dedicatedProbedEmpty(target)) {
      try {
        const lease = await leaseFromKeysApi(
          { url: keys.url, token: keys.token, provider: dedicatedProvider, dedicated: true },
          target,
        );
        if (lease) {
          targetStates[target].dedicatedFound = true;
          log.info("auth", "lease acquired", {
            target,
            source: "keys-api",
            provider: dedicatedProvider,
            key: lease.keyName ?? lease.keyId,
          });
          return lease;
        }
        targetStates[target].dedicatedCheckedAt = Date.now();
      } catch (err) {
        log.warn("auth", "keys-api fetch failed", {
          target,
          provider: dedicatedProvider,
          error: errMsg(err),
        });
      }
    }

    if (!sharedProbedEmpty(target)) {
      try {
        const lease = await leaseFromKeysApi(
          { url: keys.url, token: keys.token, provider: keys.sharedProvider, dedicated: false },
          target,
        );
        if (lease) {
          targetStates[target].sharedFound = true;
          log.info("auth", "lease acquired", {
            target,
            source: "keys-api",
            provider: keys.sharedProvider,
            key: lease.keyName ?? lease.keyId,
          });
          return lease;
        }
        targetStates[target].sharedCheckedAt = Date.now();
      } catch (err) {
        log.warn("auth", "keys-api fetch failed", {
          target,
          provider: keys.sharedProvider,
          error: errMsg(err),
        });
      }
    }
  }

  if (target === "TV" || target === "VR") {
    const refreshToken = getRefreshToken(target);
    if (refreshToken) {
      try {
        const lease = await refreshFromToken(refreshToken, target);
        log.info("auth", "token refreshed", { client: target, source: "refresh-token" });
        return lease;
      } catch (err) {
        log.warn("auth", "refresh_token failed", { client: target, error: errMsg(err) });
      }
    }
  }

  if (target === "COOKIE") {
    const envCookie = process.env.YT_COOKIE?.trim();
    if (envCookie) {
      return {
        source: "cookie",
        authTarget: "COOKIE",
        cookie: envCookie,
        expiresAt: Date.now() + COOKIE_LEASE_TTL_MS,
      };
    }
  }

  return null;
}

async function resolveKeysApiOAuthToken(
  client: OauthClientType,
  authTarget: AuthTarget,
  keys: { url: string; token: string; provider: string },
  row: KeysApiTakeResponse,
  opts: {
    accessToken?: string;
    tokenType?: string;
    expiresAtRaw?: string;
    refreshToken?: string;
  },
): Promise<{ authorization: string; expiresAt: number } | undefined> {
  const accessToken = opts.accessToken;
  const tokenType = opts.tokenType || "Bearer";
  const parsedExp = Date.parse(opts.expiresAtRaw ?? "");
  const expiresAt = Number.isFinite(parsedExp) ? parsedExp : Date.now() + 30 * 60 * 1000;

  if ((!accessToken || expiresAt <= Date.now() + EXPIRY_BUFFER_MS) && opts.refreshToken) {
    try {
      const refreshed = await refreshFromToken(opts.refreshToken, client);
      return {
        authorization: refreshed.authorization!,
        expiresAt: refreshed.expiresAt,
      };
    } catch (err) {
      await reportAuthFailure(
        {
          source: "keys-api",
          oauthClient: client,
          authTarget,
          keysApiProvider: keys.provider,
          keyId: row.id,
          keyName: row.name,
          expiresAt: 0,
        },
        "TOKEN_DEAD",
        `${client} OAuth refresh failed: ${errMsg(err)}`,
      );
      throw err;
    }
  }

  return accessToken ? { authorization: `${tokenType} ${accessToken}`, expiresAt } : undefined;
}

async function leaseFromKeysApi(
  keys: { url: string; token: string; provider: string; dedicated: boolean },
  requestedTarget: AuthTarget,
): Promise<YoutubeAuthLease | null> {
  const res = await fetch(`${keys.url}/api/${providerPath(keys.provider)}`, {
    headers: { Authorization: `Bearer ${keys.token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    // 404 (unknown_provider) or 503 (no_working_keys / provider_disabled) simply means that pool isn't populated.
    if (res.status === 404 || res.status === 503) {
      return null;
    }
    const detail = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}${detail ? `: ${detail.slice(0, 120)}` : ""}`);
  }

  const row = (await res.json()) as KeysApiTakeResponse;
  const s = row.secrets ?? {};
  const cookieExpired =
    row.cookie_expired === true || s.cookie_expired === "true" || s.cookie_expired === "1";
  const rawCookie = s.cookie || s.cookies || undefined;
  const cookie = cookieExpired ? undefined : rawCookie;
  const visitorData = s.visitor_data || s.visitorData || undefined;
  const poToken = s.po_token || s.poToken || undefined;
  const declaredClient = (s.client || s.oauth_client || s.client_type || "").trim().toUpperCase();
  const isDeclaredVr = declaredClient === "VR" || declaredClient === "ANDROID_VR";

  if (keys.dedicated) {
    if (requestedTarget === "COOKIE") {
      if (!cookie) {
        await reportAuthFailure(
          {
            source: "keys-api",
            authTarget: "COOKIE",
            keysApiProvider: keys.provider,
            keyId: row.id,
            keyName: row.name,
            expiresAt: 0,
          },
          "COOKIE_DEAD",
          "cookie key missing cookie header",
        );
        return null;
      }
      return {
        source: "keys-api",
        authTarget: "COOKIE",
        keysApiProvider: keys.provider,
        keyId: row.id,
        keyName: row.name,
        cookie,
        visitorData,
        poToken,
        expiresAt: Date.now() + COOKIE_LEASE_TTL_MS,
      };
    }

    const auth = await resolveKeysApiOAuthToken(requestedTarget, requestedTarget, keys, row, {
      accessToken:
        requestedTarget === "VR"
          ? s.vr_access_token || s.vrAccessToken || s.access_token
          : s.access_token,
      tokenType: requestedTarget === "VR" ? s.vr_token_type || s.token_type : s.token_type,
      expiresAtRaw:
        requestedTarget === "VR"
          ? s.vr_access_token_expires_at || s.access_token_expires_at
          : s.access_token_expires_at,
      refreshToken:
        requestedTarget === "VR"
          ? s.vr_refresh_token || s.vrRefreshToken || s.refresh_token
          : s.refresh_token,
    });
    if (!auth) {
      await reportAuthFailure(
        {
          source: "keys-api",
          oauthClient: requestedTarget,
          authTarget: requestedTarget,
          keysApiProvider: keys.provider,
          keyId: row.id,
          keyName: row.name,
          expiresAt: 0,
        },
        "TOKEN_DEAD",
        `${requestedTarget} key missing access_token and refresh_token`,
      );
      return null;
    }
    return {
      source: "keys-api",
      oauthClient: requestedTarget,
      authTarget: requestedTarget,
      keysApiProvider: keys.provider,
      keyId: row.id,
      keyName: row.name,
      authorization: auth.authorization,
      visitorData,
      poToken,
      expiresAt: auth.expiresAt,
    };
  }

  // Shared provider: route tokens by `client` tag and/or `vr_*` fields so TV and VR never mix.
  const hasExplicitVr = Boolean(
    isDeclaredVr ||
      s.vr_refresh_token ||
      s.vrRefreshToken ||
      s.vr_access_token ||
      s.vrAccessToken,
  );

  let vrLease: YoutubeAuthLease | null = null;
  if (hasExplicitVr) {
    const vrAuth = await resolveKeysApiOAuthToken("VR", "VR", keys, row, {
      accessToken: s.vr_access_token || s.vrAccessToken || (isDeclaredVr ? s.access_token : undefined),
      tokenType: s.vr_token_type || s.token_type,
      expiresAtRaw: s.vr_access_token_expires_at || s.access_token_expires_at,
      refreshToken:
        s.vr_refresh_token || s.vrRefreshToken || (isDeclaredVr ? s.refresh_token : undefined),
    });
    if (vrAuth) {
      vrLease = {
        source: "keys-api",
        oauthClient: "VR",
        authTarget: "VR",
        keysApiProvider: keys.provider,
        keyId: row.id,
        keyName: row.name,
        authorization: vrAuth.authorization,
        visitorData,
        poToken,
        expiresAt: vrAuth.expiresAt,
      };
      targetStates.VR.sharedFound = true;
      upsertLease("VR", vrLease);
    }
  }

  const tvAuth = isDeclaredVr
    ? undefined
    : await resolveKeysApiOAuthToken("TV", "TV", keys, row, {
        accessToken: s.access_token,
        tokenType: s.token_type,
        expiresAtRaw: s.access_token_expires_at,
        refreshToken: s.refresh_token,
      });

  const tvLease: YoutubeAuthLease | null = tvAuth
    ? {
        source: "keys-api",
        oauthClient: "TV",
        authTarget: "TV",
        keysApiProvider: keys.provider,
        keyId: row.id,
        keyName: row.name,
        authorization: tvAuth.authorization,
        cookie,
        visitorData,
        poToken,
        expiresAt: tvAuth.expiresAt,
      }
    : null;

  const cookieLease: YoutubeAuthLease | null = cookie
    ? {
        source: "keys-api",
        authTarget: "COOKIE",
        keysApiProvider: keys.provider,
        keyId: row.id,
        keyName: row.name,
        cookie,
        visitorData,
        poToken,
        expiresAt: Date.now() + COOKIE_LEASE_TTL_MS,
      }
    : null;

  if (tvLease) {
    targetStates.TV.sharedFound = true;
    if (requestedTarget !== "TV") upsertLease("TV", tvLease);
  }
  if (cookieLease) {
    targetStates.COOKIE.sharedFound = true;
    if (requestedTarget !== "COOKIE") upsertLease("COOKIE", cookieLease);
  }

  if (requestedTarget === "VR") return vrLease;
  if (requestedTarget === "COOKIE") return cookieLease;
  if (tvLease) return tvLease;

  if (!vrLease && !cookieLease) {
    await reportAuthFailure(
      {
        source: "keys-api",
        oauthClient: "TV",
        authTarget: "TV",
        keysApiProvider: keys.provider,
        keyId: row.id,
        keyName: row.name,
        expiresAt: 0,
      },
      "TOKEN_DEAD",
      "key missing access_token and cookie",
    );
  }
  return null;
}

async function refreshFromToken(
  refreshToken: string,
  client: OauthClientType = "TV",
): Promise<YoutubeAuthLease> {
  const cfg = oauthClientConfig(client);
  const res = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const reply = (await res.json().catch(() => ({}))) as OAuthTokenReply;
  if (!reply.access_token) {
    throw new Error(`OAuth refresh rejected: ${reply.error ?? `HTTP ${res.status}`}`);
  }
  if (reply.refresh_token && refreshToken === getRefreshToken(client)) {
    targetStates[client].runtimeRefreshTokenOverride = reply.refresh_token;
  }
  const tokenType = reply.token_type || "Bearer";
  const expiresAt = Date.now() + (reply.expires_in ?? 3600) * 1000;
  return {
    source: "refresh-token",
    oauthClient: client,
    authTarget: client,
    authorization: `${tokenType} ${reply.access_token}`,
    expiresAt,
  };
}

/** Reset internal auth pools/state (intended for unit tests). */
export function resetAuthStateForTest(): void {
  targetStates.TV = createTargetState();
  targetStates.VR = createTargetState();
  targetStates.COOKIE = createTargetState();
}
