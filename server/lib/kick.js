// Kick live autopilot: official metadata API + normal media extractor, never bypass access blocks.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findJobBySource, getSubscriberByEmail, OWNER_EMAILS } from "./supabase.js";

const run = promisify(execFile);
const num = (key, fallback, min, max) => Math.min(max, Math.max(min, Number(process.env[key]) || fallback));
export const approvedChannels = () => [...new Set(String(process.env.KICK_APPROVED_CHANNELS || "").toLowerCase().split(",").map(s => s.trim()).filter(s => /^[a-z0-9_-]{2,40}$/.test(s)))].slice(0, 20);
const interval = () => num("KICK_POLL_MIN", 10, 5, 60);
const captureSeconds = () => num("KICK_CAPTURE_SECONDS", 300, 90, 600);
let token, expires = 0, busy = false, cursor = 0;
let last = { at: null, note: "not run yet", channels: [] };
const ready = () => !!(process.env.KICK_CLIENT_ID && process.env.KICK_CLIENT_SECRET && approvedChannels().length);
export const kickState = () => ({ ...last, configured: ready(), enabled: process.env.KICK_AUTOPILOT !== "off", poll_minutes: interval(), capture_seconds: captureSeconds() });

async function accessToken() {
  if (token && expires > Date.now() + 60000) return token;
  const r = await fetch("https://id.kick.com/oauth/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: process.env.KICK_CLIENT_ID, client_secret: process.env.KICK_CLIENT_SECRET }),
    signal: AbortSignal.timeout(15000)
  });
  if (!r.ok) throw new Error("Kick OAuth HTTP " + r.status);
  const j = await r.json();
  if (!j.access_token) throw new Error("Kick did not return an app token");
  token = j.access_token; expires = Date.now() + (Number(j.expires_in) || 300) * 1000;
  return token;
}
async function readChannel(slug) {
  const r = await fetch("https://api.kick.com/public/v1/channels?" + new URLSearchParams({slug}), {
    headers: { Authorization: "Bearer " + await accessToken() }, signal: AbortSignal.timeout(15000)
  });
  if (r.status === 401) { token = null; expires = 0; }
  if (!r.ok) throw new Error("Kick channel API HTTP " + r.status);
  const j = await r.json();
  return (j.data || []).find(c => String(c.slug).toLowerCase() === slug);
}
export function liveWindowKey(slug, start, now, minutes) {
  const began = Date.parse(start);
  if (!Number.isFinite(began) || began > now) return null;
  return "kick-live:" + slug + ":" + began + ":" + Math.floor((now - began) / (minutes * 60000));
}
async function capture(slug, dir) {
  // Use standard yt-dlp extraction. Do not use cookies, unofficial endpoints, proxies or access workarounds.
  const { stdout } = await run("yt-dlp", ["--no-playlist", "--socket-timeout", "20", "--retries", "0", "-f", "best[height<=720]/best", "-g", "https://kick.com/" + slug], { timeout: 60000, maxBuffer: 1024 * 1024 });
  const media = stdout.trim().split(/\r?\n/).filter(s => /^https:\/\//i.test(s));
  if (media.length !== 1) throw new Error("No approved accessible live media URL");
  const file = path.join(dir, slug + ".mp4");
  await run("ffmpeg", ["-nostdin", "-y", "-loglevel", "error", "-rw_timeout", "20000000", "-i", media[0], "-t", String(captureSeconds()), "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-movflags", "+faststart", file], { timeout: (captureSeconds()+90)*1000, maxBuffer: 1024*1024 });
  const { stdout: sec } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file], { timeout: 15000 });
  if (Number(sec) < 45 || !Number.isFinite(Number(sec))) throw new Error("Capture was too short");
  return file;
}
export async function kickTick(enqueue, canCapture) {
  if (busy || process.env.KICK_AUTOPILOT === "off") return kickState();
  if (!ready()) { last = { at: new Date().toISOString(), note: "Awaiting Kick developer credentials and approved creator channels", channels: [] }; return kickState(); }
  if (!canCapture()) { last = { ...last, at: new Date().toISOString(), note: "Waiting for existing clip jobs to finish" }; return kickState(); }
  busy = true;
  let dir;
  try {
    const slugs = approvedChannels();
    const notes = [];
    for (let i = 0; i < slugs.length; i++) {
      const slug = slugs[(cursor + i) % slugs.length];
      try {
        const channel = await readChannel(slug);
        if (!channel?.stream?.is_live) { notes.push({ slug, status: "offline" }); continue; }
        const key = liveWindowKey(slug, channel.stream.start_time, Date.now(), interval());
        if (!key) { notes.push({ slug, status: "live; missing start time" }); continue; }
        if (await findJobBySource(OWNER_EMAILS[0], key)) { notes.push({ slug, status: "already queued" }); continue; }
        if (!canCapture()) break;
        dir = await fs.mkdtemp(path.join(os.tmpdir(), "klipit-kick-"));
        const file = await capture(slug, dir);
        const sub = await getSubscriberByEmail(OWNER_EMAILS[0]);
        await enqueue({ email: OWNER_EMAILS[0], tier: sub.tier, sourceUrl: key, mediaFile: file, uploadDir: dir, hold: true, daily: process.env.KICK_AUTO_YOUTUBE === "on", streamer: slug, creditUrl: "https://kick.com/" + slug });
        dir = undefined; // the shared pump owns cleanup after enqueue
        cursor = (cursor + i + 1) % slugs.length;
        notes.push({ slug, status: "captured and queued for AI clipping" });
        break; // one bounded capture per tick, on this single-instance deployment
      } catch (e) {
        if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
        dir = undefined;
        // Never expose media URLs, OAuth tokens or subprocess arguments in public health.
        notes.push({ slug, status: /^Kick (OAuth|channel API) HTTP \d+$/.test(e.message) ? e.message : "Capture unavailable; no access bypass attempted" });
      }
    }
    last = { at: new Date().toISOString(), note: "Kick scan completed", channels: notes };
  } catch { last = { at: new Date().toISOString(), note: "Kick scan failed; retry on next tick", channels: [] }; }
  finally { busy = false; if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
  return kickState();
}
export function startKick(enqueue, canCapture) {
  const loop = () => kickTick(enqueue, canCapture).catch(() => {}).finally(() => setTimeout(loop, interval()*60000).unref?.());
  setTimeout(loop, 45e3).unref?.();
}
