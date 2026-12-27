import type { ClientProfile } from "./types.ts";

export const ANDROID_VR_CLIENT: ClientProfile = {
  id: "ANDROID_VR",
  numericId: "28",
  clientName: "ANDROID_VR",
  clientVersion: "1.64.34",
  userAgent:
    "com.google.android.apps.youtube.vr.pico/1.64.34 (Linux; U; Android 10; en_US; A8110 Build/5.13.7) gzip",
  androidSdkVersion: 29,
  supportsOAuth: true,
  oauthClient: "VR",
  supportsSearch: true,
  extraClient: {
    deviceMake: "Pico",
    deviceModel: "A8110",
    osName: "Android",
    osVersion: "10",
  },
};
