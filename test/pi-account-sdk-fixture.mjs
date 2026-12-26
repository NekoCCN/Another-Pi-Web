// Run the pinned Pi SDK itself in a child with no outbound socket and only
// deterministic local responses. A new, empty temporary profile is mandatory.
import { Socket } from "node:net";
import { existsSync, writeFileSync } from "node:fs";
import { runAccountHelper } from "../native/web-pi-account.mjs";

if (process.cwd() !== process.env.PI_CODING_AGENT_DIR || existsSync("auth.json")) throw new Error("Invalid fixture directory");
const denied = () => { writeFileSync("unexpected-network", "1"); throw new Error("Unexpected network access"); };
Socket.prototype.connect = denied;
const synthetic = "SECRET-MUST-NEVER-LEAVE-HELPER";
const pages = {
  "https://auth.openai.com/api/accounts/deviceauth/usercode": "https://auth.openai.com/codex/device",
  "https://github.com/login/device/code": "https://github.com/login/device",
  "https://auth.kimi.com/api/oauth/device_authorization": "https://www.kimi.com/code",
  "https://auth.meta.com/oidc/device/authorization/": "https://auth.meta.com/oauth/device/",
  "https://auth.x.ai/oauth2/device/code": "https://accounts.x.ai/oauth2/device",
};
globalThis.fetch = async (url, init) => {
  if (init.redirect !== "error") return denied();
  const page = pages[url];
  if (page) return Response.json({
    device_auth_id: synthetic, device_code: synthetic, user_code: "ABCD-1234", interval: 1, expires_in: 60,
    verification_uri: page, verification_uri_complete: page + (page.includes("meta.com") ? "?code=" : "?user_code=") + "ABCD-1234",
  });
  if (url === "https://auth.openai.com/api/accounts/deviceauth/token") return Response.json({}, { status: 403 });
  if (url === "https://api.github.com/copilot_internal/v2/token") return Response.json({
    token: synthetic, expires_at: Math.floor(Date.now() / 1000) + 3600 });
  if (url === "https://api.individual.githubcopilot.com/models") return Response.json({
    data: [{ id: "gpt-4o", model_picker_enabled: true, policy: { state: "unconfigured" } }] });
  if (url === "https://api.meta.ai/muse-code/key") return Response.json({ api_key: synthetic });
  if (url === "https://openrouter.ai/api/v1/auth/keys") return Response.json({ key: synthetic });
  if (["https://auth.meta.com/oidc/device/token/", "https://auth.kimi.com/api/oauth/token",
    "https://github.com/login/oauth/access_token", "https://auth.x.ai/oauth2/token"].includes(url)) {
    return Response.json({ access_token: synthetic, refresh_token: synthetic, expires_in: 3600 });
  }
  return denied();
};
await runAccountHelper();
