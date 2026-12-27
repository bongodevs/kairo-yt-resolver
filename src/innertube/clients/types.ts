export type OauthClientType = "TV" | "VR";

export interface ClientProfile {
  id: string;
  numericId: string;
  clientName: string;
  clientVersion: string;
  userAgent: string;
  androidSdkVersion?: number;
  clientScreen?: string;
  embedUrl?: string;
  fetchEncryptedHostFlags?: boolean;
  params?: string;
  applyPoToken?: boolean;
  supportsOAuth?: boolean;
  oauthClient?: OauthClientType;
  supportsCookie?: boolean;
  requiresAuth?: boolean;
  omitBotguardData?: boolean;
  useSignatureTimestamp?: boolean;
  supportsSabr?: boolean;
  verifyDirect?: boolean;
  supportsSearch?: boolean;
  supportsMusicSearch?: boolean;
  origin?: string;
  extraClient?: Record<string, unknown>;
}

export const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

export const TV_PS4_UA =
  "Mozilla/5.0 (PlayStation; PlayStation 4/12.00) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Safari/605.1.15";

export const WEB_PLAYER_PARAMS = "2AMB";
export const MOBILE_PLAYER_PARAMS = "CgIIAQ%3D%3D";
export const VR_PLAYER_PARAMS = "CgIIAdgDAQ%3D%3D";

let cachedWebConfig: { version: string; visitorData?: string; expiresAt: number } | null = null;

export async function getDynamicWebConfig(): Promise<{ version: string; visitorData?: string }> {
  if (cachedWebConfig && Date.now() < cachedWebConfig.expiresAt) {
    return cachedWebConfig;
  }
  try {
    const res = await fetch("https://www.youtube.com/", {
      headers: { "User-Agent": DESKTOP_UA },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { version: "2.20250403.01.00" };
    }
    const html = await res.text();
    const match = /ytcfg\.set\((\{.+?\})\);/s.exec(html);
    if (match?.[1]) {
      const cfg = JSON.parse(match[1]) as {
        INNERTUBE_CONTEXT?: { client?: { clientVersion?: string; visitorData?: string } };
      };
      const c = cfg.INNERTUBE_CONTEXT?.client;
      cachedWebConfig = {
        version: c?.clientVersion || "2.20250403.01.00",
        visitorData: c?.visitorData,
        expiresAt: Date.now() + 60 * 60 * 1000,
      };
      return cachedWebConfig;
    }
  } catch {
    // Fall back to static defaults when YouTube HTML fetch is blocked.
  }
  return { version: "2.20250403.01.00" };
}
