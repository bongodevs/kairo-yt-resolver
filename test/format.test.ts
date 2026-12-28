import { afterEach, describe, expect, test } from "bun:test";
import { resetAuthStateForTest } from "../src/auth/youtubeAuth.ts";
import { reloadClientsConfig, updateClientsConfig } from "../src/innertube/clients/index.ts";
import {
  collectFormats,
  pickBestFormat,
  resolveIdentifier,
  resolvePlayableStream,
  stripLeadingInitBoxes,
} from "../src/innertube/resolver.ts";

const originalFetch = globalThis.fetch;
const origKeysUrl = process.env.KEYS_API_URL;
const origVrRt = process.env.YT_VR_REFRESH_TOKEN;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (origKeysUrl === undefined) delete process.env.KEYS_API_URL;
  else process.env.KEYS_API_URL = origKeysUrl;
  if (origVrRt === undefined) delete process.env.YT_VR_REFRESH_TOKEN;
  else process.env.YT_VR_REFRESH_TOKEN = origVrRt;
  resetAuthStateForTest();
  reloadClientsConfig();
});
import { pickSabrAudioFormat } from "../src/sabr/stream.ts";
import type { SabrFormat } from "googlevideo/shared-types";

function sabrFormat(itag: number, isOriginal: boolean): SabrFormat {
  return {
    itag,
    lastModified: "0",
    bitrate: 128_000,
    mimeType: 'audio/mp4; codecs="mp4a.40.2"',
    approxDurationMs: 1_000,
    isHdr: false,
    isOriginal,
    isDescriptive: false,
    codecCode: "",
    hasAudio: true,
    hasVideo: false,
    hasText: false,
  };
}

describe("original audio format preference", () => {
  test("prefers an original direct track over a default dub", () => {
    const formats = collectFormats({
      adaptiveFormats: [
        {
          itag: 140,
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 128_000,
          url: "https://example.test/dub",
          audioTrack: {
            audioIsDefault: true,
            displayName: "English (US)",
          },
        },
        {
          itag: 140,
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 128_000,
          url: "https://example.test/original",
          audioTrack: {
            audioIsDefault: false,
            displayName: "Spanish (US) original",
          },
        },
      ],
    });

    expect(pickBestFormat(formats).url).toBe("https://example.test/original");
  });

  test("falls back to the default direct track when no original is marked", () => {
    const formats = collectFormats({
      adaptiveFormats: [
        {
          itag: 140,
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 128_000,
          url: "https://example.test/default",
          audioTrack: { audioIsDefault: true, displayName: "English (US)" },
        },
        {
          itag: 139,
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 48_000,
          url: "https://example.test/other",
          audioTrack: { audioIsDefault: false, displayName: "Spanish (US)" },
        },
      ],
    });

    expect(pickBestFormat(formats).url).toBe("https://example.test/default");
  });

  test("prefers an original SABR track over a dub", () => {
    const dub = sabrFormat(140, false);
    const original = sabrFormat(141, true);

    expect(pickSabrAudioFormat([dub, original])).toBe(original);
  });

  test("falls back to normal SABR selection when no original is marked", () => {
    const aac = sabrFormat(140, false);
    aac.mimeType = 'audio/mp4; codecs="mp4a.40.2"';
    aac.quality = "AUDIO_QUALITY_MEDIUM";
    const opus = sabrFormat(251, false);
    opus.mimeType = 'audio/webm; codecs="opus"';
    opus.quality = "AUDIO_QUALITY_HIGH";

    expect(pickSabrAudioFormat([aac, opus])).toBe(opus);
  });

  test("stripLeadingInitBoxes strips repeated ftyp/moov/emsg before moof", () => {
    const mkBox = (name: string, payloadLen: number) => {
      const b = new Uint8Array(8 + payloadLen);
      new DataView(b.buffer).setUint32(0, b.length, false);
      for (let i = 0; i < 4; i++) b[4 + i] = name.charCodeAt(i);
      return b;
    };
    const combined = Buffer.concat([
      mkBox("ftyp", 4),
      mkBox("moov", 8),
      mkBox("emsg", 6),
      mkBox("moof", 10),
      mkBox("mdat", 12),
    ]);
    const stripped = stripLeadingInitBoxes(combined);
    expect(String.fromCharCode(...stripped.subarray(4, 8))).toBe("moof");
    expect(stripped.byteLength).toBe(18 + 20);
  });

  test("live segmented format routes through /v1/live and is never pre-cached as raw direct", async () => {
    delete process.env.KEYS_API_URL;
    process.env.YT_VR_REFRESH_TOKEN = "vr-rt-live";
    updateClientsConfig(
      {
        clients: [
          {
            id: "ANDROID_VR",
            enabled: true,
            playback: true,
            searching: false,
            videoLoading: true,
            playlistLoading: false,
            sabr: false,
          },
        ],
      },
      false,
    );

    const segUrl = "https://rr3.googlevideo.com/videoplayback?itag=140&live=1&noclen=1&source=yt_live_broadcast";
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url === "https://www.youtube.com/o/oauth2/token") {
        return new Response(
          JSON.stringify({ access_token: "vr-tok", expires_in: 3600, token_type: "Bearer" }),
        );
      }
      if (url.includes("/youtubei/v1/player")) {
        return new Response(
          JSON.stringify({
            playabilityStatus: { status: "OK" },
            videoDetails: {
              videoId: "LiveTest001",
              title: "Live Test",
              author: "Channel",
              lengthSeconds: "0",
              isLive: true,
            },
            streamingData: {
              adaptiveFormats: [
                { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000, url: segUrl },
              ],
            },
          }),
        );
      }
      if (url.startsWith("https://rr3.googlevideo.com/videoplayback")) {
        return new Response(new Uint8Array([0, 0, 0, 8, 102, 116, 121, 112]), { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const meta = await resolveIdentifier("LiveTest001");
    expect(meta.loadType).toBe("track");
    if (meta.loadType === "track") {
      expect(meta.data.isStream).toBe(true);
      expect(meta.data.lengthMs).toBeNull();
    }

    const stream = await resolvePlayableStream("LiveTest001", { baseUrl: "http://127.0.0.1:8787" });
    expect(stream.format).toBe("direct");
    expect(stream.client).toBe("ANDROID_VR");
    expect(stream.url).toBe("http://127.0.0.1:8787/v1/live?id=LiveTest001&client=ANDROID_VR&itag=140");
  });
});
