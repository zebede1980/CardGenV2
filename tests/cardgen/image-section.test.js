// Character Gen's Image section after the tidy-up: the portrait first, then
// Generate / Compare / Playground, one 🎨 Look dropdown (no Style Preset, Mood,
// custom style, Edit, Gen 4 or Local Forge), Steer, Model | Shape, ✏️ Prompt,
// then Upload / Paste / Web / Crop / History. Also: an old Style Preset and Mood
// turned into the same Look once, the Look kept for a new character, the Prompt
// Builder and the dropdown agreeing, and a tag model still getting an unedited
// preset's tags. Real proxy + real page in headless WebKit. See README.md.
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

const CARD = {
  name: "Mira Okafor",
  description: "# Mira Okafor's Profile\n\nMira Okafor keeps the lighthouse. Grey eyes, weathered hands, a yellow oilskin.",
  personality: "", scenario: "", firstMessage: "", cardType: "single",
};

(async () => {
  const stack = await start({ repo, stageDir: path.join(os.tmpdir(), "cardgen-test-stage-imgsection") });
  const { token, api, model } = stack;
  const setConfig = (image = {}) => api("POST", "/api/config", {
    ...stack.config,
    api: { ...stack.config.api, image: { ...stack.imageSettings({ models: ["fake-image", "fake-illustrious"] }), ...image } },
    app: { ...stack.config.app, enableImageGeneration: true, serverRuns: false },
  }, token);
  const serverImageConfig = async () => (await api("GET", "/api/config", undefined, token)).json?.api?.image || {};

  const browser = await webkit.launch();
  const pageErrors = [];
  const open = async (ctx) => {
    const page = await ctx.newPage();
    page.on("pageerror", (e) => pageErrors.push(e.message));
    await page.goto(stack.url + "/", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.app && window.app.storageReady === true, null, { timeout: 20000 });
    await page.evaluate(() => document.getElementById("tab-cardgen")?.click());
    await page.waitForSelector("#view-cardgen", { state: "visible" });
    await page.evaluate((card) => {
      window.app.currentCharacter = { ...card };
      window.app.showResultSection();
    }, CARD);
    return page;
  };
  const newContext = async ({ width = 390, dark = false } = {}) => {
    const ctx = await browser.newContext({ viewport: { width, height: 800 }, deviceScaleFactor: 2, hasTouch: true, colorScheme: dark ? "dark" : "light" });
    await ctx.addInitScript(([t, d]) => { try { localStorage.setItem("cardgen_auth_token", t); if (d) localStorage.setItem("theme", "dark"); } catch (_) {} }, [token, dark]);
    return ctx;
  };
  const lookState = (page) => page.evaluate(() => ({
    id: window.config.get("api.image.activeLookId") || "",
    look: JSON.parse(window.config.get("api.image.activeLook") || "null"),
    select: document.getElementById("character-look-select").value,
    selectText: document.getElementById("character-look-select").selectedOptions[0]?.textContent || "",
    summary: document.getElementById("character-look-summary").textContent,
    style: window.config.get("api.image.style") || "",
    mood: window.config.get("api.image.mood") || "",
    custom: window.config.get("api.image.customStyleText") || "",
  }));

  // ── An old Style Preset and Mood become the same Look, once ──
  for (const [label, legacy, expect] of [
    ["preset only", { style: "anime" }, (s) => s.id === "preset:anime" && s.look?.picks?.medium?.[0] === "Anime" && /cel shading/.test(s.look.extra) && s.selectText === "Anime"],
    ["preset + mood", { style: "realistic", mood: "dark-gothic" }, (s) => s.id === "custom" && s.look?.picks?.medium?.[0] === "Realistic / Photography"
      && s.look.picks.mood?.[0] === "Dark & gothic" && /Realistic \/ Photography · Dark & gothic/.test(s.selectText)],
    ["custom style", { style: "custom", customStyleText: "1920s travel poster" }, (s) => s.id === "custom" && s.look?.extra === "1920s travel poster"],
    ["mood with no match", { mood: "cyberpunk-neon" }, (s) => s.id === "custom" && /cyberpunk neon mood/.test(s.look?.extra || "")],
    ["nothing set", {}, (s) => s.id === "" && s.look === null && s.select === "" && /AI picks/.test(s.summary)],
  ]) {
    await setConfig({ activeLook: "", activeLookId: "", style: "", mood: "", customStyleText: "", ...legacy });
    const ctx = await newContext();
    const page = await open(ctx);
    const s = await lookState(page);
    check(`migration, ${label}: the Look matches`, expect(s), JSON.stringify(s));
    check(`migration, ${label}: the old fields are cleared`, !s.style && !s.mood && !s.custom, JSON.stringify(s));
    if (label === "preset + mood") {
      const stored = await until(async () => { const c = await serverImageConfig(); return c.activeLookId === "custom" && !c.style ? c : null; }, { what: "migrated config on the server" });
      check("migration is saved to the server", !!stored);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.app && window.app.storageReady === true, null, { timeout: 20000 });
      const again = await lookState(page);
      check("…and a reload keeps it without migrating again", again.id === "custom" && again.look?.picks?.mood?.[0] === "Dark & gothic", JSON.stringify(again));
    }
    await ctx.close();
  }

  // ── Layout at phone widths ──
  await setConfig({ activeLook: "", activeLookId: "", style: "", mood: "" });
  for (const [width, dark] of [[390, false], [320, true]]) {
    const tag = `${width}${dark ? " dark" : ""}`;
    const ctx = await newContext({ width, dark });
    const page = await open(ctx);
    const gone = await page.evaluate(() => ["image-style", "image-mood", "custom-image-style-input", "extract-style-btn", "image-edit-section",
      "edit-image-btn", "generate-four-prompts-btn", "local-forge-btn", "character-look-clear-btn"].filter((id) => document.getElementById(id)));
    check(`[${tag}] Style, Mood, custom style, Edit, Gen 4, Forge and ✕ are gone`, gone.length === 0, gone.join(", "));
    const inDrawer = await page.evaluate(() => !!document.getElementById("generate-image-final-btn").closest("details"));
    check(`[${tag}] Generate isn't inside a closed drawer`, !inDrawer);
    for (const id of ["#generate-image-final-btn", "#compare-models-btn", "#character-look-select", "#character-look-edit-btn", "#prompt-guidance",
      "#active-image-model", "#image-aspect-ratio", "#upload-image-btn", "#paste-image-btn", "#search-web-image-btn"]) {
      check(`[${tag}] ${id} shows without opening anything`, await page.locator(id).isVisible());
    }
    const order = await page.evaluate(() => {
      const ids = ["image-content", "image-buttons-row", "character-look-select", "prompt-guidance", "active-image-model", "image-prompt-editor", "image-source-row", "character-gallery-section"];
      const els = ids.map((id) => document.getElementById(id));
      return els.every((el, i) => i === 0 || (els[i - 1].compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
    });
    check(`[${tag}] portrait, Make, Look, Steer, Model, Prompt, Bring in, Gallery in that order`, order);
    const fit = await page.evaluate(() => {
      const rowLines = (id) => {
        const tops = new Set([...document.getElementById(id).children].filter((b) => b.offsetParent).map((b) => Math.round(b.getBoundingClientRect().top)));
        return tops.size;
      };
      const sec = document.querySelector(".image-preview").getBoundingClientRect();
      const over = [...document.querySelectorAll(".image-preview *")].filter((el) => el.offsetParent && el.getBoundingClientRect().right > sec.right + 1).map((el) => el.id || el.className || el.tagName);
      return { scroll: document.documentElement.scrollWidth - window.innerWidth, make: rowLines("image-buttons-row"), source: rowLines("image-source-row"), over: over.slice(0, 5) };
    });
    check(`[${tag}] no sideways scroll`, fit.scroll <= 0, JSON.stringify(fit));
    check(`[${tag}] nothing pokes out of the section`, fit.over.length === 0, JSON.stringify(fit.over));
    check(`[${tag}] Make is Generate on its own row, then the rest`, fit.make === 2, JSON.stringify(fit));
    check(`[${tag}] Bring in is at most two rows`, fit.source <= 2, JSON.stringify(fit));
    const fonts = await page.evaluate(() => ["character-look-select", "prompt-guidance", "active-image-model", "image-aspect-ratio"].map((id) => getComputedStyle(document.getElementById(id)).fontSize));
    check(`[${tag}] fields are 16px, so iOS doesn't zoom on tap`, fonts.every((f) => f === "16px"), fonts.join(", "));
    // With a portrait, 🎨 Playground, ✂️ Crop and 🕰️ History join the rows.
    const rows = await page.evaluate(() => {
      window.app.currentImageUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
      window.app.updateCropButtonVisibility();
      document.getElementById("image-history-btn").style.display = "";
      const lines = (id) => new Set([...document.getElementById(id).children].filter((b) => b.offsetParent).map((b) => Math.round(b.getBoundingClientRect().top))).size;
      return { make: lines("image-buttons-row"), source: lines("image-source-row"), scroll: document.documentElement.scrollWidth - window.innerWidth };
    });
    check(`[${tag}] with a portrait: Make is still two rows, Bring in two`, rows.make === 2 && rows.source <= 2 && rows.scroll <= 0, JSON.stringify(rows));
    await page.locator(".image-preview").screenshot({ path: path.join(os.tmpdir(), `image-section-${width}${dark ? "-dark" : ""}.png`) });
    // The Builder's first screen: 🎲 Surprise, 🔀 3 takes, ✨ Build prompt side by side.
    await page.click("#character-look-edit-btn");
    await page.waitForSelector('#prompt-builder:not([hidden]) [data-act="variations"]');
    const footer = await page.evaluate(() => [...document.querySelectorAll("#pb-footer button")].map((b) => {
      const r = b.getBoundingClientRect();
      return { t: b.textContent.trim(), left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), h: Math.round(r.height), clipped: b.scrollWidth > b.clientWidth + 1 };
    }));
    check(`[${tag}] Builder footer: three buttons on one line, none cut off`, footer.length === 3 && new Set(footer.map((b) => b.top)).size === 1
      && footer.every((b) => b.left >= 0 && b.right <= width && !b.clipped), JSON.stringify(footer));
    await page.screenshot({ path: path.join(os.tmpdir(), `image-section-builder-${width}${dark ? "-dark" : ""}.png`) });
    await page.evaluate(() => window.promptBuilder.close());
    await ctx.close();
  }

  // ── The Look dropdown, the Builder, the writer ──
  await setConfig({ activeLook: "", activeLookId: "", style: "", mood: "", looks: [{ id: "lk1", name: "My moody look", picks: { lighting: ["Candlelight"] }, extra: "", fromImage: "" }] });
  const ctx = await newContext();
  const page = await open(ctx);
  const groups = await page.evaluate(() => [...document.querySelectorAll("#character-look-select optgroup")].map((g) => g.label));
  check("the dropdown lists your looks, starters, your cards' looks and the presets", ["Your looks", "Starter looks", "From your cards", "Style presets"].every((g) => groups.includes(g)), groups.join(", "));

  await page.selectOption("#character-look-select", "preset:cinematic");
  let s = await lookState(page);
  check("picking a preset sets the Look", s.id === "preset:cinematic" && s.look?.picks?.medium?.[0] === "Cinematic" && /Cinematic/.test(s.summary), JSON.stringify(s));
  const stored = await until(async () => ((await serverImageConfig()).activeLookId === "preset:cinematic" ? true : null), { what: "look saved" });
  check("…and it's saved", !!stored);

  await page.click("#character-look-edit-btn");
  await page.waitForSelector("#prompt-builder:not([hidden]) #pb-look");
  check("✨ Build opens the Builder on the same look", (await page.evaluate(() => document.getElementById("pb-look").value)) === "preset:cinematic");
  check("the Builder offers 🔀 variations (Gen 4's replacement)", await page.locator('#prompt-builder [data-act="variations"]').isVisible());
  await page.evaluate(() => window.promptBuilder.close());

  await page.evaluate(() => window.app._applyCharacterBuild({ prompt: "an oil painting of a keeper", look: { name: "", picks: { medium: ["Oil painting"] }, extra: "", fromImage: "" }, lookId: "custom", subject: { direction: "" }, generate: false }));
  s = await lookState(page);
  check("a look changed in the Builder shows as Custom in the dropdown", s.select === "custom" && /^Custom:/.test(s.selectText) && /Oil painting/.test(s.summary), JSON.stringify(s));

  await page.selectOption("#character-look-select", "saved:lk1");
  s = await lookState(page);
  check("a saved look can be picked", s.id === "saved:lk1" && s.look?.picks?.lighting?.[0] === "Candlelight", JSON.stringify(s));

  // Draft prompt: the writer gets the Look, or "nothing chosen".
  const draft = async () => {
    const before = model.calls.length;
    await page.evaluate(() => { document.getElementById("custom-image-prompt").value = ""; document.getElementById("image-prompt-editor").open = true; });
    await page.click("#draft-prompt-btn");
    const call = await until(() => model.calls.slice(before).find((c) => c.kind === "image-prompt"), { what: "the prompt call" });
    await until(() => page.evaluate(() => document.getElementById("custom-image-prompt").value.length > 0), { what: "the drafted prompt" });
    return call.body.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
  };
  await page.fill("#prompt-guidance", "on the gallery rail at dawn");
  let text = await draft();
  check("📝 Draft sends the Look to the writer", /LOOK — the user chose these/.test(text) && /Candlelight/.test(text));
  check("…and the Steer text", /on the gallery rail at dawn/.test(text));
  await page.selectOption("#character-look-select", "");
  s = await lookState(page);
  check("✨ AI decides clears the Look", s.id === "" && s.look === null, JSON.stringify(s));
  text = await draft();
  check("…and the writer is told to choose", /LOOK — nothing chosen/.test(text) && !/STYLE —/.test(text));
  const counter = await page.evaluate(() => document.getElementById("prompt-char-count").textContent);
  check("the prompt counter counts to the box's real limit", /\/10000$/.test(counter), counter);

  // A new character keeps the Look (it used to reset the style to Realistic).
  await page.selectOption("#character-look-select", "builtin:studio-portrait");
  await page.evaluate(async () => {
    window.app.generateImage = async () => {};
    await window.app.generateNewCharacterImage();
  });
  s = await lookState(page);
  check("a new character keeps the Look", s.id === "builtin:studio-portrait" && !s.style, JSON.stringify(s));

  // A tag model gets an unedited preset's tags; a prose model and an edited look don't.
  const drawn = async (modelId) => {
    const before = model.calls.length;
    await page.evaluate((m) => window.apiHandler.generateImage(null, null, "1girl, lighthouse keeper, yellow oilskin, rain, masterpiece, best quality", m), modelId);
    return (await until(() => model.calls.slice(before).find((c) => c.kind === "image"), { what: "image call" })).body.prompt;
  };
  await page.selectOption("#character-look-select", "preset:realistic");
  let prompt = await drawn("fake-illustrious");
  check("tag model + preset look: the preset's tags are added", /DSLR photo/.test(prompt) && /85mm portrait lens/.test(prompt), prompt);
  check("…without repeating tags it already has", (prompt.match(/masterpiece/g) || []).length === 1, prompt);
  prompt = await drawn("fake-image");
  check("prose model + preset look: the prompt goes as written", !/DSLR/.test(prompt), prompt);
  await page.evaluate(() => window.app._applyCharacterBuild({ prompt: "x", look: { name: "", picks: { medium: ["Realistic / Photography"], mood: ["Tense"] }, extra: "", fromImage: "" }, lookId: "custom", subject: {}, generate: false }));
  prompt = await drawn("fake-illustrious");
  check("tag model + an edited look: nothing added", !/DSLR/.test(prompt), prompt);

  // 🎨 Playground and ✂️ Crop show once there's a portrait.
  await page.evaluate(() => {
    const c = document.createElement("canvas"); c.width = 60; c.height = 80;
    c.getContext("2d").fillRect(0, 0, 60, 80);
    const url = c.toDataURL("image/png");
    window.app.currentImageUrl = url;
    document.getElementById("image-content").innerHTML = window.imageGenerator.formatImageForDisplay(url);
    window.app.updateCropButtonVisibility?.();
  });
  await sleep(200);
  check("with a portrait: 🎨 Playground and ✂️ Crop show", await page.locator("#playground-edit-portrait-btn").isVisible() && await page.locator("#crop-image-btn").isVisible());
  await ctx.close();

  check("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
  await browser.close();
  await stack.stop();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
