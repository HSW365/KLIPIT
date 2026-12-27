// Daily YouTube clipper: once a day (7 days a week) Klipit picks the most-viewed new
// broadcast from DAILY_CHANNELS, clips it, and queues the clips for the YouTube channel
// in YT_ACCOUNT. The autoposter then uploads them spaced through the day.
//
// DAILY_CHANNELS  comma list of Twitch channel links whose clips may be posted
//                 (default: his own twitch.tv/hoodstar365). Only list streamers who allow it.
// DAILY_PICKS     broadcasts clipped per day (default 1)
// DAILY_HOUR      hour (America/New_York) the daily pick runs (default 6)
// DAILY=off       stops it
import { findJobBySource, getJob, getSubscriberByEmail, setClipYt, OWNER_EMAILS } from "./supabase.js";
import { normalizeSource } from "../../public/links.js";

const TZ = "America/New_York";
const channels = () =>
  String(process.env.DAILY_CHANNELS || "https://www.twitch.tv/hoodstar365")
    .split(",").map((s) => normalizeSource(s.trim())).filter((l) => l.ok && l.platform === "twitch")
    .map((l) => l.url.replace(/^https:\/\/www\.twitch\.tv\//, "")).filter((n) => /^[a-z0-9_]{3,25}$/.test(n));
const picks = () => Math.max(1, Math.min(5, Number(process.env.DAILY_PICKS) || 1));
const hour = () => (Number.isInteger(Number(process.env.DAILY_HOUR)) ? Number(process.env.DAILY_HOUR) : 6);
const email = () => String(process.env.WATCH_EMAIL || OWNER_EMAILS[0]).toLowerCase();
const etDate = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: TZ });
const etHour = (d = new Date()) => Number(d.toLocaleString("en-US", { timeZone: TZ, hour: "numeric", hourCycle: "h23" }));

let busy = false;
let lastDay = null;
let state = { at: null, day: null, picked: [], notes: {} };
export const dailyState = () => ({ ...state, channels: channels(), picks: picks(), hour_et: hour(), youtube_account: process.env.YT_ACCOUNT || null, on: process.env.DAILY !== "off" });

// Finished broadcasts from the last 48 hours, with their Twitch view counts.
async function recentVods(login) {
  const r = await fetch("https://gql.twitch.tv/gql", {
    method: "POST",
    headers: { "Client-ID": "kimne78kx3ncx6brgo4mv6wki5h1ko", "Content-Type": "application/json" },
    body: JSON.stringify({ query: `query{user(login:${JSON.stringify(login)}){displayName videos(first:10,type:ARCHIVE,sort:TIME){edges{node{id status viewCount createdAt title lengthSeconds}}}}}` }),
    signal: AbortSignal.timeout(20e3),
  });
  const j = await r.json();
  const u = j?.data?.user;
  if (!u) throw new Error(j?.data ? "no such Twitch channel" : "Twitch did not answer");
  const since = Date.now() - 48 * 3600e3;
  return (u.videos?.edges || []).map((e) => e.node)
    .filter((n) => n.status !== "RECORDING" && Date.parse(n.createdAt) >= since && n.lengthSeconds >= 10 * 60)
    .map((n) => ({ url: `https://www.twitch.tv/videos/${n.id}`, views: n.viewCount || 0, title: n.title, streamer: u.displayName || login }));
}

// Put every clip of a finished job in the YouTube queue, with the streamer for the credit line.
export async function queueForYouTube(jobId, streamer) {
  const job = await getJob(jobId);
  let n = 0;
  for (let i = 0; i < (job?.clips || []).length; i++) {
    const c = job.clips[i];
    if (c.pub || c.yt) continue; // already queued, posted or shared
    await setClipYt(jobId, i, { pub: "queued", only: ["youtube"], streamer });
    n++;
  }
  return n;
}

export async function dailyTick(enqueue, force = false) {
  if (busy || process.env.DAILY === "off") return dailyState();
  const today = etDate();
  if (!force && (lastDay === today || etHour() < hour())) return dailyState();
  busy = true;
  const notes = {};
  try {
    const who = email();
    const sub = await getSubscriberByEmail(who);
    if (!sub) { state = { at: new Date().toISOString(), day: today, picked: [], notes: { _: `no active Klipit plan for ${who}` } }; return dailyState(); }
    const all = [];
    for (const ch of channels()) {
      try {
        const v = await recentVods(ch);
        notes[ch] = v.length ? `${v.length} new broadcast(s)` : "no new broadcast in the last 48 hours";
        all.push(...v);
      } catch (e) { notes[ch] = e.message; }
    }
    all.sort((a, b) => b.views - a.views);
    const picked = [];
    for (const v of all) {
      if (picked.length >= picks()) break;
      const old = await findJobBySource(who, v.url);
      if (old?.status === "done") {
        const n = await queueForYouTube(old.id, v.streamer);
        if (n) { picked.push({ ...v, queued: n }); }
        continue;
      }
      if (old) continue; // still clipping or failed earlier
      await enqueue({ email: who, tier: sub.tier, sourceUrl: v.url, daily: true, streamer: v.streamer });
      picked.push({ ...v, queued: "clipping" });
    }
    lastDay = today;
    state = { at: new Date().toISOString(), day: today, picked, notes };
    console.log("[daily]", today, JSON.stringify(picked));
  } catch (e) {
    console.error("[daily]", e.message);
    state = { at: new Date().toISOString(), day: today, picked: [], notes: { ...notes, _: "error: " + e.message } };
  } finally {
    busy = false;
  }
  return dailyState();
}

export function startDaily(enqueue) {
  setInterval(() => dailyTick(enqueue).catch(() => {}), 15 * 60e3).unref?.();
  setTimeout(() => dailyTick(enqueue).catch(() => {}), 90e3).unref?.();
}
