import { type ClientProfile, VR_PLAYER_PARAMS } from "./types.ts";

export const ANDROID_VR_CLIENT: ClientProfile = {
  id: "ANDROID_VR",
  numericId: "28",
  clientName: "ANDROID_VR",
  clientVersion: "1.60.19",
  userAgent:
    "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
  androidSdkVersion: 32,
  params: VR_PLAYER_PARAMS,
  supportsSearch: true,
};
