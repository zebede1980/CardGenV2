// Character Gen's 📋 Paste (portrait) modal on a phone: the 📋 Paste from
// clipboard button (navigator.clipboard.read, stubbed), the press-and-hold box,
// a desktop Ctrl+V; and that the page's other paste fields still take their own
// pastes with the modal closed. Real page in headless WebKit. See README.md.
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

// In the page: a small PNG File, and a paste event carrying it (or text) on an
// element. The handlers only read clipboardData.files / .items.
const HELPERS = () => {
  window.__pngFile = async (name = "pasted.png") => {
    const c = document.createElement("canvas");
    c.width = 64; c.height = 80;
    const g = c.getContext("2d");
    g.fillStyle = "#c33"; g.fillRect(0, 0, 64, 80);
    const blob = await new Promise((r) => c.toBlob(r, "image/png"));
    return new File([blob], name, { type: "image/png" });
  };
  window.__paste = async (selector, kind) => {
    const el = typeof selector === "string" ? document.querySelector(selector) : selector;
    const file = kind === "image" ? await window.__pngFile() : null;
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: {
      files: file ? [file] : [],
      items: file ? [{ kind: "file", type: file.type, getAsFile: () => file }] : [{ kind: "string", type: "text/plain", getAsFile: () => null }],
      getData: () => (file ? "" : "some text"),
    } });
    el.focus?.();
    el.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
  window.__clipboard = (mode) => {
    const read = async () => {
      if (mode === "denied") throw new DOMException("not allowed", "NotAllowedError");
      if (mode === "text") return [{ types: ["text/plain"], getType: async () => new Blob(["hi"], { type: "text/plain" }) }];
      const file = await window.__pngFile();
      return [{ types: ["text/html", "image/png"], getType: async (t) => (t === "image/png" ? file : new Blob([""], { type: t })) }];
    };
    window.__clipboardReads = 0;
    Object.defineProperty(navigator.clipboard, "read", { configurable: true, value: () => { window.__clipboardReads++; return read(); } });
  };
};

(async () => {
  const stack = await start({ repo, stageDir: path.join(os.tmpdir(), "cardgen-test-stage-paste") });
  const { token, api, model } = stack;
  await api("POST", "/api/config", { ...stack.config, app: { ...stack.config.app, enableImageGeneration: true } }, token);
  const browser = await webkit.launch();
  const pageErrors = [];
  const open = async (context) => {
    const page = await context.newPage();
    page.on("pageerror", (e) => pageErrors.push(e.message));
    await page.goto(stack.url + "/", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.app && window.app.storageReady === true, null, { timeout: 20000 });
    await page.evaluate(HELPERS);
    await page.evaluate(() => document.getElementById("tab-cardgen")?.click());
    await page.waitForSelector("#view-cardgen", { state: "visible" });
    await page.evaluate(() => {
      window.app.currentCharacter = { name: "Testy", description: "x", personality: "", scenario: "", firstMessage: "" };
    });
    return page;
  };
  const modalOpen = (page) => page.evaluate(() => document.getElementById("paste-image-modal").style.display === "flex");
  const openModal = (page) => page.evaluate(() => document.getElementById("paste-image-btn").click());
  const previewShown = (page) => page.evaluate(() => document.getElementById("paste-modal-preview-wrap").style.display === "flex"
    && !document.getElementById("paste-modal-submit-btn").disabled);
  const toast = (page) => page.evaluate(() => [...document.querySelectorAll(".notification, .toast, [class*=notification]")].map((n) => n.textContent).join(" | "));

  for (const [width, dark] of [[390, false], [320, true]]) {
    const ctx = await browser.newContext({ viewport: { width, height: 760 }, deviceScaleFactor: 2, hasTouch: true, colorScheme: dark ? "dark" : "light" });
    await ctx.addInitScript((t) => { try { localStorage.setItem("cardgen_auth_token", t); } catch (_) {} }, token);
    if (dark) await ctx.addInitScript(() => { try { localStorage.setItem("theme", "dark"); } catch (_) {} });
    const page = await open(ctx);
    const tag = `${width}${dark ? " dark" : ""}`;

    await openModal(page);
    check(`[${tag}] 📋 Paste opens the modal`, await modalOpen(page));
    check(`[${tag}] 📋 Paste from clipboard is offered`, await page.locator("#paste-modal-clipboard-btn").isVisible());
    check(`[${tag}] the press-and-hold box is offered`, await page.locator("#paste-modal-zone").isVisible());
    const box = await page.locator("#paste-image-modal > div").boundingBox();
    check(`[${tag}] the modal fits the screen`, box && box.x >= 0 && box.x + box.width <= width && box.y >= 0, JSON.stringify(box));
    const btnBox = await page.locator("#paste-modal-clipboard-btn").boundingBox();
    check(`[${tag}] the paste button is a big target`, btnBox && btnBox.height >= 44, JSON.stringify(btnBox));
    const zoneFont = await page.evaluate(() => getComputedStyle(document.getElementById("paste-modal-zone")).fontSize);
    check(`[${tag}] the box is 16px, so iOS doesn't zoom on tap`, zoneFont === "16px", zoneFont);
    await page.screenshot({ path: path.join(os.tmpdir(), `paste-modal-${width}${dark ? "-dark" : ""}.png`) });

    if (width === 390) {
      // The button: an image on the clipboard.
      await page.evaluate(() => window.__clipboard("image"));
      await page.click("#paste-modal-clipboard-btn");
      await page.waitForFunction(() => document.getElementById("paste-modal-preview-wrap").style.display === "flex", null, { timeout: 5000 });
      check("📋 Paste from clipboard reads the clipboard once", (await page.evaluate(() => window.__clipboardReads)) === 1);
      check("…and shows the picture with Set Portrait ready", await previewShown(page));
      check("…as an image file", /clipboard\.png/.test(await page.textContent("#paste-modal-file-info")), await page.textContent("#paste-modal-file-info"));
      await page.click("#paste-modal-submit-btn");
      await page.waitForFunction(() => !!document.querySelector("#image-content img.generated-image"), null, { timeout: 5000 });
      check("Set Portrait makes it the portrait and closes the modal", !(await modalOpen(page))
        && (await page.evaluate(() => window.app.currentImageUrl || "")).startsWith("blob:"));

      // Text on the clipboard, or the Paste bubble dismissed.
      await openModal(page);
      check("reopening starts empty", !(await previewShown(page)) && await page.locator("#paste-modal-clipboard-btn").isVisible());
      await page.evaluate(() => window.__clipboard("text"));
      await page.click("#paste-modal-clipboard-btn");
      await sleep(300);
      check("no picture on the clipboard: says so, no preview", !(await previewShown(page)) && /no picture on the clipboard/i.test(await toast(page)), await toast(page));
      await page.evaluate(() => window.__clipboard("denied"));
      await page.click("#paste-modal-clipboard-btn");
      await sleep(300);
      check("Paste refused: says so, no preview", !(await previewShown(page)) && /wasn't allowed/i.test(await toast(page)), await toast(page));

      // The press-and-hold box.
      const placeholder = await page.inputValue("#paste-modal-zone");
      const prevented = await page.evaluate(() => window.__paste("#paste-modal-zone", "image"));
      await sleep(100);
      check("a paste into the box shows the picture", prevented && await previewShown(page));
      check("…and the box keeps its wording", (await page.inputValue("#paste-modal-zone")) === placeholder);
      await page.click("#paste-modal-cancel-btn");
      await openModal(page);
      await page.fill("#paste-modal-zone", "stray text");
      await page.evaluate(() => window.__paste("#paste-modal-zone", "text"));
      await sleep(100);
      check("a text paste into the box: no preview, box reset", !(await previewShown(page)) && (await page.inputValue("#paste-modal-zone")) === placeholder);

      // Desktop: Ctrl+V with focus anywhere in the modal.
      await page.evaluate(() => window.__paste(document.body, "image"));
      await sleep(100);
      check("Ctrl+V anywhere while open still works", await previewShown(page));
      await page.keyboard.press("Escape");
      check("Escape closes it", !(await modalOpen(page)));

      // ── The other paste fields, modal closed ──────────────────────────────
      const visionBefore = model.calls.length;
      await page.evaluate(() => window.__paste("#reference-paste-zone", "image"));
      await page.waitForFunction(() => (window.app.referenceImageDataUrl || "").startsWith("data:image/"), null, { timeout: 10000 });
      check("Reference image paste zone still takes a picture", true);
      check("…and the portrait modal stayed shut", !(await modalOpen(page)));
      check("…and its picture went to the vision model", await (async () => {
        for (let i = 0; i < 100; i++) {
          if (model.calls.slice(visionBefore).some((c) => JSON.stringify(c.body.messages || "").includes("image_url"))) return true;
          await sleep(100);
        }
        return false;
      })());

      await page.evaluate(() => {
        window.__styleFiles = 0;
        window.app.handleStyleImageFile = async () => { window.__styleFiles++; };
      });
      await page.evaluate(() => window.__paste("#custom-image-style-input", "image"));
      check("Custom style field still takes a picture", (await page.evaluate(() => window.__styleFiles)) === 1);

      await page.evaluate(() => {
        window.__galleryAdds = 0;
        window.app.currentCardId = "card-1";
        window.app._addCharacterGalleryImage = async () => { window.__galleryAdds++; };
        window.app._renderGalleryInstructionInputs();
      });
      await page.evaluate(() => window.__paste(".gallery-instruction-input", "image"));
      await sleep(100);
      check("Gallery instruction box still takes a picture", (await page.evaluate(() => window.__galleryAdds)) === 1);
      const textPrevented = await page.evaluate(() => window.__paste(".gallery-instruction-input", "text"));
      check("…and lets a text paste through", !textPrevented);

      await page.evaluate(() => document.getElementById("tab-playground")?.click());
      await page.waitForSelector("#view-playground", { state: "visible" });
      await page.evaluate(() => window.__paste("#playground-drop-zone", "image"));
      await page.waitForFunction(() => (window.app.playgroundImageUrl || "").startsWith("data:image/"), null, { timeout: 10000 });
      check("Playground drop zone still takes a picture", true);
      await page.evaluate(() => window.__paste("#combine-image2-paste-zone", "image"));
      await page.waitForFunction(() => (window.app.combineImage2Url || "").startsWith("data:image/"), null, { timeout: 10000 });
      check("Playground Combine's second picture still takes a paste", true);
    }
    await ctx.close();
  }

  // A browser that can't read pictures from the clipboard: only the box.
  const ctx = await browser.newContext({ viewport: { width: 390, height: 760 } });
  await ctx.addInitScript((t) => {
    try { localStorage.setItem("cardgen_auth_token", t); } catch (_) {}
    try { Object.defineProperty(navigator.clipboard, "read", { configurable: true, value: undefined }); } catch (_) {}
  }, token);
  const page = await open(ctx);
  await openModal(page);
  check("no clipboard.read: the button is hidden, the box is there", !(await page.locator("#paste-modal-clipboard-btn").isVisible())
    && await page.locator("#paste-modal-zone").isVisible());
  await ctx.close();

  check("no uncaught page errors", pageErrors.length === 0, pageErrors.join(" | "));
  await browser.close();
  await stack.stop();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
