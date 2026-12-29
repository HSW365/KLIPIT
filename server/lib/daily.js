// Daily YouTube clipper: once a day (7 days a week) Klipit picks the most-viewed new
// broadcast from DAILY_CHANNELS, clips it, and queues the clips for the YouTube channel
// in YT_ACCOUNT. The autoposter then uploads them spaced through the day.
//
// DAILY_CHANNELS  comma list of Twitch channel links whose clips may be posted
//                 (default: his own twitch.tv/hoodstar365). Only list streamers who allow it.
// DAILY_PICKS     broadcasts clipped per day (default 1)
// DAILY_HOUR      hour (America/New_York) the daily pick runs (default 6)
// DAILY_YT        comma list of YouTube channel ids whose finished live streams are picked
//                 (default: his own @HOODSTAR365, UCTz6a3sFfvLiAVRJzAqZRKw)
// DAILY_247       on (default): a channel that is live around the clock never "finishes", so each day
//                 its broadcast's previous 24 hours are clipped and queued too (DAILY_247=off stops it)
// DAILY=off       stops it
import { findJobBySource, getJob, getSubscriberByEmail, setClipYt, OWNER_EMAILS } from "./supabase.js";
import { normalizeSource } from "../../public/links.js";

const TZ = "America/New_York";
const channels = () =>
  String(process.env.DAILY_CHANNELS || "https://www.twitch.tv/hoodstar365")
    .split(",").map((s) => normalizeSource(s.trim())).filter((l) => l.ok && l.platform === "twitch")
    .map((l) => l.url.replace(/^https:\/\/www\.twitch\.tv\//, "")).filter((n) => /^[a-z0-9_]{3,25}$/.test(n));
const ytChannels = () => String(process.env.DAILY_YT ?? "UCTz6a3sFfvLiAVRJzAqZRKw").split(",").map((s) => s.trim()).filter((s) => /^UC[\w-]{22}$/.test(s));
const picks = () => Math.max(1, Math.min(5, Number(process.env.DAILY_PICKS) || 1));
const hour = () => (Number.isInteger(Number(process.env.DAILY_HOUR)) ? Number(process.env.DAILY_HOUR) : 6);
const email = () => String(process.env.WATCH_EMAIL || OWNER_EMAILS[0]).toLowerCase();
const etDate = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: TZ });
const etHour = (d = new Date()) => Number(d.toLocaleString("en-US", { timeZone: TZ, hour: "numeric", hourCycle: "h23" }));

let busy = false;
let lastDay = null;
let state = { at: null, day: null, picked: [], notes: {} };
export const dailyState = () => ({ ...state, channels: channels(), youtube_sources: ytChannels(), picks: picks(), hour_et: hour(), youtube_account: process.env.YT_ACCOUNT || null, on: process.env.DAILY !== "off" });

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
  const nodes = (u.videos?.edges || []).map((e) => e.node);
  const done = nodes
    .filter((n) => n.status !== "RECORDING" && Date.parse(n.createdAt) >= since && n.lengthSeconds >= 10 * 60)
    .map((n) => ({ url: `https://www.twitch.tv/videos/${n.id}`, views: n.viewCount || 0, title: n.title, streamer: u.displayName || login, creditUrl: `twitch.tv/${login}` }));
  // 24/7: the broadcast still running, once it has a few hours in it. Its previous 24 hours get clipped today.
  const live = process.env.DAILY_247 === "off" ? null : nodes.find((n) => n.status === "RECORDING" && n.lengthSeconds >= 3 * 3600);
  if (live) {
    const from = Math.max(0, live.lengthSeconds - 24 * 3600);
    done.push({ url: `https://www.twitch.tv/videos/${live.id}`, key: `https://www.twitch.tv/videos/${live.id}#day=${etDate()}`,
      scan: { from, minutes: Math.ceil((live.lengthSeconds - from) / 60) }, views: Number.MAX_SAFE_INTEGER, // always today's first pick
      title: live.title, streamer: u.displayName || login, creditUrl: `twitch.tv/${login}` });
  }
  return done;
}

// YouTube: read-only API calls with a channel login already connected in iRun (1 quota unit each).
async function ytReadToken() {
  const db = (await import("./supabase.js")).supaClient();
  const { data: set } = await db.from("irun_settings").select("key,value").in("key", ["youtube_client_id", "youtube_client_secret"]);
  const v = (k) => String(set?.find((r) => r.key === k)?.value || "").replace(/^"|"$/g, "");
  const { data: toks } = await db.from("irun_tokens").select("name,refresh_value").like("name", "ytagent:%");
  const pref = `ytagent:${String(process.env.YT_ACCOUNT || "").toLowerCase()}`;
  const tok = (toks || []).sort((a, b) => (b.name === pref) - (a.name === pref)).find((t) => t.refresh_value);
  if (!tok) throw new Error("no YouTube login connected in iRun");
  const r = await (await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: v("youtube_client_id"), client_secret: v("youtube_client_secret"), refresh_token: tok.refresh_value, grant_type: "refresh_token" }) })).json();
  if (!r.access_token) throw new Error("YouTube login refresh failed");
  return r.access_token;
}
const isoSecs = (d) => { const m = String(d).match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/) || []; return (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0); };
async function recentYtStreams(channelId, token) {
  const get = async (path) => {
    const r = await fetch(`https://www.googleapis.com/youtube/v3/${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20e3) });
    const j = await r.json();
    if (j.error) throw new Error(j.error.message || "YouTube API error");
    return j;
  };
  const up = await get(`playlistItems?part=contentDetails&maxResults=15&playlistId=UU${channelId.slice(2)}`);
  const ids = (up.items || []).map((i) => i.contentDetails.videoId).join(",");
  if (!ids) return [];
  const vids = await get(`videos?part=snippet,statistics,contentDetails,liveStreamingDetails&id=${ids}`);
  const since = Date.now() - 48 * 3600e3;
  return (vids.items || [])
    .filter((v) => v.liveStreamingDetails?.actualEndTime && Date.parse(v.liveStreamingDetails.actualEndTime) >= since && isoSecs(v.contentDetails.duration) >= 10 * 60)
    .map((v) => ({ url: `https://www.youtube.com/watch?v=${v.id}`, views: Number(v.statistics?.viewCount) || 0, title: v.snippet.title,
      streamer: v.snippet.channelTitle, creditUrl: `youtube.com/channel/${channelId}` }));
}

// Put every clip of a finished job in the YouTube queue, with the streamer for the credit line.
export async function queueForYouTube(jobId, streamer, creditUrl) {
  const job = await getJob(jobId);
  let n = 0;
  for (let i = 0; i < (job?.clips || []).length; i++) {
    const c = job.clips[i];
    if (c.pub || c.yt) continue; // already queued, posted or shared
    await setClipYt(jobId, i, { pub: "queued", only: ["youtube"], streamer, creditUrl });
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
    if (ytChannels().length) {
      try {
        const tok = await ytReadToken();
        for (const id of ytChannels()) {
          try {
            const v = await recentYtStreams(id, tok);
            notes[id] = v.length ? `${v.length} finished live stream(s)` : "no finished live stream in the last 48 hours";
            all.push(...v);
          } catch (e) { notes[id] = e.message; }
        }
      } catch (e) { notes.youtube = e.message; }
    }
    all.sort((a, b) => b.views - a.views);
    const picked = [];
    for (const v of all) {
      if (picked.length >= picks()) break;
      const old = await findJobBySource(who, v.key || v.url);
      if (old?.status === "done") {
        const n = await queueForYouTube(old.id, v.streamer, v.creditUrl);
        if (n) { picked.push({ ...v, queued: n }); }
        continue;
      }
      if (old) continue; // still clipping or failed earlier
      await enqueue({ email: who, tier: sub.tier, sourceUrl: v.url, jobKey: v.key, scan: v.scan, daily: true, streamer: v.streamer, creditUrl: v.creditUrl });
      picked.push({ ...v, views: v.key ? "live 24/7" : v.views, queued: "clipping" });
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
