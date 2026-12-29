import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { errMsg, log } from "../../log.ts";
import { ANDROID_CLIENT } from "./android.ts";
import { ANDROID_MUSIC_CLIENT } from "./androidMusic.ts";
import { ANDROID_VR_CLIENT } from "./androidVr.ts";
import { IOS_CLIENT } from "./ios.ts";
import { WEB_REMIX_CLIENT } from "./music.ts";
import { MWEB_CLIENT } from "./mweb.ts";
import { TV_CLIENT } from "./tv.ts";
import { TV_SIMPLY_CLIENT } from "./tvHtml5Simply.ts";
import type { ClientProfile } from "./types.ts";
import { WEB_CLIENT } from "./web.ts";
import { WEB_EMBEDDED_CLIENT } from "./webEmbedded.ts";

/** Java `ClientOptions` + `id`, `enabled`, and `sabr` toggles in one ordered entry. */
export interface ClientEntryConfig {
  id: string;
  enabled: boolean;
  playback: boolean;
  searching: boolean;
  videoLoading: boolean;
  playlistLoading: boolean;
  sabr: boolean;
}

export interface ClientsJsonConfig {
  clients: ClientEntryConfig[];
  musicSearch: string[];
}

export type ClientCapability = "playback" | "search" | "musicSearch" | "video" | "playlist";

const ALL_PROFILES: ClientProfile[] = [
  TV_CLIENT,
  ANDROID_VR_CLIENT,
  IOS_CLIENT,
  MWEB_CLIENT,
  ANDROID_MUSIC_CLIENT,
  ANDROID_CLIENT,
  WEB_REMIX_CLIENT,
  TV_SIMPLY_CLIENT,
  WEB_EMBEDDED_CLIENT,
  WEB_CLIENT,
];

const PROFILE_MAP = new Map<string, ClientProfile>(
  ALL_PROFILES.map((p) => [p.id.toUpperCase(), p]),
);

function defaultEntry(p: ClientProfile): ClientEntryConfig {
  const isTv = p.id === "TVHTML5";
  const isAndroidMusic = p.id === "ANDROID_MUSIC";
  return {
    id: p.id,
    enabled: true,
    playback: true,
    searching: !isTv,
    videoLoading: !isTv,
    playlistLoading: !isTv && !isAndroidMusic,
    sabr: Boolean(p.supportsSabr),
  };
}

function defaultConfig(): ClientsJsonConfig {
  return {
    clients: ALL_PROFILES.map(defaultEntry),
    musicSearch: ["WEB_REMIX", "ANDROID_MUSIC"],
  };
}

function resolveClientsJsonPath(): string {
  const envPath = process.env.CLIENTS_CONFIG_PATH?.trim();
  if (envPath) return resolve(envPath);
  const cwdPath = resolve(process.cwd(), "clients.json");
  if (existsSync(cwdPath)) return cwdPath;
  return resolve(import.meta.dir, "../../../clients.json");
}

function normalizeEntry(raw: Partial<ClientEntryConfig> & { id: string }): ClientEntryConfig | null {
  const profile = PROFILE_MAP.get(raw.id.toUpperCase());
  if (!profile) return null;
  const base = defaultEntry(profile);
  return {
    id: profile.id,
    enabled: raw.enabled ?? base.enabled,
    playback: raw.playback ?? base.playback,
    searching: raw.searching ?? base.searching,
    videoLoading: raw.videoLoading ?? base.videoLoading,
    playlistLoading: raw.playlistLoading ?? base.playlistLoading,
    sabr: raw.sabr ?? base.sabr,
  };
}

function mergeConfig(base: ClientsJsonConfig, incoming: unknown): ClientsJsonConfig {
  if (!incoming || typeof incoming !== "object") return base;
  const obj = incoming as {
    clients?: unknown;
    musicSearch?: unknown;
  };

  let clients = base.clients;
  if (Array.isArray(obj.clients)) {
    const parsed: ClientEntryConfig[] = [];
    for (const item of obj.clients) {
      if (typeof item === "string") {
        const entry = normalizeEntry({ id: item });
        if (entry) parsed.push(entry);
      } else if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
        const existing = base.clients.find(
          (c) => c.id.toUpperCase() === (item as { id: string }).id.toUpperCase(),
        );
        const merged = existing
          ? { ...existing, ...(item as Partial<ClientEntryConfig>), id: existing.id }
          : normalizeEntry(item as Partial<ClientEntryConfig> & { id: string });
        if (merged) parsed.push(merged);
      }
    }
    if (parsed.length > 0) clients = parsed;
  } else if (obj.clients && typeof obj.clients === "object") {
    // Allow partial flag patches by client ID (e.g. PATCH /v1/clients { clients: { ANDROID_VR: { enabled: false } } })
    const patches = obj.clients as Record<string, Partial<ClientEntryConfig>>;
    clients = base.clients.map((entry) => {
      const p = patches[entry.id] ?? patches[entry.id.toLowerCase()];
      return p && typeof p === "object" ? { ...entry, ...p, id: entry.id } : entry;
    });
  }

  const musicSearch = Array.isArray(obj.musicSearch)
    ? obj.musicSearch
        .map((id) => (typeof id === "string" ? PROFILE_MAP.get(id.toUpperCase())?.id : undefined))
        .filter((id): id is string => Boolean(id))
    : base.musicSearch;

  return { clients, musicSearch };
}

function loadInitialConfig(): ClientsJsonConfig {
  const base = defaultConfig();
  const inline = process.env.CLIENTS_CONFIG?.trim();
  if (inline) {
    try {
      return mergeConfig(base, JSON.parse(inline));
    } catch (err) {
      log.warn("clients", "invalid CLIENTS_CONFIG JSON", { error: errMsg(err) });
    }
  }

  const path = resolveClientsJsonPath();
  if (existsSync(path)) {
    try {
      return mergeConfig(base, JSON.parse(readFileSync(path, "utf8")));
    } catch (err) {
      log.warn("clients", "failed to parse config file", { path, error: errMsg(err) });
    }
  }
  return base;
}

let activeConfig: ClientsJsonConfig = loadInitialConfig();

export function getClientsConfig(): ClientsJsonConfig {
  return activeConfig;
}

export function setClientsConfig(config: ClientsJsonConfig): void {
  activeConfig = config;
}

export function reloadClientsConfig(): ClientsJsonConfig {
  activeConfig = loadInitialConfig();
  return activeConfig;
}

export function updateClientsConfig(
  patch: unknown,
  persist = false,
): ClientsJsonConfig {
  activeConfig = mergeConfig(activeConfig, patch);
  if (persist) {
    writeFileSync(resolveClientsJsonPath(), `${JSON.stringify(activeConfig, null, 2)}\n`, "utf8");
  }
  return activeConfig;
}

export function getClientOptions(clientId: string): ClientEntryConfig {
  const profile = PROFILE_MAP.get(clientId.toUpperCase());
  const entry = profile ? activeConfig.clients.find((c) => c.id === profile.id) : undefined;
  if (entry) return entry;
  return profile
    ? { ...defaultEntry(profile), enabled: false, playback: false, searching: false, videoLoading: false, playlistLoading: false, sabr: false }
    : { id: clientId, enabled: false, playback: false, searching: false, videoLoading: false, playlistLoading: false, sabr: false };
}

export function getClientProfile(clientId: string): ClientProfile | undefined {
  return PROFILE_MAP.get(clientId.toUpperCase());
}

export function isSabrAllowed(client: ClientProfile): boolean {
  const opts = getClientOptions(client.id);
  return Boolean(client.supportsSabr && opts.enabled && opts.sabr);
}

export function getClientsFor(capability: ClientCapability): ClientProfile[] {
  if (capability === "musicSearch") {
    return activeConfig.musicSearch
      .map((id) => PROFILE_MAP.get(id.toUpperCase()))
      .filter((profile): profile is ClientProfile => {
        if (!profile) return false;
        const opts = getClientOptions(profile.id);
        return opts.enabled && opts.searching;
      });
  }

  const out: ClientProfile[] = [];
  for (const entry of activeConfig.clients) {
    if (!entry.enabled) continue;
    const profile = PROFILE_MAP.get(entry.id.toUpperCase());
    if (!profile) continue;
    if (capability === "playback" && !entry.playback) continue;
    if (capability === "search" && !entry.searching) continue;
    if (capability === "video" && !entry.videoLoading) continue;
    if (capability === "playlist" && !entry.playlistLoading) continue;
    out.push(profile);
  }
  return out;
}
