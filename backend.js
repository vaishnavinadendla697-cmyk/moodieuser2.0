// MoodieFoodie USER app (Node 18+).
// Serves the app at "/", owns ALL data (accounts, devices, payments, premium) and exposes a private
// /internal API that ONLY the separate admin app (moodiefoodie-admin) can use, via a shared ADMIN_API_KEY.
//
//  * Accounts: register / login / sessions live on this server (passwords are salted+hashed with scrypt).
//  * Payments: every UTR is sent here. It is auto-approved only if a real gateway webhook reported it,
//    otherwise it waits as "pending" until you approve it in the admin app.
//  * Tracking: the app sends a heartbeat so the admin can show who is online and how many devices use it.

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { promisify } = require("util");
const scrypt = promisify(crypto.scrypt);

// Tiny .env loader (no dependency). Real environment variables win over the file.
["settings.env", ".env"].forEach(f => {
  try {
    fs.readFileSync(path.join(__dirname, f), "utf8").split(/\r?\n/).forEach(l => {
      const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
      if (m && m[2] && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    });
  } catch (e) { /* file not present: fine */ }
});

const SERVERLESS = !!process.env.VERCEL;                                  // Vercel runs the app per request (no always-on server)
const HOSTED = !!process.env.PORT || SERVERLESS;                          // hosting platforms set PORT; your own computer does not
const DEV_ADMIN_KEY = "dev-local-key-change-me"; // only used on your own computer when ADMIN_API_KEY is empty
// Pasted keys often carry a stray space, newline or quotes; strip them so both apps compare the same text.
const cleanKey = v => String(v == null ? "" : v).trim().replace(/^["\']+|["\']+$/g, "").trim();
const HAS_ADMIN_KEY = !!cleanKey(process.env.ADMIN_API_KEY);
const ADMIN_KEY = cleanKey(process.env.ADMIN_API_KEY) || (HOSTED ? "" : DEV_ADMIN_KEY);

const app = express();
app.set("trust proxy", HOSTED ? 1 : "loopback");
app.use(express.json({ limit: "20kb" }));

// CORS for the public app endpoints only. The /internal API (admin app, server-to-server) gets no CORS headers.
app.use((req, res, next) => {
  if (req.path.startsWith("/internal")) return next();
  res.set({ "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type, Authorization", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" });
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// Vercel only: load the latest data at the start of a request and save it before the reply is sent.
app.use(async (req, res, next) => {
  if (!SERVERLESS || req.method === "OPTIONS" || req.path === "/healthz") return next();
  inflight++;
  let released = false;
  const release = () => { if (!released) { released = true; inflight--; } };
  res.on("close", release);
  const end = res.end;
  res.end = function (...a) {
    if (!dirty) return end.apply(res, a);
    flush().then(() => end.apply(res, a), e => {
      console.error("Could not save to MongoDB:", e.message);
      dirty = false; lastLoad = 0;   // forget the unsaved change and reload from the database next time
      if (res.headersSent) return end.apply(res, a);
      res.statusCode = 503; res.removeHeader("Content-Length"); res.removeHeader("ETag"); res.setHeader("Content-Type", "application/json");
      end.call(res, JSON.stringify({ ok: false, error: "Could not save your data. Please try again." }));
    });
    return res;
  };
  // Reload when the copy is older than 2.5 s, and ALWAYS for logins, sign-ups, payments, the admin API and unknown login tokens
  // (a login made on another server instance must be visible straight away).
  const tk = String(req.get("authorization") || "").match(/^Bearer\s+(\S+)$/i);
  const must = /^\/(auth|verify|internal|people|recipes)\b/.test(req.path) || (tk && !db.sessions[tokHash(tk[1])]);
  try { if (inflight === 1 && !dirty && (must || Date.now() - lastLoad > 2500)) await loadRecords(); next(); } catch (e) { release(); next(e); }
});

const AMOUNT = 59, DAY = 864e5, ONLINE_MS = 90 * 1000, MAX_USERS = 50000, MAX_DEVICES = 30000;
const MAX_RECIPES = 1000, MAX_RECIPES_PER_USER = 20;          // oldest are dropped first

// ---------- database ----------
// With MONGODB_URI (free MongoDB Atlas) every account, device, payment and session is its own small record.
// Only changed records are written, so two servers can never overwrite each other's data (needed on Vercel).
// Without it, a local data.json file is used (fine on your own computer, NOT on hosting).
const DB_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");
const TYPES = ["users", "devices", "claims", "sessions", "gateway", "recipes"];
const emptyDb = () => ({ users: {}, devices: {}, claims: {}, sessions: {}, gateway: {}, recipes: {} });
let db = emptyDb();
let mcol = null, timer = null, writing = Promise.resolve(), devCount = 0;
let snap = {}, dirty = false, lastLoad = 0, inflight = 0;   // snap = what MongoDB holds (per record), dirty = unsaved changes
const readFile = () => { try { return JSON.parse(fs.readFileSync(DB_FILE, "utf8")); } catch (e) { return null; } };

async function loadRecords() {
  const docs = await mcol.find({}).toArray();
  const fresh = emptyDb(), s = {};
  for (const d of docs) {
    if (!fresh[d.t]) continue;
    try { fresh[d.t][d.k] = JSON.parse(d.json); s[d._id] = d.json; } catch (e) { /* skip a damaged record */ }
  }
  db = fresh; snap = s; lastLoad = Date.now(); devCount = Object.keys(db.devices).length;
  return docs.length;
}
let mongoClient = null;
async function initDb() {
  const local = readFile();
  if (process.env.MONGODB_URI) {
    const { MongoClient } = require("mongodb");
    if (!mongoClient) mongoClient = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 8000, maxPoolSize: 5 });
    await mongoClient.connect();
    const mdb = mongoClient.db(process.env.MONGODB_DB || "moodiefoodie");
    mcol = mdb.collection("records");
    const n = await loadRecords();
    if (!n) {   // first start: bring over data from an older version (single "state" document) or from data.json
      const old = await mdb.collection("state").findOne({ _id: "db" });
      let start = local;
      try { if (old && old.json) start = JSON.parse(old.json); } catch (e) { /* ignore */ }
      if (start) {
        TYPES.forEach(t => { if (start[t] && typeof start[t] === "object") db[t] = start[t]; });
        devCount = Object.keys(db.devices).length; dirty = true; await flush();
        console.log("Imported your existing data into MongoDB.");
      }
    }
    console.log("Database: MongoDB (data is kept safely)");
  } else {
    if (HOSTED && process.env.ALLOW_EPHEMERAL !== "1")
      throw new Error("MONGODB_URI is not set. Accounts are stored in the database, and hosting wipes local files, so users would lose their accounts. Add MONGODB_URI (free MongoDB Atlas) in the project's environment variables - see README.");
    if (local) db = Object.assign(emptyDb(), local);
    console.log("Database: local data.json file" + (HOSTED ? "  WARNING: this file is wiped on restart on hosting. Set MONGODB_URI." : ""));
  }
  TYPES.forEach(k => { if (!db[k] || typeof db[k] !== "object") db[k] = {}; });
  devCount = Object.keys(db.devices).length;
}
function flush() {
  clearTimeout(timer); timer = null; dirty = false;
  if (mcol) {
    const ops = [], next = {};
    for (const t of TYPES) for (const k of Object.keys(db[t])) {
      const id = t + ":" + k, j = JSON.stringify(db[t][k]); next[id] = j;
      if (snap[id] !== j) ops.push({ replaceOne: { filter: { _id: id }, replacement: { _id: id, t, k, json: j }, upsert: true } });
    }
    for (const id of Object.keys(snap)) if (!(id in next)) ops.push({ deleteOne: { filter: { _id: id } } });
    if (!ops.length) return writing.catch(() => {});
    writing = writing.catch(() => {}).then(() => mcol.bulkWrite(ops, { ordered: false })).then(() => { snap = next; });
    return writing.catch(e => { dirty = true; throw e; });
  }
  try { fs.writeFileSync(DB_FILE + ".tmp", JSON.stringify(db)); fs.renameSync(DB_FILE + ".tmp", DB_FILE); } catch (e) { console.error("Could not save data.json:", e.message); }
  return Promise.resolve();
}
const scheduleFlush = ms => { if (timer) return; timer = setTimeout(() => flush().catch(e => { console.error("Could not save to MongoDB:", e.message); scheduleFlush(5000); }), ms); };
// On Vercel nothing may be left for later (the function freezes after the reply), so changes are written before the reply is sent.
const save = () => { dirty = true; if (!SERVERLESS) scheduleFlush(500); };
["SIGINT", "SIGTERM"].forEach(s => process.on(s, () => { flush().catch(() => {}).then(() => process.exit(0)); }));

// ---------- small helpers ----------
const clip = (v, n) => String(v == null ? "" : v).slice(0, n);
const clampInt = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.floor(Number(v) || 0)));
const hits = new Map(), fails = new Map();
const limited = (ip, bucket, max, ms) => { const k = bucket + ip, n = Date.now(), a = (hits.get(k) || []).filter(t => n - t < ms); a.push(n); hits.set(k, a); return a.length > max; };
const failCount = (k, ms) => { const n = Date.now(), a = (fails.get(k) || []).filter(t => n - t < ms); fails.set(k, a); return a.length; };
const addFail = k => { const a = fails.get(k) || []; a.push(Date.now()); fails.set(k, a); };
setInterval(() => {
  const n = Date.now();
  hits.forEach((a, k) => { if (!a.some(t => n - t < 3600e3)) hits.delete(k); });
  fails.forEach((a, k) => { if (!a.some(t => n - t < 3600e3)) fails.delete(k); });
  let changed = false;
  Object.keys(db.sessions).forEach(h => { if (db.sessions[h].exp < n) { delete db.sessions[h]; changed = true; } });
  Object.keys(db.devices).forEach(k => { const d = db.devices[k]; if (!d.installed && !d.standalone && n - (d.last || 0) > 90 * DAY) { delete db.devices[k]; devCount--; changed = true; } });
  if (devCount > MAX_DEVICES) { Object.values(db.devices).sort((a, b) => (a.last || 0) - (b.last || 0)).slice(0, devCount - MAX_DEVICES).forEach(d => { delete db.devices[d.dev]; devCount--; }); changed = true; }
  if (changed) save();
}, 600e3).unref();

// ---------- accounts ----------
// Turns what the person typed into the account key ("e<email>" / "p<10 digits>") and the text we show for it.
function normId(by, raw) {
  let id = String(raw == null ? "" : raw).trim();
  if (by === "phone") {
    id = id.replace(/[\s\-()]/g, "").replace(/^(\+?91|0)(?=\d{10}$)/, "");
    return /^[6-9]\d{9}$/.test(id) ? { key: "p" + id, disp: "+91 " + id } : null;
  }
  if (by === "email") return id.length <= 118 && /^\S+@\S+\.\S+$/.test(id) ? { key: "e" + id.toLowerCase(), disp: id } : null;
  return null;
}
async function hashPw(pw) { const salt = crypto.randomBytes(16); return salt.toString("hex") + ":" + (await scrypt(String(pw), salt, 32)).toString("hex"); }
async function checkPw(pw, stored) {
  const [s, h] = String(stored || "").split(":"); if (!s || !h) return false;
  const d = await scrypt(String(pw), Buffer.from(s, "hex"), 32), a = Buffer.from(h, "hex");
  return a.length === d.length && crypto.timingSafeEqual(a, d);
}
const goodPw = p => typeof p === "string" && p.length >= 6 && p.length <= 200;
const cleanFol = a => [...new Set((Array.isArray(a) ? a : []).map(x => String(x || "").trim()).filter(x => /^u_[a-f0-9]{10}$/.test(x)))].slice(0, 200);
const COOK_EMOJIS = ["🍛", "🥗", "🥞", "🥡", "🍰", "🍲", "🍢", "🫕", "🐟", "🥘", "🌶️", "🌮", "🍝", "🥣", "🍗", "🍤"];
const pubIdOf = key => "u_" + crypto.createHash("sha256").update(String(key)).digest("hex").slice(0, 10);
const handleOf = (name, pid) => {
  const s = String(name || "cook").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 16) || "cook";
  return s + "_" + pid.slice(-4);
};
const emojiOf = pid => COOK_EMOJIS[parseInt(pid.slice(2, 6), 16) % COOK_EMOJIS.length];

const tokHash = t => crypto.createHash("sha256").update(String(t)).digest("hex");
function newSession(key, remember) {
  const t = crypto.randomBytes(32).toString("base64url");
  const mine = Object.entries(db.sessions).filter(([, s]) => s.key === key).sort((a, b) => a[1].at - b[1].at);
  while (mine.length >= 10) delete db.sessions[mine.shift()[0]];
  db.sessions[tokHash(t)] = { key, at: Date.now(), exp: Date.now() + (remember ? 90 : 2) * DAY };
  save(); return t;
}
function sessionOf(req) {
  const m = String(req.get("authorization") || "").match(/^Bearer\s+(\S+)$/i); if (!m) return null;
  const hh = tokHash(m[1]), s = db.sessions[hh]; if (!s) return null;
  const u = db.users[s.key];
  if (s.exp < Date.now() || !u) { delete db.sessions[hh]; save(); return null; }
  return { u, hh };
}
const needUser = (req, res, next) => {
  const s = sessionOf(req);
  if (!s) return res.status(401).json({ ok: false, error: "Please log in again.", code: "auth" });
  req.user = s.u; req.sh = s.hh; next();
};
const dropSessions = (key, except) => Object.keys(db.sessions).forEach(h => { if (db.sessions[h].key === key && h !== except) delete db.sessions[h]; });

const isPrem = u => !u.revoked && (u.premiumUntil || 0) > Date.now();
const subOf = u => u.revoked ? { status: "revoked" } : isPrem(u) ? { status: "approved", until: u.premiumUntil } : { status: "none" };
const profile = u => ({ key: u.key, name: u.name, disp: u.id, prem: isPrem(u), until: isPrem(u) ? u.premiumUntil : 0, used: u.used || 0, fol: cleanFol(u.fol) });
function grant(u, days) { u.premiumUntil = Math.max(Date.now(), u.premiumUntil || 0) + days * DAY; u.revoked = false; save(); return u; }


// ---------- email verification ----------
// Email accounts must prove they own the address with a 6-digit code sent by email.
//  * New account: the code is sent at sign-up; the account only gets a login token after the code is entered.
//  * Existing account that was never verified: the code is sent at the next login (after the password is right).
//  * Set VERIFY_EVERY_LOGIN=1 to ask for a fresh code at EVERY login (two-step login).
// Phone accounts have no email address, so they are not affected.
const CODE_TTL = 10 * 60e3, CODE_TRIES = 5, RESEND_GAP = 45e3;
const EVERY_LOGIN = /^(1|true|yes)$/i.test(String(process.env.VERIFY_EVERY_LOGIN || ""));
const SMTP_READY = () => !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
let mailer = null;
function getMailer() {
  if (!mailer) {
    const port = Number(process.env.SMTP_PORT) || 465;
    mailer = require("nodemailer").createTransport({ host: process.env.SMTP_HOST, port, secure: port === 465, auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } });
  }
  return mailer;
}
async function sendCodeMail(to, name, code) {
  if (!SMTP_READY()) {
    if (HOSTED) throw new Error("Email sending is not set up on the server (SMTP_HOST, SMTP_USER, SMTP_PASS).");
    console.log("\n[DEV] No SMTP settings, so no email was sent. Verification code for " + to + " is: " + code + "\n");
    return;
  }
  const from = process.env.MAIL_FROM || ("MoodieFoodie <" + process.env.SMTP_USER + ">");
  const safe = String(name || "there").replace(/[<>&"]/g, "");
  await getMailer().sendMail({
    from, to, subject: "Your MoodieFoodie verification code: " + code,
    text: "Hi " + safe + ",\n\nYour MoodieFoodie verification code is " + code + ".\nIt works for 10 minutes. If you did not try to sign in or sign up, ignore this email.\n",
    html: "<div style='font-family:system-ui,Arial,sans-serif;max-width:420px;margin:auto;padding:16px'><h2 style='margin:0 0 8px'>MoodieFoodie</h2><p>Hi " + safe + ",</p><p>Your verification code is</p><p style='font-size:32px;letter-spacing:8px;font-weight:700;margin:8px 0'>" + code + "</p><p style='color:#666;font-size:13px'>It works for 10 minutes. If you did not try to sign in or sign up, you can ignore this email.</p></div>"
  });
}
const sha = v => crypto.createHash("sha256").update(String(v)).digest("hex");
const eqHex = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const needsEmailCheck = u => u.key.startsWith("e") && (EVERY_LOGIN || !u.emailVerified);
// Makes a new code for the user, stores only its hash, emails it. Returns the ticket ("vt") the app must send back with the code.
async function startVerify(u, remember, keepTicket) {
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  const vt = keepTicket || crypto.randomBytes(24).toString("base64url");
  const prev = u.vf;
  u.vf = { vt: sha(vt), code: sha(vt + ":" + code), exp: Date.now() + CODE_TTL, tries: 0, sentAt: Date.now(), sends: ((prev && Date.now() - prev.firstSend < 3600e3) ? prev.sends : 0) + 1, firstSend: (prev && Date.now() - prev.firstSend < 3600e3) ? prev.firstSend : Date.now(), rem: !!remember };
  save();
  try { await sendCodeMail(u.id, u.name, code); }
  catch (e) { console.error("Could not send the verification email:", e.message); u.vf = prev; save(); throw e; }
  return vt;
}
const MAIL_FAIL = { ok: false, error: "We could not send the verification email. Please try again in a moment.", code: "mail_failed" };
const needVerifyReply = (u, vt) => ({ ok: true, needVerify: true, vt, email: u.id });

app.post("/auth/register", async (req, res) => {
  if (limited(req.ip, "reg", 10, 3600e3)) return res.status(429).json({ ok: false, error: "Too many sign-ups from this network. Please try again later." });
  const b = req.body || {}, id = normId(b.by, b.id), name = clip(b.name, 80).trim(), pw = b.password;
  if (!name) return res.status(400).json({ ok: false, error: "Enter your name." });
  if (!id) return res.status(400).json({ ok: false, error: b.by === "phone" ? "Enter a valid 10-digit Indian mobile number." : "Enter a valid email address." });
  if (!goodPw(pw)) return res.status(400).json({ ok: false, error: "Password needs at least 6 characters." });
  const exists = () => db.users[id.key] && db.users[id.key].hash && !db.users[id.key].pendingReg;   // a sign-up that never confirmed its email does not own the address
  if (exists()) return res.status(409).json({ ok: false, error: "This account already exists. Please log in.", code: "exists" });
  if (!db.users[id.key] && Object.keys(db.users).length >= MAX_USERS) return res.status(503).json({ ok: false, error: "Sign-ups are temporarily closed." });
  const hash = await hashPw(pw);
  if (exists()) return res.status(409).json({ ok: false, error: "This account already exists. Please log in.", code: "exists" });
  // An older tracked-only record (no password yet, e.g. from a previous version) is claimed here and keeps its Premium.
  const u = db.users[id.key] || (db.users[id.key] = { key: id.key, joined: Date.now(), lastSeen: 0, premiumUntil: 0, revoked: false });
  u.name = name; u.id = clip(id.disp, 120); u.hash = hash; u.source = "app";
  const m = b.migrate && typeof b.migrate === "object" ? b.migrate : null;
  u.used = Math.max(u.used || 0, m ? clampInt(m.used, 0, 100000) : 0);
  u.fol = m ? cleanFol(m.fol) : cleanFol(u.fol);
  if (u.key.startsWith("e")) {
    // Email account: no login token until the emailed code is entered.
    u.emailVerified = false; u.pendingReg = true;
    try { return res.json(needVerifyReply(u, await startVerify(u, !!b.remember))); } catch (e) { return res.status(503).json(MAIL_FAIL); }
  }
  u.lastSeen = u.lastLogin = Date.now(); u.loginCount = (u.loginCount || 0) + 1;
  res.json({ ok: true, token: newSession(u.key, !!b.remember), user: profile(u) });
});

app.post("/auth/login", async (req, res) => {
  if (limited(req.ip, "login", 40, 10 * 60e3)) return res.status(429).json({ ok: false, error: "Too many attempts. Please wait a few minutes." });
  const b = req.body || {}, id = normId(b.by, b.id);
  if (!id) return res.status(400).json({ ok: false, error: b.by === "phone" ? "Enter a valid 10-digit Indian mobile number." : "Enter a valid email address." });
  const u = db.users[id.key];
  if (!u || !u.hash) return res.status(404).json({ ok: false, error: "No account found. Please register first.", code: "no_account" });
  const fk = req.ip + "|" + id.key;
  if (failCount(fk, 15 * 60e3) >= 8) return res.status(429).json({ ok: false, error: "Too many wrong passwords. Try again in 15 minutes." });
  if (!(await checkPw(clip(b.password, 200), u.hash))) { addFail(fk); return res.status(401).json({ ok: false, error: "Wrong password. Please try again.", code: "bad_password" }); }
  fails.delete(fk);
  if (needsEmailCheck(u)) {
    if (limited(req.ip, "vsend", 15, 3600e3)) return res.status(429).json({ ok: false, error: "Too many verification emails requested. Please try again later." });
    try { return res.json(needVerifyReply(u, await startVerify(u, !!b.remember))); } catch (e) { return res.status(503).json(MAIL_FAIL); }
  }
  u.lastSeen = u.lastLogin = Date.now(); u.loginCount = (u.loginCount || 0) + 1;
  res.json({ ok: true, token: newSession(u.key, !!b.remember), user: profile(u) });
});

// Step 2 of sign-up / login for email accounts: the app sends the ticket (vt) it was given plus the 6-digit code from the email.
const userByTicket = vt => { const h = sha(vt); return Object.values(db.users).find(u => u && u.vf && u.vf.vt === h); };
app.post("/auth/verify-email", async (req, res) => {
  if (limited(req.ip, "vcheck", 40, 10 * 60e3)) return res.status(429).json({ ok: false, error: "Too many attempts. Please wait a few minutes." });
  const b = req.body || {}, vt = clip(b.vt, 80), code = clip(b.code, 12).replace(/\s/g, "");
  if (!vt) return res.status(400).json({ ok: false, error: "Please log in again.", code: "restart" });
  const u = userByTicket(vt);
  if (!u) return res.status(400).json({ ok: false, error: "This verification has expired. Please log in again.", code: "restart" });
  if (u.vf.exp < Date.now()) { u.vf = null; save(); return res.status(400).json({ ok: false, error: "This code has expired. Please log in again to get a new one.", code: "restart" }); }
  if (!/^\d{6}$/.test(code)) return res.status(400).json({ ok: false, error: "Enter the 6-digit code from your email." });
  if (u.vf.tries >= CODE_TRIES) { u.vf = null; save(); return res.status(429).json({ ok: false, error: "Too many wrong codes. Please log in again to get a new code.", code: "restart" }); }
  if (!eqHex(sha(vt + ":" + code), u.vf.code)) {
    u.vf.tries++; const left = CODE_TRIES - u.vf.tries; save();
    return res.status(401).json({ ok: false, error: left > 0 ? "Wrong code. " + left + (left === 1 ? " try" : " tries") + " left." : "Too many wrong codes. Please log in again to get a new code.", code: left > 0 ? "bad_code" : "restart" });
  }
  const rem = !!u.vf.rem; u.vf = null; u.emailVerified = true; u.emailVerifiedAt = Date.now(); delete u.pendingReg;
  u.lastSeen = u.lastLogin = Date.now(); u.loginCount = (u.loginCount || 0) + 1;
  res.json({ ok: true, token: newSession(u.key, rem), user: profile(u) });
});

app.post("/auth/resend-code", async (req, res) => {
  if (limited(req.ip, "vsend", 15, 3600e3)) return res.status(429).json({ ok: false, error: "Too many verification emails requested. Please try again later." });
  const vt = clip((req.body || {}).vt, 80), u = vt && userByTicket(vt);
  if (!u) return res.status(400).json({ ok: false, error: "This verification has expired. Please log in again.", code: "restart" });
  const wait = RESEND_GAP - (Date.now() - u.vf.sentAt);
  if (wait > 0) return res.status(429).json({ ok: false, error: "Please wait " + Math.ceil(wait / 1000) + " seconds before asking for another code." });
  if (u.vf.sends >= 5) return res.status(429).json({ ok: false, error: "Too many codes sent. Please try again in an hour." });
  try { await startVerify(u, u.vf.rem, vt); res.json({ ok: true }); } catch (e) { res.status(503).json(MAIL_FAIL); }
});

app.post("/auth/logout", (req, res) => { const s = sessionOf(req); if (s) { delete db.sessions[s.hh]; save(); } res.json({ ok: true }); });

app.post("/auth/change-password", needUser, async (req, res) => {
  if (limited(req.ip, "chpw", 10, 10 * 60e3)) return res.status(429).json({ ok: false, error: "Too many attempts. Please wait a few minutes." });
  const { current, next } = req.body || {}, u = req.user;
  if (!(await checkPw(clip(current, 200), u.hash))) return res.status(403).json({ ok: false, error: "Your current password is wrong.", code: "bad_password" });
  if (!goodPw(next)) return res.status(400).json({ ok: false, error: "New password needs at least 6 characters." });
  u.hash = await hashPw(next); dropSessions(u.key, req.sh); save();
  res.json({ ok: true });
});

app.get("/me", needUser, (req, res) => { req.user.lastSeen = Date.now(); save(); res.json({ ok: true, user: profile(req.user) }); });
// The app reports its usage so it follows the account to other phones and the admin can see it.
app.post("/me/sync", needUser, (req, res) => {
  const b = req.body || {}, u = req.user;
  if (b.used != null) u.used = Math.max(u.used || 0, clampInt(b.used, 0, 100000));
  if (Array.isArray(b.fol)) u.fol = cleanFol(b.fol);
  save(); res.json({ ok: true, user: profile(u) });
});

app.get("/people", needUser, (req, res) => {
  const items = Object.values(db.users)
    .filter(u => u && u.hash && u.key !== req.user.key)
    .sort((a, b) => (b.lastSeen || b.joined || 0) - (a.lastSeen || a.joined || 0))
    .slice(0, 100)
    .map(u => {
      const id = pubIdOf(u.key);
      const used = u.used || 0;
      return {
        id,
        n: clip(u.name || "MoodieFoodie Cook", 80),
        h: handleOf(u.name, id),
        e: emojiOf(id),
        b: used > 0 ? `${used} recipe${used === 1 ? "" : "s"} cooked` : "MoodieFoodie cook"
      };
    });
  res.json({ ok: true, items });
});

// ---------- recipes: every user's generated recipes are saved; only Premium can open a cook's profile to read them ----------
const cleanList = (a, n, len) => (Array.isArray(a) ? a : []).slice(0, n).map(x => clip(x, len).trim()).filter(Boolean);
const newestFirst = () => Object.values(db.recipes).sort((a, b) => b.at - a.at);
app.post("/recipes", needUser, (req, res) => {
  const u = req.user, b = req.body || {};
  if (limited(u.key, "recipe", 30, 10 * 60e3)) return res.status(429).json({ ok: false, error: "Too many recipes. Please wait a few minutes." });
  const title = clip(b.title, 120).trim(), ing = cleanList(b.ing, 30, 40), steps = cleanList(b.steps, 40, 400);
  if (!title || !ing.length || !steps.length) return res.status(400).json({ ok: false, error: "Incomplete recipe." });
  // The app keeps unsent recipes and retries; "cid" makes a retry harmless (same recipe is never stored twice).
  const cid = /^[\w-]{6,40}$/.test(String(b.cid || "")) ? String(b.cid) : "";
  if (cid && Object.values(db.recipes).some(r => r.by === u.key && r.cid === cid)) return res.json({ ok: true, dup: true });
  const now = Date.now(), at = Math.min(now, Math.max(Number(b.at) || now, now - 365 * DAY));   // keep when it was really cooked
  const id = "r_" + crypto.randomBytes(8).toString("hex");
  db.recipes[id] = { id, cid, by: u.key, at, title, ing, steps, mood: clip(b.mood, 20), mode: clip(b.mode, 10), style: clip(b.style, 30), time: clampInt(b.time, 0, 600), types: cleanList(b.types, 5, 20) };
  newestFirst().filter(r => r.by === u.key).slice(MAX_RECIPES_PER_USER).forEach(r => delete db.recipes[r.id]);
  newestFirst().slice(MAX_RECIPES).forEach(r => delete db.recipes[r.id]);
  save(); res.json({ ok: true });
});
// A Premium user opens one cook's profile and sees every recipe that cook generated (newest first, with date and time).
// The cook is identified by the same public id /people hands out; the cook's email or phone number is never sent.
app.get("/people/:id/recipes", needUser, (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!isPrem(req.user)) return res.status(403).json({ ok: false, error: "Premium is needed to see a cook's recipes.", code: "premium" });
  const pid = String(req.params.id || "");
  if (!/^u_[a-f0-9]{10}$/.test(pid)) return res.status(400).json({ ok: false, error: "Unknown cook." });
  const cook = Object.values(db.users).find(u => u && u.hash && pubIdOf(u.key) === pid);
  if (!cook) return res.status(404).json({ ok: false, error: "This cook is no longer available." });
  const items = newestFirst().filter(r => r.by === cook.key).map(({ by, cid, ...r }) => r);
  res.json({ ok: true, cook: { id: pid, n: clip(cook.name || "MoodieFoodie Cook", 80), h: handleOf(cook.name, pid), e: emojiOf(pid), self: cook.key === req.user.key }, items });
});

// ---------- public: tracking ----------
app.post("/track/ping", (req, res) => {
  if (limited(req.ip, "ping", 60, 60e3)) return res.sendStatus(429);
  const { dev, standalone, installed } = req.body || {};
  if (typeof dev !== "string" || !/^[\w-]{6,64}$/.test(dev)) return res.sendStatus(400);
  const now = Date.now();
  let d = db.devices[dev];
  if (!d) { if (devCount >= MAX_DEVICES * 1.2) return res.sendStatus(503); d = db.devices[dev] = { dev, first: now, installed: false, standalone: false }; devCount++; }
  d.last = now; d.standalone = !!standalone || d.standalone; if (installed) d.installed = true;
  d.ua = clip(req.get("user-agent"), 120);
  const s = sessionOf(req), u = s ? s.u : null;     // the user comes from the login token, never from what the app claims
  if (u) { u.lastSeen = now; d.user = u.key; }
  save(); res.json({ ok: true, sub: u ? subOf(u) : { status: "none" }, user: u ? profile(u) : null });
});

// ---------- public: payments ----------
// Optional: your payment gateway/bank calls this. Disabled unless WEBHOOK_SECRET is set (otherwise anyone could fake payments).
app.post("/webhook", (req, res) => {
  const s = process.env.WEBHOOK_SECRET;
  if (!s) return res.status(403).send("Webhook disabled: set WEBHOOK_SECRET in settings.env");
  const given = Buffer.from(String(req.get("x-webhook-secret") || "")), want = Buffer.from(s);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return res.sendStatus(401);
  const { utr, amount, order, paidAt } = req.body || {};
  db.gateway[String(utr)] = { utr: String(utr), amount: Number(amount), order, paidAt: paidAt || Date.now(), claimedBy: null };
  save(); res.sendStatus(200);
});

app.post("/verify", needUser, (req, res) => {
  if (limited(req.ip, "verify", 20, 10 * 60e3)) return res.status(429).json({ verified: false, reason: "Too many attempts. Please wait a few minutes." });
  const { utr, order, amount, startedAt } = req.body || {}, usr = req.user, user = usr.key;
  const no = reason => res.json({ verified: false, reason });
  const U = String(utr || "");
  if (!/^\d{12}$/.test(U)) return no("Enter a valid 12-digit UTR.");
  const c = db.claims[U], p = db.gateway[U];
  if (c && c.user !== user) return no("This UTR has already been used.");
  if (c && c.status === "approved") return res.json({ verified: true, until: c.until });
  if (c && c.status === "rejected") return no("This payment reference was rejected. Please contact support.");
  if (!p) { // nothing from the bank yet: record the claim and wait for the admin
    if (!c) { db.claims[U] = { utr: U, user, name: usr.name, uid: usr.id, order: clip(order, 40), amount: AMOUNT, at: Date.now(), status: "pending" }; save(); }
    return res.json({ verified: false, pending: true });
  }
  if (p.claimedBy) return no("This UTR has already been used.");
  if (p.order !== order) return no("This UTR belongs to a different payment.");
  if (p.amount !== AMOUNT || Number(amount) !== AMOUNT) return no("Payment amount does not match.");
  if (p.paidAt < Number(startedAt) - 60 * 1000) return no("This payment was made before this checkout started.");
  p.claimedBy = user; grant(usr, 30);
  db.claims[U] = { utr: U, user, name: usr.name, uid: usr.id, order: clip(order, 40), amount: AMOUNT, at: Date.now(), status: "approved", until: usr.premiumUntil, by: "auto", decidedAt: Date.now() };
  save(); res.json({ verified: true, until: usr.premiumUntil });
});

// The app polls this while a payment is pending.
app.get("/status", needUser, (req, res) => {
  const s = subOf(req.user);
  if (s.status === "approved") return res.json(s);
  const mine = Object.values(db.claims).filter(c => c.user === req.user.key).sort((a, b) => b.at - a.at)[0];
  res.json({ status: mine ? mine.status : "none" });
});

// ---------- the app itself ----------
app.get(["/", "/index.html"], (req, res) => { res.set("Cache-Control", "no-cache"); res.sendFile(path.join(__dirname, "index.html")); });
app.get("/healthz", (req, res) => res.send("ok"));
app.get("/admin", (req, res) => res.status(404).send("The admin page is its own app (moodiefoodie-admin). Open that app instead."));

// ---------- private API for the admin app ----------
const loopback = ip => /^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(String(ip));
app.use("/internal", (req, res, next) => {
  res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  if (!ADMIN_KEY) return res.status(503).json({ error: "The admin link is switched off: set ADMIN_API_KEY on the user app (same value as in the admin app)." });
  const given = Buffer.from(cleanKey(req.get("x-admin-key"))), want = Buffer.from(ADMIN_KEY);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return res.status(401).json({ error: "Admin key mismatch: ADMIN_API_KEY must be exactly the same in the user app and the admin app." });
  if (!HAS_ADMIN_KEY && !loopback(req.ip)) return res.status(403).json({ error: "The built-in test key only works on the same computer. Set ADMIN_API_KEY." });
  next();
});
const storage = () => ({ type: mcol ? "mongodb" : "file", ephemeral: !mcol && HOSTED });
const devicesByUser = () => { const m = {}; Object.values(db.devices).forEach(d => { if (d.user) m[d.user] = (m[d.user] || 0) + 1; }); return m; };

app.get("/internal/health", (req, res) => res.json({ ok: true, now: Date.now(), users: Object.keys(db.users).length, recipes: Object.keys(db.recipes).length, storage: storage() }));

app.get("/internal/summary", (req, res) => {
  const now = Date.now(), U = Object.values(db.users), D = Object.values(db.devices), C = Object.values(db.claims), paid = C.filter(c => c.status === "approved");
  const prem = U.filter(isPrem).length, R = Object.values(db.recipes);
  res.json({
    now, storage: storage(), recipes: R.length, recipeCooks: new Set(R.map(r => r.by)).size, generated: U.reduce((s, u) => s + (u.used || 0), 0), registered: U.length, premiumActive: prem, freeUsers: U.length - prem,
    newToday: U.filter(u => now - u.joined < DAY).length, new7d: U.filter(u => now - u.joined < 7 * DAY).length,
    pending: C.filter(c => c.status === "pending").length, paidCount: paid.length, revenue: paid.reduce((s, c) => s + (c.amount || 0), 0),
    onlineDevices: D.filter(d => now - d.last < ONLINE_MS).length, onlineUsers: U.filter(u => now - u.lastSeen < ONLINE_MS).length,
    active24h: D.filter(d => now - d.last < DAY).length, devices: D.length, installed: D.filter(d => d.installed || d.standalone).length
  });
});

app.get("/internal/users", (req, res) => {
  const now = Date.now(), devs = devicesByUser(), paidBy = {}, storedBy = {};
  Object.values(db.recipes).forEach(r => { storedBy[r.by] = (storedBy[r.by] || 0) + 1; });
  Object.values(db.claims).forEach(c => { if (c.status === "approved") paidBy[c.user] = (paidBy[c.user] || 0) + (c.amount || 0); });
  res.json({ now, items: Object.values(db.users).map(u => ({
    key: u.key, name: u.name, id: u.id, joined: u.joined, lastSeen: u.lastSeen || 0, lastLogin: u.lastLogin || 0, loginCount: u.loginCount || 0,
    premiumUntil: u.premiumUntil || 0, revoked: !!u.revoked, premium: isPrem(u), used: u.used || 0, stored: storedBy[u.key] || 0, following: (u.fol || []).length,
    hasPassword: !!u.hash, emailVerified: !!u.emailVerified || !u.key.startsWith("e"), online: now - (u.lastSeen || 0) < ONLINE_MS, devices: devs[u.key] || 0, paid: paidBy[u.key] || 0
  })).sort((a, b) => b.lastSeen - a.lastSeen) });
});

app.get("/internal/payments", (req, res) => res.json({ now: Date.now(), items: Object.values(db.claims).map(c => {
  const u = db.users[c.user]; return { ...c, name: u ? u.name : c.name, uid: u ? u.id : c.uid, userExists: !!u };
}).sort((a, b) => (a.status === "pending" ? 0 : 1) - (b.status === "pending" ? 0 : 1) || b.at - a.at) }));

const daysOf = v => Math.min(366, Math.max(1, Math.floor(Number(v) || 30)));
app.post("/internal/claims/:utr/approve", (req, res) => {
  const c = db.claims[req.params.utr]; if (!c) return res.status(404).json({ error: "No such payment." });
  const u = db.users[c.user]; if (!u) return res.status(409).json({ error: "This user account no longer exists." });
  grant(u, daysOf(req.body && req.body.days));
  Object.assign(c, { status: "approved", until: u.premiumUntil, by: "admin", decidedAt: Date.now() }); save(); res.json({ ok: true });
});
app.post("/internal/claims/:utr/reject", (req, res) => {
  const c = db.claims[req.params.utr]; if (!c) return res.status(404).json({ error: "No such payment." });
  Object.assign(c, { status: "rejected", by: "admin", decidedAt: Date.now() }); save(); res.json({ ok: true });
});
// Give Premium to a user by hand (optionally recording the UTR so it shows in the payments list).
app.post("/internal/users/grant", (req, res) => {
  const { key, days, utr } = req.body || {}, u = db.users[key]; if (!u) return res.status(404).json({ error: "No such user." });
  if (utr && !/^\d{12}$/.test(String(utr))) return res.status(400).json({ error: "UTR must be 12 digits." });
  if (utr && db.claims[utr] && db.claims[utr].user !== key) return res.status(409).json({ error: "That UTR belongs to another user." });
  grant(u, daysOf(days));
  if (utr) db.claims[utr] = { ...(db.claims[utr] || { utr, user: key, name: u.name, uid: u.id, order: "manual", amount: AMOUNT, at: Date.now() }), status: "approved", until: u.premiumUntil, by: "admin", decidedAt: Date.now() };
  save(); res.json({ ok: true });
});
app.post("/internal/users/revoke", (req, res) => {
  const u = db.users[(req.body || {}).key]; if (!u) return res.status(404).json({ error: "No such user." });
  u.premiumUntil = 0; u.revoked = true; save(); res.json({ ok: true });
});
// Creates a new random password for the user (shown once to the admin) and logs them out everywhere.
app.post("/internal/users/reset-password", async (req, res) => {
  const u = db.users[(req.body || {}).key]; if (!u) return res.status(404).json({ error: "No such user." });
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789", b = crypto.randomBytes(10), temp = [...b].map(x => A[x % A.length]).join("");
  u.hash = await hashPw(temp); dropSessions(u.key); save(); res.json({ ok: true, temp });
});
// Deletes the account and its sessions. Payment records are kept for your books.
app.post("/internal/users/delete", (req, res) => {
  const k = (req.body || {}).key; if (!db.users[k]) return res.status(404).json({ error: "No such user." });
  delete db.users[k]; dropSessions(k); Object.values(db.recipes).forEach(r => { if (r.by === k) delete db.recipes[r.id]; }); Object.values(db.devices).forEach(d => { if (d.user === k) delete d.user; }); save(); res.json({ ok: true });
});

// JSON errors (for example a broken request body) instead of an HTML error page
app.use((err, req, res, next) => { if (res.headersSent) return next(err); if (!err.status || err.status >= 500) console.error("Server error:", err && err.message); res.status(err.status && err.status < 500 ? err.status : 500).json({ ok: false, error: "Bad request." }); });

// Start the database once; if it fails (for example a wrong MONGODB_URI) the next request tries again.
let ready = null;
const getReady = () => ready || (ready = initDb().catch(e => { ready = null; throw e; }));
const problemPage = msg => "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>MoodieFoodie - setup needed</title><body style='font:16px system-ui;max-width:560px;margin:10vh auto;padding:0 16px;line-height:1.5'><h2>MoodieFoodie: setup needed</h2><p>The app could not start:</p><pre style='white-space:pre-wrap;background:#f3f4f6;padding:12px;border-radius:8px'>" + String(msg).replace(/[<&]/g, c => c === "<" ? "&lt;" : "&amp;") + "</pre><p>Fix it in the Vercel project's Settings, Environment Variables, then redeploy.</p>";

if (SERVERLESS) {
  module.exports = async (req, res) => {
    try { await getReady(); } catch (e) {
      console.error("Could not start:", e.message);
      res.statusCode = 500; res.setHeader("Content-Type", "text/html; charset=utf-8"); return res.end(problemPage(e.message));
    }
    return app(req, res);
  };
} else {
  const PORT = Number(process.env.PORT) || 3000;
  getReady().then(() => app.listen(PORT, err => {
    if (err) {
      console.error("\nCould NOT start: " + (err.code === "EADDRINUSE" ? "port " + PORT + " is already in use." : err.message));
      if (err.code === "EADDRINUSE") console.error("An older copy of this server is probably still running. Stop it, then start again:\n  1) netstat -ano | findstr :" + PORT + "      (note the number at the end of the LISTENING line)\n  2) taskkill /PID <that number> /F\n");
      process.exit(1);
    }
    console.log("User app running ->  http://localhost:" + PORT);
    if (!HAS_ADMIN_KEY) console.log(HOSTED ? "ADMIN LINK OFF: set ADMIN_API_KEY (same value in the admin app) so the admin app can connect." : "Admin link: using the built-in local test key (works only on this computer). Set ADMIN_API_KEY before putting it online.");
    else if (ADMIN_KEY.length < 16) console.log("WARNING: ADMIN_API_KEY is short. Use at least 16 random characters.");
    console.log(SMTP_READY() ? "Email verification: emails are sent through " + process.env.SMTP_HOST : "Email verification: SMTP not set, codes are printed in this window (local testing only). Set SMTP_HOST, SMTP_USER, SMTP_PASS before going online.");
    if (!process.env.WEBHOOK_SECRET) console.log("Gateway webhook: disabled (set WEBHOOK_SECRET in settings.env if you use one)");
  })).catch(e => { console.error("Could NOT start: " + e.message); process.exit(1); });
}
