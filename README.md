# kairo-yt-resolver

YouTube resolver and SABR/PoToken service for Kairo. It resolves videos, playlists, mixes, and searches into direct CDN links, HLS manifests, or decrypted SABR audio streams, and mints WebPo tokens in-process with BotGuard (with optional remote WebPo delegation).

## Setup

Copy `.env.example` to `.env` and edit the values you need. Every supported variable is listed there with comments and defaults.

```bash
cp .env.example .env
```

The defaults work for local use. For a service exposed to other machines, set `API_TOKEN`. For authenticated YouTube requests, configure either the keys-api settings (`KEYS_API_URL` and `KEYS_API_TOKEN`; uses `youtube/tv`, `youtube/vr`, `youtube/cookie` automatically when populated, falling back to `KEYS_API_PROVIDER`) or direct credentials (`YT_REFRESH_TOKEN`, `YT_VR_REFRESH_TOKEN`, `YT_COOKIE`). In-process BotGuard WebPo minting runs by default; set `WEBPO_URL` only if you want to delegate it to another service.

## Run with Bun

Requires [Bun](https://bun.sh).

```bash
bun install
bun run start
```

`bun run dev` runs the same entry point with auto-reload. The service listens on `HOST`/`PORT` from `.env` (default `http://127.0.0.1:8787`). You can typecheck the source with `bunx tsc --noEmit`.

## Worker pool

The HTTP server distributes resolver, cipher, SABR and live streaming requests across persistent Bun worker threads using least-active-request scheduling. A dedicated PoToken pool serializes minting within each worker to protect BotGuard runtime state. PoToken results are cached centrally and concurrent requests for the same token share a pending mint. Requests for the same playback ID prefer the same worker when loads are equal, which helps reuse its caches. SABR and live audio responses stream with backpressure and client cancellation. Client configuration, authentication leases and OAuth updates are coordinated by the main thread.

The pool reads these variables from `.env`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `WORKER_COUNT` | CPU count minus one, between 1 and 4 | Number of worker threads |
| `WORKER_CONCURRENCY` | `8` | Max active requests per worker, including audio streams |
| `WORKER_QUEUE_SIZE` | `128` | Max waiting resolver requests across the pool |
| `POT_WORKERS` | `1` | Dedicated PoToken workers, each running one mint at a time |
| `POT_MAX_PENDING` | `256` | Max active and queued PoToken requests |
| `POT_REQUEST_TIMEOUT` | `30000` | PoToken request deadline in milliseconds, including queue time |

Requests receive HTTP 503 when the queue is full or a queued request waits longer than 30 seconds. PoToken requests receive HTTP 503 when the pending limit is reached or HTTP 504 when their deadline expires. A timed-out active mint is terminated and its worker replaced. Stopped or unresponsive workers are replaced automatically. Resolver workers have their own in-memory caches and each PoToken worker has its own BotGuard runtime, so increasing either worker count increases memory usage. Cipher artifacts remain in the shared disk cache.

## Docker hosting

### Docker Compose

```bash
cp .env.example .env
# edit .env
docker compose up -d --build
```

Compose builds the image from this repository, listens on port `8787`, and keeps the cipher/PoToken cache in the `yt_resolver_cache` volume. Check the logs with `docker compose logs -f` and stop it with `docker compose down`.

### Docker without Compose

```bash
docker build -t kairo-yt-resolver .
docker run -d --name kairo-yt-resolver \
  -p 8787:8787 \
  --env-file .env \
  -e HOST=0.0.0.0 \
  -e YT_CACHE_DIR=/app/cache \
  -v yt_resolver_cache:/app/cache \
  kairo-yt-resolver
```

## Health check

```bash
curl http://127.0.0.1:8787/health
```

`GET /health` returns service status, aggregate cache counts, and ready, active, and queued counts for both worker pools. It returns HTTP 503 while either pool has no ready workers. When `API_TOKEN` is set, send it as `Authorization: Bearer <token>` on every route except `/health`.

## API

### Resolver and playback (`/v1`)

- `GET /v1/resolve?identifier=<url-or-query>&playlistLimit=100` — resolves videos, playlists, mixes, and searches (`ytsearch:<query>`, `ytmsearch:<query>`)
- `GET /v1/stream?id=<videoId>[&client=<id>][&sabr=1]` — returns a playable stream descriptor (`direct`, `hls`, or `sabr`)
- `GET /v1/sabr?id=<videoId>[&client=<id>][&itag=251][&startMs=0]` — streams decrypted SABR audio with seek support
- `GET /v1/live?id=<videoId>[&client=<id>][&itag=140]` — streams live segmented MP4 audio (or live SABR fallback)
- `GET /v1/clients` — current client configuration; `PATCH /v1/clients[?save=1]` updates it; `POST /v1/clients/reload` reloads `clients.json`

### Cipher helpers

- `POST /get_sts` — `{ "player_url": "..." }`
- `POST /decrypt_signature` — `{ "player_url": "...", "encrypted_signature": "...", "n_param": "..." }`
- `POST /resolve_url` — `{ "stream_url": "...", "player_url": "...", "encrypted_signature": "...", "signature_key": "...", "n_param": "..." }`

### WebPo / PoToken

- `GET` or `POST /generate`, `/token`, `/get_pot` — mint a PoToken for `content_binding` / `contentBinding`, `videoId`, `visitorData`, and `client` (`refresh: true` or `bypass_cache: true` forces a new token)
- `GET /ping`, `GET /minter_cache` — active minter attestation status, TTL, mint count, and cache size
- `POST /invalidate_caches`, `POST /invalidate_it` — clear cached tokens or reset the active Integrity Token session

### OAuth

- `GET /oauth/login` (or `GET /oauth/vr/login` / `?client=vr`) — browser TV/VR login page; open the Google device link, enter the code, and copy the returned refresh token into `YT_REFRESH_TOKEN` or `YT_VR_REFRESH_TOKEN` (use a burner account)
- `GET /oauth/status` (or `GET /oauth/vr/status`)
- `POST /oauth/device` (or `POST /oauth/vr/device`) — optional `{ "client": "TV" | "VR" }` (or `?client=vr`, defaults to `"TV"`)
- `POST /oauth/token` (or `POST /oauth/vr/token`) — `{ "client": "TV" | "VR", "device_code": "..." }` or `{ "client": "TV" | "VR", "refresh_token": "..." }`

## Credits

Built with [`bgutils-js`](https://github.com/LuanRT/BgUtils), [`googlevideo`](https://github.com/LuanRT/googlevideo), [`yt-dlp/ejs`](https://github.com/yt-dlp/ejs), [`hono`](https://github.com/honojs/hono), and [`jsdom`](https://github.com/jsdom/jsdom). SABR and WebPo protocol research from [`youtube-source`](https://github.com/lavalink-devs/youtube-source) (MIT, Copyright (c) 2024 devoxin) and [`webpo-generator`](https://github.com/ashton045/webpo-generator) (GPL-3.0, Copyright (c) 2026 ashton045).

## License

GPL-3.0-or-later. See [`LICENSE`](LICENSE).
