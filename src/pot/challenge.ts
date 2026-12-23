import { getChallenge } from "bgutils-js/botguard";
import type { IBotguardClientSideBgChallenge } from "bgutils-js/shared-types";
import { parseLooseJSON } from "bgutils-js/utils";
import { defaultFetch, type FetchLike } from "../fetch.ts";
import { log } from "../log.ts";

const YOUTUBE_ORIGIN = "https://www.youtube.com";
const TV_CONFIG_ENDPOINT =
  "https://www.youtube.com/tv_config?action_get_config=true&client=lb4&theme=cl";
const CHALLENGE_REQUEST_KEY = "O43z0dpjhgX20SCx4KAo";
const WEB_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36(KHTML, like Gecko)";
const TV_USER_AGENT =
  "Mozilla/5.0 (Linux arm64-v8a; Android 10) Cobalt/25.lts.30.1034958-gold (unlike Gecko) v8/8.8.278.17-jit gles Starboard/15, Sony_ATV_sdm845_13140765/52.1.C.0.268 (KDDI, SOV38) com.google.android.youtube.tv/5.30.301";
const ATT_CLIENT_VERSION = "2.20260227.01.00";
const SCRIPT_TIMEOUT_MS = 15_000;
const VISITOR_VALIDITY_MS = 60 * 60 * 1000;

let timezoneWarned = false;

export type ChallengeSource = "home" | "att_eacr" | "att/get" | "tv_config" | "waa";

export interface WireChallenge {
  messageId?: string;
  program?: string;
  globalName?: string;
  interpreterHash?: string;
  clientExperimentsStateBlob?: string;
  interpreterJavascript?: {
    privateDoNotAccessOrElseSafeScriptWrappedValue?: string | null;
    privateDoNotAccessOrElseTrustedResourceUrlWrappedValue?: string | null;
  };
  interpreterUrl?: {
    privateDoNotAccessOrElseTrustedResourceUrlWrappedValue?: string | null;
  };
}

export interface ChallengeResult {
  challenge: IBotguardClientSideBgChallenge;
  requestKey: string;
  source: ChallengeSource;
  visitorData?: string;
  eacrToken?: string;
}

interface AttestationPiece {
  bgChallenge?: WireChallenge;
  eacrToken?: string;
}

function parseObjectLiteral(raw: string): Record<string, unknown> | null {
  try {
    return parseLooseJSON(raw);
  } catch {
    return null;
  }
}

function readObjectAt(text: string, openBrace: number): string | null {
  if (text[openBrace] !== "{") return null;
  let depth = 0;
  let quote: string | null = null;
  for (let i = openBrace; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(openBrace, i + 1);
    }
  }
  return null;
}

function readCallArguments(text: string, start: number): { args: string[]; end: number } | null {
  const args: string[] = [];
  let argStart = start;
  let parens = 0;
  let braces = 0;
  let brackets = 0;
  let quote: string | null = null;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "(") {
      parens++;
    } else if (ch === ")") {
      if (parens === 0 && braces === 0 && brackets === 0) {
        args.push(text.slice(argStart, i).trim());
        return { args, end: i };
      }
      parens--;
    } else if (ch === "{") {
      braces++;
    } else if (ch === "}") {
      braces = Math.max(0, braces - 1);
    } else if (ch === "[") {
      brackets++;
    } else if (ch === "]") {
      brackets = Math.max(0, brackets - 1);
    } else if (ch === "," && parens === 0 && braces === 0 && brackets === 0) {
      args.push(text.slice(argStart, i).trim());
      argStart = i + 1;
    }
  }
  return null;
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function readConfigValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    if (raw.trim().startsWith("{")) {
      const parsed = parseObjectLiteral(raw);
      if (parsed) return parsed;
    }
    return stripQuotes(raw);
  }
}

/** Collects all inline `ytcfg.set(...)` assignments from a YouTube HTML document. */
export function readYoutubeConfig(html: string): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  const needle = "ytcfg.set(";
  let cursor = 0;
  for (;;) {
    const index = html.indexOf(needle, cursor);
    if (index === -1) break;
    const start = index + needle.length;
    const call = readCallArguments(html, start);
    if (!call) {
      cursor = start;
      continue;
    }
    cursor = call.end + 1;
    if (call.args.length === 1 && call.args[0].trim().startsWith("{")) {
      const parsed = parseObjectLiteral(call.args[0]);
      if (parsed) Object.assign(config, parsed);
    } else if (call.args.length >= 2) {
      const key = stripQuotes(call.args[0]);
      if (key) config[key] = readConfigValue(call.args[1]);
    }
  }
  return config;
}

function decodeJsEscapes(value: string): string {
  return value
    .replace(/\\x([0-9a-f]{2})/gi, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
    .replace(/\\(['"\\])/g, "$1");
}

function readAttestationLiteral(literal: string): AttestationPiece | null {
  const parsed = parseObjectLiteral(literal) as
    | { R?: { bgChallenge?: WireChallenge }; T?: unknown }
    | null;
  if (!parsed) return null;
  if (parsed.R?.bgChallenge || parsed.T) {
    return {
      bgChallenge: parsed.R?.bgChallenge,
      eacrToken: typeof parsed.T === "string" ? parsed.T : undefined,
    };
  }
  return null;
}

/** Extracts BotGuard challenge/attestation data embedded in a YouTube page. */
export function readAttestation(html: string): AttestationPiece {
  const objectMarkers = [
    /window\.ytAtN\(\s*(?=\{)/,
    /initialAttestationDataJson\s*=\s*(?=\{)/,
  ];
  for (const marker of objectMarkers) {
    const match = marker.exec(html);
    if (!match) continue;
    const literal = readObjectAt(html, match.index + match[0].length);
    if (!literal) continue;
    const piece = readAttestationLiteral(literal);
    if (piece) return piece;
  }

  const stringMarker = /window\.ytAtR\s*=\s*(?:(['"])((?:\\.|(?!\1)[\s\S])*)\1|(?=\{))/.exec(html);
  if (stringMarker) {
    const literal = stringMarker[2]
      ? decodeJsEscapes(stringMarker[2])
      : readObjectAt(html, stringMarker.index + stringMarker[0].length);
    if (literal) {
      const piece = readAttestationLiteral(literal);
      if (piece) return piece;
    }
  }
  return {};
}

/** Fills in defaults for a BotGuard challenge payload, returning undefined if unusable. */
export function normalizeChallenge(
  raw: WireChallenge | IBotguardClientSideBgChallenge | undefined,
): IBotguardClientSideBgChallenge | undefined {
  if (!raw?.program || !raw?.globalName) return undefined;
  const javascript = raw.interpreterJavascript as
    | {
        privateDoNotAccessOrElseSafeScriptWrappedValue?: string | null;
        privateDoNotAccessOrElseTrustedResourceUrlWrappedValue?: string | null;
      }
    | undefined;
  const resource = raw.interpreterUrl as
    | { privateDoNotAccessOrElseTrustedResourceUrlWrappedValue?: string | null }
    | undefined;
  return {
    messageId: raw.messageId ?? "",
    program: raw.program,
    globalName: raw.globalName,
    interpreterHash: raw.interpreterHash ?? "",
    interpreterJavascript: {
      privateDoNotAccessOrElseSafeScriptWrappedValue:
        javascript?.privateDoNotAccessOrElseSafeScriptWrappedValue ?? "",
    },
    interpreterUrl: {
      privateDoNotAccessOrElseTrustedResourceUrlWrappedValue:
        resource?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue ??
        javascript?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue ??
        "",
    },
    clientExperimentsStateBlob: raw.clientExperimentsStateBlob ?? "",
  };
}

export function setYoutubeConfig(config: Record<string, unknown>): void {
  const yt = { config_: config };
  Object.assign(globalThis, { yt });
  const windowObject = (globalThis as unknown as { window?: Record<string, unknown> }).window;
  if (windowObject) Object.assign(windowObject, { yt });
}

export function clearYoutubeConfig(): void {
  delete (globalThis as { yt?: unknown }).yt;
  const windowObject = (globalThis as unknown as { window?: Record<string, unknown> }).window;
  if (windowObject) delete windowObject.yt;
}

export function alignTimezoneWithGl(gl: unknown): void {
  const current = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (current && current !== "UTC" && current !== "Etc/UTC") return;
  if (typeof gl !== "string" || !/^[A-Za-z]{2}$/.test(gl.trim())) return;
  try {
    const locale = new Intl.Locale(`und-${gl.trim().toUpperCase()}`) as unknown as {
      getTimeZones?: () => string[];
    };
    const timezone = locale.getTimeZones?.()[0];
    if (timezone && timezone !== "UTC" && timezone !== "Etc/UTC") {
      process.env.TZ = timezone;
      new Date().getTimezoneOffset();
      if (!timezoneWarned) {
        timezoneWarned = true;
        log.debug("pot", "timezone aligned", { from: current, to: timezone, gl });
      }
    }
  } catch {
    // Ignore locale lookup failures.
  }
}

async function fetchText(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  label: string,
): Promise<string> {
  const response = await fetchImpl(url, {
    ...init,
    signal: AbortSignal.timeout(SCRIPT_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${label} returned HTTP ${response.status}`);
  }
  return response.text();
}

export async function fetchHomeChallenge(
  fetchImpl: FetchLike,
): Promise<Omit<ChallengeResult, "challenge"> & { challenge?: IBotguardClientSideBgChallenge }> {
  const html = await fetchText(
    fetchImpl,
    YOUTUBE_ORIGIN,
    {
      headers: {
        Accept: "*/*",
        "Accept-Language": "en-US,en;q=0.7",
        "User-Agent": WEB_USER_AGENT,
        Cookie: "SOCS=CAI",
      },
    },
    "youtube.com",
  );

  const config = readYoutubeConfig(html);
  const client = (
    config.INNERTUBE_CONTEXT as { client?: { gl?: unknown; visitorData?: unknown } } | undefined
  )?.client;
  alignTimezoneWithGl(config.INNERTUBE_CONTEXT_GL ?? config.GL ?? client?.gl);
  setYoutubeConfig(config);

  let visitorData: string | undefined;
  if (typeof config.VISITOR_DATA === "string" && config.VISITOR_DATA) {
    visitorData = config.VISITOR_DATA;
  } else if (typeof client?.visitorData === "string" && client.visitorData) {
    visitorData = client.visitorData;
  }

  const attestation = readAttestation(html);
  return {
    challenge: normalizeChallenge(attestation.bgChallenge),
    requestKey: CHALLENGE_REQUEST_KEY,
    source: "home",
    visitorData,
    eacrToken: attestation.eacrToken,
  };
}

export async function fetchAttGetChallenge(
  fetchImpl: FetchLike,
  visitorData: string,
  eacrToken?: string,
): Promise<ChallengeResult | undefined> {
  const text = await fetchText(
    fetchImpl,
    `${YOUTUBE_ORIGIN}/youtubei/v1/att/get?prettyPrint=false`,
    {
      method: "POST",
      headers: {
        Accept: "*/*",
        "Content-Type": "application/json",
        "User-Agent": WEB_USER_AGENT,
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: "WEB",
            clientVersion: ATT_CLIENT_VERSION,
            ...(visitorData ? { visitorData } : {}),
          },
        },
        engagementType: "ENGAGEMENT_TYPE_UNBOUND",
        ...(eacrToken ? { eacrToken } : {}),
      }),
    },
    "att/get",
  );
  const data = JSON.parse(text) as { bgChallenge?: WireChallenge };
  const challenge = normalizeChallenge(data.bgChallenge);
  if (!challenge) return undefined;
  return {
    challenge,
    requestKey: CHALLENGE_REQUEST_KEY,
    source: eacrToken ? "att_eacr" : "att/get",
  };
}

export async function fetchTvConfigChallenge(
  fetchImpl: FetchLike,
): Promise<ChallengeResult | undefined> {
  const text = await fetchText(
    fetchImpl,
    TV_CONFIG_ENDPOINT,
    {
      headers: { Accept: "*/*", "User-Agent": TV_USER_AGENT },
    },
    "tv_config",
  );
  if (!text.startsWith(")]}'")) return undefined;

  const payload = JSON.parse(text.slice(4)) as {
    challengeRequestKey?: string;
    challengeParams?: { R?: string };
  };
  if (!payload.challengeParams?.R) return undefined;
  const inner = JSON.parse(payload.challengeParams.R) as { bgChallenge?: WireChallenge };
  const challenge = normalizeChallenge(inner.bgChallenge);
  if (!challenge) return undefined;
  return {
    challenge,
    requestKey: payload.challengeRequestKey || CHALLENGE_REQUEST_KEY,
    source: "tv_config",
  };
}

export async function fetchWaaChallenge(
  fetchImpl: FetchLike,
): Promise<ChallengeResult | undefined> {
  const raw = await getChallenge({
    requestKey: CHALLENGE_REQUEST_KEY,
    fetchFunction: fetchImpl as typeof fetch,
  });
  const challenge = normalizeChallenge(raw);
  if (!challenge) return undefined;
  return {
    challenge,
    requestKey: CHALLENGE_REQUEST_KEY,
    source: "waa",
  };
}

export async function acquireChallenge(
  fetchImpl: FetchLike,
  visitorData: string,
  onVisitorData?: (visitorData: string) => void,
): Promise<ChallengeResult> {
  let eacrToken: string | undefined;
  let lastError: unknown;

  try {
    const home = await fetchHomeChallenge(fetchImpl);
    if (home.visitorData) onVisitorData?.(home.visitorData);
    eacrToken = home.eacrToken;
    if (home.challenge) return { ...home, challenge: home.challenge };
  } catch (error) {
    lastError = error;
  }

  try {
    const attestation = await fetchAttGetChallenge(fetchImpl, visitorData, eacrToken);
    if (attestation) return attestation;
  } catch (error) {
    lastError = error;
  }

  try {
    const tv = await fetchTvConfigChallenge(fetchImpl);
    if (tv) return tv;
  } catch (error) {
    lastError = error;
  }

  try {
    const waa = await fetchWaaChallenge(fetchImpl);
    if (waa) return waa;
  } catch (error) {
    lastError = error;
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("Failed to acquire BotGuard challenge");
}

export async function fetchVisitorData(fetchImpl: FetchLike): Promise<string> {
  const response = await fetchImpl(
    `${YOUTUBE_ORIGIN}/youtubei/v1/visitor_id?prettyPrint=false`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": WEB_USER_AGENT },
      body: JSON.stringify({
        context: {
          client: { clientName: "WEB", clientVersion: ATT_CLIENT_VERSION, hl: "en", gl: "US" },
        },
      }),
      signal: AbortSignal.timeout(SCRIPT_TIMEOUT_MS),
    },
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Unable to fetch YouTube visitorData");
  }
  const data = (await response.json()) as { responseContext?: { visitorData?: string } };
  const visitorData = data.responseContext?.visitorData;
  if (!visitorData) throw new Error("Unable to fetch YouTube visitorData");
  return visitorData;
}

export { CHALLENGE_REQUEST_KEY, VISITOR_VALIDITY_MS, YOUTUBE_ORIGIN, WEB_USER_AGENT };
