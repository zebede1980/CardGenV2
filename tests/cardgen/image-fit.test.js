// A big picture fits the window on a computer (2026-12-07). Character Gen's
// portrait and the Playground's working image were drawn at the column's full
// width, so a tall picture ran past the bottom of the window. From 769 px wide
// a picture is held to 70% of the window's height (shape kept, never enlarged);
// phones keep full width. Real page and proxy in headless WebKit at 1280×800,
// 1920×1080, 1024×640 and 390×844. README.md.
const os = require("os");
const path = require("path");
const { webkit } = require(process.env.PLAYWRIGHT_CORE || "playwright-core");
const { start, sleep } = require("./stack");

const repo = path.resolve(__dirname, "..", "..");
let failed = 0, passed = 0;
const check = (name, ok, detail = "") => {
  if (ok) { passed++; console.log("ok   " + name); }
  else { failed++; console.log("FAIL " + name + (detail ? "\n     " + String(detail).slice(0, 500) : "")); }
};

// A picture of a given size, drawn in the page.
const makePicture = (page, w, h) => page.evaluate(([w, h]) => {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const g = c.getContext("2d");
  g.fillStyle = "#4060a0"; g.fillRect(0, 0, w, h);
  g.fillStyle = "#f0c040"; g.fillRect(w * 0.25, h * 0.25, w * 0.5, h * 0.5);
  return c.toDataURL("image/png");
}, [w, h]);

const box = (page, sel) => page.evaluate((sel) => {
  const el = document.querySelector(sel);
  const b = el.getBoundingClientRect();
  const col = (el.closest("#image-content") || el.closest("#playground-image-preview").parentElement);
  const cs = getComputedStyle(col);
  const colW = col.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  return { w: Math.round(b.width), h: Math.round(b.height), nw: el.naturalWidth, nh: el.naturalHeight, H: window.innerHeight, colW: Math.round(colW) };
}, sel);

const imgLoaded = (page, sel) => page.waitForFunction((sel) => {
  const i = document.querySelector(sel);
  return i && i.complete && i.naturalWidth > 0;
}, sel, { timeout: 10000 });

async function showPortrait(page, url) {
  await page.evaluate(() => document.getElementById("tab-cardgen")?.click());
  await sleep(200);
  await page.evaluate((url) => {
    // The panel is hidden until a card is open: show everything up to it.
    for (let el = document.getElementById("image-content"); el && el !== document.body; el = el.parentElement) {
      if (getComputedStyle(el).display === "none") el.style.display = "block";
    }
    document.getElementById("image-content").innerHTML =
      `<div class="image-container"><img src="${url}" alt="Character portrait" class="generated-image"></div>`;
  }, url);
  await imgLoaded(page, "#image-content .generated-image");
  await sleep(50);
}

async function showPlayground(page, url) {
  await page.evaluate(() => document.getElementById("tab-playground")?.click());
  await sleep(200);
  await page.evaluate((url) => { window.app.playgroundImageUrl = url; window.app.updatePlaygroundImagePreview(url); }, url);
  await imgLoaded(page, "#playground-image-preview img");
  await sleep(50);
}

const shapeKept = (b) => Math.abs(b.w / b.h - b.nw / b.nh) < 0.02;

async function run(browser, stack, { width, height, dark, phone }) {
  const tag = `${width}×${height}${dark ? " dark" : ""}`;
  const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: !!phone, serviceWorkers: "block", colorScheme: dark ? "dark" : "light" });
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
  await page.goto(stack.url + "/", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.app && window.app.storageReady === true, null, { timeout: 20000 });
  check(`${tag}: the app rendered (not a blank or login page)`, await page.evaluate(() => {
    const b = document.getElementById("tab-playground").getBoundingClientRect();
    return b.width > 0 && b.height > 0;
  }));

  const tall = await makePicture(page, 1024, 1536);
  const wide = await makePicture(page, 1920, 1080);
  const small = await makePicture(page, 320, 320);

  for (const [where, show, sel] of [
    ["Character Gen", showPortrait, "#image-content .generated-image"],
    ["Playground", showPlayground, "#playground-image-preview img"],
  ]) {
    await show(page, tall);
    let b = await box(page, sel);
    if (phone) {
      check(`${tag}: ${where}: a tall picture still fills the width on a phone`, Math.abs(b.w - b.colW) <= 2 && shapeKept(b), JSON.stringify(b));
    } else {
      check(`${tag}: ${where}: a tall picture fits in 70% of the window`, b.h <= Math.ceil(b.H * 0.7) + 1 && b.h >= b.H * 0.6, JSON.stringify(b));
      check(`${tag}: ${where}: a tall picture keeps its shape`, shapeKept(b), JSON.stringify(b));
      await page.evaluate((sel) => document.querySelector(sel).scrollIntoView({ block: "center" }), sel);
      const seen = await page.evaluate((sel) => {
        const r = document.querySelector(sel).getBoundingClientRect();
        return r.top >= 0 && r.bottom <= window.innerHeight;
      }, sel);
      check(`${tag}: ${where}: the whole tall picture can be on screen at once`, seen);
      await page.screenshot({ path: path.join(os.tmpdir(), `image-fit-${where.replace(/ /g, "")}-${width}.png`) });
    }

    await show(page, wide);
    b = await box(page, sel);
    check(`${tag}: ${where}: a wide picture fits the column and the window`, b.h <= Math.ceil(b.H * 0.7) + 1 && shapeKept(b), JSON.stringify(b));

    await show(page, small);
    b = await box(page, sel);
    if (phone && where === "Playground") {
      check(`${tag}: ${where}: a small picture fills the width on a phone, as before`, Math.abs(b.w - b.colW) <= 2, JSON.stringify(b));
    } else if (!phone) {
      check(`${tag}: ${where}: a small picture isn't enlarged`, b.w === 320 && b.h === 320, JSON.stringify(b));
    }
  }

  if (!phone) {
    const pg = await page.evaluate(() => {
      const p = document.getElementById("playground-image-preview").getBoundingClientRect();
      const i = document.querySelector("#playground-image-preview img").getBoundingClientRect();
      return { frameW: Math.round(p.width), imgW: Math.round(i.width) };
    });
    check(`${tag}: Playground: the frame hugs the picture (🔍 on its corner)`, Math.abs(pg.frameW - pg.imgW) <= 2, JSON.stringify(pg));
  }
  const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check(`${tag}: no sideways scroll`, sideways <= 0, String(sideways));
  check(`${tag}: no page errors`, errors.length === 0, errors.join(" | "));
  await ctx.close();
}

(async () => {
  const stack = await start({ repo, stageDir: path.join(os.tmpdir(), "cardgen-test-stage-image-fit") });
  const browser = await webkit.launch();
  try {
    await run(browser, stack, { width: 1280, height: 800 });
    await run(browser, stack, { width: 1920, height: 1080, dark: true });
    await run(browser, stack, { width: 1024, height: 640 });
    await run(browser, stack, { width: 390, height: 844, phone: true });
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
