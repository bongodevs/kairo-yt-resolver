import { type ClientProfile, DESKTOP_UA, WEB_PLAYER_PARAMS } from "./types.ts";

export const WEB_EMBEDDED_CLIENT: ClientProfile = {
  id: "WEB_EMBEDDED_PLAYER",
  numericId: "56",
  clientName: "WEB_EMBEDDED_PLAYER",
  clientVersion: "2.20260908.01.00",
  userAgent: DESKTOP_UA,
  clientScreen: "EMBED",
  embedUrl: "https://google.com",
  fetchEncryptedHostFlags: true,
  params: WEB_PLAYER_PARAMS,
  applyPoToken: true,
  useSignatureTimestamp: true,
  supportsSabr: true,
  verifyDirect: true,
  supportsSearch: true,
};
