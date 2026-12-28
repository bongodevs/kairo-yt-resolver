import { base64ToU8 } from "bgutils-js/utils";
import {
  SabrStream,
  type HeartbeatParams,
  type PlayabilityStatus,
} from "googlevideo/sabr-stream";
import type { SabrFormat } from "googlevideo/shared-types";
import { EnabledTrackTypes, buildSabrFormat, chooseFormat } from "googlevideo/utils";
import type { YoutubeAuthLease } from "../auth/youtubeAuth.ts";
import { resolvePlaybackUrl } from "../cipher/ejs.ts";
import type { ClientProfile } from "../innertube/clients/index.ts";
import { INNERTUBE_BASE, buildRequestBody, postInnertube } from "../innertube/http.ts";
import { errMsg, log, shortMime } from "../log.ts";
import { getPoToken } from "../pot/manager.ts";
import { ResolverError } from "../types.ts";

export interface SabrCandidate {
  client: ClientProfile;
  serverAbrStreamingUrl: string;
  ustreamerConfig: string;
  formats: SabrFormat[];
  heartbeatParams?: HeartbeatParams;
  activeVersion: string;
  isLive?: boolean;
  isPostLiveDvr: boolean;
  playerUrl?: string;
  sts?: string;
  auth: YoutubeAuthLease | null;
  poToken?: string;
  visitorData?: string;
  contentBinding?: string;
  selectedFormat: SabrFormat;
}

export function extractSabrFields(playerJson: any, fallbackVersion = ""): {
  serverAbrStreamingUrl?: string;
  ustreamerConfig?: string;
  formats: SabrFormat[];
  heartbeatParams?: HeartbeatParams;
  activeVersion: string;
  isPostLiveDvr: boolean;
} {
  const streaming = playerJson?.streamingData;
  const serverAbrStreamingUrl =
    typeof streaming?.serverAbrStreamingUrl === "string"
      ? streaming.serverAbrStreamingUrl
      : undefined;
  const ustreamerConfig =
    typeof playerJson?.playerConfig?.mediaCommonConfig?.mediaUstreamerRequestConfig
      ?.videoPlaybackUstreamerConfig === "string"
      ? playerJson.playerConfig.mediaCommonConfig.mediaUstreamerRequestConfig
          .videoPlaybackUstreamerConfig
      : undefined;

  const adaptive = Array.isArray(streaming?.adaptiveFormats) ? streaming.adaptiveFormats : [];
  const formats: SabrFormat[] = [];
  for (const fmt of adaptive) {
    if (!fmt || typeof fmt.itag !== "number") continue;
    try {
      formats.push(buildSabrFormat(fmt));
    } catch {
      // Skip malformed format entries.
    }
  }

  const rawHeartbeat = playerJson?.heartbeatParams;
  const heartbeatParams: HeartbeatParams | undefined =
    rawHeartbeat && typeof rawHeartbeat === "object"
      ? {
          heartbeatToken:
            typeof rawHeartbeat.heartbeatToken === "string"
              ? rawHeartbeat.heartbeatToken
              : undefined,
          heartbeatServerData:
            typeof rawHeartbeat.heartbeatServerData === "string"
              ? rawHeartbeat.heartbeatServerData
              : undefined,
          intervalMilliseconds:
            rawHeartbeat.intervalMilliseconds !== undefined
              ? String(rawHeartbeat.intervalMilliseconds)
              : undefined,
        }
      : undefined;
  const activeVersion = String(
    playerJson?.responseContext?.serviceTrackingParams?.[0]?.params?.find(
      (p: any) => p?.key === "cver",
    )?.value ?? fallbackVersion,
  );
  const isPostLiveDvr = Boolean(playerJson?.videoDetails?.isPostLiveDvr);

  return {
    serverAbrStreamingUrl,
    ustreamerConfig,
    formats,
    heartbeatParams,
    activeVersion,
    isPostLiveDvr,
  };
}

export function pickSabrAudioFormat(formats: SabrFormat[]): SabrFormat | undefined {
  const originalFormats = formats.filter((format) => format.isOriginal === true);
  const candidates = originalFormats.length > 0 ? originalFormats : formats;

  return (
    chooseFormat(candidates, undefined, {
      isAudio: true,
      preferredAudioCodec: "opus",
    }) ??
    chooseFormat(candidates, undefined, {
      isAudio: true,
      preferredAudioCodec: "aac",
    }) ??
    chooseFormat(candidates, undefined, { isAudio: true })
  );
}

export async function openSabrAudioStream(
  opts: SabrCandidate & {
    videoId: string;
    preferredItag?: number;
    startTimeMs?: number;
    signal?: AbortSignal;
  },
): Promise<{
  audioStream: ReadableStream<ArrayBufferView<ArrayBufferLike>>;
  selectedFormat: SabrFormat;
  sabrStream: SabrStream;
}> {
  if (opts.signal?.aborted) {
    throw new ResolverError("Client aborted SABR stream", 499, "common");
  }
  const rawUrl = opts.serverAbrStreamingUrl;
  const ustreamerConfig = opts.ustreamerConfig;
  const formats = opts.formats;
  if (!rawUrl || !ustreamerConfig || formats.length === 0) {
    throw new ResolverError("Missing SABR streaming fields in player response", 502, "suspicious");
  }

  const serverAbrStreamingUrl = await resolvePlaybackUrl({
    streamUrl: rawUrl,
    playerUrl: opts.playerUrl,
  });

  const activeVersion = opts.activeVersion;

  let mintAttempts = 0;

  const sabrStream = new SabrStream({
    videoId: opts.videoId,
    formats,
    serverAbrStreamingUrl,
    videoPlaybackUstreamerConfig: ustreamerConfig,
    poToken: opts.poToken,
    heartbeatParams: opts.heartbeatParams,
    clientInfo: {
      clientName: Number.parseInt(opts.client.numericId, 10),
      clientVersion: activeVersion,
    },
    fetchFunction: (async (input, init) => {
      const headers = new Headers(init?.headers);
      if (!headers.has("User-Agent")) {
        headers.set("User-Agent", opts.client.userAgent);
      }
      const res = await fetch(input, { ...init, headers });
      if (!res.ok || res.headers.get("content-type") !== "application/vnd.yt-ump") {
        await res.body?.cancel().catch(() => {});
      }
      return res;
    }) as typeof fetch,
    callbacks: {
      onMintPoToken: async () => {
        const refresh = mintAttempts++ > 0;
        const pot = await getPoToken({
          videoId: opts.videoId,
          client: opts.client.id,
          visitorData: opts.visitorData,
          contentBinding: opts.contentBinding,
          refresh,
        });
        const tok = pot?.videoIdToken ?? pot?.visitorDataToken;
        return tok ? base64ToU8(tok) : new Uint8Array();
      },
      onReloadPlayerResponse: async (reloadPlaybackContext) => {
        const pot = opts.client.applyPoToken
          ? await getPoToken({
              videoId: opts.videoId,
              client: opts.client.id,
              visitorData: opts.visitorData,
              contentBinding: opts.contentBinding,
              refresh: true,
            })
          : null;
        const body = await buildRequestBody(opts.client, {
          videoId: opts.videoId,
          params: opts.client.params,
          poToken: pot?.videoIdToken ?? pot?.visitorDataToken ?? opts.poToken,
          visitorData: opts.visitorData ?? pot?.visitorData,
          livingRoomPoTokenId: opts.client.id === "TVHTML5" ? opts.contentBinding : undefined,
          sts: opts.sts,
          reloadPlaybackContext,
        });
        const reloaded = await postInnertube(
          `${INNERTUBE_BASE}/player?prettyPrint=false`,
          opts.client,
          body,
          opts.client.origin,
          opts.client.supportsOAuth || opts.client.supportsCookie ? opts.auth : null,
        );
        const fields = extractSabrFields(reloaded, opts.client.clientVersion);
        if (!fields.serverAbrStreamingUrl || !fields.ustreamerConfig) {
          throw new Error("Reloaded player response missing SABR fields");
        }
        return {
          serverAbrStreamingUrl: await resolvePlaybackUrl({
            streamUrl: fields.serverAbrStreamingUrl,
            playerUrl: opts.playerUrl,
          }),
          videoPlaybackUstreamerConfig: fields.ustreamerConfig,
        };
      },
      onCheckHeartbeat: async (hbReq) => {
        const baseBody = await buildRequestBody(opts.client, {
          visitorData: opts.visitorData,
        });
        const hbRes = await postInnertube(
          `${INNERTUBE_BASE}/player/heartbeat?prettyPrint=false`,
          opts.client,
          { ...baseBody, ...hbReq },
          opts.client.origin,
          opts.client.supportsOAuth || opts.client.supportsCookie ? opts.auth : null,
        );
        const status = (hbRes?.playabilityStatus?.status ?? "ERROR") as PlayabilityStatus;
        const slate = hbRes?.playabilityStatus?.liveStreamability?.liveStreamabilityRenderer;
        return {
          status,
          pollDelayMs: hbRes?.pollDelayMs,
          displayEndscreen: Boolean(slate?.displayEndscreen),
          offlineSlatePresent: Boolean(slate?.offlineSlate),
          offlineSlateButtonsPresent: Boolean(slate?.offlineSlate?.actionButtons?.length),
          broadcastId: slate?.broadcastId,
        };
      },
    },
  });

  // Log non-OK stream protection status changes for diagnostics and prevent unhandled errors.
  let cleanedUp = false;
  let abortHandler: (() => void) | undefined;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    sabrStream.off("streamProtectionStatusUpdate", onStatusUpdate);
    sabrStream.off("error", onError);
    sabrStream.off("finish", cleanup);
    sabrStream.off("abort", cleanup);
    if (opts.signal && abortHandler) {
      opts.signal.removeEventListener("abort", abortHandler);
    }
  };
  const onStatusUpdate = (sps: { status?: number; maxRetries?: number }) => {
    if (sps.status && sps.status !== 1) {
      log.warn("sabr", "stream protection status", {
        id: opts.videoId,
        client: opts.client.id,
        status: sps.status,
        max_retries: sps.maxRetries,
      });
    }
  };
  const onError = (err: unknown) => {
    if (!opts.signal?.aborted) {
      log.warn("sabr", "stream error", { id: opts.videoId, client: opts.client.id, error: errMsg(err) });
    }
    cleanup();
  };
  sabrStream.on("streamProtectionStatusUpdate", onStatusUpdate);
  sabrStream.on("error", onError);
  sabrStream.on("finish", cleanup);
  sabrStream.on("abort", cleanup);

  if (opts.signal) {
    if (opts.signal.aborted) {
      cleanup();
      await sabrStream.abort().catch(() => {});
      throw new ResolverError("Client aborted SABR stream", 499, "common");
    }
    abortHandler = () => {
      void sabrStream.abort().catch(() => {});
    };
    opts.signal.addEventListener("abort", abortHandler, { once: true });
  }

  const chosen = opts.preferredItag
    ? formats.find((f) => f.itag === opts.preferredItag)
    : pickSabrAudioFormat(formats);
  const preferredCodec = chosen?.mimeType?.includes("mp4") ? "aac" : "opus";

  let started: ReturnType<SabrStream["start"]>;
  try {
    started = sabrStream.start({
      enabledTrackTypes: EnabledTrackTypes.AUDIO_ONLY,
      ...(chosen ? { audioFormat: chosen } : {}),
      audioPreferences: {
        preferredAudioCodec: preferredCodec,
      },
      ...(typeof opts.startTimeMs === "number" && opts.startTimeMs > 0
        ? { startTimeMs: opts.startTimeMs }
        : {}),
      // Live broadcasts must start at the live edge unless an explicit DVR offset was requested.
      isPostLiveDvr: opts.isLive ? false : opts.isPostLiveDvr,
    });
  } catch (err) {
    cleanup();
    await sabrStream.abort().catch(() => {});
    throw err;
  }
  const { audioStream, selectedFormats } = started;

  log.info("sabr", "stream started", {
    id: opts.videoId,
    client: opts.client.id,
    itag: selectedFormats.audioFormat.itag,
    mime: shortMime(selectedFormats.audioFormat.mimeType),
    pot: Boolean(opts.poToken),
    start_ms: opts.startTimeMs && opts.startTimeMs > 0 ? opts.startTimeMs : undefined,
  });

  return {
    audioStream,
    selectedFormat: selectedFormats.audioFormat,
    sabrStream,
  };
}
