// The app title in the header is a link to Home: a plain click goes there in
// place, a middle click opens a second, unfiltered copy in a new tab.
// Headless WebKit opens no tab on a middle click, so there the link's address is
// opened instead. For the real middle click: BROWSER_CHANNEL=msedge (or chrome).
const os = require("os");
const path = require("path");
const { start, sleep } = require("./stack");

const repo = path.resolve(__dirname, "..", "..");
const channel = process.env.BROWSER_CHANNEL || "";
let failed = 0, passed = 0;
const check = (name, ok, detail = "") => {
  if (ok) { passed++; console.log("ok   " + name); }
  else { failed++; console.log("FAIL " + name + (detail ? "\n     " + String(detail).slice(0, 500) : "")); }
};

async function waitFor(fn, ms = 15000, step = 50) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(step);
  }
}

/** The app title: a plain click goes Home in place; a middle click opens a second, unfiltered copy. */
async function titleLink(browser, stack) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
  await ctx.addInitScript((t) => { try { localStorage.setItem("cardgen_auth_token", t); } catch (_) {} }, stack.token);
  const page = await ctx.newPage();
  await page.goto(stack.url + "/", { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#home-grid .hc-tile", { timeout: 20000 });
  const usedOn = (p) => p.getAttribute('#home-chip-row [data-chip="used"][data-value="used"]', "aria-pressed");
  const filter = async () => {
    await page.click('#home-chip-row [data-chip="used"][data-value="used"]');
    await page.fill("#home-search", "mira");
    await waitFor(() => page.evaluate(() => window.homeHandler.browse.q === "mira"));
  };

  await filter();
  await page.click("#tab-cardgen");
  await page.evaluate(() => { window.__same = true; });
  await page.click("#app-title-link");
  check("title: a click shows Home without reloading", await page.isVisible("#view-home") && await page.isHidden("#view-cardgen") && await page.evaluate(() => window.__same === true));
  check("title: a click clears the search and filters", await page.inputValue("#home-search") === "" && await usedOn(page) === "false");

  await filter();
  let tab;
  if (channel) {
    [tab] = await Promise.all([ctx.waitForEvent("page", { timeout: 10000 }), page.click("#app-title-link", { button: "middle" })]);
  } else {
    tab = await ctx.newPage();
    await tab.goto(await page.evaluate(() => document.getElementById("app-title-link").href), { waitUntil: "domcontentloaded" });
  }
  await tab.waitForSelector("#home-grid .hc-tile", { timeout: 20000 });
  await waitFor(() => !tab.url().includes("open="));
  check("title: a middle click opens Home in a new tab, unfiltered", await tab.isVisible("#view-home") && await usedOn(tab) === "false", tab.url());
  check("title: the first tab is left as it was", await page.inputValue("#home-search") === "mira" && await usedOn(page) === "true" && await page.evaluate(() => window.__same === true));
  const look = await page.evaluate(() => { const s = getComputedStyle(document.getElementById("app-title-link")); return [s.textDecorationLine, s.webkitTextFillColor]; });
  check("title: looks as before (no underline, gradient text)", look[0] === "none" && look[1] === "rgba(0, 0, 0, 0)", look);
  await page.screenshot({ path: path.join(os.tmpdir(), "home-title.png"), clip: { x: 0, y: 0, width: 1280, height: 260 } });
  await ctx.close();
}

(async () => {
  const stack = await start({ repo, stageDir: path.join(os.tmpdir(), `cardgen-title-link-${channel || "webkit"}`) });
  let browser;
  try {
    const { webkit, chromium } = require(process.env.PLAYWRIGHT_CORE || "playwright-core");
    browser = channel ? await chromium.launch({ channel }) : await webkit.launch();
    stack.backend.addCard(stack.userId, { name: "Mira Okafor", description: "A keeper.", tags: "female,modern", uses: 3 });
    stack.backend.addCard(stack.userId, { name: "Jory Penrose", description: "An apprentice.", tags: "male,modern" });
    await titleLink(browser, stack);
  } catch (error) {
    failed++;
    console.log("FAIL crashed: " + (error.stack || error));
  } finally {
    if (browser) await browser.close();
    await stack.stop();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
