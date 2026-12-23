import type { Context, ErrorHandler, MiddlewareHandler, NotFoundHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { log } from "../log.ts";
import { ResolverError } from "../types.ts";

function formatQuery(rawUrl: string): string | undefined {
  const qIdx = rawUrl.indexOf("?");
  if (qIdx === -1) return undefined;
  const query = rawUrl.slice(qIdx + 1);
  if (!query) return undefined;
  return query.length > 120 ? `${query.slice(0, 120)}...` : query;
}

/** Single-line request completion logger (suppresses routine `/health` probes unless failed). */
export function requestLogger(): MiddlewareHandler {
  return async (c, next) => {
    const start = Date.now();
    await next();

    const status = c.res.status;
    const elapsed_ms = Date.now() - start;
    const path = c.req.path;
    if (path === "/health" && status < 400) {
      log.debug("http", "request completed", { method: c.req.method, path, status, elapsed_ms });
      return;
    }

    const fields = {
      method: c.req.method,
      path,
      query: formatQuery(c.req.url),
      status,
      elapsed_ms,
    };
    if (status >= 500) {
      log.error("http", "request completed", fields);
    } else if (status === 428) {
      log.debug("http", "request completed", fields);
    } else if (status >= 400) {
      log.warn("http", "request completed", fields);
    } else {
      log.info("http", "request completed", fields);
    }
  };
}

/** Enforces optional `API_TOKEN` using either `Bearer <token>` or raw `<token>`. */
export function apiAuth(apiToken: string): MiddlewareHandler {
  return async (c, next) => {
    if (!apiToken || c.req.path === "/health") {
      return next();
    }
    const header = c.req.header("authorization") ?? "";
    if (header === apiToken || header === `Bearer ${apiToken}`) {
      return next();
    }
    return c.json({ message: "Unauthorized", severity: "common" }, 401);
  };
}

export const handleError: ErrorHandler = (err: Error, c: Context) => {
  if (err instanceof ResolverError) {
    const level = err.status >= 500 ? log.error : err.status === 428 ? log.debug : log.warn;
    level("http", "resolver error", {
      method: c.req.method,
      path: c.req.path,
      status: err.status,
      severity: err.severity,
      error: err.message,
    });
    return c.json(
      { message: err.message, severity: err.severity },
      err.status as ContentfulStatusCode,
    );
  }
  log.error("http", "unhandled error", {
    method: c.req.method,
    path: c.req.path,
    error: err.message || String(err),
  });
  return c.json({ message: err.message || String(err), severity: "fault" }, 500);
};

export const handleNotFound: NotFoundHandler = (c) =>
  c.json({ message: "Not found", severity: "common" }, 404);
