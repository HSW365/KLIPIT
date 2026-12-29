import "dotenv/config";
import crypto from "node:crypto";
import express from "express";
import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { existsSync, createWriteStream } from "node:fs";
import os from "node:os";

import { TIERS, getTier } from "./lib/tiers.js";
import { createCheckoutSession, handleWebhook, confirmCheckout, cardLast4, billingPortal } from "./lib/stripe.js";
import { getSubscriberByEmail, isComp, isP2P, createOrder, listOrders, findOrderByCode, latestOrder, reviewOrder, activateP2P, emailInUse, createJob, updateJob, getJob, listJobs, failStuckJobs, RETRY_MARK, uploadClip, setClipYt, listYtQueue, queueJobForPublish, OWNER_EMAILS } from "./lib/supabase.js";
import { clipStream, ClipError } from "./lib/clipper.js";
import { issueToken, readToken, requireAuth, limited, safeEqual } from "./lib/auth.js";
import { normalizeSource, needsRights } from "../public/links.js";
import { startAutopost, autopostState, tick as autopostTick } from "./lib/autopost.js";
import { platformStatus, makeCopy } from "./lib/publish.js";
import { startWatch, watchState, watchTick } from "./lib/watch.js";
import { startPrune, pruneState, pruneTick } from "./lib/prune.js";
import { startDaily, dailyState, dailyTick, queueForYouTube } from "./lib/daily.js";
import { startKick, kickState } from "./lib/kick.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use((_req, res, next) => {
  res.set({ "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin-when-cross-origin", "X-Frame-Options": "SAMEORIGIN" });
  next();
});

// HSW365 Stream (its own site) calls this API from the browser: allow only its origins.
const STREAM_ORIGINS = String(process.env.STREAM_ORIGINS || "https://hsw365stream.onrender.com,https://hsw365stream.com,https://www.hsw365stream.com")
  .split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean);
app.use("/links.js", (req, res, next) => { if (STREAM_ORIGINS.includes(req.headers.origin)) res.set({ "Access-Control-Allow-Origin": req.headers.origin, "Vary": "Origin" }); next(); });
app.use("/api", (req, res, next) => {
  const o = req.headers.origin;
  if (o && STREAM_ORIGINS.includes(o)) {
    res.set({ "Access-Control-Allow-Origin": o, "Vary": "Origin", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS", "Access-Control-Max-Age": "600" });
    if (req.method === "OPTIONS") return res.sendStatus(204);
  }
  next();
});

// Stripe webhook needs the raw body — mount BEFORE express.json.
app.post("/api/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    console.log("[webhook]", await handleWebhook(req.body, req.headers["stripe-signature"]));
    res.json({ received: true });
  } catch (e) {
    console.error("[webhook] error", e.message);
    res.status(400).send(`Webhook Error: ${e.message}`);
  }
});

app.use(express.json({ limit: "20kb" }));

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    stripe: cardReady(),
    cashapp_zelle: true,
    claude: Boolean(process.env.ANTHROPIC_API_KEY),
    supabase: Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY),
    queue: queue.length,
    autopost: { platforms: platformStatus(), ...autopostState() },
    watch: watchState(),
    daily: dailyState(),
    prune: pruneState(),
    kick: { configured: kickState().configured, enabled: kickState().enabled, at: kickState().at, note: kickState().note },
  });
});

app.get("/api/tiers", (_req, res) => {
  res.json(Object.values(TIERS).map(({ priceEnv, ...t }) => t));
});

// Card checkout only when a real Stripe secret key is set (sk_ or rk_), so a bad key never shows a dead button.
const cardReady = () => /^(sk|rk)_(live|test)_/.test(process.env.STRIPE_SECRET_KEY || "");

// Cash App and Zelle: where to send the money. Same handles as the other HSW365 apps.
const PAY = {
  cashtag: process.env.KLIPIT_CASHTAG || "$hsw365",
  zelle: process.env.KLIPIT_ZELLE || "856-796-8081",
  payee: process.env.KLIPIT_PAYEE || "HSW365 Media LLC",
};
// Card, Apple Pay and PayPal through the hsw365.net store, for plans that have a store listing at the same price.
// Klipit's store listing has one variant per plan: $10, $20, $40.
const STORE_VARIANT = { starter: "50442100834465", pro: "47929079169185", elite: "50442100867233" };
const storeUrl = (tier, email, code) =>
  `https://hsw365.net/cart/${STORE_VARIANT[tier]}:1?checkout[email]=${encodeURIComponent(email)}&attributes[klipit_order]=${encodeURIComponent(code)}`;

app.get("/api/pay-options", (_req, res) => {
  res.json({ card: cardReady(), storeTiers: Object.keys(STORE_VARIANT), cashapp: PAY.cashtag, zelle: PAY.zelle, payee: PAY.payee });
});

const newCode = () => {
  const abc = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  return "KL-" + Array.from(crypto.randomBytes(6), (b) => abc[b % abc.length]).join("");
};

// Cash App / Zelle order: saves it as pending, signs the buyer in, and returns what to send.
// The owner turns the plan on after matching the payment (owner panel in the app).
app.post("/api/order", async (req, res) => {
  try {
    const tier = String(req.body?.tier || "");
    const method = String(req.body?.method || "");
    const email = String(req.body?.email || "").trim().toLowerCase();
    let handle = String(req.body?.payerHandle || "").trim().slice(0, 60);
    if (!TIERS[tier]) return res.status(400).json({ error: "Pick a plan." });
    if (!["cashapp", "zelle", "store"].includes(method)) return res.status(400).json({ error: "Pick Cash App, Zelle or card." });
    if (method === "store" && !STORE_VARIANT[tier]) return res.status(400).json({ error: "Card checkout isn't open for this plan yet. Pick Cash App or Zelle." });
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "Enter a valid email." });
    if (method !== "store" && handle.length < 2) return res.status(400).json({ error: method === "cashapp" ? "Add your $cashtag so we can match your payment." : "Add the name on your Zelle account so we can match your payment." });
    if (method === "cashapp" && !handle.startsWith("$")) handle = "$" + handle;
    if (limited(`ord:${req.ip}`, 10, 60 * 60e3)) return res.status(429).json({ error: "Too many orders from here. Try again in an hour." });
    // An email that already has an account has to be signed in to order on it.
    const bearer = readToken(String(req.headers.authorization || "").replace(/^Bearer /, ""));
    if (bearer !== email && (await emailInUse(email))) return res.status(409).json({ error: "That email already has a Klipit account. Sign in first, then pick your plan." });
    const amountCents = Math.round(TIERS[tier].priceUsd * 100);
    const order = await createOrder({ email, tier, method, amountCents, payerHandle: handle, code: newCode() });
    const dollars = (amountCents / 100).toFixed(amountCents % 100 ? 2 : 0);
    res.json({
      token: issueToken(email),
      email,
      order: { code: order.code, tier, method, amount: amountCents / 100, status: order.status },
      pay: method === "cashapp"
        ? { to: PAY.cashtag, url: `https://cash.app/${PAY.cashtag}/${dollars}` }
        : method === "store"
          ? { to: "hsw365.net", url: storeUrl(tier, email, order.code) }
          : { to: PAY.zelle, payee: PAY.payee },
    });
  } catch (e) {
    console.error("[order]", e.message);
    res.status(500).json({ error: "Could not save your order. Try again in a minute." });
  }
});

app.post("/api/checkout", async (req, res) => {
  try {
    if (!cardReady()) return res.status(503).json({ error: "Card payments are paused. Pay with Cash App or Zelle." });
    const { tier, email } = req.body || {};
    if (!TIERS[tier]) return res.status(400).json({ error: "Pick a plan." });
    if (email && !EMAIL_RE.test(email)) return res.status(400).json({ error: "Enter a valid email." });
    const session = await createCheckoutSession(tier, email?.trim().toLowerCase());
    res.json({ url: session.url });
  } catch (e) {
    console.error("[checkout]", e.message);
    res.status(500).json({ error: "Checkout is unavailable right now. Visit hsw365.net." });
  }
});

// ---- account ----

// Right after Stripe checkout: the session id proves the purchase.
app.post("/api/auth/checkout", async (req, res) => {
  try {
    const id = String(req.body?.sessionId || "");
    if (!id.startsWith("cs_")) return res.status(400).json({ error: "Invalid checkout." });
    const email = await confirmCheckout(id);
    res.json({ token: issueToken(email), email });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// New device: email + last 4 digits of the card on the plan. HSW365 owner accounts sign in with the owner PIN only.
app.post("/api/auth/signin", async (req, res) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    const proof = String(req.body?.proof || "").trim();
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "Enter the email on your plan." });
    if (limited(`ip:${req.ip}`, 20) || limited(`em:${email}`)) return res.status(429).json({ error: "Too many tries. Wait 15 minutes and try again." });
    const nope = () => res.status(401).json({ error: "That email and code do not match a plan." });
    // Cash App / Zelle buyers sign in with their order code (works while the payment is being checked too).
    if (/^KL-/i.test(proof)) {
      const o = await findOrderByCode(email, proof);
      if (!o) return nope();
      return res.json({ token: issueToken(email), email });
    }
    const sub = await getSubscriberByEmail(email);
    if (!sub || isP2P(sub)) return nope();
    if (isComp(sub)) {
      return res.status(401).json({ error: "This account signs in with the owner PIN. Tap Owner PIN." });
    } else {
      const last4 = await cardLast4(sub.stripe_customer_id);
      if (!/^\d{4}$/.test(proof) || !last4.includes(proof)) return nope();
    }
    res.json({ token: issueToken(email), email });
  } catch (e) {
    console.error("[signin]", e.message);
    res.status(500).json({ error: "Sign in is unavailable right now. Try again in a minute." });
  }
});

// Owner PIN login: the PIN service (Supabase edge function owner-pin) verifies its own signed token.
const OWNER_PIN_API = `${(process.env.SUPABASE_URL || "https://lsxdlmrjrcivxwgfkpop.supabase.co").replace(/\/$/, "")}/functions/v1/owner-pin`;
app.post("/api/auth/owner", async (req, res) => {
  try {
    if (limited(`own:${req.ip}`, 30)) return res.status(429).json({ error: "Too many tries. Wait 15 minutes." });
    const t = String(req.body?.token || "");
    if (!t.includes(".")) return res.status(401).json({ error: "Owner session ended. Enter your PIN again." });
    const r = await fetch(OWNER_PIN_API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ a: "verify", token: t }) });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) return res.status(401).json({ error: "Owner session ended. Enter your PIN again." });
    const email = "hsw365media@gmail.com";
    res.json({ token: issueToken(email), email });
  } catch (e) {
    console.error("[owner]", e.message);
    res.status(500).json({ error: "Owner login is unavailable right now. Try again." });
  }
});

// HSW365 Stream sign-in: the person's HSW365 Stream session (same Supabase project) proves their email.
const SB_URL = (process.env.SUPABASE_URL || "https://lsxdlmrjrcivxwgfkpop.supabase.co").replace(/\/$/, "");
app.post("/api/auth/stream", async (req, res) => {
  try {
    if (limited(`str:${req.ip}`, 60)) return res.status(429).json({ error: "Too many tries. Wait 15 minutes." });
    const jwt = String(req.body?.access_token || "");
    if (jwt.split(".").length !== 3) return res.status(401).json({ error: "Sign in to HSW365 Stream first." });
    const r = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY || "", Authorization: `Bearer ${jwt}` }, signal: AbortSignal.timeout(15e3) });
    if (r.status === 401 || r.status === 403) return res.status(401).json({ error: "Your HSW365 Stream sign-in ended. Sign in again." });
    if (!r.ok) throw new Error("Supabase auth HTTP " + r.status);
    const u = await r.json();
    const email = String(u?.email || "").toLowerCase();
    if (!EMAIL_RE.test(email)) return res.status(401).json({ error: "Your HSW365 Stream account has no email on it." });
    res.json({ token: issueToken(email, 30, "stream"), email });
  } catch (e) {
    console.error("[stream auth]", e.message);
    res.status(503).json({ error: "HSW365 Stream sign-in is not answering right now. Try again in a minute." });
  }
});

// The person's Klipit plan. STREAM_MEMBER_TIER (starter, pro or elite), when set, covers HSW365 Stream members with no plan of their own.
async function planFor(req) {
  const sub = await getSubscriberByEmail(req.email);
  if (sub) return sub;
  const st = process.env.STREAM_MEMBER_TIER;
  if (req.via === "stream" && st && getTier(st)) return { email: req.email, tier: st, status: "active", stream_member: true };
  return null;
}

app.get("/api/me", requireAuth, async (req, res) => {
  try {
    const sub = await planFor(req);
    const jobs = await listJobs(req.email);
    const t = sub && getTier(sub.tier);
    const last = await latestOrder(req.email).catch(() => null);
    res.json({
      email: req.email,
      plan: sub ? { ...(({ priceEnv, ...x }) => x)(t), status: sub.status, renews: sub.current_period_end, owner: !sub.stream_member && isComp(sub), manual: !sub.stream_member && isP2P(sub), stream_member: !!sub.stream_member } : null,
      order: last && last.status === "pending" ? { code: last.code, tier: last.tier, method: last.method, amount: last.amount_cents / 100, status: last.status, pay: last.method === "cashapp" ? { to: PAY.cashtag, url: `https://cash.app/${PAY.cashtag}/${(last.amount_cents / 100).toFixed(last.amount_cents % 100 ? 2 : 0)}` } : last.method === "store" ? { to: "hsw365.net", url: storeUrl(last.tier, req.email, last.code) } : { to: PAY.zelle, payee: PAY.payee } } : null,
      jobs: jobs.map((j) => ({ ...j, position: queuePos(j.id) })),
    });
  } catch (e) {
    console.error("[me]", e.message);
    res.status(500).json({ error: "Could not load your account." });
  }
});

// ---- owner: Cash App / Zelle orders ----
const requireOwner = (req, res, next) => (OWNER_EMAILS.includes(req.email) ? next() : res.status(403).json({ error: "Owner only." }));

app.get("/api/owner/orders", requireAuth, requireOwner, async (_req, res) => {
  try { res.json({ orders: await listOrders() }); }
  catch (e) { console.error("[owner orders]", e.message); res.status(500).json({ error: "Could not load orders." }); }
});

app.post("/api/owner/orders/:id/:action", requireAuth, requireOwner, async (req, res) => {
  try {
    const action = req.params.action;
    if (action !== "approve" && action !== "reject") return res.status(400).json({ error: "Unknown action." });
    const o = await reviewOrder(req.params.id, action === "approve" ? "approved" : "rejected", req.email);
    if (!o) return res.status(409).json({ error: "That order was already handled." });
    if (action === "approve") await activateP2P(o.email, o.tier);
    res.json({ ok: true, order: o });
  } catch (e) {
    console.error("[owner review]", e.message);
    res.status(500).json({ error: "Could not update that order." });
  }
});

app.post("/api/portal", requireAuth, async (req, res) => {
  try {
    const sub = await getSubscriberByEmail(req.email);
    if (!sub) return res.status(404).json({ error: "No active plan on this email." });
    if (isComp(sub)) return res.status(400).json({ error: "This is an HSW365 owner account. There is no billing on it." });
    res.json({ url: await billingPortal(sub.stripe_customer_id) });
  } catch (e) {
    console.error("[portal]", e.message);
    res.status(500).json({ error: "Billing page is unavailable right now. Visit hsw365.net." });
  }
});

// ---- clipping ----

app.post("/api/clip", requireAuth, async (req, res) => {
  try {
    const link = normalizeSource(req.body?.sourceUrl);
    if (!link.ok) return res.status(400).json({ error: link.error });
    const sourceUrl = link.url;
    const fromStream = req.via === "stream" || req.body?.from === "stream";
    if ((needsRights(link.platform) || fromStream) && req.body?.rightsConfirmed !== true)
      return res.status(400).json({ error: "Confirm that you own this stream or have permission to clip it." });
    const sub = await planFor(req);
    if (!sub) return res.status(402).json({ error: "Your plan is not active. Pick a plan to keep clipping." });
    const tier = getTier(sub.tier);
    if (queue.some((q) => q.email === req.email) || running?.email === req.email)
      return res.status(409).json({ error: "You already have a stream being clipped. It will show below when it is done." });
    const job = await createJob({ email: req.email, tier: sub.tier, sourceUrl });
    // Clips of anything but YouTube/Twitch, and anything clipped from HSW365 Stream, stay in the library: never auto-posted.
    queue.push({ id: job.id, email: req.email, sourceUrl, tier, hold: needsRights(link.platform) || fromStream });
    pump();
    res.json({ jobId: job.id, platform: link.platform, position: queuePos(job.id) });
  } catch (e) {
    console.error("[clip]", e.message);
    res.status(500).json({ error: "Could not start that job. Try again." });
  }
});

app.get("/api/job/:id", requireAuth, async (req, res) => {
  try {
    const job = await getJob(req.params.id);
    if (!job || job.email !== req.email) return res.status(404).json({ error: "Not found." });
    res.json({ ...job, position: queuePos(job.id) });
  } catch {
    res.status(404).json({ error: "Not found." });
  }
});

// ---- video file uploads: for streams Klipit can't open by link (YouTube often blocks servers) ----
// The browser sends the file in chunks straight to this server's disk, then Klipit clips it like any link.
const UPLOAD_DIR = path.join(existsSync("/data") ? "/data" : os.tmpdir(), "uploads");
const UPLOAD_MAX = 15 * 1024 ** 3; // 15 GB (the disk also holds clip work)
const uploads = new Map(); // id -> { email, dir, file, name, size, received, at }
const safeName = (s) => String(s || "stream").replace(/\.[a-z0-9]{2,4}$/i, "").replace(/[^\w .-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "stream";
const busyClipping = (email) => queue.some((q) => q.email === email) || running?.email === email;

async function sweepUploads() {
  const cutoff = Date.now() - 24 * 3600e3;
  for (const [id, u] of uploads) if (u.at < cutoff) { uploads.delete(id); await fs.rm(u.dir, { recursive: true, force: true }).catch(() => {}); }
  // folders left over from a restart (no job and no upload holds them)
  const held = new Set([...uploads.values()].map((u) => u.dir).concat(queue.map((q) => q.uploadDir), running?.uploadDir).filter(Boolean));
  for (const d of await fs.readdir(UPLOAD_DIR).catch(() => [])) {
    const full = path.join(UPLOAD_DIR, d);
    if (!held.has(full)) await fs.rm(full, { recursive: true, force: true }).catch(() => {});
  }
}

app.post("/api/upload/start", requireAuth, async (req, res) => {
  try {
    const size = Number(req.body?.size);
    if (!Number.isSafeInteger(size) || size < 1024 * 1024) return res.status(400).json({ error: "Pick the stream's video file (MP4 or MOV)." });
    if (size > UPLOAD_MAX) return res.status(400).json({ error: "That file is over 15 GB. Trim the stream or export it at 720p and try again." });
    const sub = await planFor(req);
    if (!sub) return res.status(402).json({ error: "Your plan is not active. Pick a plan to keep clipping." });
    if (busyClipping(req.email)) return res.status(409).json({ error: "You already have a stream being clipped. Upload this one when it is done." });
    for (const [oid, u] of uploads) if (u.email === req.email) { uploads.delete(oid); await fs.rm(u.dir, { recursive: true, force: true }).catch(() => {}); }
    const id = crypto.randomUUID();
    const dir = path.join(UPLOAD_DIR, id);
    await fs.mkdir(dir, { recursive: true });
    const name = safeName(req.body?.name);
    const file = path.join(dir, `${name}.mp4`);
    await fs.writeFile(file, "");
    uploads.set(id, { email: req.email, dir, file, name, size, received: 0, at: Date.now() });
    res.json({ id, chunk: 16 * 1024 * 1024 });
  } catch (e) {
    console.error("[upload start]", e.message);
    res.status(500).json({ error: "Could not start the upload. Try again." });
  }
});

app.put("/api/upload/:id", requireAuth, express.raw({ type: "application/octet-stream", limit: "40mb" }), async (req, res) => {
  const u = uploads.get(req.params.id);
  if (!u || u.email !== req.email) return res.status(404).json({ error: "That upload ended. Pick the file again." });
  const offset = Number(req.query.offset);
  if (offset !== u.received) return res.status(409).json({ received: u.received });
  const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!buf.length || u.received + buf.length > u.size) return res.status(400).json({ error: "Upload got out of step. Pick the file again." });
  try {
    await fs.appendFile(u.file, buf);
    u.received += buf.length; u.at = Date.now();
    res.json({ received: u.received });
  } catch (e) {
    console.error("[upload chunk]", e.message);
    res.status(500).json({ error: "The server could not save that part. Try again." });
  }
});

app.post("/api/upload/:id/finish", requireAuth, async (req, res) => {
  const u = uploads.get(req.params.id);
  if (!u || u.email !== req.email) return res.status(404).json({ error: "That upload ended. Pick the file again." });
  if (u.received !== u.size) return res.status(409).json({ received: u.received });
  try {
    const sub = await planFor(req);
    if (!sub) return res.status(402).json({ error: "Your plan is not active. Pick a plan to keep clipping." });
    if (busyClipping(req.email)) return res.status(409).json({ error: "You already have a stream being clipped. Upload this one when it is done." });
    uploads.delete(req.params.id);
    const job = await createJob({ email: req.email, tier: sub.tier, sourceUrl: `upload:${u.name}` });
    queue.push({ id: job.id, email: req.email, sourceUrl: "file://" + encodeURI(u.file), uploadDir: u.dir, tier: getTier(sub.tier), hold: req.via === "stream" || undefined });
    pump();
    res.json({ jobId: job.id, position: queuePos(job.id) });
  } catch (e) {
    console.error("[upload finish]", e.message);
    res.status(500).json({ error: "Could not start clipping that file. Try again." });
  }
});

// ---- YouTube channel: users opt in per clip; the HSW365 PC uploads the queue ----

app.post("/api/yt/submit", requireAuth, async (req, res) => {
  try {
    const { jobId, index, consent } = req.body || {};
    if (consent !== true) return res.status(400).json({ error: "Please agree to post this clip." });
    const job = await getJob(String(jobId || ""));
    if (!job || job.email !== req.email) return res.status(404).json({ error: "Not found." });
    const i = Number(index);
    if (!Number.isInteger(i) || !job.clips?.[i]) return res.status(404).json({ error: "Clip not found." });
    if (job.clips[i].yt) return res.json({ yt: job.clips[i].yt });
    await setClipYt(job.id, i, { yt: "queued", yt_at: new Date().toISOString(), pub: "queued", only: ["youtube"] });
    res.json({ yt: "queued" });
  } catch (e) {
    console.error("[yt submit]", e.message);
    res.status(500).json({ error: "Could not submit that clip. Try again." });
  }
});

// Owner posts from their own phone or PC: hand back the title + description for a clip...
async function ownerClip(req, res) {
  if (!OWNER_EMAILS.includes(String(req.email).toLowerCase())) { res.status(403).json({ error: "Owner only." }); return null; }
  const job = await getJob(String(req.body?.jobId || ""));
  const i = Number(req.body?.index);
  if (!job || job.email !== req.email || !Number.isInteger(i) || !job.clips?.[i]) { res.status(404).json({ error: "Clip not found." }); return null; }
  return { job, i };
}

app.post("/api/yt/copy", requireAuth, async (req, res) => {
  try {
    const c = await ownerClip(req, res); if (!c) return;
    const { title, description } = await makeCopy(c.job.clips[c.i], c.job);
    res.json({ title, description });
  } catch (e) { console.error("[yt copy]", e.message); res.status(500).json({ error: "Could not prepare that clip. Try again." }); }
});

// ...and take it out of the upload queues once shared, so it never posts twice.
app.post("/api/yt/shared", requireAuth, async (req, res) => {
  try {
    const c = await ownerClip(req, res); if (!c) return;
    if (c.job.clips[c.i].yt !== "posted") await setClipYt(c.job.id, c.i, { yt: "shared", pub: "shared", yt_at: new Date().toISOString() });
    res.json({ ok: true });
  } catch (e) { console.error("[yt shared]", e.message); res.status(500).json({ error: "Could not update that clip." }); }
});

const ytKey = (req, res, next) =>
  process.env.YT_QUEUE_KEY && safeEqual(String(req.headers["x-queue-key"] || ""), process.env.YT_QUEUE_KEY) ? next() : res.status(401).json({ error: "No." });

app.get("/api/yt/queue", ytKey, async (_req, res) => {
  try { res.json(await listYtQueue()); } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/yt/done", ytKey, async (req, res) => {
  try {
    const { jobId, index, videoUrl } = req.body || {};
    const r = await setClipYt(String(jobId), Number(index), { yt: "posted", yt_url: String(videoUrl || "").slice(0, 200) });
    res.json({ ok: Boolean(r) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// One job at a time keeps the box stable; everyone else waits in line and sees their place.
const queue = [];
let running = null;
const queuePos = (id) => (running?.id === id ? 0 : queue.findIndex((q) => q.id === id) + 1 || null);

async function pump() {
  if (running || !queue.length) return;
  running = queue.shift();
  const { id, sourceUrl, tier, retry } = running;
  try {
    await updateJob(id, { status: "processing", progress: retry ? RETRY_MARK : "Starting" });
    const results = [];
    const { work, title } = await clipStream(sourceUrl, tier,
      (msg) => updateJob(id, retry ? { status: "processing" } : { progress: msg }).catch(() => {}),
      async (c, i) => {
        // each clip goes live in the library as soon as it is cut
        const url = await uploadClip(c.file, `${id}/${String(i + 1).padStart(2, "0")}-${slug(c.title)}.mp4`);
        results.push({ title: c.title, caption: c.caption, start: c.start, end: c.end, url, ...(running.streamer ? { streamer: running.streamer, creditUrl: running.creditUrl } : {}) });
        await fs.rm(c.file, { force: true }).catch(() => {});
        await updateJob(id, { clips: results }).catch(() => {});
      });
    await fs.rm(work, { recursive: true, force: true }).catch(() => {});
    await updateJob(id, { status: "done", progress: `${results.length} clips ready`, clips: results, source_title: title?.slice(0, 200) });
    // HSW365 owner jobs post themselves to every connected platform (YouTube, FB, IG, X, Reddit).
    // Auto-watch jobs (running.hold) stay in the library until the owner posts them.
    if (running.daily) {
      const n = await queueForYouTube(id, running.streamer, running.creditUrl).catch((e) => (console.error("[daily queue]", e.message), 0));
      console.log("[daily] queued", n, "clips for YouTube from", id);
    } else if (!running.hold && OWNER_EMAILS.includes(String(running.email).toLowerCase())) {
      const n = await queueJobForPublish(id).catch((e) => (console.error("[autopost queue]", e.message), 0));
      console.log("[autopost] queued", n, "clips from", id);
    }
  } catch (e) {
    console.error("[job]", id, e.message);
    const msg = e instanceof ClipError ? e.message : "Something went wrong while clipping. Paste the link again, and if it keeps failing visit hsw365.net.";
    await updateJob(id, { status: "failed", error: msg }).catch(() => {});
  } finally {
    if (running?.uploadDir) await fs.rm(running.uploadDir, { recursive: true, force: true }).catch(() => {});
    running = null;
    setImmediate(pump);
  }
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "clip";

// Owner self-test (x-queue-key or SELFTEST_KEY): runs one link through the clipper without saving anything, to check a platform works.
const selftests = new Map();
const testKey = (req, res, next) => {
  const k = String(req.headers["x-queue-key"] || "");
  return [process.env.YT_QUEUE_KEY, process.env.SELFTEST_KEY].some((v) => v && safeEqual(k, v)) ? next() : res.status(401).json({ error: "No." });
};
app.post("/api/selftest", testKey, (req, res) => {
  const link = normalizeSource(req.body?.url);
  if (!link.ok) return res.status(400).json({ error: link.error });
  if (running || [...selftests.values()].some((t) => !t.done)) return res.status(409).json({ error: "Busy. Try again in a minute." });
  const id = crypto.randomUUID().slice(0, 8);
  const t = { id, url: link.url, platform: link.platform, steps: [], done: false, at: Date.now() };
  selftests.set(id, t);
  const tier = { ...getTier("starter"), clipsPerStream: 1, maxMinutes: Math.min(10, Number(req.body?.minutes) || 6) };
  clipStream(link.url, tier, (m) => t.steps.push(m), async (c) => {
    const d = await import("node:child_process").then(({ execFileSync }) => execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration,size", "-of", "csv=p=0", c.file]).toString().trim());
    t.clip = { title: c.title, start: c.start, end: c.end, probe: d };
  }).then(async ({ work, title }) => { t.title = title; t.ok = true; await fs.rm(work, { recursive: true, force: true }).catch(() => {}); })
    .catch((e) => { t.ok = false; t.error = e instanceof ClipError ? e.message : String(e.message).slice(0, 300); })
    .finally(() => { t.done = true; t.secs = Math.round((Date.now() - t.at) / 1000); });
  res.json({ id });
});
app.get("/api/selftest/:id", testKey, (req, res) => res.json(selftests.get(req.params.id) || { error: "No such test." }));

app.use("/yt", (req, res, next) => { res.setHeader("Access-Control-Allow-Origin", "*"); next(); });
app.use(express.static(path.join(__dirname, "..", "public"), { extensions: ["html"], maxAge: "1h", setHeaders: (res, p) => { if (/\.(html|js|css)$/.test(p)) res.setHeader("Cache-Control", "no-cache"); } }));
app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "..", "public", "index.html"), { cacheControl: false, headers: { "Cache-Control": "no-cache" } }));

app.get("/api/owner/kick", requireAuth, requireOwner, (_req, res) => res.json(kickState()));

app.post("/api/autopost/run", ytKey, async (_req, res) => { await autopostTick(); res.json(autopostState()); });
app.post("/api/prune/run", ytKey, async (_req, res) => res.json(await pruneTick([running?.id, ...queue.map((q) => q.id)].filter(Boolean))));
app.post("/api/daily/run", ytKey, async (_req, res) => res.json(await dailyTick(enqueueWatch, true)));
app.post("/api/watch/run", ytKey, async (_req, res) => res.json(await watchTick(enqueueWatch)));

// Auto-watch hands new broadcasts to the same one-at-a-time queue as pasted links.
// jobKey: the name a job is saved under when it differs from the link (one day of a 24/7 broadcast).
// scan: { from, minutes } clips only that part of a long broadcast.
async function enqueueWatch({ email, tier, sourceUrl, hold, daily, streamer, creditUrl, mediaFile, uploadDir, jobKey, scan }) {
  const key = jobKey || sourceUrl;
  const same = queue.find((q) => (q.key || q.sourceUrl) === key) || ((running?.key || running?.sourceUrl) === key ? running : null);
  if (same) { if (daily) Object.assign(same, { daily: true, hold: false, streamer, creditUrl }); return; }
  const job = await createJob({ email, tier, sourceUrl: key });
  const t = scan ? { ...getTier(tier), scanFrom: scan.from, maxMinutes: scan.minutes } : getTier(tier);
  queue.push({ id: job.id, key, email, sourceUrl: mediaFile ? "file://" + encodeURI(mediaFile) : sourceUrl, uploadDir, tier: t, hold, daily, streamer, creditUrl });
  pump();
}

app.listen(PORT, async () => {
  console.log(`Klipit live on :${PORT}`);
  startAutopost();
  startWatch(enqueueWatch);
  startDaily(enqueueWatch);
  startPrune(() => [running?.id, ...queue.map((q) => q.id)].filter(Boolean));
  startKick(enqueueWatch, () => !running && !queue.length);
  const again = await failStuckJobs().catch((e) => (console.error("[boot]", e.message), []));
  for (const j of again) if (getTier(j.tier) && !/#day=/.test(j.source_url)) queue.push({ id: j.id, email: j.email, sourceUrl: j.source_url, tier: getTier(j.tier), retry: true, hold: OWNER_EMAILS.includes(j.email) });
  pump();
  await fs.mkdir(UPLOAD_DIR, { recursive: true }).catch(() => {});
  sweepUploads().catch(() => {});
  setInterval(() => sweepUploads().catch(() => {}), 3600e3).unref?.();
});
