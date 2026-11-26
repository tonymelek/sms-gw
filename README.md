# sms-gw

Small HTTP gateway that sends SMS through a **Mercusys / TP-Link–style LTE router** on your LAN (firmware that uses encrypted `cgi_gdpr` APIs).

Not affiliated with Mercusys or TP-Link. For **personal / homelab** use on **your** router and SIM.

## Requirements

- Router on the same network as this service (default `http://192.168.1.1`)
- **`curl`** on the host (all router HTTP goes through curl; Node/Bun native `fetch` is unreliable against this firmware)
- [Bun](https://bun.sh) (recommended) or Node 20+
- Router admin password

## Quick start

```bash
cp .env.example .env
# edit .env — set ROUTER_PASSWORD at minimum

bun install
bun run start
```

Open `http://localhost:3000` or:

```bash
curl -X POST http://127.0.0.1:3000/send-message \
  -H 'Content-Type: application/json' \
  -d '{"to":"0412345678","message":"Hello"}'
```

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `ROUTER_BASE_URL` | `http://192.168.1.1` | Router admin origin |
| `ROUTER_USER` | `admin` | Admin username |
| `ROUTER_PASSWORD` | *(required)* | Admin password |
| `HOST` | `0.0.0.0` | API bind address |
| `PORT` | `3000` | API port |
| `ROUTER_USE_NODE_FETCH` | unset | Set to `1` to use fetch/http instead of curl (not recommended) |

## HTTP API

### `GET /`

Simple web UI to send an SMS.

### `GET /health`

```json
{
  "ok": true,
  "loggedIn": true,
  "loginLocked": false,
  "retryAfterSec": 0
}
```

`loggedIn` is true when both `JSESSIONID` and a non-zero `TokenID` are cached.  
`loginLocked` / `retryAfterSec` appear when the router has rate-limited login attempts.

### `POST /send-message`

Body:

```json
{ "to": "04xxxxxxxx", "message": "Your text" }
```

Success:

```json
{
  "ok": true,
  "router": { "text": "…", "status": 200 }
}
```

Errors are usually **502** (router/CGI failure) or **503** (login lockout — stop retrying).

## How it works

High-level flow for each send (see [`docs/ENGINEERING.md`](docs/ENGINEERING.md) for how this was discovered):

```
Client → POST /send-message
       → RouterClient.ensureSession()
       → (if needed) login: getParm → /cgi/login → sync TokenID from /
       → encrypt SMS stack → POST /cgi_gdpr
       → return decrypted router response
```

### Login (`lib/router-client.mjs`)

1. **`POST /cgi/getParm`** — ECC keys + sequence number for the encryptor (`vendor/tpEncrypt.js` in a VM).
2. **Encrypted `POST /cgi/login`** — admin user/password (AES, same as the web UI).
3. **Session cookie** — `JSESSIONID` from `Set-Cookie`.
4. **`TokenID`** — from login response if present, otherwise **`GET /`** with the session cookie and parse `var token="…"` from the HTML.

Login requests use `Referer: …/webpages/login.html`. Later API calls use `Referer: …/` and header **`TokenID`**.

### Session handling

- One **`RouterClient`** per server process (in-memory singleton).
- **`JSESSIONID` + `TokenID`** are stored on that client after login.
- **`ensureSession()`** reuses the session when valid; otherwise syncs the token once, or performs **one** full login (serialized with `loginWithLock`).
- Sends are **queued** so concurrent SMS requests do not overlap on the same encryptor/session.
- On send failure, the session is **cleared** (except during router login lockout) so the next request logs in again.
- **Restarting the server** clears the session → one login on the next send.

### SMS payload

Plaintext stack (encrypted before POST) matches the browser’s “send new SMS” GDPR action, e.g. `LTE_SMS_SENDNEWMSG` with `to=` and `textContent=`.

Router success is often stack text like `[error]0` (firmware convention); that is not necessarily delivery failure to the handset — verify on the device.

### HTTP to the router (`lib/router-fetch.mjs`)

Router CGIs are picky. This project uses **`curl`** by default so behaviour matches DevTools/captured requests.

## Project layout

| Path | Role |
|------|------|
| `server.mjs` | Fastify app |
| `lib/router-client.mjs` | Login, session, SMS via `/cgi_gdpr` |
| `lib/router-fetch.mjs` | curl-based HTTP to the router |
| `lib/encryptor.mjs` | Loads vendor crypto in `node:vm` |
| `vendor/` | Minified crypto from router web assets (interoperability) |
| `public/index.html` | Minimal send UI |

## Safety and limits

- The router **locks admin login** after too 10 failed attempts — avoid aggressive retries. This gateway backs off when it detects lockout.
- **Do not expose** `POST /send-message` to the public internet without authentication (add API keys before production use).
- Intended for **low volume**; not a replacement for commercial SMS APIs.

## Reverse engineering notes

Browser captures, minified JS, and session pitfalls are documented in **[`docs/ENGINEERING.md`](docs/ENGINEERING.md)** so this README stays focused on running the gateway.

## License

[MIT](LICENSE). Vendor scripts in `vendor/` are third-party firmware assets; use at your own risk.