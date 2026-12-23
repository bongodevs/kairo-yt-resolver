import { createHash } from "node:crypto";
import { reportAuthFailure, type YoutubeAuthLease } from "../auth/youtubeAuth.ts";
import { BoundedCache } from "../cache/bounded.ts";
import { ResolverError } from "../types.ts";
import { type ClientProfile, getDynamicWebConfig } from "./clients/index.ts";

export const INNERTUBE_BASE = "https://youtubei.googleapis.com/youtubei/v1";
export const MUSIC_INNERTUBE_BASE = "https://music.youtube.com/youtubei/v1";

const hostFlagsCache = new BoundedCache<{ value: string; expiresAt: number }>(
  "hostFlags",
  256,
  { expiresAt: (entry) => entry.expiresAt },
);

export async function fetchEncryptedHostFlags(
  videoId: string,
  visitorData?: string,
  embedUrl = "https://google.com",
): Promise<string | undefined> {
  const key = `${videoId}:${visitorData ?? ""}`;
  const hit = hostFlagsCache.get(key);
  if (hit) return hit.value;

  try {
    const res = await fetch(`https://www.youtube.com/embed/${encodeURIComponent(videoId)}?html5=1`, {
      headers: {
        Referer: embedUrl,
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
        ...(visitorData ? { "X-Goog-Visitor-Id": visitorData } : {}),
      },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return undefined;
    }
    const html = await res.text();
    const match = /"encryptedHostFlags"\s*:\s*"([^"]+)"/.exec(html);
    if (!match?.[1]) return undefined;

    hostFlagsCache.set(key, { value: match[1], expiresAt: Date.now() + 15 * 60 * 1000 });
    return match[1];
  } catch {
    return undefined;
  }
}

export async function buildRequestBody(
  client: ClientProfile,
  extra: {
    videoId?: string;
    query?: string;
    playlistId?: string;
    browseId?: string;
    continuation?: string;
    params?: string;
    poToken?: string;
    visitorData?: string;
    livingRoomPoTokenId?: string;
    sts?: string;
    reloadPlaybackContext?: unknown;
  },
): Promise<Record<string, unknown>> {
  const dyn = client.clientName === "WEB" ? await getDynamicWebConfig() : null;
  const visitorData = extra.visitorData ?? dyn?.visitorData;

  const encryptedHostFlags =
    client.fetchEncryptedHostFlags && extra.videoId
      ? await fetchEncryptedHostFlags(extra.videoId, visitorData, client.embedUrl)
      : undefined;

  const clientBlock: Record<string, unknown> = {
    clientName: client.clientName,
    clientVersion: dyn?.version ?? client.clientVersion,
    hl: "en",
    gl: "US",
    ...(client.androidSdkVersion ? { androidSdkVersion: client.androidSdkVersion } : {}),
    ...(client.clientScreen ? { clientScreen: client.clientScreen } : {}),
    ...(visitorData ? { visitorData } : {}),
    ...(extra.livingRoomPoTokenId
      ? { tvAppInfo: { livingRoomPoTokenId: extra.livingRoomPoTokenId } }
      : {}),
    ...client.extraClient,
  };

  const context: Record<string, unknown> = {
    client: clientBlock,
    user: { lockedSafetyMode: false },
    ...(client.clientScreen === "EMBED"
      ? {
          thirdParty: {
            embedUrl: client.embedUrl ?? "https://google.com",
            ...(encryptedHostFlags ? { encryptedHostFlags } : {}),
          },
        }
      : {}),
  };

  const body: Record<string, unknown> = {
    context,
    contentCheckOk: true,
    racyCheckOk: true,
    ...(client.omitBotguardData ? { attestationRequest: { omitBotguardData: true } } : {}),
    ...(extra.videoId ? { videoId: extra.videoId } : {}),
    ...(extra.query ? { query: extra.query } : {}),
    ...(extra.playlistId ? { playlistId: extra.playlistId } : {}),
    ...(extra.browseId ? { browseId: extra.browseId } : {}),
    ...(extra.continuation ? { continuation: extra.continuation } : {}),
    ...(extra.params ? { params: extra.params } : {}),
    ...(extra.poToken ? { serviceIntegrityDimensions: { poToken: extra.poToken } } : {}),
  };

  if (extra.sts || extra.reloadPlaybackContext) {
    body.playbackContext = {
      contentPlaybackContext: {
        ...(extra.sts ? { signatureTimestamp: Number.parseInt(extra.sts, 10) } : {}),
        html5Preference: "HTML5_PREF_WANTS",
      },
      ...(extra.reloadPlaybackContext ? { reloadPlaybackContext: extra.reloadPlaybackContext } : {}),
    };
  }

  return body;
}

function buildSapisidAuthorization(cookieHeader: string, origin: string): string | undefined {
  const ts = Math.floor(Date.now() / 1000);
  const cookies = new Map<string, string>();
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    cookies.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
  }
  const parts: string[] = [];
  for (const [scheme, key] of [
    ["SAPISIDHASH", "SAPISID"],
    ["SAPISID1PHASH", "__Secure-1PAPISID"],
    ["SAPISID3PHASH", "__Secure-3PAPISID"],
  ] as const) {
    const val = cookies.get(key);
    if (val) {
      const hash = createHash("sha1").update(`${ts} ${val} ${origin}`).digest("hex");
      parts.push(`${scheme} ${ts}_${hash}`);
    }
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function firstPartyUrl(url: string, origin: string): string {
  if (url.startsWith(INNERTUBE_BASE)) {
    return `${origin}/youtubei/v1${url.slice(INNERTUBE_BASE.length)}`;
  }
  if (url.startsWith(MUSIC_INNERTUBE_BASE)) {
    return `${origin}/youtubei/v1${url.slice(MUSIC_INNERTUBE_BASE.length)}`;
  }
  return url;
}

function extractLoggedInFlag(json: any): string | undefined {
  const services = json?.responseContext?.serviceTrackingParams;
  if (!Array.isArray(services)) return undefined;
  for (const svc of services) {
    for (const p of svc?.params ?? []) {
      if (p?.key === "logged_in" && typeof p.value === "string") {
        return p.value;
      }
    }
  }
  return undefined;
}

export async function postInnertube(
  url: string,
  client: ClientProfile,
  body: Record<string, unknown>,
  referer = client.origin ?? "https://www.youtube.com/",
  auth?: YoutubeAuthLease | null,
): Promise<any> {
  const clientVersion = String(
    (body?.context as { client?: { clientVersion?: unknown } } | undefined)?.client
      ?.clientVersion ?? client.clientVersion,
  );
  const origin = referer.replace(/\/$/, "");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": client.userAgent,
    "X-YouTube-Client-Name": client.numericId,
    "X-YouTube-Client-Version": clientVersion,
    Origin: origin,
    Referer: referer,
  };
  let targetUrl = url;
  if (client.supportsOAuth && auth?.authorization) {
    headers.Authorization = auth.authorization;
  }
  const sentCookie = Boolean(client.supportsCookie && auth?.cookie);
  if (sentCookie && auth?.cookie) {
    // First-party YouTube origins accept Cookie + SAPISIDHASH, whereas youtubei.googleapis.com rejects mismatched Origin.
    targetUrl = firstPartyUrl(url, origin);
    headers.Cookie = auth.cookie;
    if (!headers.Authorization) {
      const sapisidAuth = buildSapisidAuthorization(auth.cookie, origin);
      if (sapisidAuth) {
        headers.Authorization = sapisidAuth;
        headers["X-Origin"] = origin;
        headers["X-Goog-AuthUser"] = "0";
      }
    }
  }

  const res = await fetch(targetUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ResolverError(`InnerTube HTTP ${res.status}`, 502, "suspicious");
  }
  const json = await res.json();
  if (sentCookie && auth && extractLoggedInFlag(json) === "0") {
    void reportAuthFailure(
      auth,
      "COOKIE_DEAD",
      `${client.id}: YouTube cookie logged out (logged_in=0)`,
    ).catch(() => {});
  }
  return json;
}
