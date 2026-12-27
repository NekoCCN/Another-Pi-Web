import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import * as assets from "../../src/web-assets.ts";
import { array, record, type WireObject } from "../../src/protocol.ts";
import { seedOpenedSessions } from "../opened-session-fixture.ts";
import { http } from "./http.ts";
import { loopback } from "./loopback.ts";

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
        await ui.click("#provider-panel fieldset > .row button", language === "en" ? "Export HTML" : "导出 HTML");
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
