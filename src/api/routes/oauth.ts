import { Hono, type Context } from "hono";
import {
  exchangeOrSetOAuthToken,
  getAuthStatus,
  getTargetAuthStatus,
  normalizeOauthClient,
  startDeviceOAuth,
} from "../../auth/youtubeAuth.ts";
import type { OauthClientType } from "../../innertube/clients/types.ts";

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

function loginPage(flow: {
  client: OauthClientType;
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresIn: number;
  interval: number;
}): string {
  const isVr = flow.client === "VR";
  const title = isVr ? "YouTube VR Login" : "YouTube TV Login";
  const envVar = isVr ? "YT_VR_REFRESH_TOKEN" : "YT_REFRESH_TOKEN";
  const payload = JSON.stringify({
    client: flow.client,
    deviceCode: flow.deviceCode,
    interval: flow.interval,
    expiresIn: flow.expiresIn,
  }).replaceAll("<", "\\u003c");
  const verificationUrl = escapeHtml(flow.verificationUrl);
  const userCode = escapeHtml(flow.userCode);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root { color-scheme: light dark; --bg: #eef0f4; --card: #fff; --text: #171a21; --muted: #5d6472; --line: #d9dde5; --accent: #c4161c; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #101218; --card: #1a1d26; --text: #eceef3; --muted: #a2a9b8; --line: #30343f; }
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 1rem; background: var(--bg); color: var(--text); font: 1rem/1.5 system-ui, sans-serif; }
  main { width: 100%; max-width: 26rem; padding: 2rem; background: var(--card); border: 1px solid var(--line); border-radius: 16px; text-align: center; }
  h1 { margin: 0 0 0.5rem; font-size: 1.5rem; }
  p { margin: 0.75rem 0; color: var(--muted); }
  .warn { color: var(--text); border: 1px solid var(--accent); border-radius: 8px; padding: 0.5rem; }
  code { display: block; font-family: ui-monospace, monospace; word-break: break-all; }
  #code { margin: 1.25rem 0; padding: 1rem; font-size: 2rem; letter-spacing: 0.1em; border: 2px dashed var(--line); border-radius: 12px; user-select: all; }
  #token { padding: 0.75rem; border: 1px solid var(--line); border-radius: 8px; user-select: all; }
  .btn { display: block; width: 100%; margin-top: 0.75rem; padding: 0.8rem; font: inherit; font-weight: 600; border-radius: 10px; border: 1px solid var(--line); background: transparent; color: var(--text); text-decoration: none; cursor: pointer; }
  .primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn:focus-visible { outline: 3px solid var(--text); outline-offset: 2px; }
</style>
</head>
<body>
<main>
  <h1>${title}</h1>
  <p class="warn">Use a burner account, not your main account.</p>

  <section id="pending">
    <code id="code">${userCode}</code>
    <a id="open" class="btn primary" href="${verificationUrl}" target="_blank" rel="noopener noreferrer">Copy code and open Google</a>
    <button id="copy-code" class="btn" type="button">Copy code</button>
    <p>Code expires in <span id="timer"></span></p>
  </section>

  <section id="done" hidden>
    <p>Add this refresh token as <strong>${envVar}</strong>. Keep it secret.</p>
    <code id="token"></code>
    <button id="copy-token" class="btn primary" type="button">Copy token</button>
  </section>

  <p id="status" role="status">Waiting for authorization...</p>
  <button id="restart" class="btn primary" type="button" hidden>Get a new code</button>
</main>
<script>
  const flow = ${payload};
  const $ = (id) => document.getElementById(id);
  const deadline = Date.now() + flow.expiresIn * 1000;
  let finished = false;

  async function copy(id, button) {
    try {
      await navigator.clipboard.writeText($(id).textContent);
      button.textContent = "Copied";
    } catch {
      // Clipboard API needs HTTPS or localhost, so select the text instead
      getSelection().selectAllChildren($(id));
      button.textContent = "Selected, press Ctrl/Cmd+C";
    }
  }

  $("open").addEventListener("click", () => copy("code", $("copy-code")));
  $("copy-code").addEventListener("click", (e) => copy("code", e.currentTarget));
  $("copy-token").addEventListener("click", (e) => copy("token", e.currentTarget));
  $("restart").addEventListener("click", () => location.reload());

  function finish(message, success) {
    finished = true;
    clearInterval(clock);
    $("pending").hidden = true;
    $("status").textContent = message;
    $("restart").hidden = success;
  }

  function tick() {
    const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    $("timer").textContent = Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0");
    if (left === 0 && !finished) finish("Code expired.", false);
  }

  function schedule() {
    setTimeout(poll, Math.max(5, flow.interval) * 1000);
  }

  async function poll() {
    if (finished) return;
    let res, data;
    try {
      res = await fetch("/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client: flow.client, device_code: flow.deviceCode }),
      });
      data = await res.json().catch(() => ({}));
    } catch {
      $("status").textContent = "Connection lost, retrying...";
      return schedule();
    }

    if (res.ok && data.refreshToken) {
      $("token").textContent = data.refreshToken;
      $("done").hidden = false;
      return finish("Login complete.", true);
    }

    const message = String(data.message || data.error || "");
    if (/slow_down/i.test(message)) {
      flow.interval += 5;
    } else if (res.status !== 428 && !/authorization_pending/i.test(message)) {
      return finish(message || "Login failed (HTTP " + res.status + ").", false);
    }
    $("status").textContent = "Waiting for authorization...";
    schedule();
  }

  const clock = setInterval(tick, 1000);
  tick();
  schedule();
</script>
</body>
</html>`;
}

async function handleLogin(c: Context, defaultClient: OauthClientType) {
  const client = normalizeOauthClient(c.req.query("client") ?? defaultClient);
  c.header("Cache-Control", "no-store");
  return c.html(loginPage(await startDeviceOAuth(client)));
}

async function handleDevice(c: Context, defaultClient: OauthClientType) {
  const body = (await c.req.json().catch(() => ({}))) as { client?: string };
  const client = normalizeOauthClient(body.client ?? c.req.query("client") ?? defaultClient);
  return c.json(await startDeviceOAuth(client));
}

async function handleToken(c: Context, defaultClient: OauthClientType) {
  const body = (await c.req.json().catch(() => ({}))) as {
    client?: string;
    device_code?: string;
    refresh_token?: string;
  };
  const client = normalizeOauthClient(body.client ?? c.req.query("client") ?? defaultClient);
  c.header("Cache-Control", "no-store");
  return c.json(
    await exchangeOrSetOAuthToken({
      client,
      deviceCode: body.device_code,
      refreshToken: body.refresh_token,
    }),
  );
}

export function oauthRoutes(): Hono {
  const app = new Hono();

  app.get("/status", (c) => c.json(getAuthStatus()));
  app.get("/login", (c) => handleLogin(c, "TV"));
  app.post("/device", (c) => handleDevice(c, "TV"));
  app.post("/token", (c) => handleToken(c, "TV"));

  app.get("/vr/status", (c) => c.json(getTargetAuthStatus("VR")));
  app.get("/vr/login", (c) => handleLogin(c, "VR"));
  app.post("/vr/device", (c) => handleDevice(c, "VR"));
  app.post("/vr/token", (c) => handleToken(c, "VR"));

  return app;
}
