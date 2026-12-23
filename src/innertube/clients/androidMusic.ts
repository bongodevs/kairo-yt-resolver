import { type ClientProfile, MOBILE_PLAYER_PARAMS } from "./types.ts";

export const ANDROID_MUSIC_CLIENT: ClientProfile = {
  id: "ANDROID_MUSIC",
  numericId: "21",
  clientName: "ANDROID_MUSIC",
  clientVersion: "7.27.52",
  userAgent: "com.google.android.apps.youtube.music/7.27.52 (Linux; U; Android 11) gzip",
  androidSdkVersion: 30,
  params: MOBILE_PLAYER_PARAMS,
  supportsMusicSearch: true,
};
