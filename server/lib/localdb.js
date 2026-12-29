// Klipit's own storage on the server disk. Used whenever the hosted database can't be reached,
// so clipping keeps working: jobs live in one JSON file, clip videos are served from /clips.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

const ROOT = fs.existsSync("/data") ? "/data" : os.tmpdir();
export const CLIP_DIR = path.join(ROOT, "clips");
const FILE = path.join(ROOT, "klipit-local.json");
const BASE = () => String(process.env.APP_URL || "https://klipit.onrender.com").replace(/\/$/, "");

let db = null;
function load() {
  if (db) return db;
  try { db = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { db = {}; }
  db.jobs ||= [];
  return db;
}
let timer = null;
function save() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    const tmp = FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, FILE);
  }, 200);
}
const now = () => new Date().toISOString();
const copy = (o) => (o ? JSON.parse(JSON.stringify(o)) : o);

export async function createJob({ email, tier, sourceUrl }) {
  const j = { id: crypto.randomUUID(), email: email?.toLowerCase(), tier, source_url: sourceUrl, status: "queued", progress: null, error: null, clips: [], source_title: null, created_at: now(), updated_at: now() };
  load().jobs.push(j); save();
  return copy(j);
}
export async function findJobBySource(email, sourceUrl) {
  const j = load().jobs.find((x) => x.email === email.toLowerCase() && x.source_url === sourceUrl);
  return j ? { id: j.id, status: j.status } : null;
}
export async function updateJob(id, patch) {
  const j = load().jobs.find((x) => x.id === id);
  if (!j) throw new Error("job not found");
  Object.assign(j, copy(patch), { updated_at: now() }); save();
  return copy(j);
}
export async function getJob(id) { return copy(load().jobs.find((x) => x.id === id) || null); }
export async function listJobs(email, limit = 25) {
  return copy(load().jobs.filter((x) => x.email === email.toLowerCase()).sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, limit));
}
export async function failStuckJobs() {
  for (const j of load().jobs) {
    if (j.status !== "queued" && j.status !== "processing") continue;
    const n = (j.clips || []).length;
    Object.assign(j, n ? { status: "done", progress: `Stopped early after ${n} clips`, error: null } : { status: "failed", error: "Server restarted while this was running. Paste the link again." }, { updated_at: now() });
  }
  save();
  return [];
}
const withClips = (pred, limit) => copy(load().jobs.filter((j) => (j.clips || []).some(pred)).sort((a, b) => a.created_at.localeCompare(b.created_at)).slice(0, limit));
export async function listYtQueue() {
  const out = [];
  for (const j of withClips((c) => c.yt === "queued", 25))
    j.clips.forEach((c, i) => { if (c.yt === "queued") out.push({ jobId: j.id, index: i, email: j.email, sourceTitle: j.source_title, sourceUrl: j.source_url, title: c.title, caption: c.caption, url: c.url }); });
  return out;
}
export async function listPubQueue() { return withClips((c) => c.pub === "queued", 10); }
export async function listRecentJobsWithClips(sinceIso) { return copy(load().jobs.filter((j) => j.updated_at >= sinceIso && (j.clips || []).length)); }

export async function saveClip(localPath, destName) {
  const safe = destName.split("/").map((p) => p.replace(/[^\w.-]+/g, "-")).join("/");
  const to = path.join(CLIP_DIR, safe);
  await fsp.mkdir(path.dirname(to), { recursive: true });
  await fsp.copyFile(localPath, to);
  return `${BASE()}/clips/${safe}`;
}

// Hourly: clips already on YouTube go, clips over 2 days old go (newest KEEP_CLIPS stay), empty old jobs go.
export async function prune(activeIds = []) {
  const keep = Math.max(0, Number(process.env.KEEP_CLIPS ?? 3));
  const cutoff = Date.now() - 2 * 864e5;
  const all = load().jobs.flatMap((j) => (j.clips || []).map((c) => ({ j, c }))).sort((a, b) => b.j.created_at.localeCompare(a.j.created_at));
  const newest = new Set(all.slice(0, keep).map((x) => x.c.url));
  let deleted = 0;
  for (const j of load().jobs) {
    if (activeIds.includes(j.id)) continue;
    const stay = [];
    for (const c of j.clips || []) {
      const posted = c.yt === "posted" || c.pub === "posted";
      const waiting = c.pub === "queued" || c.yt === "queued";
      if (!posted && (waiting || newest.has(c.url) || Date.parse(j.created_at) > cutoff)) { stay.push(c); continue; }
      const f = c.url?.startsWith(BASE() + "/clips/") ? path.join(CLIP_DIR, c.url.slice((BASE() + "/clips/").length)) : null;
      if (f) await fsp.rm(f, { force: true }).catch(() => {});
      deleted++;
    }
    j.clips = stay;
  }
  const before = load().jobs.length;
  db.jobs = db.jobs.filter((j) => activeIds.includes(j.id) || j.clips?.length || Date.parse(j.created_at) > cutoff);
  save();
  return { deleted, jobsGone: before - db.jobs.length };
}
