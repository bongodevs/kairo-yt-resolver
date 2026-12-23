const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 } as const;

export type LogLevel = keyof typeof LEVELS;
export type LogFields = Record<string, string | number | boolean | null | undefined>;

const rawLevel = (process.env.LOG_LEVEL ?? "info").trim().toLowerCase();
const minLevel: number = rawLevel in LEVELS ? LEVELS[rawLevel as LogLevel] : LEVELS.info;

const useColor =
  process.env.NO_COLOR === undefined &&
  process.env.LOG_COLOR !== "0" &&
  process.env.LOG_COLOR !== "false" &&
  Boolean(process.stdout.isTTY);

const ANSI = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  gray: "\x1b[90m",
} as const;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function formatTimestamp(now = new Date()): string {
  return (
    `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ` +
    `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`
  );
}

function formatValue(val: string | number | boolean): string {
  if (typeof val === "string") {
    if (!val || /[\s"=]/.test(val)) {
      return JSON.stringify(val);
    }
    return val;
  }
  return String(val);
}

function formatFields(fields?: LogFields): string {
  if (!fields) return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "string" && v.length === 0) continue;
    parts.push(`${k}=${formatValue(v)}`);
  }
  return parts.join(" ");
}

function levelBadge(level: LogLevel): string {
  const label = level.toUpperCase().padEnd(5, " ");
  if (!useColor) return label;
  switch (level) {
    case "debug":
      return `${ANSI.gray}${label}${ANSI.reset}`;
    case "info":
      return `${ANSI.green}${label}${ANSI.reset}`;
    case "warn":
      return `${ANSI.yellow}${label}${ANSI.reset}`;
    case "error":
      return `${ANSI.red}${label}${ANSI.reset}`;
  }
}

function emit(level: LogLevel, scope: string, msg: string, fields?: LogFields): void {
  if (LEVELS[level] < minLevel) return;

  const ts = formatTimestamp();
  const kv = formatFields(fields);

  const line = useColor
    ? `${ANSI.dim}${ts}${ANSI.reset} ${levelBadge(level)} ${ANSI.cyan}[${scope}]${ANSI.reset} ${msg}${kv ? ` ${ANSI.dim}-${ANSI.reset} ${kv}` : ""}`
    : `${ts} ${levelBadge(level)} [${scope}] ${msg}${kv ? ` - ${kv}` : ""}`;

  if (level === "warn" || level === "error") {
    console.error(line);
  } else {
    console.log(line);
  }
}

export const log = {
  debug: (scope: string, msg: string, fields?: LogFields) => emit("debug", scope, msg, fields),
  info: (scope: string, msg: string, fields?: LogFields) => emit("info", scope, msg, fields),
  warn: (scope: string, msg: string, fields?: LogFields) => emit("warn", scope, msg, fields),
  error: (scope: string, msg: string, fields?: LogFields) => emit("error", scope, msg, fields),
};

export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function shortMime(mime?: string): string | undefined {
  if (!mime) return undefined;
  return mime.split(";", 1)[0]?.trim() || undefined;
}
