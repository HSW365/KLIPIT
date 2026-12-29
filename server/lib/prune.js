// Keeps Klipit's clip storage small. Every hour:
//  1. clips already on YouTube are deleted from Klipit (file + library entry);
//  2. clips older than 2 days are deleted, except the newest KEEP_CLIPS (default 3) and clips
//     still waiting to post to YouTube from the daily picker;
//  3. clip files no job points to anymore are deleted;
//  4. old finished jobs left with no clips are removed, so the library stays clean.
// PRUNE=off stops it.
import { supaClient, usingLocal } from "./supabase.js";
import { prune as localPrune } from "./localdb.js";

const BUCKET = "klipit-clips";
const keep = () => (Number(process.env.KEEP_CLIPS) >= 0 && process.env.KEEP_CLIPS !== "" ? Number(process.env.KEEP_CLIPS) : 3);
const pathOf = (url) => decodeURIComponent(String(url || "").split(`/${BUCKET}/`)[1] || "").split("?")[0];
const waiting = (c) => c.pub === "queued" && c.streamer; // daily clip not on YouTube yet
const onYouTube = (c) => c.yt === "posted" || c.pub === "posted" || c.posts?.youtube?.status === "posted";
let last = { at: null, note: "not run yet" };
export const pruneState = () => ({ ...last, keep: keep() });

async function removeFiles(db, paths) {
  for (let i = 0; i < paths.length; i += 100) {
    const { error } = await db.storage.from(BUCKET).remove(paths.slice(i, i + 100));
    if (error) throw error;
  }
}

export async function pruneTick(busyJobIds = []) {
  if (process.env.PRUNE === "off") return pruneState();
  if (await usingLocal()) {
    const r = await localPrune(busyJobIds);
    last = { at: new Date().toISOString(), note: `disk storage: deleted ${r.deleted} clips, ${r.jobsGone} empty jobs` };
    return pruneState();
  }
  const db = supaClient();
  const { data: jobs, error } = await db.from("klipit_jobs").select("id,status,clips,created_at").order("created_at", { ascending: false });
  if (error) throw error;
  const busy = new Set(busyJobIds);
  const dead = [];
  let kept = 0, deleted = 0, rowsGone = 0;
  for (const j of jobs) {
    if (busy.has(j.id) || ["queued", "processing"].includes(j.status)) { kept += (j.clips || []).length; continue; }
    const stay = [];
    // newest clips first inside a job so the newest of all are the ones kept
    const clips = [...(j.clips || [])].reverse();
    const fresh = Date.parse(j.created_at) > Date.now() - 2 * 864e5;
    for (const c of clips) {
      const keepIt = !onYouTube(c) && (waiting(c) || fresh || kept < keep());
      if (keepIt) { stay.unshift(c); kept++; } else { const p = pathOf(c.url); if (p) dead.push(p); deleted++; }
    }
    if (stay.length !== (j.clips || []).length) {
      const { error: e } = await db.from("klipit_jobs").update({ clips: stay, updated_at: new Date().toISOString() }).eq("id", j.id);
      if (e) throw e;
    }
    j.clips = stay;
  }
  if (dead.length) await removeFiles(db, dead);

  // files no job points to (left by failed or deleted jobs), older than a day
  const live = new Set(jobs.flatMap((j) => (j.clips || []).map((c) => pathOf(c.url))).filter(Boolean));
  const dayAgo = Date.now() - 864e5;
  const orphans = [];
  const { data: dirs } = await db.storage.from(BUCKET).list("", { limit: 1000 });
  for (const d of dirs || []) {
    if (d.id) { if (!live.has(d.name) && Date.parse(d.created_at) < dayAgo) orphans.push(d.name); continue; }
    const { data: files } = await db.storage.from(BUCKET).list(d.name, { limit: 1000 });
    for (const f of files || []) {
      const p = `${d.name}/${f.name}`;
      if (!live.has(p) && Date.parse(f.created_at) < dayAgo) orphans.push(p);
    }
  }
  if (orphans.length) await removeFiles(db, orphans);

  // finished jobs with nothing left, except the 5 newest so recent results still show
  const empty = jobs.filter((j) => !busy.has(j.id) && ["done", "failed"].includes(j.status) && !(j.clips || []).length).slice(5).map((j) => j.id);
  for (let i = 0; i < empty.length; i += 100) {
    const { error: e } = await db.from("klipit_jobs").delete().in("id", empty.slice(i, i + 100));
    if (e) throw e;
    rowsGone += empty.slice(i, i + 100).length;
  }
  last = { at: new Date().toISOString(), note: `deleted ${deleted} clips, ${orphans.length} leftover files, ${rowsGone} empty jobs; ${kept} clips kept` };
  console.log("[prune]", last.note);
  return pruneState();
}

export function startPrune(busyIds) {
  const run = () => pruneTick(busyIds()).catch((e) => { last = { at: new Date().toISOString(), note: "error: " + e.message }; console.error("[prune]", e.message); });
  setInterval(run, 60 * 60e3).unref?.();
  setTimeout(run, 2 * 60e3).unref?.();
}
