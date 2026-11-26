# Engineering notes

How this gateway was built: matching the **browser**, not guessing from minified JS alone.

## Approach

1. **Log in manually** in Chrome/Firefox to the router (`192.168.1.1`).
2. Open **DevTools → Network**, filter `cgi` or `gdpr`.
3. **Send one SMS** from the router UI; capture the request that fires on Send (usually `POST /cgi_gdpr`).
4. **Export as cURL** (right-click → Copy as cURL). That gives correct headers, cookies, body shape, and `TokenID`.
5. Use **minified JS** (`jquery.tp.min.js`, `gdprProxy.js`, `tpEncrypt.js`) only to **name** fields and encrypt steps — then **verify** every path with curl or this client.

AI tooling helps skim minified bundles for patterns (`AESEncrypt`, `LTE_SMS`, `cgi_gdpr`). Humans (or live traffic) still prove which URL and headers the firmware accepts.

## Login sequence

| Step | Endpoint | Notes |
|------|-----------|--------|
| Keys | `POST /cgi/getParm` | JSON body `{}`, login `Referer`, returns ECC + `seq` |
| Auth | `POST /cgi/login?data=…&sign=…&Action=1&LoginStatus=0` | Encrypted username/password |
| Token | `GET /` with `Cookie: JSESSIONID=…` | Parse `var token="…"` → `TokenID` header on API calls |

Wrong `TokenID` (e.g. `0`) typically yields **HTTP 500** HTML on `/cgi_gdpr`, not a JSON error.

## SMS send (GDPR firmware)

- **URL:** `POST {base}/cgi_gdpr` (no `?2` on the path for the captured flow).
- **Headers:** `JSESSIONID`, `TokenID`, `Referer: {base}/`, `Content-Type: text/plain`.
- **Body:**  
  `sign={json…}\r\ndata={base64…}\r\n`  
  (plaintext stack encrypted with the same AES session as the UI).

Dead ends we tried: `POST /cgi?2`, JSON bodies, wrong referer only, Bun `fetch` for login (405 on some calls).

## Session handling lessons

- **Reuse one session** per process: `JSESSIONID` + real `TokenID`, not login per SMS.
- **Serialize sends** — one encryptor/session at a time.
- **Do not relogin on every HTTP 500** — caused login storms and **“exceeded 10 login attempts”** lockouts.
- **Sync token after login** — sometimes `TokenID` is not in the login response; the home page embeds it.
- **Use curl** for router HTTP — Node/Bun `fetch` often returned 405 on `GET /` immediately after login.
- **Clear session on hard failure**, but **respect lockout** and stop until `retryAfterSec` elapses.

## Matching a captured cURL

Checklist against your copy-as-cURL:

- [ ] Same host and path (`/cgi_gdpr`)
- [ ] `TokenID` header present and non-zero
- [ ] `Cookie: JSESSIONID=…`
- [ ] `Referer` is the logged-in origin (`http://192.168.1.1/`), login uses `…/webpages/login.html`
- [ ] Body is `sign=…\r\ndata=…\r\n`, not URL-encoded JSON

## Vendor crypto

`vendor/*.js` is loaded in `lib/encryptor.mjs` inside a `node:vm` sandbox with a minimal `localStorage` shim so `tpEncrypt.js` behaves like the browser. If firmware updates change crypto, re-copy scripts from the router’s `/js/` path.

## Production-style improvements (not implemented)

- API key on `/send-message`
- Rate limits per number / IP
- Optional OTP send/verify endpoints
- Session keepalive ping (light `cgi_gdpr`) for long idle periods
- Pluggable provider (Twilio fallback)