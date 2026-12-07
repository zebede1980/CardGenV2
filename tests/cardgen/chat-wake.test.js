// Roleplay Chat after a long time away (2026-12-06). Joe came back to an open
// chat, entered the PIN, and got the header and tabs gone, no chat, and only
// the footer (API Status, Test Connection, API Settings) at the top of the
// screen, until the app was closed. The open chat is a fixed shell sized from
// window.visualViewport; a viewport of 0 (or a stale keyboard size) read while
// iOS wakes the page, with no event after it, leaves the shell 0px tall or too
// small. Now an impossible size is ignored and the size is read again on
// wake, pageshow and unlock. Messenger's shell and Story Writer's bottom bar
// read the viewport the same way and are checked too.
// Real page and real proxy (PIN routes) in headless WebKit at 390 light and
// 320 dark. What iOS actually reports on waking can only be seen on the phone.
const path = require("path");
const os = require("os");
const { webkit } = require(process.env.PLAYWRIGHT_CORE || "playwright-core");
const { start, sleep } = require("./stack");

const repo = path.resolve(__dirname, "..", "..");
let failed = 0, passed = 0;
const check = (name, ok, detail = "") => {
  if (ok) { passed++; console.log("ok   " + name); }
  else { failed++; console.log("FAIL " + name + (detail ? "\n     " + String(detail).slice(0, 500) : "")); }
};

const PIN = "4821";

// Stand in for what visualViewport reports. `fire` sends the resize event
// Safari would; without it the change goes unannounced, as after a sleep.
const fakeViewport = (page, vp, fire = true) => page.evaluate(([vp, fire]) => {
  const vv = window.visualViewport;
  if (vp) {
    Object.defineProperty(vv, "height", { configurable: true, get: () => vp.height });
    Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => vp.offsetTop });
  } else {
    delete vv.height;
    delete vv.offsetTop;
  }
  if (fire) vv.dispatchEvent(new Event("resize"));
}, [vp, fire]).then(() => sleep(80));

// The shell covers the screen and is what a tap lands on (not the footer).
const shell = (page) => page.evaluate(() => {
  const v = document.getElementById("view-roleplaychat");
  const b = v.getBoundingClientRect();
  const W = window.innerWidth, H = window.innerHeight;
  const pts = [[W / 2, 60], [W / 2, H / 2], [W / 2, H - 40]];
  return {
    top: Math.round(b.top), height: Math.round(b.height), H,
    covers: pts.every(([x, y]) => v.contains(document.elementFromPoint(x, y))),
    footerHit: !!document.elementFromPoint(W / 2, 60)?.closest(".footer"),
    inChat: document.body.classList.contains("chat-in-chat"),
  };
});

const fullScreen = (s) => s.inChat && s.top === 0 && s.height === s.H && s.covers && !s.footerHit;

async function unlock(page) {
  await page.keyboard.type(PIN);
  await page.waitForFunction(() => !window.cardgenLock.isLocked(), null, { timeout: 8000 });
  await sleep(150);
}

async function run(browser, stack, { width, height, dark }) {
  const tag = `${width}${dark ? " dark" : ""}`;
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 3, hasTouch: true, serviceWorkers: "block", colorScheme: dark ? "dark" : "light" });
  await ctx.addInitScript(([t, dark]) => {
    try {
      localStorage.setItem("cardgen_auth_token", t);
      localStorage.removeItem("cardgen.appLock.v1");
      if (dark) localStorage.setItem("theme", "dark");
    } catch (_) {}
  }, [stack.token, dark]);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/api/sw/**", (route) => {
    const p = new URL(route.request().url()).pathname;
    return route.fulfill({ status: 200, contentType: "application/json", body: p.endsWith("/") ? "[]" : "{}" });
  });
  await page.goto(stack.url + "/", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.roleplayChatHandler && window.cardgenLock && window.ChatCore && document.getElementById("tab-roleplaychat"), null, { timeout: 20000 });
  await sleep(300);
  check(`${tag}: the app rendered (not a blank or login page)`, await page.evaluate(() => {
    const b = document.getElementById("tab-roleplaychat").getBoundingClientRect();
    return b.width > 0 && b.height > 0 && !window.cardgenLock.isLocked();
  }));

  await page.click("#tab-roleplaychat");
  await sleep(300);
  await page.evaluate(() => window.roleplayChatHandler.showChatView());
  await sleep(200);
  let s = await shell(page);
  check(`${tag}: the open chat fills the screen`, fullScreen(s), JSON.stringify(s));

  // ── iOS reports a 0px viewport while waking ──
  await fakeViewport(page, { height: 0, offsetTop: 0 });
  s = await shell(page);
  check(`${tag}: a 0px viewport is ignored: the chat still fills the screen`, fullScreen(s), JSON.stringify(s));
  await page.screenshot({ path: path.join(os.tmpdir(), `chat-wake-zero-${width}${dark ? "-dark" : ""}.png`) });
  await fakeViewport(page, { height: 0, offsetTop: 4000 });
  s = await shell(page);
  check(`${tag}: a 0px viewport panned far down is ignored too`, fullScreen(s), JSON.stringify(s));
  await fakeViewport(page, null);

  // iOS can pan the visual viewport further than innerHeight - height with
  // the keyboard up; the shell must follow it, not be capped (that drew it
  // above the screen with a gap over the keyboard, 2026-12-07).
  const farPan = height - Math.round(height * 0.5) + 150;
  await fakeViewport(page, { height: Math.round(height * 0.5), offsetTop: farPan });
  s = await shell(page);
  check(`${tag}: a pan further than innerHeight − height is followed, not capped`, s.top === farPan && s.height === Math.round(height * 0.5), JSON.stringify(s));
  await fakeViewport(page, null);

  // The keyboard (a real one still works).
  const kbH = Math.round(height * 0.55);
  await fakeViewport(page, { height: kbH, offsetTop: 0 });
  s = await shell(page);
  check(`${tag}: keyboard up: the shell shrinks to what's visible`, s.top === 0 && s.height === kbH, JSON.stringify(s));
  check(`${tag}: keyboard up: chat-kb-open is set`, await page.evaluate(() => document.body.classList.contains("chat-kb-open")));
  await fakeViewport(page, { height: kbH, offsetTop: 90 });
  s = await shell(page);
  check(`${tag}: keyboard up, view panned: the shell follows`, s.top === 90 && s.height === kbH, JSON.stringify(s));

  // ── The keyboard went away while asleep, and nobody said so ──
  await fakeViewport(page, null, false);
  s = await shell(page);
  check(`${tag}: (stale before waking: the shell is still keyboard-sized)`, s.height === kbH, JSON.stringify(s));
  await page.evaluate((u) => localStorage.setItem("cardgen.appLock.v1", JSON.stringify({ on: true, user: u, after: 300, len: 4 })), stack.username.toLowerCase());
  await page.evaluate(() => window.cardgenLock.lock());
  await sleep(150);
  await unlock(page);
  s = await shell(page);
  check(`${tag}: after the PIN: the chat fills the screen again`, fullScreen(s), JSON.stringify(s));
  check(`${tag}: after the PIN: chat-kb-open is cleared`, await page.evaluate(() => !document.body.classList.contains("chat-kb-open")));
  await page.screenshot({ path: path.join(os.tmpdir(), `chat-wake-unlocked-${width}${dark ? "-dark" : ""}.png`) });

  // Same, with no PIN: the page just comes back (visibilitychange), and pageshow.
  await fakeViewport(page, { height: kbH, offsetTop: 0 });
  await fakeViewport(page, null, false);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    delete document.visibilityState;
  });
  await sleep(80);
  s = await shell(page);
  check(`${tag}: back from the background: the chat fills the screen again`, fullScreen(s), JSON.stringify(s));
  await fakeViewport(page, { height: kbH, offsetTop: 0 });
  await fakeViewport(page, null, false);
  await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
  await sleep(80);
  s = await shell(page);
  check(`${tag}: pageshow: the chat fills the screen again`, fullScreen(s), JSON.stringify(s));

  // iOS still settling when the page shows: the late re-read catches it.
  await fakeViewport(page, { height: kbH, offsetTop: 0 });
  await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
  await fakeViewport(page, null, false);
  await sleep(450);
  s = await shell(page);
  check(`${tag}: a viewport that settles after waking is picked up`, fullScreen(s), JSON.stringify(s));

  await page.evaluate(() => window.roleplayChatHandler.showLobby());
  await sleep(100);

  // ── Messenger's shell reads the viewport the same way ──
  const msg = await page.evaluate(async () => {
    document.body.classList.add("msg-in-chat");
    const vv = window.visualViewport;
    Object.defineProperty(vv, "height", { configurable: true, get: () => 0 });
    vv.dispatchEvent(new Event("resize"));
    await new Promise((r) => setTimeout(r, 50));
    const vh = document.documentElement.style.getPropertyValue("--msg-vh");
    delete vv.height;
    document.body.classList.remove("msg-in-chat");
    return vh;
  });
  check(`${tag}: Messenger: a 0px viewport doesn't size the shell`, msg === "", JSON.stringify(msg));

  // ── Story Writer's bottom bar isn't lifted off the screen ──
  const sw = await page.evaluate(async () => {
    const vv = window.visualViewport;
    Object.defineProperty(vv, "height", { configurable: true, get: () => 0 });
    vv.dispatchEvent(new Event("resize"));
    await new Promise((r) => setTimeout(r, 50));
    const off = getComputedStyle(document.getElementById("sw-workspace-view")).getPropertyValue("--sw-kb-offset").trim();
    delete vv.height;
    vv.dispatchEvent(new Event("resize"));
    return off;
  });
  check(`${tag}: Story Writer: a 0px viewport doesn't lift the bottom bar`, sw === "0px", sw);

  check(`${tag}: no page errors`, errors.length === 0, errors.join(" | "));
  await ctx.close();
}

(async () => {
  const stack = await start({ repo, stageDir: path.join(os.tmpdir(), "cardgen-test-stage-chat-wake") });
  const browser = await webkit.launch();
  try {
    const r = await stack.api("PUT", "/api/auth/pin", { pin: PIN }, stack.token);
    check("a PIN is set on the account", r.status === 200 && r.json?.set, r.text);
    await run(browser, stack, { width: 390, height: 844, dark: false });
    await run(browser, stack, { width: 320, height: 640, dark: true });
  } catch (e) {
    failed++;
    console.log("FAIL threw: " + (e.stack || e));
  } finally {
    await browser.close();
    await stack.stop();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
