import http from "node:http";
import { spawnSync } from "node:child_process";

const isBun = typeof Bun !== "undefined";

/**
 * Mercusys CGIs are picky: Bun's fetch gets 405 on login; Node's fetch often gets 405
 * on GET / immediately after login. curl matches the browser and is the reliable path.
 */
export function routerFetch(url, init) {
    if (process.env.ROUTER_USE_NODE_FETCH === "1") {
        if (!isBun && typeof globalThis.fetch === "function") {
            return globalThis.fetch(url, init);
        }
        return routerHttp(url, init);
    }
    return curlFetch(url, init);
}

function parseCurlResponse(raw) {
    const sep = raw.indexOf("\r\n\r\n");
    const headerBlock = sep >= 0 ? raw.slice(0, sep) : raw;
    const body = sep >= 0 ? raw.slice(sep + 4) : "";
    const lines = headerBlock.split(/\r?\n/);
    const statusLine = lines[0] ?? "";
    const m = statusLine.match(/ (\d{3}) /);
    const status = m ? Number(m[1]) : 0;
    const headers = {};
    for (let i = 1; i < lines.length; i++) {
        const idx = lines[i].indexOf(":");
        if (idx < 0) continue;
        const key = lines[i].slice(0, idx).trim().toLowerCase();
        const val = lines[i].slice(idx + 1).trim();
        if (headers[key]) {
            headers[key] = Array.isArray(headers[key])
                ? [...headers[key], val]
                : [headers[key], val];
        } else {
            headers[key] = val;
        }
    }

    const setCookieRaw = headers["set-cookie"];
    const setCookie = setCookieRaw
        ? Array.isArray(setCookieRaw)
            ? setCookieRaw.join(", ")
            : setCookieRaw
        : null;

    return {
        ok: status >= 200 && status < 300,
        status,
        headers: {
            get(name) {
                const key = String(name).toLowerCase();
                if (key === "set-cookie") return setCookie;
                const v = headers[key];
                if (v === undefined) return null;
                return Array.isArray(v) ? v[0] : v;
            },
        },
        async text() {
            return body;
        },
        async json() {
            return JSON.parse(body);
        },
    };
}

function curlFetch(url, { method = "GET", headers = {}, body } = {}) {
    const args = ["-s", "-i", "-X", method, url];
    for (const [key, value] of Object.entries(headers)) {
        if (value !== undefined && value !== null) {
            args.push("-H", `${key}: ${value}`);
        }
    }
    if (body !== undefined && body !== null) {
        args.push("--data-binary", String(body));
    }

    const result = spawnSync("curl", args, { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
    if (result.error) {
        return Promise.reject(result.error);
    }
    if (result.status !== 0) {
        return Promise.reject(
            new Error(result.stderr?.trim() || `curl exited ${result.status}`)
        );
    }
    return Promise.resolve(parseCurlResponse(result.stdout));
}

function routerHttp(url, { method = "GET", headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const hasBody = body !== undefined && body !== null;
        const bodyBuf = hasBody ? String(body) : null;
        const reqHeaders = { ...headers };
        if (hasBody) {
            reqHeaders["Content-Length"] = Buffer.byteLength(bodyBuf);
        }

        const req = http.request(
            {
                hostname: u.hostname,
                port: u.port || (u.protocol === "https:" ? 443 : 80),
                path: `${u.pathname}${u.search}`,
                method,
                headers: reqHeaders,
            },
            (res) => {
                const chunks = [];
                res.on("data", (c) => chunks.push(c));
                res.on("end", () => {
                    const text = Buffer.concat(chunks).toString("utf8");
                    const raw = res.headers["set-cookie"];
                    const setCookie = raw
                        ? Array.isArray(raw)
                            ? raw.join(", ")
                            : raw
                        : null;

                    resolve({
                        ok: res.statusCode >= 200 && res.statusCode < 300,
                        status: res.statusCode,
                        headers: {
                            get(name) {
                                const key = String(name).toLowerCase();
                                if (key === "set-cookie") return setCookie;
                                const v = res.headers[key];
                                return v === undefined
                                    ? null
                                    : Array.isArray(v)
                                      ? v[0]
                                      : v;
                            },
                        },
                        async text() {
                            return text;
                        },
                        async json() {
                            return JSON.parse(text);
                        },
                    });
                });
            }
        );

        req.on("error", reject);
        if (hasBody) req.write(bodyBuf);
        req.end();
    });
}