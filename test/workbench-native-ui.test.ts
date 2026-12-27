import { expect, spyOn, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { record } from "../src/protocol.ts";
import * as assets from "../src/web-assets.ts";
import { http } from "./provider/http.ts";
import { loopback } from "./provider/loopback.ts";
import { seedOpenedSessions } from "./opened-session-fixture.ts";

const chrome = process.env.BUN_CHROME_PATH ?? Bun.which("chromium") ?? Bun.which("google-chrome-stable");
const native = test.skipIf(process.platform === "win32" || typeof Bun.WebView !== "function" || !chrome || !Bun.which("pi"));

native("real workspace references, MCP tool selection, editable prompt library and isolated account cancelation", async () => {
  const server = { command: process.execPath, exposure: "direct", env: { PRIVATE_KEY: "sensitive-value" },
    args: ["--no-env-file", join(import.meta.dir, "provider", "mcp-fixture.ts")] };
  const f = await loopback();
  try {
    await mkdir(join(f.profile, "extensions"));
    await writeFile(join(f.profile, "extensions", "servers.ts"), 'export default function(pi){pi.registerMcpServer("local-test",' +
      JSON.stringify(server) + ');pi.registerMcpServer("offline-test",{enabled:false,command:"never-run"})}');

    await mkdir(join(f.profile, "prompts"));
    await writeFile(join(f.profile, "prompts", "fix-test.md"), "Fix this: $ARGUMENTS");
    await mkdir(join(f.cwd, "src"));
    await writeFile(join(f.cwd, "src", "hello 文件.md"), "File body must stay private");
    const app = await http(f);
    const asset = assets.webAsset;
    const override = spyOn(assets, "webAsset");
    try {
      const built = await Bun.build({ entrypoints: ["src/web/app.ts"], target: "browser", minify: true });
      const file = join(f.root, "app.js");
      await Bun.write(file, built.outputs[0]);
      override.mockImplementation(path => path === "/app.js" ? Bun.file(file) : asset(path));
      const id = String(record((await app.api("sessions", { cwd: f.cwd, name: "Interface" })).session).id);
      const endpoint = "sessions/" + id + "/files";
      const result = await app.api(endpoint, { query: "hello" });
      expect(result.files).toContainEqual({ path: "src/hello 文件.md", directory: false });
      expect(JSON.stringify(result)).not.toMatch(/private|sessionId/);
      await app.api(endpoint, { query: "../" }, 400);
      await app.api(endpoint, { query: "hello", cwd: "/" }, 400);
      using page = new Bun.WebView({ backend: { type: "chrome", url: false, path: chrome! }, width: 1440, height: 870 });
      await seedOpenedSessions(page, app.url, [id]);
      await page.cdp("Page.enable");
      await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: [
        "localStorage.setItem('another-pi-web-language','en');window.errors=[];window.confirm=()=>false;",
        "addEventListener('error',e=>window.errors.push(e.message));addEventListener('unhandledrejection',e=>window.errors.push(e.reason?.message));",
        // No credential operation may reach the host during this browser test.
        "const original = window.fetch;window.requests=[];window.intercepted=true;",
        "window.fetch=async (url,init)=>{if(!String(url).endsWith('/api/account'))return original(url,init);",
        "const action=JSON.parse(init?.body||'{}').action||'read';window.requests.push(action);",
        "if(action==='poll')return new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(new Error('aborted'))));",
        "const login=action==='login'?{status:'pending',flowId:crypto.randomUUID(),provider:'github-copilot',userCode:'QA42-TEST',verificationUrl:'https://github.com/login/device',expiresAt:Date.now()+4000}:undefined;",
        "return Response.json({available:true,busy:false,providers:[{id:'github-copilot',name:'GitHub Copilot',canLogin:true}],login})};",
      ].join("\n") });
      await page.navigate(app.url.href);
      const query = (selector: string) => "document.querySelector(" + JSON.stringify(selector) + ")";
      const wait = async (condition: string) => {
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          if (await page.evaluate<boolean>("Boolean(" + condition + ")")) return;
          await Bun.sleep(30);
        }
        throw new Error("Timeout waiting for " + condition + " " + await page.evaluate("document.body.innerText.slice(-600)"));
      };
      const click = async (selector: string, text?: string) => {
        const expression = text ? "[...document.querySelectorAll(" + JSON.stringify(selector) + ")].find(el=>el.innerText.trim()===" +
          JSON.stringify(text) + " && el.getClientRects().length)" : query(selector);
        await wait(expression + "?.matches(':not(:disabled)') && " + expression + ".getClientRects().length");
        await page.evaluate(expression + ".click()");
      };
      const fill = async (selector: string, value: string) => {
        await wait(query(selector) + "?.getClientRects().length");
        await page.evaluate("(() => {const input=" + query(selector) + "; input.focus(); input.value=" + JSON.stringify(value) +
          "; input.dispatchEvent(new Event('input',{bubbles:true}));})()");
      };
      await click('.session-link[data-session="' + id + '"]');
      await wait(query("#prompt-library-button") + "?.getClientRects().length");
      const command = async (name: string) => {
        await fill("#prompt", "/" + name);
        await click("#send-command");
        await wait(query("#prompt") + ".value===''");
      };
      await command("theme");
      expect(await page.evaluate("document.activeElement.id")).toBe("theme");
      await page.press("Escape");
      await command("keybindings");
      expect(await page.evaluate(query("#command-shortcuts") + ".open")).toBe(true);
      await click("#command-dialog [data-close]");
      await command("mcp");
      const mcp = "[data-panel=mcp][open]";
      await wait(query(mcp) + "?.innerText.includes('offline-test')");
      expect(await page.evaluate(query(mcp) + ".innerText")).not.toMatch(/sensitive-value|never-run|PRIVATE_KEY/);
      await click(mcp + " button", "Edit session tool permissions");
      const remoteTool = "[data-panel=tools][open] [data-panel=mcp-tools][open] input[value=mcp__local_test__find]";
      await wait(query(remoteTool) + "?.checked");
      await click(remoteTool);
      await click("[data-panel=tools] form button", "Save tool permissions");
      await wait(query("#provider-panel > [role=status]") + "?.innerText.includes('Confirmed')");
      await wait(query(remoteTool) + "?.checked===false");
      expect(await page.evaluate(query("[data-panel=tools] input[value=read]") + ".checked")).toBe(true);
      expect(f.requests.length).toBe(0);
      await fill("#prompt", "Check @hello");
      await wait(query("#inline-commands:not([hidden])") + "?.innerText.includes('hello 文件.md')");
      await page.press("ArrowDown");
      await page.press("Enter");
      await wait(query("#prompt") + ".value.endsWith(' ')");
      expect(await page.evaluate(query("#prompt") + ".value")).toBe('Check @"src/hello 文件.md" ');
      await fill("#prompt", "");
      await click("#prompt-library-button");
      const buttons = "#prompt-library-slot button";
      await click(buttons, "Add prompt");
      await fill("#prompt-library-slot [name=name]", "Review");
      await fill("#prompt-library-slot textarea", "Check code");
      await click(buttons, "Save");
      await click(buttons, "Disabled");
      await wait(query("#prompt-library-slot [aria-pressed=true]") + "?.innerText.includes('Enabled')");
      await click(buttons, "Edit");
      await fill("#prompt-library-slot textarea", "Check updated code");
      await click(buttons, "Delete");
      expect(await page.evaluate(query("#prompt-library-slot textarea") + ".value")).toBe("Check updated code");
      await click(buttons, "Save");
      await click(buttons, "Insert into draft");
      await wait(query("#prompt") + ".value==='Check updated code' && document.activeElement.id==='prompt'");
      expect(f.requests.length).toBe(0);
      await command("templates");
      await fill("#prompt", "Check updated code");
      await click('[data-panel="prompts"] button', "fix-test");
      expect(await page.evaluate(query("#prompt") + ".value")).toBe("/fix-test Check updated code");
      expect(f.requests.length).toBe(0);
      await click("#account-button");
      await wait("window.intercepted && document.querySelector('#account-body button[aria-label]')");
      await click("#account-body button", "Sign in");
      expect(await page.evaluate("window.requests")).toEqual(["read"]);
      await page.evaluate("window.confirm=()=>true");
      await click("#account-body button", "Sign in");
      await wait(query("#account-body") + ".innerText.includes('QA42-TEST')");
      expect(await page.evaluate(query("#account-body a") + ".rel")).toContain("noreferrer");
      await click("#account-close");
      await wait("window.requests.includes('cancel')");
      expect(await page.evaluate(query("#account-body") + ".textContent")).toBe("");
      expect(await page.evaluate("JSON.stringify([localStorage,sessionStorage])")).not.toContain("QA42-TEST");
      await click("#account-button");
      await click("#account-body button", "Sign in");
      await wait("window.requests.includes('poll')");
      await wait(query("#account-body") + ".textContent.includes('expired')");
      expect(await page.evaluate(query("#account-body") + ".textContent")).not.toContain("QA42-TEST");
      expect(await page.evaluate(query("#account-body a"))).toBeNull();
      await wait("window.requests.filter(x=>x==='cancel').length===2");
      expect(await page.evaluate("window.errors")).toEqual([]);
    } finally { override.mockRestore(); await app.stop(); }
  } finally { await f.close(); }
}, 40_000);
