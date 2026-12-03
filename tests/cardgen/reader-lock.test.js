// Story Writer's reader on the iPhone (2026-12-03), two bugs Joe hit:
//  1. 🔒 The app-lock PIN screen could be scrolled past: the lock sat at the top
//     of the open story and the whole story could be read under it. Now, while
//     locked, everything under the lock is invisible and the page can't scroll,
//     even if the lock itself is drawn in the wrong place.
//  2. The reader's bottom bar (narration, steer box, Continue) rode up the page
//     with the text. It is now fixed to the bottom of the visible screen, above
//     the iOS keyboard (a visualViewport stand-in), and the last passage stays
//     clear of it.
// The lock is also checked over Home, Character Gen and Roleplay Chat. Real page
// and real proxy (PIN routes) in headless WebKit at 390 px light and 320 px
// dark; Story Writer's backend (/api/sw/*) is faked with page.route. README.md.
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

const PIN = "4821";
const PARA = "The rain had not let up since noon, and the gutters ran like small rivers down the hill toward the station. ".repeat(6);
const NEW_PART = "A stranger held out an umbrella, and Mira took it without a word.";

function makeStory() {
  return {
    id: 7, title: "A long wet night", synopsis: "", characters: [], cards: [], is_autowritten: false,
    created_at: new Date().toISOString(),
    segments: Array.from({ length: 12 }, (_, i) => ({
      id: 100 + i, order_index: i, is_summary: false,
      content: `Part ${i + 1}. ${PARA}\n\n${PARA}`,
    })),
  };
}

// Story Writer's backend. /generate answers after `generateDelay` ms.
async function fakeStoryBackend(page, story, opts) {
  const sent = [];
  await page.route("**/api/sw/**", async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname.replace(/^\/api\/sw/, "");
    sent.push({ method: req.method(), path: p });
    const json = (data) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(data) });
    if (p === "/stories/") return json([story]);
    if (p === "/stories/7") return json(story);
    if (p === "/cards/") return json([]);
    if (p === "/generate") {
      await sleep(opts.generateDelay);
      const seg = { id: 100 + story.segments.length, order_index: story.segments.length, is_summary: false, content: NEW_PART };
      story.segments.push(seg);
      const sse = [{ type: "chunk", content: NEW_PART }, { type: "done", segment_id: seg.id }]
        .map((d) => `data: ${JSON.stringify(d)}\n\n`).join("");
      return route.fulfill({ status: 200, contentType: "text/event-stream", body: sse });
    }
    if (req.method() === "GET") return json(p.endsWith("/") ? [] : {});
    return json({});
  });
  return sent;
}

// Where the reader's bars and the last passage are, in viewport pixels.
const readerGeom = (page) => page.evaluate(() => {
  const r = (el) => { const b = el.getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom) }; };
  const cards = document.querySelectorAll("#sw-story-area .sw-segment-card");
  return {
    innerH: window.innerHeight,
    scrollY: Math.round(window.scrollY),
    maxScroll: Math.round(document.documentElement.scrollHeight - window.innerHeight),
    composer: r(document.getElementById("sw-composer")),
    topbar: r(document.querySelector("#sw-workspace-view .sw-topbar")),
    last: r(cards[cards.length - 1]),
  };
});

const scrollToSpot = (page, spot) => page.evaluate((spot) => {
  const max = document.documentElement.scrollHeight - window.innerHeight;
  window.scrollTo(0, spot === "top" ? 0 : spot === "middle" ? max / 2 : max);
}, spot).then(() => sleep(120));

async function checkBottomBar(page, tag, label) {
  for (const spot of ["top", "middle", "end"]) {
    await scrollToSpot(page, spot);
    const g = await readerGeom(page);
    check(`${tag}: ${label}: bottom bar at the bottom of the screen at the ${spot}`,
      Math.abs(g.composer.bottom - g.innerH) <= 1 && g.composer.top > g.innerH / 2, JSON.stringify(g));
    check(`${tag}: ${label}: top bar at the top of the screen at the ${spot}`, Math.abs(g.topbar.top) <= 1, JSON.stringify(g));
    if (spot === "middle") check(`${tag}: ${label}: the page really scrolled`, g.scrollY > 1000, JSON.stringify(g));
    if (spot === "end") {
      check(`${tag}: ${label}: the last passage ends above the bottom bar`, g.last.bottom <= g.composer.top + 1, JSON.stringify(g));
    }
  }
}

// iOS doesn't resize the page for the keyboard: visualViewport shrinks and may
// be panned down. Stand that in, and tell the page as Safari would.
const fakeKeyboard = (page, kb) => page.evaluate((kb) => {
  const vv = window.visualViewport;
  if (kb) {
    Object.defineProperty(vv, "height", { configurable: true, get: () => kb.height });
    Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => kb.offsetTop });
  } else {
    delete vv.height;
    delete vv.offsetTop;
  }
  vv.dispatchEvent(new Event("resize"));
}, kb).then(() => sleep(80));

const setDeviceLock = (page, username) => page.evaluate(([u, len]) => {
  localStorage.setItem("cardgen.appLock.v1", JSON.stringify({ on: true, user: u, after: 300, len }));
}, [username.toLowerCase(), PIN.length]);

const lockNow = (page) => page.evaluate(() => window.cardgenLock.lock()).then(() => sleep(150));

async function unlock(page) {
  await page.keyboard.type(PIN);
  await page.waitForFunction(() => !window.cardgenLock.isLocked(), null, { timeout: 8000 });
  await sleep(100);
}

// The lock covers the screen and is what any tap lands on; `under` (a
// selector inside the page underneath) is invisible; the page doesn't scroll.
async function checkLockCovers(page, tag, where, under) {
  const s = await page.evaluate((under) => {
    const lock = document.getElementById("app-lock");
    const b = lock.getBoundingClientRect();
    const W = window.innerWidth, H = window.innerHeight;
    const pts = [[W / 2, H / 2], [8, 8], [W - 8, 8], [8, H - 8], [W - 8, H - 8], [W / 2, H - 30]];
    const hits = pts.map(([x, y]) => lock.contains(document.elementFromPoint(x, y)));
    const els = Array.from(document.querySelectorAll(under)).slice(0, 5);
    return {
      shown: !lock.hidden && getComputedStyle(lock).display !== "none",
      rect: [Math.round(b.left), Math.round(b.top), Math.round(b.width), Math.round(b.height)], W, H,
      hits,
      underCount: els.length,
      underVisible: els.filter((e) => getComputedStyle(e).visibility !== "hidden").length,
      bg: getComputedStyle(lock).backgroundColor,
    };
  }, under);
  check(`${tag}: ${where}: the lock is up and covers the whole screen`,
    s.shown && s.rect[0] === 0 && s.rect[1] === 0 && s.rect[2] === s.W && s.rect[3] === s.H, JSON.stringify(s));
  check(`${tag}: ${where}: every tap lands on the lock`, s.hits.every(Boolean), JSON.stringify(s.hits));
  check(`${tag}: ${where}: the lock is opaque`, /^rgb\(/.test(s.bg) || /, 1\)$/.test(s.bg), s.bg);
  check(`${tag}: ${where}: what's under it is invisible`, s.underCount > 0 && s.underVisible === 0, JSON.stringify(s));

  const y0 = await page.evaluate(() => window.scrollY);
  await page.mouse.move(Math.floor(s.W / 2), Math.floor(s.H / 2));
  await page.mouse.wheel(0, 1500);
  await sleep(250);
  const touch = await page.evaluate((under) => {
    const target = document.querySelector(under) || document.body;
    const e = new Event("touchmove", { bubbles: true, cancelable: true });
    target.dispatchEvent(e);
    return e.defaultPrevented;
  }, under);
  const y1 = await page.evaluate(() => window.scrollY);
  check(`${tag}: ${where}: a wheel doesn't scroll the page under the lock`, y1 === y0, `${y0} → ${y1}`);
  check(`${tag}: ${where}: a finger drag on the page is refused`, touch);
}

async function run(browser, stack, { width, height, dark }) {
  const tag = `${width}${dark ? " dark" : ""}`;
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 3, hasTouch: true, serviceWorkers: "block", colorScheme: dark ? "dark" : "light" });
  await ctx.addInitScript(([t, dark]) => {
    try {
      localStorage.setItem("cardgen_auth_token", t);
      localStorage.removeItem("cardgen.appLock.v1");
      localStorage.removeItem("cardgen.storyReader.v1");
      if (dark) localStorage.setItem("theme", "dark");
    } catch (_) {}
  }, [stack.token, dark]);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const story = makeStory();
  const opts = { generateDelay: 200 };
  const sent = await fakeStoryBackend(page, story, opts);
  await page.goto(stack.url + "/", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.storyWriterApp && window.cardgenLock && document.getElementById("tab-storywriter"), null, { timeout: 20000 });
  await sleep(300);
  check(`${tag}: the app rendered (not a blank or login page)`, await page.evaluate(() => {
    const b = document.getElementById("tab-storywriter").getBoundingClientRect();
    return b.width > 0 && b.height > 0 && !window.cardgenLock.isLocked();
  }));

  // ── Open a long story ──
  await page.click("#tab-storywriter");
  await page.evaluate(() => window.storyWriterApp.openStory(7));
  await page.waitForFunction(() => document.querySelectorAll("#sw-story-area .sw-segment-card").length === 12, null, { timeout: 10000 });
  await sleep(200);
  check(`${tag}: the reader is open with a long story`, await page.evaluate(() =>
    document.getElementById("sw-workspace-view").classList.contains("sw-reader-open")
    && document.documentElement.scrollHeight > window.innerHeight * 5));

  // ── Bug 2: the bottom bar ──
  await checkBottomBar(page, tag, "plain");
  await page.screenshot({ path: path.join(os.tmpdir(), `reader-lock-end-${width}${dark ? "-dark" : ""}.png`) });

  // What a modal leaves behind when it doesn't restore the page: this made
  // <body> its own scroll container, and the sticky bar rode up with the text.
  await page.evaluate(() => { document.body.style.overflow = "hidden"; });
  await checkBottomBar(page, tag, "with a modal's overflow left on <body>");
  await page.evaluate(() => { document.body.style.overflow = ""; });

  // The iOS keyboard, open in the steer box.
  await scrollToSpot(page, "middle");
  await page.focus("#sw-steering");
  const kbH = Math.round(height * 0.55);
  await fakeKeyboard(page, { height: kbH, offsetTop: 0 });
  let g = await readerGeom(page);
  check(`${tag}: keyboard up: the bar sits on top of the keyboard`, Math.abs(g.composer.bottom - kbH) <= 1, JSON.stringify({ kbH, g }));
  check(`${tag}: keyboard up: the steer box is on screen`, await page.evaluate((kbH) => {
    const b = document.getElementById("sw-steering").getBoundingClientRect();
    return b.top >= 0 && b.bottom <= kbH && b.height > 0;
  }, kbH));
  // Safari also pans the visible area down the page.
  await fakeKeyboard(page, { height: kbH, offsetTop: 90 });
  g = await readerGeom(page);
  check(`${tag}: keyboard up, view panned: the bar follows the visible bottom`, Math.abs(g.composer.bottom - (kbH + 90)) <= 1, JSON.stringify(g));
  check(`${tag}: keyboard up: the passage action rows lift with it`, await page.evaluate(() =>
    getComputedStyle(document.getElementById("sw-workspace-view")).getPropertyValue("--sw-kb-offset").trim()) !== "0px");
  await page.evaluate(() => document.activeElement?.blur());
  await fakeKeyboard(page, null);
  g = await readerGeom(page);
  check(`${tag}: keyboard down: the bar is back at the bottom`, Math.abs(g.composer.bottom - g.innerH) <= 1, JSON.stringify(g));
  const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check(`${tag}: no sideways scroll`, sideways <= 0, String(sideways));

  // ── Bug 1: the lock over the open story ──
  await setDeviceLock(page, stack.username);
  await scrollToSpot(page, "middle");
  const readingAt = await page.evaluate(() => Math.round(window.scrollY));
  await lockNow(page);
  check(`${tag}: story: locked`, await page.evaluate(() => window.cardgenLock.isLocked()));
  await checkLockCovers(page, tag, "story, middle", "#sw-story-area .sw-segment-text");
  check(`${tag}: story: the reader's bars are invisible too`, await page.evaluate(() =>
    ["#sw-composer", "#sw-workspace-view .sw-topbar", "#sw-steering"].every((s) => getComputedStyle(document.querySelector(s)).visibility === "hidden")));
  // What Joe did: scroll to the top of the story, then down it.
  for (const spot of ["top", "end"]) {
    await scrollToSpot(page, spot);
    await checkLockCovers(page, tag, `story, scrolled to the ${spot}`, "#sw-story-area .sw-segment-text");
  }
  await page.screenshot({ path: path.join(os.tmpdir(), `reader-lock-locked-${width}${dark ? "-dark" : ""}.png`) });

  // If iOS draws the lock in the page instead of over the screen (what Joe
  // saw), the screen still shows none of the story.
  await page.evaluate(() => { document.getElementById("app-lock").style.position = "absolute"; });
  await scrollToSpot(page, "middle");
  const leak = await page.evaluate(() => {
    const W = window.innerWidth, H = window.innerHeight;
    const lock = document.getElementById("app-lock");
    return [[W / 2, H / 2], [20, 60], [W - 20, H - 20]].map(([x, y]) => {
      const el = document.elementFromPoint(x, y);
      return !el || el === document.documentElement || el === document.body || lock.contains(el) ? null : (el.id || el.className || el.tagName);
    }).filter(Boolean);
  });
  check(`${tag}: lock drawn in the page: nothing of the story shows on screen`, leak.length === 0, JSON.stringify(leak));
  await page.evaluate(() => { document.getElementById("app-lock").style.position = ""; });
  await page.evaluate((y) => window.scrollTo(0, y), readingAt);

  await unlock(page);
  const after = await page.evaluate(() => ({
    hidden: document.getElementById("app-lock").hidden,
    cls: document.documentElement.classList.contains("al-locked"),
    vis: getComputedStyle(document.querySelector("#sw-story-area .sw-segment-text")).visibility,
    y: Math.round(window.scrollY),
  }));
  check(`${tag}: unlocked: the story is back`, after.hidden && !after.cls && after.vis === "visible", JSON.stringify(after));
  check(`${tag}: unlocked: still at the same place in the story`, Math.abs(after.y - readingAt) <= 2, `${readingAt} → ${after.y}`);
  check(`${tag}: unlocked: finger drags scroll again (no listener left behind)`, !(await page.evaluate(() => {
    const e = new Event("touchmove", { bubbles: true, cancelable: true });
    document.querySelector("#sw-story-area .sw-segment-text").dispatchEvent(e);
    return e.defaultPrevented;
  })));
  const y2 = await page.evaluate(() => window.scrollY);
  await page.mouse.wheel(0, 600);
  await sleep(250);
  check(`${tag}: unlocked: the wheel scrolls the story again`, (await page.evaluate(() => window.scrollY)) > y2);
  await checkBottomBar(page, tag, "after unlocking");

  // Locking pauses nothing: a part being written carries on behind the lock.
  opts.generateDelay = 1500;
  await page.fill("#sw-steering", "");
  const gensBefore = sent.filter((r) => r.path === "/generate").length;
  await page.click("#sw-generate-btn");
  await sleep(200);
  await lockNow(page);
  await sleep(2200);
  await unlock(page);
  await page.waitForFunction(() => !window.storyWriterApp.isFetchingLLM, null, { timeout: 8000 }).catch(() => {});
  const gens = sent.filter((r) => r.path === "/generate").length - gensBefore;
  check(`${tag}: a part written while locked arrives, sent once`, gens === 1 && await page.evaluate((t) =>
    document.getElementById("sw-story-area").textContent.includes(t), NEW_PART), `generate calls: ${gens}`);
  opts.generateDelay = 200;

  // ── The lock over other views ──
  await page.evaluate(() => document.getElementById("sw-back-btn")?.click());
  await sleep(200);

  await page.click("#tab-home");
  await sleep(300);
  await lockNow(page);
  await checkLockCovers(page, tag, "Home", "#view-home, #view-home *");
  await unlock(page);

  await page.click("#tab-cardgen");
  await sleep(300);
  await lockNow(page);
  await checkLockCovers(page, tag, "Character Gen", "#view-cardgen, #view-cardgen textarea");
  await unlock(page);

  await page.click("#tab-roleplaychat");
  await sleep(300);
  await page.evaluate(() => window.roleplayChatHandler.showChatView());
  await sleep(200);
  check(`${tag}: Roleplay Chat's fixed shell is up`, await page.evaluate(() =>
    document.body.classList.contains("chat-in-chat") && getComputedStyle(document.getElementById("view-roleplaychat")).position === "fixed"));
  await lockNow(page);
  await checkLockCovers(page, tag, "Roleplay Chat", "#view-roleplaychat, #view-roleplaychat *");
  await unlock(page);
  await page.evaluate(() => window.roleplayChatHandler.showLobby());

  check(`${tag}: no page errors`, errors.length === 0, errors.join(" | "));
  await ctx.close();
}

(async () => {
  const stack = await start({ repo, stageDir: path.join(os.tmpdir(), "cardgen-test-stage-reader-lock") });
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
