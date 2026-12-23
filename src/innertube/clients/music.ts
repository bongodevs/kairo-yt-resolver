import { type ClientProfile, DESKTOP_UA, WEB_PLAYER_PARAMS } from "./types.ts";

/** YouTube Music web client (`WEB_REMIX`) used primarily for `ytmsearch:` and SABR/PoToken playback. */
export const WEB_REMIX_CLIENT: ClientProfile = {
  id: "WEB_REMIX",
  numericId: "67",
  clientName: "WEB_REMIX",
  clientVersion: "1.20240724.00.00",
  userAgent: DESKTOP_UA,
  params: WEB_PLAYER_PARAMS,
  applyPoToken: true,
  supportsCookie: true,
  useSignatureTimestamp: true,
  supportsSabr: true,
  verifyDirect: true,
  supportsMusicSearch: true,
  origin: "https://music.youtube.com/",
};
