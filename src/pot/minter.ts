import { BotGuardClient } from "bgutils-js/botguard";
import type {
  IBotguardClientSideBgChallenge,
  WebPoSignalOutput,
} from "bgutils-js/shared-types";
import { base64ToU8, buildURL, getHeaders } from "bgutils-js/utils";
import { WebPoMinter } from "bgutils-js/webpo";
import { JSDOM, ResourceLoader, VirtualConsole } from "jsdom";
import { BoundedCache } from "../cache/bounded.ts";
import type { FetchLike } from "../fetch.ts";
import { log } from "../log.ts";
import {
  acquireChallenge,
  WEB_USER_AGENT,
  YOUTUBE_ORIGIN,
  type ChallengeResult,
} from "./challenge.ts";

const MAX_ATTESTED_IT_BYTES = 66;
const MAX_WEB_ATTEMPTS = 4;
const MAX_WEB_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_FALLBACK_TTL_MS = 15 * 60 * 1000;
const INTERPRETER_CACHE_SIZE = 8;
const HTTP_TIMEOUT_MS = 15_000;

export interface WebPoSigner {
  mintAsWebsafeString(contentBinding: string): Promise<string>;
}

export interface BotGuardHandle {
  shutdown(timeout?: number): Promise<void>;
}

export interface ActiveMinter {
  expiresAt: number;
  minter: WebPoSigner;
  botguard: BotGuardHandle;
  activeMints: number;
  retired: boolean;
  visitorData: string;
  source: string;
  attested: boolean;
  mintCount: number;
  mintThreshold: number;
}

const interpreterCache = new BoundedCache<string>("interpreter", INTERPRETER_CACHE_SIZE);
let browserRuntimeReady = false;

/** Installs the browser-like globals BotGuard expects in a server process. */
export function prepareBotGuardRuntime(): void {
  if (browserRuntimeReady) return;

  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error: Error & { type?: string }) => {
    if (error.type === "unhandled-exception") {
      log.warn("pot", "jsdom exception", { error: error.message });
    }
  });

  const dom = new JSDOM(
    '<!DOCTYPE html><html lang="en"><head><title></title></head><body></body></html>',
    {
      url: `${YOUTUBE_ORIGIN}/`,
      referrer: `${YOUTUBE_ORIGIN}/`,
      userAgent: WEB_USER_AGENT,
      pretendToBeVisual: true,
      virtualConsole,
      resources: new ResourceLoader({ userAgent: WEB_USER_AGENT }),
    },
  );

  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    origin: dom.window.origin,
    navigator: dom.window.navigator,
  };
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, {
      value,
      writable: true,
      configurable: true,
    });
  }

  const canvasPrototype = (
    dom.window as unknown as {
      HTMLCanvasElement?: { prototype?: { getContext?: unknown } };
    }
  ).HTMLCanvasElement?.prototype;
  if (canvasPrototype) {
    canvasPrototype.getContext = () => ({
      fillRect() {},
      clearRect() {},
      getImageData: (_x: number, _y: number, width = 1, height = 1) => ({
        data: new Uint8ClampedArray(width * height * 4),
      }),
      createLinearGradient: () => ({ addColorStop() {} }),
      measureText: () => ({ width: 0 }),
      fillText() {},
      arc() {},
      beginPath() {},
      closePath() {},
      stroke() {},
      fill() {},
      rect() {},
    });
  }

  browserRuntimeReady = true;
}

async function loadInterpreterScript(
  challenge: IBotguardClientSideBgChallenge,
  fetchImpl: FetchLike,
): Promise<string> {
  const inline = challenge.interpreterJavascript
    ?.privateDoNotAccessOrElseSafeScriptWrappedValue;
  if (inline) return inline;

  const rawUrl =
    challenge.interpreterUrl?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
  if (!rawUrl) throw new Error("BotGuard challenge missing interpreter script");
  const url = rawUrl.startsWith("//") ? `https:${rawUrl}` : rawUrl;

  const cached = interpreterCache.get(url);
  if (cached) return cached;

  const response = await fetchImpl(url, {
    headers: { "User-Agent": WEB_USER_AGENT },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`BotGuard interpreter fetch returned HTTP ${response.status}`);
  }
  const script = await response.text();
  if (script) interpreterCache.set(url, script);
  return script;
}

async function generateIntegrityToken(
  acquired: ChallengeResult,
  botguard: BotGuardClient,
  fetchImpl: FetchLike,
): Promise<{
  integrityToken: string;
  estimatedTtlSecs?: number;
  mintRefreshThreshold?: number;
  websafeFallbackToken?: string;
  signalOutput: WebPoSignalOutput;
  itBytes: number;
}> {
  const webAttested = acquired.source === "home" || acquired.source === "att_eacr";
  const attempts = webAttested ? MAX_WEB_ATTEMPTS : 1;
  let signalOutput: WebPoSignalOutput = [];
  let integrityToken: string | undefined;
  let estimatedTtlSecs: number | undefined;
  let mintRefreshThreshold: number | undefined;
  let websafeFallbackToken: string | undefined;

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 100 * attempt));
    }
    signalOutput = [];
    const snapshot = await botguard.snapshot({ webPoSignalOutput: signalOutput });
    const response = await fetchImpl(buildURL("GenerateIT", true), {
      method: "POST",
      headers: {
        ...getHeaders(),
        "Content-Type": "application/json+protobuf",
        "User-Agent": WEB_USER_AGENT,
        Origin: YOUTUBE_ORIGIN,
        Referer: `${YOUTUBE_ORIGIN}/`,
      },
      body: JSON.stringify([acquired.requestKey, snapshot]),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`GenerateIT returned HTTP ${response.status}`);
    }
    [integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken] =
      (await response.json()) as [string?, number?, number?, string?];

    if (!integrityToken || base64ToU8(integrityToken).length <= MAX_ATTESTED_IT_BYTES) {
      break;
    }
  }

  if (!integrityToken) throw new Error("GenerateIT returned empty integrity token");
  return {
    integrityToken,
    estimatedTtlSecs,
    mintRefreshThreshold,
    websafeFallbackToken,
    signalOutput,
    itBytes: base64ToU8(integrityToken).length,
  };
}

/** Acquires a challenge and builds an active WebPo minter for it. */
export async function createBotGuardMinter(
  visitorData: string,
  fetchImpl: FetchLike,
  onVisitorData?: (visitorData: string) => void,
): Promise<ActiveMinter> {
  let botguard: BotGuardClient | null = null;
  let acquired: ChallengeResult | null = null;

  try {
    acquired = await acquireChallenge(fetchImpl, visitorData, onVisitorData);
    const interpreterScript = await loadInterpreterScript(acquired.challenge, fetchImpl);
    new Function(interpreterScript)();
    botguard = await BotGuardClient.create({
      globalName: acquired.challenge.globalName,
      globalObject: globalThis,
      program: acquired.challenge.program,
    });

    const integrity = await generateIntegrityToken(acquired, botguard, fetchImpl);
    const minter = await WebPoMinter.create(
      {
        integrityToken: integrity.integrityToken,
        estimatedTtlSecs: integrity.estimatedTtlSecs,
        mintRefreshThreshold: integrity.mintRefreshThreshold,
        websafeFallbackToken: integrity.websafeFallbackToken,
      },
      integrity.signalOutput,
    );

    const webAttested =
      acquired.source === "home" || acquired.source === "att_eacr";
    const attested = webAttested && integrity.itBytes <= MAX_ATTESTED_IT_BYTES;
    const ttlSecs = Number(integrity.estimatedTtlSecs);
    const seconds = Number.isFinite(ttlSecs) && ttlSecs > 0 ? ttlSecs : 300;
    const lifetimeMs = Math.max(60, seconds - 30) * 1000;
    const capMs = webAttested ? MAX_WEB_TTL_MS : MAX_FALLBACK_TTL_MS;
    const threshold = Number(integrity.mintRefreshThreshold);

    log.debug("pot", "botguard minter ready", {
      source: acquired.source,
      it_bytes: integrity.itBytes,
      attested,
      ttl_s: Math.round(Math.min(lifetimeMs, capMs) / 1000),
    });

    return {
      expiresAt: Date.now() + Math.min(lifetimeMs, capMs),
      minter,
      botguard,
      activeMints: 0,
      retired: false,
      visitorData: acquired.visitorData || visitorData,
      source: acquired.source,
      attested,
      mintCount: 0,
      mintThreshold: Number.isFinite(threshold) && threshold > 0 ? threshold : 100,
    };
  } catch (error) {
    if (botguard) await botguard.shutdown().catch(() => {});
    throw error;
  }
}
