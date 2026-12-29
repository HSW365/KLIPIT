import { createClient } from "@supabase/supabase-js";
import * as local from "./localdb.js";

// When the hosted database can't be reached, Klipit keeps running on its own disk storage (localdb.js).
// KLIPIT_DB=local forces disk storage, KLIPIT_DB=hosted forces the database.
let localOn = false, checkedAt = 0, checking = null;
export async function usingLocal() {
  if (process.env.KLIPIT_DB === "local") return true;
  if (process.env.KLIPIT_DB === "hosted") return false;
  if (checking) return checking; // calls that arrive during a check wait for its answer
  if (Date.now() - checkedAt < 120e3) return localOn;
  checking = checkDb().finally(() => { checking = null; checkedAt = Date.now(); });
  return checking;
}
async function checkDb() {
  const was = localOn;
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) localOn = true;
  else {
    try {
      const r = await fetch(`${url}/rest/v1/klipit_jobs?select=id&limit=1`, { headers: { apikey: key, Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(6000) });
      localOn = !r.ok;
    } catch { localOn = true; }
  }
  if (was !== localOn) console.log(localOn ? "[db] hosted database unreachable: using Klipit's own disk storage" : "[db] hosted database back");
  return localOn;
}

// Lazy singleton — never throw at import so the app still boots (and serves the
// landing page) when env vars aren't set yet. Only DB-backed calls error.
let _supa = null;
export function supaClient() {
  if (_supa) return _supa;
  const url = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    throw new Error("Supabase not configured: set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY");
  }
  _supa = createClient(url, serviceKey, { auth: { persistSession: false } });
  return _supa;
}

// --- users / subscriptions ---

export async function upsertSubscriber({ email, stripeCustomerId, tier, status, currentPeriodEnd }) {
  if (await usingLocal()) throw new Error("Plans and orders are unavailable right now.");
  const { data, error } = await supaClient()
    .from("klipit_subscribers")
    .upsert(
      {
        email: email?.toLowerCase(),
        stripe_customer_id: stripeCustomerId,
        tier,
        status,
        current_period_end: currentPeriodEnd,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "stripe_customer_id" }
    )
    .select()
    .single();
  if (error) throw error;
  return data;
}

export const OWNER_EMAILS = ["hsw365media@gmail.com", "hoodstarent365@gmail.com"];

export async function getSubscriberByEmail(email) {
  // HSW365 owner emails always get Elite, free, forever (isComp() treats "comp_" as owner, no billing).
  if (OWNER_EMAILS.includes(String(email || "").toLowerCase().trim()))
    return { email: String(email).toLowerCase().trim(), tier: "elite", status: "active", stripe_customer_id: "comp_owner", current_period_end: null };
  if (await usingLocal()) return null;
  // One email can have more than one row (comp + Stripe, or several Stripe customers). Prefer the
  // best active row: real Stripe customer first, then comp, newest first.
  const { data, error } = await supaClient()
    .from("klipit_subscribers")
    .select("*")
    .eq("email", email?.toLowerCase())
    .eq("status", "active")
    .order("updated_at", { ascending: false });
  if (error) throw error;
  // Cash App / Zelle plans (p2p_) run for the month that was paid; after that they need a new payment.
  const live = (data || []).filter((r) => !r.stripe_customer_id?.startsWith("p2p_") || (r.current_period_end && new Date(r.current_period_end).getTime() > Date.now()));
  if (!live.length) return null;
  const rank = (r) => (r.stripe_customer_id?.startsWith("cus_") ? 0 : r.stripe_customer_id?.startsWith("comp_") ? 1 : 2);
  return [...live].sort((a, b) => rank(a) - rank(b))[0];
}

export const isComp = (sub) => !sub?.stripe_customer_id || sub.stripe_customer_id.startsWith("comp_");
export const isP2P = (sub) => !!sub?.stripe_customer_id?.startsWith("p2p_");

// --- Cash App / Zelle orders (klipit_orders) ---

export async function createOrder({ email, tier, method, amountCents, payerHandle, code }) {
  if (await usingLocal()) throw new Error("Plans and orders are unavailable right now.");
  const { data, error } = await supaClient()
    .from("klipit_orders")
    .insert({ email: email.toLowerCase(), tier, method, amount_cents: amountCents, payer_handle: payerHandle || null, code })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function listOrders(limit = 100) {
  if (await usingLocal()) return [];
  const { data, error } = await supaClient()
    .from("klipit_orders")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw error;
  return data || [];
}

export async function getOrder(id) {
  if (await usingLocal()) return null;
  const { data, error } = await supaClient().from("klipit_orders").select("*").eq("id", id).maybeSingle();
  if (error) throw error;
  return data;
}

// The order code is the sign-in code for a Cash App / Zelle plan.
export async function findOrderByCode(email, code) {
  if (await usingLocal()) return null;
  const { data, error } = await supaClient()
    .from("klipit_orders")
    .select("*")
    .eq("email", email.toLowerCase())
    .eq("code", String(code || "").trim().toUpperCase())
    .neq("status", "rejected")
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function latestOrder(email) {
  if (await usingLocal()) return null;
  const { data, error } = await supaClient()
    .from("klipit_orders")
    .select("id,tier,method,amount_cents,code,status,created_at")
    .eq("email", email.toLowerCase())
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
}

// Has anyone used this email yet? Ordering without being signed in only works for a new email.
export async function emailInUse(email) {
  const e = String(email).toLowerCase().trim();
  if (OWNER_EMAILS.includes(e)) return true;
  if (await usingLocal()) return (await local.listJobs(e, 1)).length > 0;
  const db = supaClient();
  const found = await Promise.all([
    db.from("klipit_subscribers").select("id").eq("email", e).limit(1),
    db.from("klipit_orders").select("id").eq("email", e).neq("status", "rejected").limit(1),
    db.from("klipit_jobs").select("id").eq("email", e).limit(1),
  ]);
  for (const r of found) if (r.error) throw r.error;
  return found.some((r) => r.data?.length);
}

export async function reviewOrder(id, status, by) {
  if (await usingLocal()) throw new Error("Plans and orders are unavailable right now.");
  const { data, error } = await supaClient()
    .from("klipit_orders")
    .update({ status, reviewed_at: new Date().toISOString(), reviewed_by: by })
    .eq("id", id)
    .eq("status", "pending")
    .select()
    .maybeSingle();
  if (error) throw error;
  return data;
}

// Turn on (or extend by 30 days) a plan paid by Cash App / Zelle.
export async function activateP2P(email, tier, days = 30) {
  if (await usingLocal()) throw new Error("Plans and orders are unavailable right now.");
  const db = supaClient();
  const id = "p2p_" + email.toLowerCase();
  const { data: cur } = await db.from("klipit_subscribers").select("current_period_end").eq("stripe_customer_id", id).maybeSingle();
  const curEnd = cur?.current_period_end ? new Date(cur.current_period_end).getTime() : 0;
  const end = new Date(Math.max(curEnd, Date.now()) + days * 864e5).toISOString();
  return upsertSubscriber({ email, stripeCustomerId: id, tier, status: "active", currentPeriodEnd: end });
}

// --- clip jobs ---

export async function createJob({ email, tier, sourceUrl }) {
  if (await usingLocal()) return local.createJob({ email, tier, sourceUrl });
  const { data, error } = await supaClient()
    .from("klipit_jobs")
    .insert({ email: email?.toLowerCase(), tier, source_url: sourceUrl, status: "queued" })
    .select()
    .single();
  if (error) throw error;
  return data;
}

// Auto-watch: has this exact VOD already been clipped for this account?
export async function findJobBySource(email, sourceUrl) {
  if (await usingLocal()) return local.findJobBySource(email, sourceUrl);
  const { data, error } = await supaClient()
    .from("klipit_jobs")
    .select("id,status")
    .eq("email", email.toLowerCase())
    .eq("source_url", sourceUrl)
    .limit(1);
  if (error) throw error;
  return data?.[0] || null;
}

export async function updateJob(id, patch) {
  if (await usingLocal()) return local.updateJob(id, patch);
  const { data, error } = await supaClient()
    .from("klipit_jobs")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", id)
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function listJobs(email, limit = 25) {
  if (await usingLocal()) return local.listJobs(email, limit);
  const { data, error } = await supaClient()
    .from("klipit_jobs")
    .select("id,source_url,source_title,status,progress,error,clips,created_at,updated_at")
    .eq("email", email.toLowerCase())
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw error;
  return data || [];
}

export const RETRY_MARK = "Starting again after a restart";
// Returns link jobs that a restart cut off before any clip was made, so the server can run them once more.
export async function failStuckJobs() {
  if (await usingLocal()) return local.failStuckJobs();
  const again = [];
  const db = supaClient();
  const { data, error } = await db.from("klipit_jobs").select("id, clips, email, tier, source_url, progress, created_at").in("status", ["queued", "processing"]);
  if (error) throw error;
  const now = new Date().toISOString();
  for (const j of data || []) {
    const n = Array.isArray(j.clips) ? j.clips.length : 0;
    const fresh = Date.now() - new Date(j.created_at).getTime() < 24 * 3600e3;
    if (!n && fresh && j.email && !j.source_url.startsWith("upload:") && !j.source_url.startsWith("kick-live:") && j.progress !== RETRY_MARK && !again.some((a) => a.source_url === j.source_url && a.email === j.email)) {
      const { error: e1 } = await db.from("klipit_jobs").update({ status: "queued", progress: RETRY_MARK, updated_at: now }).eq("id", j.id);
      if (e1) throw e1;
      again.push(j);
      continue;
    }
    // A restart should never hide clips that were already cut: keep them and mark the job done.
    const patch = n > 0
      ? { status: "done", progress: `Stopped early after ${n} clips`, error: null, updated_at: now }
      : { status: "failed", error: "Server restarted while this was running. Paste the link again.", updated_at: now };
    const { error: e2 } = await db.from("klipit_jobs").update(patch).eq("id", j.id);
    if (e2) throw e2;
  }
  return again;
}

export async function getJob(id) {
  if (await usingLocal()) return local.getJob(id);
  const { data, error } = await supaClient().from("klipit_jobs").select("*").eq("id", id).maybeSingle();
  if (error) throw error;
  return data;
}

// --- storage ---

export async function uploadClip(localPath, destName) {
  if (await usingLocal()) return local.saveClip(localPath, destName);
  const fs = await import("node:fs/promises");
  // Supabase rejects objects over the project upload cap (50MB on the free plan). Shrink oversized clips first.
  const LIMIT = 45 * 1024 * 1024;
  if ((await fs.stat(localPath)).size > LIMIT) {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const run = promisify(execFile);
    const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", localPath]);
    const dur = Math.max(1, Number(stdout) || 1);
    const kbps = Math.max(300, Math.floor(((LIMIT * 8 * 0.9) / dur - 128000) / 1000));
    const small = localPath.replace(/\.mp4$/, "") + ".small.mp4";
    await run("ffmpeg", ["-y", "-loglevel", "error", "-i", localPath, "-c:v", "libx264", "-preset", "veryfast", "-b:v", kbps + "k",
      "-maxrate", kbps + "k", "-bufsize", kbps * 2 + "k", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", small],
      { timeout: 10 * 60e3, maxBuffer: 16 << 20 });
    await fs.rename(small, localPath);
  }
  // Stream the file instead of holding it in memory (the box has 512 MB).
  const { createReadStream } = await import("node:fs");
  const size = (await fs.stat(localPath)).size;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const r = await fetch(`${process.env.SUPABASE_URL}/storage/v1/object/klipit-clips/${destName.split("/").map(encodeURIComponent).join("/")}`, {
    method: "POST", duplex: "half", body: createReadStream(localPath),
    headers: { Authorization: `Bearer ${key}`, apikey: key, "Content-Type": "video/mp4", "Content-Length": String(size), "x-upsert": "true" },
  });
  if (!r.ok) throw new Error(`clip upload ${r.status} ${(await r.text()).slice(0, 200)}`);
  const { data } = supaClient().storage.from("klipit-clips").getPublicUrl(destName);
  return data.publicUrl;
}

// --- YouTube channel submissions (opt-in; clips[i].yt = "queued" | "posted") ---

export async function setClipYt(jobId, index, patch) {
  const job = await getJob(jobId);
  if (!job || !Array.isArray(job.clips) || !job.clips[index]) return null;
  const clips = job.clips.map((c, i) => (i === index ? { ...c, ...patch } : c));
  await updateJob(jobId, { clips });
  return { job, clip: clips[index] };
}

export async function listYtQueue() {
  if (await usingLocal()) return local.listYtQueue();
  const { data, error } = await supaClient()
    .from("klipit_jobs")
    .select("id,email,source_title,source_url,clips")
    .contains("clips", [{ yt: "queued" }])
    .order("created_at", { ascending: true })
    .limit(25);
  if (error) throw error;
  const out = [];
  for (const j of data || [])
    (j.clips || []).forEach((c, i) => { if (c.yt === "queued") out.push({ jobId: j.id, index: i, email: j.email, sourceTitle: j.source_title, sourceUrl: j.source_url, title: c.title, caption: c.caption, url: c.url }); });
  return out;
}

// --- auto-publisher queue (clips[i].pub = "queued" | "posted" | "failed") ---

export async function listPubQueue() {
  if (await usingLocal()) return local.listPubQueue();
  const { data, error } = await supaClient()
    .from("klipit_jobs")
    .select("id,email,source_title,source_url,status,created_at,clips")
    .contains("clips", [{ pub: "queued" }])
    .order("created_at", { ascending: true })
    .limit(10);
  if (error) throw error;
  return data || [];
}

export async function listRecentJobsWithClips(sinceIso) {
  if (await usingLocal()) return local.listRecentJobsWithClips(sinceIso);
  const { data, error } = await supaClient()
    .from("klipit_jobs")
    .select("id,clips,updated_at")
    .gte("updated_at", sinceIso)
    .neq("clips", "[]");
  if (error) throw error;
  return data || [];
}

// Queue every clip of a finished owner job for auto-posting.
export async function queueJobForPublish(jobId) {
  const job = await getJob(jobId);
  if (!job?.clips?.length) return 0;
  const clips = job.clips.map((c) => (c.pub ? c : { ...c, pub: "queued" }));
  await updateJob(jobId, { clips });
  return clips.filter((c) => c.pub === "queued").length;
}

