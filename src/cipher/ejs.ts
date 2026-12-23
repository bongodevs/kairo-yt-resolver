import { SolverService } from "./solverService.ts";

export { normalizePlayerUrl, type SolverEntry } from "./solverService.ts";

const service = new SolverService();

export function initializeCipherCache(): Promise<void> {
  return service.initialize();
}

export function cipherCacheStats() {
  return service.stats();
}

export function getDefaultPlayerUrl(): Promise<string> {
  return service.getDefaultPlayerUrl();
}

export function getPlayerSolver(rawPlayerUrl?: string) {
  return service.getPlayerSolver(rawPlayerUrl);
}

export function decryptSignature(opts: {
  playerUrl: string;
  encryptedSignature?: string;
  nParam?: string;
}) {
  return service.decryptSignature(opts);
}

export function resolvePlaybackUrl(opts: {
  streamUrl: string;
  playerUrl?: string;
  encryptedSignature?: string;
  signatureKey?: string;
  nParam?: string;
}) {
  return service.resolvePlaybackUrl(opts);
}
