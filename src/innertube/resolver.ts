import {
  type AuthTarget,
  getYoutubeAuth,
  hasAuthConfigured,
  hasAuthConfiguredFor,
  reportAuthFailure,
  type YoutubeAuthLease,
} from "../auth/youtubeAuth.ts";
import { BoundedCache } from "../cache/bounded.ts";
import { getPlayerSolver, resolvePlaybackUrl } from "../cipher/ejs.ts";
import { errMsg, log, shortMime } from "../log.ts";
import { getPoToken } from "../pot/manager.ts";
import { parseIdentifier } from "../routes.ts";
import {
  type SabrCandidate,
  extractSabrFields,
  openSabrAudioStream,
  pickSabrAudioFormat,
} from "../sabr/stream.ts";
import { type ResolveResponse, ResolverError, type StreamResponse } from "../types.ts";
import {
  type ClientCapability,
  type ClientProfile,
  fetchLivingRoomPoTokenId,
  getClientOptions,
  getClientProfile,
  getClientsFor,
  isSabrAllowed,
} from "./clients/index.ts";
import { INNERTUBE_BASE, MUSIC_INNERTUBE_BASE, buildRequestBody, postInnertube } from "./http.ts";
import {
  bestThumbnail,
  buildTrackMeta,
  extractPlaylistBatch,
  musicShelfAlbumName,
  parseMixPlaylist,
  parseMusicSearchTracks,
  parseSearchTracks,
  textOf,
} from "./parse.ts";

const SEARCH_PARAMS = "EgIQAfABAQ==";
const MUSIC_SEARCH_PARAMS = "Eg-KAQwIARAAGAAgACgAMABqChADEAQQCRAFEAo=";
const STREAM_CACHE_MAX = Math.max(
  1,
  Number.parseInt(process.env.STREAM_CACHE_SIZE ?? "256", 10) || 256,
);
const STREAM_CACHE_TTL_MS = 5 * 60 * 1000;
const SABR_CANDIDATE_TTL_MS = 5 * 60 * 1000;

const streamCache = new BoundedCache<{ stream: StreamResponse; cachedUntil: number }>(
  "stream",
  STREAM_CACHE_MAX,
  { expiresAt: (entry) => entry.cachedUntil },
);
const sabrCandidateCache = new BoundedCache<{ sabr: SabrCandidate; cachedUntil: number }>(
  "sabr",
  64,
  { expiresAt: (entry) => entry.cachedUntil },
);
const liveCandidateCache = new BoundedCache<{ live: LiveSegmentCandidate; cachedUntil: number }>(
  "live",
  64,
  { expiresAt: (entry) => entry.cachedUntil },
);
const inFlightStreams = new Map<string, Promise<StreamResponse>>();

export function streamCacheStats() {
  return { stream: streamCache.size };
}

function getCachedStream(videoId: string): StreamResponse | null {
  return streamCache.get(videoId)?.stream ?? null;
}

function cacheDirectStream(videoId: string, stream: StreamResponse): void {
  if (stream.format === "sabr" || isSegmentedLiveUrl(stream.url)) return;
  const until = stream.expiresAt
    ? Math.min(Date.now() + STREAM_CACHE_TTL_MS, stream.expiresAt - 60_000)
    : Date.now() + STREAM_CACHE_TTL_MS;
  if (until <= Date.now()) return;
  streamCache.set(videoId, { stream, cachedUntil: until });
}

function isLiveResponse(json: any): boolean {
  if (Boolean(json?.videoDetails?.isLive)) return true;
  const status = json?.playabilityStatus?.status;
  const reason = String(json?.playabilityStatus?.reason ?? "");
  return status === "OK" && reason.includes("This live event has ended");
}

function isSegmentedLiveUrl(rawUrl: string): boolean {
  try {
    const params = new URL(rawUrl).searchParams;
    return (
      params.get("noclen") === "1" ||
      params.get("live") === "1" ||
      params.get("source") === "yt_live_broadcast" ||
      params.get("source") === "yt_premiere_broadcast"
    );
  } catch {
    return rawUrl.includes("noclen=1") || rawUrl.includes("live=1");
  }
}

interface LiveSegmentCandidate {
  client: ClientProfile;
  url: string;
  headers: Record<string, string>;
  itag: number;
  mimeType: string;
}

interface FormatCandidate {
  itag: number;
  mimeType: string;
  bitrate: number;
  url?: string;
  signatureCipher?: string;
  isDefaultAudio: boolean;
  isOriginalAudio: boolean;
  isAudioOnly: boolean;
}

interface PlayerAttemptResult {
  stream?: StreamResponse;
  sabr?: SabrCandidate;
  liveSegment?: LiveSegmentCandidate;
  pot: boolean;
  auth: string;
  authKey?: string;
  cipher: boolean;
}

function clientsFor(capability: ClientCapability, music: boolean): ClientProfile[] {
  const clients = getClientsFor(capability);
  if (music) {
    const rank = (client: ClientProfile) =>
      client.id === "WEB_REMIX" ? 0 : client.id === "ANDROID_MUSIC" ? 1 : 2;
    return clients
      .map((client, index) => ({ client, index }))
      .sort((a, b) => rank(a.client) - rank(b.client) || a.index - b.index)
      .map(({ client }) => client);
  }
  return clients.filter((client) => client.id !== "WEB_REMIX");
}

function innertubeBase(client: ClientProfile): string {
  return client.id === "WEB_REMIX" ? MUSIC_INNERTUBE_BASE : INNERTUBE_BASE;
}

export async function resolveIdentifier(
  identifier: string,
  playlistLimit = 100,
): Promise<ResolveResponse> {
  const route = parseIdentifier(identifier);
  if (!route) return { loadType: "empty" };

  switch (route.kind) {
    case "search": {
      const tracks = route.music ? await searchMusic(route.query) : await searchVideo(route.query);
      return tracks.length > 0 ? { loadType: "search", data: tracks } : { loadType: "empty" };
    }
    case "video": {
      const track = await loadVideoMetadata(route.id, route.music);
      return track ? { loadType: "track", data: track } : { loadType: "empty" };
    }
    case "mix": {
      const mix = await loadMix(route.id, route.selectedVideoId, route.music);
      if (mix) prewarmPlaylistHead(mix.tracks, mix.selectedTrack);
      return mix ? { loadType: "playlist", data: mix } : { loadType: "empty" };
    }
    case "playlist": {
      const playlist = await loadPlaylist(
        route.id,
        route.selectedVideoId,
        playlistLimit,
        route.music,
      );
      if (playlist) prewarmPlaylistHead(playlist.tracks, playlist.selectedTrack);
      return playlist ? { loadType: "playlist", data: playlist } : { loadType: "empty" };
    }
  }
}

function prewarmPlaylistHead(tracks: Array<{ identifier: string }>, selectedTrack: number) {
  const head = tracks[selectedTrack] ?? tracks[0];
  if (head?.identifier && !getCachedStream(head.identifier)) {
    void resolvePlayableStream(head.identifier).catch((err) => {
      log.debug("stream", "playlist head prewarm skipped", { id: head.identifier, error: errMsg(err) });
    });
  }
}

export async function resolvePlayableStream(
  videoId: string,
  opts: { baseUrl?: string; preferSabr?: boolean; clientId?: string } = {},
): Promise<StreamResponse> {
  const start = Date.now();
  if (!opts.clientId && !opts.preferSabr) {
    const cached = getCachedStream(videoId);
    if (cached) {
      log.info("stream", "playback ready", {
        id: videoId,
        client: cached.client,
        format: cached.format,
        itag: cached.itag,
        mime: shortMime(cached.mimeType),
        source: "cache",
        elapsed_ms: Date.now() - start,
      });
      return cached;
    }

    const pending = inFlightStreams.get(videoId);
    if (pending) {
      const joined = await pending;
      log.info("stream", "playback ready", {
        id: videoId,
        client: joined.client,
        format: joined.format,
        itag: joined.itag,
        mime: shortMime(joined.mimeType),
        source: "dedup",
        elapsed_ms: Date.now() - start,
      });
      return joined;
    }

    const task = resolveStreamUncached(videoId, opts).finally(() => {
      if (inFlightStreams.get(videoId) === task) {
        inFlightStreams.delete(videoId);
      }
    });
    inFlightStreams.set(videoId, task);
    return task;
  }
  return resolveStreamUncached(videoId, opts);
}

async function resolveStreamUncached(
  videoId: string,
  opts: { baseUrl?: string; preferSabr?: boolean; clientId?: string },
): Promise<StreamResponse> {
  const start = Date.now();
  let candidates = selectClients(opts.clientId, Boolean(opts.preferSabr));
  const errors: string[] = [];
  let firstSabr: SabrCandidate | null = null;

  // Race adjacent non-auth native clients (e.g. ANDROID_VR + IOS), returning whichever wins first.
  if (
    !opts.clientId &&
    !opts.preferSabr &&
    !hasAuthConfigured() &&
    candidates.length >= 2 &&
    !candidates[0].verifyDirect &&
    !candidates[0].requiresAuth &&
    !candidates[1].verifyDirect &&
    !candidates[1].requiresAuth
  ) {
    const fast = candidates.slice(0, 2);
    const racedIds = fast.map((c) => c.id).join("+");
    try {
      const winner = await Promise.any(
        fast.map(async (client) => {
          const attempt = await runWithAuthRetry(client, (auth) =>
            tryClientPlayback(client, videoId, auth, false),
          );
          if (!attempt?.stream) throw new Error("no stream");
          return attempt;
        }),
      );
      cacheDirectStream(videoId, winner.stream!);
      log.info("stream", "playback ready", {
        id: videoId,
        client: winner.stream!.client,
        format: winner.stream!.format,
        itag: winner.stream!.itag,
        mime: shortMime(winner.stream!.mimeType),
        source: "race",
        raced: racedIds,
        pot: winner.pot,
        cipher: winner.cipher,
        elapsed_ms: Date.now() - start,
      });
      return winner.stream!;
    } catch (agg) {
      const raceErrors: string[] = [];
      if (agg instanceof AggregateError) {
        for (let i = 0; i < fast.length; i++) {
          const msg = errMsg(agg.errors[i]);
          const entry = `${fast[i].id}: ${msg}`;
          errors.push(entry);
          raceErrors.push(entry);
        }
      }
      log.warn("stream", "race clients failed, trying fallbacks", {
        id: videoId,
        raced: racedIds,
        errors: raceErrors.join(" | "),
      });
      const tried = new Set(fast.map((c) => c.id));
      candidates = candidates.filter((c) => !tried.has(c.id));
    }
  }

  for (const client of candidates) {
    try {
      const attempt = await runWithAuthRetry(client, (auth) =>
        tryClientPlayback(client, videoId, auth, Boolean(opts.preferSabr)),
      );
      if (!attempt) continue;

      if (attempt.stream && !opts.preferSabr) {
        if (!opts.clientId) cacheDirectStream(videoId, attempt.stream);
        log.info("stream", "playback ready", {
          id: videoId,
          client: attempt.stream.client,
          format: attempt.stream.format,
          itag: attempt.stream.itag,
          mime: shortMime(attempt.stream.mimeType),
          source: opts.clientId ? "explicit" : "fallback",
          pot: attempt.pot,
          auth: attempt.auth,
          key: attempt.authKey,
          cipher: attempt.cipher,
          elapsed_ms: Date.now() - start,
        });
        return attempt.stream;
      }
      if (attempt.liveSegment) {
        const desc = formatLiveDescriptor(videoId, attempt.liveSegment, opts.baseUrl);
        log.info("stream", "playback ready", {
          id: videoId,
          client: attempt.liveSegment.client.id,
          format: "live",
          itag: attempt.liveSegment.itag,
          mime: shortMime(attempt.liveSegment.mimeType),
          source: opts.clientId ? "explicit" : "live-mpeg",
          pot: attempt.pot,
          auth: attempt.auth,
          key: attempt.authKey,
          elapsed_ms: Date.now() - start,
        });
        return desc;
      }
      if (attempt.sabr) {
        if (opts.preferSabr || client.requiresAuth || attempt.sabr.isLive) {
          const desc = formatSabrDescriptor(videoId, attempt.sabr, opts.baseUrl);
          log.info("stream", "playback ready", {
            id: videoId,
            client: attempt.sabr.client.id,
            format: "sabr",
            itag: attempt.sabr.selectedFormat.itag,
            mime: shortMime(attempt.sabr.selectedFormat.mimeType),
            source: opts.preferSabr
              ? "prefer-sabr"
              : attempt.sabr.isLive
                ? "live-sabr"
                : "auth-sabr",
            pot: attempt.pot,
            auth: attempt.auth,
            key: attempt.authKey,
            elapsed_ms: Date.now() - start,
          });
          return desc;
        }
        firstSabr ??= attempt.sabr;
      }
    } catch (err) {
      const msg = errMsg(err);
      errors.push(`${client.id}: ${msg}`);
      log.debug("stream", "client attempt failed", { id: videoId, client: client.id, error: msg });
    }
  }

  if (firstSabr) {
    const desc = formatSabrDescriptor(videoId, firstSabr, opts.baseUrl);
    log.info("stream", "playback ready", {
      id: videoId,
      client: firstSabr.client.id,
      format: "sabr",
      itag: firstSabr.selectedFormat.itag,
      mime: shortMime(firstSabr.selectedFormat.mimeType),
      source: "sabr-fallback",
      pot: Boolean(firstSabr.poToken),
      auth: firstSabr.auth?.source ?? "none",
      elapsed_ms: Date.now() - start,
    });
    return desc;
  }

  log.error("stream", "all playback clients failed", { id: videoId, errors: errors.join(" | ") });
  throw new ResolverError(
    errors.length > 0
      ? `All YouTube clients failed (${errors.join(" | ")})`
      : `No playable YouTube stream found for ${videoId}`,
    502,
    "suspicious",
  );
}

function ownedChunk(value: ArrayBufferView): Uint8Array {
  const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return view.byteLength === view.buffer.byteLength ? view : view.slice();
}

async function primeSabrStream(opened: Awaited<ReturnType<typeof openSabrAudioStream>>) {
  const reader = opened.audioStream.getReader();
  let firstChunk: Uint8Array | undefined;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > 0) {
        firstChunk = ownedChunk(value);
        break;
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    await opened.sabrStream.abort().catch(() => {});
    throw err;
  }

  if (!firstChunk) {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    await opened.sabrStream.abort().catch(() => {});
    throw new Error("SABR stream ended before first audio chunk");
  }

  let lead: Uint8Array | undefined = firstChunk;
  firstChunk = undefined;
  const audioStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (lead) {
        const chunk = lead;
        lead = undefined;
        controller.enqueue(chunk);
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (done) {
          reader.releaseLock();
          controller.close();
          return;
        }
        controller.enqueue(ownedChunk(value));
      } catch (err) {
        reader.releaseLock();
        await opened.sabrStream.abort().catch(() => {});
        throw err;
      }
    },
    async cancel(reason) {
      lead = undefined;
      await reader.cancel(reason).catch(() => {});
      reader.releaseLock();
      await opened.sabrStream.abort().catch(() => {});
    },
  });

  return {
    audioStream,
    selectedFormat: opened.selectedFormat,
    sabrStream: opened.sabrStream,
  };
}

export async function resolveSabrHttpStream(
  videoId: string,
  opts: {
    clientId?: string;
    preferredItag?: number;
    startTimeMs?: number;
    signal?: AbortSignal;
  } = {},
) {
  if (opts.signal?.aborted) {
    throw new ResolverError("Client aborted SABR stream", 499, "common");
  }
  const candidates = selectClients(opts.clientId, true);
  const errors: string[] = [];

  if (opts.clientId) {
    const cacheKey = `${videoId}:${opts.clientId}`;
    const hit = sabrCandidateCache.get(cacheKey);
    if (hit) {
      try {
        const opened = await openSabrAudioStream({
          videoId,
          ...hit.sabr,
          preferredItag: opts.preferredItag,
          startTimeMs: opts.startTimeMs,
          signal: opts.signal,
        });
        return await primeSabrStream(opened);
      } catch (err) {
        sabrCandidateCache.delete(cacheKey);
        if (opts.signal?.aborted) {
          throw new ResolverError("Client aborted SABR stream", 499, "common");
        }
        log.warn("sabr", "cached candidate failed, retrying fresh player", {
          id: videoId,
          client: hit.sabr.client.id,
          error: errMsg(err),
        });
      }
    }
  }

  for (const client of candidates) {
    if (opts.signal?.aborted) {
      throw new ResolverError("Client aborted SABR stream", 499, "common");
    }
    try {
      const attempt = await runWithAuthRetry(client, (auth) =>
        tryClientPlayback(client, videoId, auth, true),
      );
      if (!attempt?.sabr) continue;
      sabrCandidateCache.set(`${videoId}:${attempt.sabr.client.id}`, {
        sabr: attempt.sabr,
        cachedUntil: Date.now() + SABR_CANDIDATE_TTL_MS,
      });

      const opened = await openSabrAudioStream({
        videoId,
        ...attempt.sabr,
        preferredItag: opts.preferredItag,
        startTimeMs: opts.startTimeMs,
        signal: opts.signal,
      });
      return await primeSabrStream(opened);
    } catch (err) {
      if (opts.signal?.aborted) {
        throw new ResolverError("Client aborted SABR stream", 499, "common");
      }
      const msg = errMsg(err);
      errors.push(`${client.id}: ${msg}`);
      log.debug("sabr", "client attempt failed", { id: videoId, client: client.id, error: msg });
    }
  }

  throw new ResolverError(
    errors.length > 0
      ? `All SABR clients failed (${errors.join(" | ")})`
      : `No SABR-capable stream available for ${videoId}`,
    502,
    "suspicious",
  );
}

function isClientRunnable(client: ClientProfile): boolean {
  return !client.requiresAuth || hasAuthConfiguredFor(client);
}

function selectClients(clientId: string | undefined, sabrOnly: boolean): ClientProfile[] {
  if (clientId) {
    const profile = getClientProfile(clientId);
    if (!profile) {
      throw new ResolverError(`Unknown YouTube client: ${clientId}`, 400, "common");
    }
    const opts = getClientOptions(profile.id);
    if (!opts.enabled || !opts.playback) {
      throw new ResolverError(`Client ${profile.id} playback is disabled in config`, 400, "common");
    }
    if (sabrOnly && !isSabrAllowed(profile)) {
      throw new ResolverError(`Client ${profile.id} does not allow SABR playback`, 400, "common");
    }
    return [profile];
  }
  let pool = getClientsFor("playback").filter(isClientRunnable);
  if (sabrOnly) {
    pool = pool.filter(isSabrAllowed);
  }
  return pool;
}

async function runWithAuthRetry<T>(
  client: ClientProfile,
  fn: (auth: YoutubeAuthLease | null) => Promise<T | null>,
): Promise<T | null> {
  const wantsOAuth = Boolean(client.supportsOAuth && hasAuthConfiguredFor(client, "oauth"));
  const wantsCookie = Boolean(client.supportsCookie && hasAuthConfiguredFor(client, "cookie"));
  const wantsAuth = wantsOAuth || wantsCookie;
  const authTarget: AuthTarget = wantsOAuth ? (client.oauthClient ?? "TV") : "COOKIE";
  let attempts = wantsAuth ? 2 : 1;
  let forceRefresh = false;

  while (attempts > 0) {
    attempts -= 1;
    const auth = wantsAuth ? await getYoutubeAuth(authTarget, forceRefresh) : null;
    if (
      client.requiresAuth &&
      (!auth || (!(client.supportsOAuth && auth.authorization) && !(client.supportsCookie && auth.cookie)))
    ) {
      return null;
    }

    try {
      return await fn(auth);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isAuthFailure =
        msg.includes("HTTP 401") ||
        msg.includes("HTTP 403") ||
        msg.includes("LOGIN_REQUIRED") ||
        msg.includes("Sign in to confirm") ||
        msg.includes("not a bot");

      const usedLeaseCredential = Boolean(
        auth &&
          auth.source === "keys-api" &&
          ((client.supportsOAuth && auth.authorization) || (client.supportsCookie && auth.cookie)),
      );
      if (usedLeaseCredential && auth && isAuthFailure && attempts > 0) {
        const kind = client.supportsOAuth ? "TOKEN_DEAD" : "COOKIE_DEAD";
        await reportAuthFailure(auth, kind, `${client.id}: ${msg}`);
        forceRefresh = true;
        continue;
      }
      throw err;
    }
  }
  return null;
}

function formatLiveDescriptor(
  videoId: string,
  live: LiveSegmentCandidate,
  baseUrl = "",
): StreamResponse {
  liveCandidateCache.set(`${videoId}:${live.client.id}`, {
    live,
    cachedUntil: Date.now() + SABR_CANDIDATE_TTL_MS,
  });
  const origin = baseUrl.replace(/\/+$/, "");
  const params = new URLSearchParams({
    id: videoId,
    client: live.client.id,
    itag: String(live.itag),
  });
  return {
    url: `${origin}/v1/live?${params.toString()}`,
    format: "direct",
    headers: live.headers,
    client: live.client.id,
    itag: live.itag,
    mimeType: live.mimeType,
  };
}

export function stripLeadingInitBoxes(buf: Uint8Array): Uint8Array {
  let pos = 0;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  while (pos + 8 <= buf.byteLength) {
    const size = view.getUint32(pos, false);
    if (size < 8 || pos + size > buf.byteLength) break;
    const box = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    if (box === "moof" || box === "mdat") {
      return pos === 0 ? buf : buf.subarray(pos);
    }
    if (box === "ftyp" || box === "moov" || box === "sidx" || box === "emsg" || box === "free" || box === "skip") {
      pos += size;
      continue;
    }
    break;
  }
  return buf;
}

function extractSequenceNumber(buf: Uint8Array): number | null {
  const head = Buffer.from(buf.subarray(0, Math.min(buf.byteLength, 4096))).toString("latin1");
  const m = /Sequence-Number:\s*(\d+)/.exec(head);
  if (!m?.[1]) return null;
  const seq = Number.parseInt(m[1], 10);
  return Number.isFinite(seq) ? seq : null;
}

async function fetchLiveSegmentChunk(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ status: number; finalUrl: string; data: Uint8Array }> {
  const res = await fetch(url, {
    headers,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12_000)]) : AbortSignal.timeout(12_000),
  });
  const finalUrl = res.url || url;
  if (res.status === 204) {
    await res.body?.cancel().catch(() => {});
    return { status: 204, finalUrl, data: new Uint8Array() };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ResolverError(`Live segment HTTP ${res.status}`, 502, "suspicious");
  }
  const data = new Uint8Array(await res.arrayBuffer());
  return { status: res.status, finalUrl, data };
}

function buildLiveSegmentUrl(baseUrl: string, rn: number, sq?: number): string {
  const u = new URL(baseUrl);
  u.searchParams.set("rn", String(rn));
  if (sq !== undefined) {
    u.searchParams.set("rbuf", "0");
    u.searchParams.set("sq", String(sq));
  }
  return u.toString();
}

async function openLiveSegmentStream(
  candidate: LiveSegmentCandidate,
  signal?: AbortSignal,
): Promise<{ audioStream: ReadableStream<Uint8Array>; mimeType: string; itag: number }> {
  let finalUrl = candidate.url;
  const initial = await fetchLiveSegmentChunk(buildLiveSegmentUrl(finalUrl, 0), candidate.headers, signal);
  if (initial.data.byteLength === 0) {
    throw new ResolverError("Live segment stream returned empty initial chunk", 502, "suspicious");
  }
  finalUrl = initial.finalUrl;
  let seq = extractSequenceNumber(initial.data);
  let rn = 0;
  let lead: Uint8Array | undefined = initial.data;

  const audioStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (lead) {
        const chunk = lead;
        lead = undefined;
        controller.enqueue(chunk);
        return;
      }
      if (seq === null || signal?.aborted) {
        controller.close();
        return;
      }

      rn += 1;
      const nextSq = seq + 1;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        if (signal?.aborted) {
          controller.close();
          return;
        }
        const seg = await fetchLiveSegmentChunk(
          buildLiveSegmentUrl(finalUrl, rn, nextSq),
          candidate.headers,
          signal,
        );
        finalUrl = seg.finalUrl;
        if (seg.status === 204 || seg.data.byteLength === 0) {
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        seq = extractSequenceNumber(seg.data) ?? nextSq;
        const payload = stripLeadingInitBoxes(seg.data);
        if (payload.byteLength > 0) {
          controller.enqueue(payload);
          return;
        }
      }
      controller.close();
    },
  });

  return {
    audioStream,
    mimeType: candidate.mimeType,
    itag: candidate.itag,
  };
}

export async function resolveLiveHttpStream(
  videoId: string,
  opts: { clientId?: string; preferredItag?: number; signal?: AbortSignal } = {},
): Promise<{ audioStream: ReadableStream<Uint8Array>; mimeType: string; itag: number }> {
  if (opts.signal?.aborted) {
    throw new ResolverError("Client aborted live stream", 499, "common");
  }
  if (opts.clientId) {
    const hit = liveCandidateCache.get(`${videoId}:${opts.clientId}`);
    if (hit) {
      try {
        return await openLiveSegmentStream(hit.live, opts.signal);
      } catch (err) {
        liveCandidateCache.delete(`${videoId}:${opts.clientId}`);
        if (opts.signal?.aborted) {
          throw new ResolverError("Client aborted live stream", 499, "common");
        }
        log.warn("live", "cached candidate failed, retrying fresh player", {
          id: videoId,
          client: hit.live.client.id,
          error: errMsg(err),
        });
      }
    }
  }

  const candidates = selectClients(opts.clientId, false);
  const errors: string[] = [];
  let firstSabr: SabrCandidate | undefined;

  for (const client of candidates) {
    if (opts.signal?.aborted) {
      throw new ResolverError("Client aborted live stream", 499, "common");
    }
    try {
      const attempt = await runWithAuthRetry(client, (auth) =>
        tryClientPlayback(client, videoId, auth, false),
      );
      if (!attempt) continue;
      if (attempt.liveSegment) {
        liveCandidateCache.set(`${videoId}:${attempt.liveSegment.client.id}`, {
          live: attempt.liveSegment,
          cachedUntil: Date.now() + SABR_CANDIDATE_TTL_MS,
        });
        return await openLiveSegmentStream(attempt.liveSegment, opts.signal);
      }
      if (attempt.sabr && !firstSabr) {
        firstSabr = attempt.sabr;
      }
    } catch (err) {
      if (opts.signal?.aborted) {
        throw new ResolverError("Client aborted live stream", 499, "common");
      }
      errors.push(`${client.id}: ${errMsg(err)}`);
    }
  }

  if (firstSabr) {
    const sabr = await resolveSabrHttpStream(videoId, {
      clientId: firstSabr.client.id,
      preferredItag: opts.preferredItag ?? firstSabr.selectedFormat.itag,
      signal: opts.signal,
    });
    return {
      audioStream: sabr.audioStream,
      mimeType: sabr.selectedFormat.mimeType ?? "audio/mp4",
      itag: sabr.selectedFormat.itag,
    };
  }

  throw new ResolverError(
    errors.length > 0
      ? `All live clients failed (${errors.join(" | ")})`
      : `No live stream available for ${videoId}`,
    502,
    "suspicious",
  );
}

function formatSabrDescriptor(
  videoId: string,
  sabr: SabrCandidate,
  baseUrl = "",
): StreamResponse {
  sabrCandidateCache.set(`${videoId}:${sabr.client.id}`, {
    sabr,
    cachedUntil: Date.now() + SABR_CANDIDATE_TTL_MS,
  });
  const origin = baseUrl.replace(/\/+$/, "");
  const params = new URLSearchParams({
    id: videoId,
    client: sabr.client.id,
    itag: String(sabr.selectedFormat.itag),
  });
  return {
    url: `${origin}/v1/sabr?${params.toString()}`,
    format: "sabr",
    headers: { "User-Agent": sabr.client.userAgent },
    client: sabr.client.id,
    itag: sabr.selectedFormat.itag,
    mimeType: sabr.selectedFormat.mimeType,
  };
}

async function tryClientPlayback(
  client: ClientProfile,
  videoId: string,
  auth: YoutubeAuthLease | null,
  sabrWanted: boolean,
): Promise<PlayerAttemptResult | null> {
  let poToken: string | undefined = auth?.poToken;
  let visitorData: string | undefined = auth?.visitorData;
  const tvOAuth = client.id === "TVHTML5" && Boolean(auth?.authorization);
  const livingRoomPoTokenId =
    tvOAuth && client.applyPoToken ? await fetchLivingRoomPoTokenId() : undefined;

  const [pot, solver] = await Promise.all([
    client.applyPoToken && !poToken
      ? getPoToken({
          videoId,
          client: client.id,
          visitorData,
          contentBinding: livingRoomPoTokenId,
        })
      : Promise.resolve(null),
    client.useSignatureTimestamp ? getPlayerSolver() : Promise.resolve(null),
  ]);

  if (pot) {
    poToken = pot.videoIdToken ?? pot.visitorDataToken;
    visitorData = visitorData ?? pot.visitorData;
  }

  const sts = solver?.sts;
  const playerUrl = solver?.playerUrl;

  const body = await buildRequestBody(client, {
    videoId,
    params: client.params,
    poToken,
    visitorData,
    livingRoomPoTokenId,
    sts,
  });

  const json = await postInnertube(
    `${INNERTUBE_BASE}/player?prettyPrint=false`,
    client,
    body,
    client.origin,
    auth,
  );
  const status = json?.playabilityStatus?.status;
  if (status !== "OK") {
    const reason =
      json?.playabilityStatus?.reason ??
      json?.playabilityStatus?.errorScreen?.playerErrorMessageRenderer?.subreason?.simpleText ??
      status ??
      "unknown";
    throw new ResolverError(`${status ?? "ERR"}: ${String(reason)}`, 422, "common");
  }

  const streaming = json?.streamingData;
  if (!streaming) {
    throw new ResolverError("missing streamingData", 502, "suspicious");
  }

  const isLive = isLiveResponse(json);
  const potUsed = Boolean(poToken);
  const authSource =
    auth && ((client.supportsOAuth && auth.authorization) || (client.supportsCookie && auth.cookie))
      ? client.supportsOAuth
        ? auth.source
        : `${auth.source}:cookie`
      : "none";

  const authKey = auth?.keyName ?? auth?.keyId;

  let sabrCandidate: SabrCandidate | undefined;
  if (isSabrAllowed(client)) {
    const fields = extractSabrFields(json, client.clientVersion);
    if (fields.serverAbrStreamingUrl && fields.ustreamerConfig) {
      const selectedFormat = pickSabrAudioFormat(fields.formats);
      if (selectedFormat) {
        sabrCandidate = {
          client,
          serverAbrStreamingUrl: fields.serverAbrStreamingUrl,
          ustreamerConfig: fields.ustreamerConfig,
          formats: fields.formats,
          heartbeatParams: fields.heartbeatParams,
          activeVersion: fields.activeVersion,
          isLive,
          isPostLiveDvr: fields.isPostLiveDvr,
          playerUrl,
          sts,
          auth,
          poToken,
          visitorData,
          contentBinding: livingRoomPoTokenId,
          selectedFormat,
        };
      }
    }
  }

  if ((sabrWanted || isLive) && sabrCandidate) {
    return { sabr: sabrCandidate, pot: potUsed, auth: authSource, authKey, cipher: false };
  }

  if (!sabrWanted && isLive && typeof streaming.hlsManifestUrl === "string" && streaming.hlsManifestUrl) {
    const streamHeaders = { "User-Agent": client.userAgent };
    const hlsProbe = await probeHlsStream(streaming.hlsManifestUrl, streamHeaders);
    if (hlsProbe.ok) {
      return {
        stream: {
          url: hlsProbe.url,
          format: "hls",
          headers: streamHeaders,
          client: client.id,
        },
        pot: potUsed,
        auth: authSource,
        authKey,
        cipher: false,
      };
    }
    log.debug("stream", "live HLS probe rejected", {
      id: videoId,
      client: client.id,
      status: hlsProbe.status,
      error: hlsProbe.error,
    });
  }

  let directStream: StreamResponse | undefined;
  let cipherUsed = false;
  const potAttested = Boolean(pot?.attested || process.env.WEBPO_URL?.trim());
  const tvOAuthSabrReady = !tvOAuth || Boolean(livingRoomPoTokenId && poToken);
  const directCandidates = sabrWanted ? [] : collectFormats(streaming);
  const liveCandidates = isLive
    ? directCandidates.filter((f) => f.isAudioOnly && !f.mimeType.includes("webm"))
    : directCandidates;
  if (liveCandidates.length > 0) {
    const chosen = pickBestFormat(liveCandidates);
    // Prefer SABR over progressive itag=18 when an attested WebPo (SPS=1) is ready
    // and (for OAuth TVHTML5) livingRoomPoTokenId + PoT succeeded; otherwise keep full-track itag=18.
    if (!isLive && !chosen.isAudioOnly && potAttested && tvOAuthSabrReady && sabrCandidate) {
      return { sabr: sabrCandidate, pot: potUsed, auth: authSource, authKey, cipher: false };
    }
    cipherUsed = Boolean(chosen.signatureCipher);
    const resolvedRaw = chosen.signatureCipher
      ? await resolveCipherFormat(chosen.signatureCipher, playerUrl)
      : client.useSignatureTimestamp
        ? await resolvePlaybackUrl({ streamUrl: chosen.url!, playerUrl })
        : chosen.url!;

    const finalUrl = new URL(resolvedRaw);
    if (poToken && !finalUrl.searchParams.has("pot")) {
      finalUrl.searchParams.set("pot", poToken);
    }

    const expireParam = finalUrl.searchParams.get("expire");
    const expiresAt = expireParam ? Number.parseInt(expireParam, 10) * 1000 : undefined;
    const streamUrl = finalUrl.toString();
    const streamHeaders = { "User-Agent": client.userAgent };

    if (isLive || isSegmentedLiveUrl(streamUrl)) {
      const probe = await probeLiveSegmentStream(streamUrl, streamHeaders);
      if (probe.ok) {
        return {
          liveSegment: {
            client,
            url: streamUrl,
            headers: streamHeaders,
            itag: chosen.itag,
            mimeType: chosen.mimeType,
          },
          sabr: sabrCandidate,
          pot: potUsed,
          auth: authSource,
          authKey,
          cipher: cipherUsed,
        };
      }
      log.debug("stream", "live segment probe rejected", {
        id: videoId,
        client: client.id,
        itag: chosen.itag,
        status: probe.status,
        error: probe.error,
      });
    } else {
      let directOk = true;
      if (client.verifyDirect) {
        const probe = await probeDirectStream(streamUrl, streamHeaders);
        directOk = probe.ok;
        if (!probe.ok) {
          log.debug("stream", "direct probe rejected", {
            id: videoId,
            client: client.id,
            itag: chosen.itag,
            status: probe.status,
            error: probe.error,
          });
        }
      }

      if (directOk) {
        directStream = {
          url: streamUrl,
          format: "direct",
          headers: streamHeaders,
          client: client.id,
          itag: chosen.itag,
          mimeType: chosen.mimeType,
          expiresAt: Number.isFinite(expiresAt) ? expiresAt : undefined,
        };
      }
    }
  }

  if (directStream) {
    return { stream: directStream, sabr: sabrCandidate, pot: potUsed, auth: authSource, authKey, cipher: cipherUsed };
  }
  if (sabrCandidate) {
    return { sabr: sabrCandidate, pot: potUsed, auth: authSource, authKey, cipher: false };
  }

  if (typeof streaming.serverAbrStreamingUrl === "string" && streaming.serverAbrStreamingUrl) {
    throw new ResolverError("SABR response missing usable audio format", 422, "suspicious");
  }
  throw new ResolverError("no usable audio format URLs", 502, "suspicious");
}

async function probeLiveSegmentStream(
  url: string,
  headers: Record<string, string>,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  try {
    const res = await fetch(buildLiveSegmentUrl(url, 0), {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(4_000),
    });
    const ok = res.status === 200;
    await res.body?.cancel().catch(() => {});
    return ok ? { ok: true, status: res.status } : { ok: false, status: res.status };
  } catch (err) {
    return { ok: false, error: errMsg(err) };
  }
}

async function probeDirectStream(
  url: string,
  headers: Record<string, string>,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { ...headers, Range: "bytes=0-" },
      signal: AbortSignal.timeout(4_000),
    });
    const ok = res.status === 200 || res.status === 206;
    await res.body?.cancel().catch(() => {});
    return ok ? { ok: true, status: res.status } : { ok: false, status: res.status };
  } catch (err) {
    return { ok: false, error: errMsg(err) };
  }
}

async function probeHlsStream(
  masterUrl: string,
  headers: Record<string, string>,
): Promise<{ ok: boolean; url: string; status?: number; error?: string }> {
  try {
    const masterRes = await fetch(masterUrl, {
      headers,
      signal: AbortSignal.timeout(4_000),
    });
    if (!masterRes.ok) {
      await masterRes.body?.cancel().catch(() => {});
      return { ok: false, url: masterUrl, status: masterRes.status };
    }
    const masterBody = await masterRes.text();
    const audioUrl = pickMasterAudioPlaylistUrl(masterBody, masterUrl);
    const targetUrl = audioUrl ?? pickLowestVariantUrl(masterBody, masterUrl) ?? masterUrl;

    let mediaBody = masterBody;
    if (targetUrl !== masterUrl) {
      const mediaRes = await fetch(targetUrl, {
        headers,
        signal: AbortSignal.timeout(4_000),
      });
      if (!mediaRes.ok) {
        await mediaRes.body?.cancel().catch(() => {});
        return { ok: false, url: targetUrl, status: mediaRes.status };
      }
      mediaBody = await mediaRes.text();
    }

    const firstSeg = mediaBody
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith("#"));
    if (!firstSeg) {
      return { ok: false, url: targetUrl, error: "empty HLS media playlist" };
    }
    const segUrl = new URL(firstSeg, targetUrl).toString();
    const segRes = await fetch(segUrl, {
      headers,
      signal: AbortSignal.timeout(4_000),
    });
    const ok = segRes.status === 200 || segRes.status === 206;
    await segRes.body?.cancel().catch(() => {});
    return ok
      ? { ok: true, url: audioUrl ?? masterUrl, status: segRes.status }
      : { ok: false, url: targetUrl, status: segRes.status };
  } catch (err) {
    return { ok: false, url: masterUrl, error: errMsg(err) };
  }
}

function pickMasterAudioPlaylistUrl(master: string, baseUrl: string): string | null {
  let fallback: string | null = null;
  let defaultAudio: string | null = null;
  for (const raw of master.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("#EXT-X-MEDIA:") || !line.includes("TYPE=AUDIO")) continue;
    const uriMatch = line.match(/URI="([^"]+)"/);
    if (!uriMatch?.[1]) continue;
    const resolved = new URL(uriMatch[1], baseUrl).toString();
    if (line.includes("DEFAULT=YES")) {
      defaultAudio = resolved;
    } else if (!fallback) {
      fallback = resolved;
    }
  }
  return defaultAudio ?? fallback;
}

function pickLowestVariantUrl(master: string, baseUrl: string): string | null {
  let best: { bw: number; url: string } | null = null;
  let pendingBw: number | null = null;
  for (const raw of master.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const m = line.match(/BANDWIDTH=(\d+)/);
      pendingBw = m ? Number.parseInt(m[1], 10) : 0;
    } else if (!line.startsWith("#")) {
      const bw = pendingBw ?? 0;
      pendingBw = null;
      const resolved = new URL(line, baseUrl).toString();
      if (!best || bw < best.bw) {
        best = { bw, url: resolved };
      }
    }
  }
  return best?.url ?? null;
}

function resolveCipherFormat(signatureCipher: string, playerUrl?: string): Promise<string> {
  const params = new URLSearchParams(signatureCipher);
  const streamUrl = params.get("url");
  if (!streamUrl) {
    return Promise.reject(new ResolverError("signatureCipher missing url", 502, "suspicious"));
  }
  return resolvePlaybackUrl({
    streamUrl,
    playerUrl,
    encryptedSignature: params.get("s") ?? undefined,
    signatureKey: params.get("sp") ?? "sig",
  });
}

export function collectFormats(streaming: any): FormatCandidate[] {
  const out: FormatCandidate[] = [];
  const push = (fmt: any, isAdaptive: boolean) => {
    if (!fmt || (typeof fmt.url !== "string" && typeof fmt.signatureCipher !== "string")) {
      return;
    }
    const mimeType = typeof fmt.mimeType === "string" ? fmt.mimeType : "";
    const itag = Number(fmt.itag ?? 0);
    const isAudioOnly = mimeType.startsWith("audio/");
    if (!isAudioOnly && itag !== 18) return;
    const audioTrackName = String(fmt.audioTrack?.displayName ?? "").toLowerCase();
    const isOriginalAudio =
      audioTrackName.includes("original") && !audioTrackName.includes("descriptive");

    out.push({
      itag,
      mimeType,
      bitrate: Number(fmt.bitrate ?? 0),
      url: fmt.url,
      signatureCipher: fmt.signatureCipher,
      isDefaultAudio: fmt.audioTrack?.audioIsDefault !== false,
      isOriginalAudio,
      isAudioOnly: isAdaptive || isAudioOnly,
    });
  };

  for (const fmt of streaming.adaptiveFormats ?? []) push(fmt, true);
  for (const fmt of streaming.formats ?? []) push(fmt, false);
  return out;
}

export function pickBestFormat(candidates: FormatCandidate[]): FormatCandidate {
  const hasOriginalAudio = candidates.some((candidate) => candidate.isOriginalAudio);
  const score = (f: FormatCandidate): number => {
    let s = 0;
    if (f.isAudioOnly) s += 10_000_000;
    if (f.isDefaultAudio) s += 5_000_000;
    if (hasOriginalAudio && f.isOriginalAudio) s += 15_000_000;
    if (f.mimeType.includes("audio/webm")) s += 1_000_000;
    else if (f.mimeType.includes("audio/mp4")) s += 500_000;
    return s + Math.min(f.bitrate, 499_999);
  };

  return candidates.reduce((best, cur) => (score(cur) > score(best) ? cur : best));
}

async function searchWithClients(
  kind: "video" | "music",
  query: string,
  clients: ClientProfile[],
  run: (client: ClientProfile, auth: YoutubeAuthLease | null) => Promise<any[]>,
) {
  const start = Date.now();
  for (const client of clients) {
    if (!isClientRunnable(client)) continue;
    try {
      const tracks = await runWithAuthRetry(client, async (auth) => {
        const parsed = await run(client, auth);
        return parsed.length > 0 ? parsed : null;
      });
      if (tracks) {
        log.info("resolve", "search ready", {
          kind,
          client: client.id,
          query,
          results: tracks.length,
          elapsed_ms: Date.now() - start,
        });
        return tracks;
      }
      log.debug("resolve", "search client returned empty", { kind, client: client.id, query });
    } catch (err) {
      log.warn("resolve", "search client failed", {
        kind,
        client: client.id,
        error: errMsg(err),
      });
    }
  }
  log.warn("resolve", "search returned empty", { kind, query, elapsed_ms: Date.now() - start });
  return [];
}

function searchVideo(query: string) {
  return searchWithClients("video", query, clientsFor("search", false), async (client, auth) => {
    const body = await buildRequestBody(client, {
      query,
      params: SEARCH_PARAMS,
      visitorData: auth?.visitorData,
    });
    const json = await postInnertube(
      `${INNERTUBE_BASE}/search?prettyPrint=false`,
      client,
      body,
      client.origin,
      auth,
    );
    return parseSearchTracks(json);
  });
}

function searchMusic(query: string) {
  return searchWithClients("music", query, getClientsFor("musicSearch"), async (client, auth) => {
    const body = await buildRequestBody(client, {
      query,
      params: MUSIC_SEARCH_PARAMS,
      visitorData: auth?.visitorData,
    });
    const json = await postInnertube(
      `${innertubeBase(client)}/search?prettyPrint=false`,
      client,
      body,
      client.origin,
      auth,
    );
    return parseMusicSearchTracks(json);
  });
}

async function loadVideoMetadata(videoId: string, music = false) {
  const start = Date.now();
  const authEnabled = hasAuthConfigured();
  const configured = clientsFor("video", music).filter(isClientRunnable);

  // If the first two configured clients are unauthenticated native clients, race for the fastest valid meta.
  let remaining = configured;
  if (
    !music &&
    !authEnabled &&
    configured.length >= 2 &&
    !configured[0].verifyDirect &&
    !configured[0].requiresAuth &&
    !configured[1].verifyDirect &&
    !configured[1].requiresAuth
  ) {
    const pair = configured.slice(0, 2);
    const racedIds = pair.map((c) => c.id).join("+");
    try {
      const hit = await Promise.any(
        pair.map(async (c) => {
          const meta = await fetchVideoMeta(c, videoId, music);
          if (!meta) throw new Error("missing metadata");
          return { client: c.id, meta };
        }),
      );
      log.info("resolve", "metadata ready", {
        id: videoId,
        client: hit.client,
        title: hit.meta.title,
        source: "race",
        raced: racedIds,
        prewarmed: Boolean(getCachedStream(videoId)),
        elapsed_ms: Date.now() - start,
      });
      return hit.meta;
    } catch (agg) {
      const raceErrors =
        agg instanceof AggregateError
          ? pair.map((c, i) => `${c.id}: ${errMsg(agg.errors[i])}`).join(" | ")
          : errMsg(agg);
      log.warn("resolve", "metadata race failed, trying fallbacks", {
        id: videoId,
        raced: racedIds,
        errors: raceErrors,
      });
      remaining = configured.slice(2);
    }
  }

  for (const client of remaining) {
    try {
      const meta = await fetchVideoMeta(client, videoId, music);
      if (meta) {
        log.info("resolve", "metadata ready", {
          id: videoId,
          client: client.id,
          title: meta.title,
          source: "fallback",
          prewarmed: Boolean(getCachedStream(videoId)),
          elapsed_ms: Date.now() - start,
        });
        return meta;
      }
      log.debug("resolve", "metadata missing details", { id: videoId, client: client.id });
    } catch (err) {
      log.warn("resolve", "metadata client failed", {
        id: videoId,
        client: client.id,
        error: errMsg(err),
      });
    }
  }
  log.warn("resolve", "metadata not found", { id: videoId, elapsed_ms: Date.now() - start });
  return null;
}

async function fetchVideoMeta(client: ClientProfile, videoId: string, music = false) {
  return runWithAuthRetry(client, async (auth) => {
    const body = await buildRequestBody(client, {
      videoId,
      params: client.params,
      visitorData: auth?.visitorData,
    });
    const json = await postInnertube(
      `${innertubeBase(client)}/player?prettyPrint=false`,
      client,
      body,
      client.origin,
      auth,
    );
    const details = json?.videoDetails;
    if (!details?.videoId) return null;

    if (
      !getCachedStream(videoId) &&
      !isLiveResponse(json) &&
      json?.playabilityStatus?.status === "OK" &&
      json?.streamingData
    ) {
      const candidates = collectFormats(json.streamingData);
      if (candidates.length > 0) {
        const chosen = pickBestFormat(candidates);
        if (!client.verifyDirect && !client.useSignatureTimestamp && (chosen.url || chosen.signatureCipher)) {
          const resolvedRaw = chosen.url
            ? chosen.url
            : await resolveCipherFormat(chosen.signatureCipher!).catch(() => "");
          if (resolvedRaw && !isSegmentedLiveUrl(resolvedRaw)) {
            const expireParam = new URL(resolvedRaw).searchParams.get("expire");
            const expiresAt = expireParam ? Number.parseInt(expireParam, 10) * 1000 : undefined;
            cacheDirectStream(videoId, {
              url: resolvedRaw,
              format: "direct",
              headers: { "User-Agent": client.userAgent },
              client: client.id,
              itag: chosen.itag,
              mimeType: chosen.mimeType,
              expiresAt: Number.isFinite(expiresAt) ? expiresAt : undefined,
            });
          }
        }
      }
    }

    const isStream = Boolean(details.isLive);
    const secs = Number.parseInt(String(details.lengthSeconds ?? ""), 10);
    const lengthMs = !isStream && Number.isFinite(secs) && secs > 0 ? secs * 1000 : null;

    return buildTrackMeta({
      id: String(details.videoId),
      title: details.title,
      author: details.author,
      lengthMs,
      isStream,
      artworkUrl: bestThumbnail(details),
      music: music || client.id === "WEB_REMIX",
    });
  });
}

async function loadMix(mixId: string, selectedVideoId?: string, music = false) {
  // A curated mix has no seed video; on the music host browse returns the whole list under its name.
  if (music && !selectedVideoId) {
    try {
      const playlist = await loadPlaylist(mixId, undefined, 100, true);
      if (playlist) return playlist;
    } catch (err) {
      log.debug("resolve", "mix browse unavailable", { id: mixId, error: errMsg(err) });
    }
  }

  const start = Date.now();
  const clients = clientsFor("playlist", music).filter(isClientRunnable);
  for (const client of clients) {
    try {
      const mix = await runWithAuthRetry(client, async (auth) => {
        const body = await buildRequestBody(client, {
          playlistId: mixId,
          ...(selectedVideoId ? { videoId: selectedVideoId } : {}),
          visitorData: auth?.visitorData,
        });
        if (client.id === "WEB_REMIX") {
          body.enablePersistentPlaylistPanel = true;
          body.isAudioOnly = true;
          body.tunerSettingValue = "AUTOMIX_SETTING_NORMAL";
        }
        const json = await postInnertube(
          `${innertubeBase(client)}/next?prettyPrint=false`,
          client,
          body,
          client.origin,
          auth,
        );
        return parseMixPlaylist(json, selectedVideoId, music);
      });
      if (mix) {
        log.info("resolve", "playlist ready", {
          kind: "mix",
          id: mixId,
          client: client.id,
          title: mix.name,
          tracks: mix.tracks.length,
          elapsed_ms: Date.now() - start,
        });
        return mix;
      }
      log.debug("resolve", "mix client returned empty", { id: mixId, client: client.id });
    } catch (err) {
      log.warn("resolve", "playlist client failed", {
        kind: "mix",
        id: mixId,
        client: client.id,
        error: errMsg(err),
      });
    }
  }
  log.warn("resolve", "mix not found", { id: mixId, elapsed_ms: Date.now() - start });
  return null;
}

async function loadPlaylist(
  playlistId: string,
  selectedVideoId: string | undefined,
  limit: number,
  music = false,
) {
  const start = Date.now();
  const cap = Math.max(1, Math.min(limit, 1000));
  const clients = clientsFor("playlist", music).filter(isClientRunnable);

  for (const client of clients) {
    let pages = 1;
    try {
      const playlist = await runWithAuthRetry(client, async (auth) => {
        const base = innertubeBase(client);
        const firstBody = await buildRequestBody(client, {
          browseId: playlistId.startsWith("VL") ? playlistId : `VL${playlistId}`,
          visitorData: auth?.visitorData,
        });
        const json = await postInnertube(
          `${base}/browse?prettyPrint=false`,
          client,
          firstBody,
          client.origin,
          auth,
        );

        const alertError = extractPlaylistError(json);
        if (alertError) throw new ResolverError(alertError, 400, "common");

        const shelf = musicPlaylistShelf(json);
        const name = playlistTitle(json, shelf);

        let sections: unknown = null;
        let videoList: any;
        if (shelf) {
          videoList = shelf;
        } else {
          const browseTabs =
            json?.contents?.twoColumnBrowseResultsRenderer?.tabs ??
            json?.contents?.singleColumnBrowseResultsRenderer?.tabs;
          sections = browseTabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents;
          if (!Array.isArray(sections) || sections.length === 0) return null;

          const firstItems = (sections[0] as any)?.itemSectionRenderer?.contents;
          videoList = firstItems?.[0]?.playlistVideoListRenderer ?? firstItems;
          if (!videoList) return null;
        }

        const tracks = [];
        let batch = extractPlaylistBatch(videoList);
        tracks.push(...batch.tracks);

        let continuation =
          batch.continuation ??
          extractContinuationToken(videoList) ??
          extractContinuationToken(sections);
        while (continuation && tracks.length < cap && pages < 11) {
          pages += 1;
          const nextBody = await buildRequestBody(client, {
            continuation,
            visitorData: auth?.visitorData,
          });
          const token = encodeURIComponent(continuation);
          const browseUrl =
            client.id === "WEB_REMIX"
              ? `${base}/browse?prettyPrint=false&ctoken=${token}&continuation=${token}`
              : `${base}/browse?prettyPrint=false`;
          const nextJson = await postInnertube(browseUrl, client, nextBody, client.origin, auth);
          const nextList = playlistContinuation(nextJson);
          if (!nextList) break;
          batch = extractPlaylistBatch(nextList);
          tracks.push(...batch.tracks);
          continuation = batch.continuation ?? extractContinuationToken(nextList);
        }

        const trimmed = tracks.slice(0, cap);
        if (trimmed.length === 0) return null;

        const selectedTrack = selectedVideoId
          ? Math.max(0, trimmed.findIndex((t) => t.identifier === selectedVideoId))
          : 0;

        return {
          name: String(name),
          selectedTrack,
          tracks: trimmed,
          pluginInfo: { type: "playlist" },
        };
      });
      if (playlist) {
        log.info("resolve", "playlist ready", {
          kind: "playlist",
          id: playlistId,
          client: client.id,
          title: playlist.name,
          tracks: playlist.tracks.length,
          pages,
          elapsed_ms: Date.now() - start,
        });
        return playlist;
      }
      log.debug("resolve", "playlist client returned empty", { id: playlistId, client: client.id });
    } catch (err) {
      if (err instanceof ResolverError && err.status === 400) throw err;
      log.warn("resolve", "playlist client failed", {
        kind: "playlist",
        id: playlistId,
        client: client.id,
        error: errMsg(err),
      });
    }
  }
  log.warn("resolve", "playlist not found", { id: playlistId, elapsed_ms: Date.now() - start });
  return null;
}

function musicPlaylistShelf(json: any): any | null {
  const paths: Array<Array<string | number>> = [
    ["contents", "twoColumnBrowseResultsRenderer", "secondaryContents", "sectionListRenderer", "contents", 0, "musicPlaylistShelfRenderer"],
    ["contents", "twoColumnBrowseResultsRenderer", "secondaryContents", "sectionListRenderer", "contents", 0, "musicShelfRenderer"],
    ["contents", "singleColumnBrowseResultsRenderer", "tabs", 0, "tabRenderer", "content", "sectionListRenderer", "contents", 0, "musicPlaylistShelfRenderer"],
    ["contents", "singleColumnBrowseResultsRenderer", "tabs", 0, "tabRenderer", "content", "sectionListRenderer", "contents", 0, "musicShelfRenderer"],
  ];
  for (const path of paths) {
    let node: any = json;
    for (const key of path) {
      node = node?.[key];
      if (!node) break;
    }
    if (node) return node;
  }
  return findRenderer(json, "musicPlaylistShelfRenderer");
}

function findRenderer(node: any, key: string): any | null {
  if (!node || typeof node !== "object") return null;
  if (!Array.isArray(node) && node[key]) return node[key];
  for (const value of Object.values(node)) {
    const found = findRenderer(value, key);
    if (found) return found;
  }
  return null;
}

function playlistTitle(json: any, shelf: any): string {
  const headers = [
    json?.header?.playlistHeaderRenderer,
    json?.header?.pageHeaderRenderer,
    json?.header?.musicDetailHeaderRenderer,
    json?.header?.musicResponsiveHeaderRenderer,
    json?.header?.musicImmersiveHeaderRenderer,
    json?.contents?.twoColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content
      ?.sectionListRenderer?.contents?.[0]?.musicResponsiveHeaderRenderer,
    json?.metadata?.playlistMetadataRenderer,
  ];
  for (const header of headers) {
    if (!header) continue;
    if (typeof header.title === "string" && header.title) return header.title;
    const title = textOf(header.title);
    if (title) return title;
    if (typeof header.pageTitle === "string" && header.pageTitle) return header.pageTitle;
  }
  return musicShelfAlbumName(shelf) ?? "YouTube Playlist";
}

function playlistContinuation(json: any): any | null {
  const contents = json?.continuationContents;
  const continuation =
    contents?.playlistVideoListContinuation ??
    contents?.musicPlaylistShelfContinuation ??
    contents?.musicShelfContinuation;
  if (continuation) return continuation;
  return (
    json?.onResponseReceivedActions?.[0]?.appendContinuationItemsAction?.continuationItems ?? null
  );
}

function extractPlaylistError(json: any): string | null {
  for (const entry of json?.alerts ?? []) {
    const alert = entry?.alertRenderer;
    if (alert?.type === "ERROR") {
      return (
        alert?.text?.simpleText ??
        alert?.text?.runs?.map((r: any) => r?.text ?? "").join("") ??
        "Playlist unavailable"
      );
    }
  }
  return null;
}

function extractContinuationToken(node: unknown): string | null {
  if (!node || typeof node !== "object") return null;
  const listToken = (node as any).continuations?.[0]?.nextContinuationData?.continuation;
  if (typeof listToken === "string" && listToken) return listToken;

  const items = Array.isArray(node) ? node : (node as any).contents;
  if (!Array.isArray(items)) return null;
  for (const item of items) {
    const viewModelToken = (item as any)?.continuationItemViewModel?.continuationCommand
      ?.innertubeCommand?.continuationCommand?.token;
    if (typeof viewModelToken === "string" && viewModelToken) return viewModelToken;

    const rendererEndpoint = (item as any)?.continuationItemRenderer?.continuationEndpoint;
    const token =
      rendererEndpoint?.continuationCommand?.token ??
      rendererEndpoint?.commandExecutorCommand?.commands?.[1]?.continuationCommand?.token;
    if (typeof token === "string" && token) return token;

    const nestedToken = (item as any)?.continuations?.[0]?.nextContinuationData?.continuation;
    if (typeof nestedToken === "string" && nestedToken) return nestedToken;
  }
  return null;
}
