// Character Gen → 🎲 Generate 4: each idea has an optional "Steer this one" box,
// and what is typed there reaches the card request as the player's latest
// instruction (on the page and in a server run). Real proxy + real page in
// headless WebKit. See README.md.
const os = require("os");
const path = require("path");
const { webkit } = require(process.env.PLAYWRIGHT_CORE || "playwright-core");
const { start, sleep } = require("./stack");

const repo = path.resolve(__dirname, "..", "..");
let failed = 0, passed = 0;
const check = (name, ok, detail = "") => {
  if (ok) { passed++; console.log("ok   " + name); }
  else { failed++; console.log("FAIL " + name + (detail ? "\n     " + String(detail).slice(0, 400) : "")); }
};
const until = async (fn, { timeout = 20000, step = 50, what = "condition" } = {}) => {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting for " + what);
    await sleep(step);
  }
};

(async () => {
  const stack = await start({ repo, stageDir: path.join(os.tmpdir(), "cardgen-test-stage-gen4") });
  const { token, api, model } = stack;
  const setConfig = (app) => api("POST", "/api/config", { ...stack.config, app: { ...stack.config.app, enableImageGeneration: false, ...app } }, token);
  await setConfig({ serverRuns: false });

  const browser = await webkit.launch();
  const pageErrors = [];
  const open = async (context) => {
    const page = await context.newPage();
    page.on("pageerror", (e) => pageErrors.push(e.message));
    await page.goto(stack.url + "/", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.app && window.app.storageReady === true, null, { timeout: 20000 });
    await page.evaluate(() => document.getElementById("tab-cardgen").click());
    await page.waitForSelector("#view-cardgen", { state: "visible" });
    return page;
  };
  const brainstorm = async (page) => {
    await page.evaluate(() => {
      document.getElementById("character-concept").value = "a lonely coastal town";
      document.getElementById("batch-generate-btn").click();
    });
    await page.waitForFunction(() => document.querySelectorAll("#batch-grid .batch-card").length === 4, null, { timeout: 15000 });
  };
  const pick = async (page, idx) => {
    const before = model.count("card");
    await page.click(`#batch-grid [data-action="pick-batch"][data-idx="${idx}"]`);
    await until(() => model.count("card") > before, { what: "card call" });
    await until(() => page.evaluate(() => !window.app.isGenerating), { what: "generation finished" });
    return JSON.stringify(model.calls.filter((c) => c.kind === "card").pop().body.messages);
  };

  for (const [width, dark] of [[390, false], [320, true]]) {
    const ctx = await browser.newContext({ viewport: { width, height: 800 }, deviceScaleFactor: 2, hasTouch: true, colorScheme: dark ? "dark" : "light" });
    await ctx.addInitScript(([t, d]) => { try { localStorage.setItem("cardgen_auth_token", t); if (d) localStorage.setItem("theme", "dark"); } catch (_) {} }, [token, dark]);
    const page = await open(ctx);
    const tag = `${width}${dark ? " dark" : ""}`;
    await brainstorm(page);
    check(`[${tag}] every idea has an empty steer box`, await page.evaluate(() =>
      [...document.querySelectorAll("#batch-grid .batch-card")].every((c) => c.querySelector("textarea.batch-steer")?.value === "")));
    check(`[${tag}] the box is labelled`, (await page.textContent('label[for="batch-steer-0"]')).includes("Steer this one"));
    check(`[${tag}] 16px, so iOS doesn't zoom`, (await page.evaluate(() => getComputedStyle(document.getElementById("batch-steer-0")).fontSize)) === "16px");
    const over = await page.evaluate(() => {
      const card = document.querySelector("#batch-grid .batch-card").getBoundingClientRect();
      return { scroll: document.documentElement.scrollWidth - window.innerWidth, right: Math.round(card.right), w: window.innerWidth };
    });
    check(`[${tag}] idea cards fit the screen`, over.scroll <= 0 && over.right <= over.w, JSON.stringify(over));
    await page.screenshot({ path: path.join(os.tmpdir(), `gen4-steer-${width}${dark ? "-dark" : ""}.png`) });

    if (width === 390) {
      // Typing in the box doesn't pick anything.
      await page.click("#batch-steer-1");
      await page.fill("#batch-steer-1", "make him a former sailor with a parrot");
      check("typing a steer picks nothing", model.count("card") === 0 && await page.locator("#batch-modal").isVisible());

      let sent = await pick(page, 1);
      check("the picked idea reaches the model", /CHOSEN DIRECTION[\s\S]*Tobias Venn/.test(sent));
      check("…with the steer after it, marked as the latest word", /CHOSEN DIRECTION[\s\S]*Tobias Venn[\s\S]*PLAYER'S STEER FOR THIS PICK[^\n]*the steer wins[\s\S]*former sailor with a parrot/.test(sent), sent.slice(0, 600));
      check("only the steer typed for that idea", !/Mara Quill/.test(sent));
      check("the progress log says it was steered", /steered: make him a former sailor with a parrot/.test(await page.evaluate(() => document.getElementById("stream-output")?.textContent || document.body.textContent)));

      // No steer: no steer block.
      await brainstorm(page);
      check("a new brainstorm starts with empty boxes", (await page.inputValue("#batch-steer-1")) === "");
      sent = await pick(page, 0);
      check("no steer typed: no steer block", /Mara Quill/.test(sent) && !/PLAYER'S STEER/.test(sent));

      // Only spaces: treated as none.
      await brainstorm(page);
      await page.fill("#batch-steer-2", "   ");
      sent = await pick(page, 2);
      check("a steer of only spaces counts as none", /Ines Halloway/.test(sent) && !/PLAYER'S STEER/.test(sent));
    }
    await ctx.close();
  }

  // The same through a server run (Settings → Make new characters on the server).
  await setConfig({ serverRuns: true });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 800 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem("cardgen_auth_token", t); } catch (_) {} }, token);
  const page = await open(ctx);
  const runRequests = [];
  page.on("request", (r) => { if (r.method() === "POST" && r.url().includes("/api/card-runs")) runRequests.push(r.url()); });
  await brainstorm(page);
  await page.fill("#batch-steer-3", "she, not he; and the glass is cursed");
  const sent = await pick(page, 3);
  check("server run: written by a run", runRequests.length > 0, runRequests.join(" "));
  check("server run: the steer reaches the model too", /Corin Ashe[\s\S]*PLAYER'S STEER FOR THIS PICK[\s\S]*the glass is cursed/.test(sent));
  await ctx.close();

  check("no uncaught page errors", pageErrors.length === 0, pageErrors.join(" | "));
  await browser.close();
  await stack.stop();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
