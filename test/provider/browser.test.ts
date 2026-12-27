import { localGist } from "./gist-fixture.ts";
import { install as installPeer } from "./peer-fixture.ts";
import { expect, spyOn, test } from "bun:test";
import { join, resolve } from "node:path";
import { historyRecoverySupported } from "../../src/cli-history-recovery.ts";
import * as assets from "../../src/web-assets.ts";
import { array, record, type WireObject } from "../../src/protocol.ts";
import { seedOpenedSessions } from "../opened-session-fixture.ts";
import { http } from "./http.ts";
import { loopback } from "./loopback.ts";
import { authorizationFixture } from "./mcp-auth-fixture.ts";
import { staticTheme } from "./packages-fixture.ts";

const chrome = process.env.BUN_CHROME_PATH ?? Bun.which("chromium") ?? Bun.which("google-chrome-stable");
const interactive = test.skipIf(!chrome || typeof Bun.WebView !== "function" || !Bun.which("pi") || process.platform === "win32");
const quote = JSON.stringify;
const build = () => Bun.build({ entrypoints: ["src/web/app.ts"], target: "browser", minify: true });
let bundle: ReturnType<typeof build> | undefined;
const shell = '#provider-panel [data-panel="shell"]';
const panel = "#provider-panel fieldset:not(:disabled)";

async function eventually<T>(description: string, check: () => Promise<T | undefined>): Promise<T> {
  const until = Date.now() + 9_000;
  do {
    const value = await check();
    if (value !== undefined) return value;
    await Bun.sleep(35);
  } while (Date.now() < until);
  throw new Error("Timed out waiting for " + description);
}

function controls(browser: Bun.WebView) {
  const wait = (expr: string) => eventually(expr, async () => await browser.evaluate<boolean>("Boolean(" + expr + ")") ? true : undefined);
  const select = (selector: string) => "document.querySelector(" + quote(selector) + ")";
  const visible = (selector: string) => wait(select(selector) + "?.getClientRects().length");
  const text = (selector: string) => browser.evaluate<string>(select(selector) + "?.innerText || ''");
  async function click(selector: string, label?: string) {
    await visible(selector);
    const query = label ? "Array.from(document.querySelectorAll(" + quote(selector) +
      ")).find(item => item.textContent.trim()===" + quote(label) + ")" : select(selector);
    const location = await eventually(selector + " " + (label ?? ""), async () => {
      const point = await browser.evaluate<{ x: number; y: number } | null>("(() => {" +
        "const target=" + query + "; if (!target || target.matches(':disabled')) return null;" +
        "target.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});" +
        "const r=target.getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2;" +
        "return target.contains(document.elementFromPoint(x,y)) ? {x,y} : null; })()");
      return point ?? undefined;
    });
    await browser.click(location.x, location.y);
  }
  async function expand(key: string) {
    const root = '#provider-panel details[data-panel="' + key + '"]';
    await visible(panel);
    if (!await browser.evaluate(select(root) + "?.open")) await click(root + " > summary");
    await visible(root + " .fold-body");
  }
  async function chooseAll(name: string) {
    const selector = '#provider-panel select[name="' + name + '"]';
    await click(selector);
    await browser.press("End");
    await browser.press("Enter");
    await wait(select(selector) + ".value==='all'");
  }
  async function fits() {
    const dimensions = await browser.evaluate<number[]>("(() => { const view=document.querySelector('#details-scroll');" +
      "return [document.documentElement.scrollWidth-innerWidth, view.scrollWidth-view.clientWidth]; })()");
    expect(dimensions).toEqual([0, 0]);
  }
  return { select, wait, visible, text, click, expand, chooseAll, fits };
}

for (const [width, height, enabled, language, theme] of [
  [1440, 900, true, "en", "light"], [390, 800, true, "zh", "dark"], [320, 690, false, "zh", "light"],
] as const) {
  interactive("Chromium + real Pi at " + width + "px exercises providers, tool controls, local shell and HTML export", async () => {
    const thirdModel = width === 1440;
    const f = await loopback(undefined, { thirdModel });
    const app = await http(f, enabled ? { ANOTHER_PI_WEB_ALLOW_SHELL: "1" } : {})
      .catch(async error => { await f.close(); throw error; });
    const { api, url } = app;
    const asset = assets.webAsset;
    const override = spyOn(assets, "webAsset");
    try {
      // Serve a fresh build even in a clean checkout with no dist/. All network
      // requests, storage, SSE, auth checks, and Pi RPC go through startApp.
      const source = (await (bundle ??= build())).outputs[0];
      if (!source) throw new Error("Unable to build the Pi workbench");
      const file = join(f.root, "app.js");
      await Bun.write(file, source);
      override.mockImplementation(path => path === "/app.js" ? Bun.file(file) : asset(path));
      const id = String(record((await api("sessions", { cwd: f.cwd, name: "Pi test" })).session).id);
      const path = "sessions/" + id;
      await api(path + "/actions", { action: "prompt", message: "Browser fixture" });
      await eventually("first model response", async () => {
        const reply = await api(path);
        if (!record(reply.state).isStreaming && array(reply.messages).length >= 2) return true;
      });
      const settings = async (key: string, predicate: (value: WireObject) => boolean) => eventually(key, async () => {
        const read = await api(path + "/provider");
        return predicate(read) ? read : undefined;
      });

      await using browser = new Bun.WebView({ backend: { type: "chrome", path: chrome ?? undefined, url: false }, width, height });
      await seedOpenedSessions(browser, url, [id]);
      await browser.cdp("Emulation.setDeviceMetricsOverride", { width, height, mobile: width < 760, deviceScaleFactor: 1 });
      await browser.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      await browser.cdp("Page.enable");
      const oldPins = width === 320 ? quote([["loopback", "retired"]]) : width === 390 ? "{bad-json" : "[]";
      await browser.cdp("Page.addScriptToEvaluateOnNewDocument", { source:
        "window.failures=[]; window.addEventListener('error', e => failures.push(e.message));" +
        "window.addEventListener('unhandledrejection',e=>failures.push(e.reason?.message));" +
        "localStorage.setItem('another-pi-web-theme'," + quote(theme) + ");" +
        "localStorage.setItem('another-pi-web-pinned-models-v1'," + quote(oldPins) + ");" +
        "localStorage.setItem('another-pi-web-language'," + quote(language) + ");" });
      const confirmations: string[] = [];
      const commands = ["echo pi-native-ok", "echo pi-native-active; sleep 12"];
      let allowSummary = false;
      browser.addEventListener("Page.javascriptDialogOpening", event => {
        const { data } = event as unknown as MessageEvent<{ type: string; message: string }>;
        const prompt = data.message;
        const accept = data.type === "confirm" && ((prompt.includes(f.cwd) &&
          prompt.endsWith(commands[confirmations.length] ?? "\u0000")) || (allowSummary && prompt.includes("Charges may apply")));
        allowSummary = false;
        confirmations.push(prompt);
        void browser.cdp("Page.handleJavaScriptDialog", { accept });
      });
      const ui = controls(browser);
      try {
        await browser.navigate(url.href);
        if (width < 760) await ui.click("#open-navigation");
        await ui.click('.session-link[data-session="' + id + '"]');
        await ui.visible("#messages article");
        if (width < 760) await ui.click("#details-button");
        await ui.click("#runtime-open-profile");
        const search = '#runtime-profile input[type="search"]';
        await ui.visible(search);
        expect(await ui.text("#runtime-profile")).toContain("models.json");
        expect(await ui.text("#runtime-profile")).toContain(thirdModel ? "3 / 3" : "2 / 2");
        expect(await ui.text("#runtime-profile")).not.toContain("local-only");
        await ui.fits();
        const pinned = (model: string) => '#runtime-profile [data-pin-model="loopback/' + model + '"]';
        const selected = async (model: string) => {
          await ui.wait(ui.select("#runtime-profile [data-current-model]") + "?.textContent.includes(" + quote("loopback/" + model) + ")");
          expect(record(record((await api(path)).state).model).id).toBe(model);
        };
        await selected("reasoner");
        if (width === 320) {
          expect(await ui.text("#runtime-profile")).toContain("暂不可用 1 个");
          await ui.wait(ui.select("#runtime-profile [data-cycle=next]") + ".disabled");
          await ui.click("#runtime-profile [data-cycle=clear]");
        }
        await ui.wait("!" + ui.select("#runtime-profile [data-cycle=next]") + ".disabled");
        await ui.click(pinned("reasoner"));
        await ui.wait(ui.select("#runtime-profile [data-cycle=next]") + ".disabled");
        // A third model and a non-alphabetical pin order distinguish both
        // directions from one another and from Pi's original model order.
        if (thirdModel) await ui.click(pinned("third"));
        await ui.click(search);
        await browser.type("simple");
        await ui.wait("document.querySelectorAll('#runtime-profile .profile-rows details').length===1");
        await ui.click(pinned("simple"));
        await ui.click('#runtime-profile button[title="simple"]');
        await selected("simple");
        await ui.click("#runtime-profile [data-cycle=previous]");
        await selected(thirdModel ? "third" : "reasoner");
        await ui.click("#runtime-profile [data-cycle=next]");
        await selected("simple");
        if (thirdModel) {
          // Another tab can switch this session while the profile is being searched.
          await ui.click(search);
          await api(path + "/actions", { action: "model", provider: "loopback", modelId: "reasoner" });
          await selected("reasoner");
          expect(await browser.evaluate(ui.select(search) + ".value")).toBe("simple");
          await ui.click("#runtime-profile [data-cycle=previous]");
          await selected("simple");
        }
        await ui.click("#runtime-open-overview");
        await ui.click("#runtime-open-profile");
        await ui.wait(ui.select(pinned("simple")) + "?.checked && " + ui.select(pinned("reasoner")) + "?.checked");
        if (thirdModel) {
          await ui.wait(ui.select(pinned("third")) + "?.checked");
          await ui.click(pinned("third"));
        }
        await ui.click(pinned("simple"));
        await ui.click("#runtime-profile [data-cycle=previous]");
        await selected("reasoner");
        await ui.click("#runtime-profile [data-cycle=clear]");
        await ui.click("#runtime-profile [data-cycle=next]");
        await selected("simple");
        expect(f.requests).toHaveLength(1);
        await ui.fits();
        await ui.click("#runtime-open-native");
        await ui.expand("queue");
        await ui.chooseAll("steeringMode");
        await ui.chooseAll("followUpMode");
        await ui.click('#provider-panel [data-panel="queue"] form button');
        await settings("saved delivery modes", value => value.steeringMode === "all" && value.followUpMode === "all");
        await ui.expand("tools");
        await ui.expand("mcp");
        expect(await ui.text('[data-panel="mcp"]')).toContain(language === "zh" ? "Pi 暂未报告" : "Pi has not reported");
        await ui.fits();
        await ui.click('#provider-panel [data-panel="tools"] input[type="checkbox"]:not([name])');
        await ui.click('#provider-panel input[name="activeTools"][value="ls"]');
        await ui.click('#provider-panel [data-panel="tools"] form button');
        await settings("saved tool permissions", value => value.askBeforeTools === true &&
          array(value.tools).some(tool => record(tool).name === "ls" && record(tool).active === true));
        await ui.visible(panel);
        await ui.fits();
        if (enabled) {
          await ui.expand("shell");
          const input = shell + " textarea";
          for (const command of commands) {
            await ui.click(input);
            await browser.type(command);
            await ui.click(shell + " form button");
            await settings("command started", value => record(record(value.shell).current).command === command);
            if (command === commands[0]) {
              await ui.wait(ui.select(shell) + "?.querySelectorAll('pre').length>=2");
              expect(await ui.text(shell)).toContain("pi-native-ok");
            } else {
              await ui.click(shell + " button.button--danger");
              await settings("shell cancellation", value => record(record(value.shell).current).cancelled === true);
              await ui.visible(input);
            }
          }
          expect(confirmations).toHaveLength(2);
        } else {
          expect(await browser.evaluate(ui.select(shell) + "===null")).toBe(true);
          expect(confirmations).toHaveLength(0);
        }
        await ui.expand("journal");
        await ui.click('#provider-panel [data-panel="journal"] button', language === "en" ? "Export HTML" : "导出 HTML");
        const link = '#provider-panel a[download="session.html"]';
        await ui.visible(link);
        const download = await browser.evaluate<string>(ui.select(link) + ".href");
        const html = await fetch(download);
        expect(html.status).toBe(200);
        const encoded = /<script id="session-data" type="application\/json">\s*([^<]+)<\/script>/u.exec(await html.text())?.[1];
        expect(Boolean(encoded)).toBe(true);
        const exported = Buffer.from(encoded!, "base64").toString("utf8");
        expect(exported.includes("Browser fixture")).toBe(true);
        expect(exported.includes("你好，Pi!")).toBe(true);
        await ui.fits();
        await ui.click("#runtime-open-overview");
        // The refreshed model details push the tree down. Wait for them before targeting its summary.
        await ui.wait(ui.select("#runtime-metrics") + "?.innerText.includes('loopback · simple')");
        await ui.click("#runtime-tree summary");
        await ui.visible("#runtime-tree details[open]");
        const tree = await api(path + "/tree");
        const user = array(tree.nodes).map(record).find(node => node.role === "user");
        expect(typeof user?.id).toBe("string");
        const mark = '[data-tree-mark="' + String(user?.id) + '"]';
        await ui.click("#runtime-tree .tree:not([hidden]) " + mark);
        await ui.click("#runtime-tree form input");
        await browser.type("Release <review>");
        await ui.click("#runtime-tree form button[type=submit]");
        await ui.wait(ui.select("#runtime-tree .tree:not([hidden])") + "?.textContent.includes('Release <review>')");
        expect((await api(path + "/tree")).bookmarks).toEqual([{ id: user?.id, label: "Release <review>" }]);
        await ui.click("#runtime-tree [data-tree-filter]");
        await browser.press("ArrowDown");
        await browser.press("Enter");
        await ui.visible("#runtime-tree [data-tree-bookmarks] button");
        expect(await browser.evaluate(ui.select("#runtime-tree review") + "===null")).toBe(true);
        await ui.click("#runtime-tree input[type=search]");
        await browser.type("missing");
        await ui.wait(ui.select("#runtime-tree [data-tree-bookmarks] li") + "?.hidden");
        await browser.evaluate(ui.select("#runtime-tree input[type=search]") + ".select()");
        await browser.press("Backspace");
        await ui.click("#runtime-tree [data-tree-summary]");
        await ui.click("#runtime-tree textarea");
        await browser.type("No model request without confirmation");
        const beforeSwitch = confirmations.length;
        await ui.click("#runtime-tree [data-tree-bookmarks] li > button:first-child");
        await eventually("summary cost confirmation", async () => confirmations.length > beforeSwitch ? true : undefined);
        expect(confirmations.at(-1)).toMatch(/Charges may apply|可能产生费用/u);
        await ui.wait("!" + ui.select("#runtime-tree [data-tree-summary]") + ".checked");
        await ui.click("#runtime-tree [data-tree-bookmarks] " + mark);
        await ui.click("#runtime-tree form button.button--danger");
        await ui.wait(ui.select("#runtime-tree [data-tree-bookmarks]") + "?.childElementCount===0");
        expect((await api(path + "/tree")).bookmarks).toBeUndefined();
        await ui.fits();
        expect(f.requests).toHaveLength(1);
        if (width === 1440) {
          await ui.click("#runtime-tree [data-tree-filter]");
          await browser.press("Home");
          await browser.press("Enter");
          await ui.click("#runtime-tree [data-tree-summary]");
          await ui.click("#runtime-tree textarea");
          await browser.type("Preserve the build options");
          allowSummary = true;
          await ui.click("#runtime-tree .tree:not([hidden]) li:has(> " + mark + ") > button:first-child");
          await eventually("accepted branch summary", async () => {
            if (f.requests.length < 2) return;
            if (array((await api(path + "/tree")).nodes).map(record).some(node => node.type === "branch_summary")) return true;
          });
          expect(f.requests).toHaveLength(2);
          const message = JSON.stringify(f.requests[1]?.messages);
          expect(message).toContain("Preserve the build options");
          expect(message).not.toContain("No model request without confirmation");
        }
        expect(await browser.evaluate("window.failures")).toEqual([]);
      } catch (error) {
        const details = await browser.evaluate("({failures:window.failures, text:document.body.innerText.slice(-620)})");
        throw new Error(String(error) + " " + JSON.stringify(details), { cause: error });
      }
    } finally { override.mockRestore(); await app.stop(); await f.close(); }
  }, 60_000);
}

interactive("Pi /queue opens the live preview and Stop returns unsent texts without overwriting the draft", async () => {
  const f = await loopback();
  const app = await http(f).catch(async error => { await f.close(); throw error; });
  const paused = Promise.withResolvers<string>();
  const asset = assets.webAsset;
  const override = spyOn(assets, "webAsset");
  try {
    const file = join(f.root, "app.js");
    await Bun.write(file, (await (bundle ??= build())).outputs[0]!);
    override.mockImplementation(path => path === "/app.js" ? Bun.file(file) : asset(path));
    const start = async (name: string) => String(record((await app.api("sessions", { cwd: f.cwd, name })).session).id);
    const first = await start("Queue test");
    const other = await start("Unrelated");
    const path = "sessions/" + first + "/actions";
    f.replies.push(paused.promise);
    const request = f.next("request");
    await app.api(path, { action: "prompt", message: "Wait here" });
    await request;
    for (const mode of ["steer", "follow_up"]) await app.api(path, { action: "prompt", mode, message: "unsent " + mode });
    await using browser = new Bun.WebView({ backend: { type: "chrome", path: chrome!, url: false }, width: 375, height: 790 });
    await seedOpenedSessions(browser, app.url, [first, other]);
    await browser.cdp("Emulation.setDeviceMetricsOverride", { width: 375, height: 790, mobile: true, deviceScaleFactor: 1 });
    await browser.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await browser.navigate(app.url.href);
    const ui = controls(browser);
    const select = async (id: string) => {
      await ui.click("#open-navigation");
      await ui.click('.session-link[data-session="' + id + '"]');
      await ui.visible("#prompt");
    };
    await select(first);
    await ui.visible("#stop:not(:disabled)");
    await ui.click("#prompt");
    await browser.type("/queue");
    await ui.wait("document.querySelector('#prompt').value==='/queue'");
    await ui.click("#send-command");
    await ui.visible("#details-dialog[open]");
    await ui.wait("document.querySelector('details[data-overview-disclosure=queue][open]')?.innerText.includes('unsent follow_up')").catch(async error => {
      const state = await browser.evaluate("document.querySelector('#runtime-metrics').innerText.slice(-500)");
      throw new Error(JSON.stringify({ state, queue: await app.api("sessions/" + first + "/queue") }), { cause: error });
    });
    await ui.click("#details-dialog [data-close]");
    await ui.click("#prompt");
    await browser.type("keep draft");
    await ui.click("#stop");
    await ui.visible("#returned-inputs");
    expect(await browser.evaluate("document.querySelector('#prompt').value")).toBe("keep draft");
    await select(other);
    expect(await browser.evaluate("document.querySelector('#returned-inputs').hidden")).toBe(true);
    await select(first);
    await ui.click("#returned-inputs");
    expect(await browser.evaluate("Array.from(document.querySelectorAll('#returned-list textarea'), t => t.value)"))
      .toEqual(["unsent steer", "unsent follow_up"]);
    expect(await browser.evaluate("document.querySelector('#returned-dialog').scrollWidth <= document.querySelector('#returned-dialog').clientWidth")).toBe(true);
    await ui.click("#returned-list button");
    await ui.click("#returned-list button");
    await ui.wait("document.querySelector('#returned-inputs').hidden");
    expect(await browser.evaluate("document.querySelector('#prompt').value")).toBe("keep draft\n\nunsent steer\n\nunsent follow_up");
    expect(f.requests).toHaveLength(1);
  } finally {
    paused.resolve("Done");
    override.mockRestore();
    await app.stop();
    await f.close();
  }
}, 35_000);

interactive("Pi /scoped-models at 320px imports the real session order and saves only after confirmation", async () => {
  const f = await loopback(undefined, { thirdModel: true });
  const app = await http(f).catch(async error => { await f.close(); throw error; });
  const asset = assets.webAsset;
  const override = spyOn(assets, "webAsset");
  try {
    const script = join(f.root, "app.js");
    await Bun.write(script, (await (bundle ??= build())).outputs[0]!);
    override.mockImplementation(path => path === "/app.js" ? Bun.file(script) : asset(path));
    const file = join(f.profile, "settings.json");
    const initial = ["loopback/rea*:high", "loopback/simple"];
    await Bun.write(file, JSON.stringify({ ...await Bun.file(file).json(), enabledModels: initial }));
    const id = String(record((await app.api("sessions", { cwd: f.cwd, name: "Pi scope" })).session).id);
    await using browser = new Bun.WebView({ backend: { type: "chrome", path: chrome!, url: false }, width: 320, height: 740 });
    await seedOpenedSessions(browser, app.url, [id]);
    await browser.cdp("Emulation.setDeviceMetricsOverride", { width: 320, height: 740, mobile: true, deviceScaleFactor: 1 });
    await browser.cdp("Page.enable");
    await browser.cdp("Page.addScriptToEvaluateOnNewDocument", { source:
      "localStorage.setItem('another-pi-web-theme','dark');localStorage.setItem('another-pi-web-language','zh')" });
    const confirmations: string[] = [];
    browser.addEventListener("Page.javascriptDialogOpening", event => {
      const { data } = event as unknown as MessageEvent<{ type: string; message: string }>;
      confirmations.push(data.message);
      void browser.cdp("Page.handleJavaScriptDialog", { accept: data.type === "confirm" && confirmations.length !== 2 });
    });
    await browser.navigate(app.url.href);
    const ui = controls(browser);
    await ui.click("#open-navigation");
    await ui.click('.session-link[data-session="' + id + '"]');
    await ui.click("#prompt");
    await browser.type("/scoped-models");
    await ui.click("#send-command");
    const scope = '#runtime-profile details[data-panel="scoped-models"][open]';
    await ui.visible(scope + " fieldset:not(:disabled)");
    expect(await ui.text(scope + " ol")).toContain("loopback/reasoner · high");
    expect(await ui.text(scope + " fieldset")).toContain("loopback/rea*:high");
    await ui.fits();
    await ui.click(scope + " [data-scope=pin]");
    await ui.wait(ui.select('[data-pin-model="loopback/simple"]') + "?.checked");
    await ui.click('[data-pin-model="loopback/reasoner"]');
    await ui.click('[data-pin-model="loopback/third"]');
    await ui.click(scope + " [data-scope=append]");
    await ui.click(scope + ' [aria-label="上移 loopback/third"]');
    await ui.click(scope + ' [aria-label="移除 loopback/simple"]');
    await ui.click(scope + " [data-scope=save]");
    await eventually("confirmation canceled", async () => confirmations.length === 2 ? true : undefined);
    expect((await Bun.file(file).json()).enabledModels).toEqual(initial);
    await ui.click(scope + " [data-scope=save]");
    await ui.wait(ui.select(scope + " [role=status]") + "?.textContent.includes('已保存')");
    expect((await Bun.file(file).json()).enabledModels).toEqual([initial[0], "loopback/third"]);
    expect(await ui.text(scope + " ol")).toContain("loopback/simple");
    expect(confirmations[2]).toContain("loopback/third");
    await ui.fits();
    expect(f.requests).toHaveLength(0);
  } finally { override.mockRestore(); await app.stop(); await f.close(); }
}, 35_000);

interactive("Pi /import at 320px checks the journal, downloads real JSONL, previews and confirms a separate copy", async () => {
  const f = await loopback();
  const app = await http(f).catch(async error => { await f.close(); throw error; });
  const asset = assets.webAsset;
  const override = spyOn(assets, "webAsset");
  try {
    const script = join(f.root, "app.js");
    await Bun.write(script, (await (bundle ??= build())).outputs[0]!);
    override.mockImplementation(path => path === "/app.js" ? Bun.file(script) : asset(path));
    const id = String(record((await app.api("sessions", { cwd: f.cwd, name: "Pi JSONL" })).session).id);
    const history = async () => array((await app.api("cli-history?cwd=" + encodeURIComponent(f.cwd))).sessions);
    await using browser = new Bun.WebView({ backend: { type: "chrome", path: chrome!, url: false }, width: 320, height: 740 });
    await seedOpenedSessions(browser, app.url, [id]);
    await browser.cdp("Emulation.setDeviceMetricsOverride", { width: 320, height: 740, mobile: true, deviceScaleFactor: 1 });
    await browser.cdp("Page.enable");
    await browser.cdp("Page.setDownloadBehavior", { behavior: "allow", downloadPath: f.root });
    await browser.cdp("Page.addScriptToEvaluateOnNewDocument", { source:
      "localStorage.setItem('another-pi-web-theme','dark');localStorage.setItem('another-pi-web-language','zh')" });
    const confirmations: string[] = [];
    browser.addEventListener("Page.javascriptDialogOpening", event => {
      const { data } = event as unknown as MessageEvent<{ type: string; message: string }>;
      confirmations.push(data.message);
      void browser.cdp("Page.handleJavaScriptDialog", { accept: data.type === "confirm" && confirmations.length % 2 === 0 });
    });
    await browser.navigate(app.url.href);
    const ui = controls(browser);
    await ui.click("#open-navigation");
    await ui.click('.session-link[data-session="' + id + '"]');
    await ui.click("#prompt");
    await browser.type("/import");
    await ui.click("#send-command");
    const root = '#provider-panel details[data-panel="journal"][open]';
    const click = (label: string) => ui.click(root + " button", label);
    const status = (part: string) => ui.wait(ui.select(root + " [role=status]") + "?.textContent.includes(" + quote(part) + ")");
    await ui.visible(root + " fieldset:not(:disabled)");
    await ui.fits();
    await click("检查当前日志");
    await status("磁盘记录和 Pi 会话树一致");
    const file = join(f.root, "pi-session-all.jsonl");
    await click("完整树 JSONL");
    await eventually("cancel download", async () => confirmations.length === 1 ? true : undefined);
    expect(confirmations[0]).toContain("密钥");
    expect(await Bun.file(file).exists()).toBe(false);
    await click("完整树 JSONL");
    await status("已请求下载");
    const data = await eventually("downloaded JSONL", async () => {
      const text = await Bun.file(file).text().catch(() => "");
      return text.endsWith("\n") && text.includes("Pi JSONL") ? text : undefined;
    });
    expect(JSON.parse(data.split("\n")[0])).toMatchObject({ version: 3, cwd: f.cwd });
    if (!historyRecoverySupported()) {
      expect(await ui.text(root)).toContain("安全导入需要");
      return;
    }
    await browser.evaluate("(() => {const file=" + ui.select(root + " input[type=file]") + "; const transfer=new DataTransfer();" +
      "transfer.items.add(new File([" + quote(data) + "],'snapshot.jsonl'));file.files=transfer.files;" +
      "file.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await click("预检文件");
    await status("尚未写入");
    expect(await ui.text(root)).toContain("Pi JSONL");
    await ui.fits();
    await click("确认导入副本");
    await eventually("cancel import", async () => confirmations.length === 3 ? true : undefined);
    expect(confirmations[2]).toContain(f.cwd);
    expect(confirmations[2]).toContain("只读模式");
    expect(await history()).toHaveLength(1);
    await click("确认导入副本");
    await status("已创建副本");
    expect(await history()).toHaveLength(2);
    expect(f.requests).toHaveLength(0);
    await ui.fits();
  } finally { override.mockRestore(); await app.stop(); await f.close(); }
}, 35_000);

interactive("Pi MCP sign-in at 320px requires the local authorization link, explicit save and confirmed local logout", async () => {
  const f = await loopback();
  const app = await http(f).catch(async error => { await f.close(); throw error; });
  const auth = authorizationFixture();
  const asset = assets.webAsset;
  const override = spyOn(assets, "webAsset");
  try {
    const script = join(f.root, "app.js");
    await Bun.write(script, (await (bundle ??= build())).outputs[0]!);
    override.mockImplementation(path => path === "/app.js" ? Bun.file(script) : asset(path));
    await Bun.write(join(f.profile, "mcp.json"), JSON.stringify({ mcpServers: { auth: { url: auth.url } } }));
    const id = String(record((await app.api("sessions", { cwd: f.cwd, name: "MCP OAuth" })).session).id);
    const file = join(f.profile, "mcp-auth.json");
    const stored = async () => await Bun.file(file).exists() ? await Bun.file(file).json() : {};
    await using browser = new Bun.WebView({ backend: { type: "chrome", path: chrome!, url: false }, width: 320, height: 740 });
    await seedOpenedSessions(browser, app.url, [id]);
    await browser.cdp("Emulation.setDeviceMetricsOverride", { width: 320, height: 740, mobile: true, deviceScaleFactor: 1 });
    await browser.cdp("Page.enable");
    await browser.cdp("Page.addScriptToEvaluateOnNewDocument", { source:
      "localStorage.setItem('another-pi-web-theme','light');localStorage.setItem('another-pi-web-language','en')" });
    const confirmations: string[] = [];
    browser.addEventListener("Page.javascriptDialogOpening", event => {
      const { data } = event as unknown as MessageEvent<{ type: string; message: string }>;
      confirmations.push(data.message);
      void browser.cdp("Page.handleJavaScriptDialog", { accept: data.type === "confirm" && [2, 4, 6].includes(confirmations.length) });
    });
    await browser.navigate(app.url.href);
    const ui = controls(browser);
    await ui.click("#open-navigation");
    await ui.click('.session-link[data-session="' + id + '"]');
    await ui.click("#prompt");
    await browser.type("/mcp");
    await ui.click("#send-command");
    const root = '#provider-panel [data-panel="mcp"][open]';
    const entry = root + ' [data-mcp-server="auth"] button';
    const area = root + " [data-mcp-auth]";
    const button = area + " button";
    await ui.click(entry, "Sign in or out");
    await ui.click(button, "Start sign-in");
    await eventually("sign-in declined", async () => confirmations.length === 1 ? true : undefined);
    expect(confirmations[0]).toContain(auth.origin);
    expect(auth.requests).not.toContain("POST /register");
    await ui.click(button, "Start sign-in");
    await ui.visible(area + " a");
    expect(auth.requests).not.toContain("GET /authorize");
    const link = await browser.evaluate<string>(ui.select(area + " a") + ".href");
    expect(new URL(link).origin).toBe(auth.origin);
    expect(new URL(link).pathname).toBe("/authorize");
    expect(await browser.evaluate(ui.select(area + " a") + ".rel")).toContain("noreferrer");
    await ui.fits();
    // Follow only this verified local fixture link. The callback belongs to Pi.
    expect((await fetch(link)).status).toBe(200);
    await ui.click(button, "Save sign-in");
    await eventually("saving declined", async () => confirmations.length === 3 ? true : undefined);
    expect(await stored()).toEqual({});
    await ui.click(button, "Save sign-in");
    await ui.wait(ui.select(area) + "?.textContent.includes('Credentials saved locally')");
    expect(Object.keys(await stored())).toHaveLength(1);
    await ui.click(button, "Close");
    await ui.click(entry, "Sign in or out");
    await ui.click(button, "Sign out of this server");
    await eventually("logout declined", async () => confirmations.length === 5 ? true : undefined);
    expect(Object.keys(await stored())).toHaveLength(1);
    await ui.click(button, "Sign out of this server");
    await ui.wait(ui.select(area) + "?.textContent.includes('Local credentials removed')");
    expect(await stored()).toEqual({});
    expect(await ui.text(root)).not.toContain("loopback-only");
    expect(confirmations.some(text => text.includes("loopback-only"))).toBe(false);
    expect(f.requests).toHaveLength(0);
    await ui.fits();
  } finally { override.mockRestore(); await app.stop(); auth.stop(); await f.close(); }
}, 35_000);

interactive("Pi /mcp at 320px keeps connection and profile separate, confirms reconnect and preserves secrets", async () => {
  const f = await loopback();
  const app = await http(f).catch(async error => { await f.close(); throw error; });
  const asset = assets.webAsset;
  const override = spyOn(assets, "webAsset");
  try {
    const script = join(f.root, "app.js");
    await Bun.write(script, (await (bundle ??= build())).outputs[0]!);
    override.mockImplementation(path => path === "/app.js" ? Bun.file(script) : asset(path));
    const path = join(f.profile, "mcp.json");
    const name = "test-local";
    const hidden = "never-show-this-fixture";
    const local = { command: process.execPath, args: [resolve("test/provider/mcp-fixture.ts")],
      toolExposure: { "admin_*": "hidden" }, env: { FIXTURE: hidden } };
    const before = { mcpServers: { [name]: local } };
    await Bun.write(path, JSON.stringify(before));
    const id = String(record((await app.api("sessions", { cwd: f.cwd, name: "Pi MCP" })).session).id);
    await using browser = new Bun.WebView({ backend: { type: "chrome", path: chrome!, url: false }, width: 320, height: 740 });
    await seedOpenedSessions(browser, app.url, [id]);
    await browser.cdp("Emulation.setDeviceMetricsOverride", { width: 320, height: 740, mobile: true, deviceScaleFactor: 1 });
    await browser.cdp("Page.enable");
    await browser.cdp("Page.addScriptToEvaluateOnNewDocument", { source:
      "localStorage.setItem('another-pi-web-theme','dark');localStorage.setItem('another-pi-web-language','zh')" });
    const confirmations: string[] = [];
    browser.addEventListener("Page.javascriptDialogOpening", event => {
      const { data } = event as unknown as MessageEvent<{ type: string; message: string }>;
      confirmations.push(data.message);
      void browser.cdp("Page.handleJavaScriptDialog", { accept: data.type === "confirm" && confirmations.length > 1 });
    });
    await browser.navigate(app.url.href);
    const ui = controls(browser);
    await ui.click("#open-navigation");
    await ui.click('.session-link[data-session="' + id + '"]');
    await ui.click("#prompt");
    await browser.type("/mcp");
    await ui.click("#send-command");
    const root = '#provider-panel [data-panel="mcp"][open]';
    const server = root + ' [data-mcp-server="test-local"]';
    const select = server + " select";
    await ui.visible(select);
    expect(await ui.text(root)).toContain(name + " · 已连接 · 1 个工具");
    expect(await ui.text(root)).not.toContain(hidden);
    expect(await ui.text(root)).toContain("规则数 1");
    await ui.fits();
    await ui.click(server + " button", "停用");
    await eventually("server toggle declined", async () => confirmations.length === 1 ? true : undefined);
    expect(await Bun.file(path).json()).toEqual(before);
    await ui.click(server + " button", "重连");
    await ui.wait(ui.select(root + " [role=status]") + "?.textContent.includes('已确认连接')");
    expect(confirmations[1]).toContain(name);
    await ui.click(select);
    await browser.press("End");
    await browser.press("Enter");
    await ui.wait(ui.select(root + " [role=status]") + "?.textContent.includes('已保存')");
    expect(confirmations[2]).toContain("隐藏");
    expect(await Bun.file(path).json()).toEqual({ mcpServers: { [name]: { ...local, exposure: "hidden" } } });
    expect(await ui.text(root)).toContain("暂不可重连");
    expect(await ui.text(server)).not.toContain("重连");
    expect(await ui.text(root)).not.toContain(hidden);
    await ui.click(server + " button", "停用");
    await ui.wait(ui.select(server + " button") + "?.textContent==='启用'");
    expect((await Bun.file(path).json()).mcpServers[name]).toEqual({ ...local, exposure: "hidden", enabled: false });
    expect(f.requests).toHaveLength(0);
    await ui.fits();
  } finally { override.mockRestore(); await app.stop(); await f.close(); }
}, 35_000);

for (const width of [320, 1440]) interactive("Pi browser palette previews, rechecks and resets from /theme at " + width + "px", async () => {
  const f = await loopback();
  const app = await http(f).catch(async error => { await f.close(); throw error; });
  const asset = assets.webAsset;
  const override = spyOn(assets, "webAsset");
  try {
    const script = join(f.root, "app.js");
    await Bun.write(script, (await (bundle ??= build())).outputs[0]!);
    override.mockImplementation(path => path === "/app.js" ? Bun.file(script) : asset(path));
    const id = String(record((await app.api("sessions", { cwd: f.cwd, name: "Pi palettes" })).session).id);
    const settings = Bun.file(join(f.profile, "settings.json"));
    const original = await settings.text();
    const path = join(f.profile, "themes/sky.json");
    await Bun.write(path, staticTheme());
    await Bun.write(join(f.profile, "themes/unsafe.json"), staticTheme("url(https://invalid.test)"));
    await using browser = new Bun.WebView({ backend: { type: "chrome", path: chrome!, url: false }, width, height: 760 });
    await seedOpenedSessions(browser, app.url, [id]);
    await browser.cdp("Emulation.setDeviceMetricsOverride", { width, height: 760, mobile: width < 760, deviceScaleFactor: 1 });
    await browser.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await browser.cdp("Page.enable");
    await browser.cdp("Page.addScriptToEvaluateOnNewDocument", { source:
      "localStorage.setItem('another-pi-web-theme','light');localStorage.setItem('another-pi-web-language'," +
      quote(width === 320 ? "zh-CN" : "en") + ");" });
    await browser.navigate(app.url.href);
    const ui = controls(browser);
    if (width < 760) await ui.click("#open-navigation");
    await ui.click('.session-link[data-session="' + id + '"]');
    await ui.click("#prompt");
    await browser.type("/theme");
    await ui.click("#send-command");
    await ui.click("#pi-palette-browse");
    const panel = '#provider-panel [data-panel="packages"][open]';
    const preview = panel + ' button[data-package-palette="themes/sky.json"]';
    const apply = panel + " [data-apply-palette]";
    const key = "localStorage.getItem('another-pi-web-pi-palette')";
    const active = "document.documentElement.dataset.palette==='pi'";
    await ui.visible(preview);
    expect(await browser.evaluate(ui.select(panel + ' [name="package-kind"]') + ".value")).toBe("themes");
    await ui.click(panel + ' button[data-package-palette="themes/unsafe.json"]');
    await ui.wait(ui.select(panel) + ".innerText.includes(" + quote(width === 320 ? "无法转换" : "Cannot convert") + ")");
    expect(await browser.evaluate(key)).toBeNull();
    await ui.click(preview);
    await ui.visible(apply);
    expect(await browser.evaluate(active)).toBe(false);
    expect(await ui.text(panel)).not.toMatch(/PRIVATE|NEVER_FETCH|url\(/u);
    const samples = await browser.evaluate<string[]>("Array.from(document.querySelectorAll('.pi-palette-preview code'), node => node.textContent)");
    expect(samples).toHaveLength(2);
    expect(samples[0]).not.toBe(samples[1]);
    await ui.fits();
    if (width === 320) {
      await Bun.write(path, staticTheme("#f80"));
      await ui.click(apply);
      await ui.wait(ui.select(panel) + ".innerText.includes('无法核对主题')");
      expect(await browser.evaluate(active)).toBe(false);
      await ui.click(panel + " button", "刷新包清单");
      await ui.click(preview);
    }
    await ui.click(apply);
    await ui.wait(active);
    expect(await browser.evaluate("JSON.parse(" + key + ")")).toEqual({
      accent: width === 320 ? "#ff8800" : "#00aaff", wash: "#00afff", base: "#334455",
    });
    await ui.fits();
    await ui.click("#details-dialog [data-close]");
    await ui.click("#preferences-button");
    await ui.click("#theme");
    await browser.press("End");
    await browser.press("Enter");
    await ui.wait("document.documentElement.dataset.theme==='dark' && " + active);
    await ui.visible("#pi-palette-reset");
    expect(await browser.evaluate("document.documentElement.scrollWidth-innerWidth")).toBe(0);
    if (width === 320) {
      await browser.navigate(app.url.href);
      await ui.wait(active);
      await ui.click("#preferences-button");
      await ui.click("#pi-palette-reset");
    } else {
      await ui.click("#palette");
      await browser.press("End");
      await browser.press("Enter");
    }
    await ui.wait("!(" + active + ")");
    expect(await browser.evaluate(key)).toBeNull();
    expect(await settings.text()).toBe(original);
    expect(f.requests).toHaveLength(0);
  } finally { override.mockRestore(); await app.stop(); await f.close(); }
}, 35_000);

interactive("Pi /packages and /trust at 320px show local resources, respect cancellation and preserve siblings", async () => {
  const f = await loopback();
  const app = await http(f).catch(async error => { await f.close(); throw error; });
  const asset = assets.webAsset;
  const override = spyOn(assets, "webAsset");
  try {
    const script = join(f.root, "app.js");
    await Bun.write(script, (await (bundle ??= build())).outputs[0]!);
    override.mockImplementation(path => path === "/app.js" ? Bun.file(script) : asset(path));
    const id = String(record((await app.api("sessions", { cwd: f.cwd, name: "Pi packages" })).session).id);
    const settings = join(f.profile, "settings.json");
    const initial = { ...await Bun.file(settings).json(), packages: [{ source: "./pi.example", prompts: [] }] };
    await Bun.write(settings, JSON.stringify(initial));
    await Bun.write(join(f.profile, "pi.example/package.json"), '{"version":"4.5.6"}');
    await Bun.write(join(f.profile, "pi.example/prompts/review.md"), "A");
    await Bun.write(join(f.profile, "pi.example/prompts/next.md"), "B");
    await Bun.write(join(f.profile, "packages/review-kit/package.json"), '{"version":"1.0.0"}');
    await Bun.write(join(f.profile, "packages/review-kit/prompts/example.md"), "Offline example");
    await using browser = new Bun.WebView({ backend: { type: "chrome", path: chrome!, url: false }, width: 320, height: 740 });
    await seedOpenedSessions(browser, app.url, [id]);
    await browser.cdp("Emulation.setDeviceMetricsOverride", { width: 320, height: 740, mobile: true, deviceScaleFactor: 1 });
    await browser.cdp("Page.enable");
    await browser.cdp("Page.addScriptToEvaluateOnNewDocument", { source:
      "localStorage.setItem('another-pi-web-theme','light');localStorage.setItem('another-pi-web-language','zh')" });
    const confirmations: string[] = [];
    browser.addEventListener("Page.javascriptDialogOpening", event => {
      const { data } = event as unknown as MessageEvent<{ type: string; message: string }>;
      confirmations.push(data.message);
      void browser.cdp("Page.handleJavaScriptDialog", { accept: data.type === "confirm" && [2, 4, 5, 7, 8].includes(confirmations.length) });
    });
    await browser.navigate(app.url.href);
    const ui = controls(browser);
    await ui.click("#open-navigation");
    await ui.click('.session-link[data-session="' + id + '"]');
    await ui.click("#prompt");
    await browser.type("/packages");
    await ui.click("#send-command");
    const root = '#provider-panel [data-panel="packages"][open]';
    const toggle = root + ' [data-package-resource="prompts/review.md"]';
    await ui.visible(toggle);
    expect(await ui.text(root)).toContain("4.5.6");
    await ui.fits();
    await ui.click(root + " input[type=search]");
    await browser.type("review");
    expect(await ui.text(root)).not.toContain("next.md");
    await ui.click(toggle);
    await eventually("resource toggle declined", async () => confirmations.length === 1 ? true : undefined);
    expect(await Bun.file(settings).json()).toEqual(initial);
    await ui.click(toggle);
    await ui.wait(ui.select(root + " [role=status]") + "?.textContent.includes('已保存')");
    expect(confirmations[1]).toContain("prompts/review.md");
    expect((await Bun.file(settings).json()).packages[0].prompts).toEqual(["prompts/review.md"]);
    expect(await ui.text(toggle)).toBe("停用");
    await ui.fits();
    await ui.click("#details-dialog [data-close]");
    await ui.click("#prompt");
    await browser.type("/trust");
    await ui.click("#send-command");
    const trust = '#provider-panel [data-panel="trust"][open]';
    await ui.visible(trust);
    expect(await ui.text(trust)).toContain(f.cwd);
    expect(await ui.text(trust)).toContain("信任此项目");
    const trustFile = join(f.profile, "trust.json");
    const permit = trust + " button.button--danger";
    await ui.visible(permit);
    expect(await browser.evaluate(ui.select(permit) + ".disabled")).toBe(true);
    expect(await Bun.file(trustFile).exists()).toBe(false);
    await ui.click(trust + " input[type=checkbox]");
    await ui.click(permit);
    await eventually("trust declined", async () => confirmations.length === 3 ? true : undefined);
    expect(confirmations[2]).toContain(f.cwd);
    expect(confirmations[2]).toContain("执行项目扩展");
    expect(await Bun.file(trustFile).exists()).toBe(false);
    await ui.click(permit);
    await ui.wait(ui.select(trust) + "?.textContent.includes('当前目录 · 信任')");
    expect(await Bun.file(trustFile).json()).toEqual({ [f.cwd]: true });
    expect(await ui.text(trust)).toContain("当前会话未信任此项目");
    await ui.click(trust + " button", "保存不信任");
    await ui.wait(ui.select(trust) + "?.textContent.includes('当前目录 · 不信任')");
    expect(await Bun.file(trustFile).json()).toEqual({ [f.cwd]: false });
    expect(confirmations[4]).toContain("覆盖父目录");
    await ui.click("#details-dialog [data-close]");
    await ui.click("#prompt");
    await browser.type("/packages");
    await ui.click("#send-command");
    const local = root + ' button[data-package-registration="packages/review-kit"]';
    await ui.visible(local);
    await ui.click(local, "注册本地包");
    await eventually("declined registration", async () => confirmations.length === 6 ? true : undefined);
    expect((await Bun.file(settings).json()).packages).toHaveLength(1);
    await ui.click(local, "注册本地包");
    await ui.wait(ui.select(local) + "?.textContent==='移除注册'");
    expect((await Bun.file(settings).json()).packages[1].extensions).toEqual([]);
    await ui.fits();
    await ui.click(local, "移除注册");
    await ui.wait(ui.select(local) + "?.textContent==='注册本地包'");
    expect((await Bun.file(settings).json()).packages).toEqual([{ source: "./pi.example", prompts: ["prompts/review.md"] }]);
    expect(await Bun.file(join(f.profile, "packages/review-kit/prompts/example.md")).text()).toBe("Offline example");
    expect(f.requests).toHaveLength(0);
    await ui.fits();
  } finally { override.mockRestore(); await app.stop(); await f.close(); }
}, 35_000);

for (const width of [320, 1440]) interactive("Chromium peer plugins preview, draft and isolated session at " + width + "px", async () => {
  const f = await loopback();
  const app = await http(f).catch(async error => { await f.close(); throw error; });
  const asset = assets.webAsset;
  const override = spyOn(assets, "webAsset");
  try {
    const script = join(f.root, "app.js");
    await Bun.write(script, (await (bundle ??= build())).outputs[0]!);
    override.mockImplementation(path => path === "/app.js" ? Bun.file(script) : asset(path));
    await installPeer(f.root);
    const id = String(record((await app.api("sessions", { cwd: f.cwd, name: "Starting tab" })).session).id);
    const height = width < 760 ? 720 : 900;
    await using browser = new Bun.WebView({ backend: { type: "chrome", path: chrome!, url: false }, width, height });
    await seedOpenedSessions(browser, app.url, [id]);
    await browser.cdp("Emulation.setDeviceMetricsOverride", { width, height, mobile: width < 760, deviceScaleFactor: 1 });
    await browser.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await browser.cdp("Page.enable");
    await browser.cdp("Page.addScriptToEvaluateOnNewDocument", { source:
      "window.failures=[]; window.addEventListener('error', e=>failures.push(e.message));" +
      "window.addEventListener('unhandledrejection', e=>failures.push(e.reason?.message));" +
      "localStorage.setItem('another-pi-web-theme'," + quote(width < 760 ? "dark" : "light") + ");" +
      "localStorage.setItem('another-pi-web-language'," + quote(width < 760 ? "zh-CN" : "en") + ");" });
    await browser.navigate(app.url.href);
    const q = (sel: string) => "document.querySelector(" + quote(sel) + ")";
    const wait = (expr: string) => eventually(expr, async () => await browser.evaluate<boolean>("Boolean(" + expr + ")") ? true : undefined);
    async function click(selector: string) {
      const coords = await eventually(selector, async () => await browser.evaluate<{ x: number; y: number } | null>("(() => {" +
        "const node=" + q(selector) + "; if (!node || node.matches(':disabled')) return null;" +
        "node.scrollIntoView({block:'center',behavior:'instant'});const r=node.getBoundingClientRect();" +
        "const x=r.x+r.width/2,y=r.y+r.height/2;return node.contains(document.elementFromPoint(x,y)) ? {x,y} : null;})()") ?? undefined);
      await browser.click(coords.x, coords.y);
    }
    const modal = "#plugin-bridge-dialog";
    async function fits() {
      expect(await browser.evaluate("(() => { const node=" + q(modal) + ";return node.scrollWidth-node.clientWidth;})()")).toBe(0);
      expect(await browser.evaluate("window.failures")).toEqual([]);
    }
    if (width < 760) await click("#open-navigation");
    await click('.session-link[data-session="' + id + '"]');
    await click("#prompt");
    await browser.type("/codex-plugins");
    await click("#send-command");
    await wait(q(modal + " .bridge-row") + "?.getClientRects().length");
    await fits();
    await click(modal + ' .bridge-row:has(input[aria-label="inspect"]) button');
    await click(modal + ' .field input');
    await browser.type('"test case" done');
    await wait(q(modal + " pre") + "?.innerText.includes('test case and done')");
    await fits();
    await click(modal + " .stack:not([hidden]) > .button--primary");
    await wait(q("#prompt") + ".value.includes('PEER_TEMPLATE_TEXT: test case and done')");
    expect(f.requests).toHaveLength(0);
    if (width < 760) await click("#details-button");
    await click("#runtime-open-capabilities");
    await wait(q("#capabilities-status") + ".classList.contains('sr-only') && " + q("#capabilities-content") + ".children.length > 1");
    const release = await app.api("pi-changelog");
    const older = record(array(release.versions)[1]).id;
    await click("#pi-changelog");
    const log = "#changelog-dialog";
    await wait(q(log + " article h2") + "?.textContent.includes(" + quote(release.installed) + ")");
    await click(log + " select");
    await browser.press("ArrowDown");
    await browser.press("Enter");
    await wait(q(log + " article h2") + "?.textContent.includes(" + quote(older) + ")");
    expect(await browser.evaluate(q(log) + ".scrollWidth - " + q(log) + ".clientWidth")).toBe(0);
    await click(log + " [data-close]");
    await click("#peer-plugins");
    await wait(q(modal) + ".open");
    await click(modal + ' input[aria-label="visitor"]');
    await click(modal + " footer .button--primary");
    await wait(q(modal) + ".innerText.includes('$codex-visitor')");
    await fits();
    await click(modal + " .stack:not([hidden]) > .button--primary");
    await wait("!" + q(modal) + ".open && " + q("#session-title") + ".innerText !== 'Starting tab'");
    await click("#prompt");
    await browser.type("$codex-visitor");
    await click("#send-command");
    await eventually("peer skill on wire", async () => JSON.stringify(f.requests).includes("PEER_SKILL_TEXT") ? true : undefined);
    expect(await browser.evaluate("window.failures")).toEqual([]);
  } finally { override.mockRestore(); await app.stop(); await f.close(); }
}, 35_000);

interactive("Chromium local diagnostics and llama.cpp confirmations at 320px", async () => {
  const f = await loopback();
  let loaded = false, writes = 0;
  const router = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/models/load" && request.method === "POST") {
        writes++; loaded = true;
        return Response.json({ success: true });
      }
      return Response.json(path === "/props" ? { models_autoload: true } :
        { data: [{ id: "local-demo", status: { value: loaded ? "loaded" : "unloaded" } }] });
    },
  });
  Object.assign(f.env, { LLAMA_BASE_URL: router.url.origin, LLAMA_API_KEY: "LOCAL_ONLY" });
  const app = await http(f).catch(async error => { router.stop(true); await f.close(); throw error; });
  const asset = assets.webAsset, override = spyOn(assets, "webAsset");
  try {
    const script = join(f.root, "app.js");
    await Bun.write(script, (await (bundle ??= build())).outputs[0]!);
    override.mockImplementation(path => path === "/app.js" ? Bun.file(script) : asset(path));
    const id = String(record((await app.api("sessions", { cwd: f.cwd, name: "Local test" })).session).id);
    await using browser = new Bun.WebView({ backend: { type: "chrome", path: chrome!, url: false }, width: 320, height: 740 });
    await seedOpenedSessions(browser, app.url, [id]);
    await browser.cdp("Emulation.setDeviceMetricsOverride", { width: 320, height: 740, mobile: true, deviceScaleFactor: 1 });
    await browser.cdp("Page.enable");
    await browser.cdp("Page.addScriptToEvaluateOnNewDocument", { source:
      "localStorage.setItem('another-pi-web-theme','dark');localStorage.setItem('another-pi-web-language','zh-CN')" });
    const confirmations: string[] = [];
    browser.addEventListener("Page.javascriptDialogOpening", event => {
      const { data } = event as unknown as MessageEvent<{ type: string; message: string }>;
      confirmations.push(data.message);
      void browser.cdp("Page.handleJavaScriptDialog", { accept: data.type === "confirm" &&
        /将诊断包保存|加载 local-demo/u.test(data.message) && confirmations.length % 2 === 0 });
    });
    await browser.navigate(app.url.href);
    const ui = controls(browser);
    await ui.click("#open-navigation");
    await ui.click('.session-link[data-session="' + id + '"]');
    await ui.click("#prompt");
    await browser.type("/bug");
    await ui.click("#send-command");
    const report = '#provider-panel details[data-panel="report"][open]';
    await ui.visible(report + " textarea");
    await ui.fits();
    await browser.cdp("Page.setDownloadBehavior", { behavior: "allow", downloadPath: f.root });
    const archive = () => Bun.file(join(f.root, "pi-feedback.zip"));
    await ui.click(report + " button");
    await eventually("decline archive", async () => confirmations.length === 1 ? true : undefined);
    expect(await archive().exists()).toBe(false);
    expect(await browser.evaluate("document.querySelector('[data-panel=report] input').checked")).toBe(false);
    await ui.click(report + " button");
    await eventually("download completed", async () => archive().size >= 22 ? true : undefined);
    expect(Buffer.from(await archive().arrayBuffer()).readUInt32LE()).toBe(0x04034b50);
    await ui.fits();
    await ui.click("#details-dialog [data-close]");
    await ui.click("#prompt");
    await browser.type("/llama");
    await ui.click("#send-command");
    const route = '#provider-panel details[data-panel="llama"][open]';
    await ui.click(route + " button", "读取路由状态");
    const load = route + " .provider-list button";
    await ui.visible(load);
    await ui.fits();
    await ui.click(load, "加载");
    await eventually("cancel router change", async () => confirmations.length === 3 ? true : undefined);
    expect(writes).toBe(0);
    await ui.click(load, "加载");
    await ui.wait(ui.select(load) + "?.innerText==='卸载'");
    expect(writes).toBe(1);
    expect(f.requests).toHaveLength(0);
    await ui.fits();
  } finally { override.mockRestore(); await app.stop(); router.stop(true); await f.close(); }
}, 35_000);

interactive("Chromium reviews an edited share, rejects stale consent and submits only a secret test Gist", async () => {
  const f = await loopback();
  const gh = await localGist(f);
  const app = await http(f).catch(async error => { await f.close(); throw error; });
  const asset = assets.webAsset, override = spyOn(assets, "webAsset");
  try {
    const script = join(f.root, "app.js");
    await Bun.write(script, (await (bundle ??= build())).outputs[0]!);
    override.mockImplementation(path => path === "/app.js" ? Bun.file(script) : asset(path));
    const id = String(record((await app.api("sessions", { cwd: f.cwd, name: "Sharing" })).session).id);
    const path = "sessions/" + id;
    await app.api(path + "/actions", { action: "prompt", message: "Do not share this secret" });
    await eventually("first reply", async () => {
      const view = await app.api(path);
      if (!record(view.state).isStreaming && array(view.messages).length >= 2) return true;
    });
    await using browser = new Bun.WebView({ backend: { type: "chrome", path: chrome!, url: false }, width: 320, height: 700 });
    await seedOpenedSessions(browser, app.url, [id]);
    await browser.cdp("Emulation.setDeviceMetricsOverride", { width: 320, height: 700, mobile: true, deviceScaleFactor: 1 });
    await browser.cdp("Page.enable");
    await browser.cdp("Page.addScriptToEvaluateOnNewDocument", { source:
      "localStorage.setItem('another-pi-web-theme','light');localStorage.setItem('another-pi-web-language','en')" });
    let prompts = 0;
    browser.addEventListener("Page.javascriptDialogOpening", event => {
      const { data } = event as unknown as MessageEvent<{ type: string; message: string }>;
      void browser.cdp("Page.handleJavaScriptDialog", { accept: data.type === "confirm" &&
        data.message.includes("@test-account") && data.message.includes("GitHub.com") && ++prompts === 2 });
    });
    await browser.navigate(app.url.href);
    const ui = controls(browser);
    await ui.click("#open-navigation");
    await ui.click('.session-link[data-session="' + id + '"]');
    await ui.click("#prompt");
    await browser.type("/share");
    await ui.click("#send-command");
    const root = '#provider-panel details[data-panel="share"][open]';
    const click = (label: string) => ui.click(root + " button:not([hidden])", label);
    await click("Prepare Markdown text");
    await ui.visible(root + " textarea");
    const editor = ui.select(root + " textarea");
    await ui.wait(editor + ".value.includes('Do not share this secret')");
    await click("Check GitHub account");
    await ui.visible(root + " input");
    expect(await ui.text(root)).toContain("@test-account");
    await ui.fits();
    await ui.click(root + " textarea");
    await browser.evaluate(editor + ".select()");
    await browser.type("Reviewed text");
    await ui.wait("!" + ui.select(root + " input"));
    await click("Check GitHub account");
    await ui.click(root + " input");
    await browser.type("GIST");
    await click("Publish secret Gist");
    await eventually("declined", async () => prompts === 1 ? true : undefined);
    expect(await gh.sent().exists()).toBe(false);
    await click("Publish secret Gist");
    await ui.visible(root + " a");
    expect(await browser.evaluate(ui.select(root + " a") + ".href")).toBe(gh.url);
    expect(await gh.sent().json()).toEqual({ public: false, files: { "pi-session.md": { content: "Reviewed text" } } });
    await ui.fits();
    await click("Clear preview");
    expect(await browser.evaluate(editor + ".value")).toBe("");
    expect(f.requests).toHaveLength(1);
  } finally { override.mockRestore(); await app.stop(); await f.close(); }
}, 35_000);
