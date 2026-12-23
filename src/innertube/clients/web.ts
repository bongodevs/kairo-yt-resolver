import { type ClientProfile, DESKTOP_UA, WEB_PLAYER_PARAMS } from "./types.ts";

export const WEB_CLIENT: ClientProfile = {
  id: "WEB",
  numericId: "1",
  clientName: "WEB",
  clientVersion: "2.20250403.01.00",
  userAgent: DESKTOP_UA,
  params: WEB_PLAYER_PARAMS,
  applyPoToken: true,
  supportsCookie: true,
  useSignatureTimestamp: true,
  supportsSabr: true,
  verifyDirect: true,
  supportsSearch: true,
};
