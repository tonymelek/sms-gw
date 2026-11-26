import fs from "node:fs";
import crypto from "node:crypto";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const vendorDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "vendor");

export function createEncryptor() {
    const storage = new Map();
    const sandbox = {
        console,
        localStorage: {
            getItem: (k) => (storage.has(k) ? storage.get(k) : null),
            setItem: (k, v) => storage.set(k, String(v)),
            removeItem: (k) => storage.delete(k),
        },
        crypto: {
            getRandomValues: (arr) => crypto.randomFillSync(arr),
        },
        $: {
            extend(target, ...sources) {
                for (const src of sources) {
                    if (src && typeof src === "object") Object.assign(target, src);
                }
                return target;
            },
        },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);

    for (const name of ["cryptoJS.min.js", "ecc.min.js", "tpEncrypt.js"]) {
        const file = path.join(vendorDir, name);
        vm.runInContext(fs.readFileSync(file, "utf8"), sandbox, { filename: file });
    }

    const manager = sandbox.$.encrypt?.encryptManager;
    const encryptor = manager?.genEncryptor?.() ?? manager?.getEncryptor?.();
    if (!encryptor) {
        throw new Error("Router encryptor failed to initialize");
    }

    return { encryptor, manager, sandbox };
}