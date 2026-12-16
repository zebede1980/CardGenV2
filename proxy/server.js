const express = require("express");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const fetch = require("node-fetch");
require("dotenv").config({ path: "../.env" });

const fs = require("fs");
const fsPromises = require("fs").promises;
const path = require("path");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");


// Read a positive integer from the environment, falling back when unset or
// nonsense. Declared up here because module-level constants below (stored-image
// limits, job limits) evaluate at load time and would hit the temporal dead
// zone if this lived further down the file.
const envInt = (name, fallback) => {
  const raw = process.env[name];
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

// ── Auth configuration ────────────────────────────────────────────────────────
const JWT_SECRET = process.env.JWT_SECRET || "cardgen-default-secret-change-me";
const JWT_EXPIRES_IN = "30d";
const BCRYPT_ROUNDS = 12;
const INTERNAL_API_SECRET = process.env.INTERNAL_API_SECRET || "";

if (!process.env.JWT_SECRET) {
  console.warn("⚠️  JWT_SECRET not set — using insecure default. Set JWT_SECRET in your environment.");
}
if (!process.env.INTERNAL_API_SECRET) {
  console.warn("⚠️  INTERNAL_API_SECRET not set — backend calls will be rejected. Set INTERNAL_API_SECRET in your environment.");
}
const app = express();
const PORT = process.env.PORT || 2426;

// Allowed CORS origins — set FRONTEND_URL in .env to your public domain.
const allowedOrigins = [
  ...new Set([
    "http://localhost:2427",
    "http://127.0.0.1:2427",
    process.env.FRONTEND_URL,
  ].filter(Boolean)),
];

/**
 * Marks a 401 as being about *this app's* session, not some upstream provider's
 * credentials. The browser's authFetch clears the token and bounces the user to
 * the login screen on 401 — so an upstream API rejecting our key would log the
 * user out of CardGen, which is exactly what happened with TTS. Only responses
 * carrying this header should be treated as a session failure.
 */
const SESSION_EXPIRED_HEADER = "X-Session-Expired";

// Enable CORS for the listed origins only.
app.use(
  cors({
    origin: (origin, callback) => {
      // Allow server-to-server requests (no Origin header) and matched origins.
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        callback(new Error(`CORS: origin '${origin}' not allowed`));
      }
    },
    credentials: true,
    // Without this the browser hides the header on cross-origin replies, and a
    // genuinely expired session would stop redirecting to login.
    exposedHeaders: [SESSION_EXPIRED_HEADER],
  }),
);

// ── Rate limiting — brute-force protection for auth endpoints ─────────────────
const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15-minute window
  max: 15,                   // max 15 attempts per IP per window
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many attempts from this IP, please try again in 15 minutes." },
});

// Increase payload limits for vision requests that include base64 images.
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

// Local Server-Side Storage Configuration
const DATA_DIR = path.join(__dirname, "data");
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

async function readJsonStore(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      const data = await fsPromises.readFile(filePath, "utf8");
      return JSON.parse(data);
    }
  } catch (e) {
    console.error(`Error reading ${filePath}:`, e);
  }
  return [];
}

async function writeJsonStore(filePath, data) {
  await fsPromises.writeFile(filePath, JSON.stringify(data, null, 2));
}

// Per-file mutex — ensures concurrent writes to the same JSON file are
// serialised rather than racing. Uses a promise chain per filename.
const writeLocks = new Map();

function withFileLock(filename, fn) {
  const current = writeLocks.get(filename) || Promise.resolve();
  const next = current.then(fn).catch((err) => {
    console.error(`Error in locked write for ${filename}:`, err);
    throw err;
  });
  // Store only a never-rejecting tail so the chain doesn't stall on error.
  writeLocks.set(filename, next.catch(() => { }));
  return next;
}

// ── User account helpers ──────────────────────────────────────────────────────

const USERS_FILE = path.join(DATA_DIR, "users.json");

async function readUsers() {
  try {
    if (fs.existsSync(USERS_FILE)) {
      const data = await fsPromises.readFile(USERS_FILE, "utf8");
      return JSON.parse(data);
    }
  } catch (e) {
    console.error("Error reading users.json:", e);
  }
  return [];
}

async function writeUsers(users) {
  await fsPromises.writeFile(USERS_FILE, JSON.stringify(users, null, 2));
}

function getUserDataDir(userId) {
  const dir = path.join(DATA_DIR, "users", String(userId));
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

// ── Stored image validation ───────────────────────────────────────────────────
// Every route that persists an image takes a data: URL from the browser and
// writes its MIME type to a sidecar .mime file, which is later handed straight
// back as the response Content-Type. Without an allowlist that makes the store
// a same-origin file host: a data:text/html payload would be served as HTML
// from the app's own origin, with access to the session token in localStorage.
// The stored bytes are also uncapped without this, so one request could fill
// the disk.
const ALLOWED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
]);

// 4/3 of the byte size, so this is roughly a 24 MB image.
const MAX_STORED_IMAGE_BASE64_CHARS = envInt("MAX_STORED_IMAGE_B64", 32 * 1024 * 1024);

/**
 * Parse a data: URL into { mime, base64 }, or return null when it isn't one,
 * carries a MIME we refuse to serve back, or is too large to store.
 * `reason` on the failure result is safe to show a user.
 */
function parseStorableImageDataUrl(dataUrl) {
  if (typeof dataUrl !== "string") return { ok: false, reason: "imageBase64 must be a data: URL" };
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/s);
  if (!match) return { ok: false, reason: "imageBase64 must be a data: URL" };

  const mime = match[1].trim().toLowerCase();
  if (!ALLOWED_IMAGE_MIME_TYPES.has(mime)) {
    return { ok: false, reason: `unsupported image type "${mime}"` };
  }
  if (match[2].length > MAX_STORED_IMAGE_BASE64_CHARS) {
    return { ok: false, reason: "image is too large to store" };
  }
  return { ok: true, mime, base64: match[2] };
}

// ── Per-user history (non-permanent auto-saves) stored as a local flat file ──
const HISTORY_MAX = 30;

function historyRequest(userId, method, suffix = "", body) {
  const internalUrl = (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
  return fetch(`${internalUrl}/api/proxy-data/history${suffix}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-User-Id": String(userId),
      "X-User-Name": "system",
      "X-Internal-Secret": INTERNAL_API_SECRET,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function removeHistoryCardFiles(imgDir, histId) {
  for (const ext of [".img", ".mime"]) {
    const f = path.join(imgDir, `${histId}${ext}`);
    if (fs.existsSync(f)) fsPromises.unlink(f).catch(() => { });
  }
  deleteCardHistoryImages(imgDir, histId);
}

/**
 * Save a card to History (the "Last 30" auto-saves) and return the item's id.
 *
 * `record.replaceHistoryId` naming an item that still exists updates that item
 * in place. A new character is saved as soon as its text is parsed, so a tab
 * that dies during the later steps doesn't take a paid card with it; the save
 * at the end of the pipeline then replaces that draft instead of adding a
 * second copy. An update with no portrait keeps the one already stored.
 *
 * Writes the one item and deletes only the items it evicts. (It used to rewrite
 * the whole list from a read that returned [] on any error, so a failed read
 * followed by a working write would have deleted every other item.) A failed
 * write throws, so the caller reports the save as failed.
 */
async function saveHistoryCard(userId, record) {
  await autoMigrateDataIfNeeded(userId, "system");
  const char = record.character || record;
  const now = new Date().toISOString();

  let existingItems = null; // null = couldn't be read; then nothing is evicted
  try {
    const listRes = await historyRequest(userId, "GET");
    if (listRes.ok) {
      existingItems = (await listRes.json()).map((item) => ({
        id: String(item.id),
        createdAt: item.data?.createdAt || null,
        updatedAt: item.data?.updatedAt || item.updated_at || null,
      }));
    }
  } catch (_) { /* backend unreachable: the write below reports it */ }

  const replaceId = typeof record.replaceHistoryId === "string" && /^h_[A-Za-z0-9_]{1,60}$/.test(record.replaceHistoryId)
    ? record.replaceHistoryId
    : null;
  const existing = replaceId && existingItems ? existingItems.find((i) => i.id === replaceId) : null;
  const histId = existing ? existing.id : `h_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const histCard = {
    id: histId,
    characterName: record.characterName || char.name || "Unnamed",
    isPermanent: false,
    createdAt: existing?.createdAt || record.createdAt || now,
    updatedAt: now,
    // Store the full character object so it can be loaded later
    character: typeof record.character === "object" && record.character ? record.character : char,
  };
  if (record.draft) histCard.draft = true; // text only so far; the pipeline was still running

  // Save portrait image locally (same mechanism as DB cards)
  const imageBase64 = record.imageBase64 || "";
  const imgDir = path.join(getUserDataDir(userId), "card-images");
  if (imageBase64.startsWith("data:")) {
    const parsed = parseStorableImageDataUrl(imageBase64);
    if (parsed.ok) {
      if (!fs.existsSync(imgDir)) fs.mkdirSync(imgDir, { recursive: true });
      await Promise.all([
        fsPromises.writeFile(path.join(imgDir, `${histId}.img`), Buffer.from(parsed.base64, "base64")),
        fsPromises.writeFile(path.join(imgDir, `${histId}.mime`), parsed.mime),
      ]);
    }
  }
  // Save archived image history alongside the portrait
  await saveCardHistoryImages(imgDir, histId, record.imageHistory);

  const writeRes = await historyRequest(userId, "POST", "", { id: histId, data: histCard });
  if (!writeRes.ok) throw new Error(`History save failed (${writeRes.status})`);

  // Evict the oldest items over the cap, with their images.
  if (existingItems && !existing) {
    const overflow = existingItems.length + 1 - HISTORY_MAX;
    if (overflow > 0) {
      const age = (i) => Date.parse(i.updatedAt || i.createdAt || 0) || 0;
      const evicted = [...existingItems].sort((a, b) => age(a) - age(b)).slice(0, overflow);
      for (const old of evicted) {
        await historyRequest(userId, "DELETE", `/${encodeURIComponent(old.id)}`).catch(() => { });
        if (/^h_[A-Za-z0-9_]+$/.test(old.id)) removeHistoryCardFiles(imgDir, old.id);
      }
    }
  }
  return histId;
}

async function readHistory(userId) {
  await autoMigrateDataIfNeeded(userId, "system");
  const internalUrl = (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
  const url = `${internalUrl}/api/proxy-data/history`;
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        "X-User-Id": String(userId),
        "X-User-Name": "system",
        "X-Internal-Secret": INTERNAL_API_SECRET
      }
    });
    if (!response.ok) return [];
    let items = await response.json();
    return items.map(item => ({ ...item.data, id: item.id, updatedAt: item.data.updatedAt || item.updated_at }));
  } catch (e) {
    return [];
  }
}

// Delete all archived history-image files for a card (e.g. ${cardId}_h0.img)
async function deleteCardHistoryImages(imgDir, cardId) {
  let i = 0;
  while (true) {
    const imgFile = path.join(imgDir, `${cardId}_h${i}.img`);
    if (!fs.existsSync(imgFile)) break;
    for (const ext of [".img", ".mime"]) {
      fsPromises.unlink(path.join(imgDir, `${cardId}_h${i}${ext}`)).catch(() => { });
    }
    i++;
  }
}

// Save imageHistory array (base64 data-URLs) to per-card files
async function saveCardHistoryImages(imgDir, cardId, imageHistory) {
  if (!fs.existsSync(imgDir)) fs.mkdirSync(imgDir, { recursive: true });
  // Remove any previously stored history images for this card first
  await deleteCardHistoryImages(imgDir, cardId);
  if (!Array.isArray(imageHistory) || imageHistory.length === 0) return;
  for (let i = 0; i < imageHistory.length; i++) {
    const item = imageHistory[i];
    if (typeof item !== "string") continue;
    const parsed = parseStorableImageDataUrl(item);
    if (!parsed.ok) continue;
    await Promise.all([
      fsPromises.writeFile(path.join(imgDir, `${cardId}_h${i}.img`), Buffer.from(parsed.base64, "base64")),
      fsPromises.writeFile(path.join(imgDir, `${cardId}_h${i}.mime`), parsed.mime),
    ]);
  }
}

// Load imageHistory array from per-card files, returns array of base64 data-URLs
async function loadCardHistoryImages(imgDir, cardId) {
  const history = [];
  let i = 0;
  while (true) {
    const imgFile = path.join(imgDir, `${cardId}_h${i}.img`);
    const mimeFile = path.join(imgDir, `${cardId}_h${i}.mime`);
    if (!fs.existsSync(imgFile)) break;
    try {
      const [buf, mime] = await Promise.all([
        fsPromises.readFile(imgFile),
        fsPromises.readFile(mimeFile, "utf8"),
      ]);
      history.push(`data:${mime};base64,${buf.toString("base64")}`);
    } catch (e) {
      break;
    }
    i++;
  }
  return history;
}

// Delete all on-disk gallery image files for a card (${cardId}_gallery_{galleryId}.img/.mime)
async function deleteCardGalleryImages(imgDir, cardId, galleryId = null) {
  if (!fs.existsSync(imgDir)) return;
  const prefix = galleryId != null ? `${cardId}_gallery_${galleryId}.` : `${cardId}_gallery_`;
  for (const file of fs.readdirSync(imgDir)) {
    if (file.startsWith(prefix)) {
      fsPromises.unlink(path.join(imgDir, file)).catch(() => { });
    }
  }
}

// ── JWT middleware ────────────────────────────────────────────────────────────

function sessionUnauthorized(res, message) {
  return res.status(401).set(SESSION_EXPIRED_HEADER, "1").json({ error: message });
}

/**
 * Status to report when an upstream provider fails. 401/403 must never be
 * relayed verbatim: at this layer they mean "your CardGen login is invalid",
 * which is a different and much more disruptive claim than "the provider
 * rejected our API key". The real status stays in the message body.
 */
function upstreamFailureStatus(status) {
  return status === 401 || status === 403 ? 502 : status;
}

/**
 * What a provider's error body says went wrong, in one short line: the
 * `error` text (string or `{message}`), plus its `reason`/`code` when that
 * adds something. nano-gpt's billing outage reads "Billing reservation failed
 * (admission_unavailable)". Empty for an empty or HTML body.
 */
function upstreamErrorReason(bodyText) {
  const text = String(bodyText || "").trim();
  if (!text) return "";
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  if (!parsed || typeof parsed !== "object") {
    return text.startsWith("<") ? "" : text.replace(/\s+/g, " ").slice(0, 200);
  }
  const err = parsed.error;
  const pick = (...values) => values.find((v) => typeof v === "string" && v.trim()) || "";
  let out = pick(typeof err === "string" ? err : err?.message, parsed.message, parsed.detail).trim();
  const reason = pick(parsed.reason, err && typeof err === "object" ? err.reason : null, err && typeof err === "object" ? err.code : null, parsed.code);
  if (reason && !out.toLowerCase().includes(reason.toLowerCase())) out = out ? `${out} (${reason})` : reason;
  return out.slice(0, 200);
}

/**
 * The text after "API Error: <status>" for a failed model call:
 * "Service Unavailable: Billing reservation failed (admission_unavailable).
 * The AI provider is having trouble; try again in a few minutes."
 */
function upstreamErrorDetail(status, statusText, bodyText) {
  const label = String(statusText || "").trim();
  let reason = upstreamErrorReason(bodyText);
  if (reason && label && reason.toLowerCase() === label.toLowerCase()) reason = "";
  let detail = [label, reason].filter(Boolean).join(": ");
  if (status >= 500) {
    detail = `${detail ? detail.replace(/[.\s]+$/, "") + ". " : ""}The AI provider is having trouble; try again in a few minutes.`;
  }
  return detail;
}

function requireAuth(req, res, next) {
  // Accept Bearer header OR ?token= query param (needed for <img src> which can't send headers)
  const authHeader = req.headers["authorization"];
  const tokenFromHeader = authHeader && authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
  const tokenFromQuery = typeof req.query.token === "string" ? req.query.token : null;
  const token = tokenFromHeader || tokenFromQuery;
  if (!token) {
    return sessionUnauthorized(res, "Authentication required");
  }
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.user = payload; // { userId, username }
    next();
  } catch (e) {
    return sessionUnauthorized(res, "Invalid or expired token");
  }
}

// ── Auth endpoints ────────────────────────────────────────────────────────────

// Whether registration is currently open (used by the frontend to show/hide the link)
app.get("/api/auth/registration-open", (req, res) => {
  res.json({ open: process.env.ALLOW_REGISTRATION === "true" });
});

app.post("/api/auth/register", authRateLimiter, async (req, res) => {
  if (process.env.ALLOW_REGISTRATION !== "true") {
    return res.status(403).json({ error: "Registration is currently closed" });
  }
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: "Username and password are required" });
  }
  if (typeof username !== "string" || username.length < 3 || username.length > 50) {
    return res.status(400).json({ error: "Username must be 3–50 characters" });
  }
  if (typeof password !== "string" || password.length < 8) {
    return res.status(400).json({ error: "Password must be at least 8 characters" });
  }
  // Sanitise username — alphanumeric + _ - only
  if (!/^[a-zA-Z0-9_-]+$/.test(username)) {
    return res.status(400).json({ error: "Username may only contain letters, numbers, _ and -" });
  }

  try {
    const result = await withFileLock("users.json", async () => {
      const users = await readUsers();
      if (users.find((u) => u.username.toLowerCase() === username.toLowerCase())) {
        return { conflict: true };
      }
      const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
      const user = {
        id: Date.now().toString(),
        username,
        passwordHash,
        createdAt: new Date().toISOString(),
      };
      users.push(user);
      await writeUsers(users);
      return { user };
    });

    if (result.conflict) {
      return res.status(409).json({ error: "Username already taken" });
    }

    const { user } = result;
    const token = jwt.sign({ userId: user.id, username: user.username }, JWT_SECRET, {
      expiresIn: JWT_EXPIRES_IN,
    });
    res.json({ token, username: user.username });
  } catch (e) {
    console.error("Register error:", e);
    res.status(500).json({ error: "Registration failed" });
  }
});

app.post("/api/auth/login", authRateLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: "Username and password are required" });
  }
  try {
    const users = await readUsers();
    const user = users.find((u) => u.username.toLowerCase() === username.toLowerCase());
    // Use a constant-time comparison path even on missing user to avoid timing attacks
    const dummyHash = "$2a$12$invalidhashtopreventtimingattacks00000000000000000000000";
    const valid = user
      ? await bcrypt.compare(password, user.passwordHash)
      : await bcrypt.compare(password, dummyHash).then(() => false);
    if (!user || !valid) {
      return res.status(401).json({ error: "Invalid username or password" });
    }
    const token = jwt.sign({ userId: user.id, username: user.username }, JWT_SECRET, {
      expiresIn: JWT_EXPIRES_IN,
    });
    res.json({ token, username: user.username });
  } catch (e) {
    console.error("Login error:", e);
    res.status(500).json({ error: "Login failed" });
  }
});

app.get("/api/auth/me", requireAuth, (req, res) => {
  res.json({ userId: req.user.userId, username: req.user.username });
});

app.post("/api/auth/change-password", authRateLimiter, requireAuth, async (req, res) => {
  const { currentPassword, newPassword, targetUsername } = req.body || {};

  if (!newPassword || typeof newPassword !== "string" || newPassword.length < 8) {
    return res.status(400).json({ error: "New password must be at least 8 characters" });
  }

  try {
    const result = await withFileLock("users.json", async () => {
      const users = await readUsers();

      // Admin changing someone else's password
      if (targetUsername) {
        if (req.user.username.toLowerCase() !== "admin") {
          return { status: 403, error: "Only the admin user can change other users' passwords" };
        }
        const targetIndex = users.findIndex((u) => u.username.toLowerCase() === targetUsername.toLowerCase());
        if (targetIndex === -1) {
          return { status: 404, error: "Target user not found" };
        }
        users[targetIndex].passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
        await writeUsers(users);
        return { status: 200, message: `Password updated for user ${targetUsername}` };
      }

      // User changing their own password
      if (!currentPassword) {
        return { status: 400, error: "Current password is required to change your own password" };
      }
      const userIndex = users.findIndex((u) => u.id === req.user.userId);
      if (userIndex === -1) {
        return { status: 404, error: "User not found" };
      }

      const valid = await bcrypt.compare(currentPassword, users[userIndex].passwordHash);
      if (!valid) {
        return { status: 401, error: "Incorrect current password" };
      }

      users[userIndex].passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
      await writeUsers(users);
      return { status: 200, message: "Password updated successfully" };
    });

    if (result.error) {
      return res.status(result.status).json({ error: result.error });
    }
    res.json({ success: true, message: result.message });
  } catch (e) {
    console.error("Change password error:", e);
    res.status(500).json({ error: "Failed to change password" });
  }
});

// ── App lock PIN ──────────────────────────────────────────────────────────────
// A short PIN, separate from the password, that a device can ask for before it
// shows the app (src/scripts/app-lock.js). It is a privacy screen: the session
// token works without it, so no other route checks it. The PIN belongs to the
// account; which devices ask for it is each device's own setting.
//
// Wrong guesses are counted per account, not per IP (behind the reverse proxy
// every client shares one), and kept in users.json so a restart doesn't hand
// out fresh tries.

const PIN_RE = /^\d{4,8}$/;
const PIN_FREE_TRIES = 5;
const PIN_MAX_WAIT_MS = 60 * 60 * 1000;

// 5 free tries, then 30 s, 1 min, 2 min … up to an hour between tries.
function pinWaitMs(fails) {
  if (fails < PIN_FREE_TRIES) return 0;
  return Math.min(PIN_MAX_WAIT_MS, 30 * 1000 * 2 ** (fails - PIN_FREE_TRIES));
}

function pinRetryAfter(user) {
  return Math.max(0, Math.ceil(((user.pinLockedUntil || 0) - Date.now()) / 1000));
}

function pinStatus(user) {
  return { set: !!user.pinHash, length: user.pinHash ? user.pinLength || 0 : 0, retryAfter: pinRetryAfter(user) };
}

// Checks a PIN guess and keeps the count. Call inside the users.json lock;
// `changed` tells the caller to write the file.
async function checkPinGuess(user, pin) {
  const retryAfter = pinRetryAfter(user);
  if (retryAfter > 0) return { ok: false, locked: true, retryAfter, changed: false };
  const ok = typeof pin === "string" && PIN_RE.test(pin) && (await bcrypt.compare(pin, user.pinHash));
  if (ok) {
    const changed = !!(user.pinFails || user.pinLockedUntil);
    delete user.pinFails;
    delete user.pinLockedUntil;
    return { ok: true, changed };
  }
  user.pinFails = (user.pinFails || 0) + 1;
  const wait = pinWaitMs(user.pinFails);
  if (wait) user.pinLockedUntil = Date.now() + wait;
  return {
    ok: false,
    changed: true,
    retryAfter: Math.ceil(wait / 1000),
    attemptsLeft: Math.max(0, PIN_FREE_TRIES - user.pinFails),
  };
}

// Runs fn(user, users) under the users.json lock. fn returns
// { status, body, save }; the file is written when save is set.
function withPinUser(req, fn) {
  return withFileLock("users.json", async () => {
    const users = await readUsers();
    const user = users.find((u) => u.id === req.user.userId);
    if (!user) return { status: 404, body: { error: "User not found" } };
    const result = await fn(user, users);
    if (result.save) await writeUsers(users);
    return result;
  });
}

// Changing or removing a PIN needs the PIN itself or the account password.
// Never answers 401: the browser reads that as the session ending.
async function authorisePinChange(user, { currentPin, password }) {
  if (!user.pinHash) return { ok: true };
  if (typeof password === "string" && password) {
    const valid = await bcrypt.compare(password, user.passwordHash);
    return valid ? { ok: true } : { ok: false, status: 403, body: { error: "Incorrect password" } };
  }
  const guess = await checkPinGuess(user, currentPin);
  if (guess.ok) return { ok: true, save: guess.changed };
  if (guess.locked) {
    return { ok: false, status: 429, body: { error: "Too many wrong tries", retryAfter: guess.retryAfter } };
  }
  return {
    ok: false,
    save: true,
    status: 403,
    body: { error: "Wrong PIN", retryAfter: guess.retryAfter, attemptsLeft: guess.attemptsLeft },
  };
}

app.get("/api/auth/pin", requireAuth, async (req, res) => {
  const users = await readUsers();
  const user = users.find((u) => u.id === req.user.userId);
  if (!user) return res.status(404).json({ error: "User not found" });
  res.json(pinStatus(user));
});

app.post("/api/auth/pin/verify", requireAuth, async (req, res) => {
  try {
    const result = await withPinUser(req, async (user) => {
      if (!user.pinHash) return { status: 200, body: { ok: false, set: false } };
      const guess = await checkPinGuess(user, req.body?.pin);
      if (guess.locked) {
        return { status: 429, body: { error: "Too many wrong tries", retryAfter: guess.retryAfter } };
      }
      if (guess.ok) return { status: 200, body: { ok: true }, save: guess.changed };
      return {
        status: 200,
        save: true,
        body: {
          ok: false,
          set: true,
          length: user.pinLength || 0,
          retryAfter: guess.retryAfter,
          attemptsLeft: guess.attemptsLeft,
        },
      };
    });
    res.status(result.status).json(result.body);
  } catch (e) {
    console.error("PIN verify error:", e);
    res.status(500).json({ error: "Couldn't check the PIN" });
  }
});

app.put("/api/auth/pin", authRateLimiter, requireAuth, async (req, res) => {
  const { pin } = req.body || {};
  if (typeof pin !== "string" || !PIN_RE.test(pin)) {
    return res.status(400).json({ error: "A PIN is 4 to 8 digits" });
  }
  try {
    const result = await withPinUser(req, async (user) => {
      const allowed = await authorisePinChange(user, req.body || {});
      if (!allowed.ok) return allowed;
      user.pinHash = await bcrypt.hash(pin, BCRYPT_ROUNDS);
      user.pinLength = pin.length;
      delete user.pinFails;
      delete user.pinLockedUntil;
      return { status: 200, body: pinStatus(user), save: true };
    });
    res.status(result.status).json(result.body);
  } catch (e) {
    console.error("PIN set error:", e);
    res.status(500).json({ error: "Couldn't save the PIN" });
  }
});

// POST rather than DELETE: this carries a body (the PIN or password).
app.post("/api/auth/pin/remove", authRateLimiter, requireAuth, async (req, res) => {
  try {
    const result = await withPinUser(req, async (user) => {
      const allowed = await authorisePinChange(user, req.body || {});
      if (!allowed.ok) return allowed;
      const had = !!user.pinHash;
      delete user.pinHash;
      delete user.pinLength;
      delete user.pinFails;
      delete user.pinLockedUntil;
      return { status: 200, body: pinStatus(user), save: had };
    });
    res.status(result.status).json(result.body);
  } catch (e) {
    console.error("PIN remove error:", e);
    res.status(500).json({ error: "Couldn't remove the PIN" });
  }
});

// ── Data Endpoints for Settings & Configurations ─────────────────────────────
// ── Shared helper to proxy proxy-data requests to backend ────────────────────
async function autoMigrateDataIfNeeded(userId, username) {
  const dir = getUserDataDir(userId);
  const filesToMigrate = ["config.json", "prompts.json", "history.json"];
  const internalUrl = (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
  const headers = {
    "Content-Type": "application/json",
    "X-User-Id": String(userId),
    "X-User-Name": String(username),
    "X-Internal-Secret": INTERNAL_API_SECRET
  };

  for (const file of filesToMigrate) {
    const filePath = path.join(dir, file);
    if (!fs.existsSync(filePath)) continue;

    try {
      const content = await fsPromises.readFile(filePath, "utf8");
      const parsed = JSON.parse(content);
      let itemsToPush = [];
      let endpoint = "";

      if (file === "config.json") {
        endpoint = "config";
        await fetch(`${internalUrl}/api/proxy-data/${endpoint}`, {
          method: "POST", headers, body: JSON.stringify({ config_data: parsed })
        });
      } else if (file === "prompts.json") {
        endpoint = "prompts";
        itemsToPush = Array.isArray(parsed) ? parsed : [];
      } else if (file === "history.json") {
        endpoint = "history";
        itemsToPush = Array.isArray(parsed) ? parsed : [];
      }

      if (itemsToPush.length > 0) {
        for (const item of itemsToPush) {
          await fetch(`${internalUrl}/api/proxy-data/${endpoint}`, {
            method: "POST", headers, body: JSON.stringify({ id: String(item.id || Date.now()), data: item })
          });
        }
      }

      // Rename to avoid migrating again
      await fsPromises.rename(filePath, `${filePath}.migrated`);
      console.log(`[Migration] Auto-migrated ${file} to PostgreSQL`);
    } catch (e) {
      console.error(`[Migration] Failed for ${file}:`, e);
    }
  }
}

async function forwardProxyData(req, res, endpoint) {
  await autoMigrateDataIfNeeded(req.user.userId, req.user.username);

  const internalUrl = (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
  const url = `${internalUrl}/api/proxy-data/${endpoint}`;
  try {
    const response = await fetch(url, {
      method: req.method,
      headers: {
        "Content-Type": "application/json",
        "X-User-Id": String(req.user.userId),
        "X-User-Name": String(req.user.username),
        "X-Internal-Secret": INTERNAL_API_SECRET
      },
      body: req.method !== "GET" && req.method !== "DELETE" ? JSON.stringify(req.body) : undefined
    });
    if (!response.ok) {
      const errText = await response.text();
      return res.status(response.status).json({ error: errText });
    }
    let data = await response.json();

    // For GET lists, unwrap the nested data so it looks exactly like local JSON to the frontend
    if (req.method === "GET" && Array.isArray(data)) {
      data = data.map(item => ({ ...item.data, id: item.id, updatedAt: item.updated_at }));
    } else if (req.method === "GET" && data.data) {
      data = { ...data.data, id: data.id, updatedAt: data.updated_at };
    } else if (req.method === "GET" && endpoint === "config") {
      data = data.config_data || {};
    } else if ((req.method === "POST" || req.method === "PUT") && endpoint === "config") {
      data = { success: true };
    }

    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

// ── Data Endpoints for Settings & Configurations ─────────────────────────────
// Config is now stored per user, ensuring each user has their own API settings
app.get("/api/config", requireAuth, async (req, res) => {
  return forwardProxyData(req, res, "config");
});

app.post("/api/config", requireAuth, async (req, res) => {
  req.body = { config_data: req.body };
  return forwardProxyData(req, res, "config");
});

// ── Per-user Data Endpoints for Prompts (PostgreSQL proxied) ─────────────────────────
app.get("/api/storage/prompts", requireAuth, async (req, res) => {
  return forwardProxyData(req, res, "prompts");
});

app.get("/api/storage/prompts/:id", requireAuth, async (req, res) => {
  return forwardProxyData(req, res, `prompts/${req.params.id}`);
});

app.post("/api/storage/prompts", requireAuth, async (req, res) => {
  const record = req.body;
  if (!record.id) record.id = String(Date.now());
  req.body = { id: record.id, data: record };
  return forwardProxyData(req, res, "prompts");
});

app.delete("/api/storage/prompts/:id", requireAuth, async (req, res) => {
  return forwardProxyData(req, res, `prompts/${req.params.id}`);
});

// ── Shared helper: translate a flat DB card row into the shape the UI expects ─
/** A request to the Python backend as this user (internal headers). */
function backendRequest(userId, method, p, body) {
  const internalUrl = (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
  return fetch(`${internalUrl}${p}`, {
    method,
    headers: internalBackendHeaders(userId),
    body: body === undefined ? undefined : JSON.stringify(body),
    timeout: 30000,
  });
}

// ── Card thumbnails ───────────────────────────────────────────────────────────
// Portraits are stored as uploaded: a median of ~290 KB and up to 8 MB. A grid
// of them was most of what made Home slow on the phone. These are small WebP
// copies in card-thumbs/, made on first request and remade when the portrait
// file is newer than the copy. sharp is loaded lazily: if it's missing or
// fails, the route sends the full picture as it always did.
const THUMB_WIDTHS = [160, 320, 480, 640];
let sharpModule;
function loadSharp() {
  if (sharpModule === undefined) {
    try {
      sharpModule = require("sharp");
      sharpModule.concurrency(1);
      sharpModule.cache(false);
    } catch (error) {
      console.warn("[Card Storage] sharp unavailable, thumbnails send the full picture:", error.message);
      sharpModule = null;
    }
  }
  return sharpModule;
}
const thumbsInFlight = new Map();

async function cardThumbnail(userId, cardId, imgFile, requestedWidth) {
  const sharp = loadSharp();
  if (!sharp || !/^[A-Za-z0-9_-]{1,80}$/.test(String(cardId))) return null;
  const asked = Number(requestedWidth) || 320;
  const width = THUMB_WIDTHS.find((w) => w >= asked) || THUMB_WIDTHS[THUMB_WIDTHS.length - 1];
  const source = await fsPromises.stat(imgFile);
  const thumbDir = path.join(getUserDataDir(userId), "card-thumbs");
  const thumbFile = path.join(thumbDir, `${cardId}-${width}.webp`);
  const etag = `"${Math.round(source.mtimeMs)}-${source.size}-${width}"`;
  try {
    const kept = await fsPromises.stat(thumbFile);
    if (kept.mtimeMs >= source.mtimeMs) return { buffer: await fsPromises.readFile(thumbFile), etag };
  } catch (_) { /* not made yet */ }

  // Several tiles asking for the same picture at once make it once.
  if (thumbsInFlight.has(thumbFile)) return { buffer: await thumbsInFlight.get(thumbFile), etag };
  const making = (async () => {
    const buffer = await sharp(imgFile, { failOn: "none", limitInputPixels: 100e6 })
      .rotate()
      .resize({ width, withoutEnlargement: true })
      .webp({ quality: 78 })
      .toBuffer();
    await fsPromises.mkdir(thumbDir, { recursive: true });
    await fsPromises.writeFile(`${thumbFile}.tmp`, buffer);
    await fsPromises.rename(`${thumbFile}.tmp`, thumbFile);
    return buffer;
  })();
  thumbsInFlight.set(thumbFile, making);
  try {
    return { buffer: await making, etag };
  } finally {
    thumbsInFlight.delete(thumbFile);
  }
}

function deleteCardThumbnails(userId, cardId) {
  const thumbDir = path.join(getUserDataDir(userId), "card-thumbs");
  for (const width of THUMB_WIDTHS) {
    fsPromises.unlink(path.join(thumbDir, `${cardId}-${width}.webp`)).catch(() => { });
  }
}

function translateDbCard(c) {
  let altGreetings = [];
  let charBook = undefined;

  try {
    if (c.alternate_greetings && String(c.alternate_greetings).trim() !== "") {
      const parsed = JSON.parse(c.alternate_greetings);
      if (Array.isArray(parsed)) altGreetings = parsed;
    }
  } catch (e) { console.warn(`[Card Storage] Failed to parse alternate_greetings for card ${c.id}`); }

  try {
    if (c.character_book && String(c.character_book).trim() !== "") {
      charBook = JSON.parse(c.character_book);
    }
  } catch (e) { console.warn(`[Card Storage] Failed to parse character_book for card ${c.id}`); }

  // The nested `character` object is what handleLibraryCardClick expects (card.character.name etc.)
  const character = {
    name: c.name || "Unnamed",
    description: c.description || "",
    personality: c.personality || "",
    scenario: c.scenario || "",
    firstMessage: c.first_mes || "",
    mesExample: c.mes_example || "",
    creatorNotes: c.creatorcomment || "",
    tags: c.tags ? String(c.tags).split(",").map(t => t.trim()).filter(Boolean) : [],
    creator: c.creator || "",
    character_version: c.character_version || "",
    alternateGreetings: altGreetings,
    system_prompt: c.system_prompt || "",
    // The editor reads and writes the camelCase key; saving reads either.
    postHistoryInstructions: c.post_history_instructions || "",
    post_history_instructions: c.post_history_instructions || "",
    character_book: charBook,
  };
  // 🎭 A persona card: the player's own character. Group and scenario cards
  // carry their type as a tag; a persona has its own column.
  if (c.kind === "persona") {
    character.cardType = "persona";
    try {
      character.persona = c.persona ? JSON.parse(c.persona) : {};
    } catch (e) {
      character.persona = {};
    }
  }

  return {
    id: c.id,
    kind: c.kind === "persona" ? "persona" : "character",
    // Library list renderer uses characterName and isPermanent
    characterName: c.name || "Unnamed Character",
    isPermanent: true,
    updatedAt: c.updated_at || c.created_at || new Date().toISOString(),
    createdAt: c.created_at || new Date().toISOString(),
    // Nested object for the load handler
    character,
    // Also spread flat fields so the StoryWriter card picker can read them directly
    ...character,
    image_path: c.image_path || "",
  };
}

// ── Per-user Data Endpoints for Cards (PostgreSQL Database Bridge) ───────────

// Thumbnail endpoint MUST be registered before /:id so Express doesn't treat "thumbnail" as an ID
app.get("/api/storage/cards/thumbnail", requireAuth, async (req, res) => {
  const cardId = req.query.cardId;
  if (!cardId || typeof cardId !== "string") {
    return res.status(400).end();
  }
  const imgDir = path.join(getUserDataDir(req.user.userId), "card-images");
  const imgFile = path.join(imgDir, `${cardId}.img`);
  const mimeFile = path.join(imgDir, `${cardId}.mime`);

  if (!fs.existsSync(imgFile) || !fs.existsSync(mimeFile)) {
    return res.status(404).end();
  }

  // ?w=<px>: a small copy for grids (Home's browser), made once and kept.
  // Without it, the full portrait as before (the card sheet, the lightbox).
  if (req.query.w !== undefined) {
    try {
      const small = await cardThumbnail(req.user.userId, cardId, imgFile, req.query.w);
      if (small) {
        if (req.headers["if-none-match"] === small.etag) return res.status(304).end();
        res.setHeader("Content-Type", "image/webp");
        res.setHeader("ETag", small.etag);
        res.setHeader("Cache-Control", "private, max-age=300");
        return res.send(small.buffer);
      }
    } catch (error) {
      console.warn(`[Card Storage] thumbnail for ${cardId} failed, sending the full picture: ${error.message}`);
    }
  }

  try {
    const [imgBuf, mime] = await Promise.all([
      fsPromises.readFile(imgFile),
      fsPromises.readFile(mimeFile, "utf8"),
    ]);
    res.setHeader("Content-Type", mime);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.send(imgBuf);
  } catch (error) {
    console.error("Card thumbnail error:", error);
    res.status(500).end();
  }
});

// ── Home's character browser ─────────────────────────────────────────────────
// A light row per library card (no card text) and a text search, so Home
// doesn't download every card in full to show a grid. Registered before
// /:id for the same reason as the thumbnail route.

app.get("/api/storage/cards/summary", requireAuth, async (req, res) => {
  try {
    const r = await backendRequest(req.user.userId, "GET", "/api/cards/summary");
    if (!r.ok) throw new Error(`Database returned ${r.status}`);
    const rows = await r.json();
    let pictures = new Set();
    try {
      pictures = new Set((await fsPromises.readdir(path.join(getUserDataDir(req.user.userId), "card-images")))
        .filter((f) => f.endsWith(".img")).map((f) => f.slice(0, -4)));
    } catch (_) { /* no pictures yet */ }
    res.json(rows.map((c) => ({
      id: c.id,
      name: c.name || "Unnamed Character",
      tags: Array.isArray(c.tags) ? c.tags : [],
      createdAt: c.created_at,
      updatedAt: c.updated_at || c.created_at,
      blurb: c.blurb || "",
      hasLorebook: !!c.has_lorebook,
      uses: c.uses || 0,
      lastUsedAt: c.last_used_at || null,
      hasImage: pictures.has(String(c.id)),
      kind: c.kind === "persona" ? "persona" : "character",
      ...(c.kind === "persona" ? { persona: c.persona || {} } : {}),
    })));
  } catch (e) {
    console.error("[Card Storage] GET /api/storage/cards/summary Error:", e.message);
    res.status(502).json({ error: e.message });
  }
});

// Character Gen's library sidebar: just what its list shows (names, dates,
// saved vs history), not every card's full text like /api/storage/cards.
app.get("/api/storage/cards/library", requireAuth, async (req, res) => {
  try {
    const [r, histItems] = await Promise.all([
      backendRequest(req.user.userId, "GET", "/api/cards/summary"),
      readHistory(req.user.userId),
    ]);
    if (!r.ok) throw new Error(`Database returned ${r.status}`);
    const rows = await r.json();
    const lite = (c, isPermanent) => ({
      id: c.id,
      characterName: c.characterName || "Unnamed Character",
      isPermanent,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt || c.createdAt,
      ...(c.kind === "persona" ? { kind: "persona" } : {}),
    });
    res.json([
      ...rows.map((c) => lite({
        id: c.id, characterName: c.name, kind: c.kind,
        createdAt: c.created_at, updatedAt: c.updated_at || c.created_at,
      }, true)),
      // History items keep the page's own record, card type included.
      ...histItems.map((h) => lite({ ...h, kind: h.character?.cardType === "persona" ? "persona" : undefined }, false)),
    ]);
  } catch (e) {
    console.error("[Card Storage] GET /api/storage/cards/library Error:", e.message);
    res.status(502).json({ error: e.message });
  }
});

app.get("/api/storage/cards/search", requireAuth, async (req, res) => {
  const q = String(req.query.q || "").slice(0, 200);
  try {
    const r = await backendRequest(req.user.userId, "GET", `/api/cards/search?q=${encodeURIComponent(q)}`);
    if (!r.ok) throw new Error(`Database returned ${r.status}`);
    res.json({ ids: await r.json() });
  } catch (e) {
    console.error("[Card Storage] GET /api/storage/cards/search Error:", e.message);
    res.status(502).json({ error: e.message });
  }
});

app.get("/api/storage/cards", requireAuth, async (req, res) => {
  try {
    const internalUrl = (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
    const [dbResponse, histItems] = await Promise.all([
      fetch(`${internalUrl}/api/cards/`, {
        headers: { "X-User-Id": String(req.user.userId), "X-User-Name": String(req.user.username), "X-Internal-Secret": INTERNAL_API_SECRET }
      }),
      readHistory(req.user.userId),
    ]);

    if (!dbResponse.ok) {
      const errText = await dbResponse.text();
      console.error(`[Card Storage] GET Database returned ${dbResponse.status}: ${errText}`);
      throw new Error(`Database returned ${dbResponse.status}`);
    }

    const dbCards = await dbResponse.json();

    const extFile = path.join(getUserDataDir(req.user.userId), "card_extensions.json");
    const extensions = await readJsonStore(extFile) || {};

    const translatedCards = dbCards.map(c => {
      const translated = translateDbCard(c);
      if (extensions[translated.id]) {
        translated.character.imagePrompt = extensions[translated.id].imagePrompt || "";
        translated.character.imageGuidance = extensions[translated.id].imageGuidance || "";
      }
      return translated;
    });
    res.json([...translatedCards, ...histItems]);
  } catch (e) {
    console.error("[Card Storage] GET /api/storage/cards Error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// Individual card fetch — used by storage.getCard(id) when Load is clicked
app.get("/api/storage/cards/:id", requireAuth, async (req, res) => {
  const cardId = req.params.id;
  console.log(`[Card Storage] GET /:id → fetching card ${cardId} for user ${req.user.userId}`);

  // ── History card (non-permanent, stored locally) ────────────────────────
  if (String(cardId).startsWith("h_")) {
    try {
      const histItems = await readHistory(req.user.userId);
      const card = histItems.find(c => String(c.id) === String(cardId));
      if (!card) return res.status(404).json({ error: "History card not found" });
      const imgDir = path.join(getUserDataDir(req.user.userId), "card-images");
      const imgFile = path.join(imgDir, `${cardId}.img`);
      const mimeFile = path.join(imgDir, `${cardId}.mime`);
      const imageHistory = await loadCardHistoryImages(imgDir, cardId);
      if (fs.existsSync(imgFile) && fs.existsSync(mimeFile)) {
        const [imgBuf, mime] = await Promise.all([
          fsPromises.readFile(imgFile),
          fsPromises.readFile(mimeFile, "utf8"),
        ]);
        return res.json({ ...card, imageBase64: `data:${mime};base64,${imgBuf.toString("base64")}`, imageHistory });
      }
      return res.json({ ...card, imageHistory });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // ── Permanent (DB) card ──────────────────────────────────────────────────
  try {
    const internalUrl = (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
    const response = await fetch(`${internalUrl}/api/cards/${cardId}`, {
      headers: { "X-User-Id": String(req.user.userId), "X-User-Name": String(req.user.username), "X-Internal-Secret": INTERNAL_API_SECRET }
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error(`[Card Storage] GET /:id DB returned ${response.status}: ${errText}`);
      return res.status(response.status).json({ error: errText });
    }

    const translated = translateDbCard(await response.json());
    console.log(`[Card Storage] GET /:id translated card: name="${translated.characterName}", image_path="${translated.image_path}"`);

    const extFile = path.join(getUserDataDir(req.user.userId), "card_extensions.json");
    const extensions = await readJsonStore(extFile) || {};
    if (extensions[translated.id]) {
      translated.character.imagePrompt = extensions[translated.id].imagePrompt || "";
      translated.character.imageGuidance = extensions[translated.id].imageGuidance || "";
    }

    // ── Image resolution: three-tier lookup ──────────────────────────────────
    const imgDir = path.join(getUserDataDir(req.user.userId), "card-images");
    const imgFile = path.join(imgDir, `${cardId}.img`);
    const mimeFile = path.join(imgDir, `${cardId}.mime`);

    if (fs.existsSync(imgFile) && fs.existsSync(mimeFile)) {
      // Tier 1: proxy-local cached image (fastest, most common path)
      const [imgBuf, mime] = await Promise.all([
        fsPromises.readFile(imgFile),
        fsPromises.readFile(mimeFile, "utf8"),
      ]);
      translated.imageBase64 = `data:${mime};base64,${imgBuf.toString("base64")}`;
      console.log(`[Card Storage] GET /:id image loaded from local cache (${imgBuf.length} bytes)`);

    } else if (translated.image_path) {
      // Tier 2: image stored on storywriterbackend (e.g. uploaded via migration Path A)
      try {
        const imgUrl = `${internalUrl}/${translated.image_path.replace(/^\//, "")}`;
        console.log(`[Card Storage] GET /:id fetching image from backend: ${imgUrl}`);
        const imgRes = await fetch(imgUrl);
        if (imgRes.ok) {
          const imgBuf = Buffer.from(await imgRes.arrayBuffer());
          const mime = imgRes.headers.get("content-type") || "image/png";
          translated.imageBase64 = `data:${mime};base64,${imgBuf.toString("base64")}`;
          // Cache locally so future loads are instant
          if (!fs.existsSync(imgDir)) fs.mkdirSync(imgDir, { recursive: true });
          await Promise.all([
            fsPromises.writeFile(imgFile, imgBuf),
            fsPromises.writeFile(mimeFile, mime),
          ]);
          console.log(`[Card Storage] GET /:id image fetched from backend and cached (${imgBuf.length} bytes)`);
        } else {
          console.warn(`[Card Storage] GET /:id backend image fetch failed: ${imgRes.status}`);
        }
      } catch (imgErr) {
        console.warn(`[Card Storage] GET /:id image fetch error: ${imgErr.message}`);
      }

    } else {
      console.log(`[Card Storage] GET /:id no image found for card ${cardId}`);
    }

    // Load archived image history for this card
    translated.imageHistory = await loadCardHistoryImages(imgDir, cardId);

    res.json(translated);
  } catch (e) {
    console.error(`[Card Storage] GET /api/storage/cards/:id Error: ${e.message}`);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/storage/cards", requireAuth, async (req, res) => {
  try {
    const record = req.body;
    // saveCardToLibrary wraps all data in a nested `character` object — unwrap it
    const char = record.character || record;
    const name = record.characterName || char.name || "Unnamed";

    // ── Non-permanent (history/auto-save) → History, not the cards table ─────
    if (record.isPermanent === false) {
      const histId = await saveHistoryCard(req.user.userId, record);
      return res.json({ ...record, id: histId });
    }

    // ── Permanent → save to PostgreSQL database ───────────────────────────────
    const dbPayload = {
      name,
      description: char.description || "",
      personality: char.personality || "",
      scenario: char.scenario || "",
      first_mes: char.firstMessage || char.first_mes || "",
      mes_example: char.mesExample || char.mes_example || "",
      creatorcomment: char.creatorNotes || char.creatorcomment || "",
      tags: Array.isArray(char.tags) ? char.tags.join(",") : (char.tags || ""),
      creator: char.creator || "",
      character_version: char.character_version || "",
      alternate_greetings: Array.isArray(char.alternateGreetings) ? JSON.stringify(char.alternateGreetings) : (char.alternateGreetings || "[]"),
      system_prompt: char.system_prompt || "",
      post_history_instructions: char.postHistoryInstructions || char.post_history_instructions || "",
      character_book: typeof char.character_book === "object" && char.character_book
        ? JSON.stringify(char.character_book)
        : (char.character_book || ""),
      image_path: "",
    };
    // Only sent when the page knows the type: the backend keeps what the card
    // has when these are left out, so an older page can't undo a persona.
    if (char.cardType) {
      dbPayload.kind = char.cardType === "persona" ? "persona" : "character";
      if (char.cardType === "persona") {
        const p = char.persona && typeof char.persona === "object" ? char.persona : {};
        dbPayload.persona = JSON.stringify({ age: p.age || "", gender: p.gender || "", voice: p.voice || "" });
      }
    }

    const internalUrl = (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
    let url = `${internalUrl}/api/cards/`;
    let method = "POST";

    // Use PUT if the record has a numeric DB ID (not a legacy Date.now() string)
    const recordId = record.id;
    if (recordId !== undefined && recordId !== null && Number.isInteger(Number(recordId)) && !isNaN(Number(recordId)) && String(recordId).length < 13) {
      url = `${internalUrl}/api/cards/${record.id}`;
      method = "PUT";
    }

    const response = await fetch(url, {
      method: method,
      headers: {
        "Content-Type": "application/json",
        "X-User-Id": String(req.user.userId),
        "X-User-Name": String(req.user.username),
        "X-Internal-Secret": INTERNAL_API_SECRET
      },
      body: JSON.stringify(dbPayload)
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error(`[Card Storage] POST/PUT Database returned ${response.status}: ${errText}`);
      throw new Error(`Database returned ${response.status}`);
    }

    const dbCard = await response.json();

    // Save portrait image to proxy filesystem keyed by card DB id
    const imageBase64 = record.imageBase64 || "";
    const permImgDir = path.join(getUserDataDir(req.user.userId), "card-images");
    if (imageBase64.startsWith("data:")) {
      const parsed = parseStorableImageDataUrl(imageBase64);
      if (parsed.ok) {
        if (!fs.existsSync(permImgDir)) fs.mkdirSync(permImgDir, { recursive: true });
        await Promise.all([
          fsPromises.writeFile(path.join(permImgDir, `${dbCard.id}.img`), Buffer.from(parsed.base64, "base64")),
          fsPromises.writeFile(path.join(permImgDir, `${dbCard.id}.mime`), parsed.mime),
        ]);
      }
    }
    // Save archived image history alongside the portrait
    await saveCardHistoryImages(permImgDir, dbCard.id, record.imageHistory);

    const extFile = path.join(getUserDataDir(req.user.userId), "card_extensions.json");
    await withFileLock(`user-${req.user.userId}-ext`, async () => {
      const extensions = await readJsonStore(extFile) || {};
      extensions[dbCard.id] = {
        imagePrompt: char.imagePrompt || "",
        imageGuidance: char.imageGuidance || ""
      };
      await writeJsonStore(extFile, extensions);
    });

    res.json({ ...record, id: dbCard.id });
  } catch (e) {
    console.error("[Card Storage] POST /api/storage/cards Error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/storage/cards/:id", requireAuth, async (req, res) => {
  const cardId = req.params.id;
  const imgDir = path.join(getUserDataDir(req.user.userId), "card-images");

  // ── History card (stored locally) ─────────────────────────────────────────
  if (String(cardId).startsWith("h_")) {
    // The id becomes part of a file path below, so it has to look like one of ours.
    if (!/^h_[A-Za-z0-9_]{1,60}$/.test(cardId)) return res.status(400).json({ error: "Invalid history id" });
    try {
      await autoMigrateDataIfNeeded(req.user.userId, req.user.username);
      // This one item only. It used to re-save every other item from a read
      // that returned [] on any error, which could delete all of History.
      const removed = await historyRequest(req.user.userId, "DELETE", `/${encodeURIComponent(cardId)}`);
      if (!removed.ok && removed.status !== 404) {
        return res.status(502).json({ error: `History delete failed (${removed.status})` });
      }
      removeHistoryCardFiles(imgDir, cardId);
      return res.json({ success: true });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // ── Permanent (DB) card ────────────────────────────────────────────────────
  try {
    const internalUrl = (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
    const response = await fetch(`${internalUrl}/api/cards/${cardId}`, {
      method: "DELETE",
      headers: { "X-User-Id": String(req.user.userId), "X-User-Name": String(req.user.username), "X-Internal-Secret": INTERNAL_API_SECRET }
    });
    if (!response.ok) throw new Error("Failed to delete card from database");
    deleteCardHistoryImages(imgDir, cardId);
    deleteCardGalleryImages(imgDir, cardId);
    deleteCardThumbnails(req.user.userId, cardId);
    for (const ext of [".img", ".mime"]) {
      const f = path.join(imgDir, `${cardId}${ext}`);
      if (fs.existsSync(f)) fsPromises.unlink(f).catch(() => { });
    }

    const extFile = path.join(getUserDataDir(req.user.userId), "card_extensions.json");
    await withFileLock(`user-${req.user.userId}-ext`, async () => {
      const extensions = await readJsonStore(extFile) || {};
      if (extensions[cardId]) {
        delete extensions[cardId];
        await writeJsonStore(extFile, extensions);
      }
    });

    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Character gallery (extra linked images, separate from the single portrait) ──

function galleryInternalHeaders(req) {
  return {
    "Content-Type": "application/json",
    "X-User-Id": String(req.user.userId),
    "X-User-Name": String(req.user.username),
    "X-Internal-Secret": INTERNAL_API_SECRET,
  };
}

app.get("/api/storage/cards/:id/gallery", requireAuth, async (req, res) => {
  const cardId = req.params.id;
  try {
    const internalUrl = (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
    const response = await fetch(`${internalUrl}/api/cards/${cardId}/gallery`, { headers: galleryInternalHeaders(req) });
    if (!response.ok) throw new Error(`Database returned ${response.status}`);
    const rows = await response.json();
    const images = rows.map((row) => ({
      id: row.id,
      order: row.order_index,
      url: `/api/storage/cards/${cardId}/gallery/${row.id}/image`,
    }));
    res.json(images);
  } catch (e) {
    console.error("[Gallery] GET Error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/storage/cards/:id/gallery", requireAuth, async (req, res) => {
  const cardId = req.params.id;
  const parsed = parseStorableImageDataUrl(req.body?.imageBase64);
  if (!parsed.ok) {
    return res.status(400).json({ error: parsed.reason });
  }
  try {
    const internalUrl = (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
    const response = await fetch(`${internalUrl}/api/cards/${cardId}/gallery`, {
      method: "POST",
      headers: galleryInternalHeaders(req),
    });
    if (!response.ok) throw new Error(`Database returned ${response.status}`);
    const row = await response.json();

    const imgDir = path.join(getUserDataDir(req.user.userId), "card-images");
    if (!fs.existsSync(imgDir)) fs.mkdirSync(imgDir, { recursive: true });
    await Promise.all([
      fsPromises.writeFile(path.join(imgDir, `${cardId}_gallery_${row.id}.img`), Buffer.from(parsed.base64, "base64")),
      fsPromises.writeFile(path.join(imgDir, `${cardId}_gallery_${row.id}.mime`), parsed.mime),
    ]);

    res.json({ id: row.id, order: row.order_index, url: `/api/storage/cards/${cardId}/gallery/${row.id}/image` });
  } catch (e) {
    console.error("[Gallery] POST Error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.put("/api/storage/cards/:id/gallery/reorder", requireAuth, async (req, res) => {
  const cardId = req.params.id;
  try {
    const internalUrl = (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
    const response = await fetch(`${internalUrl}/api/cards/${cardId}/gallery/reorder`, {
      method: "PUT",
      headers: galleryInternalHeaders(req),
      body: JSON.stringify({ ordered_ids: req.body?.orderedIds || [] }),
    });
    if (!response.ok) {
      const errText = await response.text();
      return res.status(response.status).json({ error: errText });
    }
    res.json({ success: true });
  } catch (e) {
    console.error("[Gallery] Reorder Error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/storage/cards/:id/gallery/:galleryId", requireAuth, async (req, res) => {
  const { id: cardId, galleryId } = req.params;
  try {
    const internalUrl = (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
    const response = await fetch(`${internalUrl}/api/cards/${cardId}/gallery/${galleryId}`, {
      method: "DELETE",
      headers: galleryInternalHeaders(req),
    });
    if (!response.ok) throw new Error(`Database returned ${response.status}`);

    const imgDir = path.join(getUserDataDir(req.user.userId), "card-images");
    await deleteCardGalleryImages(imgDir, cardId, galleryId);

    res.json({ success: true });
  } catch (e) {
    console.error("[Gallery] DELETE Error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/storage/cards/:id/gallery/:galleryId/image", requireAuth, async (req, res) => {
  const { id: cardId, galleryId } = req.params;
  const imgDir = path.join(getUserDataDir(req.user.userId), "card-images");
  const imgFile = path.join(imgDir, `${cardId}_gallery_${galleryId}.img`);
  const mimeFile = path.join(imgDir, `${cardId}_gallery_${galleryId}.mime`);

  if (!fs.existsSync(imgFile) || !fs.existsSync(mimeFile)) {
    return res.status(404).end();
  }
  try {
    const [imgBuf, mime] = await Promise.all([
      fsPromises.readFile(imgFile),
      fsPromises.readFile(mimeFile, "utf8"),
    ]);
    res.setHeader("Content-Type", mime);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.send(imgBuf);
  } catch (error) {
    console.error("[Gallery] Image serve error:", error);
    res.status(500).end();
  }
});

// ── Playground image library ──────────────────────────────────────────────────
// Images the user chose to keep from the Image Playground. Same split as the
// card gallery above: the row (and therefore the id) comes from the database,
// the bytes live on this box's disk under the user's data dir. Unlike the card
// gallery these belong to the user rather than to any one card — the Playground
// has no card concept at all — so they outlive every card and are the pile a
// new character can be started from.

function playgroundImageDir(userId) {
  const dir = path.join(getUserDataDir(userId), "playground-images");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function playgroundInternalUrl() {
  return (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
}

// Shapes a database row the way the browser wants it: the bytes are behind a
// URL rather than inlined, so listing a hundred saved images stays a small
// response and each thumbnail is cached by the browser separately.
function playgroundImageResponse(row) {
  return {
    id: row.id,
    label: row.label || "",
    prompt: row.prompt || "",
    createdAt: row.created_at,
    url: `/api/storage/playground-images/${row.id}/image`,
  };
}

app.get("/api/storage/playground-images", requireAuth, async (req, res) => {
  try {
    const response = await fetch(`${playgroundInternalUrl()}/api/playground/images`, {
      headers: galleryInternalHeaders(req),
    });
    if (!response.ok) throw new Error(`Database returned ${response.status}`);
    const rows = await response.json();
    res.json(rows.map(playgroundImageResponse));
  } catch (e) {
    console.error("[Playground] GET Error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/storage/playground-images", requireAuth, async (req, res) => {
  const parsed = parseStorableImageDataUrl(req.body?.imageBase64);
  if (!parsed.ok) {
    return res.status(400).json({ error: parsed.reason });
  }
  try {
    const response = await fetch(`${playgroundInternalUrl()}/api/playground/images`, {
      method: "POST",
      headers: galleryInternalHeaders(req),
      body: JSON.stringify({ label: req.body?.label || "", prompt: req.body?.prompt || "" }),
    });
    if (!response.ok) throw new Error(`Database returned ${response.status}`);
    const row = await response.json();

    // The row is created before the bytes exist, so a failed write leaves a
    // library entry pointing at nothing — a permanently broken tile with no way
    // to clear it from the UI. Roll the row back instead of leaving the two
    // halves out of step.
    const imgDir = playgroundImageDir(req.user.userId);
    try {
      await Promise.all([
        fsPromises.writeFile(path.join(imgDir, `${row.id}.img`), Buffer.from(parsed.base64, "base64")),
        fsPromises.writeFile(path.join(imgDir, `${row.id}.mime`), parsed.mime),
      ]);
    } catch (writeError) {
      console.error("[Playground] image write failed, rolling back row", row.id, writeError.message);
      await fetch(`${playgroundInternalUrl()}/api/playground/images/${row.id}`, {
        method: "DELETE",
        headers: galleryInternalHeaders(req),
      }).catch((rollbackError) => {
        // Nothing more we can do; log loudly so the orphan is at least findable.
        console.error("[Playground] rollback of row", row.id, "failed:", rollbackError.message);
      });
      for (const ext of [".img", ".mime"]) {
        fsPromises.unlink(path.join(imgDir, `${row.id}${ext}`)).catch(() => { });
      }
      throw new Error("Could not save the image file");
    }

    res.json(playgroundImageResponse(row));
  } catch (e) {
    console.error("[Playground] POST Error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/storage/playground-images/:id", requireAuth, async (req, res) => {
  const imageId = String(req.params.id);
  // Ids are database row ids and go straight into a filename below, so anything
  // that isn't digits is rejected before it can climb out of the image dir.
  if (!/^\d+$/.test(imageId)) return res.status(400).json({ error: "invalid image id" });
  try {
    const response = await fetch(`${playgroundInternalUrl()}/api/playground/images/${imageId}`, {
      method: "DELETE",
      headers: galleryInternalHeaders(req),
    });
    // The row is what proves ownership, so a 404 has to stay a 404 rather than
    // letting one user's request delete a file named after someone else's id.
    if (!response.ok) {
      return res.status(response.status === 404 ? 404 : 500).json({ error: `Database returned ${response.status}` });
    }

    const imgDir = playgroundImageDir(req.user.userId);
    for (const ext of [".img", ".mime"]) {
      fsPromises.unlink(path.join(imgDir, `${imageId}${ext}`)).catch(() => { });
    }
    res.json({ success: true });
  } catch (e) {
    console.error("[Playground] DELETE Error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/storage/playground-images/:id/image", requireAuth, async (req, res) => {
  const imageId = String(req.params.id);
  if (!/^\d+$/.test(imageId)) return res.status(400).end();
  const imgDir = playgroundImageDir(req.user.userId);
  const imgFile = path.join(imgDir, `${imageId}.img`);
  const mimeFile = path.join(imgDir, `${imageId}.mime`);

  if (!fs.existsSync(imgFile) || !fs.existsSync(mimeFile)) {
    return res.status(404).end();
  }
  try {
    const [imgBuf, mime] = await Promise.all([
      fsPromises.readFile(imgFile),
      fsPromises.readFile(mimeFile, "utf8"),
    ]);
    res.setHeader("Content-Type", mime);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.send(imgBuf);
  } catch (error) {
    console.error("[Playground] Image serve error:", error);
    res.status(500).end();
  }
});

// ── Playground: recent pictures and prompt history ─────────────────────────────
// Every picture a Playground tool makes is kept for a few days without anyone
// pressing 💾, so "the one from yesterday" can still be found. Requests ask for
// it with `__keep: { tool, prompt }` and the proxy saves the picture when the
// job finishes, so a locked phone or a discarded tab loses nothing and the
// phone never uploads the bytes a second time. Files on this box's disk with an
// index per user; no database row, since they expire on their own.

const PLAYGROUND_RECENT = {
  MAX_AGE_MS: envInt("PLAYGROUND_RECENT_DAYS", 3) * 24 * 60 * 60 * 1000,
  MAX_ITEMS: envInt("PLAYGROUND_RECENT_MAX", 300),
};
const PLAYGROUND_KEEP_TOOLS = new Set(["generate", "edit", "reimagine", "extend", "enhance", "combine"]);
const PLAYGROUND_RECENT_ID_RE = /^r_\d{10,16}_[a-z0-9]{4,12}$/;
const PLAYGROUND_PROMPT_TOOLS = new Set(["generate", "edit", "combine"]);
const PLAYGROUND_PROMPT_HISTORY_MAX = 30;
const PLAYGROUND_PROMPT_MAX_CHARS = 8000;

function playgroundKeepFrom(body) {
  const keep = body && body.__keep;
  if (!keep || typeof keep !== "object" || !PLAYGROUND_KEEP_TOOLS.has(keep.tool)) return null;
  return {
    tool: keep.tool,
    prompt: typeof keep.prompt === "string" ? keep.prompt.slice(0, PLAYGROUND_PROMPT_MAX_CHARS) : "",
    model: typeof body.model === "string" ? body.model.slice(0, 200) : "",
  };
}

// Each user's index is read, changed and written back; one change at a time
// per user, so two pictures finishing together can't drop each other.
const playgroundUserLocks = new Map();
function withPlaygroundLock(userId, fn) {
  const key = String(userId);
  const run = (playgroundUserLocks.get(key) || Promise.resolve()).then(fn, fn);
  const settled = run.catch(() => {});
  playgroundUserLocks.set(key, settled);
  settled.then(() => { if (playgroundUserLocks.get(key) === settled) playgroundUserLocks.delete(key); });
  return run;
}

function playgroundRecentDir(userId) {
  const dir = path.join(getUserDataDir(userId), "playground-recent");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function readJsonFile(file, fallback) {
  try {
    return JSON.parse(await fsPromises.readFile(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") console.warn(`[playground] could not read ${path.basename(file)}:`, error.message);
    return fallback;
  }
}

async function writeJsonFileAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fsPromises.writeFile(tmp, JSON.stringify(value));
  await fsPromises.rename(tmp, file);
}

// Drops entries past their age or beyond the newest MAX_ITEMS, and any file the
// index doesn't list (a crash between writing a picture and the index).
async function prunePlaygroundRecent(dir, items, now = Date.now()) {
  const kept = items
    .filter((item) => item && PLAYGROUND_RECENT_ID_RE.test(item.id) && now - item.createdAt < PLAYGROUND_RECENT.MAX_AGE_MS)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, PLAYGROUND_RECENT.MAX_ITEMS);
  const keepIds = new Set(kept.map((item) => item.id));
  const files = await fsPromises.readdir(dir).catch(() => []);
  await Promise.all(files
    .filter((name) => name.endsWith(".img") && !keepIds.has(name.slice(0, -4)))
    .map((name) => fsPromises.unlink(path.join(dir, name)).catch(() => {})));
  return kept;
}

async function keepPlaygroundImage(job) {
  const keep = job.keep;
  job.keep = null;
  try {
    const dataUrl = await imageResultToDataUrl(job.result);
    const match = /^data:([\w.+/-]+);base64,(.*)$/s.exec(dataUrl);
    if (!match) throw new Error("not a base64 image");
    const bytes = Buffer.from(match[2], "base64");
    await withPlaygroundLock(job.userId, async () => {
      const dir = playgroundRecentDir(job.userId);
      const indexFile = path.join(dir, "index.json");
      const createdAt = Date.now();
      const item = {
        id: `r_${createdAt}_${randomUUID().replace(/-/g, "").slice(0, 8)}`,
        createdAt,
        tool: keep.tool,
        model: keep.model,
        prompt: keep.prompt,
        mime: match[1],
      };
      await fsPromises.writeFile(path.join(dir, `${item.id}.img`), bytes);
      const items = await readJsonFile(indexFile, []);
      await writeJsonFileAtomic(indexFile, await prunePlaygroundRecent(dir, [item, ...(Array.isArray(items) ? items : [])]));
    });
  } catch (error) {
    console.warn(`[playground] could not keep the picture from job ${job.id}:`, error.message);
  }
}

app.get("/api/storage/playground-recent", requireAuth, async (req, res) => {
  try {
    const items = await withPlaygroundLock(req.user.userId, async () => {
      const dir = playgroundRecentDir(req.user.userId);
      const indexFile = path.join(dir, "index.json");
      const stored = await readJsonFile(indexFile, []);
      const kept = await prunePlaygroundRecent(dir, Array.isArray(stored) ? stored : []);
      if (kept.length !== stored.length) await writeJsonFileAtomic(indexFile, kept);
      return kept;
    });
    res.json({
      keepDays: PLAYGROUND_RECENT.MAX_AGE_MS / (24 * 60 * 60 * 1000),
      max: PLAYGROUND_RECENT.MAX_ITEMS,
      items: items.map(({ id, createdAt, tool, model, prompt }) => ({
        id, createdAt, tool, model, prompt,
        url: `/api/storage/playground-recent/${id}/image`,
      })),
    });
  } catch (e) {
    console.error("[playground] recent list error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/storage/playground-recent/:id/image", requireAuth, async (req, res) => {
  const id = String(req.params.id);
  if (!PLAYGROUND_RECENT_ID_RE.test(id)) return res.status(400).end();
  const dir = playgroundRecentDir(req.user.userId);
  const items = await readJsonFile(path.join(dir, "index.json"), []);
  const item = Array.isArray(items) ? items.find((entry) => entry.id === id) : null;
  if (!item) return res.status(404).end();
  try {
    const bytes = await fsPromises.readFile(path.join(dir, `${id}.img`));
    res.setHeader("Content-Type", /^image\/[\w.+-]+$/.test(item.mime) ? item.mime : "image/png");
    res.setHeader("Cache-Control", "private, max-age=86400");
    res.send(bytes);
  } catch (error) {
    res.status(error.code === "ENOENT" ? 404 : 500).end();
  }
});

app.delete("/api/storage/playground-recent/:id", requireAuth, async (req, res) => {
  const id = String(req.params.id);
  if (!PLAYGROUND_RECENT_ID_RE.test(id)) return res.status(400).json({ error: "invalid id" });
  try {
    await withPlaygroundLock(req.user.userId, async () => {
      const dir = playgroundRecentDir(req.user.userId);
      const indexFile = path.join(dir, "index.json");
      const items = await readJsonFile(indexFile, []);
      await writeJsonFileAtomic(indexFile, (Array.isArray(items) ? items : []).filter((item) => item.id !== id));
      await fsPromises.unlink(path.join(dir, `${id}.img`)).catch(() => {});
    });
    res.json({ success: true });
  } catch (e) {
    console.error("[playground] recent delete error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// The last prompts typed into Generate, Edit and Combine, newest first. Its own
// small file rather than the account config, which is re-sent whole on every
// settings change.
function playgroundPromptsFile(userId) {
  return path.join(getUserDataDir(userId), "playground-prompts.json");
}

function cleanPromptHistory(stored) {
  const history = {};
  for (const tool of PLAYGROUND_PROMPT_TOOLS) {
    const list = stored && Array.isArray(stored[tool]) ? stored[tool] : [];
    history[tool] = list
      .filter((entry) => entry && typeof entry.text === "string" && entry.text.trim())
      .slice(0, PLAYGROUND_PROMPT_HISTORY_MAX);
  }
  return history;
}

app.get("/api/storage/playground-prompts", requireAuth, async (req, res) => {
  res.json(cleanPromptHistory(await readJsonFile(playgroundPromptsFile(req.user.userId), {})));
});

app.post("/api/storage/playground-prompts", requireAuth, async (req, res) => {
  const tool = req.body?.tool;
  const text = typeof req.body?.text === "string" ? req.body.text.trim().slice(0, PLAYGROUND_PROMPT_MAX_CHARS) : "";
  if (!PLAYGROUND_PROMPT_TOOLS.has(tool) || !text) return res.status(400).json({ error: "tool and text are required" });
  try {
    const history = await withPlaygroundLock(req.user.userId, async () => {
      const file = playgroundPromptsFile(req.user.userId);
      const current = cleanPromptHistory(await readJsonFile(file, {}));
      current[tool] = [{ text, at: Date.now() }, ...current[tool].filter((entry) => entry.text !== text)]
        .slice(0, PLAYGROUND_PROMPT_HISTORY_MAX);
      await writeJsonFileAtomic(file, current);
      return current;
    });
    res.json(history);
  } catch (e) {
    console.error("[playground] prompt history error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Migrate JSON configuration files to PostgreSQL (Config, Prompts, History, etc.) ─
app.post("/api/storage/migrate-all", requireAuth, async (req, res) => {
  const dir = getUserDataDir(req.user.userId);
  const filesToMigrate = ["config.json", "prompts.json", "history.json"];
  let results = { migrated: [], errors: [] };

  const internalUrl = (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
  const headers = {
    "Content-Type": "application/json",
    "X-User-Id": String(req.user.userId),
    "X-User-Name": String(req.user.username),
    "X-Internal-Secret": INTERNAL_API_SECRET
  };

  for (const file of filesToMigrate) {
    const filePath = path.join(dir, file);
    if (!fs.existsSync(filePath)) continue;

    try {
      const content = await fsPromises.readFile(filePath, "utf8");
      const parsed = JSON.parse(content);
      let itemsToPush = [];
      let endpoint = "";

      if (file === "config.json") {
        endpoint = "config";
        await fetch(`${internalUrl}/api/proxy-data/${endpoint}`, {
          method: "POST", headers, body: JSON.stringify({ config_data: parsed })
        });
      } else if (file === "prompts.json") {
        endpoint = "prompts";
        itemsToPush = Array.isArray(parsed) ? parsed : [];
      } else if (file === "history.json") {
        endpoint = "history";
        itemsToPush = Array.isArray(parsed) ? parsed : [];
      }

      if (itemsToPush.length > 0) {
        for (const item of itemsToPush) {
          await fetch(`${internalUrl}/api/proxy-data/${endpoint}`, {
            method: "POST", headers, body: JSON.stringify({ id: String(item.id || Date.now()), data: item })
          });
        }
      }

      // Rename to avoid migrating again
      await fsPromises.rename(filePath, `${filePath}.migrated`);
      results.migrated.push(file);
    } catch (e) {
      console.error(`Migration failed for ${file}:`, e);
      results.errors.push({ file, error: e.message });
    }
  }

  res.json(results);
});

// ── Migrate cards from legacy cards.json to PostgreSQL ───────────────────────
// ?purge=true  → delete all existing DB cards for this user before migrating
app.post("/api/storage/migrate-cards", requireAuth, async (req, res) => {
  const storeFile = path.join(getUserDataDir(req.user.userId), "cards.json");

  if (!fs.existsSync(storeFile)) {
    return res.json({ total: 0, migrated: 0, skipped: 0, errors: [], message: "No cards.json found — nothing to migrate." });
  }

  let cards;
  try {
    cards = await readJsonStore(storeFile);
  } catch (e) {
    return res.status(500).json({ error: "Failed to read cards.json: " + e.message });
  }

  if (!Array.isArray(cards) || cards.length === 0) {
    return res.json({ total: 0, migrated: 0, skipped: 0, errors: [], message: "cards.json is empty." });
  }

  const internalUrl = (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
  const internalHeaders = {
    "X-User-Id": String(req.user.userId),
    "X-User-Name": String(req.user.username),
    "X-Internal-Secret": INTERNAL_API_SECRET,
  };

  // ── Optional purge: wipe existing DB cards + local cached images first ──────
  if (req.query.purge === "true") {
    console.log(`[Migration] Purging existing cards for user ${req.user.userId}`);
    try {
      const listRes = await fetch(`${internalUrl}/api/cards/`, { headers: internalHeaders });
      if (listRes.ok) {
        const existing = await listRes.json();
        for (const ec of existing) {
          await fetch(`${internalUrl}/api/cards/${ec.id}`, { method: "DELETE", headers: internalHeaders }).catch(() => { });
          const ecImgDir = path.join(getUserDataDir(req.user.userId), "card-images");
          for (const ext of [".img", ".mime"]) {
            const f = path.join(ecImgDir, `${ec.id}${ext}`);
            if (fs.existsSync(f)) await fsPromises.unlink(f).catch(() => { });
          }
        }
        console.log(`[Migration] Purged ${existing.length} existing cards`);
      }
    } catch (e) {
      console.error(`[Migration] Purge error: ${e.message}`);
    }
  }

  let migrated = 0, skipped = 0;
  const errors = [];
  const imgDir = path.join(getUserDataDir(req.user.userId), "card-images");

  // Helper: write imageBase64 to proxy card-images keyed by DB card id
  async function cacheImage(dbId, imageBase64) {
    if (!imageBase64 || !imageBase64.startsWith("data:")) return;
    const parsed = parseStorableImageDataUrl(imageBase64);
    if (!parsed.ok) return;
    try {
      if (!fs.existsSync(imgDir)) fs.mkdirSync(imgDir, { recursive: true });
      await Promise.all([
        fsPromises.writeFile(path.join(imgDir, `${dbId}.img`), Buffer.from(parsed.base64, "base64")),
        fsPromises.writeFile(path.join(imgDir, `${dbId}.mime`), parsed.mime),
      ]);
      console.log(`[Migration] Cached image for DB card ${dbId}`);
    } catch (e) {
      console.warn(`[Migration] Image cache failed for DB card ${dbId}: ${e.message}`);
    }
  }

  for (const card of cards) {
    // Old cards.json format: { characterName, character: {name, description,...}, imageBase64, isPermanent }
    // Fields live under card.character — unwrap it
    const ch = card.character || card;
    const cardName = card.characterName || ch.name || "Unnamed";
    console.log(`[Migration] Processing: "${cardName}" (has image: ${!!(card.imageBase64 || card.image_base64)})`);

    try {
      let saved = false;
      const imageBase64 = card.imageBase64 || card.image_base64 || "";

      // ── Path A: PNG with embedded chara spec — let the backend parse it ─────
      if (imageBase64.startsWith("data:")) {
        const match = imageBase64.match(/^data:([^;]+);base64,(.+)$/s);
        if (match) {
          const mimeType = match[1];
          const imageBuffer = Buffer.from(match[2], "base64");
          const filename = `${cardName.replace(/[^a-zA-Z0-9_-]/g, "_")}.png`;
          const boundary = `----CardMigration${Date.now()}${Math.random().toString(36).slice(2)}`;
          const partHeader = Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`
          );
          const partFooter = Buffer.from(`\r\n--${boundary}--\r\n`);
          const body = Buffer.concat([partHeader, imageBuffer, partFooter]);

          const uploadRes = await fetch(`${internalUrl}/api/cards/upload`, {
            method: "POST",
            headers: {
              ...internalHeaders,
              "Content-Type": `multipart/form-data; boundary=${boundary}`,
              "Content-Length": String(body.length),
            },
            body,
          });

          if (uploadRes.ok) {
            const created = await uploadRes.json();
            await cacheImage(created.id, imageBase64);
            migrated++;
            saved = true;
            console.log(`[Migration] Path A success: "${cardName}" → DB id ${created.id}`);
          } else {
            const errText = await uploadRes.text();
            console.warn(`[Migration] Path A failed for "${cardName}" (${uploadRes.status}): ${errText} — trying Path B`);
          }
        }
      }

      // ── Path B: text fields create + separately cache image ─────────────────
      if (!saved) {
        const dbPayload = {
          name: cardName,
          description: ch.description || "",
          personality: ch.personality || "",
          scenario: ch.scenario || "",
          first_mes: ch.firstMessage || ch.first_mes || "",
          mes_example: ch.mesExample || ch.mes_example || "",
          creatorcomment: ch.creatorNotes || ch.creatorcomment || "",
          tags: Array.isArray(ch.tags) ? ch.tags.join(",") : (ch.tags || ""),
          creator: ch.creator || "",
          character_version: ch.character_version || "",
          alternate_greetings: Array.isArray(ch.alternateGreetings)
            ? JSON.stringify(ch.alternateGreetings)
            : (ch.alternateGreetings || "[]"),
          system_prompt: ch.system_prompt || "",
          post_history_instructions: ch.postHistoryInstructions || ch.post_history_instructions || "",
          character_book: typeof ch.character_book === "object" && ch.character_book
            ? JSON.stringify(ch.character_book)
            : (ch.character_book || ""),
          image_path: "",
        };

        console.log(`[Migration] Path B: "${cardName}" description="${dbPayload.description.slice(0, 50)}"`);

        const createRes = await fetch(`${internalUrl}/api/cards/`, {
          method: "POST",
          headers: { ...internalHeaders, "Content-Type": "application/json" },
          body: JSON.stringify(dbPayload),
        });

        if (createRes.ok) {
          const created = await createRes.json();
          await cacheImage(created.id, imageBase64);
          migrated++;
          console.log(`[Migration] Path B success: "${cardName}" → DB id ${created.id}`);
        } else {
          skipped++;
          const errText = await createRes.text();
          errors.push(`"${cardName}": ${errText}`);
          console.error(`[Migration] Path B failed for "${cardName}": ${errText}`);
        }
      }
    } catch (e) {
      skipped++;
      errors.push(`"${cardName}": ${e.message}`);
      console.error(`[Migration] Exception for "${cardName}": ${e.message}`);
    }
  }

  console.log(`[Migration] Done — user ${req.user.userId}: ${migrated}/${cards.length} migrated, ${skipped} failed`);
  res.json({ total: cards.length, migrated, skipped, errors });
});

// Health check endpoint
app.get("/health", (req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// ── Story Writer availability check ──────────────────────────────────────────
// Probes the JoeAnory backend container-to-container over the shared Docker
// network.  Returns the public URL for the browser tab if reachable.
// requireAuth: only authenticated users need to know if the Story Writer is available.
// The internal container URL is never returned to the client — only the public URL (if set).
app.get("/api/story-app/status", requireAuth, async (req, res) => {
  const internalUrl = (process.env.STORY_APP_URL || "").replace(/\/$/, "");
  const publicUrl = (process.env.STORY_APP_PUBLIC_URL || "").replace(/\/$/, "");

  if (!internalUrl) {
    console.log("Story Writer connection check skipped: STORY_APP_URL is not set.");
    return res.json({ available: false });
  }

  try {
    console.log(`Story Writer connection check: Pinging ${internalUrl}/`);
    const response = await fetch(`${internalUrl}/`, {
      method: "GET",
      timeout: 3000,
    });

    console.log(`Story Writer connection check: Received status ${response.status} ${response.statusText}`);
    if (response.ok) {
      // Return publicUrl if configured; omit the field entirely if not (never expose internal URL).
      const result = { available: true };
      if (publicUrl) result.url = publicUrl;
      console.log(`Story Writer connection check: Success! Returning: ${JSON.stringify(result)}`);
      return res.json(result);
    }
    const errorText = await response.text();
    console.log(`Story Writer connection check: Response not ok. Body: ${errorText}`);
    return res.json({ available: false });
  } catch (err) {
    console.error("Story Writer connection check: Network error or timeout:", err.message);
    return res.json({ available: false });
  }
});

// ── Story Writer Backend Proxy ───────────────────────────────────────────────
app.all("/api/sw/*", requireAuth, async (req, res) => {
  const internalUrl = (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
  // Strip /api/sw from the browser path, then prepend /api since FastAPI mounts all routers under /api
  const targetPath = "/api" + req.originalUrl.replace("/api/sw", "");
  const targetUrl = internalUrl + targetPath;
  // The proxy's own report of finished jobs; never from the browser. (The
  // backend also requires X-Proxy-Job, which this forwarder never sends.)
  let decodedPath = targetPath;
  try { decodedPath = decodeURIComponent(targetPath); } catch (_) { /* keep it raw */ }
  if (/\/push\/+internal/i.test(decodedPath)) return res.status(404).json({ error: "Not found" });

  try {
    const fetchOptions = {
      method: req.method,
      headers: {
        "Content-Type": req.headers["content-type"] || "application/json",
        "X-User-Id": String(req.user.userId),
        "X-User-Name": String(req.user.username),
        "X-Internal-Secret": INTERNAL_API_SECRET
      }
    };
    // Which page asked, so a reply that finishes while it's hidden can push.
    const pageId = String(req.headers["x-page-id"] || "");
    if (PAGE_ID_RE.test(pageId)) fetchOptions.headers["X-Page-Id"] = pageId;

    // Only pass bodies for methods that allow them
    if (["POST", "PUT", "PATCH"].includes(req.method) && req.body && Object.keys(req.body).length > 0) {
      fetchOptions.body = JSON.stringify(req.body);
    }

    const response = await fetch(targetUrl, fetchOptions);

    if (response.headers.get("content-type")?.includes("text/event-stream")) {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      // node-fetch v2 returns a Node.js PassThrough stream — pipe it directly
      response.body.pipe(res);
      return;
    }

    const text = await response.text();
    // The StoryWriter backend rejecting an internal call is not the browser's
    // session expiring — relaying its 401 verbatim would log the user out.
    res.status(upstreamFailureStatus(response.status)).send(text);
  } catch (error) { res.status(500).json({ error: "StoryWriter backend unreachable: " + error.message }); }
});

// The voice list Kokoro *actually* has, asked of the server rather than
// hardcoded. The hardcoded list this replaces had drifted from the running
// container in both directions: it offered bf_isabella, which the server
// rejects with a 400 ("Voice not found"), and it hid fourteen voices the
// server does have. Picking a voice that then fails to synthesize is a
// miserable way to find that out.
//
// Cached briefly because the voice list changes only when the Kokoro image
// does, and the settings screen asks for it on every open.
const KOKORO_VOICE_CACHE_MS = 5 * 60 * 1000;
let kokoroVoiceCache = { voices: null, fetchedAt: 0 };

// Used only when the Kokoro server cannot be reached, so the settings screen
// still shows something rather than an empty dropdown. Deliberately the safe
// subset — every entry here is a stock Kokoro voice.
const KOKORO_FALLBACK_VOICES = [
  "af_heart", "af_alloy", "af_aoede", "af_bella", "af_jessica", "af_kore", "af_nicole", "af_nova", "af_river", "af_sarah", "af_sky",
  "am_adam", "am_echo", "am_eric", "am_fenrir", "am_liam", "am_michael", "am_onyx", "am_puck", "am_santa",
  "bf_alice", "bf_emma", "bf_lily", "bm_daniel", "bm_fable", "bm_george", "bm_lewis",
  "jf_alpha", "jf_gongitsune", "jf_nezumi", "jf_tebukuro", "jm_kumo",
  "zf_xiaobei", "zf_xiaoni", "zf_xiaoxiao", "zf_xiaoyi", "zm_yunjian", "zm_yunxi", "zm_yunxia", "zm_yunyang",
  "ef_dora", "em_alex", "em_santa", "ff_siwis", "hf_alpha", "hf_beta", "hm_omega", "hm_psi",
  "if_sara", "im_nicola", "pf_dora", "pm_alex", "pm_santa",
];

async function getKokoroVoices() {
  const now = Date.now();
  if (kokoroVoiceCache.voices && now - kokoroVoiceCache.fetchedAt < KOKORO_VOICE_CACHE_MS) {
    return { voices: kokoroVoiceCache.voices, live: true };
  }

  const kokoroUrl = (process.env.KOKORO_TTS_URL || "http://kokoro-tts:8880").replace(/\/$/, "");
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const response = await fetch(`${kokoroUrl}/v1/audio/voices`, { signal: controller.signal });
    clearTimeout(timeout);
    if (!response.ok) throw new Error(`Kokoro returned ${response.status}`);

    const data = await response.json();
    // Accept either [{id,name}] or a bare array of strings — different
    // kokoro-fastapi versions have used both shapes.
    const raw = Array.isArray(data) ? data : (data.voices || data.speakers || []);
    const voices = raw
      .map(v => (typeof v === "string" ? v : v?.id || v?.name))
      .filter(v => typeof v === "string" && v)
      .sort();

    if (voices.length === 0) throw new Error("Kokoro returned no voices");

    kokoroVoiceCache = { voices, fetchedAt: now };
    return { voices, live: true };
  } catch (error) {
    console.warn("[TTS] Could not fetch Kokoro voices, using the built-in list:", error.message);
    // A stale cache still beats the hardcoded fallback — it came from this
    // server at some point.
    if (kokoroVoiceCache.voices) return { voices: kokoroVoiceCache.voices, live: true };
    return { voices: KOKORO_FALLBACK_VOICES, live: false };
  }
}

app.get("/api/tts/voices", async (req, res) => {
  try {
    const provider = req.query.provider;
    
    if (provider === "kokoro") {
      const { voices, live } = await getKokoroVoices();
      return res.json({ status: "ready", speakers: voices, live });
    }

    res.json({ status: "ready", speakers: [] });
  } catch (error) {
    res.status(503).json({ status: "error", error: error.message, speakers: [] });
  }
});

// AkinVox Faster Kokoro (the faster-kokoro service): Kokoro-82M with a faster
// decoder, the same request shape as kokoro-fastapi. Returns its response when
// it produced audio, or null so the caller falls back to stock Kokoro.
// FASTER_KOKORO_URL="" turns it off.
// After a network failure it is skipped for a minute, so a stopped container
// costs one DNS/connect timeout rather than one per sentence of narration.
let fasterKokoroDownUntil = 0;
async function fetchFasterKokoro(speechBody, signal) {
  const raw = process.env.FASTER_KOKORO_URL ?? "http://faster-kokoro:8880";
  if (!raw.trim() || Date.now() < fasterKokoroDownUntil) return null;
  try {
    const response = await fetch(`${raw.replace(/\/$/, "")}/v1/audio/speech`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: speechBody,
      signal
    });
    if (response.ok) return response;
    const detail = (await response.text().catch(() => "")).slice(0, 200);
    console.warn(`[TTS] Faster Kokoro ${response.status}, using stock Kokoro: ${detail}`);
  } catch (error) {
    if (signal?.aborted) throw error;
    fasterKokoroDownUntil = Date.now() + 60 * 1000;
    console.warn("[TTS] Faster Kokoro unreachable, using stock Kokoro for 60 s:", error.message);
  }
  return null;
}

app.post("/api/tts/synthesize", async (req, res) => {
  try {
    const { text, voice, speed, provider, googleApiKey, nanogptKey, nanogptModel, nanogptVoice } = req.body;
    console.log(`[Proxy] /api/tts/synthesize called. Provider: ${provider}, Voice requested: ${voice}`);

    // Branch: Kokoro TTS
    if (provider === "kokoro") {
      const kokoroUrl = (process.env.KOKORO_TTS_URL || "http://kokoro-tts:8880").replace(/\/$/, "");
      const speechBody = JSON.stringify({
        model: "kokoro",
        input: text,
        voice: voice || "af_heart",
        response_format: "wav",
        speed: speed || 1.0
      });
      // Stop synthesising if the browser hangs up (Faster Kokoro drops the
      // rest of the text when its caller leaves; stock Kokoro carries on).
      const upstreamAbort = new AbortController();
      res.on("close", () => { if (!res.writableEnded) upstreamAbort.abort(); });

      // Faster Kokoro first (same voices, ~3x faster on CPU). Anything it
      // can't do (legacy v0, Japanese and Mandarin voices) or any failure
      // goes to the stock Kokoro server instead.
      let response = await fetchFasterKokoro(speechBody, upstreamAbort.signal);
      if (!response) {
        response = await fetch(`${kokoroUrl}/v1/audio/speech`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: speechBody,
          signal: upstreamAbort.signal
        });
      }

      if (!response.ok) {
        const errData = await response.text();
        return res.status(upstreamFailureStatus(response.status))
          .send(`Kokoro TTS Error (${response.status}): ${errData}`);
      }

      res.setHeader("Content-Type", "audio/wav");
      res.setHeader("Cache-Control", "no-cache");
      
      // Attempt to copy the duration header if available, but kokoro server might not provide it.
      // Usually standard OpenAI APIs don't provide x-tts-duration-seconds.
      const duration = response.headers.get("x-tts-duration-seconds");
      if (duration) {
        res.setHeader("X-TTS-Duration-Seconds", duration);
      }
      
      response.body.pipe(res);
      return;
    }

    // Branch: Nano-GPT TTS
    if (provider === "nanogpt") {
      const modelName = nanogptModel || "tts-1";
      const isStandardModel = modelName.startsWith("tts-") || modelName.startsWith("openai/");

      if (isStandardModel) {
        // Standard OpenAI-compatible endpoint
        const requestUrl = "https://api.nano-gpt.com/v1/audio/speech";
        const headers = { "Content-Type": "application/json" };
        if (nanogptKey) {
          headers["Authorization"] = `Bearer ${nanogptKey}`;
        }

        const response = await fetch(requestUrl, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: modelName,
            input: text,
            voice: nanogptVoice || "alloy",
            response_format: "mp3",
            speed: speed || 1.0
          }),
        });

        if (!response.ok) {
          const errData = await response.text();
          return res.status(upstreamFailureStatus(response.status))
            .send(`Nano-GPT TTS Error (${response.status}): ${errData}`);
        }

        res.setHeader("Content-Type", "audio/mpeg");
        res.setHeader("Cache-Control", "no-cache");
        response.body.pipe(res);
        return;
      } else {
        // Proprietary Nano-GPT endpoint (for Kokoro, ElevenLabs, etc.)
        const requestUrl = "https://nano-gpt.com/api/tts";
        const headers = { "Content-Type": "application/json" };
        if (nanogptKey) {
          headers["x-api-key"] = nanogptKey;
        }

        const response = await fetch(requestUrl, {
          method: "POST",
          headers,
          body: JSON.stringify({
            text: text,
            model: modelName,
            voice: nanogptVoice || "af_bella",
            speed: speed || 1.0
          }),
        });

        if (!response.ok) {
          const errData = await response.text();
          return res.status(upstreamFailureStatus(response.status))
            .send(`Nano-GPT Custom TTS Error (${response.status}): ${errData}`);
        }

        const contentType = response.headers.get('content-type') || "";
        
        if (contentType.includes("application/json")) {
          let data = await response.json();
          
          // If the job is pending, we must poll for completion
          if (data.status === "pending" && data.runId) {
            let maxAttempts = 60;
            while (data.status !== "completed" && maxAttempts > 0) {
              if (data.status === "error") {
                return res.status(500).send(`Nano-GPT Custom TTS Generation Failed: ${data.error || 'Unknown error'}`);
              }
              
              await new Promise(resolve => setTimeout(resolve, 3000));
              const qs = new URLSearchParams({ runId: data.runId, model: modelName });
              const pollRes = await fetch(`https://nano-gpt.com/api/tts/status?${qs.toString()}`, {
                headers: { 'x-api-key': nanogptKey }
              });
              
              if (!pollRes.ok) {
                const errText = await pollRes.text();
                return res.status(pollRes.status).send(`Nano-GPT Polling Failed: ${errText}`);
              }
              data = await pollRes.json();
              maxAttempts--;
            }
            if (data.status !== "completed") {
              return res.status(500).send("Nano-GPT Custom TTS Polling Timeout.");
            }
          }

          if (data.audioUrl) {
            // Fetch the actual audio file
            const audioRes = await fetch(data.audioUrl);
            if (!audioRes.ok) {
              return res.status(audioRes.status).send(`Nano-GPT Audio Fetch Error: ${audioRes.statusText}`);
            }
            res.setHeader("Content-Type", "audio/mpeg");
            res.setHeader("Cache-Control", "no-cache");
            audioRes.body.pipe(res);
            return;
          } else {
            return res.status(500).json({ error: "No audioUrl returned from Nano-GPT", data });
          }
        } else {
          // Binary audio directly returned
          res.setHeader("Content-Type", "audio/mpeg");
          res.setHeader("Cache-Control", "no-cache");
          response.body.pipe(res);
          return;
        }
      }
    }

    // Branch: Google Cloud TTS
    if (provider && provider.startsWith("google")) {
      if (!googleApiKey) {
        return res.status(401).json({ error: "Google API key is required for Google TTS" });
      }

      const googleUrl = `https://texttospeech.googleapis.com/v1/text:synthesize?key=${googleApiKey}`;
      const languageCode = voice.substring(0, 5) || "en-US"; // e.g., extract 'en-US' from 'en-US-Neural2-F'

      const response = await fetch(googleUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          input: { text },
          voice: { name: voice, languageCode: languageCode },
          audioConfig: { audioEncoding: "LINEAR16", speakingRate: speed || 1.0 }
        }),
      });

      if (!response.ok) {
        const errData = await response.text();
        return res.status(upstreamFailureStatus(response.status))
          .send(`Google TTS Error (${response.status}): ${errData}`);
      }

      const data = await response.json();
      // Google returns base64 encoded audio in the 'audioContent' field
      const audioBuffer = Buffer.from(data.audioContent, 'base64');
      res.setHeader("Content-Type", "audio/wav");
      res.setHeader("Cache-Control", "no-cache");
      return res.send(audioBuffer);
    }

    return res.status(400).json({ error: "Invalid or unsupported TTS provider selected." });
  } catch (error) {
    res.status(503).json({ error: "TTS service unreachable: " + error.message });
  }
});

// Fetch Google Voices
app.get("/api/tts/google-voices", async (req, res) => {
  try {
    const apiKey = req.query.key;
    const tier = req.query.tier || 'premium';
    if (!apiKey) return res.status(401).json({ error: "API Key required" });

    const response = await fetch(`https://texttospeech.googleapis.com/v1/voices?key=${apiKey}`);
    if (!response.ok) {
      return res.status(upstreamFailureStatus(response.status))
      .json({ error: `Failed to fetch Google voices (upstream ${response.status})` });
    }

    const data = await response.json();
    // Filter to only include English voices based on tier to keep the list clean
    let voices = [];
    if (tier === 'standard') {
      voices = data.voices
        .filter(v => v.languageCodes[0].startsWith("en-") && v.name.includes("Standard"))
        .map(v => v.name)
        .sort();
    } else {
      voices = data.voices
        .filter(v => v.languageCodes[0].startsWith("en-") && (v.name.includes("Neural2") || v.name.includes("Wavenet")))
        .map(v => v.name)
        .sort();
    }

    res.json({ status: "ready", speakers: voices });
  } catch (error) {
    res.status(503).json({ error: "Failed to fetch voices: " + error.message });
  }
});


// Sampling / formatting parameters forwarded verbatim to the upstream text API
// when the caller supplies them. Previously only model/messages/max_tokens/
// temperature/stream were forwarded, so anything else was silently discarded —
// notably `response_format: {type:"json_object"}`, which several callers send
// believing they get API-level JSON enforcement.
const TEXT_PASSTHROUGH_PARAMS = [
  "top_p",
  "top_k",
  "min_p",
  "typical_p",
  "repetition_penalty",
  "frequency_penalty",
  "presence_penalty",
  "seed",
  "stop",
  "logit_bias",
  "response_format",
  "reasoning_effort",
];

// Nucleus-sampling default. Without it the provider default of 1.0 applies,
// leaving the whole vocabulary tail reachable — at higher temperatures a single
// junk token derails everything generated after it, because the model then
// writes conditioned on that token. Callers may override by sending their own.
const DEFAULT_TEXT_TOP_P = 0.95;

// Lowest max_tokens sent upstream. Reasoning models count their hidden
// thinking against max_tokens, and GLM 5.3 always reasons (nano-gpt rejects
// `reasoning.enabled: false` for it). Measured on the post-history call: the
// reasoning used the whole 150-token cap, leaving the reply empty with
// finish_reason "length". It used between 0 and 1,600 reasoning tokens on calls
// whose answer is under 150. The cap is only a ceiling, so a higher floor costs
// nothing when the model stops early. Callers' prompts still set the length.
const MIN_TEXT_MAX_TOKENS = envInt("MIN_TEXT_MAX_TOKENS", 4096);

// Upper bound on a single upstream text generation. Streaming replies with
// long reasoning can legitimately run for minutes, so this is deliberately
// generous — it exists to stop a black-holed connection hanging forever.
const TEXT_UPSTREAM_TIMEOUT_MS = 10 * 60 * 1000;

// ── Resumable generation jobs ────────────────────────────────────────────────
//
// A CardGen generation is a single streaming HTTP request with nothing
// persisted anywhere. When an iPhone locks, iOS tears the socket down and the
// in-flight character is unrecoverable — the tokens are spent and the result is
// gone. Roleplay Chat, Story Writer and Adventure avoid this because the Python
// backend detaches generation from the response and commits to Postgres.
//
// This gives CardGen the equivalent without moving it onto that backend: when a
// request opts in with `resumable: true`, the upstream read loop writes into a
// job buffer *unconditionally* and forwarding to the client becomes best-effort.
// A client that comes back can replay from a byte it has not seen yet.
//
// Deliberately in-memory: a generation lasts under a minute, so a proxy restart
// mid-flight is rare and acceptable (the client treats it as an eviction).
//
// Shared with image generation/editing (`/api/image/generations` below): the
// exact same "socket dies, upstream keeps running and billing" gap existed
// there — nano-gpt would finish and store the image on its own side with
// nothing on ours to hand it back to a client that already gave up. Image
// jobs never stream (there is no `content`/`listeners` traffic for them),
// they just hold `result` until a returning client collects it via
// GET /api/jobs/:id/result, same as a non-streaming text job.

const { randomUUID } = require("crypto");
const { StringDecoder } = require("string_decoder");

// Overridable so retention can be tuned in production without a code change,
// and so the bounds are testable without waiting out minute-long timers.
const JOB_LIMITS = {
  // "Generate 4" uses four at once; this leaves headroom without letting a
  // runaway client pin unbounded memory.
  MAX_RUNNING_PER_USER: envInt("JOB_MAX_RUNNING_PER_USER", 8),
  // A character card is ~10 KB. This is a runaway guard, not a working limit.
  MAX_CONTENT_CHARS: envInt("JOB_MAX_CONTENT_CHARS", 1024 * 1024),
  // Long enough for a phone left locked for a while.
  RETENTION_MS: envInt("JOB_RETENTION_MS", 10 * 60 * 1000),
  // A job that finished with nobody reading it, or that sent a "done" push, is
  // kept this long so tapping the notification later still finds it...
  KEPT_RETENTION_MS: envInt("JOB_KEPT_RETENTION_MS", 24 * 60 * 60 * 1000),
  // ...up to this much in all (images are a few MB each); oldest go first.
  KEPT_MAX_BYTES: envInt("JOB_KEPT_MAX_BYTES", 128 * 1024 * 1024),
  // Slack over the 10-minute upstream timeout.
  MAX_RUN_MS: envInt("JOB_MAX_RUN_MS", 20 * 60 * 1000),
  // A finished picture that came with a card and that nobody has collected
  // this long after it was drawn is saved to History (see landImageJob).
  LAND_AFTER_MS: envInt("JOB_LAND_AFTER_MS", 10 * 60 * 1000),
  SWEEP_INTERVAL_MS: envInt("JOB_SWEEP_INTERVAL_MS", 60 * 1000),
};

/** jobId -> job record */
const generationJobs = new Map();

function jobIsExpired(job, now = Date.now()) {
  if (job.status === "running") return now - job.createdAt > JOB_LIMITS.MAX_RUN_MS;
  const keep = job.keptBytes ? JOB_LIMITS.KEPT_RETENTION_MS : JOB_LIMITS.RETENTION_MS;
  return now - (job.completedAt || job.createdAt) > keep;
}

function countRunningJobsForUser(userId) {
  let n = 0;
  for (const job of generationJobs.values()) {
    if (job.userId === userId && job.status === "running" && !jobIsExpired(job)) n++;
  }
  return n;
}

/**
 * `clientRef` is an id the browser generates *before* sending the request. It
 * exists because the server-assigned id arrives in the first SSE frame, which
 * is too late if the socket dies during the initial upstream wait — the job
 * would be running and billing with the client unable to name it. Lookup is
 * always scoped to the authenticated user, so a guessed ref reveals nothing.
 */
function createGenerationJob(userId, abortController, clientRef = null, req = null) {
  const job = {
    notify: req ? jobNotifyInfo(req) : null,
    keep: req ? playgroundKeepFrom(req.body) : null, // Playground: save the picture to Recent when done
    keptBytes: 0, // > 0 once kept for KEPT_RETENTION_MS
    id: randomUUID(),
    clientRef: typeof clientRef === "string" ? clientRef.slice(0, 100) : null,
    userId,
    status: "running",
    content: "",
    result: null, // full upstream JSON, for non-streaming jobs
    finishReason: null,
    error: null,
    createdAt: Date.now(),
    completedAt: null,
    subscribers: 1, // the request that created it is already attached
    listeners: new Set(), // fn(event) for clients tailing this job live
    abort: abortController,
    // Diagnostics only — the reasoning is never replayed to the client.
    reasoningChars: 0,
    reasoningTail: "",
    usage: null,
  };
  generationJobs.set(job.id, job);
  return job;
}

// Which of a clientRef's jobs a returning client wants: a finished one over
// one still running over a failed one, then the newest.
const JOB_STATUS_RANK = { done: 0, running: 1, error: 2 };
function byJobPreference(a, b) {
  return (JOB_STATUS_RANK[a.status] ?? 3) - (JOB_STATUS_RANK[b.status] ?? 3) || b.createdAt - a.createdAt;
}

/**
 * An image request sent again under the same clientRef (the page retrying after
 * its connection dropped or timed out) joins the job already drawing it, or
 * gets the finished picture, instead of paying for a second one. Before this,
 * each retry queued another local-GPU job behind the first. Returns true when
 * it has answered the request. A ref whose only job failed starts afresh.
 */
function joinExistingImageJob(req, res) {
  const { resumable, clientRef } = req.body || {};
  if (!resumable || typeof clientRef !== "string" || !clientRef) return false;
  const ref = clientRef.slice(0, 100);
  const now = Date.now();
  const job = [...generationJobs.values()]
    .filter((j) => j.userId === req.user.userId && j.clientRef === ref && j.status !== "error" && !jobIsExpired(j, now))
    .sort(byJobPreference)[0];
  if (!job) return false;

  const answer = () => {
    if (res.writableEnded || res.destroyed) return;
    if (job.status === "done") return res.json(job.result);
    res.status(502).json({ error: { code: "502", message: job.error || "Generation failed" } });
  };
  if (job.status !== "running") {
    console.log(`[jobs] repeat request for image job ${job.id}: sent the finished result`);
    answer();
    return true;
  }
  console.log(`[jobs] repeat request joined running image job ${job.id}`);
  job.subscribers++;
  job.listeners.add(answer);
  res.on("close", () => {
    job.listeners.delete(answer);
    if (job.status === "running") job.subscribers = Math.max(0, job.subscribers - 1);
  });
  return true;
}

// ── "It's done" pushes (plans/ios-app.md, Stage 3) ──────────────────────────
//
// Each page load sends X-Page-Id (random) and X-Page-View (the tab it's on) with
// its requests, and tells the backend when it is hidden or shown. When the last
// job a page was running finishes, the backend is told; it pushes to the user's
// devices if that page is hidden (or, for a page that never said, if nobody was
// reading the result). A Stop is not reported.

const PAGE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PAGE_VIEWS = new Set(["home", "cardgen", "storywriter", "roleplay", "adventure", "messenger", "playground"]);
const STOPPED_BY_USER = "Generation stopped by user.";

function jobNotifyInfo(req) {
  const page = String(req.headers["x-page-id"] || "");
  if (!PAGE_ID_RE.test(page)) return null; // a page from before Stage 3
  const view = String(req.headers["x-page-view"] || "");
  const label = typeof req.body?.__jobLabel === "string" ? req.body.__jobLabel.slice(0, 80) : "";
  return { page, view: PAGE_VIEWS.has(view) ? view : "", label };
}

/** userId:page -> finished jobs waiting for that page's other jobs to finish. */
const pendingJobPushes = new Map();

function onJobFinished(job) {
  const n = job.notify;
  if (!n) return;
  job.attachedAtFinish = job.subscribers > 0;
  const key = `${job.userId}:${n.page}`;
  const batch = pendingJobPushes.get(key) || [];
  if (job.error !== STOPPED_BY_USER) batch.push(job);
  // "Generate 4" or Compare Models: one push when the last of them is done.
  const othersRunning = [...generationJobs.values()].some(
    (j) => j.status === "running" && j.userId === job.userId && j.notify?.page === n.page,
  );
  if (othersRunning) {
    if (batch.length) pendingJobPushes.set(key, batch);
    return;
  }
  pendingJobPushes.delete(key);
  if (batch.length) {
    sendJobPush(job.userId, batch).catch((err) => console.warn("[push] jobs-done report failed:", err.message));
  }
}

function keepJob(job) {
  if (job.keptBytes) return;
  job.keptBytes = Math.max(1, job.content.length + (job.result ? JSON.stringify(job.result).length : 0));
  capKeptJobs();
}

function capKeptJobs() {
  const kept = [...generationJobs.values()].filter((j) => j.keptBytes).sort((a, b) => a.completedAt - b.completedAt);
  let total = kept.reduce((sum, j) => sum + j.keptBytes, 0);
  for (const j of kept) {
    if (total <= JOB_LIMITS.KEPT_MAX_BYTES) break;
    total -= j.keptBytes;
    j.keptBytes = 0; // back to the normal retention window
  }
}

async function sendJobPush(userId, jobs) {
  const n = jobs[jobs.length - 1].notify;
  const attached = jobs.some((j) => j.attachedAtFinish);
  // A result nobody was reading when it finished is kept longer either way.
  for (const j of jobs) if (!j.attachedAtFinish) keepJob(j);
  const internalUrl = (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const r = await fetch(`${internalUrl}/api/push/internal/jobs-done`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-User-Id": String(userId),
        "X-Internal-Secret": INTERNAL_API_SECRET,
        "X-Proxy-Job": "1",
      },
      body: JSON.stringify({
        page: n.page,
        view: n.view,
        attached,
        items: jobs.slice(-20).map((j) => ({
          label: j.notify.label || "",
          ok: j.status === "done",
          error: String(j.error || "").slice(0, 300),
        })),
      }),
      signal: controller.signal,
    });
    if (!r.ok) {
      console.warn(`[push] jobs-done report refused: ${r.status}`);
      return;
    }
    const out = await r.json();
    if (out.pushed) {
      for (const j of jobs) keepJob(j);
      console.log(`[push] ${jobs.length} finished job(s) pushed to user ${userId} (${n.view || "?"})`);
    }
  } finally {
    clearTimeout(timer);
  }
}

const REASONING_TAIL_CHARS = 2000;

/** Keep a running count and the last stretch of the model's hidden reasoning. */
function noteJobReasoning(job, text) {
  if (!text) return;
  job.reasoningChars += text.length;
  job.reasoningTail = (job.reasoningTail + text).slice(-REASONING_TAIL_CHARS);
}

/**
 * One log line per finished text job. A reply that is empty after a long
 * reasoning run also logs the end of that reasoning: "hit the token limit" and
 * "the model talked itself out of answering" look identical to the client,
 * and the reasoning is the only place the difference shows.
 */
function logTextJobOutcome(job, clientGone) {
  const u = job.usage || {};
  const reasoningTokens = u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens;
  console.log(
    `[jobs] job ${job.id} complete (${job.content.length} chars, ` +
    `reasoning ${job.reasoningChars} chars, finish ${job.finishReason || "?"}` +
    (u.completion_tokens != null
      ? `, completion ${u.completion_tokens} tokens` +
        (reasoningTokens != null ? ` of which reasoning ${reasoningTokens}` : "")
      : "") +
    `, ${clientGone ? "client had detached" : "client attached"})`,
  );
  if (job.content.trim().length < 50 && job.reasoningChars > 0) {
    console.log(`[jobs] job ${job.id} wrote no answer; end of its reasoning:\n${job.reasoningTail}`);
  }
}

// Stop requests that arrive before their generation has registered a job
// (the request is still in flight to the proxy). Keyed by user + clientRef.
const CANCELLED_REF_TTL_MS = 2 * 60 * 1000;
const cancelledClientRefs = new Map();

function wasCancelledEarly(userId, clientRef) {
  if (!clientRef) return false;
  const key = `${userId}:${clientRef}`;
  const at = cancelledClientRefs.get(key);
  if (at == null) return false;
  cancelledClientRefs.delete(key);
  return Date.now() - at < CANCELLED_REF_TTL_MS;
}

function emitToJobListeners(job, event) {
  for (const listener of job.listeners) {
    try {
      listener(event);
    } catch (err) {
      console.error("[jobs] listener failed:", err.message);
    }
  }
}

/** Append assembled text, enforcing the per-job cap. Returns false if capped. */
function appendJobContent(job, text) {
  if (job.status !== "running" || !text) return true;

  if (job.content.length + text.length > JOB_LIMITS.MAX_CONTENT_CHARS) {
    finishGenerationJob(job, "error", {
      error: `Generation exceeded the ${JOB_LIMITS.MAX_CONTENT_CHARS} character buffer limit`,
    });
    if (job.abort && !job.abort.signal.aborted) job.abort.abort();
    return false;
  }

  job.content += text;
  emitToJobListeners(job, { type: "delta", text });
  return true;
}

function finishGenerationJob(job, status, { finishReason, error } = {}) {
  if (job.status !== "running") return; // already terminal — first result wins
  job.status = status;
  job.completedAt = Date.now();
  if (finishReason) job.finishReason = finishReason;
  if (error) job.error = error;
  emitToJobListeners(job, {
    type: status === "error" ? "error" : "done",
    finishReason: job.finishReason,
    error: job.error,
  });
  job.listeners.clear();
  onJobFinished(job);
  if (status === "done" && job.keep && job.result) keepPlaygroundImage(job);
}

/**
 * Incremental SSE parser that pulls assembled text out of the provider's
 * stream. The proxy was previously a dumb byte pipe; buffering by *assembled
 * content* rather than raw bytes is what lets a resume offset survive differing
 * chunk boundaries between the original stream and the replayed one.
 */
function makeSseContentExtractor({ onContent, onFinishReason, onReasoning, onUsage }) {
  let buffer = "";
  // Multi-byte UTF-8 characters can straddle a chunk boundary; decoding each
  // chunk independently would corrupt them.
  const decoder = new StringDecoder("utf8");

  return function feed(chunk) {
    buffer += decoder.write(chunk);
    const lines = buffer.split("\n");
    buffer = lines.pop() || ""; // keep the incomplete trailing line

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      let payload = trimmed.slice(5).trim();
      if (payload === "[DONE]") continue;
      // Some providers double-wrap: "data: data: {...}"
      if (payload.startsWith("data:")) payload = payload.slice(5).trim();

      try {
        const parsed = JSON.parse(payload);
        const delta = parsed.choices?.[0]?.delta;
        const content = delta?.content;
        if (content) onContent(content);
        // nano-gpt puts GLM's thinking in `reasoning`; others use `reasoning_content`.
        const reasoning = delta?.reasoning || delta?.reasoning_content;
        if (reasoning && onReasoning) onReasoning(reasoning);
        const reason = parsed.choices?.[0]?.finish_reason;
        if (reason) onFinishReason(reason);
        if (parsed.usage && onUsage) onUsage(parsed.usage);
      } catch (_) {
        /* keep-alive comments and non-JSON frames are not errors */
      }
    }
  };
}

// ── Landing: a picture nobody came back for ────────────────────────────────
//
// Character Gen's image requests (Regenerate, Gen 4, Compare, takes, Edit, the
// gallery generator, a new card's portrait) carry the card they are for, as
// `__landing: { card, replaceHistoryId? }`. If the page that asked is gone when
// the picture is ready (Safari discarded the tab) the result used to sit in
// the job buffer until it expired, paid for and never seen. Now a picture that
// has not been collected LAND_AFTER_MS after it was drawn is saved as a History
// copy of that card with the picture as its portrait. A page that does come
// back in time collects it as before and nothing is saved.
//
// "Collected" is something the page says, never something assumed here. A
// response written to a socket proves nothing: a locked phone's connection can
// look open long after it is dead. The page confirms with POST
// /api/jobs/collected once it has the picture, or collects it later through
// /api/jobs/:id/result. If a confirmation is lost the picture is saved as well
// as shown, which is the harmless way to be wrong.

function imageLandingFrom(body) {
  const landing = body && body.__landing;
  const card = landing && landing.card && typeof landing.card === "object" && !Array.isArray(landing.card) ? landing.card : null;
  if (!card) return null;
  try {
    if (JSON.stringify(card).length > 2 * 1024 * 1024) return null;
  } catch (_) {
    return null;
  }
  const replaceHistoryId = typeof landing.replaceHistoryId === "string" && /^h_[A-Za-z0-9_]{1,60}$/.test(landing.replaceHistoryId)
    ? landing.replaceHistoryId
    : null;
  return { card, replaceHistoryId };
}

/** Save an uncollected picture with its card. Resolves { historyId, name }, or null if there was nothing to do. */
async function landImageJob(job) {
  if (!job || !job.landing || job.landed || job.collected || job.status !== "done" || !job.result) return null;
  job.landed = true; // claimed first, so a timer and a request can't both save it
  const { card, replaceHistoryId } = job.landing;
  try {
    const imageBase64 = await imageResultToDataUrl(job.result);
    const historyId = await saveHistoryCard(job.userId, {
      isPermanent: false,
      characterName: card.name,
      character: card,
      imageBase64,
      replaceHistoryId: replaceHistoryId || undefined,
    });
    job.landing = null;
    job.landedAs = { historyId, name: card.name || "" };
    console.log(`[jobs] image job ${job.id} was never collected; saved to History as ${historyId}`);
    return job.landedAs;
  } catch (error) {
    job.landed = false;
    console.warn(`[jobs] could not save uncollected image job ${job.id} to History:`, error.message);
    return null;
  }
}

/** Call when an image job with a card finishes: lands it now if asked to, else after the grace period. */
function scheduleImageLanding(job) {
  if (!job || !job.landing || job.status !== "done") return;
  if (job.landNow) {
    landImageJob(job);
    return;
  }
  setTimeout(() => landImageJob(job), JOB_LIMITS.LAND_AFTER_MS).unref();
}

/** SSE frames shaped like the provider's, so the client parser needs no changes. */
function sseDeltaFrame(text) {
  return `data: ${JSON.stringify({
    choices: [{ index: 0, delta: { content: text } }],
  })}\n\n`;
}

function sseFinishFrame(finishReason) {
  return `data: ${JSON.stringify({
    choices: [{ index: 0, delta: {}, finish_reason: finishReason || "stop" }],
  })}\n\n`;
}

function sseErrorFrame(message) {
  return `data: ${JSON.stringify({ error: { message } })}\n\n`;
}

// A connection can stall without closing: on 2026-10-18 a card stream reached
// NPM in full but stopped arriving at a desktop browser 15% in, and the page
// waited forever. A comment frame every few seconds means silence on the
// client really does mean a dead connection, so it can reconnect (see
// STREAM_STALL_MS in api.js). SSE parsers ignore lines starting with ":".
const SSE_HEARTBEAT_MS = 15 * 1000;

function startSseHeartbeat(res) {
  const timer = setInterval(() => {
    if (res.writableEnded || res.destroyed) return clearInterval(timer);
    try {
      res.write(": ping\n\n");
    } catch (_) {
      clearInterval(timer);
    }
  }, SSE_HEARTBEAT_MS);
  const stop = () => clearInterval(timer);
  res.once("close", stop);
  res.once("finish", stop);
  return stop;
}

const jobSweeper = setInterval(() => {
  const now = Date.now();
  for (const [key, at] of cancelledClientRefs) {
    if (now - at > CANCELLED_REF_TTL_MS) cancelledClientRefs.delete(key);
  }
  for (const [id, job] of generationJobs) {
    if (!jobIsExpired(job, now)) continue;
    if (job.status === "running") {
      // Blew the hard cap on running duration — stop billing for it.
      console.warn(`[jobs] hard-capping runaway job ${id}`);
      finishGenerationJob(job, "error", { error: "Generation exceeded the maximum run time" });
      if (job.abort && !job.abort.signal.aborted) job.abort.abort();
      continue; // keep the terminal record around for its retention window
    }
    generationJobs.delete(id);
  }
  capKeptJobs();
}, JOB_LIMITS.SWEEP_INTERVAL_MS);
// Don't hold the event loop open on shutdown.
if (jobSweeper.unref) jobSweeper.unref();

/**
 * Resume a generation, replaying everything after `from` and then tailing live.
 * `from` is a character count of assembled content, not a chunk index.
 */
app.get("/api/jobs/:jobId/stream", requireAuth, (req, res) => {
  const job = generationJobs.get(req.params.jobId);

  if (!job || jobIsExpired(job)) {
    return res.status(404).json({
      error: { code: "404", message: "Job not found or expired" },
    });
  }
  if (job.userId !== req.user.userId) {
    return res.status(403).json({
      error: { code: "403", message: "Job belongs to another user" },
    });
  }

  const from = Math.max(0, parseInt(req.query.from, 10) || 0);

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  // SSE needs unbuffered proxying; streaming already works through NPM, but the
  // resume endpoint is new and should not rely on that config being inherited.
  res.setHeader("X-Accel-Buffering", "no");
  if (res.flushHeaders) res.flushHeaders();

  // No await between reading the backlog and attaching the listener, so a chunk
  // cannot slip through the gap and be lost or duplicated.
  const backlog = job.content.slice(from);
  if (backlog) res.write(sseDeltaFrame(backlog));

  if (job.status !== "running") {
    if (job.status === "error" && job.error) res.write(sseErrorFrame(job.error));
    else res.write(sseFinishFrame(job.finishReason));
    res.write("data: [DONE]\n\n");
    return res.end();
  }

  job.subscribers++;
  startSseHeartbeat(res);
  const listener = (event) => {
    try {
      if (event.type === "delta") {
        res.write(sseDeltaFrame(event.text));
      } else if (event.type === "error") {
        res.write(sseErrorFrame(event.error || "Generation failed"));
        res.write("data: [DONE]\n\n");
        res.end();
      } else {
        res.write(sseFinishFrame(event.finishReason));
        res.write("data: [DONE]\n\n");
        res.end();
      }
    } catch (_) {
      /* client vanished mid-write; the close handler cleans up */
    }
  };
  job.listeners.add(listener);

  res.on("close", () => {
    job.listeners.delete(listener);
    job.subscribers = Math.max(0, job.subscribers - 1);
  });
});

/**
 * Collect the finished result of a non-streaming job.
 *
 * A non-streaming call cannot be resumed partway through — there is no partial
 * output to replay — but it can still be *collected*. Without this the client's
 * retry regenerates the whole thing, which is the remaining half of the
 * double-billing bug that resumable streaming already fixed.
 *
 * 202 while still running, so the caller can poll rather than give up.
 */
app.get("/api/jobs/:jobId/result", requireAuth, (req, res) => {
  const job = generationJobs.get(req.params.jobId);

  if (!job || jobIsExpired(job)) {
    return res.status(404).json({
      error: { code: "404", message: "Job not found or expired" },
    });
  }
  if (job.userId !== req.user.userId) {
    return res.status(403).json({
      error: { code: "403", message: "Job belongs to another user" },
    });
  }

  if (job.status === "running") {
    return res.status(202).json({ status: "running", length: job.content.length });
  }
  if (job.status === "error") {
    return res.status(200).json({ status: "error", error: job.error });
  }

  job.collected = true; // someone came back for it: nothing to land
  return res.json({
    status: "done",
    finishReason: job.finishReason,
    // The original provider payload where we have it, so the client's existing
    // response handling works unchanged; streaming jobs fall back to the text.
    result:
      job.result ||
      { choices: [{ index: 0, message: { content: job.content }, finish_reason: job.finishReason }] },
  });
});

/**
 * The user pressed Stop. Resumable jobs deliberately outlive a dropped socket
 * (a locked phone), so closing the connection is not enough to stop one: the
 * upstream would keep generating, and billing, into the buffer. This aborts it.
 *
 * Body: { clientRefs: string[] }. A ref with no job yet is remembered briefly,
 * so a request still on its way to the proxy is refused when it lands.
 */
app.post("/api/jobs/cancel", requireAuth, (req, res) => {
  const refs = Array.isArray(req.body?.clientRefs)
    ? req.body.clientRefs.filter((r) => typeof r === "string").slice(0, 20)
    : [];
  const userId = req.user.userId;
  let cancelled = 0;
  for (const ref of refs) {
    let found = false;
    for (const job of generationJobs.values()) {
      if (job.userId !== userId || job.clientRef !== ref.slice(0, 100)) continue;
      found = true;
      if (job.status !== "running") continue;
      finishGenerationJob(job, "error", { error: "Generation stopped by user." });
      if (job.abort && !job.abort.signal.aborted) job.abort.abort();
      cancelled++;
      console.log(`[jobs] job ${job.id} cancelled by user`);
    }
    if (!found) cancelledClientRefs.set(`${userId}:${ref.slice(0, 100)}`, Date.now());
  }
  res.json({ cancelled });
});

/**
 * The page has the picture(s): nothing to land. Body: { clientRefs: string[] }.
 */
app.post("/api/jobs/collected", requireAuth, (req, res) => {
  const refs = new Set(
    (Array.isArray(req.body?.clientRefs) ? req.body.clientRefs : [])
      .filter((r) => typeof r === "string")
      .slice(0, 20)
      .map((r) => r.slice(0, 100)),
  );
  let collected = 0;
  for (const job of generationJobs.values()) {
    if (job.userId !== req.user.userId || !job.clientRef || !refs.has(job.clientRef)) continue;
    job.collected = true;
    collected++;
  }
  res.json({ collected });
});

/**
 * A page that loaded and found image jobs its predecessor never collected: save
 * them to History now instead of after the grace period. Body:
 * { clientRefs: string[] }. A job that is still drawing lands when it finishes.
 */
app.post("/api/jobs/land", requireAuth, async (req, res) => {
  const refs = new Set(
    (Array.isArray(req.body?.clientRefs) ? req.body.clientRefs : [])
      .filter((r) => typeof r === "string")
      .slice(0, 20)
      .map((r) => r.slice(0, 100)),
  );
  const landed = [];
  let pending = 0;
  for (const job of generationJobs.values()) {
    if (job.userId !== req.user.userId || !job.clientRef || !refs.has(job.clientRef) || !job.landing) continue;
    if (job.status === "running") {
      job.landNow = true;
      pending++;
    } else {
      const result = await landImageJob(job);
      if (result) landed.push(result);
    }
  }
  res.json({ landed, pending });
});

/**
 * List the caller's live jobs. The safety net for when Safari discards the tab
 * entirely, or the stored jobId turns out to be stale.
 *
 * Shared across text and image generation — jobs already carry their own
 * clientRef/userId, so there is nothing type-specific about looking one up.
 */
app.get("/api/jobs", requireAuth, (req, res) => {
  const now = Date.now();
  const wantRef = req.query.clientRef;
  const list = [];
  for (const job of generationJobs.values()) {
    if (job.userId !== req.user.userId || jobIsExpired(job, now)) continue;
    if (wantRef && job.clientRef !== wantRef) continue;
    list.push({
      id: job.id,
      clientRef: job.clientRef,
      status: job.status,
      createdAt: job.createdAt,
      completedAt: job.completedAt,
      length: job.content.length,
      finishReason: job.finishReason,
      subscribers: job.subscribers,
    });
  }
  list.sort(wantRef ? byJobPreference : (a, b) => b.createdAt - a.createdAt);
  res.json({ jobs: list });
});

/**
 * The upstream request for a text call: where it goes and what is sent. One
 * place, used by the browser-facing route below and by server-run generations
 * (callTextUpstream), so the two can't send differently shaped requests.
 */
function buildTextUpstreamRequest(apiUrl, body) {
  // Append the endpoint path if not already present
  const url = apiUrl.endsWith("/chat/completions") ? apiUrl : `${apiUrl}/chat/completions`;

  // Add OpenRouter-specific headers if using OpenRouter
  const additionalHeaders = apiUrl.includes("openrouter.ai")
    ? {
      "HTTP-Referer": process.env.FRONTEND_URL || "http://localhost:2427",
      "X-Title": "SillyTavern Character Generator",
    }
    : {};

  // Note: `??` not `||` — a caller asking for temperature: 0 (deterministic
  // decoding) must not be silently coerced to 0.7 because 0 is falsy.
  const requestBody = {
    model: body.model,
    messages: body.messages,
    max_tokens: Math.max(body.max_tokens ?? 1000, MIN_TEXT_MAX_TOKENS),
    temperature: body.temperature ?? 0.7,
    stream: body.stream ?? false,
  };
  for (const key of TEXT_PASSTHROUGH_PARAMS) {
    if (body[key] !== undefined) requestBody[key] = body[key];
  }
  if (requestBody.top_p === undefined) requestBody.top_p = DEFAULT_TEXT_TOP_P;

  return { url, additionalHeaders, requestBody };
}

// ── What a text model can do (nano-gpt's catalogue) ──────────────────────────
// Left to itself, nano-gpt picks whether a model thinks before it answers, and
// that default can change overnight: on 2026-12-14 deepseek-v4-pro-0813 went
// from no thinking to enough of it to use up a whole card's max_tokens. So we
// always say, using what the catalogue lists for the model. Only for calls to
// the host the catalogue came from; any other provider is left alone.
const TEXT_CATALOG_URL = process.env.TEXT_CATALOG_URL || "https://nano-gpt.com/api/v1/models?detailed=true";
const TEXT_CATALOG_HOST = new URL(TEXT_CATALOG_URL).host;
const TEXT_CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
const TEXT_CATALOG_RETRY_MS = 5 * 60 * 1000;
const textCatalog = { models: null, nextFetchAt: 0, loading: null };

function loadTextCatalog() {
  textCatalog.loading ||= (async () => {
    try {
      const response = await fetch(TEXT_CATALOG_URL, { timeout: 8000 });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const models = new Map();
      for (const m of (await response.json())?.data || []) {
        if (!m?.id) continue;
        const entry = {
          efforts: m.reasoning?.supported_efforts || m.reasoning_efforts || [],
          maxOutput: m.max_output_tokens || Infinity,
          context: m.context_length || Infinity,
        };
        models.set(m.id, entry);
        // Saved settings can hold an older vendor prefix (zai-org/ for z-ai/).
        const bareName = m.id.split("/").pop();
        if (!models.has(bareName)) models.set(bareName, entry);
      }
      textCatalog.models = models;
      textCatalog.nextFetchAt = Date.now() + TEXT_CATALOG_TTL_MS;
    } catch (err) {
      console.warn("Text model catalogue fetch failed:", err.message);
      textCatalog.nextFetchAt = Date.now() + TEXT_CATALOG_RETRY_MS;
    } finally {
      textCatalog.loading = null;
    }
  })();
  return textCatalog.loading;
}

/** The catalogue's entry for a model, or null. Only the very first load is waited for. */
async function textModelInfo(apiUrl, model) {
  let host = "";
  try { host = new URL(apiUrl).host; } catch (_) { /* not a URL: the call itself will say so */ }
  if (host !== TEXT_CATALOG_HOST || !model) return null;
  if (Date.now() >= textCatalog.nextFetchAt) {
    const loading = loadTextCatalog();
    if (!textCatalog.models) await loading;
  } else if (textCatalog.loading && !textCatalog.models) {
    await textCatalog.loading;
  }
  const id = String(model);
  return textCatalog.models?.get(id) || textCatalog.models?.get(id.split("/").pop()) || null;
}

/**
 * The reasoning_effort to add to a request that doesn't state one: off where
 * the model allows it, else its lowest setting. Null leaves the request alone:
 * a model id that already says (":thinking", ":reasoning-effort/…"), or a call
 * about a picture (the vision models worked as they were).
 */
function defaultReasoningEffort(info, requestBody) {
  if (!info || requestBody.reasoning_effort !== undefined) return null;
  if (/thinking|:reasoning-effort/i.test(requestBody.model)) return null;
  const hasPicture = (requestBody.messages || []).some(
    (m) => Array.isArray(m.content) && m.content.some((part) => part?.type === "image_url"),
  );
  if (hasPicture) return null;
  return ["none", "low"].find((effort) => info.efforts.includes(effort)) || null;
}

/**
 * Send a text request upstream: Bearer auth, then X-API-Key on a 401. Resolves
 * { response, errorText }, with errorText set only when the provider refused.
 */
async function postTextUpstream({ apiUrl, apiKey, url, additionalHeaders, requestBody, signal }) {
  const info = await textModelInfo(apiUrl, requestBody.model);
  const body = { ...requestBody };
  if (info) {
    // max_tokens is a ceiling, but a model with a smaller one can refuse it.
    // Half the context leaves the other half for the prompt.
    body.max_tokens = Math.min(body.max_tokens, info.maxOutput, Math.floor(info.context / 2));
  }
  const effort = defaultReasoningEffort(info, requestBody);
  if (effort) body.reasoning_effort = effort;

  const send = async (payload) => {
    const post = (auth) => fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...auth, ...additionalHeaders },
      body: JSON.stringify(payload),
      signal,
      timeout: TEXT_UPSTREAM_TIMEOUT_MS,
    });
    const response = await post({ Authorization: `Bearer ${apiKey}` });
    if (response.status !== 401) return response;
    console.log("Bearer auth failed, trying X-API-Key...");
    return post({ "X-API-Key": apiKey });
  };

  let response = await send(body);
  if (response.ok) return { response };
  let errorText = await response.text().catch(() => "");
  // The catalogue said the model takes this setting and the host disagreed.
  if (effort && [400, 422].includes(response.status) && /reasoning|effort|thinking/i.test(errorText)) {
    console.warn(`${body.model} refused reasoning_effort "${effort}"; sending without it:`, errorText.slice(0, 200));
    delete body.reasoning_effort;
    response = await send(body);
    if (response.ok) return { response };
    errorText = await response.text().catch(() => "");
  }
  return { response, errorText };
}

/**
 * Call the text model with nobody on the other end of a socket: for
 * generations the proxy runs itself (proxy/runs/card-runs.js). Resolves
 * { content, finishReason, reasoningChars, usage } once the reply is complete;
 * `onContent(text)` is called as it streams. Aborting `signal` rejects with an
 * AbortError. A failed call rejects with "API Error: <status>" and never
 * surfaces as an HTTP 401 to anyone.
 */
async function callTextUpstream({ apiUrl, apiKey, body, signal, onContent, onReasoning }) {
  if (!apiKey) throw new Error("API key is required. Please configure your API settings.");
  if (!apiUrl) throw new Error("API URL is required. Please configure your API Base URL in settings.");
  const { url, additionalHeaders, requestBody } = buildTextUpstreamRequest(apiUrl, body);
  const { response, errorText: details } = await postTextUpstream({ apiUrl, apiKey, url, additionalHeaders, requestBody, signal });
  if (!response.ok) {
    console.error("Text API error (server run):", response.status, details.slice(0, 300));
    const error = new Error(`API Error: ${response.status} ${upstreamErrorDetail(response.status, response.statusText, details)}`.trim());
    error.status = response.status;
    throw error;
  }

  if (!requestBody.stream) {
    const data = await response.json();
    const message = data.choices?.[0]?.message || {};
    return {
      content: message.content || "",
      finishReason: data.choices?.[0]?.finish_reason || null,
      reasoningChars: (message.reasoning || message.reasoning_content || "").length,
      usage: data.usage || null,
    };
  }

  return new Promise((resolve, reject) => {
    let content = "";
    let finishReason = null;
    let reasoningChars = 0;
    let usage = null;
    const feed = makeSseContentExtractor({
      onContent: (text) => { content += text; if (onContent) onContent(text); },
      onFinishReason: (reason) => { finishReason = reason; },
      onReasoning: (text) => { reasoningChars += text.length; if (onReasoning) onReasoning(text); },
      onUsage: (u) => { usage = u; },
    });
    response.body.on("data", feed);
    response.body.on("error", reject);
    response.body.on("end", () => resolve({ content, finishReason: finishReason || "stop", reasoningChars, usage }));
  });
}

// Proxy endpoint for text API
app.post("/api/text/chat/completions", requireAuth, async (req, res) => {
  // Declared outside the try so the catch below can distinguish a deliberate
  // client-disconnect abort from a genuine server error.
  let clientGone = false;
  // Set when the caller opts into resumable buffering; see the job registry above.
  let job = null;
  try {
    const { model, messages, max_tokens, temperature, stream, resumable, clientRef } =
      req.body;

    const apiKey = req.headers["x-api-key"];
    const apiUrl = req.headers["x-api-url"];

    if (!apiKey) {
      console.error("Missing API key in request headers");
      return res.status(401).json({
        error: {
          code: "401",
          message: "API key required",
          details: "Please configure your Text API key in the settings",
        },
      });
    }

    if (!apiUrl) {
      console.error("Missing API URL in request headers");
      return res.status(400).json({
        error: {
          code: "400",
          message: "API URL required",
          details: "Please configure your Text API Base URL in the settings",
        },
      });
    }

    const { url: fullTextUrl, additionalHeaders, requestBody } = buildTextUpstreamRequest(apiUrl, req.body);

    console.log("Proxying text request to:", fullTextUrl);
    console.log("Model:", model);
    console.log("Messages count:", messages?.length || 0);

    const upstreamAbort = new AbortController();

    // Opting in creates a server-side buffer the generation can outlive the
    // socket into. Streaming jobs resume partway through; non-streaming ones
    // cannot be resumed mid-flight, but the finished result is still held so a
    // returning client collects it instead of paying to generate it again.
    if (resumable) {
      const running = countRunningJobsForUser(req.user.userId);
      if (running >= JOB_LIMITS.MAX_RUNNING_PER_USER) {
        return res.status(429).json({
          error: {
            code: "429",
            message: `Too many generations in flight (limit ${JOB_LIMITS.MAX_RUNNING_PER_USER}). Wait for one to finish.`,
          },
        });
      }
      if (wasCancelledEarly(req.user.userId, clientRef)) {
        return res.status(409).json({
          error: { code: "409", message: "Generation stopped by user." },
        });
      }
      job = createGenerationJob(req.user.userId, upstreamAbort, clientRef, req);
    }

    // Abort the upstream generation if the browser goes away. Without this the
    // provider keeps generating — and billing — into a socket nobody is reading.
    // Resumable jobs are the deliberate exception: there the whole point is to
    // let generation finish into the buffer so the client can come back for it.
    const onClientClose = () => {
      clientGone = true;
      if (job && job.status === "running") {
        job.subscribers = Math.max(0, job.subscribers - 1);
        console.log(`[jobs] client detached from job ${job.id}; continuing into buffer`);
        return;
      }
      upstreamAbort.abort();
    };
    res.on("close", onClientClose);

    const { response, errorText } = await postTextUpstream({
      apiUrl, apiKey, url: fullTextUrl, additionalHeaders, requestBody, signal: upstreamAbort.signal,
    });

    if (!response.ok) {
      console.error("Text API error:", response.status, errorText);
      const detail = upstreamErrorDetail(response.status, response.statusText, errorText);
      if (job) {
        finishGenerationJob(job, "error", {
          error: `API Error: ${response.status} ${detail}`.trim(),
        });
      }
      // The page adds "API Error: <status> - " in front of this message.
      return res.status(response.status).json({
        error: {
          code: response.status.toString(),
          message: detail || `API Error: ${response.status}`,
          details: errorText,
        },
      });
    }

    if (stream) {
      // Handle streaming response
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      if (job) res.setHeader("X-Accel-Buffering", "no");
      startSseHeartbeat(res);

      // The client must learn the job id before any content arrives, so it can
      // persist it and still resume if the socket dies on the very next chunk.
      let extractContent = null;
      if (job) {
        if (!clientGone && !res.writableEnded) {
          res.write(`data: ${JSON.stringify({ type: "job", jobId: job.id })}\n\n`);
        }
        extractContent = makeSseContentExtractor({
          onContent: (text) => appendJobContent(job, text),
          onFinishReason: (reason) => {
            job.finishReason = reason;
          },
          onReasoning: (text) => noteJobReasoning(job, text),
          onUsage: (usage) => {
            job.usage = usage;
          },
        });
      }

      response.body.on("data", (chunk) => {
        // Buffer first and unconditionally — the job must complete whether or
        // not anyone is still listening. Forwarding is the side effect now.
        if (extractContent) extractContent(chunk);

        if (clientGone || res.writableEnded) return;

        // Respect backpressure: if the client socket is full, pause the
        // upstream rather than buffering it all in memory for a slow reader.
        if (res.write(chunk) === false) {
          response.body.pause();
          // If the client disappears while paused, 'drain' never fires and a
          // resumable job would stall forever — so resume on close too, and
          // detach both listeners whichever one wins (otherwise repeated
          // backpressure piles up 'close' handlers on res).
          const resume = () => {
            res.off("drain", resume);
            res.off("close", resume);
            response.body.resume();
          };
          res.once("drain", resume);
          res.once("close", resume);
        }
      });

      // Without this listener an upstream failure mid-stream emits an
      // unhandled 'error' event, which can take the whole process down. The
      // headers are already sent by now, so the status code cannot be changed —
      // emit an SSE error frame so the client learns the stream was cut short
      // instead of silently treating a truncated reply as complete.
      response.body.on("error", (err) => {
        console.error("Text API stream error:", err.message);
        // Record on the job even with nobody attached, so a returning client is
        // told the generation failed rather than waiting on a dead stream.
        if (job) {
          finishGenerationJob(job, "error", {
            error: `Upstream stream failed: ${err.message}`,
          });
        }
        if (clientGone || res.writableEnded) return;
        try {
          res.write(
            `data: ${JSON.stringify({
              error: { message: `Upstream stream failed: ${err.message}` },
            })}\n\n`,
          );
        } catch (_) {
          /* client already gone */
        }
        res.end();
      });

      response.body.on("end", () => {
        if (job && job.status === "running") {
          finishGenerationJob(job, "done", { finishReason: job.finishReason || "stop" });
          logTextJobOutcome(job, clientGone);
        }
        if (!res.writableEnded) res.end();
      });
    } else {
      const data = await response.json();
      if (job) {
        const message = data.choices?.[0]?.message;
        job.content = message?.content || message?.reasoning_content || "";
        job.result = data;
        noteJobReasoning(job, message?.reasoning || message?.reasoning_content || "");
        job.usage = data.usage || null;
        job.finishReason = data.choices?.[0]?.finish_reason || null;
        logTextJobOutcome(job, clientGone);
        finishGenerationJob(job, "done", {
          finishReason: data.choices?.[0]?.finish_reason || "stop",
        });
        if (clientGone) {
          console.log(
            `[jobs] job ${job.id} finished after the client had detached ` +
            `(${job.content.length} chars held for collection)`,
          );
        }
      }
      if (!res.writableEnded) res.json(data);
    }
  } catch (error) {
    // A client disconnect aborts the upstream fetch on purpose — that is not a
    // server error and the response is already gone.
    if (clientGone || error.name === "AbortError") {
      console.log("Text request aborted (client disconnected)");
      // A resumable job whose fetch died still needs a terminal state, or a
      // returning client would tail a stream that will never produce anything.
      if (job) {
        finishGenerationJob(job, "error", { error: "Generation was interrupted" });
      }
      return;
    }
    console.error("Proxy error:", error);
    if (job) finishGenerationJob(job, "error", { error: error.message });
    res.status(500).json({
      error: {
        code: "500",
        message: "Internal server error in proxy",
        details: error.message,
      },
    });
  }
});

// Free image generation via Pollinations.ai (no API key required)
app.post("/api/image/free", requireAuth, async (req, res) => {
  try {
    const { prompt, service, model, width, height, seed } = req.body;

    if (!prompt) {
      return res.status(400).json({ error: { code: "400", message: "prompt is required" } });
    }

    if (service !== "pollinations") {
      return res.status(400).json({ error: { code: "400", message: `Unknown free image service: ${service}` } });
    }

    const w = width || 768;
    const h = height || 1024;
    const s = seed !== undefined ? seed : Math.floor(Math.random() * 2147483647);
    const encodedPrompt = encodeURIComponent(prompt);
    const pollinationsUrl = `https://image.pollinations.ai/prompt/${encodedPrompt}?model=${encodeURIComponent(model || "flux")}&width=${w}&height=${h}&nologo=true&seed=${s}`;

    console.log("Free image (Pollinations):", pollinationsUrl.substring(0, 120) + "...");

    const response = await fetch(pollinationsUrl, { timeout: 120000 });

    if (!response.ok) {
      return res.status(response.status).json({
        error: { code: response.status.toString(), message: `Pollinations returned ${response.status}: ${response.statusText}` },
      });
    }

    const contentType = response.headers.get("content-type") || "image/jpeg";
    res.setHeader("Content-Type", contentType);
    res.setHeader("Access-Control-Allow-Origin", "*");
    response.body.pipe(res);
  } catch (error) {
    console.error("Free image proxy error:", error);
    res.status(500).json({ error: { code: "500", message: "Free image proxy error", details: error.message } });
  }
});

// Proxy endpoint for local WebUI Forge image generation
// Accepts { prompt, forge_url } — returns the generated image as an image/png blob
app.post("/api/image/forge", requireAuth, async (req, res) => {
  try {
    const { prompt, forge_url } = req.body;

    if (!prompt) {
      return res.status(400).json({ error: { code: "400", message: "prompt is required" } });
    }

    const forgeHost = (forge_url || "http://127.0.0.1:7860").replace(/\/$/, "");
    const txt2imgUrl = `${forgeHost}/sdapi/v1/txt2img`;

    console.log("Local Forge image request →", txt2imgUrl);
    console.log("Prompt length:", prompt.length);

    const forgePayload = {
      prompt,
      steps: 25,
      cfg_scale: 1,
      width: 896,
      height: 1152,
      sampler_name: "Euler",
    };

    let forgeRes;
    try {
      forgeRes = await fetch(txt2imgUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(forgePayload),
        timeout: 300000, // 5 min — local GPU can be slow on first run
      });
    } catch (connErr) {
      console.error("Forge connection error:", connErr.message);
      return res.status(503).json({
        error: {
          code: "503",
          message: "Cannot connect to WebUI Forge",
          details: `Make sure Forge is running with the --api flag at ${forgeHost}. (${connErr.message})`,
        },
      });
    }

    if (forgeRes.status === 404) {
      return res.status(502).json({
        error: {
          code: "502",
          message: "WebUI Forge API not found (404)",
          details: "Make sure Forge is launched with the --api flag: python webui.py --api",
        },
      });
    }

    if (!forgeRes.ok) {
      const errText = await forgeRes.text().catch(() => forgeRes.statusText);
      console.error("Forge API error:", forgeRes.status, errText);
      return res.status(forgeRes.status).json({
        error: { code: forgeRes.status.toString(), message: `Forge returned ${forgeRes.status}`, details: errText },
      });
    }

    const forgeData = await forgeRes.json();
    const images = forgeData.images;
    if (!images || images.length === 0) {
      return res.status(500).json({ error: { code: "500", message: "Forge returned no images in response" } });
    }

    // images[0] is a raw base64 string (no data URI prefix)
    const imgBuffer = Buffer.from(images[0], "base64");
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Content-Length", imgBuffer.length);
    res.send(imgBuffer);
  } catch (error) {
    console.error("Forge proxy error:", error);
    res.status(500).json({ error: { code: "500", message: "Forge proxy error", details: error.message } });
  }
});

// ── Local ComfyUI (image models on the owner's own GPU) ──────────────────────
//
// Unlike Forge above, this is called server-side: the GPU sits on a home PC the
// browser usually can't reach, but the proxy can — over a private tunnel, to an
// nginx on that PC which checks COMFYUI_API_KEY and only lets through the
// handful of ComfyUI endpoints used here. ComfyUI itself has no auth at all, so
// that nginx is what stands between this and arbitrary code on the PC.
//
// Selected by model id from the ordinary /api/image/generations route, so
// generate, edit, enhance and resumable jobs all work without the frontend
// knowing the model is local. Each model is one workflow in LOCAL_COMFY_MODELS;
// for one that edits, a request carrying `image` is an edit and anything else
// is a fresh generation.

const LOCAL_COMFY = {
  url: (process.env.COMFYUI_URL || "").replace(/\/$/, ""),
  apiKey: process.env.COMFYUI_API_KEY || "",
  // 1MP edits take ~18s on a 16GB card; 4MP spills out of VRAM and takes minutes.
  editMegapixels: parseFloat(process.env.COMFYUI_EDIT_MEGAPIXELS) || 1.0,
  maxMegapixels: parseFloat(process.env.COMFYUI_MAX_MEGAPIXELS) || 2.0,
  maxImageBytes: 20 * 1024 * 1024,
  runTimeoutMs: 10 * 60 * 1000,
};

// Every workflow saves through a SaveImage with this node id, which is where
// the result is read back from.
const LOCAL_COMFY_OUTPUT_NODE = "56";

// To add a model: put its files in the PC's ComfyUI models folders, write a
// buildGraph from the model's official ComfyUI template, and add an entry
// here. `capabilities` is sent to the browser as the starting state of the
// model's Settings tickboxes; `edit` also decides whether `image` is accepted.
const LOCAL_COMFY_MODELS = {
  "local/qwen-image-2.1": {
    name: "Qwen-Image 2.1",
    capabilities: { generate: true, edit: true, combine: true },
    steps: { default: 25, min: 8, max: 50 },
    maxReferences: 3,
    buildGraph: buildQwenImageGraph,
    buildReimagineGraph: buildQwenReimagineGraph,
  },
  // The same model with lightx2v's 4-step Lightning v2 RL LoRA (see
  // QWEN_LIGHTNING). Measured on the PC (2026-11-06, ComfyUI 0.44, warm):
  // 2-3 s per picture against 8-9 s, edits ~3 s against 14-17 s, at least as
  // good on 3 prompts and 3 edits. Steps are fixed by its sigma schedule.
  "local/qwen-image-2.1-lightning": {
    name: "Qwen-Image 2.1 Lightning",
    capabilities: { generate: true, edit: true, combine: true },
    steps: { default: 4, min: 4, max: 4 },
    maxReferences: 3,
    buildGraph: buildQwenLightningGraph,
    buildReimagineGraph: buildQwenLightningReimagineGraph,
    // ⤢ Extend: the picture on a green canvas, as an edit (see QWEN_EXTEND).
    buildExtendGraph: buildQwenExtendGraph,
  },
  "local/z-image-turbo": {
    name: "Z-Image-Turbo",
    capabilities: { generate: true, edit: false },
    steps: { default: 8, min: 4, max: 20 },
    buildGraph: buildZImageTurboGraph,
  },
  "local/krea-2-turbo": {
    name: "Krea-2 Turbo",
    capabilities: { generate: true, edit: false },
    steps: { default: 8, min: 4, max: 20 },
    buildGraph: buildKrea2TurboGraph,
  },
  "local/moss-image": {
    name: "MOSS-Image",
    // The edit LoRA takes up to 4 pictures, but 2-picture edits were poor in
    // every test (2026-10-26, outfit from picture 2 onto picture 1: it copied
    // picture 2's pose and body, bled its lettering across, and undressed the
    // subject; same with and without the uncensored LoRA, at 1 and 0.25 MP).
    // The graph handles several; set combine and maxReferences to try again.
    capabilities: { generate: true, edit: true, combine: false },
    // The template uses 25; OpenMOSS's own default is 50 (slower, a bit cleaner).
    steps: { default: 25, min: 12, max: 50 },
    // The edit LoRA's own node pack defaults to 30.
    editSteps: { default: 30, min: 12, max: 50 },
    maxReferences: 1,
    buildGraph: buildMossGraph,
  },
  // One entry, two checkpoints: Dev draws from a prompt, Edit Turbo (distilled
  // for editing only) does every edit, in 4 steps. Single-picture edits were
  // excellent in tests (2026-10-26, ~6 s warm). With 2 pictures it builds on
  // the LAST one and brings the subject in from the other: "put the person
  // from Image 1 into the room from Image 2" worked, but outfit swaps didn't
  // in either order.
  "local/fibo-2": {
    name: "Bria FIBO 2.0",
    capabilities: { generate: true, edit: true, combine: true },
    steps: { default: 30, min: 12, max: 50 },
    editSteps: { default: 4, min: 4, max: 12 },
    maxReferences: 4,
    buildGraph: buildFibo2Graph,
  },
  // BFL's distilled Klein: generates and edits from 1-10 pictures with one
  // checkpoint. It wants full captions; the app expands edit instructions
  // into one first (writeKleinEditCaption in api-image.js).
  "local/flux3-klein": {
    name: "FLUX.3 Klein",
    capabilities: { generate: true, edit: true, combine: true },
    steps: { default: 16, min: 8, max: 30 },
    // BFL allows 10; each 1 MP reference adds work and VRAM on 16 GB.
    maxReferences: 4,
    buildGraph: buildFlux3KleinGraph,
  },
  // MiniMax H3-Image: one 33B checkpoint, 6 steps, no CFG; generates and
  // edits from up to 16 pictures (see buildMinimaxH3ImageGraph).
  "local/minimax-h3-image": {
    name: "MiniMax H3-Image",
    capabilities: { generate: true, edit: true, combine: true },
    steps: { default: 6, min: 4, max: 12 },
    maxReferences: 4,
    buildGraph: buildMinimaxH3ImageGraph,
  },
  // SenseNova U1.6: one 8B checkpoint, 8 steps with its turbo LoRA, no CFG;
  // generates, edits and combines (see buildSenseNovaGraph).
  "local/sensenova-u16": {
    name: "SenseNova U1.6",
    capabilities: { generate: true, edit: true, combine: true },
    // Fixed by the turbo LoRA, which was distilled to 8.
    steps: { default: 8, min: 8, max: 8 },
    // SenseNova's docs: up to 5 pictures, 1-4 is the useful range.
    maxReferences: 4,
    buildGraph: buildSenseNovaGraph,
  },
  "local/illustrious-xl": {
    name: "Illustrious XL",
    capabilities: { generate: true, edit: false },
    steps: { default: 28, min: 12, max: 50 },
    // SDXL was trained around 1MP; bigger repeats bodies and limbs.
    maxMegapixels: 1.05,
    buildGraph: buildIllustriousGraph,
  },
};

function isLocalComfyModel(model) {
  return Object.hasOwn(LOCAL_COMFY_MODELS, model);
}

// Carries an HTTP status and a message fit to show the user, so the route's
// catch can tell "your PC is off" apart from a genuine proxy bug.
class LocalComfyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function localComfyFetch(pathAndQuery, options = {}) {
  let response;
  try {
    response = await fetch(`${LOCAL_COMFY.url}${pathAndQuery}`, {
      timeout: 30000,
      ...options,
      headers: { ...(options.headers || {}), "X-API-Key": LOCAL_COMFY.apiKey },
    });
  } catch (err) {
    // The detail names the tunnel address — log it, don't hand it to the browser.
    console.error("[comfy] unreachable:", err.message);
    throw new LocalComfyError(503, "Local GPU is offline or unreachable — is the PC on and ComfyUI running?");
  }
  if (response.status === 401 || response.status === 403) {
    throw new LocalComfyError(502, "Local GPU rejected the proxy's API key — check COMFYUI_API_KEY on both ends");
  }
  return response;
}

function roundTo32(n) {
  return Math.max(256, Math.round(n / 32) * 32);
}

// Text-to-image size: honour the requested aspect ratio but cap the area, since
// generation time grows much faster than linearly once VRAM runs out.
function localComfyDims(body, maxMegapixels = LOCAL_COMFY.maxMegapixels) {
  let width = parseInt(body.width, 10);
  let height = parseInt(body.height, 10);
  if (!(width > 0 && height > 0) && typeof body.size === "string") {
    [width, height] = body.size.split("x").map((n) => parseInt(n, 10));
  }
  if (!(width > 0 && height > 0)) [width, height] = [896, 1152];

  const maxPixels = Math.min(maxMegapixels, LOCAL_COMFY.maxMegapixels) * 1024 * 1024;
  if (width * height > maxPixels) {
    const scale = Math.sqrt(maxPixels / (width * height));
    width *= scale;
    height *= scale;
  }
  return { width: roundTo32(width), height: roundTo32(height) };
}

function parseImageDataUri(dataUri) {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/s.exec(dataUri || "");
  if (!match) {
    throw new LocalComfyError(400, "The local model needs the source image as a PNG, JPEG or WebP data URI");
  }
  const buffer = Buffer.from(match[2], "base64");
  if (buffer.length > LOCAL_COMFY.maxImageBytes) {
    throw new LocalComfyError(413, "Source image is too large for the local model (20MB max)");
  }
  return { mime: match[1], buffer };
}

async function uploadLocalComfyImage({ mime, buffer }) {
  const boundary = `----cardgen${randomUUID()}`;
  const ext = mime.split("/")[1].replace("jpeg", "jpg");
  const filename = `cardgen_${randomUUID()}.${ext}`;
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${filename}"\r\n` +
      `Content-Type: ${mime}\r\n\r\n`,
    ),
    buffer,
    Buffer.from(
      `\r\n--${boundary}\r\nContent-Disposition: form-data; name="subfolder"\r\n\r\ncardgen` +
      `\r\n--${boundary}--\r\n`,
    ),
  ]);

  const response = await localComfyFetch("/upload/image", {
    method: "POST",
    headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
    body,
    timeout: 60000,
  });
  if (!response.ok) {
    throw new LocalComfyError(502, `Local GPU refused the image upload (${response.status})`);
  }
  const { name, subfolder } = await response.json();
  return subfolder ? `${subfolder}/${name}` : name;
}

// API-format workflow, built from Comfy's official Qwen-Image 2.1 templates.
// Node ids are arbitrary but kept equal to the template's so the two can be
// compared side by side when the template changes.
function buildQwenImageGraph({ prompt, seed, steps, width, height, sourceImage, sourceImages, reframe }) {
  const combining = sourceImages?.length > 1;
  if (combining) prompt = nameReferencesAs(prompt, "plain");
  const graph = {
    37: { class_type: "UNETLoader", inputs: { unet_name: "qwen_image_2.1_int8_convrot.safetensors", weight_dtype: "default" } },
    38: { class_type: "CLIPLoader", inputs: { clip_name: "qwen3vl_8b_int8_convrot.safetensors", type: "qwen_image", device: "default" } },
    39: { class_type: "VAELoader", inputs: { vae_name: "qwen_image_2.1_vae_bf16.safetensors" } },
    64: {
      class_type: "TextEncodeQwenImage21",
      inputs: { clip: ["38", 0], vae: ["39", 0], prompt, negative_prompt: "", resolution: 1024 },
    },
    3: {
      class_type: "KSampler",
      inputs: {
        model: ["37", 0], positive: ["64", 0], negative: ["64", 1], latent_image: ["62", 0],
        seed, steps, cfg: 1.0, sampler_name: "euler", scheduler: "simple", denoise: 1.0,
      },
    },
    8: { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["39", 0] } },
    [LOCAL_COMFY_OUTPUT_NODE]: { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "cardgen/qwen" } },
  };

  if (sourceImage) {
    // Edit: output keeps the source's aspect ratio. The second resize snaps to
    // the multiple of 32 the model needs; resolution 0 tells the encoder to
    // take the reference at that size rather than rescaling it again.
    Object.assign(graph, {
      78: { class_type: "LoadImage", inputs: { image: sourceImage } },
      79: {
        class_type: "ResizeImageMaskNode",
        inputs: { input: ["78", 0], resize_type: "scale total pixels", "resize_type.megapixels": LOCAL_COMFY.editMegapixels, scale_method: "area" },
      },
      77: {
        class_type: "ResizeImageMaskNode",
        inputs: { input: ["79", 0], resize_type: "scale to multiple", "resize_type.multiple": 32, scale_method: "bicubic" },
      },
      76: { class_type: "GetImageSize", inputs: { image: ["77", 0] } },
      62: { class_type: "EmptyLatentImage", inputs: { width: ["76", 0], height: ["76", 1], batch_size: 1 } },
    });
    graph[64].inputs.resolution = 0;
    graph[64].inputs["images.image_1"] = ["77", 0];
    // Reframe: draw at the size asked for instead. A frame of another shape
    // makes Qwen compose a new shot; at the source's own shape a caption close
    // to the source came back as a near-copy (Messenger photos, 2026-11-09).
    if (reframe) graph[62] = { class_type: "EmptyLatentImage", inputs: { width, height, batch_size: 1 } };
    // Combine: the other pictures join as image_2, image_3… at about the same
    // size. The result takes the first picture's size. Measured on the PC
    // (2026-11-06): plain Qwen 2.1 put a coat from picture 2 onto the woman in
    // picture 1 with 3% of her face changed, and swapped a head convincingly.
    if (combining) {
      addLocalComfyReferences(graph, sourceImages.slice(1)).forEach((ref, i) => {
        graph[64].inputs[`images.image_${i + 2}`] = ref;
      });
    }
  } else {
    graph[62] = { class_type: "EmptyLatentImage", inputs: { width, height, batch_size: 1 } };
  }
  return graph;
}

// Reimagine: a new picture of the same character, scene and style — a new
// angle, pose or moment — rather than an edit of the old one. Measured on the
// PC (2026-10-19): an ordinary edit keeps the source's composition because the
// source goes in twice, as vision-language tokens (what is in it) and as VAE
// reference latents (where every pixel is), and the latents pin the layout.
// So the first few steps, which settle the composition, see only the vision
// tokens and the prompt; the reference latents join for the rest, pulling the
// face, outfit and textures back to the source without moving anything.
// The earlier they join, the closer the likeness; even from step 2 of 25 the
// new composition held. "loose" leaves them out entirely.
const REIMAGINE_REFERENCE_FROM = { close: 0.12, balanced: 0.24 };

function buildQwenReimagineGraph({ prompt, seed, steps, width, height, sourceImage, likeness }) {
  const encode = (withLatents) => ({
    class_type: "TextEncodeQwenImage21",
    inputs: {
      clip: ["38", 0], prompt, negative_prompt: "", resolution: 0, "images.image_1": ["77", 0],
      ...(withLatents ? { vae: ["39", 0] } : {}),
    },
  });
  const sampler = { cfg: 1.0, sampler_name: "euler", scheduler: "simple", steps, noise_seed: seed };
  const graph = {
    37: { class_type: "UNETLoader", inputs: { unet_name: "qwen_image_2.1_int8_convrot.safetensors", weight_dtype: "default" } },
    38: { class_type: "CLIPLoader", inputs: { clip_name: "qwen3vl_8b_int8_convrot.safetensors", type: "qwen_image", device: "default" } },
    39: { class_type: "VAELoader", inputs: { vae_name: "qwen_image_2.1_vae_bf16.safetensors" } },
    78: { class_type: "LoadImage", inputs: { image: sourceImage } },
    79: {
      class_type: "ResizeImageMaskNode",
      inputs: { input: ["78", 0], resize_type: "scale total pixels", "resize_type.megapixels": LOCAL_COMFY.editMegapixels, scale_method: "area" },
    },
    77: {
      class_type: "ResizeImageMaskNode",
      inputs: { input: ["79", 0], resize_type: "scale to multiple", "resize_type.multiple": 32, scale_method: "bicubic" },
    },
    64: encode(false),
    62: { class_type: "EmptyLatentImage", inputs: { width, height, batch_size: 1 } },
    8: { class_type: "VAEDecode", inputs: { samples: ["4", 0], vae: ["39", 0] } },
    [LOCAL_COMFY_OUTPUT_NODE]: { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "cardgen/reimagine" } },
  };

  const from = REIMAGINE_REFERENCE_FROM[likeness];
  if (!from) {
    graph[4] = {
      class_type: "KSamplerAdvanced",
      inputs: {
        ...sampler, model: ["37", 0], positive: ["64", 0], negative: ["64", 1], latent_image: ["62", 0],
        add_noise: "enable", start_at_step: 0, end_at_step: 10000, return_with_leftover_noise: "disable",
      },
    };
    return graph;
  }
  const split = Math.max(1, Math.round(steps * from));
  graph[65] = encode(true);
  graph[3] = {
    class_type: "KSamplerAdvanced",
    inputs: {
      ...sampler, model: ["37", 0], positive: ["64", 0], negative: ["64", 1], latent_image: ["62", 0],
      add_noise: "enable", start_at_step: 0, end_at_step: split, return_with_leftover_noise: "enable",
    },
  };
  graph[4] = {
    class_type: "KSamplerAdvanced",
    inputs: {
      ...sampler, model: ["37", 0], positive: ["65", 0], negative: ["65", 1], latent_image: ["3", 0],
      add_noise: "disable", start_at_step: split, end_at_step: 10000, return_with_leftover_noise: "disable",
    },
  };
  return graph;
}

// lightx2v's Qwen-Image 2.1 Lightning v2 RL (HF lightx2v/Qwen-Image-2.1-Lightning-v2-RL),
// as the 4-step LoRA from that repo on the same int8 model: generation and
// edits in 4 steps at CFG 1. The sigmas are the release's own
// (inference_config.json), already shifted, so ManualSigmas passes them as they
// are; KSampler's 4-step "simple" schedule is a different one. Licence: the
// Qwen Research License (non-commercial), as for the base model.
const QWEN_LIGHTNING = {
  lora: "qwen_image_21_lightning_v2_rl_4steps_lora_rank64.safetensors",
  sigmas: "1.0, 0.95418, 0.89508, 0.704534, 0.0",
};

// Reimagine on the 4-step schedule: the step after which the reference latents
// join. Measured on the PC (2026-11-06, same prompt and seed): after step 1 the
// face matched the base model's "close"; after 2 it was a little looser; after
// 3 the face and hair drifted (younger, different fringe), as "loose" does.
const QWEN_LIGHTNING_REIMAGINE_SPLIT = { close: 1, balanced: 2 };

// ausboss's Outfit Swap Consistency LoRA (HF ausboss/Qwen-Image-2.1-Outfit-Swap-Consistency-LoRA,
// Qwen Research licence), added under Lightning for a combine that is about
// clothes. Measured on the PC (2026-11-06, coat from picture 2 onto the woman
// in picture 1): plain Lightning shifted the whole picture 6 px and changed 24%
// of her face; with this LoRA, 0 px and 2.8%. The 25-step model doesn't need it
// (3.4% without). It pins the result to picture 1's frame, so it stays out of
// combines that should move things (group shots, a person into a new scene).
const QWEN_OUTFIT_LORA = "qwen-image-2.1-outfit-swap.safetensors";
const OUTFIT_INSTRUCTION_RE = /\b(outfit|cloth(es|ing)?|wear(ing)?|dress(ed)?|garment|costume|uniform|coat|jacket|shirt|t-shirt|blouse|hoodie|sweater|jumper|cardigan|skirt|trousers|pants|jeans|shorts|shoes|boots|hat)\b/i;

function addQwenLightningNodes(graph, { outfit = false } = {}) {
  let model = ["37", 0];
  if (outfit) {
    graph[89] = { class_type: "LoraLoaderModelOnly", inputs: { model, lora_name: QWEN_OUTFIT_LORA, strength_model: 1.0 } };
    model = ["89", 0];
  }
  graph[90] = { class_type: "LoraLoaderModelOnly", inputs: { model, lora_name: QWEN_LIGHTNING.lora, strength_model: 1.0 } };
  graph[91] = { class_type: "KSamplerSelect", inputs: { sampler_name: "euler" } };
  graph[92] = { class_type: "ManualSigmas", inputs: { sigmas: QWEN_LIGHTNING.sigmas } };
}

// A SamplerCustomAdvanced at node `id`, its guider and noise at id*10+1 and
// id*10+2. No seed means no fresh noise: the second half of a split run.
function addQwenLightningSampler(graph, { id, conditioning, latent, sigmas, seed }) {
  const [guider, noise] = [id * 10 + 1, id * 10 + 2];
  graph[guider] = { class_type: "BasicGuider", inputs: { model: ["90", 0], conditioning } };
  graph[noise] = seed === undefined
    ? { class_type: "DisableNoise", inputs: {} }
    : { class_type: "RandomNoise", inputs: { noise_seed: seed } };
  graph[id] = {
    class_type: "SamplerCustomAdvanced",
    inputs: { noise: [String(noise), 0], guider: [String(guider), 0], sampler: ["91", 0], sigmas, latent_image: latent },
  };
}

// The base graph with its KSampler (node 3) swapped for the 4-step sampler.
function buildQwenLightningGraph(args) {
  const graph = buildQwenImageGraph(args);
  addQwenLightningNodes(graph, { outfit: args.sourceImages?.length > 1 && OUTFIT_INSTRUCTION_RE.test(args.prompt) });
  addQwenLightningSampler(graph, { id: 3, conditioning: ["64", 0], latent: ["62", 0], sigmas: ["92", 0], seed: args.seed });
  return graph;
}

// The base model's two-stage reimagine (see above), on the 4-step schedule:
// SplitSigmas does what start/end_at_step do there.
function buildQwenLightningReimagineGraph(args) {
  const split = QWEN_LIGHTNING_REIMAGINE_SPLIT[args.likeness];
  // "close" gives both encodes (64 without latents, 65 with); "loose" only 64.
  const graph = buildQwenReimagineGraph({ ...args, likeness: split ? "close" : "loose" });
  delete graph[3];
  delete graph[4];
  addQwenLightningNodes(graph);
  if (!split) {
    addQwenLightningSampler(graph, { id: 4, conditioning: ["64", 0], latent: ["62", 0], sigmas: ["92", 0], seed: args.seed });
    return graph;
  }
  graph[93] = { class_type: "SplitSigmas", inputs: { sigmas: ["92", 0], step: split } };
  addQwenLightningSampler(graph, { id: 3, conditioning: ["64", 0], latent: ["62", 0], sigmas: ["93", 0], seed: args.seed });
  addQwenLightningSampler(graph, { id: 4, conditioning: ["65", 0], latent: ["3", 0], sigmas: ["93", 1] });
  return graph;
}

// From Comfy's "Z-Image-Turbo: Text to Image" template (bf16 model), loaded as
// fp8_e4m3fn_fast: the 4080's fp8 units then do the maths. Since ComfyUI 0.44
// (#16941) that works with dynamic VRAM instead of falling back to bf16.
// Measured on the PC (2026-11-06, warm, same seeds): 3.5-4.5 s against
// 4.9-6.5 s, a 4 s first load against 17 s, pictures near-identical.
function buildZImageTurboGraph({ prompt, seed, steps, width, height }) {
  return {
    28: { class_type: "UNETLoader", inputs: { unet_name: "z_image_turbo_bf16.safetensors", weight_dtype: "fp8_e4m3fn_fast" } },
    30: { class_type: "CLIPLoader", inputs: { clip_name: "qwen_3_4b.safetensors", type: "lumina2", device: "default" } },
    29: { class_type: "VAELoader", inputs: { vae_name: "ae.safetensors" } },
    11: { class_type: "ModelSamplingAuraFlow", inputs: { model: ["28", 0], shift: 3 } },
    27: { class_type: "CLIPTextEncode", inputs: { clip: ["30", 0], text: prompt } },
    33: { class_type: "ConditioningZeroOut", inputs: { conditioning: ["27", 0] } },
    13: { class_type: "EmptySD3LatentImage", inputs: { width, height, batch_size: 1 } },
    3: {
      class_type: "KSampler",
      inputs: {
        model: ["11", 0], positive: ["27", 0], negative: ["33", 0], latent_image: ["13", 0],
        seed, steps, cfg: 1.0, sampler_name: "res_multistep", scheduler: "simple", denoise: 1.0,
      },
    },
    8: { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["29", 0] } },
    [LOCAL_COMFY_OUTPUT_NODE]: { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "cardgen/zimage" } },
  };
}

// From Comfy's "Krea-2 Int8: Text to Image" template, minus its optional style
// LoRA and LLM prompt-rewriting branches (both off by default there).
function buildKrea2TurboGraph({ prompt, seed, steps, width, height }) {
  return {
    10: { class_type: "UNETLoader", inputs: { unet_name: "krea2_turbo_int8_convrot.safetensors", weight_dtype: "default" } },
    11: { class_type: "CLIPLoader", inputs: { clip_name: "qwen3vl_4b_fp8_scaled.safetensors", type: "krea2", device: "default" } },
    12: { class_type: "VAELoader", inputs: { vae_name: "qwen_image_vae.safetensors" } },
    6: { class_type: "CLIPTextEncode", inputs: { clip: ["11", 0], text: prompt } },
    13: { class_type: "ConditioningZeroOut", inputs: { conditioning: ["6", 0] } },
    5: { class_type: "EmptyLatentImage", inputs: { width, height, batch_size: 1 } },
    3: {
      class_type: "KSampler",
      inputs: {
        model: ["10", 0], positive: ["6", 0], negative: ["13", 0], latent_image: ["5", 0],
        seed, steps, cfg: 1.0, sampler_name: "euler", scheduler: "simple", denoise: 1.0,
      },
    },
    8: { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["12", 0] } },
    [LOCAL_COMFY_OUTPUT_NODE]: { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "cardgen/krea2" } },
  };
}

// From Comfy's "MOSS-Image: Text to Image" template (image_moss_image_t2i),
// flattened out of its subgraph, minus the LLM prompt-upsampler branch: our
// prompts already come from the text model. Its skip-layer-guidance switch is
// off by default there too. The int8 text encoder replaces the template's
// w4a8 one (the PC has that file). Unlike the turbo models this runs real CFG,
// so the negative prompt matters. It's OpenMOSS's official one minus "nsfw",
// which pushed every picture towards covering up; this is an adult roleplay
// tool, and what a picture shows is the prompt's call.
//
// Always runs with axiomofmind's uncensored LoRA (HF
// axiomofmind/Moss-image-nsfw-uncensored-lora, ComfyUI-keyed file) at its
// card's strength, 0.7, model only. It only takes effect after its trigger
// word, so that leads every prompt. It was trained on explicit photos, so it
// also pulls everything towards a photographic look; that trade-off was the
// owner's choice over a separate NSFW entry.
const MOSS_NSFW_LORA = { file: "MOSS-Image-NSFW-Uncensored-LoRA-ComfyUI.safetensors", strength: 0.7, trigger: "moss_xvstyle" };

// Adds a LoadImage and a resize to about `megapixels` (a multiple of 32) for
// each reference, as Qwen's edit does. Returns the resized image outputs.
function addLocalComfyReferences(graph, sourceImages, megapixels = LOCAL_COMFY.editMegapixels) {
  return sourceImages.map((image, i) => {
    const [load, area, snap] = [100 + i * 10, 101 + i * 10, 102 + i * 10];
    graph[load] = { class_type: "LoadImage", inputs: { image } };
    graph[area] = {
      class_type: "ResizeImageMaskNode",
      inputs: { input: [String(load), 0], resize_type: "scale total pixels", "resize_type.megapixels": megapixels, scale_method: "area" },
    };
    graph[snap] = {
      class_type: "ResizeImageMaskNode",
      inputs: { input: [String(area), 0], resize_type: "scale to multiple", "resize_type.multiple": 32, scale_method: "bicubic" },
    };
    return [String(snap), 0];
  });
}

// "image 1", "<image_1>" and "<Picture 1>" all name a reference; each model
// wants its own.
function nameReferencesAs(prompt, style) {
  const pattern = /<image_([1-9])>|<picture\s+([1-9])>|\b(?:image|picture)\s+([1-9])\b/gi;
  return prompt.replace(pattern, (whole, tagged, pictureTag, plain) => {
    const n = tagged || pictureTag || plain;
    if (style === "tag") return `<image_${n}>`;
    if (style === "picture") return `<Picture ${n}>`;
    return `image ${n}`;
  });
}

// MOSS-Image edits: chinoll's instruction-edit LoRA (Comfy-Org's repack of
// chinoll/Moss-Image-Edit) through ComfyUI's core Text Encode MOSS-Image Edit
// node. In its "Moss-Image-Edit" layout the text encoder never sees the
// pictures, only the DiT does (as reference latents), so the instruction has
// to stand on its own and name the pictures as "image 1", "image 2". The same
// node encodes the negative, so it carries the references too.
// Settings from the LoRA's node pack: CFG 4, shift 5 (MOSS's default), 30 steps.
//
// The uncensored LoRA rides on top, as for generation. Tested on the PC
// (2026-10-26, same seed): without it a navy-uniform edit also turned a crop
// top into a full top and lost a hip tattoo; with it both stayed.
const MOSS_EDIT_LORA = { file: "moss_image_edit_lora_rank_64_bf16.safetensors", strength: 1.0 };

function buildMossEditGraph({ prompt, seed, steps, sourceImages }) {
  const graph = {
    1: { class_type: "UNETLoader", inputs: { unet_name: "moss_image_sft_int8_convrot.safetensors", weight_dtype: "default" } },
    10: {
      class_type: "LoraLoaderModelOnly",
      inputs: { model: ["1", 0], lora_name: MOSS_EDIT_LORA.file, strength_model: MOSS_EDIT_LORA.strength },
    },
    9: {
      class_type: "LoraLoaderModelOnly",
      inputs: { model: ["10", 0], lora_name: MOSS_NSFW_LORA.file, strength_model: MOSS_NSFW_LORA.strength },
    },
    2: { class_type: "CLIPLoader", inputs: { clip_name: "qwen3.5_9b_int8_convrot.safetensors", type: "moss_image", device: "default" } },
    // The full VAE: its encoder makes the reference latents.
    3: { class_type: "VAELoader", inputs: { vae_name: "flux2-vae.safetensors" } },
    8: { class_type: "VAEDecode", inputs: { samples: ["7", 0], vae: ["3", 0] } },
    [LOCAL_COMFY_OUTPUT_NODE]: { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "cardgen/moss_edit" } },
  };
  const refs = addLocalComfyReferences(graph, sourceImages);
  // This node's autogrow inputs count from image_0 (FIBO's from image_1).
  const images = Object.fromEntries(refs.map((ref, i) => [`images.image_${i}`, ref]));
  const encode = (text) => ({
    class_type: "TextEncodeMOSSImageEdit",
    inputs: { clip: ["2", 0], vae: ["3", 0], prompt: text, edit_format: "Moss-Image-Edit", image_strength: 1.0, ...images },
  });
  Object.assign(graph, {
    4: encode(`${MOSS_NSFW_LORA.trigger}, ${nameReferencesAs(prompt, "plain")}`),
    5: encode("worst quality, bad anatomy, watermark, jpeg artifact"),
    // The result is the first picture's size. It must be: with 0.25 MP
    // references under a 1 MP result, MOSS drew a new picture rather than an
    // edit. 0.25 MP for both (the LoRA pack's 512 default) edits as well in
    // 8 s instead of 18, but returns a small picture.
    11: { class_type: "GetImageSize", inputs: { image: refs[0] } },
    6: { class_type: "EmptyFlux2LatentImage", inputs: { width: ["11", 0], height: ["11", 1], batch_size: 1 } },
    7: {
      class_type: "KSampler",
      inputs: {
        model: ["9", 0], positive: ["4", 0], negative: ["5", 0], latent_image: ["6", 0],
        seed, steps, cfg: 4.0, sampler_name: "euler", scheduler: "simple", denoise: 1.0,
      },
    },
  });
  return graph;
}

function buildMossGraph({ prompt, seed, steps, width, height, sourceImages }) {
  if (sourceImages?.length) return buildMossEditGraph({ prompt, seed, steps, sourceImages });
  return {
    1: { class_type: "UNETLoader", inputs: { unet_name: "moss_image_sft_int8_convrot.safetensors", weight_dtype: "default" } },
    9: {
      class_type: "LoraLoaderModelOnly",
      inputs: { model: ["1", 0], lora_name: MOSS_NSFW_LORA.file, strength_model: MOSS_NSFW_LORA.strength },
    },
    2: { class_type: "CLIPLoader", inputs: { clip_name: "qwen3.5_9b_int8_convrot.safetensors", type: "moss_image", device: "default" } },
    3: { class_type: "VAELoader", inputs: { vae_name: "flux2-vae_small.safetensors" } },
    4: { class_type: "CLIPTextEncode", inputs: { clip: ["2", 0], text: `${MOSS_NSFW_LORA.trigger}, ${prompt}` } },
    5: { class_type: "CLIPTextEncode", inputs: { clip: ["2", 0], text: "worst quality, bad anatomy, watermark, jpeg artifact" } },
    6: { class_type: "EmptyFlux2LatentImage", inputs: { width, height, batch_size: 1 } },
    7: {
      class_type: "KSampler",
      inputs: {
        model: ["9", 0], positive: ["4", 0], negative: ["5", 0], latent_image: ["6", 0],
        seed, steps, cfg: 2.5, sampler_name: "er_sde", scheduler: "simple", denoise: 1.0,
      },
    },
    8: { class_type: "VAEDecode", inputs: { samples: ["7", 0], vae: ["3", 0] } },
    [LOCAL_COMFY_OUTPUT_NODE]: { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "cardgen/moss" } },
  };
}

// ⤢ Extend (outpainting) as an ordinary edit, the way ComfyUI's own "any
// aspect ratio" templates do it (Klein 9B image extend, Nano Banana Pro
// outpaint): the picture sits on the larger canvas, the empty room is solid
// green, the edit model is asked to fill the green, and the original is
// pasted back over the result, fading in along the sides that meet new room.
// Tested on the PC (2026-11-26), Qwen-Image 2.1 Lightning, ~4 s warm:
//  - a 16:9 fantasy picture to 1:1 with all the room below: 8 of 8 seeds clean
//    (legs, boots, path, flowers). MOSS AnyPaint, the model used before, drew
//    a book-cover title or a grey panel 3 of 3 times there with no description,
//    and needed a vision-written description of the finished picture to behave;
//  - the same picture with room on all four sides, in one pass: 4 of 4 clean
//    (AnyPaint drew a frame round the picture unless it went in two passes);
//  - a 2:3 crop widened to 3:2: 4 of 4 with no lettering, the scene carried on.
// "Remove the green part" (the Klein template's wording) left a flat grey slab
// once in 8; asking to replace it with more of the scene didn't.
// The overall colour shift was 1-7 of 255, which the fade hides, so no colour
// match node (the templates use KJNodes' ColorMatch; nothing here needs a
// custom node).
const QWEN_EXTEND = {
  prompt: "Replace the green area with more of the same scene, continuing the picture naturally so it becomes one seamless picture.",
  // Canvas size. Qwen draws at the reference's own size (resolution 0), which
  // must be a multiple of 32.
  minMegapixels: 1.0,
  maxMegapixels: 1.5,
  snap: 32,
  maxRoom: 2,
  seamFeatherPx: 32,
  fill: 0x00ff00,
};

// Where the picture sits on the extended canvas. `ratio` is the canvas's
// width / height, `x` and `y` (0..1) place the picture in the free space
// (0 = left / top edge), and `room` (1..2) widens the canvas in both
// directions beyond just fitting the shape. Every size is a multiple of 32.
function extendLayout({ sourceWidth, sourceHeight, ratio, x, y, room }) {
  let canvasW = sourceWidth;
  let canvasH = sourceHeight;
  if (ratio > sourceWidth / sourceHeight) canvasW = sourceHeight * ratio;
  else canvasH = sourceWidth / ratio;
  canvasW *= room;
  canvasH *= room;

  const MP = 1024 * 1024;
  const area = canvasW * canvasH;
  const target = Math.min(Math.max(area, QWEN_EXTEND.minMegapixels * MP), QWEN_EXTEND.maxMegapixels * MP);
  const scale = Math.sqrt(target / area);
  const step = QWEN_EXTEND.snap;
  const snap = (n) => Math.max(step, Math.round(n / step) * step);
  const width = snap(sourceWidth * scale);
  const height = snap(sourceHeight * scale);
  const canvasWidth = Math.max(width, snap(canvasW * scale));
  const canvasHeight = Math.max(height, snap(canvasH * scale));
  const freeX = canvasWidth - width;
  const freeY = canvasHeight - height;
  const left = Math.round((freeX * x) / step) * step;
  const top = Math.round((freeY * y) / step) * step;
  return { width, height, left, right: freeX - left, top, bottom: freeY - top, canvasWidth, canvasHeight };
}

// Checks the page's `extend` block and returns the layout, or throws a 400.
function parseExtendRequest(extend) {
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : NaN);
  const sourceWidth = num(extend.sourceWidth);
  const sourceHeight = num(extend.sourceHeight);
  const ratio = num(extend.ratio);
  const x = num(extend.x ?? 0.5);
  const y = num(extend.y ?? 0.5);
  const room = num(extend.room ?? 1);
  if (!(sourceWidth >= 16 && sourceWidth <= 16384 && sourceHeight >= 16 && sourceHeight <= 16384)) {
    throw new LocalComfyError(400, "Extend needs the picture's size");
  }
  if (!(ratio >= 0.25 && ratio <= 4)) throw new LocalComfyError(400, "Extend's shape must be between 1:4 and 4:1");
  if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) throw new LocalComfyError(400, "Extend's position must be between 0 and 1");
  if (!(room >= 1 && room <= QWEN_EXTEND.maxRoom)) throw new LocalComfyError(400, `Extend's extra room must be between 1 and ${QWEN_EXTEND.maxRoom}`);
  const layout = extendLayout({ sourceWidth, sourceHeight, ratio, x, y, room });
  if (layout.canvasWidth === layout.width && layout.canvasHeight === layout.height) {
    throw new LocalComfyError(400, "The picture is already that shape: pick another shape or add some room");
  }
  return layout;
}

// `prompt` is what the user typed for the new area, or "".
function buildQwenExtendGraph({ prompt, seed, sourceImage, layout }) {
  const wish = (prompt || "").trim();
  const instruction = wish ? `${QWEN_EXTEND.prompt} In the new area: ${/[.!?]$/.test(wish) ? wish : `${wish}.`}` : QWEN_EXTEND.prompt;
  const graph = buildQwenLightningGraph({ prompt: instruction, seed, steps: 4, sourceImage, sourceImages: [sourceImage] });
  // The edit's own resize nodes (79, 77) are replaced by the green canvas,
  // already a multiple of 32, which the encoder takes as it is.
  delete graph[79];
  delete graph[77];
  Object.assign(graph, {
    17: {
      class_type: "ImageScale",
      inputs: { image: ["78", 0], upscale_method: "lanczos", width: layout.width, height: layout.height, crop: "disabled" },
    },
    18: { class_type: "EmptyImage", inputs: { width: layout.canvasWidth, height: layout.canvasHeight, batch_size: 1, color: QWEN_EXTEND.fill } },
    19: { class_type: "ImageCompositeMasked", inputs: { destination: ["18", 0], source: ["17", 0], x: layout.left, y: layout.top, resize_source: false } },
  });
  graph[64].inputs["images.image_1"] = ["19", 0];
  graph[76].inputs.image = ["19", 0];
  // The original pasted back unchanged, fading in only along a side that meets
  // new room, so the join doesn't show.
  const feather = (pad) => (pad > 0 ? QWEN_EXTEND.seamFeatherPx : 0);
  Object.assign(graph, {
    200: { class_type: "SolidMask", inputs: { value: 1.0, width: layout.width, height: layout.height } },
    201: {
      class_type: "FeatherMask",
      inputs: { mask: ["200", 0], left: feather(layout.left), top: feather(layout.top), right: feather(layout.right), bottom: feather(layout.bottom) },
    },
    202: {
      class_type: "ImageCompositeMasked",
      inputs: { destination: ["8", 0], source: ["17", 0], x: layout.left, y: layout.top, resize_source: false, mask: ["201", 0] },
    },
  });
  graph[LOCAL_COMFY_OUTPUT_NODE].inputs.images = ["202", 0];
  graph[LOCAL_COMFY_OUTPUT_NODE].inputs.filename_prefix = "cardgen/extend";
  return graph;
}

// 🖌️ Paint an area: any local edit, with only the painted part kept. The edit
// model works on the whole picture as usual; its result is scaled back to the
// original's size and pasted over the original through the mask (white =
// change), grown a little and softened, so nothing outside the painted area
// changes at all. Tested 2026-11-26 on the PC: Qwen Lightning with a plain
// instruction removed a person cleanly and put a cap on a head first time;
// MOSS AnyPaint needed the whole scene described and, with no description,
// drew something new in the hole (a balloon; with a tighter mask, a different
// person), so it isn't used here.
const PAINT_PASTE = { growPx: 12, blurRadius: 8, blurSigma: 4.0 };

function addPaintPasteBack(graph, { sourceImage, maskImage }) {
  const save = graph[LOCAL_COMFY_OUTPUT_NODE];
  const edited = save.inputs.images;
  Object.assign(graph, {
    900: { class_type: "LoadImage", inputs: { image: sourceImage } },
    901: { class_type: "GetImageSize", inputs: { image: ["900", 0] } },
    902: { class_type: "LoadImageMask", inputs: { image: maskImage, channel: "red" } },
    903: { class_type: "MaskToImage", inputs: { mask: ["902", 0] } },
    904: { class_type: "ImageScale", inputs: { image: ["903", 0], upscale_method: "bilinear", width: ["901", 0], height: ["901", 1], crop: "disabled" } },
    905: { class_type: "ImageToMask", inputs: { image: ["904", 0], channel: "red" } },
    906: { class_type: "ThresholdMask", inputs: { mask: ["905", 0], value: 0.5 } },
    907: { class_type: "GrowMask", inputs: { mask: ["906", 0], expand: PAINT_PASTE.growPx, tapered_corners: true } },
    908: { class_type: "MaskToImage", inputs: { mask: ["907", 0] } },
    909: { class_type: "ImageBlur", inputs: { image: ["908", 0], blur_radius: PAINT_PASTE.blurRadius, sigma: PAINT_PASTE.blurSigma } },
    910: { class_type: "ImageToMask", inputs: { image: ["909", 0], channel: "red" } },
    911: { class_type: "ImageScale", inputs: { image: edited, upscale_method: "lanczos", width: ["901", 0], height: ["901", 1], crop: "disabled" } },
    912: {
      class_type: "ImageCompositeMasked",
      inputs: { destination: ["900", 0], source: ["911", 0], x: 0, y: 0, resize_source: false, mask: ["910", 0] },
    },
  });
  save.inputs.images = ["912", 0];
  return graph;
}

// Bria FIBO 2.0, from the test workflow in ComfyUI's PR #17240 (there is no
// gallery template for the local model yet; the "Bria" templates there call
// Bria's paid API). Dev: 30 steps, CFG 5. Edit Turbo: 4 steps, CFG 1. Both
// euler/simple at the model's default shift. TextEncodeFibo2 makes the latent
// too: for an edit it sizes the result to about 1 MP at the first picture's
// shape, the size Bria trained at, and crops the picture to match.
//
// The prompt can be plain text or Bria's structured JSON caption (keys
// short_description, objects, background_setting, lighting, aesthetics,
// photographic_characteristics, style_medium, context, artistic_style,
// text_render); the encoder tells them apart. An empty negative is the null
// caption FIBO was trained with, so none is set. Pictures are named
// <image_1>…<image_4> in an edit instruction.
//
// Weights: CC BY-NC 4.0 (non-commercial use only).
function buildFibo2Graph({ prompt, seed, steps, width, height, sourceImages }) {
  const editing = sourceImages?.length > 0;
  const graph = {
    1: {
      class_type: "UNETLoader",
      inputs: { unet_name: editing ? "fibo2_edit_turbo_int8_convrot.safetensors" : "fibo2_dev_int8_convrot.safetensors", weight_dtype: "default" },
    },
    2: { class_type: "CLIPLoader", inputs: { clip_name: "qwen3vl_4b_int8_convrot.safetensors", type: "fibo2", device: "default" } },
    3: { class_type: "VAELoader", inputs: { vae_name: "flux2-vae.safetensors" } },
    4: {
      class_type: "TextEncodeFibo2",
      inputs: {
        clip: ["2", 0], prompt: editing ? nameReferencesAs(prompt, "tag") : prompt, negative_prompt: "",
        width: editing ? 0 : width, height: editing ? 0 : height, batch_size: 1,
      },
    },
    6: {
      class_type: "KSampler",
      inputs: {
        model: ["1", 0], positive: ["4", 0], negative: ["4", 1], latent_image: ["4", 2],
        seed, steps, cfg: editing ? 1.0 : 5.0, sampler_name: "euler", scheduler: "simple", denoise: 1.0,
      },
    },
    7: { class_type: "VAEDecode", inputs: { samples: ["6", 0], vae: ["3", 0] } },
    [LOCAL_COMFY_OUTPUT_NODE]: { class_type: "SaveImage", inputs: { images: ["7", 0], filename_prefix: "cardgen/fibo2" } },
  };
  if (editing) {
    // Load only: the encoder scales and crops each picture itself.
    sourceImages.forEach((image, i) => {
      graph[100 + i * 10] = { class_type: "LoadImage", inputs: { image } };
      graph[4].inputs[`images.image_${i + 1}`] = [String(100 + i * 10), 0];
    });
    graph[4].inputs.vae = ["3", 0];
  }
  return graph;
}

// FLUX.3 Image Klein (distilled), from Comfy's "FLUX 3 Image Klein Distilled"
// text-to-image and image-edit templates, minus their prompt-upsampler and
// bounding-box branches. No CFG (the negative is zeroed). Generation: er_sde,
// 15 steps there; edits: euler, 16. Each reference is scaled to ~1 MP and the
// result takes the first one's size (ReferenceMultiLatent's latent output).
// Weights: FLUX Kommunity License (non-commercial), gated on Hugging Face.
function buildFlux3KleinGraph({ prompt, seed, steps, width, height, sourceImages }) {
  const editing = sourceImages?.length > 0;
  const graph = {
    1: { class_type: "UNETLoader", inputs: { unet_name: "flux3-image-klein-int8-convrot.safetensors", weight_dtype: "default" } },
    2: { class_type: "CLIPLoader", inputs: { clip_name: "qwen3vl_4b_int8_convrot.safetensors", type: "flux3", device: "default" } },
    3: { class_type: "VAELoader", inputs: { vae_name: "flux2-vae.safetensors" } },
    4: { class_type: "CLIPTextEncode", inputs: { clip: ["2", 0], text: prompt } },
    5: { class_type: "ConditioningZeroOut", inputs: { conditioning: ["4", 0] } },
    7: {
      class_type: "KSampler",
      inputs: {
        model: ["1", 0], positive: ["4", 0], negative: ["5", 0], latent_image: ["6", 0],
        seed, steps, cfg: 1.0, sampler_name: editing ? "euler" : "er_sde", scheduler: "simple", denoise: 1.0,
      },
    },
    8: { class_type: "VAEDecode", inputs: { samples: ["7", 0], vae: ["3", 0] } },
    [LOCAL_COMFY_OUTPUT_NODE]: { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "cardgen/klein" } },
  };
  if (!editing) {
    graph[6] = { class_type: "EmptyFlux2LatentImage", inputs: { width, height, batch_size: 1 } };
    return graph;
  }
  graph[17] = {
    class_type: "ReferenceMultiLatent",
    inputs: {
      positive: ["4", 0], negative: ["5", 0], vae: ["3", 0],
      resolution: "resize", "resolution.megapixels": LOCAL_COMFY.editMegapixels,
    },
  };
  sourceImages.forEach((image, i) => {
    graph[100 + i * 10] = { class_type: "LoadImage", inputs: { image } };
    graph[17].inputs[`images.image${i}`] = [String(100 + i * 10), 0];
  });
  Object.assign(graph[7].inputs, { positive: ["17", 0], negative: ["17", 1], latent_image: ["17", 2] });
  return graph;
}

// MiniMax H3-Image, from Comfy's image_minimax_h3_image_t2i / _edit templates
// minus their prompt-expander branch (a local Qwen3.5 9B that rewrites the
// instruction; the app's vision model does that job, see writeEditCaption).
// One 33B checkpoint, distilled to 6 steps without CFG, generates and edits
// from 1-16 pictures. The conditioning node encodes the pictures twice, through
// the Qwen3-VL text encoder and as VAE reference latents, and returns the
// latent too: for an edit, at picture 1's size. The prompt names the pictures
// <Picture 1>, <Picture 2>... The text encoder is the H3 video model's own
// (nvfp4; the template's int8 is 27 GB).
// Weights: MiniMax H3-Image Community License, which excludes the UK, EU, US
// and Korea; Joe chose to run it anyway (2026-11-13).
const H3_IMAGE = {
  unet: "minimax_h3_image_pruned_int8_convrot.safetensors",
  clip: "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
  vae: "minimax_h3_image_vae_fp16.safetensors",
  editMegapixels: 1.0,
};

function buildMinimaxH3ImageGraph({ prompt, seed, steps, width, height, sourceImages }) {
  const editing = sourceImages?.length > 0;
  const graph = {
    1: { class_type: "UNETLoader", inputs: { unet_name: H3_IMAGE.unet, weight_dtype: "default" } },
    2: { class_type: "CLIPLoader", inputs: { clip_name: H3_IMAGE.clip, type: "minimax", device: "default" } },
    3: { class_type: "VAELoader", inputs: { vae_name: H3_IMAGE.vae } },
    4: {
      class_type: "MiniMaxH3ImageConditioning",
      inputs: {
        clip: ["2", 0], vae: ["3", 0],
        prompt: editing ? nameReferencesAs(prompt, "picture") : prompt,
        width: editing ? 0 : width, height: editing ? 0 : height,
      },
    },
    5: { class_type: "ConditioningZeroOut", inputs: { conditioning: ["4", 0] } },
    7: {
      class_type: "KSampler",
      inputs: {
        model: ["1", 0], positive: ["4", 0], negative: ["5", 0], latent_image: ["4", 1],
        seed, steps, cfg: 1.0, sampler_name: "euler", scheduler: "simple", denoise: 1.0,
      },
    },
    8: { class_type: "VAEDecode", inputs: { samples: ["7", 0], vae: ["3", 0] } },
    [LOCAL_COMFY_OUTPUT_NODE]: { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "cardgen/h3image" } },
  };
  if (editing) {
    addLocalComfyReferences(graph, sourceImages, H3_IMAGE.editMegapixels).forEach((output, i) => {
      graph[4].inputs[`images.image_${i + 1}`] = output;
    });
  }
  return graph;
}

// SenseNova U1.6 (SenseTime, Apache-2.0), from Comfy's image_sensenova_u16_t2i
// and _image_edit templates, minus their prompt-enhancer branch and their
// self-correction loop (generate, look, redraw, up to 5 passes: the docs say it
// is for text-heavy layouts and off for portraits). One int8 checkpoint holds
// the model, its text side and its VAE; it draws in pixel space. 8 steps at
// CFG 1 with the turbo LoRA. An edit attaches the pictures as references and
// SenseNova Conditioning ("image" task) encodes them with the prompt; the
// result takes the first picture's size.
// Measured on the PC (2026-12-16, warm): ~1 s at 1 MP, 2.4 s at 2 MP, 6 s at
// its trained 4 MP; edits ~4 s at 1 MP. Its edits were the best of any local
// model tried (likeness, tattoos and setting kept; a 2-picture combine right)
// and plain one-line instructions were enough, so no edit caption. Lettering
// was perfect; it follows small details of a long prompt less well than MOSS.
const SENSENOVA = {
  checkpoint: "sensenova_u1.6_8b_mot_int8_convrot.safetensors",
  lora: "sensenova_u1.6_8b_mot_8step_lora_bf16.safetensors",
};

function buildSenseNovaGraph({ prompt, seed, steps, width, height, sourceImages }) {
  const editing = sourceImages?.length > 0;
  const graph = {
    1: { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: SENSENOVA.checkpoint } },
    2: { class_type: "LoraLoaderModelOnly", inputs: { model: ["1", 0], lora_name: SENSENOVA.lora, strength_model: 1.0 } },
    4: { class_type: "CLIPTextEncode", inputs: { clip: ["1", 1], text: editing ? nameReferencesAs(prompt, "plain") : prompt } },
    5: { class_type: "CLIPTextEncode", inputs: { clip: ["1", 1], text: "" } },
    6: { class_type: "EmptyHiDreamO1LatentImage", inputs: { width, height, batch_size: 1 } },
    7: {
      class_type: "KSampler",
      inputs: {
        model: ["2", 0], positive: ["4", 0], negative: ["5", 0], latent_image: ["6", 0],
        seed, steps, cfg: 1.0, sampler_name: "euler", scheduler: "simple", denoise: 1.0,
      },
    },
    8: { class_type: "VAEDecode", inputs: { samples: ["7", 0], vae: ["1", 2] } },
    [LOCAL_COMFY_OUTPUT_NODE]: { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "cardgen/sensenova" } },
  };
  if (!editing) return graph;
  const refs = addLocalComfyReferences(graph, sourceImages);
  graph[9] = { class_type: "HiDreamO1ReferenceImages", inputs: { positive: ["4", 0], negative: ["5", 0] } };
  refs.forEach((ref, i) => { graph[9].inputs[`images.image_${i + 1}`] = ref; });
  graph[10] = {
    class_type: "SenseNovaConditioning",
    inputs: { clip: ["1", 1], conditioning: ["9", 0], negative: ["9", 1], task: "image", max_tokens: 1024 },
  };
  graph[11] = { class_type: "GetImageSize", inputs: { image: refs[0] } };
  graph[6].inputs = { width: ["11", 0], height: ["11", 1], batch_size: 1 };
  // Output 1 of SenseNova Conditioning is the generated text; 2 is the negative.
  Object.assign(graph[7].inputs, { positive: ["10", 0], negative: ["10", 2] });
  return graph;
}

// Plain SDXL text-to-image, as in Comfy's default workflow. The checkpoint is a
// NoobAI-derived v-prediction Illustrious merge; ComfyUI reads the `v_pred` key
// in the file and switches sampling itself. Sampler settings are the ones saved
// in the checkpoint's own metadata. Prompts arrive as tags with the app's
// quality bookends already on, so only the negative is added here, and it
// leaves out "nsfw" for the same reason as MOSS's.
function buildIllustriousGraph({ prompt, seed, steps, width, height }) {
  return {
    4: { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "vxpIllustrious20_beta2.safetensors" } },
    6: { class_type: "CLIPTextEncode", inputs: { clip: ["4", 1], text: prompt } },
    7: {
      class_type: "CLIPTextEncode",
      inputs: {
        clip: ["4", 1],
        text: "lowres, worst quality, low quality, bad anatomy, bad hands, extra digits, fewer digits, " +
          "jpeg artifacts, signature, watermark, username, artist name, blurry, text",
      },
    },
    5: { class_type: "EmptyLatentImage", inputs: { width, height, batch_size: 1 } },
    3: {
      class_type: "KSampler",
      inputs: {
        model: ["4", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0],
        seed, steps, cfg: 5.0, sampler_name: "euler", scheduler: "normal", denoise: 1.0,
      },
    },
    8: { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] } },
    [LOCAL_COMFY_OUTPUT_NODE]: { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "cardgen/illustrious" } },
  };
}

async function waitForLocalComfyResult(promptId) {
  const deadline = Date.now() + LOCAL_COMFY.runTimeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    // ComfyUI's web server stalls for seconds at a time while it swaps the
    // text encoder and diffusion model through VRAM (together they don't fit
    // in 16GB). A poll that fails mid-swap says nothing about the job, which
    // is still running — so keep polling and let only the deadline end it.
    // Treating one failed poll as fatal abandoned live jobs, and the retries
    // queued behind them until every request timed out.
    let entry;
    try {
      const response = await localComfyFetch(`/history/${encodeURIComponent(promptId)}`, { timeout: 30000 });
      if (!response.ok) continue;
      entry = (await response.json())[promptId];
    } catch (err) {
      if (err instanceof LocalComfyError && err.status === 503) continue;
      throw err;
    }
    if (!entry || entry.status?.completed === undefined) continue;

    if (entry.status.status_str !== "success") {
      const failure = (entry.status.messages || []).find(([type]) => type === "execution_error");
      const detail = failure?.[1]?.exception_message || "unknown error";
      throw new LocalComfyError(502, `Local GPU failed to generate the image: ${detail.trim()}`);
    }
    const image = entry.outputs?.[LOCAL_COMFY_OUTPUT_NODE]?.images?.[0];
    if (!image) throw new LocalComfyError(502, "Local GPU finished but produced no image");
    return image;
  }
  throw new LocalComfyError(504, "Local GPU took too long — it may be busy with another job");
}

// Best-effort: take a job we've given up on off the GPU, so it can't sit in
// ComfyUI's queue delaying every request after it. Deleting only affects a job
// still waiting; interrupt (scoped to this prompt id) stops one already running.
async function cancelLocalComfyJob(promptId) {
  const post = (path, body) =>
    localComfyFetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      timeout: 10000,
    }).catch((err) => console.error(`[comfy] cancel ${path} failed:`, err.message));
  await post("/queue", { delete: [promptId] });
  await post("/interrupt", { prompt_id: promptId });
  console.log(`[comfy] cancelled abandoned job ${promptId}`);
}

// Returns the same { data: [{ url }] } shape nano-gpt does, so every existing
// caller's response handling works unchanged. The url is a data URI, which the
// frontend already handles everywhere a result can land.
async function runLocalComfyImage(body) {
  if (!LOCAL_COMFY.url || !LOCAL_COMFY.apiKey) {
    throw new LocalComfyError(503, "The local GPU isn't configured on this server (COMFYUI_URL / COMFYUI_API_KEY)");
  }
  const spec = LOCAL_COMFY_MODELS[body.model];
  const extending = body.extend !== undefined && body.extend !== null;
  let extendLayoutPlan = null;
  if (extending) {
    if (typeof body.extend !== "object") throw new LocalComfyError(400, "extend must be an object");
    if (!spec.buildExtendGraph) throw new LocalComfyError(400, `${spec.name} can't extend pictures`);
    if (!body.image || Array.isArray(body.input_references)) throw new LocalComfyError(400, "Extend needs one source picture");
    if (body.reimagine !== undefined) throw new LocalComfyError(400, "Extend and reimagine can't be combined");
    extendLayoutPlan = parseExtendRequest(body.extend);
  }
  const painting = body.inpaint !== undefined && body.inpaint !== null;
  let paintMask = null;
  if (painting) {
    if (typeof body.inpaint !== "object") throw new LocalComfyError(400, "inpaint must be an object");
    if (!spec.capabilities.edit) throw new LocalComfyError(400, `${spec.name} can't edit images — pick an edit model`);
    if (!body.image || Array.isArray(body.input_references)) throw new LocalComfyError(400, "Painting an area needs one source picture");
    if (extending || body.reimagine !== undefined) throw new LocalComfyError(400, "Paint can't be combined with extend or reimagine");
    if (typeof body.inpaint.mask !== "string") throw new LocalComfyError(400, "Paint needs the painted mask");
    paintMask = parseImageDataUri(body.inpaint.mask);
  }
  // Extend works without a description (buildQwenExtendGraph's own prompt).
  const prompt = (body.prompt || "").trim();
  if (!prompt && !extending) throw new LocalComfyError(400, "A prompt is required");
  // Edit sends one `image`; Combine sends `input_references`, as for nano-gpt.
  const references = Array.isArray(body.input_references) ? body.input_references : body.image ? [body.image] : [];
  // A text-to-image model would silently ignore the source and return an
  // unrelated picture, so refuse instead.
  if (references.length && !spec.capabilities.edit && !extending) {
    throw new LocalComfyError(400, `${spec.name} can't edit images — pick an edit model`);
  }
  if (references.length > 1 && !spec.capabilities.combine) {
    throw new LocalComfyError(400, `${spec.name} takes one picture at a time — pick a model that can combine`);
  }
  if (references.length > (spec.maxReferences || 1)) {
    throw new LocalComfyError(400, `${spec.name} takes at most ${spec.maxReferences || 1} pictures`);
  }
  const likeness = body.reimagine;
  if (likeness !== undefined) {
    if (!["close", "balanced", "loose"].includes(likeness)) {
      throw new LocalComfyError(400, "reimagine must be close, balanced or loose");
    }
    if (!spec.buildReimagineGraph) throw new LocalComfyError(400, `${spec.name} can't reimagine from a picture`);
    if (!body.image) throw new LocalComfyError(400, "Reimagine needs the source picture");
  }

  // Fail fast with a clear message rather than queueing into a PC that's off.
  // A PC that's off fails in milliseconds (refused / unreachable); the long
  // timeout only matters when ComfyUI is up but mid model-swap.
  const health = await localComfyFetch("/system_stats", { timeout: 15000 });
  if (!health.ok) throw new LocalComfyError(503, `Local GPU is not responding (${health.status})`);

  // Parse every picture before uploading any, so a bad second one doesn't
  // leave the first behind on the PC.
  const parsed = references.map(parseImageDataUri);
  const sourceImages = [];
  for (const image of parsed) sourceImages.push(await uploadLocalComfyImage(image));
  const sourceImage = sourceImages[0] || null;
  const maskImage = paintMask ? await uploadLocalComfyImage(paintMask) : null;
  const seed = Number.isInteger(body.seed) && body.seed >= 0 ? body.seed : Math.floor(Math.random() * 2147483647);
  const range = (sourceImage && spec.editSteps) || spec.steps;
  const steps = Math.min(range.max, Math.max(range.min, parseInt(body.steps, 10) || range.default));

  const graph = extending
    ? spec.buildExtendGraph({ prompt: prompt.slice(0, 8000), seed, sourceImage, layout: extendLayoutPlan })
    : (likeness !== undefined ? spec.buildReimagineGraph : spec.buildGraph)({
      prompt: prompt.slice(0, 8000), seed, steps, sourceImage, sourceImages, likeness, reframe: body.reframe === true,
      ...localComfyDims(body, spec.maxMegapixels),
    });
  if (painting) addPaintPasteBack(graph, { sourceImage, maskImage });
  const submit = await localComfyFetch("/prompt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: graph, client_id: "cardgen-proxy" }),
  });
  if (!submit.ok) {
    const detail = await submit.text().catch(() => "");
    console.error("[comfy] prompt rejected:", submit.status, detail.slice(0, 2000));
    throw new LocalComfyError(502, `Local GPU rejected the workflow (${submit.status}) — are the ${spec.name} models installed?`);
  }
  const { prompt_id: promptId } = await submit.json();
  const kind = extending ? `extend (${extendLayoutPlan.canvasWidth}x${extendLayoutPlan.canvasHeight})`
    : painting ? "edit (painted area)"
    : likeness !== undefined ? `reimagine (${likeness})`
    : sourceImages.length > 1 ? `combine (${sourceImages.length} pictures)` : sourceImage ? "edit" : "generation";
  console.log(`[comfy] queued ${spec.name} ${kind} ${promptId}`);

  let image;
  try {
    image = await waitForLocalComfyResult(promptId);
  } catch (err) {
    await cancelLocalComfyJob(promptId);
    throw err;
  }
  const query = new URLSearchParams({ filename: image.filename, subfolder: image.subfolder || "", type: image.type || "output" });
  const view = await localComfyFetch(`/view?${query}`, { timeout: 60000 });
  if (!view.ok) throw new LocalComfyError(502, `Couldn't fetch the finished image from the local GPU (${view.status})`);

  const contentType = view.headers.get("content-type") || "image/png";
  const buffer = await view.buffer();
  return { created: Math.floor(Date.now() / 1000), data: [{ url: `data:${contentType};base64,${buffer.toString("base64")}` }] };
}

// The local-GPU half of /api/image/generations. Same resumable-job contract as
// the nano-gpt path: the image finishes into the job whether or not the client
// is still connected, and a returning client collects it from /api/jobs.
async function handleLocalComfyImage(req, res) {
  const { resumable, clientRef } = req.body;
  let job = null;
  let clientGone = false;
  res.on("close", () => {
    clientGone = true;
    if (job && job.status === "running") job.subscribers = Math.max(0, job.subscribers - 1);
  });

  try {
    if (resumable) {
      if (countRunningJobsForUser(req.user.userId) >= JOB_LIMITS.MAX_RUNNING_PER_USER) {
        return res.status(429).json({
          error: { code: "429", message: `Too many generations in flight (limit ${JOB_LIMITS.MAX_RUNNING_PER_USER}). Wait for one to finish.` },
        });
      }
      job = createGenerationJob(req.user.userId, new AbortController(), clientRef, req);
      job.landing = imageLandingFrom(req.body);
    }

    const data = await runLocalComfyImage(req.body);
    if (job) {
      job.result = data;
      finishGenerationJob(job, "done", { finishReason: "stop" });
      scheduleImageLanding(job);
    }
    if (!res.writableEnded && !clientGone) res.json(data);
  } catch (error) {
    const status = error instanceof LocalComfyError ? error.status : 500;
    console.error("[comfy]", status, error.message);
    if (job) finishGenerationJob(job, "error", { error: error.message });
    if (res.writableEnded || clientGone) return;
    res.status(status).json({ error: { code: String(status), message: error.message } });
  }
}

// Which local models this server can run, for Settings' "Fetch models" to merge
// into the provider's list. Empty when no local GPU is configured, so the option
// never appears on a deployment that can't serve it.
app.get("/api/image/local-models", requireAuth, (req, res) => {
  const configured = !!(LOCAL_COMFY.url && LOCAL_COMFY.apiKey);
  const models = Object.entries(LOCAL_COMFY_MODELS).map(([id, spec]) => ({
    id,
    owned_by: "local",
    local_capabilities: spec.capabilities,
  }));
  res.json({ data: configured ? models : [] });
});

// How each hosted image model takes its output size, from nano-gpt's public
// model list (no API key). Models differ: some want a tier ("1k"/"2k") plus a
// named aspect ratio and reject pixel sizes outright (Nano Banana, 400
// "supports 1K or 2K resolution"), some accept only a fixed list of WxH, some
// any WxH. The client picks the right shape of request from this; see
// applyImageRatio in api-image.js. Cached, since the list is ~1MB and rarely
// changes; a failed fetch serves the last good copy, or an empty map (the
// client then falls back to plain pixel sizes).
const IMAGE_CATALOG_URL = process.env.IMAGE_CATALOG_URL || "https://nano-gpt.com/api/models";
const IMAGE_CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
let imageCatalogCache = { at: 0, models: null };

function summariseImageModel(m) {
  const values = (m.resolutions || []).map((r) => String(r?.value ?? r)).filter(Boolean);
  const sizes = [];
  const tiers = [];
  for (const v of values) {
    const wh = v.match(/^(\d+)\s*[x*×]\s*(\d+)$/i);
    if (wh) sizes.push([parseInt(wh[1], 10), parseInt(wh[2], 10)]);
    else tiers.push(v.toLowerCase());
  }
  const params = m.additionalParams || {};
  return {
    sizes,
    tiers,
    aspectRatios: (params.aspect_ratio?.options || []).map((o) => String(o?.value ?? o)),
    customSize: !!params.customResolution,
  };
}

/** The size catalogue, refreshed when stale. An empty map if it has never loaded. */
async function getImageCatalog() {
  const fresh = imageCatalogCache.models && Date.now() - imageCatalogCache.at < IMAGE_CATALOG_TTL_MS;
  if (!fresh) {
    try {
      const response = await fetch(IMAGE_CATALOG_URL, { timeout: 15000 });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      const image = body?.models?.image || {};
      const entries = Array.isArray(image) ? image.map((m) => [m.id || m.model, m]) : Object.entries(image);
      const models = {};
      for (const [id, m] of entries) if (id && m) models[id] = summariseImageModel(m);
      imageCatalogCache = { at: Date.now(), models };
    } catch (err) {
      console.warn("Image catalog fetch failed:", err.message);
    }
  }
  return imageCatalogCache.models || {};
}

app.get("/api/image/catalog", requireAuth, async (req, res) => {
  res.json({ models: await getImageCatalog() });
});

/**
 * Draw one image with nobody on the other end of a socket: for generations the
 * proxy runs itself (proxy/runs/card-runs.js). Local ComfyUI models and hosted
 * ones, as /api/image/generations does it. Resolves the provider's JSON
 * ({ data: [{ url | b64_json }] }); rejects with the message the page would show.
 */
async function generateImageUpstream({ apiUrl, apiKey, body }) {
  if (isLocalComfyModel(body.model)) return runLocalComfyImage(body);
  if (!apiKey) throw new Error("Image API key required");
  if (!apiUrl) throw new Error("Image API URL required");
  const url = apiUrl.endsWith("/images/generations") ? apiUrl : `${apiUrl}/images/generations`;
  const additionalHeaders = apiUrl.includes("openrouter.ai")
    ? { "HTTP-Referer": process.env.FRONTEND_URL || "http://localhost:2427", "X-Title": "SillyTavern Character Generator" }
    : {};
  const send = (authHeaders) => fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders, ...additionalHeaders },
    body: JSON.stringify(body),
  });
  let response = await send({ Authorization: `Bearer ${apiKey}` });
  if (response.status === 401) response = await send({ "X-API-Key": apiKey });
  if (!response.ok) {
    const details = await response.text().catch(() => "");
    console.error("Image API error (server run):", response.status, details.slice(0, 300));
    let message = response.statusText;
    try {
      const parsed = JSON.parse(details);
      message = parsed.error?.message || parsed.message || message;
    } catch (_) { /* not JSON */ }
    throw new Error(`Image API Error (${response.status}): ${message}`);
  }
  return response.json();
}

/** A result image (remote URL, data: URL or bare base64) as a storable data: URL. */
async function imageResultToDataUrl(result) {
  const first = result?.data?.[0] || {};
  const value = first.url || result?.image || result?.url || "";
  if (value.startsWith("data:")) return value;
  if (first.b64_json) return `data:image/png;base64,${first.b64_json}`;
  if (!value) throw new Error("The image API returned no image");
  assertSafeFetchUrl(value);
  const response = await fetch(value, { timeout: 30000, size: MAX_PROXIED_IMAGE_BYTES });
  if (!response.ok) throw new Error(`Failed to fetch the result image: ${response.status}`);
  const mime = (response.headers.get("content-type") || "image/png").split(";")[0].trim();
  return `data:${mime};base64,${(await response.buffer()).toString("base64")}`;
}

// Proxy endpoint for image API
app.post("/api/image/generations", requireAuth, async (req, res) => {
  // Set when the caller opts into resumable buffering; see the job registry
  // above `/api/text/chat/completions`. Image edits/generations can run past
  // a minute, and a phone locking or backgrounding mid-request tears the
  // socket down exactly like it does for text — nano-gpt finishes and stores
  // the image on its side regardless, so without this the result just has
  // nowhere to land back on the client.
  let job = null;
  let clientGone = false;
  try {
    const { model, prompt, size, resumable, clientRef } = req.body;

    if (joinExistingImageJob(req, res)) return;
    if (isLocalComfyModel(model)) return handleLocalComfyImage(req, res);
    if (req.body.extend !== undefined || req.body.inpaint !== undefined) {
      return res.status(400).json({ error: { code: "400", message: "Extend and painting an area run on the local GPU only" } });
    }

    const apiKey = req.headers["x-api-key"];
    const apiUrl = req.headers["x-api-url"];

    if (!apiKey) {
      console.error("Missing API key in request headers");
      return res.status(401).json({
        error: {
          code: "401",
          message: "Image API key required",
          details: "Please configure your Image API key in the settings",
        },
      });
    }

    if (!apiUrl) {
      console.error("Missing API URL in request headers");
      return res.status(400).json({
        error: {
          code: "400",
          message: "Image API URL required",
          details: "Please configure your Image API Base URL in the settings",
        },
      });
    }

    // Append the endpoint path if not already present
    const fullImageUrl = apiUrl.endsWith("/images/generations")
      ? apiUrl
      : `${apiUrl}/images/generations`;

    console.log("Proxying image request to:", fullImageUrl);
    console.log("Model:", model);
    console.log("Prompt length:", prompt?.length || 0);

    // Use simplified format for all models, but forward all parameters.
    // This supports APIs like NanoGPT that need n, response_format, etc. —
    // minus resumable/clientRef, which are our own bookkeeping and not
    // something the upstream image API should ever see.
    const { resumable: _resumable, clientRef: _clientRef, __jobLabel: _jobLabel, __landing: _landing, __keep: _keep, ...forwardedBody } = req.body;
    const requestBody = {
      ...forwardedBody,
    };

    // Ensure model is set (should be from req.body, but just in case)
    if (!requestBody.model) requestBody.model = model;
    if (!requestBody.prompt) requestBody.prompt = prompt;

    // Add size only if provided by the client and not already in body
    if (size && !requestBody.size) {
      requestBody.size = size;
    }

    // Add OpenRouter-specific headers if using OpenRouter
    const isOpenRouter = apiUrl.includes("openrouter.ai");
    const additionalHeaders = isOpenRouter
      ? {
        "HTTP-Referer": process.env.FRONTEND_URL || "http://localhost:2427",
        "X-Title": "SillyTavern Character Generator",
      }
      : {};

    if (resumable) {
      const running = countRunningJobsForUser(req.user.userId);
      if (running >= JOB_LIMITS.MAX_RUNNING_PER_USER) {
        return res.status(429).json({
          error: {
            code: "429",
            message: `Too many generations in flight (limit ${JOB_LIMITS.MAX_RUNNING_PER_USER}). Wait for one to finish.`,
          },
        });
      }
      // No AbortController tied to the upstream fetch here (unlike text) —
      // the point is the opposite: let the image finish generating into the
      // job regardless of what the client's connection does.
      job = createGenerationJob(req.user.userId, new AbortController(), clientRef, req);
      job.landing = imageLandingFrom(req.body);
    }
    res.on("close", () => {
      clientGone = true;
      if (job && job.status === "running") job.subscribers = Math.max(0, job.subscribers - 1);
    });

    // Try Bearer auth first (most common for image APIs)
    let response = await fetch(fullImageUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        ...additionalHeaders,
      },
      body: JSON.stringify(requestBody),
    });

    // If Bearer fails with 401, try X-API-Key
    if (response.status === 401) {
      console.log("Bearer auth failed for image API, trying X-API-Key...");
      response = await fetch(fullImageUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": apiKey,
          ...additionalHeaders,
        },
        body: JSON.stringify(requestBody),
      });
    }

    if (!response.ok) {
      const errorText = await response.text();
      console.error("Image API error:", response.status, errorText);
      if (job) {
        finishGenerationJob(job, "error", {
          error: `Image API Error: ${response.status} ${response.statusText}`,
        });
      }
      if (res.writableEnded) return;
      return res.status(response.status).json({
        error: {
          code: response.status.toString(),
          message: `Image API Error: ${response.statusText}`,
          details: errorText,
        },
      });
    }

    const data = await response.json();

    if (job) {
      job.result = data;
      finishGenerationJob(job, "done", { finishReason: "stop" });
      scheduleImageLanding(job);
      if (clientGone) {
        console.log(`[jobs] image job ${job.id} finished after the client had detached (held for collection)`);
      }
    }

    // Handle different response formats flexibly
    // Just pass through whatever the image API returns
    if (res.writableEnded) return;
    res.json(data);
  } catch (error) {
    console.error("Image proxy error:", error);
    if (job) finishGenerationJob(job, "error", { error: error.message });
    if (res.writableEnded || clientGone) return;
    res.status(500).json({
      error: {
        code: "500",
        message: "Internal server error in image proxy",
        details: error.message,
      },
    });
  }
});

// Proxy endpoint for combining multiple reference images into one generation
// (Playground's Combine tab). Distinct from /api/image/generations: nano-gpt's
// docs describe this as a separate "normalized" endpoint — POST {base}/images
// with an `input_references` array — not part of the OpenAI-compatible
// /images/generations shape that endpoint already forwards, so this can't
// just reuse it.
app.post("/api/image/combine", requireAuth, async (req, res) => {
  const { resumable, clientRef } = req.body || {};
  let job = null;
  let clientGone = false;

  try {
    const { model, prompt, input_references } = req.body;

    if (joinExistingImageJob(req, res)) return;
    if (isLocalComfyModel(model)) {
      if (!Array.isArray(input_references) || input_references.length < 2) {
        return res.status(400).json({ error: { code: "400", message: "At least two input_references images are required" } });
      }
      return handleLocalComfyImage(req, res);
    }

    const apiKey = req.headers["x-api-key"];
    const apiUrl = req.headers["x-api-url"];

    if (!apiKey) {
      return res.status(401).json({
        error: { code: "401", message: "Image API key required", details: "Please configure your Image API key in the settings" },
      });
    }
    if (!apiUrl) {
      return res.status(400).json({
        error: { code: "400", message: "Image API URL required", details: "Please configure your Image API Base URL in the settings" },
      });
    }
    if (!Array.isArray(input_references) || input_references.length < 2) {
      return res.status(400).json({
        error: { code: "400", message: "At least two input_references images are required" },
      });
    }

    const targetUrl = apiUrl.endsWith("/images") ? apiUrl : `${apiUrl.replace(/\/$/, "")}/images`;

    console.log("Proxying image combine request to:", targetUrl);
    console.log("Model:", model);
    console.log("Reference image count:", input_references.length);

    // The spread goes FIRST so the explicit fields below actually win. Written
    // the other way round, `n: 1` and friends were dead code — whatever the
    // client sent overrode them. `resumable`/`clientRef` are our own
    // bookkeeping and are stripped, exactly as /api/image/generations does.
    const { resumable: _resumable, clientRef: _clientRef, __jobLabel: _jobLabel, __landing: _landing, __keep: _keep, ...forwardedBody } = req.body;
    const requestBody = { ...forwardedBody, model, prompt, input_references, n: forwardedBody.n || 1 };

    if (resumable) {
      const running = countRunningJobsForUser(req.user.userId);
      if (running >= JOB_LIMITS.MAX_RUNNING_PER_USER) {
        return res.status(429).json({
          error: {
            code: "429",
            message: `Too many generations in flight (limit ${JOB_LIMITS.MAX_RUNNING_PER_USER}). Wait for one to finish.`,
          },
        });
      }
      // Same reasoning as the image generations route: no AbortController wired
      // to the upstream fetch, because the whole point is that the combine keeps
      // running — and stays collectable — when the client's connection drops.
      job = createGenerationJob(req.user.userId, new AbortController(), clientRef, req);
    }
    res.on("close", () => {
      clientGone = true;
      if (job && job.status === "running") job.subscribers = Math.max(0, job.subscribers - 1);
    });

    let response = await fetch(targetUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(requestBody),
    });

    if (response.status === 401) {
      console.log("Bearer auth failed for image combine API, trying X-API-Key...");
      response = await fetch(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
        body: JSON.stringify(requestBody),
      });
    }

    if (!response.ok) {
      const errorText = await response.text();
      console.error("Image combine API error:", response.status, errorText);
      if (job) {
        finishGenerationJob(job, "error", {
          error: `Image Combine API Error: ${response.status} ${response.statusText}`,
        });
      }
      if (res.writableEnded || clientGone) return;
      // upstreamFailureStatus, not the raw upstream status — relaying a
      // third-party 401/403 verbatim is the pattern that once bounced users to
      // the login screen. The real status stays in the message body.
      return res.status(upstreamFailureStatus(response.status)).json({
        error: { code: response.status.toString(), message: `Image Combine API Error: ${response.statusText}`, details: errorText },
      });
    }

    const data = await response.json();

    if (job) {
      job.result = data;
      finishGenerationJob(job, "done", { finishReason: "stop" });
      if (clientGone) {
        console.log(`[jobs] image combine job ${job.id} finished after the client had detached (held for collection)`);
      }
    }

    if (res.writableEnded) return;
    res.json(data);
  } catch (error) {
    console.error("Image combine proxy error:", error);
    if (job) finishGenerationJob(job, "error", { error: error.message });
    if (res.writableEnded || clientGone) return;
    res.status(500).json({
      error: { code: "500", message: "Internal server error in image combine proxy", details: error.message },
    });
  }
});

// Reject URLs that resolve to the host itself or to private/internal network
// ranges. Without this the proxy is an SSRF primitive: any signed-in user could
// have the server fetch cloud metadata (169.254.169.254) or internal services
// on localhost and read the response back as an "image".
const BLOCKED_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\./,                                  // loopback
  /^0\./,                                    // "this" network
  /^10\./,                                   // RFC1918
  /^192\.168\./,                             // RFC1918
  /^172\.(1[6-9]|2[0-9]|3[01])\./,           // RFC1918
  /^169\.254\./,                             // link-local / cloud metadata
  /^\[?::1\]?$/,                             // IPv6 loopback
  /^\[?f[cd][0-9a-f]{2}:/i,                  // IPv6 unique-local
  /^\[?fe80:/i,                              // IPv6 link-local
  /\.internal$/i,
  /\.local$/i,
];

const MAX_PROXIED_IMAGE_BYTES = 25 * 1024 * 1024; // 25 MB

function assertSafeFetchUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    throw new Error("Malformed URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol: ${parsed.protocol}`);
  }
  const host = parsed.hostname;
  if (BLOCKED_HOST_PATTERNS.some((re) => re.test(host))) {
    throw new Error("Refusing to fetch from a private or internal address");
  }
  return parsed;
}

// Proxy endpoint for fetching images (CORS bypass)
app.get("/api/proxy-image", requireAuth, async (req, res) => {
  try {
    const imageUrl = req.query.url;

    if (!imageUrl) {
      return res.status(400).json({
        error: {
          code: "400",
          message: "Image URL required",
          details: "Please provide a URL parameter with the image URL",
        },
      });
    }

    let parsedUrl;
    try {
      parsedUrl = assertSafeFetchUrl(imageUrl);
    } catch (err) {
      console.warn("Blocked proxy-image request:", imageUrl, "-", err.message);
      return res.status(400).json({
        error: { code: "400", message: "Invalid image URL", details: err.message },
      });
    }

    console.log("Proxying image request for:", imageUrl);

    const response = await fetch(imageUrl, {
      timeout: 30000,
      size: MAX_PROXIED_IMAGE_BYTES, // node-fetch aborts past this many bytes
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "image/webp,image/apng,image/*,*/*;q=0.8",
        "Referer": parsedUrl.origin + "/"
      }
    });

    if (!response.ok) {
      console.error(
        "Failed to fetch image:",
        response.status,
        response.statusText,
      );
      return res.status(response.status).json({
        error: {
          code: response.status.toString(),
          message: `Failed to fetch image: ${response.statusText}`,
          details: `Image URL: ${imageUrl}`,
        },
      });
    }

    // Get the image as a buffer
    const imageBuffer = await response.buffer();

    // Set appropriate headers
    const contentType = response.headers.get("content-type") || "image/jpeg";
    res.setHeader("Content-Type", contentType);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=31536000");

    // Send the image
    res.send(imageBuffer);
  } catch (error) {
    console.error("Image proxy error:", error);
    res.status(500).json({
      error: {
        code: "500",
        message: "Internal server error in image proxy",
        details: error.message,
      },
    });
  }
});

// ── SillyTavern Bridge ────────────────────────────────────────────────────────
// All ST endpoints expect the X-ST-URL header pointing to the ST container's
// internal URL (e.g. http://sillytavern:8000 — bypasses nginx entirely).

function getStUrl(req, res) {
  const url = req.headers["x-st-url"];
  if (!url) {
    res.status(400).json({ error: "X-ST-URL header is required" });
    return null;
  }
  // Basic sanity — must start with http:// or https://
  if (!/^https?:\/\//i.test(url)) {
    res.status(400).json({ error: "X-ST-URL must be a valid HTTP(S) URL" });
    return null;
  }
  return url;
}

// ST requires a paired session cookie + CSRF token on every API request.
// Cache per base URL (+ optional basic-auth identity) for up to 10 minutes;
// auto-invalidate on 403.
const stCsrfCache = {};

// Per-URL store of the last basic-auth value used.  Allows the thumbnail
// endpoint (which receives stUrl via query param, not a header) to reuse the
// credentials that were established by the most recent non-thumbnail call.
const stBasicAuthStore = {};

// Build an HTTP Basic Authorization header value from the X-ST-USERNAME /
// X-ST-PASSWORD request headers.  Returns null when no username is set.
function getStBasicAuth(req) {
  const username = req.headers["x-st-username"] || "";
  const password = req.headers["x-st-password"] || "";
  if (!username) return null;
  return "Basic " + Buffer.from(`${username}:${password}`).toString("base64");
}

// Extract only the name=value pairs from Set-Cookie headers (strip Path, HttpOnly, etc.)
function parseCookieHeaders(rawHeaders) {
  if (!rawHeaders) return "";
  const list = Array.isArray(rawHeaders) ? rawHeaders : [rawHeaders];
  return list.map(c => c.split(";")[0].trim()).filter(Boolean).join("; ");
}

// basicAuth — "Basic <base64>" string or null.  When provided it is sent on
// every request to ST and is included in the cache key so different users
// do not share CSRF tokens.
async function getStCsrfHeaders(stUrl, basicAuth) {
  const cacheKey = stUrl + "\0" + (basicAuth || "");
  const cached = stCsrfCache[cacheKey];
  if (cached && Date.now() - cached.fetchedAt < 10 * 60 * 1000) {
    return { "X-CSRF-Token": cached.token, "Cookie": cached.cookie };
  }

  const authHeader = basicAuth ? { "Authorization": basicAuth } : {};

  // Step 1: hit the root to establish a session cookie
  const sessionRes = await fetch(`${stUrl}/`, { method: "GET", headers: { ...authHeader } });
  const sessionCookieRaw = sessionRes.headers.raw()["set-cookie"];
  const sessionCookie = parseCookieHeaders(sessionCookieRaw);

  // Step 2: fetch the CSRF token using that session cookie
  const csrfRes = await fetch(`${stUrl}/csrf-token`, {
    method: "GET",
    headers: { ...(sessionCookie ? { "Cookie": sessionCookie } : {}), ...authHeader },
  });
  if (!csrfRes.ok) throw new Error(`Failed to fetch ST CSRF token: ${csrfRes.status}`);

  // Merge any additional cookies set by the csrf-token endpoint
  const csrfCookieRaw = csrfRes.headers.raw()["set-cookie"];
  const csrfCookie = parseCookieHeaders(csrfCookieRaw);
  const cookie = [sessionCookie, csrfCookie].filter(Boolean).join("; ");

  const data = await csrfRes.json();
  stCsrfCache[cacheKey] = { token: data.token, cookie, fetchedAt: Date.now() };
  return { "X-CSRF-Token": data.token, "Cookie": cookie };
}

// List all characters from ST
app.get("/api/st/characters", requireAuth, async (req, res) => {
  const stUrl = getStUrl(req, res);
  if (!stUrl) return;
  const basicAuth = getStBasicAuth(req);
  stBasicAuthStore[stUrl] = basicAuth;
  try {
    const authHeader = basicAuth ? { "Authorization": basicAuth } : {};
    const csrfHeaders = await getStCsrfHeaders(stUrl, basicAuth);
    let response = await fetch(`${stUrl}/api/characters/all`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...csrfHeaders, ...authHeader },
      body: "{}",
    });
    if (response.status === 403) {
      delete stCsrfCache[stUrl + "\0" + (basicAuth || "")];
      const retryHeaders = await getStCsrfHeaders(stUrl, basicAuth);
      response = await fetch(`${stUrl}/api/characters/all`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...retryHeaders, ...authHeader },
        body: "{}",
      });
    }
    if (!response.ok) {
      return res.status(response.status).json({ error: `ST returned ${response.status}` });
    }
    const data = await response.json();
    res.json(data);
  } catch (error) {
    console.error("ST list characters error:", error);
    res.status(500).json({ error: error.message });
  }
});

// Export (download) a single character PNG from ST
// Pipes the PNG binary directly back — client can treat it like a file drop
app.post("/api/st/export", requireAuth, async (req, res) => {
  const stUrl = getStUrl(req, res);
  if (!stUrl) return;
  const { avatar_url } = req.body;
  if (!avatar_url || typeof avatar_url !== "string") {
    return res.status(400).json({ error: "avatar_url is required" });
  }
  const basicAuth = getStBasicAuth(req);
  stBasicAuthStore[stUrl] = basicAuth;
  try {
    const authHeader = basicAuth ? { "Authorization": basicAuth } : {};
    const csrfHeaders = await getStCsrfHeaders(stUrl, basicAuth);
    let response = await fetch(`${stUrl}/api/characters/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...csrfHeaders, ...authHeader },
      body: JSON.stringify({ format: "png", avatar_url }),
    });
    if (response.status === 403) {
      delete stCsrfCache[stUrl + "\0" + (basicAuth || "")];
      const retryHeaders = await getStCsrfHeaders(stUrl, basicAuth);
      response = await fetch(`${stUrl}/api/characters/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...retryHeaders, ...authHeader },
        body: JSON.stringify({ format: "png", avatar_url }),
      });
    }
    if (!response.ok) {
      return res.status(response.status).json({ error: `ST export returned ${response.status}` });
    }
    res.setHeader("Content-Type", "image/png");
    // Sanitise the filename — old card names may contain characters that are
    // illegal in HTTP header values (commas, non-ASCII, quotes, etc.)
    const safeFilename = (avatar_url || "character.png")
      .replace(/[^\x20-\x7E]/g, "_")   // strip non-printable / non-ASCII
      .replace(/[",\\\r\n]/g, "_")      // strip quotes, commas, backslashes
      .trim() || "character.png";
    try {
      res.setHeader("Content-Disposition", `attachment; filename="${safeFilename}"`);
    } catch (_) {
      res.setHeader("Content-Disposition", "attachment; filename=\"character.png\"");
    }
    response.body.pipe(res);
  } catch (error) {
    console.error("ST export error:", error);
    res.status(500).json({ error: error.message });
  }
});

// Push a character PNG to ST (create new or update existing)
// Body: { pngBase64: string, preservedName?: string }
//   preservedName — set to the original avatar filename (without .png) to
//   overwrite an existing card; omit to create a new one.
app.post("/api/st/push", requireAuth, async (req, res) => {
  const stUrl = getStUrl(req, res);
  if (!stUrl) return;
  const { pngBase64, preservedName } = req.body;
  console.log("ST push proxy: received preservedName =", preservedName, "type =", typeof preservedName);
  if (!pngBase64 || typeof pngBase64 !== "string") {
    return res.status(400).json({ error: "pngBase64 is required" });
  }
  try {
    const pngBuffer = Buffer.from(pngBase64, "base64");

    // Build multipart/form-data body manually.
    // Boundary must NOT start with '--' (those are added as delimiters).
    const boundary = `CardGenBoundary${Date.now()}`;
    const CRLF = Buffer.from("\r\n");
    const DASHDASH = Buffer.from("--");

    function part(headers, body) {
      const headerBuf = Buffer.from(
        headers.map(h => h + "\r\n").join("") + "\r\n",
        "utf8"
      );
      return Buffer.concat([DASHDASH, Buffer.from(boundary), CRLF, headerBuf, body, CRLF]);
    }

    const parts = [
      part(
        [
          'Content-Disposition: form-data; name="avatar"; filename="character.png"',
          "Content-Type: image/png",
        ],
        pngBuffer
      ),
      part(
        ['Content-Disposition: form-data; name="file_type"'],
        Buffer.from("png")
      ),
    ];

    if (preservedName) {
      parts.push(
        part(
          ['Content-Disposition: form-data; name="preserved_name"'],
          Buffer.from(String(preservedName))
        )
      );
      console.log("ST push proxy: including preserved_name part =", String(preservedName));
    } else {
      console.log("ST push proxy: NO preserved_name part included");
    }

    const closing = Buffer.from(`--${boundary}--\r\n`);
    const body = Buffer.concat([...parts, closing]);

    const basicAuth = getStBasicAuth(req);
    stBasicAuthStore[stUrl] = basicAuth;
    const authHeader = basicAuth ? { "Authorization": basicAuth } : {};
    const csrfHeaders = await getStCsrfHeaders(stUrl, basicAuth);
    console.log("ST push: boundary =", boundary, "body size =", body.length, "bytes");
    console.log("ST push: CSRF token present =", !!csrfHeaders["X-CSRF-Token"]);
    console.log("ST push: Cookie present =", !!csrfHeaders["Cookie"]);
    let response = await fetch(`${stUrl}/api/characters/import`, {
      method: "POST",
      headers: {
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
        "Content-Length": body.length,
        ...csrfHeaders,
        ...authHeader,
      },
      body,
    });
    if (response.status === 403) {
      delete stCsrfCache[stUrl + "\0" + (basicAuth || "")];
      const retryHeaders = await getStCsrfHeaders(stUrl, basicAuth);
      response = await fetch(`${stUrl}/api/characters/import`, {
        method: "POST",
        headers: {
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": body.length,
          ...retryHeaders,
          ...authHeader,
        },
        body,
      });
    }

    if (!response.ok) {
      const errText = await response.text();
      console.error("ST import error:", response.status, errText);
      return res.status(response.status).json({ error: `ST import returned ${response.status}`, detail: errText });
    }
    const data = await response.json();
    console.log("ST push proxy: ST response =", JSON.stringify(data));
    res.json(data);
  } catch (error) {
    console.error("ST push error:", error);
    res.status(500).json({ error: error.message });
  }
});

// Test ST connection
app.get("/api/st/ping", requireAuth, async (req, res) => {
  const stUrl = getStUrl(req, res);
  if (!stUrl) return;
  const basicAuth = getStBasicAuth(req);
  stBasicAuthStore[stUrl] = basicAuth;
  try {
    const authHeader = basicAuth ? { "Authorization": basicAuth } : {};
    const csrfHeaders = await getStCsrfHeaders(stUrl, basicAuth);
    const response = await fetch(`${stUrl}/api/characters/all`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...csrfHeaders, ...authHeader },
      body: "{}",
      timeout: 5000,
    });
    if (response.ok) {
      const data = await response.json();
      res.json({ ok: true, characterCount: Array.isArray(data) ? data.length : 0 });
    } else {
      res.json({ ok: false, status: response.status });
    }
  } catch (error) {
    res.json({ ok: false, error: error.message });
  }
});

// Proxy ST avatar thumbnails so the browser doesn't need direct access to ST
// GET /api/st/thumbnail?file=CharacterName.png&stUrl=http://sillytavern:8000
app.get("/api/st/thumbnail", requireAuth, async (req, res) => {
  const file = req.query.file;
  const stUrl = req.query.stUrl;
  if (!file || typeof file !== "string") {
    return res.status(400).end();
  }
  if (!stUrl || !/^https?:\/\//i.test(stUrl)) {
    return res.status(400).end();
  }
  const cleanStUrl = stUrl.replace(/\/$/, "");
  // Reuse the basic-auth credentials that were last set for this ST URL
  // (established by a prior characters/ping/export/push call).
  const basicAuth = stBasicAuthStore[cleanStUrl] || null;
  try {
    const authHeader = basicAuth ? { "Authorization": basicAuth } : {};
    const csrfHeaders = await getStCsrfHeaders(cleanStUrl, basicAuth);
    const response = await fetch(
      `${cleanStUrl}/thumbnail?type=avatar&file=${encodeURIComponent(file)}`,
      { method: "GET", headers: { ...csrfHeaders, ...authHeader } }
    );
    if (!response.ok) {
      return res.status(response.status).end();
    }
    const contentType = response.headers.get("content-type") || "image/png";
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=300");
    response.body.pipe(res);
  } catch (error) {
    console.error("ST thumbnail error:", error);
    res.status(500).end();
  }
});

// ── URL Import — Scrape JannyAi character pages ──────────────────
const ALLOWED_IMPORT_DOMAINS = [
  "jannyai.com",
  "www.jannyai.com",
  "api.jannyai.com",
];

function isAllowedImportUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    return ALLOWED_IMPORT_DOMAINS.includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

app.post("/api/import/url", requireAuth, async (req, res) => {
  try {
    const { url, token } = req.body;
    if (!url || typeof url !== "string") {
      return res.status(400).json({ success: false, error: "URL is required" });
    }

    if (!isAllowedImportUrl(url)) {
      return res.status(400).json({
        success: false,
        error: `URL domain not allowed. Supported domains: ${ALLOWED_IMPORT_DOMAINS.join(", ")}`,
      });
    }

    console.log(`[URL Import] Fetching: ${url}`);

    let character = null;
    const fetchOptions = {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "application/json, text/html, */*"
      },
    };

    // Direct API fetch for JannyAI
    const jannyMatch = url.match(/(?:api\.)?jannyai\.com\/characters\/([^\/?#]+)/i);
    if (jannyMatch) {
      try {
        const apiRes = await fetch(`https://api.jannyai.com/characters/${jannyMatch[1]}`, fetchOptions);
        if (apiRes.ok) {
          const data = await apiRes.json();
          if (data && (data.name || data.description || data.first_mes || data.firstMessage)) {
            character = normalizeCharacterFields(data, url);
          }
        }
      } catch (e) { console.warn("[URL Import] JannyAI API direct fetch failed:", e.message); }
    }

    // 15-second timeout
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    if (!character) {
      let response;
      try {
        response = await fetch(url, { ...fetchOptions, signal: controller.signal });
      } finally {
        clearTimeout(timeout);
      }

      if (!response.ok) {
        return res.status(502).json({ success: false, error: `Site returned HTTP ${response.status}` });
      }

      const html = await response.text();
      const MAX_HTML = 5 * 1024 * 1024; // 5 MB cap
      if (html.length > MAX_HTML) {
        return res.status(413).json({ success: false, error: "Page too large (max 5 MB)" });
      }

      character = extractCharacterFromHtml(html, url);
    }

    if (!character) {
      return res.status(422).json({
        success: false,
        error: "Could not extract character data from this page. The page may not contain a character card, or the format may not be supported.",
      });
    }

    console.log(`[URL Import] Extracted: name="${character.name}", desc=${(character.description || "").length} chars`);
    res.json({ success: true, character });
  } catch (e) {
    console.error("[URL Import] Error:", e.message);
    if (e.name === "AbortError") {
      return res.status(504).json({ success: false, error: "Request timed out after 15 seconds" });
    }
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── Character Web Search (Brave Search API) ────────────────────────────────────
const BRAVE_SEARCH_URL = "https://api.search.brave.com/res/v1/web/search";
const BRAVE_SEARCH_API_KEY = process.env.BRAVE_SEARCH_API_KEY || "";
const BRAVE_SEARCH_ENABLED = process.env.BRAVE_SEARCH_ENABLED !== "false" && !!BRAVE_SEARCH_API_KEY;

if (!BRAVE_SEARCH_ENABLED && process.env.BRAVE_SEARCH_API_KEY) {
  console.warn("⚠️  BRAVE_SEARCH_ENABLED is explicitly 'false' — web search disabled.");
}
if (!BRAVE_SEARCH_API_KEY && process.env.BRAVE_SEARCH_ENABLED !== "false") {
  console.warn("⚠️  BRAVE_SEARCH_API_KEY not set — Character Web Search will be skipped. Set BRAVE_SEARCH_API_KEY in your .env.");
}

/**
 * Perform a single search query via Brave Search API
 */
async function braveWebSearch(query, count = 5) {
  if (!BRAVE_SEARCH_ENABLED || !BRAVE_SEARCH_API_KEY) {
    return null;
  }
  const params = new URLSearchParams({
    q: query,
    count: String(count),
    search_lang: "en",
    text_decorations: "false",
  });
  const url = `${BRAVE_SEARCH_URL}?${params.toString()}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        "Accept": "application/json",
        "Accept-Encoding": "gzip",
        "X-Subscription-Token": BRAVE_SEARCH_API_KEY,
      },
    });
    clearTimeout(timeoutId);
    if (!response.ok) {
      console.warn(`[Brave Search] HTTP ${response.status}: ${response.statusText}`);
      return null;
    }
    const data = await response.json();
    if (!data && !data.web || !data.web.results) {
      return { results: [] };
    }
    return data;
  } catch (err) {
    clearTimeout(timeoutId);
    console.warn("[Brave Search] Error:", err.message);
    return null;
  }
}

/**
 * Aggregate multiple search queries into structured character data
 */
async function searchCharacterDetails(name, isFictional) {
  const queries = [
    `"${name}" biography`,
    `"${name}" personality traits character`,
    `"${name}" physical appearance description looks`,
  ];
  if (isFictional) {
    queries.push(`"${name}" fandom wiki character profile appearance personality`);
    queries.push(`"${name}" Wikipedia character biography appearance`);
  } else {
    queries.push(`"${name}" Wikipedia biography`);
    queries.push(`"${name}" real person profile description`);
  }

  const allResults = [];
  for (const q of queries) {
    const result = await braveWebSearch(q, 3);
    if (result && result.web && result.web.results) {
      allResults.push(...result.web.results);
    }
  }

  if (allResults.length === 0) {
    return null;
  }

  // Deduplicate by URL
  const seenUrls = new Set();
  const deduped = allResults.filter((r) => {
    if (!r.url || seenUrls.has(r.url)) return false;
    seenUrls.add(r.url);
    return true;
  });

  // Aggregate snippets into character data fields
  const biographical = [];
  const appearance = [];
  const personality = [];
  const keyFacts = [];
  const sourceUrls = deduped.map((r) => r.url).slice(0, 6);

  for (const r of deduped) {
    const text = ((r.title || "") + " " + (r.description || "")).toLowerCase();
    const snippetFull = ((r.title || "") + ". " + (r.description || "")).trim();
    if (!snippetFull) continue;

    if (/\b(physical )?appearance\b|\b(look|height|build|hair|eye|face|body|skin|outfit)/.test(text) && appearance.length < 3) {
      appearance.push(snippetFull);
    } else if (/\b(personality|trait|temperament|attitude|behaviour|behavior|arrogant|shy|confident|cold|warm)\b/.test(text) && personality.length < 3) {
      personality.push(snippetFull);
    } else if (/\b(biography|backstory|early life|childhood|born|raised|origin|family|career|history)\b/.test(text) && biographical.length < 4) {
      biographical.push(snippetFull);
    } else if (keyFacts.length < 3) {
      keyFacts.push(snippetFull);
    }
  }

  // If nothing was classified, dump all snippets into biographical as fallback
  if (biographical.length === 0 && appearance.length === 0 && personality.length === 0) {
    const allSnippets = deduped.map((r) => ((r.title || "") + ". " + (r.description || "")).trim()).filter(Boolean);
    biographical.push(...allSnippets.slice(0, 5));
  }

  return {
    biographical: biographical.join("\n"),
    appearance: appearance.join("\n"),
    personality: personality.join("\n"),
    keyFacts: keyFacts.join("\n"),
    sourceUrls,
  };
}

/**
 * POST /api/search/character
 * Body: { name: string, isFictional: boolean }
 */
app.post("/api/search/character", requireAuth, async (req, res) => {
  try {
    const { name, isFictional } = req.body;
    if (!name || typeof name !== "string") {
      return res.status(400).json({ success: false, error: "name is required" });
    }
    if (!BRAVE_SEARCH_ENABLED) {
      return res.status(503).json({ success: false, error: "Search not configured", configured: false });
    }

    console.log(`[Char Search] Searching for: "${name}", fictional=${isFictional}`);
    const results = await searchCharacterDetails(name.trim(), !!isFictional);

    if (!results) {
      return res.json({ success: true, results: null, message: "No results found" });
    }

    console.log(`[Char Search] Extracted bio=${(results.biographical || "").length}, appearance=${(results.appearance || "").length}, personality=${(results.personality || "").length}`);
    res.json({ success: true, results });
  } catch (e) {
    console.error("[Char Search] Error:", e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── Image Search ──────────────────────────────────────────────────────────────
const { imageSearch } = require("@mudbill/duckduckgo-images-api");

app.post("/api/search/images", requireAuth, async (req, res) => {
  try {
    const { query } = req.body;
    if (!query) {
      return res.status(400).json({ success: false, error: "Query is required" });
    }
    console.log(`[Image Search] Searching for: "${query}"`);
    const results = await imageSearch({ query, safe: false });
    
    // Map DuckDuckGo response to match what the frontend expects
    const images = results.slice(0, 100).map(img => ({
      url: img.image,
      thumbnail: img.thumbnail,
      title: img.title,
      source: img.url
    }));
    
    res.json({ success: true, images });
  } catch (e) {
    console.error("[Image Search] Error:", e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── HTML parser for character data ────────────────────────────────────────────

function extractCharacterFromHtml(html, sourceUrl) {
  // Strategy 1: __NEXT_DATA__ JSON (JanitorAI, Chub.ai both use Next.js)
  const nextDataMatch = html.match(/<script\s+id="__NEXT_DATA__"[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/i);
  if (nextDataMatch) {
    try {
      const data = JSON.parse(nextDataMatch[1]);
      const char = extractFromNextData(data, sourceUrl);
      if (char) return char;
    } catch (e) {
      console.warn("[URL Import] Failed to parse __NEXT_DATA__:", e.message);
    }
  }

  // Strategy 2: JSON-LD structured data
  const ldJsonMatch = html.match(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/i);
  if (ldJsonMatch) {
    try {
      const data = JSON.parse(ldJsonMatch[1]);
      const char = extractFromJsonLd(data);
      if (char) return char;
    } catch (e) { /* ignore */ }
  }

  // Strategy 3: Meta tags + visible text fallback
  return extractFromMetaAndText(html, sourceUrl);
}

// ── Strategy 1: __NEXT_DATA__ ─────────────────────────────────────────────────

function extractFromNextData(data, sourceUrl) {
  // Try multiple paths to find character data in the Next.js page props
  const paths = [
    "props.pageProps.character",
    "props.pageProps.characterData",
    "props.pageProps.charData",
    "props.pageProps.data",
    "props.pageProps.node",
    "query",
  ];

  let charData = null;
  for (const p of paths) {
    charData = p.split(".").reduce((obj, key) => obj?.[key], data);
    if (charData && typeof charData === "object") break;
  }

  // If nothing found at named paths, search recursively for a plausible character object
  if (!charData || typeof charData !== "object") {
    charData = findCharacterObject(data);
  }

  if (!charData || typeof charData !== "object") return null;

  return normalizeCharacterFields(charData, sourceUrl);
}

function findCharacterObject(obj, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 12) return null;
  // Heuristic: an object with at least 'name' and one of ['description','personality','first_mes']
  if (obj.name && (obj.description || obj.personality || obj.first_mes || obj.firstMessage)) {
    return obj;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = findCharacterObject(item, depth + 1);
      if (found) return found;
    }
  } else {
    for (const key of Object.keys(obj)) {
      const found = findCharacterObject(obj[key], depth + 1);
      if (found) return found;
    }
  }
  return null;
}

// ── Strategy 2: JSON-LD ───────────────────────────────────────────────────────

function extractFromJsonLd(data) {
  const item = Array.isArray(data) ? data[0] : data;
  if (!item || typeof item !== "object") return null;
  if (item["@type"] === "Person" || item["@type"] === "Character") {
    return {
      name: item.name || "",
      description: item.description || "",
    };
  }
  return null;
}

// ── Strategy 3: Meta tags + visible text ──────────────────────────────────────

function extractFromMetaAndText(html, sourceUrl) {
  const getMeta = (names) => {
    for (const n of names) {
      // og:title, twitter:title, etc.
      const re = new RegExp(`<meta\\s[^>]*?(?:property|name)=["']${n}["'][^>]*?content=["']([^"']+)["']`, "i");
      const m = html.match(re);
      if (m) return m[1];
      // Also try content then property
      const re2 = new RegExp(`<meta\\s[^>]*?content=["']([^"']+)["'][^>]*?(?:property|name)=["']${n}["']`, "i");
      const m2 = html.match(re2);
      if (m2) return m2[1];
    }
    return "";
  };

  const name = getMeta(["og:title", "twitter:title", "title"]) || "";
  const description = getMeta(["og:description", "twitter:description", "description"]) || "";

  // Try to extract visible text description (first substantial paragraph after the title)
  const bodyMatch = html.match(/<body[\s\S]*?<\/body>/i);
  let textDescription = "";
  if (bodyMatch) {
    // Strip HTML tags and find first substantial paragraph
    const text = bodyMatch[0].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    // Try to find text after common labels
    const labelPatterns = [
      /(?:Description|About|Personality|Bio|Backstory)\s*[:：]\s*(.{50,500}?)(?:\s{2,}|$)/i,
      /(?:Description|About|Personality|Bio|Backstory)\s*\n\s*(.{50,500}?)(?:\n\s*\n|$)/i,
    ];
    for (const pat of labelPatterns) {
      const m = text.match(pat);
      if (m) { textDescription = m[1].trim(); break; }
    }
    // Fallback: first 300 chars after title area
    if (!textDescription && name) {
      const nameIdx = text.indexOf(name);
      if (nameIdx >= 0) {
        textDescription = text.slice(nameIdx + name.length).trim().slice(0, 300);
      }
    }
  }

  if (!name && !description && !textDescription) return null;

  return {
    name: cleanName(name || extractNameFromUrl(sourceUrl)),
    description: (description || textDescription || "").slice(0, 30000),
    personality: "",
    scenario: "",
    firstMessage: "",
    tags: [],
    mesExample: "",
    creatorNotes: `Imported from ${sourceUrl}`,
  };
}

// ── Field normalisation ───────────────────────────────────────────────────────

function normalizeCharacterFields(data, sourceUrl) {
  // Map from various naming conventions to our standard fields
  return {
    name: cleanName(data.name || data.character_name || data.charName || ""),
    description: (data.description || data.desc || data.bio || data.backstory || "").slice(0, 30000),
    personality: (data.personality || data.persona || data.traits || "").slice(0, 30000),
    scenario: (data.scenario || data.setting || data.scene || "").slice(0, 30000),
    firstMessage: (data.firstMessage || data.first_mes || data.greeting || data.intro || data.first_message || "").slice(0, 30000),
    tags: normalizeTags(data.tags || data.tag || data.categories || []),
    mesExample: (data.mesExample || data.mes_example || data.example_dialogs || data.examples || "").slice(0, 30000),
    creatorNotes: (data.creatorNotes || data.creator_notes || data.creatorcomment || `Imported from ${sourceUrl}`).slice(0, 30000),
    alternateGreetings: Array.isArray(data.alternateGreetings)
      ? data.alternateGreetings
      : Array.isArray(data.alternate_greetings) ? data.alternate_greetings : [],
    systemPrompt: data.systemPrompt || data.system_prompt || data.system || "",
    postHistoryInstructions: data.postHistoryInstructions || data.post_history_instructions || data.phi || "",
    characterBook: data.characterBook || data.character_book || data.worldInfo || null,
    creator: data.creator || data.author || data.created_by || "",
    characterVersion: data.characterVersion || data.character_version || data.version || "",
  };
}

function normalizeTags(tags) {
  if (!tags) return [];
  if (Array.isArray(tags)) return tags.map((t) => String(t).trim()).filter(Boolean);
  if (typeof tags === "string") {
    // Could be comma-separated or JSON string
    try {
      const parsed = JSON.parse(tags);
      if (Array.isArray(parsed)) return parsed.map((t) => String(t).trim()).filter(Boolean);
    } catch { /* not JSON */ }
    return tags.split(",").map((t) => t.trim()).filter(Boolean);
  }
  return [];
}

function cleanName(raw) {
  if (!raw) return "";
  // Remove common prefixes/suffixes
  let name = String(raw).replace(/^["']|["']$/g, "").trim();
  // Strip "Character:" or "Name:" prefixes
  name = name.replace(/^(?:Character|Name|Title)\s*[:：]\s*/i, "").trim();
  // Limit length
  return name.slice(0, 200);
}

function extractNameFromUrl(url) {
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    const last = parts[parts.length - 1] || parts[0] || "";
    return last.replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  } catch {
    return "Imported Character";
  }
}

// ── Card runs: a new character made start to finish by the proxy ────────────
// (proxy/runs/card-runs.js; plans/character-gen-backend-driven.md)

function internalBackendHeaders(userId, extra = {}) {
  return {
    "Content-Type": "application/json",
    "X-User-Id": String(userId),
    "X-User-Name": "system",
    "X-Internal-Secret": INTERNAL_API_SECRET,
    ...extra,
  };
}

/** The user's saved settings, for resuming a run when no page sent them. */
async function loadUserConfig(userId) {
  const internalUrl = (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
  const r = await fetch(`${internalUrl}/api/proxy-data/config`, { headers: internalBackendHeaders(userId) });
  if (!r.ok) return null;
  return (await r.json()).config_data || null;
}

/** Tell the backend a run has ended; it pushes if the page that started it is away. */
async function reportRunDone(userId, payload) {
  const internalUrl = (process.env.STORY_APP_URL || "http://storywriterbackend:8000").replace(/\/$/, "");
  const r = await fetch(`${internalUrl}/api/push/internal/jobs-done`, {
    method: "POST",
    headers: internalBackendHeaders(userId, { "X-Proxy-Job": "1" }),
    body: JSON.stringify(payload),
    timeout: 20000,
  });
  if (!r.ok) console.warn(`[push] run-done report refused: ${r.status}`);
}

require("./runs/card-runs").register(app, {
  requireAuth,
  dataDir: DATA_DIR,
  getUserDataDir,
  callTextUpstream,
  generateImageUpstream,
  imageResultToDataUrl,
  getImageCatalog,
  saveHistoryCard,
  searchCharacter: (name, isFictional) => (BRAVE_SEARCH_ENABLED ? searchCharacterDetails(String(name || "").trim(), !!isFictional) : null),
  reportDone: reportRunDone,
  loadUserConfig,
});

// 🏷️ Tag untagged cards (proxy/runs/tag-runs.js): Home's bulk tagger.
require("./runs/tag-runs").register(app, {
  requireAuth,
  dataDir: DATA_DIR,
  getUserDataDir,
  callTextUpstream,
  loadUserConfig,
  backendRequest,
});

// ─────────────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  loadTextCatalog(); // so the first card doesn't wait for it
  console.log(`🚀 Proxy server running on http://localhost:${PORT}`);
  console.log(`📡 Ready to proxy requests to configured APIs`);
  console.log(`🔑 API URLs will be provided via request headers`);
  if (BRAVE_SEARCH_ENABLED) {
    console.log("🔍 Character Web Search enabled (Brave Search API)");
  } else {
    console.log("🔍 Character Web Search disabled — set BRAVE_SEARCH_API_KEY to enable");
  }
});
