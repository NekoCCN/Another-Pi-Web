// This child only supplies deterministic in-memory provider behavior. It
// cannot contact a provider and never loads Pi or a profile outside cwd.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runAccountHelper } from "../native/web-pi-account.mjs";

const path = join(process.cwd(), "auth.json");
const read = () => existsSync(path) ? readFileSync(path, "utf8") : "{}";
const marker = "SECRET-MUST-NEVER-LEAVE-HELPER";
const scenario = process.argv[2];
const issued = { type: "oauth", access: marker, refresh: marker, expires: Date.now() + 90_000 };
const stall = signal => new Promise((_, reject) => {
  signal.addEventListener("abort", () => {
    writeFileSync("aborted", "ok");
    reject(new Error(marker));
  }, { once: true });
});
const sdk = {
  ReadOnlyAuthStorage: class {
    constructor(file) {
      if (file !== path) throw new Error("Refusing non-fixture profile");
    }
    async list() {
      return Object.entries(JSON.parse(read())).map(([providerId, data]) => ({ providerId, type: data.type }));
    }
  },
  FileAuthStorageBackend: class {
    async withLockAsync(job) {
      if (scenario === "replaced") writeFileSync(path, JSON.stringify({ "openai-codex": { type: "api_key", key: marker } }), { mode: 0o600 });
      if (scenario === "reauthenticated") writeFileSync(path, JSON.stringify({ "openai-codex": { ...issued, access: "replacement" } }));
      const { next, result } = await job(read());
      if (next) writeFileSync(path, next, { mode: 0o600 });
      return result;
    }
  },
  ModelRuntime: {
    async create(options) {
      if (options.modelsPath !== null || options.allowModelNetwork || options.refreshOnCreate) throw new Error(marker);
      if (scenario === "opening") return stall(options.signal);
      return { getProviders: () => ["openai-codex", "github-copilot", "openrouter", "custom"].map(id =>
        ({ id, auth: { oauth: { login: async ({ signal, prompt, notify }) => {
          notify({ type: "info", message: marker, links: [{ url: "https://attacker.invalid" }] });
          notify({ type: "progress", message: marker });
          if (scenario === "throw") throw new Error(marker);
          if (scenario === "secret") await prompt({ type: "secret", message: marker });
          if (id === "github-copilot") {
            const domain = await prompt({ type: "text", message: "GitHub Enterprise URL/domain (blank for github.com)" });
            if (domain !== "") throw new Error(marker);
          }
          if (id === "openai-codex") {
            const method = await prompt({ type: "select", options: [{ id: "device_code" }, { id: "browser" }] });
            if (method !== "device_code") throw new Error(marker);
          }
          if (id === "openrouter") {
            const query = new URLSearchParams({ callback_url: "http://127.0.0.1:49217/oauth/callback/" + crypto.randomUUID(),
              code_challenge: "F".repeat(43), code_challenge_method: "S256" });
            notify({ type: "auth_url", url: "https://openrouter.ai/auth?" + query, instructions: marker });
            return Promise.race([prompt({ type: "manual_code" }), Promise.resolve(issued)]);
          }
          const verificationUri = id === "github-copilot" ? "https://github.com/login/device" : "https://auth.openai.com/codex/device";
          const event = { type: "device_code", userCode: scenario === "bad_code" ? marker : "ABCD-1234",
            verificationUri: scenario === "malicious" ? verificationUri + "?next=https://attacker.invalid" : verificationUri,
            expiresInSeconds: scenario === "expired" ? -1 : scenario === "soon" ? 1 : 900, ...{ secret: marker } };
          notify(event);
          if (scenario === "duplicate") notify(event);
          if (scenario === "wait" || scenario === "soon") return stall(signal);
          if (scenario === "expired_token") return { ...issued, expires: Date.now() - 1 };
          if (scenario === "short_token") return { ...issued, expires: Date.now() + 150 };
          if (scenario === "api_key") return { type: "api_key", key: marker };
          return issued;
        } } } })) };
    },
  },
};
if (scenario === "wire") {
  process.stdout.write(JSON.stringify({ type: "pending", providers: [{ id: "openai-codex", status: "empty" }] }) + "\n");
  process.stdout.write(JSON.stringify({ type: "challenge", verificationUrl: "https://attacker.invalid", userCode: "ABCD-1234",
    expiresAt: Date.now() + 30_000 }) + "\n");
} else if (scenario === "noise") {
  process.stdout.write(marker.repeat(2000) + "\n");
} else {
  await runAccountHelper(async () => sdk);
}
