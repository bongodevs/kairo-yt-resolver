import { log } from "../../log.ts";
import { type ClientProfile, TV_PS4_UA, WEB_PLAYER_PARAMS } from "./types.ts";

const TV_URL = "https://www.youtube.com/tv";
const LR_CACHE_TTL_MS = 60 * 60 * 1000;

let cachedLivingRoomId: { value: string; expiresAt: number } | null = null;
let inFlightLivingRoomId: Promise<string | undefined> | null = null;

/**
 * Fetches YouTube TV's `LIVING_ROOM_PO_TOKEN_ID` session binding required when
 * using `TVHTML5` OAuth with SABR / PoToken playback.
 */
export async function fetchLivingRoomPoTokenId(): Promise<string | undefined> {
  if (cachedLivingRoomId && Date.now() < cachedLivingRoomId.expiresAt) {
    return cachedLivingRoomId.value;
  }
  if (inFlightLivingRoomId) return inFlightLivingRoomId;

  inFlightLivingRoomId = (async () => {
    try {
      const res = await fetch(TV_URL, {
        headers: { "User-Agent": TV_PS4_UA },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return cachedLivingRoomId?.value;
      }
      const html = await res.text();
      const match = /"LIVING_ROOM_PO_TOKEN_ID"\s*:\s*"([^"]+)"/.exec(html);
      if (!match?.[1]) return cachedLivingRoomId?.value;
      const value = match[1].replace(/\\u003d/gi, "=");
      cachedLivingRoomId = { value, expiresAt: Date.now() + LR_CACHE_TTL_MS };
      log.debug("pot", "fetched livingRoomPoTokenId", { id: value });
      return value;
    } catch {
      return cachedLivingRoomId?.value;
    } finally {
      inFlightLivingRoomId = null;
    }
  })();

  return inFlightLivingRoomId;
}

export const TV_CLIENT: ClientProfile = {
  id: "TVHTML5",
  numericId: "7",
  clientName: "TVHTML5",
  clientVersion: "7.20250319.10.00",
  userAgent: TV_PS4_UA,
  params: WEB_PLAYER_PARAMS,
  applyPoToken: true,
  supportsOAuth: true,
  oauthClient: "TV",
  requiresAuth: true,
  useSignatureTimestamp: true,
  supportsSabr: true,
};
