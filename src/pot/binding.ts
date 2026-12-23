import { createColdStartToken } from "bgutils-js/webpo";

const SESSION_BOUND_CLIENTS = new Set([
  "TV_SIMPLY",
  "TVHTML5_SIMPLY",
  "WEB_EMBEDDED_PLAYER",
]);

/** Clients whose content-bound token binds to visitorData instead of the videoId. */
export function isSessionBound(client?: string): boolean {
  if (!client) return false;
  const name = client.toUpperCase();
  return (
    name.startsWith("IOS") ||
    name.startsWith("ANDROID") ||
    name.startsWith("TVHTML5") ||
    SESSION_BOUND_CLIENTS.has(name)
  );
}

/**
 * Extract the bare visitor ID (field 1) from a visitorData protobuf blob so
 * cold-start packet bindings stay under bgutils-js's 118-byte limit.
 */
export function visitorIdFrom(visitorData: string): string | undefined {
  try {
    const b64 = decodeURIComponent(visitorData).replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));

    if (bytes[0] !== 0x0a) return undefined;
    const length = bytes[1];
    if (!length || bytes.length < 2 + length) return undefined;
    return new TextDecoder().decode(bytes.subarray(2, 2 + length));
  } catch {
    return undefined;
  }
}

/** Bootstrap cold-start token accepted while StreamProtectionStatus=2. */
export function mintColdStartToken(visitorData: string): string | undefined {
  const visitorId = visitorIdFrom(visitorData);
  if (!visitorId) return undefined;
  try {
    return createColdStartToken(visitorId);
  } catch {
    return undefined;
  }
}
