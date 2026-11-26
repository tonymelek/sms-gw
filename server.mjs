import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createRouterClientFromEnv } from "./lib/router-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const indexHtml = readFileSync(
    path.join(__dirname, "public", "index.html"),
    "utf8"
);

const host = process.env.HOST ?? "0.0.0.0";
const port = Number(process.env.PORT ?? 3000);

let router;

function getRouter() {
    if (!router) {
        router = createRouterClientFromEnv();
    }
    return router;
}

/** UI allows spaces in tel input; router expects a compact number. */
function normalizeTo(raw) {
    const trimmed = String(raw).trim();
    const compact = trimmed.replace(/[\s\-()]/g, "");
    if (/^\+61/.test(compact)) {
        return `0${compact.slice(3)}`;
    }
    return compact;
}

const app = Fastify({ logger: true });

app.get("/", async (_request, reply) => {
    return reply.type("text/html; charset=utf-8").send(indexHtml);
});

app.get("/health", async () => {
    const client = getRouter();
    const s = client.session;
    return {
        ok: true,
        loggedIn: Boolean(s?.jsessionId && s?.tokenId && s.tokenId !== "0"),
        ...client.getLoginStatus(),
    };
});

app.post("/send-message", {
    schema: {
        body: {
            type: "object",
            required: ["to", "message"],
            properties: {
                to: { type: "string", minLength: 1 },
                message: { type: "string", minLength: 1 },
            },
        },
    },
    async handler(request, reply) {
        const { to, message } = request.body;
        const client = getRouter();
        try {
            const result = await client.sendSms(normalizeTo(to), message);
            return reply.send({
                ok: true,
                router: result,
            });
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const locked = /login locked/i.test(msg);
            if (!locked) {
                client.session = null;
            }
            request.log.error(err);
            return reply.status(locked ? 503 : 502).send({
                ok: false,
                error: msg,
                ...client.getLoginStatus(),
            });
        }
    },
});

app.listen({ host, port });