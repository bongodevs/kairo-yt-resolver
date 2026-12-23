import { type ClientProfile, WEB_PLAYER_PARAMS } from "./types.ts";

export const MWEB_CLIENT: ClientProfile = {
  id: "MWEB",
  numericId: "2",
  clientName: "MWEB",
  clientVersion: "2.20260904.01.00",
  userAgent:
    "Mozilla/5.0 (iPad; CPU OS 16_7_10 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1,gzip(gfe)",
  params: WEB_PLAYER_PARAMS,
  applyPoToken: true,
  supportsCookie: true,
  useSignatureTimestamp: true,
  supportsSabr: true,
  verifyDirect: true,
  origin: "https://m.youtube.com/",
};
