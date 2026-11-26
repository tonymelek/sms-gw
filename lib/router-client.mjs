import { createEncryptor } from "./encryptor.mjs";
import { routerFetch } from "./router-fetch.mjs";

function extractJSessionId(setCookieHeader) {
    if (!setCookieHeader) return null;
    const match = setCookieHeader.match(/JSESSIONID=([^;,\s]+)/i);
    return match ? match[1] : null;
}

function parseLoginLockoutUntil(text) {
    if (!/exceeded\s+\d+\s+login\s+attempts/i.test(text)) return 0;
    const m = text.match(/(\d+)\s*s/i);
    const waitSec = m ? Number(m[1]) : 7200;
    return Date.now() + waitSec * 1000;
}

function pickTokenId(text, headers) {
    const headerToken = headers.get?.("TokenID") ?? headers.get?.("tokenid");
    if (headerToken) return headerToken;
    try {
        const parsed = JSON.parse(text);
        return (
            parsed.TokenID ??
            parsed.tokenId ??
            parsed.tokenid ??
            parsed.data?.TokenID ??
            null
        );
    } catch {
        const m = text.match(/TokenID["']?\s*[:=]\s*["']?([^"'\s,}]+)/i);
        return m ? m[1] : null;
    }
}

export class RouterClient {
    /**
     * @param {{ baseUrl: string, username: string, password: string, referer?: string }} opts
     */
    constructor({ baseUrl, username, password, referer }) {
        this.baseUrl = baseUrl.replace(/\/$/, "");
        this.username = username;
        this.password = password;
        this.loginReferer = `${this.baseUrl}/webpages/login.html`;
        this.referer = referer ?? `${this.baseUrl}/`;
        this.origin = this.baseUrl;

        const { encryptor, manager } = createEncryptor();
        this.encryptor = encryptor;
        this.encryptManager = manager;

        /** @type {{ jsessionId: string | null, tokenId: string | null } | null} */
        this.session = null;
        this.queue = Promise.resolve();
        /** @type {Promise<void> | null} */
        this.loginLock = null;
        /** @type {number} */
        this.loginBlockedUntil = 0;
    }

    noteLoginLockout(text) {
        const until = parseLoginLockoutUntil(text);
        if (until > this.loginBlockedUntil) {
            this.loginBlockedUntil = until;
        }
    }

    assertCanLogin() {
        if (Date.now() < this.loginBlockedUntil) {
            const retryAfterSec = Math.ceil(
                (this.loginBlockedUntil - Date.now()) / 1000
            );
            throw new Error(
                `Router login locked (${retryAfterSec}s). Stop sms-gw until the router unlocks.`
            );
        }
    }

    getLoginStatus() {
        const retryAfterSec = Math.max(
            0,
            Math.ceil((this.loginBlockedUntil - Date.now()) / 1000)
        );
        return {
            loginLocked: retryAfterSec > 0,
            retryAfterSec,
        };
    }

    async loginWithLock() {
        this.assertCanLogin();
        if (!this.loginLock) {
            this.loginLock = this.login().finally(() => {
                this.loginLock = null;
            });
        }
        await this.loginLock;
    }

    extractTokenFromHtml(html) {
        const patterns = [
            /var\s+token\s*=\s*"([^"]+)"/,
            /var\s+token\s*=\s*'([^']+)'/,
            /tokenid\s*[:=]\s*["']?([a-f0-9]+)/i,
        ];
        for (const re of patterns) {
            const m = html.match(re);
            if (m?.[1] && m[1] !== "0") return m[1];
        }
        return null;
    }

    routerHeaders(extra = {}) {
        return {
            Referer: this.referer,
            Origin: this.origin,
            ...extra,
        };
    }

    loginHeaders(extra = {}) {
        return {
            Referer: this.loginReferer,
            Origin: this.origin,
            ...extra,
        };
    }

    async syncTokenFromPage(attempt = 0) {
        if (!this.session?.jsessionId) return null;

        const paths = ["/", "/main/lteSmsNewMsg.htm"];
        for (const path of paths) {
            const res = await routerFetch(`${this.baseUrl}${path}`, {
                headers: {
                    ...this.routerHeaders(),
                    Accept: "text/html,*/*",
                    Cookie: `JSESSIONID=${this.session.jsessionId}`,
                },
            });
            const html = await res.text();
            const token = this.extractTokenFromHtml(html);
            if (token) {
                this.session.tokenId = token;
                return token;
            }
            const looksLikeLoginPage =
                /login\.css/i.test(html) && html.length > 20_000;
            if (looksLikeLoginPage) {
                return null;
            }
            if (res.status === 405 || res.status >= 500) {
                break;
            }
        }

        if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
            return this.syncTokenFromPage(attempt + 1);
        }
        return this.session?.tokenId && this.session.tokenId !== "0"
            ? this.session.tokenId
            : null;
    }

    authHeaders() {
        const headers = this.routerHeaders();
        if (this.session?.jsessionId) {
            headers.Cookie = `JSESSIONID=${this.session.jsessionId}`;
        }
        if (this.session?.tokenId) {
            headers.TokenID = this.session.tokenId;
        }
        return headers;
    }

    buildSmsGdprPlaintext(to, message) {
        const attrs = [
            "index=1",
            `to=${to}`,
            `textContent=${message}`,
            "",
        ].join("\r\n");
        return `2\r\n[LTE_SMS_SENDNEWMSG#0,0,0,0,0,0#0,0,0,0,0,0]0,3\r\n${attrs}`;
    }

    async fetchGetParm(attempt = 0) {
        const parmRes = await routerFetch(`${this.baseUrl}/cgi/getParm`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                ...this.loginHeaders(),
            },
            body: JSON.stringify({}),
        });
        if (!parmRes.ok && attempt < 1 && parmRes.status >= 500) {
            await new Promise((r) => setTimeout(r, 500));
            return this.fetchGetParm(attempt + 1);
        }
        return parmRes;
    }

    async login() {
        this.assertCanLogin();

        const parmRes = await this.fetchGetParm();

        if (!parmRes.ok) {
            const text = await parmRes.text();
            this.noteLoginLockout(text);
            this.assertCanLogin();
            throw new Error(`getParm HTTP ${parmRes.status}: ${text}`);
        }
        const parmJson = await parmRes.json();
        const initialSid = extractJSessionId(parmRes.headers.get("set-cookie") || "");
        const { eccPubKey_X_HEX, eccPubKey_Y_HEX, seq } = parmJson;

        const manager = this.encryptManager;
        this.encryptor = manager?.genEncryptor?.() ?? this.encryptor;
        const encryptor = this.encryptor;

        encryptor.setSeq(seq);
        encryptor.setECCKey(`224${eccPubKey_X_HEX}${eccPubKey_Y_HEX}`);
        encryptor.setHash(this.username, this.password);
        encryptor.genAESKey();

        const encLogin = encryptor.AESEncrypt(
            `${this.username}\n${this.password}`,
            1
        );
        manager?.recordEncryptor?.();

        const loginQuery = new URLSearchParams({
            data: encLogin.data,
            sign: encLogin.sign,
            Action: "1",
            LoginStatus: "0",
        });

        const loginRes = await routerFetch(
            `${this.baseUrl}/cgi/login?${loginQuery.toString()}`,
            {
                method: "POST",
                headers: {
                    ...this.loginHeaders(),
                    ...(initialSid
                        ? { Cookie: `JSESSIONID=${initialSid}` }
                        : {}),
                },
            }
        );

        const loginText = await loginRes.text();
        const loginSid =
            extractJSessionId(loginRes.headers.get("set-cookie") || "") ||
            initialSid;
        const tokenId = pickTokenId(loginText, loginRes.headers);

        this.noteLoginLockout(loginText);

        if (!loginRes.ok) {
            this.assertCanLogin();
            throw new Error(`Login HTTP ${loginRes.status}: ${loginText}`);
        }

        this.session = {
            jsessionId: loginSid,
            tokenId: tokenId ?? "0",
        };

        if (!this.session.tokenId || this.session.tokenId === "0") {
            await new Promise((r) => setTimeout(r, 150));
            await this.syncTokenFromPage();
        }

        return this.session;
    }

    sessionLooksValid() {
        return Boolean(
            this.session?.jsessionId &&
                this.session.tokenId &&
                this.session.tokenId !== "0"
        );
    }

    async ensureSession() {
        if (this.sessionLooksValid()) return;
        this.assertCanLogin();

        if (
            this.session?.jsessionId &&
            (!this.session.tokenId || this.session.tokenId === "0")
        ) {
            await this.syncTokenFromPage();
            if (this.sessionLooksValid()) return;
        }

        this.session = null;
        await this.loginWithLock();
        if (!this.sessionLooksValid()) {
            await this.syncTokenFromPage();
        }
    }

    async postEncryptedGdpr(plaintext, allowRelogin = true) {
        await this.ensureSession();

        const enc = this.encryptor.AESEncrypt(plaintext, 0);
        const body = `sign=${enc.sign}\r\ndata=${enc.data}\r\n`;
        const headers = {
            ...this.authHeaders(),
            "Content-Type": "text/plain",
            Accept: "*/*",
            "Cache-Control": "no-cache",
            Pragma: "no-cache",
        };

        const res = await routerFetch(`${this.baseUrl}/cgi_gdpr`, {
            method: "POST",
            headers,
            body,
        });
        const text = await res.text();
        let json = null;
        try {
            json = JSON.parse(text);
        } catch {
            // Router often returns plaintext stack responses
        }

        const missingToken =
            !this.session?.tokenId || this.session.tokenId === "0";

        if (allowRelogin && missingToken) {
            const token = await this.syncTokenFromPage();
            if (token) {
                return this.postEncryptedGdpr(plaintext, false);
            }
            this.session = null;
            await this.loginWithLock();
            return this.postEncryptedGdpr(plaintext, false);
        }

        if (
            allowRelogin &&
            (res.status === 401 ||
                res.status === 403 ||
                /session.*timeout|please\s+login|login\s+again/i.test(text))
        ) {
            this.session = null;
            await this.loginWithLock();
            return this.postEncryptedGdpr(plaintext, false);
        }

        this.noteLoginLockout(text);

        let decrypted = text;
        if (text && !text.startsWith("<html")) {
            try {
                decrypted = this.encryptor.AESDecrypt(text);
            } catch {
                // response may already be plaintext
            }
        }

        if (!res.ok) {
            throw new Error(`Router CGI failed (${res.status}): ${text}`);
        }

        return { text: decrypted, json, status: res.status };
    }

    async sendSmsNow(to, message) {
        const plaintext = this.buildSmsGdprPlaintext(to, message);
        return this.postEncryptedGdpr(plaintext);
    }

    sendSms(to, message) {
        const task = this.queue.then(() => this.sendSmsNow(to, message));
        this.queue = task.catch(() => {});
        return task;
    }
}

export function createRouterClientFromEnv() {
    const baseUrl = process.env.ROUTER_BASE_URL ?? "http://192.168.1.1";
    const username = process.env.ROUTER_USER ?? "admin";
    const password = process.env.ROUTER_PASSWORD;
    if (!password) {
        throw new Error("ROUTER_PASSWORD is required");
    }
    return new RouterClient({ baseUrl, username, password });
}