// Character Gen → 🎨 Playground → ✓ Save to <name>: a card's portrait edited in
// the Image Playground and saved back to that card, as 📁 Upload would (old one
// in 🕰️ History, a History copy saved). Also: another card open in Character Gen,
// the tab discarded between sending and saving, a fresh upload unlinking, double
// taps. Real proxy + real page in headless WebKit. See README.md.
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
const until = async (fn, { timeout = 15000, step = 50, what = "condition" } = {}) => {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting for " + what);
    await sleep(step);
  }
};

// Solid-colour PNGs made in Node-free fashion inside the page.
const HELPERS = () => {
  window.__solid = (colour) => {
    const c = document.createElement("canvas");
    c.width = 120; c.height = 160;
    const g = c.getContext("2d");
    g.fillStyle = colour; g.fillRect(0, 0, 120, 160);
    return c.toDataURL("image/png");
  };
  // The colour at the middle of a picture, as "r,g,b".
  window.__colourOf = async (url) => {
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const g = c.getContext("2d");
    g.drawImage(img, 0, 0);
    return [...g.getImageData(c.width >> 1, c.height >> 1, 1, 1).data.slice(0, 3)].map((v) => Math.round(v / 51) * 51).join(",");
  };
  // What an edit does to the working image.
  window.__edit = (colour) => {
    const url = window.__solid(colour);
    window.app._addPlaygroundHistoryEntry(url, "Edited", { tool: "edit", model: "fake", prompt: "x" });
    window.app.playgroundImageUrl = url;
    window.app.updatePlaygroundImagePreview(url);
  };
};
const RED = "255,0,0", BLUE = "0,0,255", GREEN = "0,255,0", YELLOW = "255,255,0";

(async () => {
  const stack = await start({ repo, stageDir: path.join(os.tmpdir(), "cardgen-test-stage-portrait") });
  const { token, api } = stack;
  await api("POST", "/api/config", { ...stack.config, app: { ...stack.config.app, enableImageGeneration: true } }, token);

  const browser = await webkit.launch();
  const pageErrors = [];
  let dialogs = [];
  let answer = true;
  const open = async (context) => {
    const page = await context.newPage();
    page.on("pageerror", (e) => pageErrors.push(e.message));
    page.on("dialog", (d) => { dialogs.push(d.message()); answer ? d.accept() : d.dismiss(); });
    await page.goto(stack.url + "/", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.app && window.app.storageReady === true, null, { timeout: 20000 });
    await page.evaluate(HELPERS);
    return page;
  };
  const showCardGen = (page) => page.evaluate(() => document.getElementById("tab-cardgen").click());
  const visible = (page, id) => page.locator(id).isVisible();
  const portraitColour = (page) => page.evaluate(() => window.__colourOf(window.app.currentImageUrl));
  const storedLink = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("cardgen.playgroundPortrait.v1") || "null"));

  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  await ctx.addInitScript((t) => { try { localStorage.setItem("cardgen_auth_token", t); } catch (_) {} }, token);
  let page = await open(ctx);

  // Two cards in the Library: Testy (red portrait) and Other (yellow).
  const ids = await page.evaluate(async () => {
    const save = async (name, colour) => {
      const blob = await (await fetch(window.__solid(colour))).blob();
      const saved = await window.app.storage.saveCard({ characterName: name, character: { name, description: `${name} desc` }, imageBlob: blob, isPermanent: true, createdAt: new Date().toISOString() });
      return saved.id;
    };
    return { testy: await save("Testy", "#f00"), other: await save("Other", "#ff0") };
  });
  check("two test cards stored", !!ids.testy && !!ids.other, JSON.stringify(ids));

  await showCardGen(page);
  check("no portrait: 🎨 Playground is hidden", !(await visible(page, "#playground-edit-portrait-btn")));
  await page.evaluate((id) => window.app.loadCardIntoEditor(id, { quiet: true }), ids.testy);
  // The portrait's button row is inside "⚙️ Image Settings & Controls", closed by default.
  await page.evaluate(() => { document.getElementById("image-buttons-row").closest("details").open = true; });
  check("a card with a portrait: 🎨 Playground shows", await visible(page, "#playground-edit-portrait-btn"));
  check("an open card is still shown after a trip to the Playground and back", await page.evaluate(() => {
    document.getElementById("tab-playground").click();
    document.getElementById("tab-cardgen").click();
    return getComputedStyle(document.querySelector(".result-section")).display !== "none";
  }));
  const rowW = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check("Character Gen: no sideways scroll at 390", rowW <= 0, rowW);
  const historyBefore = await page.evaluate(() => (window.app.imageHistoryUrls || []).length);

  // Send it.
  await page.click("#playground-edit-portrait-btn");
  await page.waitForSelector("#view-playground", { state: "visible" });
  check("🎨 opens the Playground", true);
  check("…with the portrait as the working image", (await page.evaluate(() => window.__colourOf(window.app.playgroundImageUrl))) === RED);
  check("…on the Edit tool", await visible(page, "#pg-panel-edit"));
  check("the link bar shows ✓ Save to Testy", await visible(page, "#playground-portrait-link")
    && (await page.textContent("#save-to-card-playground-btn")).trim() === "✓ Save to Testy", await page.textContent("#save-to-card-playground-btn"));
  check("the link is remembered on this device", (await storedLink(page))?.cardId === ids.testy);
  check("no question when the Playground was empty", dialogs.length === 0, dialogs.join(" | "));
  const barW = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check("link bar: no sideways scroll at 390", barW <= 0, barW);
  await page.locator("#playground-portrait-link").screenshot({ path: path.join(os.tmpdir(), "portrait-link-390.png") });

  // Edit, then save back.
  await page.evaluate(() => window.__edit("#00f"));
  check("the bar stays after an edit", await visible(page, "#playground-portrait-link"));
  let saves = await page.evaluate(() => { window.__saves = 0; const orig = window.app.storage.saveCard.bind(window.app.storage); window.app.storage.saveCard = (r) => { window.__saves++; return orig(r); }; return 0; });
  await page.evaluate(() => { document.getElementById("save-to-card-playground-btn").click(); document.getElementById("save-to-card-playground-btn").click(); });
  await page.waitForSelector("#view-cardgen", { state: "visible", timeout: 10000 });
  await until(() => page.evaluate(() => !window.app._pgSavingToCard), { what: "save finished" });
  check("✓ Save goes back to Character Gen", true);
  check("Testy has the edited portrait", (await portraitColour(page)) === BLUE, await portraitColour(page));
  check("…and the card is on screen with it", await visible(page, "#image-content img.generated-image"));
  check("the old portrait is in 🕰️ History", (await page.evaluate(() => (window.app.imageHistoryUrls || []).length)) === historyBefore + 1);
  check("a double tap saves once", (await page.evaluate(() => window.__saves)) === 1, await page.evaluate(() => window.__saves));
  const lastId = await page.evaluate(() => window.app._lastStoredId);
  let r = await api("GET", `/api/storage/cards/${lastId}`, undefined, token);
  check("a History copy is stored with the new portrait", r.json?.isPermanent === false && r.json?.character?.name === "Testy"
    && (await page.evaluate((u) => window.__colourOf(u), r.json.imageBase64)) === BLUE);
  r = await api("GET", `/api/storage/cards/${ids.testy}`, undefined, token);
  check("the Library card is left until 💾 Save to Library", (await page.evaluate((u) => window.__colourOf(u), r.json.imageBase64)) === RED);
  check("the link follows the new History copy", (await storedLink(page))?.storedId === lastId);
  check("no question when Testy was the open card", dialogs.length === 0, dialogs.join(" | "));

  // Another card open in Character Gen: asked, and refused leaves it alone.
  await page.evaluate((id) => window.app.loadCardIntoEditor(id, { quiet: true }), ids.other);
  await page.evaluate(() => document.getElementById("tab-playground").click());
  await page.evaluate(() => window.__edit("#0f0"));
  answer = false; dialogs = [];
  await page.click("#save-to-card-playground-btn");
  await sleep(300);
  check("another card open: asks first", dialogs.length === 1 && /Other open/.test(dialogs[0]) && /Testy/.test(dialogs[0]), dialogs.join(" | "));
  check("…no: Other keeps its portrait, nothing else happens", (await page.evaluate(() => window.app.currentCharacter.name)) === "Other"
    && (await portraitColour(page)) === YELLOW && await visible(page, "#view-playground"));
  check("…and the button is usable again", (await page.textContent("#save-to-card-playground-btn")).trim() === "✓ Save to Testy"
    && !(await page.locator("#save-to-card-playground-btn").isDisabled()));
  answer = true; dialogs = [];
  await page.click("#save-to-card-playground-btn");
  await page.waitForSelector("#view-cardgen", { state: "visible", timeout: 10000 });
  await until(() => page.evaluate(() => !window.app._pgSavingToCard), { what: "save finished" });
  check("…yes: Testy is opened and gets the picture", (await page.evaluate(() => window.app.currentCharacter.name)) === "Testy"
    && (await portraitColour(page)) === GREEN, await page.evaluate(() => window.app.currentCharacter.name));
  check("…with the blue one now in its History", await page.evaluate(async (blue) => {
    for (const u of window.app.imageHistoryUrls) if ((await window.__colourOf(u)) === blue) return true;
    return false;
  }, BLUE));

  // Sending again over a working image asks first.
  dialogs = []; answer = false;
  await page.click("#playground-edit-portrait-btn");
  await sleep(200);
  check("🎨 over a working image asks before replacing it", dialogs.length === 1 && /Replace the current Playground image/.test(dialogs[0]));
  check("…no: stays put", await visible(page, "#view-cardgen"));
  answer = true;

  // The tab is discarded between editing and saving: the link survives, the
  // picture comes back from Recent (stood in for here by reopening a picture).
  await page.evaluate(() => document.getElementById("tab-playground").click());
  await page.close();
  page = await open(ctx);
  await page.evaluate(() => document.getElementById("tab-playground").click());
  await page.waitForSelector("#view-playground", { state: "visible" });
  check("after a reload: no working image, no bar", !(await visible(page, "#playground-portrait-link")));
  check("…the link is still known", (await page.evaluate(() => window.app._pgPortraitLink?.name)) === "Testy");
  await page.evaluate(() => window.__edit("#00f"));
  check("…a picture back in the Playground shows ✓ Save to Testy", await visible(page, "#playground-portrait-link"));
  dialogs = [];
  await page.click("#save-to-card-playground-btn");
  await page.waitForSelector("#view-cardgen", { state: "visible", timeout: 10000 });
  await until(() => page.evaluate(() => !window.app._pgSavingToCard), { what: "save finished" });
  check("…and saves it to Testy", (await page.evaluate(() => window.app.currentCharacter?.name)) === "Testy"
    && (await portraitColour(page)) === BLUE, dialogs.join(" | "));

  // ✕ unlinks; a fresh upload unlinks.
  await page.evaluate(() => document.getElementById("tab-playground").click());
  await page.click("#playground-portrait-unlink-btn");
  check("✕ hides the bar and forgets the link", !(await visible(page, "#playground-portrait-link")) && (await storedLink(page)) === null);
  await showCardGen(page);
  await page.evaluate(() => { document.getElementById("image-buttons-row").closest("details").open = true; });
  await page.click("#playground-edit-portrait-btn");
  await page.waitForSelector("#view-playground", { state: "visible" });
  check("sending again links again", await visible(page, "#playground-portrait-link"));
  await page.evaluate(async () => {
    const blob = await (await fetch(window.__solid("#0f0"))).blob();
    await window.app.processPlaygroundImageFile(new File([blob], "x.png", { type: "image/png" }));
  });
  check("a picture uploaded from the device unlinks it", !(await visible(page, "#playground-portrait-link")) && (await storedLink(page)) === null);

  // A link older than a day is dropped.
  await page.evaluate(() => localStorage.setItem("cardgen.playgroundPortrait.v1", JSON.stringify({ name: "Old", cardId: "x", at: Date.now() - 25 * 3600 * 1000 })));
  await page.close();
  page = await open(ctx);
  check("a day-old link is forgotten", !(await page.evaluate(() => window.app._pgPortraitLink)) && (await storedLink(page)) === null);
  await ctx.close();

  // 320 dark: the bar with a long name.
  const dark = await browser.newContext({ viewport: { width: 320, height: 700 }, colorScheme: "dark" });
  await dark.addInitScript((t) => { try { localStorage.setItem("cardgen_auth_token", t); localStorage.setItem("theme", "dark"); } catch (_) {} }, token);
  page = await open(dark);
  await page.evaluate(() => {
    window.app._setPlaygroundPortraitLink({ name: "Aurelia Vantablack-Montgomery", cardId: "x", at: Date.now() });
    document.getElementById("tab-playground").click();
    window.__edit("#00f");
  });
  const w320 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check("link bar with a long name: no sideways scroll at 320 dark", w320 <= 0 && await visible(page, "#save-to-card-playground-btn"), w320);
  await page.locator("#playground-portrait-link").screenshot({ path: path.join(os.tmpdir(), "portrait-link-320-dark.png") });
  await dark.close();

  check("no uncaught page errors", pageErrors.length === 0, pageErrors.join(" | "));
  await browser.close();
  await stack.stop();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
