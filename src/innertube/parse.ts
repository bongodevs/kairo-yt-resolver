import type { PlaylistMeta, TrackMeta } from "../types.ts";

export function textOf(node: unknown): string | null {
  if (!node || typeof node !== "object") return null;
  const obj = node as Record<string, unknown>;
  if (typeof obj.simpleText === "string" && obj.simpleText.length > 0) {
    return obj.simpleText;
  }
  if (Array.isArray(obj.runs)) {
    const joined = obj.runs
      .map((r) => (r && typeof r === "object" && typeof (r as any).text === "string" ? (r as any).text : ""))
      .join("");
    return joined.length > 0 ? joined : null;
  }
  return null;
}

export function cleanArtUrl(url: string): string {
  if (url.startsWith("//")) return cleanArtUrl(`https://${url.slice(2)}`);
  if (url.includes("googleusercontent.com") || url.includes("ggpht.com")) {
    const eq = url.indexOf("=");
    return `${eq === -1 ? url : url.slice(0, eq)}=w1000-h1000`;
  }
  if (url.includes("ytimg.com")) {
    const query = url.indexOf("?");
    return query === -1 ? url : url.slice(0, query);
  }
  return url;
}

export function thumbnailsOf(node: unknown): unknown[] | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) return node;
  const obj = node as any;
  const wrapper =
    obj.thumbnail ??
    obj.thumbnailRenderer ??
    obj.thumbnails ??
    obj.contentImage?.thumbnailViewModel?.image?.sources;
  if (!wrapper || typeof wrapper !== "object") return null;
  if (Array.isArray(wrapper)) return wrapper;
  const thumbs =
    wrapper.thumbnails ??
    wrapper.musicThumbnailRenderer?.thumbnail?.thumbnails ??
    wrapper.croppedSquareThumbnailRenderer?.thumbnail?.thumbnails;
  return Array.isArray(thumbs) ? thumbs : null;
}

export function bestThumbnail(node: unknown): string | null {
  const thumbs = thumbnailsOf(node);
  if (!thumbs || thumbs.length === 0) return null;
  let best: { url: string; width: number } | null = null;
  for (const t of thumbs as any[]) {
    if (typeof t?.url === "string") {
      const w = typeof t.width === "number" ? t.width : 0;
      if (!best || w >= best.width) best = { url: t.url, width: w };
    }
  }
  return best ? cleanArtUrl(best.url) : null;
}

export function parseDurationTextMs(raw: string | null): number | null {
  if (!raw) return null;
  const parts = raw.trim().split(":").map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => Number.isNaN(n) || n < 0)) return null;
  let secs = 0;
  for (const p of parts) secs = secs * 60 + p;
  return secs * 1000;
}

export function buildTrackMeta(opts: {
  id: string;
  title?: string | null;
  author?: string | null;
  lengthMs: number | null;
  isStream: boolean;
  artworkUrl?: string | null;
  music?: boolean;
}): TrackMeta {
  const host = opts.music ? "music.youtube.com" : "www.youtube.com";
  return {
    identifier: opts.id,
    title: opts.title?.trim() || "Unknown title",
    author: opts.author?.trim() || "Unknown artist",
    lengthMs: opts.isStream ? null : opts.lengthMs,
    isStream: opts.isStream,
    isSeekable: !opts.isStream,
    uri: `https://${host}/watch?v=${opts.id}`,
    artworkUrl: opts.artworkUrl ?? `https://i.ytimg.com/vi/${opts.id}/maxresdefault.jpg`,
    isrc: null,
  };
}

export function parseSearchTracks(json: any): TrackMeta[] {
  const sections =
    json?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents;
  if (!Array.isArray(sections)) return [];

  const tracks: TrackMeta[] = [];
  for (const sec of sections) {
    const items = sec?.itemSectionRenderer?.contents;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const v = item?.videoRenderer;
      if (!v?.videoId || v?.unplayableText) continue;
      const lengthMs = parseDurationTextMs(textOf(v.lengthText));
      if (lengthMs === null) continue;
      const author = textOf(v.longBylineText) ?? textOf(v.shortBylineText) ?? textOf(v.ownerText);
      tracks.push(
        buildTrackMeta({
          id: String(v.videoId),
          title: textOf(v.title),
          author,
          lengthMs,
          isStream: false,
          artworkUrl: bestThumbnail(v),
        }),
      );
    }
  }
  return tracks;
}

function artistFromRuns(runs: unknown): string | null {
  if (!Array.isArray(runs)) return null;
  const linked = runs
    .filter((r: any) => String(r?.navigationEndpoint?.browseEndpoint?.browseId ?? "").startsWith("UC"))
    .map((r: any) => r?.text)
    .filter((t: unknown): t is string => typeof t === "string" && t.trim().length > 0);
  if (linked.length > 0) return linked.join(", ");
  const first = runs.find((r: any) => typeof r?.text === "string" && r.text.trim().length > 0);
  return first?.text ?? null;
}

function parseMusicRow(item: any): TrackMeta | null {
  const renderer = item?.musicResponsiveListItemRenderer;
  if (!renderer) return null;
  const columns = renderer.flexColumns;
  if (!Array.isArray(columns) || columns.length === 0) return null;

  const titleNode = columns[0]?.musicResponsiveListItemFlexColumnRenderer?.text;
  const titleRuns = titleNode?.runs;
  const videoId =
    renderer.playlistItemData?.videoId ??
    (Array.isArray(titleRuns)
      ? titleRuns.find((r: any) => r?.navigationEndpoint?.watchEndpoint?.videoId)?.navigationEndpoint
          ?.watchEndpoint?.videoId
      : null) ??
    renderer.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
      ?.playNavigationEndpoint?.watchEndpoint?.videoId;
  if (typeof videoId !== "string" || !videoId) return null;

  const metaRuns = columns[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
  let lengthMs: number | null = null;
  if (Array.isArray(metaRuns)) {
    for (let i = metaRuns.length - 1; i >= 0; i -= 1) {
      const text = metaRuns[i]?.text;
      if (typeof text !== "string" || !text.includes(":")) continue;
      lengthMs = parseDurationTextMs(text);
      if (lengthMs !== null) break;
    }
  }
  if (lengthMs === null) {
    lengthMs = parseDurationTextMs(
      textOf(renderer.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text),
    );
  }

  return buildTrackMeta({
    id: String(videoId),
    title: textOf(titleNode),
    author: artistFromRuns(metaRuns),
    lengthMs,
    isStream: false,
    artworkUrl: bestThumbnail(renderer),
    music: true,
  });
}

export function parseMusicSearchTracks(json: any): TrackMeta[] {
  const tabs = json?.contents?.tabbedSearchResultsRenderer?.tabs;
  const sections = tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents;
  if (!Array.isArray(sections)) return [];

  const tracks: TrackMeta[] = [];

  for (const sec of sections) {
    const card = sec?.musicCardShelfRenderer;
    const cardId = card?.onTap?.watchEndpoint?.videoId;
    if (typeof cardId === "string" && cardId) {
      const title = textOf(card?.title) ?? card?.title?.runs?.[0]?.text;
      const secondary = card?.menu?.menuRenderer?.title?.musicMenuTitleRenderer?.secondaryText?.runs;
      const author = Array.isArray(secondary) ? secondary[0]?.text : null;
      const durText = Array.isArray(secondary) ? secondary[2]?.text ?? textOf(secondary[2]) : null;
      const lengthMs = parseDurationTextMs(typeof durText === "string" ? durText : null);
      if (lengthMs !== null) {
        tracks.push(
          buildTrackMeta({
            id: cardId,
            title,
            author,
            lengthMs,
            isStream: false,
            artworkUrl: bestThumbnail(card),
            music: true,
          }),
        );
      }
    }
  }

  const shelf = sections.find((s: any) => s?.musicShelfRenderer)?.musicShelfRenderer?.contents;
  if (!Array.isArray(shelf)) return tracks;

  for (const row of shelf) {
    const cols = row?.musicResponsiveListItemRenderer?.flexColumns;
    if (!Array.isArray(cols) || cols.length < 2) continue;

    const firstRun = cols[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0];
    const videoId = firstRun?.navigationEndpoint?.watchEndpoint?.videoId;
    const title = firstRun?.text;
    if (typeof videoId !== "string" || !videoId) continue;

    const metaRuns = cols[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
    const author = artistFromRuns(metaRuns);
    const lastRun = Array.isArray(metaRuns) ? metaRuns[metaRuns.length - 1] : null;
    if (!lastRun || lastRun.navigationEndpoint) continue;

    const lengthMs = parseDurationTextMs(typeof lastRun.text === "string" ? lastRun.text : null);
    if (lengthMs === null) continue;

    tracks.push(
      buildTrackMeta({
        id: videoId,
        title,
        author,
        lengthMs,
        isStream: false,
        artworkUrl: bestThumbnail(row?.musicResponsiveListItemRenderer),
        music: true,
      }),
    );
  }
  return tracks;
}

export function extractPlaylistBatch(videoList: any): { tracks: TrackMeta[]; continuation: string | null } {
  const rawContents = Array.isArray(videoList?.contents)
    ? videoList.contents
    : Array.isArray(videoList)
      ? videoList
      : [];

  const tracks: TrackMeta[] = [];
  let continuation: string | null = null;

  for (const entry of rawContents) {
    if (entry?.musicResponsiveListItemRenderer) {
      const track = parseMusicRow(entry);
      if (track) tracks.push(track);
      continue;
    }

    const renderer = entry?.playlistVideoRenderer;
    if (renderer) {
      if (!renderer.isPlayable || !renderer.shortBylineText || !renderer.videoId) continue;
      const secs = Number.parseInt(String(renderer.lengthSeconds ?? ""), 10);
      const lengthMs = Number.isFinite(secs) && secs >= 0 ? secs * 1000 : null;
      tracks.push(
        buildTrackMeta({
          id: String(renderer.videoId),
          title: textOf(renderer.title),
          author: textOf(renderer.shortBylineText),
          lengthMs,
          isStream: lengthMs === null,
          artworkUrl: bestThumbnail(renderer),
        }),
      );
      continue;
    }

    const lockup = entry?.lockupViewModel;
    if (lockup?.contentId) {
      const title = lockup?.metadata?.lockupMetadataViewModel?.title?.content ?? null;
      const author =
        lockup?.metadata?.lockupMetadataViewModel?.metadata?.contentMetadataViewModel
          ?.metadataRows?.[0]?.metadataParts?.[0]?.text?.content ?? null;
      const durBadge =
        lockup?.contentImage?.thumbnailViewModel?.overlays?.[0]
          ?.thumbnailBottomOverlayViewModel?.badges?.[0]?.thumbnailBadgeViewModel?.text ?? null;
      const lengthMs = parseDurationTextMs(typeof durBadge === "string" ? durBadge : null);
      tracks.push(
        buildTrackMeta({
          id: String(lockup.contentId),
          title,
          author,
          lengthMs,
          isStream: lengthMs === null,
          artworkUrl: bestThumbnail(lockup),
        }),
      );
      continue;
    }

    const contItem = entry?.continuationItemRenderer?.continuationEndpoint;
    if (contItem && !continuation) {
      continuation =
        contItem?.continuationCommand?.token ??
        contItem?.commandExecutorCommand?.commands?.[1]?.continuationCommand?.token ??
        null;
    }

    const viewModelCont =
      entry?.continuationItemViewModel?.continuationCommand?.innertubeCommand?.continuationCommand?.token;
    if (typeof viewModelCont === "string" && viewModelCont && !continuation) {
      continuation = viewModelCont;
    }
  }

  return { tracks, continuation };
}

export function musicShelfAlbumName(shelf: any): string | null {
  const rows = shelf?.contents;
  if (!Array.isArray(rows)) return null;

  const names: string[] = [];
  let tracks = 0;
  for (const row of rows) {
    const renderer = row?.musicResponsiveListItemRenderer;
    if (!renderer) continue;
    tracks += 1;
    const columns = Array.isArray(renderer.flexColumns) ? renderer.flexColumns : [];
    for (const column of columns) {
      const runs = column?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
      if (!Array.isArray(runs)) continue;
      const run = runs.find((r: any) =>
        String(r?.navigationEndpoint?.browseEndpoint?.browseId ?? "").startsWith("MPRE"),
      );
      if (typeof run?.text === "string" && run.text) {
        names.push(run.text);
        break;
      }
    }
  }

  const first = names[0];
  return first && tracks > 0 && names.length === tracks && names.every((n) => n === first)
    ? first
    : null;
}

export function parseMixPlaylist(
  json: any,
  selectedVideoId?: string,
  music = false,
): PlaylistMeta | null {
  const queue =
    json?.contents?.singleColumnMusicWatchNextResultsRenderer?.tabbedRenderer
      ?.watchNextTabbedResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.musicQueueRenderer;
  const playlist =
    queue?.content?.playlistPanelRenderer ??
    json?.contents?.twoColumnWatchNextResults?.playlist?.playlist ??
    json?.contents?.singleColumnWatchNextResults?.playlist?.playlist;
  if (!playlist || !Array.isArray(playlist.contents)) return null;

  const isMusic = music || Boolean(queue);
  const tracks: TrackMeta[] = [];
  for (const entry of playlist.contents) {
    const item = entry?.playlistPanelVideoRenderer;
    if (!item?.videoId || item?.unplayableText) continue;
    const lengthMs = parseDurationTextMs(textOf(item.lengthText));
    if (lengthMs === null) continue;
    const author = isMusic
      ? artistFromRuns(item.longBylineText?.runs) ?? textOf(item.shortBylineText)
      : textOf(item.longBylineText) ?? textOf(item.shortBylineText);
    tracks.push(
      buildTrackMeta({
        id: String(item.videoId),
        title: textOf(item.title),
        author,
        lengthMs,
        isStream: false,
        artworkUrl: bestThumbnail(item),
        music: isMusic,
      }),
    );
  }
  if (tracks.length === 0) return null;

  const selectedTrack = selectedVideoId
    ? Math.max(0, tracks.findIndex((t) => t.identifier === selectedVideoId))
    : 0;

  const normalName = typeof playlist.title === "string" && playlist.title ? playlist.title : "YouTube Mix";
  const headerName =
    textOf(queue?.header?.musicQueueHeaderRenderer?.subtitle) ??
    textOf(queue?.header?.musicQueueHeaderRenderer?.title);
  const musicName =
    headerName && headerName !== "Your Queue"
      ? headerName
      : `${tracks[selectedTrack]?.title ?? "YouTube Music"} Mix`;

  return {
    name: isMusic ? musicName : normalName,
    selectedTrack,
    tracks,
    pluginInfo: { type: "playlist" },
  };
}
