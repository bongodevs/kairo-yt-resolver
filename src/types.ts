export type Severity = "common" | "suspicious" | "fault";

export interface TrackMeta {
  identifier: string;
  title: string;
  author: string;
  lengthMs: number | null;
  isStream: boolean;
  isSeekable: boolean;
  uri: string;
  artworkUrl: string | null;
  isrc: string | null;
}

export interface PlaylistMeta {
  name: string;
  selectedTrack: number;
  tracks: TrackMeta[];
  pluginInfo?: Record<string, unknown>;
}

export type ResolveResponse =
  | { loadType: "track"; data: TrackMeta }
  | { loadType: "playlist"; data: PlaylistMeta }
  | { loadType: "search"; data: TrackMeta[] }
  | { loadType: "empty" }
  | { loadType: "error"; data: { message: string; severity: Severity } };

export interface StreamResponse {
  url: string;
  format: "direct" | "hls" | "sabr";
  headers: Record<string, string>;
  client: string;
  itag?: number;
  mimeType?: string;
  expiresAt?: number;
}

export class ResolverError extends Error {
  constructor(
    message: string,
    public readonly status = 500,
    public readonly severity: Severity = "common",
  ) {
    super(message);
  }
}
