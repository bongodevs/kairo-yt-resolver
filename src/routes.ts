export type Route =
  | { kind: "search"; query: string; music: boolean }
  | { kind: "video"; id: string; playlistId?: string; music: boolean }
  | { kind: "playlist"; id: string; selectedVideoId?: string; music: boolean }
  | { kind: "mix"; id: string; selectedVideoId?: string; music: boolean };

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const PLAYLIST_ID_RE = /^(?:PL|UU|OLAK5uy_)[A-Za-z0-9_-]+$/;
const SCHEMELESS_YT_RE = /^(?:(?:www\.|m\.|music\.)?youtube\.com|(?:www\.)?youtube-nocookie\.com|(?:www\.)?youtu\.be)\//i;

export function parseIdentifier(raw: string): Route | null {
  const input = raw.trim();
  if (!input) return null;

  if (input.startsWith("ytsearch:")) {
    const query = input.slice("ytsearch:".length).trim();
    return query ? { kind: "search", query, music: false } : null;
  }
  if (input.startsWith("ytmsearch:")) {
    const query = input.slice("ytmsearch:".length).trim();
    return query ? { kind: "search", query, music: true } : null;
  }
  if (VIDEO_ID_RE.test(input)) {
    return { kind: "video", id: input, music: false };
  }
  if (PLAYLIST_ID_RE.test(input)) {
    return { kind: "playlist", id: input, music: false };
  }

  let url: URL;
  try {
    url = new URL(SCHEMELESS_YT_RE.test(input) ? `https://${input}` : input);
  } catch {
    return null;
  }

  const host = url.hostname.replace(/^www\./, "").toLowerCase();
  const isYoutubeHost =
    host === "youtu.be" ||
    host === "youtube.com" ||
    host === "m.youtube.com" ||
    host === "music.youtube.com" ||
    host === "youtube-nocookie.com";
  if (!isYoutubeHost) return null;
  const music = host === "music.youtube.com";

  if (host === "youtu.be") {
    const id = url.pathname.split("/").filter(Boolean)[0];
    if (!id || !VIDEO_ID_RE.test(id)) return null;
    const list = url.searchParams.get("list") ?? undefined;
    return routeVideoWithList(id, list, false);
  }

  const segments = url.pathname.split("/").filter(Boolean);
  const v = url.searchParams.get("v");
  const list = url.searchParams.get("list") ?? undefined;

  if ((url.pathname === "/watch" || url.pathname === "/watch/") && v && VIDEO_ID_RE.test(v)) {
    return routeVideoWithList(v, list, music);
  }

  if (url.pathname === "/playlist" && list) {
    return isMixId(list)
      ? { kind: "mix", id: list, music }
      : { kind: "playlist", id: list, music };
  }

  if (
    segments.length >= 2 &&
    (segments[0] === "shorts" || segments[0] === "live" || segments[0] === "embed") &&
    VIDEO_ID_RE.test(segments[1])
  ) {
    return routeVideoWithList(segments[1], list, music);
  }

  if (list) {
    return isMixId(list)
      ? { kind: "mix", id: list, selectedVideoId: v && VIDEO_ID_RE.test(v) ? v : undefined, music }
      : { kind: "playlist", id: list, selectedVideoId: v && VIDEO_ID_RE.test(v) ? v : undefined, music };
  }

  return null;
}

function routeVideoWithList(id: string, list?: string, music = false): Route {
  if (!list) return { kind: "video", id, music };
  if (isMixId(list)) return { kind: "mix", id: list, selectedVideoId: id, music };
  return { kind: "playlist", id: list, selectedVideoId: id, music };
}

function isMixId(list: string): boolean {
  return list.startsWith("RD");
}
