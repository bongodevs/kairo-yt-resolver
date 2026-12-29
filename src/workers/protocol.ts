import type { MessagePort } from "node:worker_threads";
import type { AuthAvailability, AuthFailureKind, AuthTarget, YoutubeAuthLease } from "../auth/youtubeAuth.ts";
import type { ClientsJsonConfig } from "../innertube/clients/config.ts";
import type { getPoTokenStatus, PoTokenRequest } from "../pot/manager.ts";

export interface WorkerStats {
  revision: number;
  caches: { pot: number; solver: number; preprocessed: number; sts: number; stream: number };
  pot: ReturnType<typeof getPoTokenStatus>;
}

export type WorkerRequest =
  | { type: "request"; port: MessagePort; url: string; method: string; headers: [string, string][]; body: ArrayBuffer | null; config: ClientsJsonConfig; auth: AuthAvailability }
  | { type: "invalidate"; port: MessagePort; minter: boolean };

export type WorkerEvent =
  | { type: "ready"; stats: WorkerStats }
  | { type: "stats"; stats: WorkerStats }
  | { type: "auth"; port: MessagePort; target: AuthTarget; forceRefresh: boolean }
  | { type: "authFailure"; port: MessagePort; leaseId: number; kind: AuthFailureKind; reason: string }
  | { type: "pot"; port: MessagePort; request: PoTokenRequest };

export type LeaseReply = { lease: YoutubeAuthLease; id: number } | null;

export type ResponseEvent =
  | { type: "response"; status: number; statusText: string; headers: [string, string][]; hasBody: boolean }
  | { type: "chunk"; value: Uint8Array }
  | { type: "end"; stats: WorkerStats }
  | { type: "error"; message: string; stats: WorkerStats };
