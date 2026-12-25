import { describe, expect, test } from "bun:test";
import { collectFormats, pickBestFormat } from "../src/innertube/resolver.ts";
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
});
