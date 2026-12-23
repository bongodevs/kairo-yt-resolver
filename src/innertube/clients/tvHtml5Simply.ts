import { type ClientProfile, TV_PS4_UA, WEB_PLAYER_PARAMS } from "./types.ts";

export const TV_SIMPLY_CLIENT: ClientProfile = {
  id: "TVHTML5_SIMPLY",
  numericId: "75",
  clientName: "TVHTML5_SIMPLY",
  clientVersion: "1.0",
  userAgent: TV_PS4_UA,
  clientScreen: "EMBED",
  embedUrl: "https://google.com",
  fetchEncryptedHostFlags: true,
  params: WEB_PLAYER_PARAMS,
  applyPoToken: true,
  omitBotguardData: true,
  useSignatureTimestamp: true,
  supportsSabr: true,
  verifyDirect: true,
};
